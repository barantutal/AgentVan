// Prepares everything the packaged app runs, so it works without the repository or a system Node:
//
//   stage/daemon/main.mjs                    the daemon, bundled into one file
//   stage/daemon/node_modules/better-sqlite3 native modules, kept outside the bundle
//   stage/daemon/node_modules/node-pty
//   stage/web/                               the built panel
//
// electron-builder copies stage/ to Resources/agentvan; the app runs the daemon with its own
// Node (ELECTRON_RUN_AS_NODE). Both native modules use N-API, so the same binaries work in
// Electron and in Node without a rebuild.
//
// Usage: node scripts/stage.mjs darwin|linux
// Linux has no node-pty prebuild; it is compiled once in Docker and cached in .cache/.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = path.resolve(desktop, '../..');
const modules = path.join(root, 'node_modules');
const stage = path.join(desktop, 'stage');
const NATIVE = ['better-sqlite3', 'node-pty'];

const platform = process.argv[2];
if (platform !== 'darwin' && platform !== 'linux') {
  console.error('usage: node scripts/stage.mjs darwin|linux');
  process.exit(1);
}

fs.rmSync(stage, { recursive: true, force: true });
fs.mkdirSync(path.join(stage, 'daemon'), { recursive: true });

// --- daemon ---
await build({
  entryPoints: [path.join(root, 'apps/daemon/src/main.ts')],
  outfile: path.join(stage, 'daemon/main.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external: [...NATIVE, 'bufferutil', 'utf-8-validate'],
  logLevel: 'warning',
  banner: {
    js: [
      // The app starts the daemon with ELECTRON_RUN_AS_NODE; it must not reach the terminals,
      // or Electron apps started from them (e.g. `code`) would run as plain Node.
      'delete process.env.ELECTRON_RUN_AS_NODE;',
      // Bundled CommonJS dependencies call require().
      "import { createRequire as __agentvanRequire } from 'node:module';",
      'const require = __agentvanRequire(import.meta.url);',
    ].join('\n'),
  },
});

// --- panel ---
const webDist = path.join(root, 'apps/web/dist');
if (!fs.existsSync(path.join(webDist, 'index.html'))) throw new Error('Panel is not built; run `npm run build` first.');
fs.cpSync(webDist, path.join(stage, 'web'), { recursive: true });

// --- native modules ---
/** Copies a package's package.json and lib/ (without tests). */
function copyPackage(name) {
  const from = path.join(modules, name);
  const to = path.join(stage, 'daemon/node_modules', name);
  fs.mkdirSync(to, { recursive: true });
  fs.copyFileSync(path.join(from, 'package.json'), path.join(to, 'package.json'));
  fs.cpSync(path.join(from, 'lib'), path.join(to, 'lib'), {
    recursive: true,
    filter: (src) => !/\.(test\.js|map)$/.test(src),
  });
  return { from, to };
}

{
  const { from, to } = copyPackage('better-sqlite3');
  fs.mkdirSync(path.join(to, 'prebuilds'));
  for (const file of fs.readdirSync(path.join(from, 'prebuilds'))) {
    if (file.startsWith(`${platform}-`)) fs.copyFileSync(path.join(from, 'prebuilds', file), path.join(to, 'prebuilds', file));
  }
}

{
  const { from, to } = copyPackage('node-pty');
  if (platform === 'darwin') {
    for (const dir of fs.readdirSync(path.join(from, 'prebuilds'))) {
      if (!dir.startsWith('darwin-')) continue;
      fs.cpSync(path.join(from, 'prebuilds', dir), path.join(to, 'prebuilds', dir), { recursive: true });
      // npm installs the prebuilt helper without the execute bit (see scripts/fix-pty.mjs).
      fs.chmodSync(path.join(to, 'prebuilds', dir, 'spawn-helper'), 0o755);
    }
  } else {
    const built = linuxPty();
    fs.cpSync(built, path.join(to, 'prebuilds', 'linux-x64'), { recursive: true });
  }
}

/** Compiles node-pty for linux-x64 in Docker (once; the result is cached). */
function linuxPty() {
  const version = JSON.parse(fs.readFileSync(path.join(modules, 'node-pty/package.json'), 'utf8')).version;
  const out = path.join(desktop, '.cache', `node-pty-${version}-linux-x64`);
  if (fs.existsSync(path.join(out, 'pty.node'))) return out;
  fs.mkdirSync(out, { recursive: true });
  console.log(`Compiling node-pty ${version} for linux-x64 in Docker…`);
  // Debian bullseye (glibc 2.31) so the binary also loads on older distributions.
  execFileSync(
    'docker',
    [
      'run', '--rm', '--platform', 'linux/amd64', '-v', `${out}:/out`, 'node:22-bullseye',
      'bash', '-ec',
      `cd /tmp && npm init -y >/dev/null && npm install --no-audit --no-fund node-pty@${version} >/dev/null && cp node_modules/node-pty/build/Release/pty.node /out/`,
    ],
    { stdio: 'inherit' },
  );
  return out;
}

console.log(`Staged ${platform} build in ${path.relative(root, stage)}`);
