import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import {
  buildReleaseUrl,
  compareSemver,
  isPrerelease,
  isStrictUpgrade,
  isTrustedReleaseUrl,
  sanitizeReleaseNotes,
} from '../src/update-semver.js';
import {
  detectUpdateEnvironment,
  isHomebrewManagedInstall,
  resolveAppBundlePath,
  verifyDeveloperIdSignature,
} from '../src/update-environment.js';
import { summarizeActiveWork } from '../src/update-safety.js';
import {
  CHECK_INTERVAL_MS,
  INITIAL_CHECK_DELAY_MS,
  createUpdateController,
  loadPreferences,
  validatePreferencesPatch,
} from '../src/updater.js';

const require = createRequire(import.meta.url);
const { MacUpdater } = require('electron-updater/out/MacUpdater.js');

function tempPrefsPath(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentvan-updater-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'update-preferences.json');
}

function createMockUpdater(overrides = {}) {
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    autoDownload: true,
    autoInstallOnAppQuit: true,
    autoRunAppAfterInstall: true,
    allowPrerelease: true,
    allowDowngrade: true,
    channel: 'latest',
    checkCalls: 0,
    downloadCalls: 0,
    quitAndInstallCalls: [],
    async checkForUpdates() {
      this.checkCalls += 1;
      if (overrides.checkForUpdates) return overrides.checkForUpdates.call(this);
      return { updateInfo: { version: '1.2.2' } };
    },
    async downloadUpdate() {
      this.downloadCalls += 1;
      if (overrides.downloadUpdate) return overrides.downloadUpdate.call(this);
      this.emit('download-progress', { percent: 50, bytesPerSecond: 1024 * 1024, transferred: 500, total: 1000 });
      this.emit('update-downloaded', { version: '1.2.3', releaseNotes: '### Highlights\n- Faster updates' });
      return [];
    },
    quitAndInstall(isSilent, isForceRunAfter) {
      this.quitAndInstallCalls.push({ isSilent, isForceRunAfter, autoRunAppAfterInstall: this.autoRunAppAfterInstall });
      if (overrides.quitAndInstall) overrides.quitAndInstall.call(this, isSilent, isForceRunAfter);
    },
  });
}

const eligibleEnv = {
  eligible: true,
  reason: null,
  message: null,
  managedBy: null,
  appBundlePath: '/Applications/AgentVan.app',
};

const silentLogger = { info() {}, warn() {}, error() {} };

// --- SemVer, security & sanitization ---

test('SemVer comparison, downgrade protection, and prerelease filtering', () => {
  assert.equal(compareSemver('1.2.2', '1.2.2'), 0);
  assert.equal(compareSemver('1.2.2', '1.2.3'), -1);
  assert.equal(compareSemver('1.10.0', '1.2.9'), 1);
  assert.equal(compareSemver('1.2.3-rc.1', '1.2.3'), -1);
  assert.equal(isPrerelease('1.2.3-beta.1'), true);
  assert.equal(isPrerelease('1.2.3'), false);

  assert.equal(isStrictUpgrade('1.2.2', '1.2.3'), true);
  assert.equal(isStrictUpgrade('1.2.2', '1.2.2'), false);
  assert.equal(isStrictUpgrade('1.2.2', '1.2.1'), false); // no downgrade
  assert.equal(isStrictUpgrade('1.2.2', '1.2.3-beta.1'), false); // no prerelease on stable
  assert.equal(isStrictUpgrade('1.2.2', 'not-a-version'), false);
});

test('Release URLs strictly restrict to barantutal/AgentVan GitHub Releases', () => {
  assert.equal(buildReleaseUrl('1.2.3'), 'https://github.com/barantutal/AgentVan/releases/tag/v1.2.3');
  assert.equal(buildReleaseUrl('invalid'), 'https://github.com/barantutal/AgentVan/releases/latest');
  assert.equal(isTrustedReleaseUrl('https://github.com/barantutal/AgentVan/releases/tag/v1.2.3'), true);
  assert.equal(isTrustedReleaseUrl('https://evil.example/barantutal/AgentVan/releases'), false);
  assert.equal(isTrustedReleaseUrl('http://github.com/barantutal/AgentVan/releases'), false);
  assert.equal(isTrustedReleaseUrl('javascript:alert(1)'), false);
});

