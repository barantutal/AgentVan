// node-pty 1.1.0's prebuilt `spawn-helper` is installed by npm without the execute bit;
// without it every pty.spawn call fails with "posix_spawnp failed".
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'node_modules', 'node-pty', 'prebuilds');
if (fs.existsSync(root)) {
  for (const dir of fs.readdirSync(root)) {
    const helper = path.join(root, dir, 'spawn-helper');
    if (fs.existsSync(helper)) fs.chmodSync(helper, 0o755);
  }
}
