// Xcode packages the same phone UI in one self-contained file for offline use.
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const root = fileURLToPath(new URL('./phone/', import.meta.url));
const icon = await readFile(root + 'public/icon-192.png', 'base64');
const [{ output }] = await build({
  root, configFile: false, publicDir: false, envDir: false, mode: 'ios-demo',
  define: {
    'process.env.NODE_ENV': '"production"',
    'import.meta.env.VITE_DEMO_ICON': JSON.stringify('data:image/png;base64,' + icon),
  },
  build: {
    target: 'safari17', write: false, minify: true,
    lib: { entry: root + 'main.tsx', formats: ['iife'], name: 'AgentVanDemo' },
  },
});
const script = output.find(item => item.type === 'chunk' && item.isEntry);
const style = output.find(item => item.fileName.endsWith('.css'));
if (!script || !style || output.length !== 2) throw new Error('Expected a standalone demo script and stylesheet.');
await writeFile(process.argv[2], `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>AgentVan Demo</title>
<style>${style.source}</style>
</head><body><div id="root"></div><script>${script.code.replace(/<\/script/gi, '<\\/script')}</script></body></html>`);