test('Untrusted release notes HTML/XSS is sanitized safely to plain text/Markdown', () => {
  const dirty =
    '<h2>Release 1.2.3</h2><script>alert("xss")</script><style>body{display:none}</style>' +
    '<p>Added <b>auto-updates</b> &amp; <code>latest-mac.yml</code>.</p>' +
    '<ul><li><a href="javascript:evil()">Safe label</a></li></ul><img src=x onerror=alert(1)>';
  const clean = sanitizeReleaseNotes(dirty);
  assert.ok(clean);
  assert.equal(clean.includes('<script'), false);
  assert.equal(clean.includes('alert("xss")'), false);
  assert.equal(clean.includes('onerror'), false);
  assert.equal(clean.includes('javascript:'), false);
  assert.equal(clean.includes('Release 1.2.3'), true);
  assert.equal(clean.includes('auto-updates & `latest-mac.yml`'), true);
  assert.equal(clean.includes('- Safe label'), true);
});

test('IPC preferences validation rejects unknown fields and non-boolean values', () => {
  assert.deepEqual(validatePreferencesPatch({ autoCheck: false, installOnQuit: true }), {
    autoCheck: false,
    installOnQuit: true,
  });
  assert.throws(() => validatePreferencesPatch({ feedUrl: 'https://evil.example' }), /Unsupported/);
  assert.throws(() => validatePreferencesPatch({ channel: 'beta' }), /Unsupported/);
  assert.throws(() => validatePreferencesPatch({ autoDownload: 'yes' }), /boolean/);
  assert.throws(() => validatePreferencesPatch(null), /Invalid/);
});

// --- Production eligibility & Homebrew detection ---

