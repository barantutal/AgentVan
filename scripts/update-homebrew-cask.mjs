#!/usr/bin/env node
// Updates Casks/agentvan.rb with the version and macOS DMG SHA256 hashes from SHA256SUMS.txt.
// Usage: node scripts/update-homebrew-cask.mjs <version> <path-to-SHA256SUMS.txt>
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [rawVersion, sumsPath] = process.argv.slice(2);
if (!rawVersion || !sumsPath) {
  console.error('Usage: node scripts/update-homebrew-cask.mjs <version> <SHA256SUMS.txt>');
  process.exit(1);
}

const version = rawVersion.replace(/^v/, '');
const sums = fs.readFileSync(sumsPath, 'utf8');

function findHash(filename) {
  for (const line of sums.split(/\r?\n/)) {
    const match = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line.trim());
    if (match && path.basename(match[2].trim()) === filename) return match[1].toLowerCase();
  }
  throw new Error(`Could not find SHA256 for ${filename} in ${sumsPath}`);
}

const armSha = findHash(`AgentVan-${version}-mac-arm64.dmg`);
const intelSha = findHash(`AgentVan-${version}-mac-x64.dmg`);

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const caskFile = path.join(root, 'Casks', 'agentvan.rb');
let content = fs.readFileSync(caskFile, 'utf8');

content = content
  .replace(/version\s+"[^"]+"/, `version "${version}"`)
  .replace(/arm:\s+"[0-9a-f]{64}"/, `arm:   "${armSha}"`)
  .replace(/intel:\s+"[0-9a-f]{64}"/, `intel: "${intelSha}"`);

fs.writeFileSync(caskFile, content);
console.log(`Updated Casks/agentvan.rb to v${version} (arm64: ${armSha.slice(0, 12)}…, x64: ${intelSha.slice(0, 12)}…)`);
