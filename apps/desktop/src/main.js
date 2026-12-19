// AgentVan desktop app: starts the daemon and shows the panel in its own window.
//
// The daemon runs as a separate process with the user's system Node. That way
// better-sqlite3 and node-pty aren't rebuilt for Electron and the same node_modules
// as `npm start` are used. If a daemon is already running (e.g. `npm start`), we connect to it.
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, session, shell } from 'electron';
import { checkDependencies } from './dependencies.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const READY_TIMEOUT_MS = 30_000;
const COOKIE = 'agentvan_token';

app.setName('AgentVan');

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
  app.whenReady().then(start).catch(fail);
}

/** @type {BrowserWindow | null} */
let win = null;
/** @type {import('node:child_process').ChildProcess | null} */
let daemon = null;
let quitting = false;
let base = '';

// --- environment ---

/**
 * Apps opened from Finder or the Dock don't see the shell's PATH, so node, tmux and
 * claude can't be found. The environment is therefore taken from the user's login shell.
 * @returns {Promise<NodeJS.ProcessEnv>}
 */
function loginEnv() {
  const shellBin = process.env.SHELL || '/bin/zsh';
  const marker = '__AGENTVAN_ENV__';
  return new Promise((resolve) => {
    execFile(
      shellBin,
      ['-ilc', `printf '${marker}\\0'; /usr/bin/env -0`],
      { timeout: 10_000, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' },
      (_err, stdout) => {
        const start = stdout ? stdout.indexOf(`${marker}\0`) : -1;
        if (start < 0) return resolve({ ...process.env });
        /** @type {NodeJS.ProcessEnv} */
        const env = {};
        for (const entry of stdout.slice(start + marker.length + 1).split('\0')) {
          const eq = entry.indexOf('=');
          if (eq > 0) env[entry.slice(0, eq)] = entry.slice(eq + 1);
        }
        resolve(env);
      },
    );
  });
}

/** @param {NodeJS.ProcessEnv} env */
function daemonEnv(env) {
  /** @type {NodeJS.ProcessEnv} */
  const out = {};
  for (const [key, value] of Object.entries(env)) {
    // Electron's own variables can break the daemon's Node.
    if (value === undefined || key.startsWith('ELECTRON_') || key === 'NODE_OPTIONS') continue;
    out[key] = value;
  }
  // AGENTVAN_* (and legacy KERVAN_*) settings passed to Electron take precedence.
  for (const [key, value] of Object.entries(process.env)) {
    if ((key.startsWith('AGENTVAN_') || key.startsWith('KERVAN_')) && value !== undefined) out[key] = value;
  }
  delete out.AGENTVAN_DEV;
  delete out.KERVAN_DEV;
  return out;
}

/** @param {NodeJS.ProcessEnv} env */
function findNode(env) {
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, 'node');
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // next directory
    }
  }
  return null;
}

// --- daemon ---

/** @param {string} home */
function readToken(home) {
  try {
    const token = fs.readFileSync(path.join(home, 'token'), 'utf8').trim();
    return token.length >= 32 ? token : null;
  } catch {
    return null;
  }
}

/** Is there an AgentVan daemon on the port that accepts this token? */
async function probe(/** @type {string} */ token) {
  try {
    const res = await fetch(`${base}/auth?token=${encodeURIComponent(token)}`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(1500),
    });
    return res.status === 302;
  } catch {
    return false;
  }
}

/**
 * How the daemon is started. The packaged app carries it (Resources/agentvan, see
 * scripts/stage.mjs) and runs it with Electron's own Node, so neither the repository nor a
 * system Node is needed. `npm run desktop` runs it from this checkout with the system Node.
 * @param {NodeJS.ProcessEnv} env
 * @returns {{ command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv }}
 */
function daemonCommand(env) {
  if (app.isPackaged) {
    const bundle = path.join(process.resourcesPath, 'agentvan');
    return {
      command: process.execPath,
      args: [path.join(bundle, 'daemon', 'main.mjs')],
      // Not inside the bundle: replacing the app (an update) would delete the daemon's working directory.
      cwd: os.homedir(),
      env: {
        ...env,
        ELECTRON_RUN_AS_NODE: '1',
        AGENTVAN_WEB_DIST: env.AGENTVAN_WEB_DIST ?? env.KERVAN_WEB_DIST ?? path.join(bundle, 'web'),
      },
    };
  }
  const root = path.resolve(here, '../../..');
  const node = findNode(env);
  if (!node) throw new Error('Node not found. The AgentVan daemon requires Node 22 or later; install Node first.');
  const webDist = env.AGENTVAN_WEB_DIST ?? env.KERVAN_WEB_DIST ?? path.join(root, 'apps', 'web', 'dist');
  if (!fs.existsSync(path.join(webDist, 'index.html'))) {
    throw new Error(`Panel is not built: ${webDist}\nRun \`npm run build\` in the repository.`);
  }
  return { command: node, args: ['--import', 'tsx', 'src/main.ts'], cwd: path.join(root, 'apps', 'daemon'), env };
}