test('Environment eligibility disables updates for Linux, unpackaged, ad-hoc, translocated, DMG, and Homebrew installs', async () => {
  const linux = await detectUpdateEnvironment({ platform: 'linux', isPackaged: true, currentVersion: '1.2.2', env: {} });
  assert.equal(linux.eligible, false);
  assert.equal(linux.reason, 'unsupported-platform');

  const dev = await detectUpdateEnvironment({ platform: 'darwin', isPackaged: false, currentVersion: '1.2.2', env: {} });
  assert.equal(dev.eligible, false);
  assert.equal(dev.reason, 'unpackaged');

  const translocated = await detectUpdateEnvironment({
    platform: 'darwin',
    isPackaged: true,
    execPath: '/private/var/folders/xx/AppTranslocation/ABC/d/AgentVan.app/Contents/MacOS/AgentVan',
    resourcesPath: '/tmp/res',
    currentVersion: '1.2.2',
    env: {},
  });
  assert.equal(translocated.eligible, false);
  assert.equal(translocated.reason, 'translocated');

  const dmg = await detectUpdateEnvironment({
    platform: 'darwin',
    isPackaged: true,
    execPath: '/Volumes/AgentVan 1.2.2/AgentVan.app/Contents/MacOS/AgentVan',
    resourcesPath: '/tmp/res',
    currentVersion: '1.2.2',
    env: {},
  });
  assert.equal(dmg.eligible, false);
  assert.equal(dmg.reason, 'read-only');

  const homebrewFs = {
    existsSync: (p) => p === '/opt/homebrew/Caskroom/agentvan/1.2.2' || p.endsWith('app-update.yml'),
    realpathSync: (p) => p,
    accessSync: () => {},
  };
  const brew = await detectUpdateEnvironment({
    platform: 'darwin',
    isPackaged: true,
    execPath: '/Applications/AgentVan.app/Contents/MacOS/AgentVan',
    resourcesPath: '/Applications/AgentVan.app/Contents/Resources',
    currentVersion: '1.2.2',
    env: {},
    fsApi: homebrewFs,
  });
  assert.equal(brew.eligible, false);
  assert.equal(brew.reason, 'homebrew');
  assert.equal(brew.managedBy, 'homebrew');

  // Stale Homebrew Caskroom from older version must NOT falsely mark a manually installed newer app as Homebrew-managed.
  assert.equal(
    isHomebrewManagedInstall({
      appBundlePath: '/Applications/AgentVan.app',
      currentVersion: '1.2.2',
      fsApi: {
        existsSync: (p) => p === '/opt/homebrew/Caskroom/agentvan/1.2.0',
        realpathSync: (p) => p,
      },
    }),
    false,
  );

  // Ad-hoc signed local build is ineligible.
  const adhocSig = await verifyDeveloperIdSignature('/Applications/AgentVan.app', async () => ({
    ok: true,
    output: 'Identifier=dev.agentvan.desktop\nSignature=adhoc\nTeamIdentifier=not set\n',
  }));
  assert.deepEqual(adhocSig, { valid: false, adhoc: true });

  const prodSig = await verifyDeveloperIdSignature('/Applications/AgentVan.app', async () => ({
    ok: true,
    output: 'Authority=Developer ID Application: Baran Tutal (TEAM123456)\nTeamIdentifier=TEAM123456\n',
  }));
  assert.deepEqual(prodSig, { valid: true, adhoc: false });

  const adhocEnv = await detectUpdateEnvironment({
    platform: 'darwin',
    isPackaged: true,
    execPath: '/Applications/AgentVan.app/Contents/MacOS/AgentVan',
    resourcesPath: '/Applications/AgentVan.app/Contents/Resources',
    currentVersion: '1.2.2',
    env: {},
    fsApi: { existsSync: (p) => p.endsWith('app-update.yml'), realpathSync: (p) => p, accessSync: () => {} },
    verifySignature: async () => ({ valid: false, adhoc: true }),
  });
  assert.equal(adhocEnv.eligible, false);
  assert.equal(adhocEnv.reason, 'unsigned');

  const prodEnv = await detectUpdateEnvironment({
    platform: 'darwin',
    isPackaged: true,
    execPath: '/Applications/AgentVan.app/Contents/MacOS/AgentVan',
    resourcesPath: '/Applications/AgentVan.app/Contents/Resources',
    currentVersion: '1.2.2',
    env: {},
    fsApi: { existsSync: (p) => p.endsWith('app-update.yml'), realpathSync: (p) => p, accessSync: () => {} },
    verifySignature: async () => ({ valid: true, adhoc: false }),
  });
  assert.equal(prodEnv.eligible, true);
  assert.equal(resolveAppBundlePath('/Applications/AgentVan.app/Contents/MacOS/AgentVan'), '/Applications/AgentVan.app');
});

// --- Architecture selection (arm64 vs x64) ---

test('MacUpdater selects arm64 ZIP on Apple Silicon and x64 ZIP on Intel from unified latest-mac.yml entries', () => {
  const files = [
    {
      url: new URL('https://github.com/barantutal/AgentVan/releases/download/v1.2.3/AgentVan-1.2.3-mac-arm64.zip'),
      info: { url: 'AgentVan-1.2.3-mac-arm64.zip', sha512: 'aaa' },
    },
    {
      url: new URL('https://github.com/barantutal/AgentVan/releases/download/v1.2.3/AgentVan-1.2.3-mac-x64.zip'),
      info: { url: 'AgentVan-1.2.3-mac-x64.zip', sha512: 'bbb' },
    },
    {
      url: new URL('https://github.com/barantutal/AgentVan/releases/download/v1.2.3/AgentVan-1.2.3-mac-arm64.dmg'),
      info: { url: 'AgentVan-1.2.3-mac-arm64.dmg', sha512: 'ccc' },
    },
    {
      url: new URL('https://github.com/barantutal/AgentVan/releases/download/v1.2.3/AgentVan-1.2.3-mac-x64.dmg'),
      info: { url: 'AgentVan-1.2.3-mac-x64.dmg', sha512: 'ddd' },
    },
  ];
  const arm64Selected = MacUpdater.filterFilesForArch(files, true).filter((f) => f.info.url.endsWith('.zip'));
  const x64Selected = MacUpdater.filterFilesForArch(files, false).filter((f) => f.info.url.endsWith('.zip'));
  assert.equal(arm64Selected.length, 1);
  assert.equal(arm64Selected[0].info.url, 'AgentVan-1.2.3-mac-arm64.zip');
  assert.equal(x64Selected.length, 1);
  assert.equal(x64Selected[0].info.url, 'AgentVan-1.2.3-mac-x64.zip');
});

