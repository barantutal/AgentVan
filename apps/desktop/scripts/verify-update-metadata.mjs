// Verifies electron-builder's macOS auto-update metadata and bundled app-update.yml
// after `npm run desktop:dist`. Fails if either arm64 or x64 ZIP metadata is missing,
// if any referenced file or blockmap is missing, or if app-update.yml is misconfigured.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const releaseDir = process.argv[2] ? path.resolve(process.argv[2]) : path.join(desktopDir, 'release');
const pkg = JSON.parse(fs.readFileSync(path.join(desktopDir, 'package.json'), 'utf8'));

function fail(message) {
  console.error(`Error: ${message}`);
  process.exit(1);
}

const latestMacPath = path.join(releaseDir, 'latest-mac.yml');
if (!fs.existsSync(latestMacPath)) {
  fail(`Missing ${latestMacPath}`);
}

const yamlText = fs.readFileSync(latestMacPath, 'utf8');
const versionMatch = /^version:\s*['"]?([^'"\s]+)['"]?/m.exec(yamlText);
if (!versionMatch || versionMatch[1] !== pkg.version) {
  fail(`latest-mac.yml version (${versionMatch?.[1] ?? 'missing'}) does not match package.json (${pkg.version})`);
}

// Parse file entries from `files:` list in latest-mac.yml without external deps.
const fileEntries = [];
let current = null;
let inFiles = false;
for (const line of yamlText.split(/\r?\n/)) {
  if (/^files:\s*$/.test(line)) {
    inFiles = true;
    continue;
  }
  if (inFiles && /^\S/.test(line)) {
    inFiles = false;
  }
  if (!inFiles) continue;
  const urlMatch = /^\s*-\s+url:\s*(.+)$/.exec(line);
  if (urlMatch) {
    current = { url: urlMatch[1].trim().replace(/^['"]|['"]$/g, ''), sha512: '', size: 0 };
    fileEntries.push(current);
    continue;
  }
  if (!current) continue;
  const shaMatch = /^\s+sha512:\s*(.+)$/.exec(line);
  if (shaMatch) current.sha512 = shaMatch[1].trim().replace(/^['"]|['"]$/g, '');
  const sizeMatch = /^\s+size:\s*(\d+)/.exec(line);
  if (sizeMatch) current.size = Number(sizeMatch[1]);
}

if (fileEntries.length === 0) {
  fail('latest-mac.yml has no entries under files:');
}

const arm64Zip = fileEntries.find((f) => f.url.endsWith('.zip') && f.url.includes('arm64'));
const x64Zip = fileEntries.find((f) => f.url.endsWith('.zip') && f.url.includes('x64') && !f.url.includes('arm64'));

if (!arm64Zip) fail(`latest-mac.yml is missing an arm64 ZIP entry. Found: ${fileEntries.map((f) => f.url).join(', ')}`);
if (!x64Zip) fail(`latest-mac.yml is missing an x64 ZIP entry. Found: ${fileEntries.map((f) => f.url).join(', ')}`);

for (const entry of [arm64Zip, x64Zip]) {
  if (!entry.sha512 || entry.sha512.length < 64) {
    fail(`Missing or invalid sha512 for ${entry.url} in latest-mac.yml`);
  }
  if (!entry.size || entry.size <= 0) {
    fail(`Missing or invalid size for ${entry.url} in latest-mac.yml`);
  }
}

for (const entry of fileEntries) {
  const fullPath = path.join(releaseDir, entry.url);
  if (!fs.existsSync(fullPath)) {
    fail(`Referenced release artifact is missing: ${entry.url}`);
  }
  if (entry.url.endsWith('.zip')) {
    const blockmap = `${fullPath}.blockmap`;
    if (!fs.existsSync(blockmap)) {
      fail(`Missing blockmap for ZIP artifact: ${path.basename(blockmap)}`);
    }
  }
}

for (const bundleRel of ['mac-arm64/AgentVan.app', 'mac/AgentVan.app']) {
  const appUpdatePath = path.join(releaseDir, bundleRel, 'Contents', 'Resources', 'app-update.yml');
  if (!fs.existsSync(appUpdatePath)) {
    fail(`Missing bundled app-update.yml at ${appUpdatePath}`);
  }
  const content = fs.readFileSync(appUpdatePath, 'utf8');
  if (!/^provider:\s*github\b/m.test(content)) fail(`${appUpdatePath} missing provider: github`);
  if (!/^owner:\s*barantutal\b/m.test(content)) fail(`${appUpdatePath} missing owner: barantutal`);
  if (!/^repo:\s*AgentVan\b/m.test(content)) fail(`${appUpdatePath} missing repo: AgentVan`);
  if (/token|secret|password/i.test(content)) fail(`${appUpdatePath} unexpectedly contains credential-like text`);
}

console.log(
  `Verified latest-mac.yml (${pkg.version}): arm64=${arm64Zip.url}, x64=${x64Zip.url}, plus bundled app-update.yml in both macOS app bundles.`,
);
