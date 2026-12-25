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
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, net, powerMonitor, safeStorage, session, shell, Tray } from 'electron';
import { activityMenu } from './menu-bar.js';
import { machineClient } from './machines.js';
import { checkDependencies } from './dependencies.js';
import { daemonEnv } from './environment.js';
import { detectUpdateEnvironment } from './update-environment.js';
import { fetchDaemonState, summarizeActiveWork } from './update-safety.js';
import { buildReleaseUrl, isTrustedReleaseUrl } from './update-semver.js';
import { createUpdateController } from './updater.js';
import { createWindowController } from './window.js';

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

const panel = createWindowController(createWindow);
/** @type {import('node:child_process').ChildProcess | null} */
let daemon = null;
/** @type {Promise<void> | null} */
let daemonStopPromise = null;
let ownsDaemon = false;
/** @type {string | null} */
let daemonToken = null;
let quitting = false;
let shutdownInProgress = false;
let base = '';
/** @type {ReturnType<typeof createUpdateController> | null} */
let updateController = null;
/** @type {ReturnType<typeof setTimeout> | null} */
let resumeUpdateRetryTimer = null;
/** @type {string | null} */
let pendingSettingsTab = null;
/** @type {Electron.Tray | null} */
let menuBar = null;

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

/**
 * Stops the desktop-owned daemon cleanly so SQLite closes before quit or update installation.
 * Never kills an externally started daemon.
 * @returns {Promise<void>}
 */
function stopDaemonGracefully() {
  if (daemonStopPromise) return daemonStopPromise;
  const child = daemon;
  if (!child) return Promise.resolve();
  daemon = null;
  daemonStopPromise = new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // already exited
      }
      resolve();
    }, 5000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      child.kill('SIGTERM');
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
  return daemonStopPromise;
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

// --- window & IPC security ---

function showWindow() {
  if (!quitting) panel.show();
}

/**
 * Sends an instruction to open a specific Settings tab in the panel (used by macOS native menu).
 * @param {'general' | 'updates'} tab
 */
function openPanelSettings(tab) {
  showWindow();
  const win = panel.current();
  if (!win || win.webContents.isLoading()) {
    pendingSettingsTab = tab;
    return;
  }
  try {
    if (base && new URL(win.webContents.getURL()).origin === base) {
      win.webContents.send('agentvan:openSettings', tab);
      return;
    }
  } catch {
    // Window is still on setup or loading.
  }
  pendingSettingsTab = tab;
}

/**
 * Validates that an IPC request originates from our own authenticated panel window.
 * @param {Electron.IpcMainInvokeEvent | Electron.IpcMainEvent} event
 */
function assertTrustedPanelSender(event) {
  const win = panel.current();
  if (!win || event.sender !== win.webContents) {
    throw new Error('Unauthorized IPC sender.');
  }
  const frameUrl = event.senderFrame?.url ?? '';
  if (!base || !frameUrl) {
    throw new Error('Unauthorized IPC origin.');
  }
  let origin = '';
  try {
    origin = new URL(frameUrl).origin;
  } catch {
    throw new Error('Invalid IPC origin.');
  }
  if (origin !== base) {
    throw new Error('Unauthorized IPC origin.');
  }
}

function createWindow() {
  const win = new BrowserWindow({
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
  const clearActivity = () => {
    if (menuBar && !quitting) updateMenuBar(null);
  };
  contents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) clearActivity();
  });
  contents.on('render-process-gone', clearActivity);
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
  // A quit may already have shut down the daemon. Only offer cancellation while it is live.
  contents.on('will-prevent-unload', event => {
    if (quitting || dialog.showMessageBoxSync(win, {
      type: 'warning', message: 'Discard unsaved chat drafts and pending retries?',
      buttons: ['Keep editing', 'Discard'], defaultId: 0, cancelId: 0,
    }) === 1) event.preventDefault();
  });
  contents.on('did-finish-load', () => {
    try {
      if (!base || new URL(contents.getURL()).origin !== base) return;
    } catch {
      return;
    }
    if (updateController) {
      contents.send('agentvan:updates:status', updateController.getStatus());
    }
    if (pendingSettingsTab) {
      const tab = pendingSettingsTab;
      pendingSettingsTab = null;
      contents.send('agentvan:openSettings', tab);
    }
  });

  // The panel writes the number of waiting sessions into the title as "(3) AgentVan"; it's carried over to the Dock badge.
  win.on('page-title-updated', (_event, title) => {
    const waiting = /^\((\d+)\)/.exec(title)?.[1];
    app.dock?.setBadge(waiting ?? '');
  });

  win.once('ready-to-show', () => win.show());
  // Closing the window hides it: the panel keeps running in the background so that
  // notifications still arrive and terminals reconnect instantly when it's reopened.
  win.on('close', (event) => {
    if (quitting || process.platform !== 'darwin') return;
    event.preventDefault();
    if (win.isFullScreen()) {
      win.once('leave-full-screen', () => win.hide());
      win.setFullScreen(false);
    } else win.hide();
  });
  return win;
}