// --- Update controller scenarios ---

test('Scenario: up to date when current version matches latest stable', async (t) => {
  const updater = createMockUpdater({ checkForUpdates: async () => ({ updateInfo: { version: '1.2.2' } }) });
  const ctrl = createUpdateController({
    currentVersion: '1.2.2',
    preferencesPath: tempPrefsPath(t),
    environment: eligibleEnv,
    updater,
    logger: silentLogger,
  });

  // Verify hardened electron-updater flags were enforced immediately.
  assert.equal(updater.autoDownload, false);
  assert.equal(updater.autoInstallOnAppQuit, false);
  assert.equal(updater.allowPrerelease, false);
  assert.equal(updater.allowDowngrade, false);

  const status = await ctrl.checkForUpdates({ manual: true });
  assert.equal(status.state, 'up-to-date');
  assert.equal(status.latestVersion, '1.2.2');
  assert.ok(status.lastCheckedAt);
  assert.equal(updater.downloadCalls, 0);
});

test('Scenario: prerelease-only release is ignored on Stable channel', async (t) => {
  const updater = createMockUpdater({ checkForUpdates: async () => ({ updateInfo: { version: '1.3.0-beta.1' } }) });
  const ctrl = createUpdateController({
    currentVersion: '1.2.2',
    preferencesPath: tempPrefsPath(t),
    environment: eligibleEnv,
    updater,
    logger: silentLogger,
  });
  const status = await ctrl.checkForUpdates({ manual: true });
  assert.equal(status.state, 'up-to-date');
  assert.equal(status.latestVersion, '1.2.2');
  assert.equal(updater.downloadCalls, 0);
});

test('Scenario: newer stable release auto-downloads, tracks progress, and transitions to downloaded', async (t) => {
  const updater = createMockUpdater({
    checkForUpdates: async () => ({
      updateInfo: { version: '1.2.3', releaseDate: '2026-12-24T00:00:00Z', releaseNotes: '<p>Bug fixes</p>' },
    }),
  });
  const states = [];
  const ctrl = createUpdateController({
    currentVersion: '1.2.2',
    preferencesPath: tempPrefsPath(t),
    environment: eligibleEnv,
    updater,
    logger: silentLogger,
  });
  ctrl.onStatusChanged((s) => states.push(s.state));

  await ctrl.checkForUpdates({ manual: true });
  // Wait a microtask for background download triggered by autoDownload=true
  await new Promise((r) => setImmediate(r));

  const final = ctrl.getStatus();
  assert.equal(final.state, 'downloaded');
  assert.equal(final.latestVersion, '1.2.3');
  assert.equal(final.canInstall, true);
  assert.equal(final.releaseUrl, 'https://github.com/barantutal/AgentVan/releases/tag/v1.2.3');
  assert.equal(states.includes('checking'), true);
  assert.equal(states.includes('available'), true);
  assert.equal(states.includes('downloading'), true);
  assert.equal(states.includes('downloaded'), true);
});

