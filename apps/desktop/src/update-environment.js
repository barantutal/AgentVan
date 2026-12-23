// Determines whether in-app auto-updates are eligible for the current AgentVan Desktop build
// and detects Homebrew Cask installations so in-app updates do not conflict with Homebrew.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const HOMEBREW_UPDATE_COMMANDS = [
  'brew update',
  'brew upgrade --cask barantutal/agentvan/agentvan',
];

const CASKROOM_ROOTS = [
  '/opt/homebrew/Caskroom/agentvan',
  '/usr/local/Caskroom/agentvan',
];

/**
 * @typedef {'homebrew' | 'unsupported-platform' | 'unpackaged' | 'unsigned' | 'translocated' | 'read-only' | 'disabled'} UnavailableReason
 * @typedef {{
 *   eligible: boolean,
 *   reason: UnavailableReason | null,
 *   message: string | null,
 *   managedBy: 'homebrew' | null,
 *   appBundlePath: string | null
 * }} UpdateEnvironment
 */

/**
 * Resolves the enclosing `.app` bundle path from an executable path inside `*.app/Contents/MacOS/...`.
 * @param {string} execPath
 * @returns {string | null}
 */
export function resolveAppBundlePath(execPath) {
  if (typeof execPath !== 'string' || !execPath) return null;
  const marker = `${path.sep}Contents${path.sep}MacOS${path.sep}`;
  const idx = execPath.indexOf(marker);
  if (idx < 0) return null;
  const bundle = execPath.slice(0, idx);
  return bundle.endsWith('.app') ? bundle : null;
}

/**
 * Detects whether this macOS `.app` installation is managed by Homebrew Cask.
 *
 * Strategy (avoids false positives on stale Caskroom leftovers):
 * 1. If the bundle's realpath is directly inside a Homebrew Caskroom directory, it is Homebrew-managed.
 * 2. If the bundle is in `/Applications/AgentVan.app` or `~/Applications/AgentVan.app` AND a Homebrew
 *    Caskroom receipt exists for the running version (`<caskroom>/<version>` or `<caskroom>/.metadata/<version>`),
 *    it is Homebrew-managed.
 *
 * @param {{
 *   appBundlePath: string | null,
 *   currentVersion: string,
 *   homeDir?: string,
 *   caskroomRoots?: string[],
 *   fsApi?: Pick<typeof fs, 'existsSync' | 'realpathSync'>
 * }} opts
 * @returns {boolean}
 */
export function isHomebrewManagedInstall(opts) {
  const {
    appBundlePath,
    currentVersion,
    homeDir = os.homedir(),
    caskroomRoots = CASKROOM_ROOTS,
    fsApi = fs,
  } = opts;
  if (!appBundlePath) return false;

  let resolved = appBundlePath;
  try {
    resolved = fsApi.realpathSync(appBundlePath);
  } catch {
    // Keep original path if realpath fails.
  }

  for (const root of caskroomRoots) {
    const normalizedRoot = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
    if (resolved === root || resolved.startsWith(normalizedRoot)) {
      return true;
    }
  }

  const standardLocations = new Set([
    '/Applications/AgentVan.app',
    path.join(homeDir, 'Applications', 'AgentVan.app'),
  ]);
  if (!standardLocations.has(appBundlePath) && !standardLocations.has(resolved)) {
    return false;
  }

  const cleanVersion = typeof currentVersion === 'string' ? currentVersion.replace(/^v/, '').trim() : '';
  if (!cleanVersion) return false;

  for (const root of caskroomRoots) {
    if (
      fsApi.existsSync(path.join(root, cleanVersion)) ||
      fsApi.existsSync(path.join(root, '.metadata', cleanVersion))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Inspects macOS code signature output from `codesign -dvv <bundle>`.
 * Requires a Developer ID Application authority and rejects ad-hoc / unsigned bundles.
 * @param {string} appBundlePath
 * @param {(file: string, args: string[]) => Promise<{ ok: boolean, output: string }>} [runCodesign]
 * @returns {Promise<{ valid: boolean, adhoc: boolean }>}
 */
export async function verifyDeveloperIdSignature(appBundlePath, runCodesign = defaultRunCodesign) {
  const result = await runCodesign('/usr/bin/codesign', ['-dvv', appBundlePath]);
  if (!result.ok) return { valid: false, adhoc: false };
  const output = result.output;
  const isAdhoc = /Signature=adhoc/i.test(output);
  const hasDeveloperId = /Authority=Developer ID Application:/i.test(output);
  const hasTeamId = /TeamIdentifier=(?!not set\b)[A-Z0-9]+/i.test(output);
  return { valid: !isAdhoc && hasDeveloperId && hasTeamId, adhoc: isAdhoc };
}

/**
 * @param {string} file
 * @param {string[]} args
 * @returns {Promise<{ ok: boolean, output: string }>}
 */
function defaultRunCodesign(file, args) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 5000, encoding: 'utf8' }, (err, stdout, stderr) => {
      resolve({ ok: !err, output: `${stdout ?? ''}\n${stderr ?? ''}` });
    });
  });
}

