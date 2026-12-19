// Bundles the daemon (esbuild) and built web assets into packages/cli/dist for `npx agentvan` publishing.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const cliDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = path.resolve(cliDir, '../..');
const dist = path.join(cliDir, 'dist');
const webDist = path.join(root, 'apps/web/dist');

if (!fs.existsSync(path.join(webDist, 'index.html'))) {
  execFileSync('npm', ['run', 'build'], { cwd: root, stdio: 'inherit' });
}

fs.rmSync(dist, { recursive: true, force: true });
fs.mkdirSync(path.join(dist, 'daemon'), { recursive: true });

await build({
  entryPoints: [path.join(root, 'apps/daemon/src/main.ts')],
  outfile: path.join(dist, 'daemon/main.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external: ['better-sqlite3', 'node-pty', 'bufferutil', 'utf-8-validate'],
  logLevel: 'warning',
  banner: {
    js: [
      'delete process.env.ELECTRON_RUN_AS_NODE;',
      "import { createRequire as __agentvanRequire } from 'node:module';",
      'const require = __agentvanRequire(import.meta.url);',
    ].join('\n'),
  },
});

fs.cpSync(webDist, path.join(dist, 'web'), { recursive: true });
fs.copyFileSync(path.join(root, 'README.md'), path.join(cliDir, 'README.md'));

console.log(`Bundled CLI package in ${path.relative(root, dist)}`);