test('Scenario: offline, GitHub unavailable, rate limit, invalid metadata, interrupted download, verification failure', async (t) => {
  // 1a. Real network failure -> offline (even when wrapped inside GitHubProvider feed error)
  const offlineCtrl = createUpdateController({
    currentVersion: '1.2.2',
    preferencesPath: tempPrefsPath(t),
    environment: eligibleEnv,
    updater: createMockUpdater({
      checkForUpdates: async () => {
        const err = new Error(
          'Cannot parse releases feed: Error: Unable to find latest version on GitHub: net::ERR_INTERNET_DISCONNECTED,\nXML:\n<feed></feed>',
        );
        err.code = 'ERR_UPDATER_INVALID_RELEASE_FEED';
        throw err;
      },
    }),
    logger: silentLogger,
  });
  const offline = await offlineCtrl.checkForUpdates({ manual: true });
  assert.equal(offline.state, 'offline');
  assert.equal(offline.canRetry, true);

  // 1b. Stale false negative from net.isOnline() must NOT block working checks or downloads
  const staleOfflineHintUpdater = createMockUpdater({
    checkForUpdates: async () => ({ updateInfo: { version: '1.2.3' } }),
  });
  const staleOfflineHintCtrl = createUpdateController({
    currentVersion: '1.2.2',
    preferencesPath: tempPrefsPath(t),
    environment: eligibleEnv,
    updater: staleOfflineHintUpdater,
    isOnline: () => false,
    logger: silentLogger,
  });
  staleOfflineHintCtrl.setPreferences({ autoDownload: false });
  const checked = await staleOfflineHintCtrl.checkForUpdates({ manual: true });
  assert.equal(checked.state, 'available');
  assert.equal(staleOfflineHintUpdater.checkCalls, 1);
  const downloaded = await staleOfflineHintCtrl.downloadUpdate();
  assert.equal(downloaded.state, 'downloaded');
  assert.equal(staleOfflineHintUpdater.downloadCalls, 1);

  // 1c. Release notes XML mentioning "offline" must NOT misclassify a feed parse error as offline
  const xmlOfflineWordCtrl = createUpdateController({
    currentVersion: '1.2.2',
    preferencesPath: tempPrefsPath(t),
    environment: eligibleEnv,
    updater: createMockUpdater({
      checkForUpdates: async () => {
        const err = new Error(
          'Cannot parse releases feed: TypeError: missing entry,\nXML:\n<feed><content>Added offline outbox support</content></feed>',
        );
        err.code = 'ERR_UPDATER_INVALID_RELEASE_FEED';
        throw err;
      },
    }),
    isOnline: () => false,
    logger: silentLogger,
  });
  const xmlErr = await xmlOfflineWordCtrl.checkForUpdates({ manual: true });
  assert.equal(xmlErr.state, 'error');
  assert.equal(xmlErr.error?.code, 'invalid-metadata');

  // 1d. retryIfOffline recovers when connectivity returns and respects autoCheck
  let shouldFailOffline = true;
  const recoveringUpdater = createMockUpdater({
    checkForUpdates: async () => {
      if (shouldFailOffline) {
        const err = new Error('getaddrinfo ENOTFOUND github.com');
        err.code = 'ENOTFOUND';
        throw err;
      }
      return { updateInfo: { version: '1.2.2' } };
    },
  });
  const recoverCtrl = createUpdateController({
    currentVersion: '1.2.2',
    preferencesPath: tempPrefsPath(t),
    environment: eligibleEnv,
    updater: recoveringUpdater,
    logger: silentLogger,
  });
  assert.equal((await recoverCtrl.checkForUpdates({ manual: false })).state, 'offline');
  shouldFailOffline = false;
  recoverCtrl.setPreferences({ autoCheck: false });
  assert.equal((await recoverCtrl.retryIfOffline()).state, 'offline');
  assert.equal(recoveringUpdater.checkCalls, 1);
  recoverCtrl.setPreferences({ autoCheck: true });
  assert.equal((await recoverCtrl.retryIfOffline()).state, 'up-to-date');
  assert.equal(recoveringUpdater.checkCalls, 2);
  // Once no longer offline, retryIfOffline is a no-op
  assert.equal((await recoverCtrl.retryIfOffline()).state, 'up-to-date');
  assert.equal(recoveringUpdater.checkCalls, 2);

  // 2. GitHub API unavailable (503) — even if isOnline() falsely returns false
  const downCtrl = createUpdateController({
    currentVersion: '1.2.2',
    preferencesPath: tempPrefsPath(t),
    environment: eligibleEnv,
    isOnline: () => false,
    updater: createMockUpdater({
      checkForUpdates: async () => {
        const err = new Error('Service Unavailable');
        err.statusCode = 503;
        throw err;
      },
    }),
    logger: silentLogger,
  });
  const down = await downCtrl.checkForUpdates({ manual: true });
  assert.equal(down.state, 'error');
  assert.equal(down.error?.code, 'github-unavailable');
  assert.equal(down.canRetry, true);

  // 3. GitHub rate limit (429 / 403)
  const rateCtrl = createUpdateController({
    currentVersion: '1.2.2',
    preferencesPath: tempPrefsPath(t),
    environment: eligibleEnv,
    updater: createMockUpdater({
      checkForUpdates: async () => {
        const err = new Error('API rate limit exceeded');
        err.statusCode = 403;
        throw err;
      },
    }),
    logger: silentLogger,
  });
  const rate = await rateCtrl.checkForUpdates({ manual: true });
  assert.equal(rate.state, 'error');
  assert.equal(rate.error?.code, 'rate-limit');

  // 4. Missing or invalid metadata (404 latest-mac.yml)
  const metaCtrl = createUpdateController({
    currentVersion: '1.2.2',
    preferencesPath: tempPrefsPath(t),
    environment: eligibleEnv,
    updater: createMockUpdater({
      checkForUpdates: async () => {
        const err = new Error('Cannot find latest-mac.yml in the latest release artifacts');
        err.code = 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND';
        throw err;
      },
    }),
    logger: silentLogger,
  });
  const meta = await metaCtrl.checkForUpdates({ manual: true });
  assert.equal(meta.state, 'error');
  assert.equal(meta.error?.code, 'invalid-metadata');

  // 5. Interrupted download
  const interruptedCtrl = createUpdateController({
    currentVersion: '1.2.2',
    preferencesPath: tempPrefsPath(t),
    environment: eligibleEnv,
    updater: createMockUpdater({
      checkForUpdates: async () => ({ updateInfo: { version: '1.2.3' } }),
      downloadUpdate: async () => {
        const err = new Error('read ECONNRESET');
        err.code = 'ECONNRESET';
        throw err;
      },
    }),
    logger: silentLogger,
  });
  interruptedCtrl.setPreferences({ autoDownload: false });
  await interruptedCtrl.checkForUpdates({ manual: true });
  const interrupted = await interruptedCtrl.downloadUpdate();
  assert.equal(interrupted.state, 'error');
  assert.equal(interrupted.error?.code, 'download-interrupted');
  assert.equal(interrupted.canInstall, false);

  // 6. Signature / SHA512 verification failure
  const badSigCtrl = createUpdateController({
    currentVersion: '1.2.2',
    preferencesPath: tempPrefsPath(t),
    environment: eligibleEnv,
    updater: createMockUpdater({
      checkForUpdates: async () => ({ updateInfo: { version: '1.2.3' } }),
      downloadUpdate: async () => {
        throw new Error('sha512 checksum mismatch, expected abc, got def');
      },
    }),
    logger: silentLogger,
  });
  badSigCtrl.setPreferences({ autoDownload: false });
  await badSigCtrl.checkForUpdates({ manual: true });
  const badSig = await badSigCtrl.downloadUpdate();
  assert.equal(badSig.state, 'error');
  assert.equal(badSig.error?.code, 'verification-failed');
  assert.equal(badSig.canInstall, false);
});