/**
 * @param {NodeJS.ProcessEnv} env
 * @param {string} logPath
 */
function startDaemon(env, logPath) {
  const { command, args, cwd, env: childEnv } = daemonCommand(env);
  const log = fs.openSync(logPath, 'a');
  fs.writeSync(log, `\n--- ${new Date().toISOString()} desktop app started the daemon ---\n`);
  const child = spawn(command, args, {
    cwd,
    env: childEnv,
    stdio: ['ignore', log, log],
  });
  fs.closeSync(log);
  child.on('exit', (code, signal) => {
    daemon = null;
    if (quitting) return;
    void daemonDied(`Daemon exited unexpectedly (${signal ?? `exit code ${code}`}).`, logPath);
  });
  return child;
}

/** @param {string} logPath */
function logTail(logPath, lines = 15) {
  try {
    return fs.readFileSync(logPath, 'utf8').trimEnd().split('\n').slice(-lines).join('\n');
  } catch {
    return '';
  }
}

/** @param {string} message @param {string} logPath */
async function daemonDied(message, logPath) {
  const { response } = await dialog.showMessageBox({
    type: 'error',
    message,
    detail: `${logTail(logPath)}\n\nLog: ${logPath}`,
    buttons: ['Restart', 'Quit'],
    defaultId: 0,
  });
  if (response === 0) {
    app.relaunch();
  }
  app.quit();
}

// --- window ---

