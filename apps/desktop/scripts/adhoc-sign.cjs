// electron-builder afterPack hook: ad-hoc signs the macOS app.
//
// The app has no Developer ID signature (mac.identity is null, so electron-builder never
// touches the keychain). Without any signature, the Electron binary keeps its linker
// signature, which no longer matches the renamed bundle; on another Mac, Gatekeeper then
// reports the downloaded app as "damaged" with no way to open it. A valid ad-hoc signature
// turns that into the usual "unidentified developer" prompt, which System Settings →
// Privacy & Security → Open Anyway (or `xattr -dr com.apple.quarantine`) gets past.
const { execFileSync } = require('node:child_process');
const path = require('node:path');

exports.default = async function adhocSign(context) {
  if (context.electronPlatformName !== 'darwin') return;
  const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' });
  execFileSync('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' });
};