test('Scenario: Later postpones and persists per version, and clears after upgrade', async (t) => {
  const prefsPath = tempPrefsPath(t);
  const updater = createMockUpdater({
    checkForUpdates: async () => ({ updateInfo: { version: '1.2.3' } }),
  });
  const ctrl = createUpdateController({
    currentVersion: '1.2.2',
    preferencesPath: prefsPath,
    environment: eligibleEnv,
    updater,
    logger: silentLogger,
  });
  await ctrl.checkForUpdates({ manual: true });
  await new Promise((r) => setImmediate(r));
  assert.equal(ctrl.getStatus().state, 'downloaded');

  const postponed = ctrl.postponeUpdate();
  assert.equal(postponed.state, 'postponed');
  assert.equal(postponed.postponedVersion, '1.2.3');
  assert.equal(postponed.canInstall, true);
  assert.equal(loadPreferences(prefsPath).postponedVersion, '1.2.3');

  // After upgrading to 1.2.3, the postponedVersion is cleared while user preferences persist.
  ctrl.setPreferences({ autoDownload: false });
  const upgraded = createUpdateController({
    currentVersion: '1.2.3',
    preferencesPath: prefsPath,
    environment: eligibleEnv,
    updater: createMockUpdater(),
    logger: silentLogger,
  });
  assert.equal(upgraded.getPreferences().postponedVersion, null);
  assert.equal(upgraded.getPreferences().autoDownload, false);
});

