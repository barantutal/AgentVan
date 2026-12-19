// electron-builder afterPack hook: falls back to ad-hoc signing on macOS when no
// Developer ID signing identity is available.
//
// When a Developer ID certificate is configured (via CSC_LINK / CSC_NAME or the local
// keychain), this hook steps aside so electron-builder performs full Developer ID signing
// and Apple notarization. Without any signature, the Electron binary keeps its linker
// signature, which no longer matches the renamed bundle and makes Gatekeeper report the
// app as "damaged"; a valid ad-hoc signature avoids that for unsigned local builds.
const { execFileSync } = require('node:child_process');
const path = require('node:path');

function hasDeveloperIdIdentity() {
  if (process.env.CSC_LINK || process.env.CSC_NAME) return true;
  if (process.env.CSC_IDENTITY_AUTO_DISCOVERY === 'false') return false;
  try {
    const out = execFileSync('security', ['find-identity', '-v', '-p', 'codesigning'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out.includes('Developer ID Application:');
  } catch {
    return false;
  }
}

exports.default = async function adhocSign(context) {
  if (context.electronPlatformName !== 'darwin') return;
  if (hasDeveloperIdIdentity()) {
    console.log('Developer ID identity detected; skipping ad-hoc signature so electron-builder signs the app.');
    return;
  }
  const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' });
  execFileSync('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' });
};
