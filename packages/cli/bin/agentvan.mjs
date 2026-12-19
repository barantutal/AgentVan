#!/usr/bin/env node
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const cliRoot = path.resolve(here, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(cliRoot, 'package.json'), 'utf8'));

function printHelp() {
  console.log(`AgentVan v${pkg.version} — local-first control panel for coding agents

Usage:
  npx agentvan [options]
  agentvan [options]

Options:
  -p, --port <port>   Local port to bind on 127.0.0.1 (default: AGENTVAN_PORT or 4777)
      --home <dir>    Data directory (default: AGENTVAN_HOME or ~/.agentvan)
      --no-open       Do not open the authenticated panel URL in the default browser
  -v, --version       Print version
  -h, --help          Show this help message
`);
}

const args = process.argv.slice(2);
let port = process.env.AGENTVAN_PORT;
let home = process.env.AGENTVAN_HOME;
let autoOpen = true;

for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === '-h' || arg === '--help') {
    printHelp();
    process.exit(0);
  }
  if (arg === '-v' || arg === '--version') {
    console.log(pkg.version);
    process.exit(0);
  }
  if (arg === '--no-open') {
    autoOpen = false;
    continue;
  }
  if (arg === '-p' || arg === '--port') {
    port = args[i + 1];
    i += 1;
    if (!port || !/^\d+$/.test(port)) {
      console.error('Error: --port requires a valid port number.');
      process.exit(1);
    }
    continue;
  }
  if (arg.startsWith('--port=')) {
    port = arg.slice('--port='.length);
    if (!/^\d+$/.test(port)) {
      console.error('Error: --port requires a valid port number.');
      process.exit(1);
    }
    continue;
  }
  if (arg === '--home') {
    home = args[i + 1];
    i += 1;
    if (!home) {
      console.error('Error: --home requires a directory path.');
      process.exit(1);
    }
    continue;
  }
  if (arg.startsWith('--home=')) {
    home = arg.slice('--home='.length);
    continue;
  }
  console.error(`Unknown option: ${arg}\nRun 'agentvan --help' for usage.`);
  process.exit(1);
}

function openBrowser(url) {
  if (process.platform === 'darwin') {
    execFile('open', [url], () => {});
  } else if (process.platform === 'linux') {
    execFile('xdg-open', [url], () => {});
  }
}

// Packaged mode (`npx agentvan` / `npm i -g agentvan`) uses dist/daemon/main.mjs + dist/web;
// monorepo checkout fallback runs apps/daemon/src/main.ts via tsx and builds apps/web/dist if needed.
const bundledDaemon = path.join(cliRoot, 'dist/daemon/main.mjs');
const bundledWeb = path.join(cliRoot, 'dist/web');
const repoRoot = path.resolve(cliRoot, '../..');
const repoDaemon = path.join(repoRoot, 'apps/daemon/src/main.ts');
const repoWeb = path.join(repoRoot, 'apps/web/dist');

let command = process.execPath;
let spawnArgs = [];
let webDist = bundledWeb;
let cwd = process.cwd();

if (fs.existsSync(bundledDaemon) && fs.existsSync(path.join(bundledWeb, 'index.html'))) {
  spawnArgs = [bundledDaemon];
} else if (fs.existsSync(repoDaemon)) {
  if (!fs.existsSync(path.join(repoWeb, 'index.html'))) {
    console.log('Building AgentVan web panel…');
    execFileSync('npm', ['run', 'build'], { cwd: repoRoot, stdio: 'inherit' });
  }
  const tsxBin = path.join(repoRoot, 'node_modules/.bin/tsx');
  command = fs.existsSync(tsxBin) ? tsxBin : 'npx';
  spawnArgs = fs.existsSync(tsxBin) ? [repoDaemon] : ['tsx', repoDaemon];
  webDist = repoWeb;
  cwd = repoRoot;
} else {
  console.error('Error: AgentVan bundle not found. Run `npm run build:cli` first.');
  process.exit(1);
}

const env = {
  ...process.env,
  AGENTVAN_WEB_DIST: process.env.AGENTVAN_WEB_DIST ?? webDist,
  ...(port ? { AGENTVAN_PORT: port } : {}),
  ...(home ? { AGENTVAN_HOME: home } : {}),
};

const child = spawn(command, spawnArgs, {
  cwd,
  env,
  stdio: ['inherit', 'pipe', 'pipe'],
});

let opened = false;
child.stdout.on('data', (chunk) => {
  const text = chunk.toString('utf8');
  process.stdout.write(text);
  if (autoOpen && !opened) {
    const match = /http:\/\/127\.0\.0\.1:\d+\/auth\?token=[0-9a-f]+/i.exec(text);
    if (match) {
      opened = true;
      openBrowser(match[0]);
    }
  }
});

child.stderr.on('data', (chunk) => {
  process.stderr.write(chunk);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    if (!child.killed) child.kill(sig);
  });
}

child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 0);
});
