// Local-only static update feed server for isolated real-upgrade rehearsals.
// Serves a packaged release directory (latest-mac.yml, AgentVan-*.zip, *.blockmap)
// exclusively on 127.0.0.1 so real Squirrel.Mac / electron-updater upgrade tests can
// be performed without publishing a public GitHub Release.
//
// Usage:
//   node apps/desktop/scripts/test-update-server.mjs [release-dir] [port]
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const releaseDir = path.resolve(process.argv[2] ?? path.join(desktopDir, 'release'));
const port = Number(process.argv[3] ?? 4899);

if (!fs.existsSync(path.join(releaseDir, 'latest-mac.yml'))) {
  console.error(`No latest-mac.yml found in ${releaseDir}. Run \`npm run desktop:dist\` first.`);
  process.exit(1);
}

const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent((req.url ?? '/').split('?')[0]);
  const baseName = path.basename(urlPath);
  if (!baseName || baseName === '.' || baseName === '..' || urlPath !== `/${baseName}`) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  const filePath = path.join(releaseDir, baseName);
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  const stat = fs.statSync(filePath);
  const contentType = baseName.endsWith('.yml')
    ? 'text/yaml; charset=utf-8'
    : baseName.endsWith('.zip')
      ? 'application/zip'
      : 'application/octet-stream';
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': stat.size,
    'Cache-Control': 'no-store',
  });
  fs.createReadStream(filePath).pipe(res);
});

server.listen(port, '127.0.0.1', () => {
  console.log(`Local update test server listening on http://127.0.0.1:${port}`);
  console.log(`Serving: ${releaseDir}`);
  console.log(`Manifest: http://127.0.0.1:${port}/latest-mac.yml`);
});