/** @param {string} url */
function openExternal(url) {
  if (/^https?:\/\//i.test(url) || url.startsWith('mailto:')) void shell.openExternal(url);
}

function triggerMenuCheckForUpdates() {
  openPanelSettings('updates');
  if (updateController) {
    void updateController.checkForUpdates({ manual: true });
  }
}

function updateMenuBar(rows, details) {
  if (!menuBar) {
    // Load both pixel densities at the same point size. macOS tints the alpha mask.
    const icon = nativeImage.createFromPath(path.join(here, 'menuBarTemplate.png'));
    icon.setTemplateImage(true);
    menuBar = new Tray(icon);
  }
  const { title, tooltip, template } = activityMenu(rows, showWindow, (target) => {
    showWindow();
    const contents = panel.current()?.webContents;
    if (contents && !contents.isLoadingMainFrame() && contents.getURL().startsWith(base + '/')) {
      contents.send('agentvan:menuBar:open', target);
    }
  }, details);
  menuBar.setTitle(title);
  menuBar.setToolTip(tooltip);
  menuBar.setContextMenu(Menu.buildFromTemplate(template));
}

function buildMenu() {
  /** @type {Electron.MenuItemConstructorOptions} */
  const appMenuItem =
    process.platform === 'darwin'
      ? {
          label: app.name,
          submenu: [
            { role: 'about', label: 'About AgentVan' },
            { type: 'separator' },
            {
              label: 'Check for Updates…',
              click: () => triggerMenuCheckForUpdates(),
            },
            {
              label: 'Settings…',
              accelerator: 'CmdOrCtrl+,',
              click: () => openPanelSettings('general'),
            },
            { type: 'separator' },
            { role: 'services' },
            { type: 'separator' },
            { role: 'hide', label: 'Hide AgentVan' },
            { role: 'hideOthers' },
            { role: 'unhide' },
            { type: 'separator' },
            { role: 'quit', label: 'Quit AgentVan' },
          ],
        }
      : { role: 'appMenu' };

  /** @type {Electron.MenuItemConstructorOptions[]} */
  const template = [
    appMenuItem,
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

// --- auto-update setup ---

async function initUpdates() {
  const environment = await detectUpdateEnvironment({
    platform: process.platform,
    isPackaged: app.isPackaged,
    execPath: process.execPath,
    resourcesPath: process.resourcesPath,
    currentVersion: app.getVersion(),
    env: process.env,
  });

  /** @type {any} */
  let nativeAutoUpdater = null;
  if (environment.eligible) {
    try {
      const mod = await import('electron-updater');
      nativeAutoUpdater = mod.default?.autoUpdater ?? mod.autoUpdater ?? null;
    } catch (err) {
      console.error('[updater] failed to load electron-updater:', err);
    }
  }

  const preferencesPath = path.join(app.getPath('userData'), 'update-preferences.json');
  updateController = createUpdateController({
    currentVersion: app.getVersion(),
    preferencesPath,
    environment,
    updater: nativeAutoUpdater,
    isOnline: () => net.isOnline(),
    isExternalDaemon: () => !ownsDaemon,
    prepareForInstall: async () => {
      quitting = true;
      shutdownInProgress = true;
      await stopDaemonGracefully();
    },
    onQuitInstallFailed: () => {
      // If Squirrel rejects the update while quitting, finish exiting cleanly instead of hanging.
      app.quit();
    },
  });

  updateController.onStatusChanged((status) => {
    const win = panel.current();
    if (!win || win.isDestroyed()) return;
    try {
      if (base && new URL(win.webContents.getURL()).origin === base) {
        win.webContents.send('agentvan:updates:status', status);
      }
    } catch {
      // Ignore while navigating or on setup screen.
    }
  });

  ipcMain.handle('agentvan:updates:getStatus', (event) => {
    assertTrustedPanelSender(event);
    return updateController?.getStatus();
  });
  ipcMain.handle('agentvan:updates:check', (event) => {
    assertTrustedPanelSender(event);
    return updateController?.checkForUpdates({ manual: true });
  });
  ipcMain.handle('agentvan:updates:notifyOnline', (event) => {
    assertTrustedPanelSender(event);
    return updateController?.retryIfOffline();
  });
  ipcMain.handle('agentvan:updates:download', (event) => {
    assertTrustedPanelSender(event);
    return updateController?.downloadUpdate();
  });
  ipcMain.handle('agentvan:updates:install', (event) => {
    assertTrustedPanelSender(event);
    return updateController?.installUpdate({ relaunch: true });
  });
  ipcMain.handle('agentvan:updates:postpone', (event) => {
    assertTrustedPanelSender(event);
    return updateController?.postponeUpdate();
  });
  ipcMain.handle('agentvan:updates:getPreferences', (event) => {
    assertTrustedPanelSender(event);
    return updateController?.getPreferences();
  });
  ipcMain.handle('agentvan:updates:setPreferences', (event, patch) => {
    assertTrustedPanelSender(event);
    return updateController?.setPreferences(patch);
  });
  ipcMain.handle('agentvan:updates:openReleasePage', (event) => {
    assertTrustedPanelSender(event);
    const status = updateController?.getStatus();
    const target = status?.releaseUrl ?? buildReleaseUrl(status?.latestVersion);
    if (!isTrustedReleaseUrl(target)) return false;
    void shell.openExternal(target);
    return true;
  });

  // Recover automatically if a background check hit `offline` right after waking from sleep.
  powerMonitor.on('resume', () => {
    if (resumeUpdateRetryTimer !== null) {
      clearTimeout(resumeUpdateRetryTimer);
    }
    resumeUpdateRetryTimer = setTimeout(() => {
      resumeUpdateRetryTimer = null;
      if (!quitting) void updateController?.retryIfOffline();
    }, 10_000);
    resumeUpdateRetryTimer.unref?.();
  });

  // Never block startup on update checks; schedules a 30s initial check and 6h interval.
  updateController.start();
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

  panel.load(pathToFileURL(path.join(here, 'setup.html')).href);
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
    ownsDaemon = true;
    daemon = startDaemon(env, logPath);
    const deadline = Date.now() + READY_TIMEOUT_MS;
    for (;;) {
      if (!daemon) return; // exited during startup; daemonDied handles it
      token = readToken(home);
      if (token && (await probe(token))) break;
      if (Date.now() > deadline) throw new Error(`Daemon was not ready within ${READY_TIMEOUT_MS / 1000} seconds.\n\n${logTail(logPath)}`);
      await new Promise((r) => setTimeout(r, 250));
    }
  } else {
    ownsDaemon = false;
  }
  daemonToken = token;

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
  if (process.platform === 'darwin') {
    ipcMain.on('agentvan:menuBar:update', (event, rows, details) => {
      if (quitting || event.senderFrame !== event.sender.mainFrame) return;
      try {
        assertTrustedPanelSender(event);
      } catch {
        return;
      }
      updateMenuBar(rows, details);
    });
    app.once('will-quit', () => menuBar?.destroy());
  }
  // The launcher's project directory is chosen with the native folder picker; returns null if cancelled.
  ipcMain.handle('agentvan:pickDirectory', async (_event, /** @type {unknown} */ defaultPath) => {
    /** @type {Electron.OpenDialogOptions} */
    const options = {
      title: 'Choose project directory',
      buttonLabel: 'Choose',
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: typeof defaultPath === 'string' && defaultPath ? defaultPath : undefined,
    };
    const win = panel.current();
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });

  const machines = machineClient(home, safeStorage);
  ipcMain.handle('agentvan:machines', (event, input) => {
    assertTrustedPanelSender(event);
    if (event.senderFrame !== event.sender.mainFrame) throw new Error('Expected panel main frame.');
    return machines(input);
  });

  ipcMain.handle('agentvan:openFile', async (event, /** @type {unknown} */ payload) => {
    assertTrustedPanelSender(event);
    if (event.senderFrame !== event.sender.mainFrame) throw new Error('Expected panel main frame.');
    if (!payload || typeof payload !== 'object') return { ok: false, error: 'Invalid request.' };
    const { projectPath, relPath, line } = /** @type {{ projectPath?: unknown, relPath?: unknown, line?: unknown }} */ (payload);
    if (typeof projectPath !== 'string' || typeof relPath !== 'string' || !path.isAbsolute(projectPath)) {
      return { ok: false, error: 'Invalid file path.' };
    }
    const cleanRel = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
    const parts = cleanRel.split('/');
    const baseName = parts[parts.length - 1] ?? '';
    if (
      !cleanRel ||
      path.isAbsolute(cleanRel) ||
      /[\x00-\x1f\x7f]/.test(cleanRel) ||
      parts.some((p) => !p || p === '.' || p === '..' || p === '.git') ||
      baseName === '.env' ||
      baseName.startsWith('.env.') ||
      /\.(?:pem|key|p12|pfx)$/i.test(baseName)
    ) {
      return { ok: false, error: 'File path is not allowed.' };
    }
    try {
      // Confirm the project belongs to AgentVan's known project catalog before opening.
      const res = await fetch(`${base}/api/projects`, {
        headers: { cookie: `${COOKIE}=${daemonToken ?? ''}` },
        signal: AbortSignal.timeout(2000),
      });
      if (!res.ok) return { ok: false, error: 'Could not verify project.' };
      const projects = /** @type {Array<{ path?: string }>} */ (await res.json());
      const realProject = fs.realpathSync(projectPath);
      const allowed = projects.some((p) => {
        if (typeof p?.path !== 'string') return false;
        try { return fs.realpathSync(p.path) === realProject; } catch { return false; }
      });
      if (!allowed) return { ok: false, error: 'Unknown project.' };

      const target = path.resolve(realProject, cleanRel);
      const realTarget = fs.realpathSync(target);
      const rel = path.relative(realProject, realTarget);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || !fs.statSync(realTarget).isFile()) {
        return { ok: false, error: 'File escapes project directory.' };
      }

      const lineNo = typeof line === 'number' && Number.isFinite(line) && line >= 1 ? Math.floor(line) : null;
      const targetSpec = lineNo ? `${realTarget}:${lineNo}` : realTarget;
      const pathDirs = (env.PATH ?? process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
      const extraDirs = ['/opt/homebrew/bin', '/usr/local/bin', '/Applications/Visual Studio Code.app/Contents/Resources/app/bin', '/Applications/Cursor.app/Contents/Resources/app/bin'];
      const findEditor = (name) => {
        for (const dir of [...pathDirs, ...extraDirs]) {
          const bin = path.join(dir, name);
          try {
            fs.accessSync(bin, fs.constants.X_OK);
            if (fs.statSync(bin).isFile()) return bin;
          } catch { /* next */ }
        }
        return null;
      };
      const editor = findEditor('code') ?? findEditor('cursor');
      if (editor) {
        await new Promise((resolve, reject) => {
          execFile(editor, ['-g', targetSpec], { env, timeout: 5000 }, (err) => (err ? reject(err) : resolve(undefined)));
        });
        return { ok: true };
      }
      const errMsg = await shell.openPath(realTarget);
      return errMsg ? { ok: false, error: errMsg } : { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Could not open file.' };
    }
  });

  await initUpdates().catch((err) => {
    console.error('[updater] initialization error:', err);
  });

  panel.load(base);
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

/**
 * Coordinates safe quit when a downloaded update is eligible for install-on-quit.
 * Checks active chats, pending approvals, and orchestrations before replacing the app.
 */
async function handleQuitWithPendingUpdate() {
  const status = updateController?.getStatus();
  const snapshot = await fetchDaemonState({ baseUrl: base, token: daemonToken });
  const report = summarizeActiveWork(snapshot, { isExternalDaemon: !ownsDaemon });

  if (report.hasInterruptingWork) {
    const details = [
      'The following active work will be interrupted if you quit now:',
      '',
      ...report.interrupting.slice(0, 6).map((item) => `• ${item.title} — ${item.detail}`),
      ...(report.interrupting.length > 6 ? [`• …and ${report.interrupting.length - 6} more`] : []),
      ...(report.tmuxSessions.length > 0
        ? [
            '',
            `${report.tmuxSessions.length} tmux terminal session${report.tmuxSessions.length === 1 ? '' : 's'} will stay alive in tmux while AgentVan is closed.`,
          ]
        : []),
    ].join('\n');

    const win = panel.current();
    /** @type {Electron.MessageBoxOptions} */
    const options = {
      type: 'warning',
      message: `Quit AgentVan and install version ${status?.latestVersion ?? 'update'}?`,
      detail: details,
      buttons: ['Cancel', 'Quit Without Updating', 'Install Update and Quit'],
      defaultId: 0,
      cancelId: 0,
    };
    const { response } = win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options);
    if (response === 0) {
      shutdownInProgress = false;
      quitting = false;
      return;
    }
    if (response === 1) {
      quitting = true;
      updateController?.dispose();
      await stopDaemonGracefully();
      app.quit();
      return;
    }
  }

  quitting = true;
  const result = await updateController?.installUpdate({ relaunch: false });
  if (!result?.ok) {
    updateController?.dispose();
    await stopDaemonGracefully();
    app.quit();
  }
}

app.on('before-quit', (event) => {
  if (shutdownInProgress) return;
  if (resumeUpdateRetryTimer !== null) {
    clearTimeout(resumeUpdateRetryTimer);
    resumeUpdateRetryTimer = null;
  }

  if (updateController?.hasReadyInstallOnQuit()) {
    event.preventDefault();
    shutdownInProgress = true;
    void handleQuitWithPendingUpdate();
    return;
  }

  quitting = true;
  updateController?.dispose();
  if (!daemon) return;
  // Wait for the daemon to close SQLite cleanly. tmux terminals survive the daemon shutting down.
  event.preventDefault();
  shutdownInProgress = true;
  void stopDaemonGracefully().then(() => app.quit());
});
