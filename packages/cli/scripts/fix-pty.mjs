// Ensures node-pty's prebuilt spawn-helper binary is executable after npm/npx install.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

try {
  const require = createRequire(import.meta.url);
  const ptyPkg = require.resolve('node-pty/package.json');
  const prebuilds = path.join(path.dirname(ptyPkg), 'prebuilds');
  if (fs.existsSync(prebuilds)) {
    for (const dir of fs.readdirSync(prebuilds)) {
      const helper = path.join(prebuilds, dir, 'spawn-helper');
      if (fs.existsSync(helper)) fs.chmodSync(helper, 0o755);
    }
  }
} catch {
  // node-pty compiled from source or not prebuilt on this platform
}