function showWindow() {
  if (!base) return;
  if (!win || win.isDestroyed()) createWindow();
  else {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
}

/** @param {string} url */
function createWindow(url) {
  win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 900,
    minHeight: 560,
    title: 'AgentVan',
    backgroundColor: '#0e1014',
    show: false,
    webPreferences: {
      preload: path.join(here, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });

  const contents = win.webContents;
  // Links leading outside the panel open in the default browser.
  contents.setWindowOpenHandler(({ url }) => {
    openExternal(url);
    return { action: 'deny' };
  });
  contents.on('will-navigate', (event, target) => {
    if (new URL(target).origin !== base) {
      event.preventDefault();
      openExternal(target);
    }
  });

  // The panel writes the number of waiting sessions into the title as "(3) AgentVan"; it's carried over to the Dock badge.
  win.on('page-title-updated', (_event, title) => {
    const waiting = /^\((\d+)\)/.exec(title)?.[1];
    app.dock?.setBadge(waiting ?? '');
  });

  win.once('ready-to-show', () => win?.show());
  // Closing the window hides it: the panel keeps running in the background so that
  // notifications still arrive and terminals reconnect instantly when it's reopened.
  win.on('close', (event) => {
    if (quitting || process.platform !== 'darwin') return;
    event.preventDefault();
    if (win?.isFullScreen()) {
      win.once('leave-full-screen', () => win?.hide());
      win.setFullScreen(false);
    } else win?.hide();
  });
  win.on('closed', () => {
    win = null;
  });
  void win.loadURL(url);
}

/** @param {string} url */
function openExternal(url) {
  if (/^https?:\/\//i.test(url) || url.startsWith('mailto:')) void shell.openExternal(url);
}

function buildMenu() {
  /** @type {Electron.MenuItemConstructorOptions[]} */
  const template = [
    { role: 'appMenu' },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { role: 'reload', label: 'Reload' },
        { role: 'toggleDevTools', label: 'Developer tools' },
        { type: 'separator' },
        { role: 'resetZoom', label: 'Actual size' },
        { role: 'zoomIn', label: 'Zoom in' },
        { role: 'zoomOut', label: 'Zoom out' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: 'Full screen' },
      ],
    },
    // Not the stock windowMenu: its "Close" item takes ⌘W, which the panel uses to close the active terminal.
    {
      role: 'window',
      submenu: [{ role: 'minimize' }, { role: 'zoom' }, { type: 'separator' }, { role: 'front' }],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// --- startup ---

/**
 * Before the daemon starts: if a tool AgentVan needs is missing, shows the install guide
 * (setup.html) and waits until everything is installed or the user continues without
 * the optional ones. Resolves with a fresh login-shell environment, since installing
 * something (e.g. Homebrew) can change PATH.
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<NodeJS.ProcessEnv>}
 */
async function ensureDependencies(env) {
  let report = await checkDependencies(env);
  if (!report.needsSetup) return env;

  createWindow(pathToFileURL(path.join(here, 'setup.html')).href);
  return new Promise((resolve) => {
    ipcMain.handle('agentvan:setup:state', () => report);
    ipcMain.handle('agentvan:setup:recheck', async () => {
      env = daemonEnv(await loginEnv());
      report = await checkDependencies(env);
      return report;
    });
    ipcMain.handle('agentvan:setup:continue', () => {
      if (!report.canContinue) return false;
      for (const channel of ['state', 'recheck', 'continue']) ipcMain.removeHandler(`agentvan:setup:${channel}`);
      resolve(env);
      return true;
    });
  });
}

/**
 * Earlier local builds used ~/.kervan (kervan.db) or ~/.agency (agency.db).
 * Moves an existing legacy directory to ~/.agentvan once, before this file creates it.
 * Same step as migrateLegacyHome in apps/daemon/src/config.ts.
 * @param {string} home
 */
function migrateLegacyHome(home) {
  if (fs.existsSync(home)) return;
  const candidates = [
    { dir: path.join(os.homedir(), '.kervan'), dbPrefix: 'kervan.db' },
    { dir: path.join(os.homedir(), '.agency'), dbPrefix: 'agency.db' },
  ];
  const found = candidates.find((c) => fs.existsSync(c.dir));
  if (!found) return;
  fs.renameSync(found.dir, home);
  for (const suffix of ['', '-wal', '-shm']) {
    const from = path.join(home, `${found.dbPrefix}${suffix}`);
    if (fs.existsSync(from)) fs.renameSync(from, path.join(home, `agentvan.db${suffix}`));
  }
}

async function start() {
  // The packaged app gets its icon from the bundle; `npm run desktop` would otherwise show Electron's.
  if (!app.isPackaged) app.dock?.setIcon(path.join(here, '../build/icon.png'));
  buildMenu();
  ipcMain.handle('agentvan:copy', (_event, /** @type {unknown} */ text) => clipboard.writeText(String(text)));
  let env = daemonEnv(await loginEnv());
  const customHome = env.AGENTVAN_HOME ?? env.KERVAN_HOME;
  const home = customHome ?? path.join(os.homedir(), '.agentvan');
  if (!customHome) migrateLegacyHome(home);
  const port = Number(env.AGENTVAN_PORT ?? env.KERVAN_PORT ?? 4777);
  base = `http://127.0.0.1:${port}`;
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const logPath = path.join(home, 'desktop-daemon.log');

  let token = readToken(home);
  const running = token ? await probe(token) : false;
  if (!running) {
    env = await ensureDependencies(env);
    daemon = startDaemon(env, logPath);
    const deadline = Date.now() + READY_TIMEOUT_MS;
    for (;;) {
      if (!daemon) return; // exited during startup; daemonDied handles it
      token = readToken(home);
      if (token && (await probe(token))) break;
      if (Date.now() > deadline) throw new Error(`Daemon was not ready within ${READY_TIMEOUT_MS / 1000} seconds.\n\n${logTail(logPath)}`);
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  // Instead of the browser's /auth?token=… step, the cookie is set directly.
  await session.defaultSession.cookies.set({
    url: base,
    name: COOKIE,
    value: /** @type {string} */ (token),
    httpOnly: true,
    sameSite: 'strict',
    expirationDate: Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 365,
  });

  ipcMain.on('agentvan:focus', () => showWindow());
  // The launcher's project directory is chosen with the native folder picker; returns null if cancelled.
  ipcMain.handle('agentvan:pickDirectory', async (_event, /** @type {unknown} */ defaultPath) => {
    /** @type {Electron.OpenDialogOptions} */
    const options = {
      title: 'Choose project directory',
      buttonLabel: 'Choose',
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: typeof defaultPath === 'string' && defaultPath ? defaultPath : undefined,
    };
    const result = win && !win.isDestroyed() ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });
  // The setup screen may already have opened the window.
  if (win && !win.isDestroyed()) void win.loadURL(base);
  else createWindow(base);
}

/** @param {unknown} err */
function fail(err) {
  dialog.showErrorBox('AgentVan could not start', err instanceof Error ? err.message : String(err));
  quitting = true;
  daemon?.kill('SIGTERM');
  app.exit(1);
}

app.on('activate', () => showWindow());

// On macOS the app and daemon stay running when the window closes; Cmd+Q quits both.
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', (event) => {
  quitting = true;
  const child = daemon;
  if (!child) return;
  // Wait for the daemon to close SQLite cleanly. tmux terminals survive the daemon shutting down.
  event.preventDefault();
  daemon = null;
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  child.once('exit', () => {
    clearTimeout(timer);
    app.quit();
  });
  child.kill('SIGTERM');
});