test('Scenario: Restart and Update stops owned daemon before quitAndInstall; installOnQuit uses relaunch=false', async (t) => {
  const order = [];
  const updater = createMockUpdater({
    checkForUpdates: async () => ({ updateInfo: { version: '1.2.3' } }),
    quitAndInstall(isSilent, isForceRunAfter) {
      order.push(`quitAndInstall(${isSilent},${isForceRunAfter})`);
    },
  });
  const ctrl = createUpdateController({
    currentVersion: '1.2.2',
    preferencesPath: tempPrefsPath(t),
    environment: eligibleEnv,
    updater,
    prepareForInstall: async () => {
      order.push('stopDaemon');
    },
    logger: silentLogger,
  });
  await ctrl.checkForUpdates({ manual: true });
  await new Promise((r) => setImmediate(r));
  assert.equal(ctrl.hasReadyInstallOnQuit(), true);

  const res = await ctrl.installUpdate({ relaunch: true });
  assert.equal(res.ok, true);
  assert.deepEqual(order, ['stopDaemon', 'quitAndInstall(false,true)']);

  // Also verify Cmd+Q safe install-on-quit path (relaunch: false) and disabling installOnQuit
  const quitOrder = [];
  const quitUpdater = createMockUpdater({
    checkForUpdates: async () => ({ updateInfo: { version: '1.2.3' } }),
    quitAndInstall(isSilent, isForceRunAfter) {
      quitOrder.push(`quitAndInstall(${isSilent},${isForceRunAfter})`);
    },
  });
  const quitCtrl = createUpdateController({
    currentVersion: '1.2.2',
    preferencesPath: tempPrefsPath(t),
    environment: eligibleEnv,
    updater: quitUpdater,
    prepareForInstall: async () => {
      quitOrder.push('stopDaemon');
    },
    logger: silentLogger,
  });
  await quitCtrl.checkForUpdates({ manual: true });
  await new Promise((r) => setImmediate(r));
  quitCtrl.setPreferences({ installOnQuit: false });
  assert.equal(quitCtrl.hasReadyInstallOnQuit(), false);
  quitCtrl.setPreferences({ installOnQuit: true });
  assert.equal(quitCtrl.hasReadyInstallOnQuit(), true);
  const quitRes = await quitCtrl.installUpdate({ relaunch: false });
  assert.equal(quitRes.ok, true);
  assert.deepEqual(quitOrder, ['stopDaemon', 'quitAndInstall(true,false)']);
});