/**
 * Evaluates whether automatic updates should be active for this process.
 * @param {{
 *   platform?: NodeJS.Platform,
 *   isPackaged: boolean,
 *   execPath?: string,
 *   resourcesPath?: string,
 *   currentVersion: string,
 *   env?: NodeJS.ProcessEnv,
 *   homeDir?: string,
 *   caskroomRoots?: string[],
 *   fsApi?: Pick<typeof fs, 'existsSync' | 'realpathSync' | 'accessSync'>,
 *   verifySignature?: (appBundlePath: string) => Promise<{ valid: boolean, adhoc: boolean }>
 * }} opts
 * @returns {Promise<UpdateEnvironment>}
 */
export async function detectUpdateEnvironment(opts) {
  const {
    platform = process.platform,
    isPackaged,
    execPath = process.execPath,
    resourcesPath = process.resourcesPath ?? '',
    currentVersion,
    env = process.env,
    homeDir = os.homedir(),
    caskroomRoots = CASKROOM_ROOTS,
    fsApi = fs,
    verifySignature = verifyDeveloperIdSignature,
  } = opts;

  if (env.NODE_ENV === 'test' || env.AGENTVAN_DISABLE_AUTO_UPDATE === '1') {
    return {
      eligible: false,
      reason: 'disabled',
      message: 'Automatic updates are disabled in this environment.',
      managedBy: null,
      appBundlePath: null,
    };
  }

  if (platform !== 'darwin') {
    return {
      eligible: false,
      reason: 'unsupported-platform',
      message: 'In-app automatic updates are currently available on macOS. Download new releases from GitHub Releases.',
      managedBy: null,
      appBundlePath: null,
    };
  }

  if (!isPackaged) {
    return {
      eligible: false,
      reason: 'unpackaged',
      message: 'Automatic updates are disabled in development and preview builds.',
      managedBy: null,
      appBundlePath: null,
    };
  }

  const appBundlePath = resolveAppBundlePath(execPath);
  if (!appBundlePath) {
    return {
      eligible: false,
      reason: 'unpackaged',
      message: 'Automatic updates require running from the packaged AgentVan.app bundle.',
      managedBy: null,
      appBundlePath: null,
    };
  }

  if (appBundlePath.includes('/AppTranslocation/')) {
    return {
      eligible: false,
      reason: 'translocated',
      message: 'Move AgentVan.app into /Applications and reopen it to enable automatic updates.',
      managedBy: null,
      appBundlePath,
    };
  }

  if (appBundlePath.startsWith('/Volumes/')) {
    return {
      eligible: false,
      reason: 'read-only',
      message: 'AgentVan is running from a disk image. Copy AgentVan.app to /Applications to enable automatic updates.',
      managedBy: null,
      appBundlePath,
    };
  }

  if (isHomebrewManagedInstall({ appBundlePath, currentVersion, homeDir, caskroomRoots, fsApi })) {
    return {
      eligible: false,
      reason: 'homebrew',
      message: 'This installation is managed by Homebrew. Update AgentVan with Homebrew to keep cask records in sync.',
      managedBy: 'homebrew',
      appBundlePath,
    };
  }

  const appUpdateYml = path.join(resourcesPath, 'app-update.yml');
  if (!resourcesPath || !fsApi.existsSync(appUpdateYml)) {
    return {
      eligible: false,
      reason: 'unpackaged',
      message: 'Update configuration is not present in this build.',
      managedBy: null,
      appBundlePath,
    };
  }

  const signature = await verifySignature(appBundlePath);
  if (!signature.valid) {
    return {
      eligible: false,
      reason: 'unsigned',
      message: signature.adhoc
        ? 'Automatic updates are disabled for locally ad-hoc signed builds. Install an official GitHub Release to enable automatic updates.'
        : 'Automatic updates require a Developer ID signed production build.',
      managedBy: null,
      appBundlePath,
    };
  }

  try {
    fsApi.accessSync(path.dirname(appBundlePath), fs.constants.W_OK);
  } catch {
    return {
      eligible: false,
      reason: 'read-only',
      message: 'AgentVan does not have write permission to update its installation folder. Install updates manually from GitHub Releases.',
      managedBy: null,
      appBundlePath,
    };
  }

  return {
    eligible: true,
    reason: null,
    message: null,
    managedBy: null,
    appBundlePath,
  };
}