test('Scenario: disabling autoCheck cancels timers; disabling autoDownload holds at available; single-flight guards concurrent checks', async (t) => {
  const scheduledTimeouts = [];
  const scheduledIntervals = [];
  const clearedIntervals = [];
  let resolveCheck;
  const updater = createMockUpdater({
    checkForUpdates: () =>
      new Promise((resolve) => {
        resolveCheck = () => resolve({ updateInfo: { version: '1.2.3' } });
      }),
  });

  const ctrl = createUpdateController({
    currentVersion: '1.2.2',
    preferencesPath: tempPrefsPath(t),
    environment: eligibleEnv,
    updater,
    setTimeoutFn: (fn, ms) => {
      const id = { fn, ms };
      scheduledTimeouts.push(id);
      return id;
    },
    clearTimeoutFn: () => {},
    setIntervalFn: (fn, ms) => {
      const id = { fn, ms };
      scheduledIntervals.push(id);
      return id;
    },
    clearIntervalFn: (id) => clearedIntervals.push(id),
    logger: silentLogger,
  });

  ctrl.start();
  assert.equal(scheduledTimeouts.length, 1);
  assert.equal(scheduledTimeouts[0].ms, INITIAL_CHECK_DELAY_MS);
  assert.equal(scheduledIntervals.length, 1);
  assert.equal(scheduledIntervals[0].ms, CHECK_INTERVAL_MS);

  // Disable autoCheck -> cancels periodic interval
  ctrl.setPreferences({ autoCheck: false, autoDownload: false });
  assert.equal(clearedIntervals.length, 1);

  // Two concurrent manual checks coalesce into one single call
  const p1 = ctrl.checkForUpdates({ manual: true });
  const p2 = ctrl.checkForUpdates({ manual: true });
  assert.equal(updater.checkCalls, 1);
  resolveCheck();
  const [s1, s2] = await Promise.all([p1, p2]);
  assert.equal(s1.state, 'available');
  assert.equal(s2.state, 'available');
  assert.equal(updater.downloadCalls, 0);
});

test('Scenario: active work analyzer separates interrupting chats/orchestrations/drafts from tmux terminals and external daemon', () => {
  const snapshot = {
    chats: [
      { id: 'c1', agent: 'claude-code', title: 'Refactor auth', status: 'working' },
      { id: 'c2', agent: 'codex', title: 'Run migration', status: 'approval' },
      { id: 'c3', agent: 'claude-code', title: 'Done chat', status: 'idle' },
    ],
    orchestrationRuns: [
      { id: 'o1', goal: 'Add tests across packages', phase: 'running', pendingDecision: null },
      { id: 'o2', goal: 'Review PR diff', phase: 'review', pendingDecision: { kind: 'approve_delivery', title: 'Approve local delivery' } },
      { id: 'o3', goal: 'Completed run', phase: 'done', pendingDecision: null },
    ],
    terminals: [
      { id: 't1', agentKind: 'claude-code', cwd: '/repo', currentSessionId: 's1' },
      { id: 't2', agentKind: 'shell', cwd: '/repo', currentSessionId: null },
    ],
    sessions: [
      { id: 's1', title: 'Fix API bug', status: 'working', attention: { kind: 'permission', message: 'Allow bash?' } },
    ],
  };

  const report = summarizeActiveWork(snapshot, { isExternalDaemon: true, unsavedDraftCount: 2 });
  assert.equal(report.hasInterruptingWork, true);
  assert.equal(report.isExternalDaemon, true);
  // 2 chats (working + approval) + 2 orchestrations (running + pendingDecision) + 1 unsaved drafts summary = 5
  assert.equal(report.interrupting.length, 5);
  assert.equal(report.tmuxSessions.length, 2);
  assert.equal(report.tmuxSessions[0].waitingForApproval, true);
  assert.equal(report.tmuxSessions[1].agentKind, 'shell');

  // When only idle tmux terminals exist, hasInterruptingWork is false, hasAnyActiveWork is true
  const tmuxOnly = summarizeActiveWork(
    {
      chats: [{ id: 'c3', agent: 'claude-code', title: 'Done', status: 'idle' }],
      orchestrationRuns: [],
      terminals: [{ id: 't2', agentKind: 'shell', cwd: '/repo', currentSessionId: null }],
      sessions: [],
    },
    { isExternalDaemon: false, unsavedDraftCount: 0 },
  );
  assert.equal(tmuxOnly.hasInterruptingWork, false);
  assert.equal(tmuxOnly.hasAnyActiveWork, true);
  assert.equal(tmuxOnly.tmuxSessions.length, 1);
});
