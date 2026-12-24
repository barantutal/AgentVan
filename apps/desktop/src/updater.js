// Main-process auto-update controller for AgentVan Desktop.
// Wraps electron-updater with strict SemVer/prerelease/downgrade enforcement,
// persistent preferences, single-flight concurrency guards, non-blocking startup
// scheduling, error classification, and safe quit/restart handoff.
import fs from 'node:fs';
import path from 'node:path';
import {
  buildReleaseUrl,
  isPrerelease,
  isStrictUpgrade,
  parseSemver,
  sanitizeReleaseNotes,
} from './update-semver.js';

export const INITIAL_CHECK_DELAY_MS = 30_000;
export const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours

/**
 * @typedef {'idle' | 'checking' | 'up-to-date' | 'available' | 'downloading' | 'downloaded' | 'postponed' | 'offline' | 'error' | 'unavailable'} UpdateState
 *
 * @typedef {{
 *   autoCheck: boolean,
 *   autoDownload: boolean,
 *   installOnQuit: boolean,
 *   channel: 'stable',
 *   postponedVersion: string | null
 * }} UpdatePreferences
 *
 * @typedef {{
 *   percent: number,
 *   bytesPerSecond: number,
 *   transferred: number,
 *   total: number
 * }} UpdateProgress
 *
 * @typedef {{
 *   code: 'offline' | 'rate-limit' | 'github-unavailable' | 'invalid-metadata' | 'verification-failed' | 'download-interrupted' | 'unknown',
 *   message: string
 * }} UpdateError
 *
 * @typedef {{
 *   state: UpdateState,
 *   currentVersion: string,
 *   latestVersion: string | null,
 *   releaseDate: string | null,
 *   releaseNotes: string | null,
 *   releaseUrl: string | null,
 *   channel: 'stable',
 *   lastCheckedAt: string | null,
 *   progress: UpdateProgress | null,
 *   error: UpdateError | null,
 *   unavailableReason: import('./update-environment.js').UnavailableReason | null,
 *   unavailableMessage: string | null,
 *   managedBy: 'homebrew' | null,
 *   postponedVersion: string | null,
 *   canCheck: boolean,
 *   canDownload: boolean,
 *   canInstall: boolean,
 *   canRetry: boolean,
 *   isExternalDaemon: boolean
 * }} UpdateStatus
 */

/** @returns {UpdatePreferences} */
export function defaultPreferences() {
  return {
    autoCheck: true,
    autoDownload: true,
    installOnQuit: true,
    channel: 'stable',
    postponedVersion: null,
  };
}

/**
 * Loads update preferences from disk, falling back to safe defaults if missing or corrupt.
 * @param {string} filePath
 * @returns {UpdatePreferences}
 */
export function loadPreferences(filePath) {
  const defaults = defaultPreferences();
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!raw || typeof raw !== 'object') return defaults;
    return {
      autoCheck: typeof raw.autoCheck === 'boolean' ? raw.autoCheck : defaults.autoCheck,
      autoDownload: typeof raw.autoDownload === 'boolean' ? raw.autoDownload : defaults.autoDownload,
      installOnQuit: typeof raw.installOnQuit === 'boolean' ? raw.installOnQuit : defaults.installOnQuit,
      channel: 'stable',
      postponedVersion:
        typeof raw.postponedVersion === 'string' && parseSemver(raw.postponedVersion)
          ? raw.postponedVersion
          : null,
    };
  } catch {
    return defaults;
  }
}

/**
 * Atomically writes preferences to disk with owner-only permissions.
 * @param {string} filePath
 * @param {UpdatePreferences} prefs
 */
export function savePreferences(filePath, prefs) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(prefs, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

/**
 * Classifies an updater error into a structured code and user-friendly message.
 * @param {unknown} err
 * @param {{ isOnline?: () => boolean }} [opts]
 * @returns {UpdateError}
 */
export function classifyUpdateError(err, opts = {}) {
  const rawMessage = err instanceof Error ? err.message : String(err ?? '');
  // GitHubProvider embeds the full Atom XML after `\nXML:\n` in feed parse errors; strip it so
  // words inside release notes (e.g. "offline") never misclassify the actual failure.
  const messageWithoutXml = rawMessage.split(/\r?\nXML:\r?\n/i)[0] ?? rawMessage;
  const code = /** @type {any} */ (err)?.code ?? '';
  const statusCode = /** @type {any} */ (err)?.statusCode;
  const combined = `${code} ${messageWithoutXml}`.toLowerCase();

  // Check explicit network/DNS error codes first (even when wrapped by GitHubProvider).
  if (
    /err_internet_disconnected|err_network_changed|err_name_not_resolved|err_address_unreachable|enotfound|eai_again|enetunreach|ehostunreach|network is unreachable/.test(
      combined,
    )
  ) {
    return {
      code: 'offline',
      message: 'No internet connection. Connect to the internet and try again.',
    };
  }

  if (statusCode === 429 || (statusCode === 403 && /rate.?limit/i.test(combined)) || /rate.?limit|\b429\b/.test(combined)) {
    return {
      code: 'rate-limit',
      message: 'GitHub rate limit reached. Please wait a few minutes and try again.',
    };
  }

  if (
    /sha512|checksum|code signature|codesign|signature verification|invalid signature|cannot verify|integrity/.test(
      combined,
    )
  ) {
    return {
      code: 'verification-failed',
      message:
        'The downloaded update failed integrity or signature verification and was discarded. Try again or download manually from GitHub Releases.',
    };
  }

  if (
    /err_updater_invalid_update_info|err_updater_channel_file_not_found|err_updater_no_checksum|err_updater_no_files_provided|err_updater_zip_file_not_found|err_updater_invalid_release_feed|latest-mac\.yml|yaml|invalid update metadata|cannot parse/.test(
      combined,
    ) ||
    statusCode === 404
  ) {
    return {
      code: 'invalid-metadata',
      message:
        'Update metadata for this release is missing or invalid. You can check GitHub Releases manually.',
    };
  }

  if (
    /econnreset|etimedout|epipe|aborted|premature close|socket hang up|download.*interrupt|timeout|err_connection_reset|err_connection_timed_out|err_timed_out/.test(
      combined,
    )
  ) {
    return {
      code: 'download-interrupted',
      message: 'The update download was interrupted before completing. Retry when your connection is stable.',
    };
  }

  if (
    (typeof statusCode === 'number' && statusCode >= 500) ||
    /\b50[0234]\b|github|err_updater_latest_version_not_found|service unavailable|bad gateway/.test(combined)
  ) {
    return {
      code: 'github-unavailable',
      message: 'Could not reach GitHub Releases right now. Please try again later.',
    };
  }

  // Only consult net.isOnline() as a last-resort hint when the error had no more specific cause,
  // because Chromium's network status can falsely report offline on macOS after sleep or VPN changes.
  if (opts.isOnline?.() === false) {
    return {
      code: 'offline',
      message: 'No internet connection. Connect to the internet and try again.',
    };
  }

  return {
    code: 'unknown',
    message: 'Could not complete the update check. Please try again or download the latest release from GitHub.',
  };
}

/**
 * Validates and extracts allowed preference fields from an untrusted IPC payload.
 * @param {unknown} patch
 * @returns {Partial<Pick<UpdatePreferences, 'autoCheck' | 'autoDownload' | 'installOnQuit'>>}
 */
export function validatePreferencesPatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('Invalid update preferences payload.');
  }
  const allowed = new Set(['autoCheck', 'autoDownload', 'installOnQuit']);
  /** @type {Partial<Pick<UpdatePreferences, 'autoCheck' | 'autoDownload' | 'installOnQuit'>>} */
  const out = {};
  for (const [key, value] of Object.entries(patch)) {
    if (!allowed.has(key)) {
      throw new Error(`Unsupported update preference: ${key}`);
    }
    if (typeof value !== 'boolean') {
      throw new Error(`Update preference "${key}" must be a boolean.`);
    }
    out[/** @type {'autoCheck' | 'autoDownload' | 'installOnQuit'} */ (key)] = value;
  }
  return out;
}

/**
 * Creates the auto-update controller.
 *
 * @param {{
 *   currentVersion: string,
 *   preferencesPath: string,
 *   environment: import('./update-environment.js').UpdateEnvironment,
 *   updater?: {
 *     autoDownload: boolean,
 *     autoInstallOnAppQuit: boolean,
 *     autoRunAppAfterInstall: boolean,
 *     allowPrerelease: boolean,
 *     allowDowngrade: boolean,
 *     channel?: string,
 *     on(event: string, listener: (...args: any[]) => void): any,
 *     removeAllListeners?(event?: string): any,
 *     checkForUpdates(): Promise<any>,
 *     downloadUpdate(): Promise<any>,
 *     quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void,
 *   } | null,
 *   isOnline?: () => boolean,
 *   isExternalDaemon?: () => boolean,
 *   prepareForInstall?: () => Promise<void>,
 *   now?: () => Date,
 *   setTimeoutFn?: typeof setTimeout,
 *   clearTimeoutFn?: typeof clearTimeout,
 *   setIntervalFn?: typeof setInterval,
 *   clearIntervalFn?: typeof clearInterval,
 *   initialDelayMs?: number,
 *   intervalMs?: number,
 *   logger?: { info?: (...args: any[]) => void, warn?: (...args: any[]) => void, error?: (...args: any[]) => void }
 * }} opts
 */
export function createUpdateController(opts) {
  const {
    currentVersion,
    preferencesPath,
    environment,
    updater = null,
    isOnline = () => true,
    isExternalDaemon = () => false,
    prepareForInstall = async () => {},
    now = () => new Date(),
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval,
    initialDelayMs = INITIAL_CHECK_DELAY_MS,
    intervalMs = CHECK_INTERVAL_MS,
    logger = console,
  } = opts;

  let preferences = loadPreferences(preferencesPath);
  // If the user has upgraded past or onto a previously postponed version, clear the stale postponement.
  if (preferences.postponedVersion && !isStrictUpgrade(currentVersion, preferences.postponedVersion)) {
    preferences = { ...preferences, postponedVersion: null };
    try {
      savePreferences(preferencesPath, preferences);
    } catch {
      // Non-fatal if profile directory is read-only.
    }
  }

  /** @type {Set<(status: UpdateStatus) => void>} */
  const listeners = new Set();

  /** @type {UpdateState} */
  let state = environment.eligible && updater ? 'idle' : 'unavailable';
  /** @type {string | null} */
  let latestVersion = null;
  /** @type {string | null} */
  let releaseDate = null;
  /** @type {string | null} */
  let releaseNotes = null;
  /** @type {string | null} */
  let releaseUrl = null;
  /** @type {string | null} */
  let lastCheckedAt = null;
  /** @type {UpdateProgress | null} */
  let progress = null;
  /** @type {UpdateError | null} */
  let error = null;
  /** @type {string | null} */
  let downloadedVersion = null;
  let installing = false;
  let installingForQuit = false;

  /** @type {Promise<UpdateStatus> | null} */
  let activeCheck = null;
  /** @type {Promise<UpdateStatus> | null} */
  let activeDownload = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let initialTimer = null;
  /** @type {ReturnType<typeof setInterval> | null} */
  let periodicTimer = null;
  let disposed = false;

  /** @returns {UpdateStatus} */
  function getStatus() {
    const eligible = environment.eligible && Boolean(updater);
    const hasDownload =
      downloadedVersion !== null &&
      latestVersion === downloadedVersion &&
      (state === 'downloaded' || state === 'postponed');
    return {
      state,
      currentVersion,
      latestVersion,
      releaseDate,
      releaseNotes,
      releaseUrl,
      channel: 'stable',
      lastCheckedAt,
      progress: progress ? { ...progress } : null,
      error: error ? { ...error } : null,
      unavailableReason: eligible ? null : (environment.reason ?? 'disabled'),
      unavailableMessage: eligible ? null : (environment.message ?? 'Automatic updates are unavailable.'),
      managedBy: environment.managedBy,
      postponedVersion: preferences.postponedVersion,
      canCheck: eligible && state !== 'checking' && state !== 'downloading' && !installing,
      canDownload: eligible && state === 'available' && !activeDownload && !installing,
      canInstall: eligible && hasDownload && !installing,
      canRetry: eligible && (state === 'error' || state === 'offline') && !installing,
      isExternalDaemon: isExternalDaemon(),
    };
  }

  function emit() {
    const snapshot = getStatus();
    for (const listener of listeners) {
      try {
        listener(snapshot);
      } catch (err) {
        logger.error?.('[updater] status listener error:', err);
      }
    }
  }

  function clearSchedules() {
    if (initialTimer !== null) {
      clearTimeoutFn(initialTimer);
      initialTimer = null;
    }
    if (periodicTimer !== null) {
      clearIntervalFn(periodicTimer);
      periodicTimer = null;
    }
  }

  function syncSchedules() {
    clearSchedules();
    if (disposed || !environment.eligible || !updater || !preferences.autoCheck) return;
    periodicTimer = setIntervalFn(() => {
      if (!disposed && preferences.autoCheck) {
        void checkForUpdates({ manual: false });
      }
    }, intervalMs);
    periodicTimer?.unref?.();
  }

  function start() {
    if (disposed || !environment.eligible || !updater) return;
    syncSchedules();
    if (preferences.autoCheck) {
      initialTimer = setTimeoutFn(() => {
        initialTimer = null;
        if (!disposed && preferences.autoCheck) {
          void checkForUpdates({ manual: false });
        }
      }, initialDelayMs);
      initialTimer?.unref?.();
    }
  }

  /** @param {unknown} rawInfo */
  function applyAvailableUpdate(rawInfo) {
    const info = /** @type {any} */ (rawInfo);
    const candidateVersion = typeof info?.version === 'string' ? parseSemver(info.version)?.normalized ?? null : null;

    // Defense in depth: reject malformed, prerelease, or downgrade/equal versions.
    if (!candidateVersion) {
      state = 'error';
      error = {
        code: 'invalid-metadata',
        message: 'Received invalid update version metadata from GitHub Releases.',
      };
      progress = null;
      emit();
      return { accepted: false };
    }

    if (isPrerelease(candidateVersion)) {
      logger.info?.(`[updater] ignoring prerelease ${candidateVersion} on stable channel`);
      state = 'up-to-date';
      latestVersion = currentVersion;
      error = null;
      progress = null;
      emit();
      return { accepted: false };
    }

    if (!isStrictUpgrade(currentVersion, candidateVersion, { allowPrerelease: false })) {
      logger.info?.(`[updater] ignoring non-upgrade version ${candidateVersion} (current ${currentVersion})`);
      state = 'up-to-date';
      latestVersion = currentVersion;
      error = null;
      progress = null;
      emit();
      return { accepted: false };
    }

    latestVersion = candidateVersion;
    releaseDate = typeof info?.releaseDate === 'string' ? info.releaseDate : null;
    releaseNotes = sanitizeReleaseNotes(info?.releaseNotes);
    releaseUrl = buildReleaseUrl(candidateVersion);
    error = null;

    if (downloadedVersion === candidateVersion) {
      state = preferences.postponedVersion === candidateVersion ? 'postponed' : 'downloaded';
      progress = { percent: 100, bytesPerSecond: 0, transferred: 0, total: 0 };
      emit();
      return { accepted: false, alreadyDownloaded: true };
    }

    state = 'available';
    progress = null;
    emit();
    return { accepted: true };
  }

  if (environment.eligible && updater) {
    // Enforce safe updater settings: we explicitly orchestrate download & quit-install.
    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = false;
    updater.autoRunAppAfterInstall = true;
    updater.allowPrerelease = false;
    updater.allowDowngrade = false;
    if ('channel' in updater) updater.channel = 'latest';

    updater.on('download-progress', (p) => {
      if (state !== 'downloading') return;
      const percent = Number.isFinite(p?.percent) ? Math.max(0, Math.min(100, Math.round(p.percent * 10) / 10)) : 0;
      progress = {
        percent,
        bytesPerSecond: Number.isFinite(p?.bytesPerSecond) ? Math.max(0, Math.round(p.bytesPerSecond)) : 0,
        transferred: Number.isFinite(p?.transferred) ? Math.max(0, Math.round(p.transferred)) : 0,
        total: Number.isFinite(p?.total) ? Math.max(0, Math.round(p.total)) : 0,
      };
      emit();
    });

    updater.on('update-downloaded', (info) => {
      const version = parseSemver(info?.version)?.normalized ?? latestVersion;
      if (!version || !isStrictUpgrade(currentVersion, version, { allowPrerelease: false })) {
        logger.warn?.('[updater] discarding downloaded update that does not pass SemVer upgrade validation');
        downloadedVersion = null;
        state = 'error';
        error = {
          code: 'verification-failed',
          message: 'Downloaded update version did not match a valid upgrade.',
        };
        progress = null;
        emit();
        return;
      }
      downloadedVersion = version;
      latestVersion = version;
      if (typeof info?.releaseDate === 'string') releaseDate = info.releaseDate;
      const notes = sanitizeReleaseNotes(info?.releaseNotes);
      if (notes) releaseNotes = notes;
      releaseUrl = buildReleaseUrl(version);
      progress = {
        percent: 100,
        bytesPerSecond: 0,
        transferred: progress?.total ?? 0,
        total: progress?.total ?? 0,
      };
      error = null;
      state = preferences.postponedVersion === version ? 'postponed' : 'downloaded';
      emit();
    });

    updater.on('error', (err) => {
      // Errors triggered during an active check or download are handled by those promises;
      // this listener captures asynchronous Squirrel.Mac native errors.
      if (activeCheck || activeDownload) return;
      const wasInstallingForQuit = installing && installingForQuit;
      installing = false;
      installingForQuit = false;
      const classified = classifyUpdateError(err, { isOnline });
      logger.warn?.('[updater] async updater error:', err);
      error = classified;
      state = classified.code === 'offline' ? 'offline' : 'error';
      progress = null;
      emit();
      if (wasInstallingForQuit) {
        opts.onQuitInstallFailed?.(classified);
      }
    });
  }

  /**
   * Checks for updates. Single-flight: returns the in-flight promise if already checking or downloading.
   * @param {{ manual?: boolean }} [options]
   * @returns {Promise<UpdateStatus>}
   */
  async function checkForUpdates(options = {}) {
    if (!environment.eligible || !updater) return getStatus();
    if (installing) return getStatus();
    if (activeCheck) return activeCheck;
    if (activeDownload) return getStatus();

    const run = (async () => {
      // Never short-circuit on `isOnline()`: Electron's `net.isOnline()` can falsely report offline
      // on macOS after sleep/wake or with VPN/virtual interfaces. Attempt the actual request instead;
      // real offline failures are classified cleanly by `classifyUpdateError`.
      // If an update is already downloaded and this is a background check, keep ready state unless manual.
      const hadDownloaded = downloadedVersion;
      const prevState = state;
      state = 'checking';
      error = null;
      emit();

      try {
        const result = await updater.checkForUpdates();
        lastCheckedAt = now().toISOString();
        const info = result?.updateInfo;

        if (!info || typeof info.version !== 'string') {
          if (hadDownloaded) {
            state = prevState;
          } else {
            state = 'up-to-date';
            latestVersion = currentVersion;
          }
          emit();
          return getStatus();
        }

        const parsed = parseSemver(info.version);
        if (!parsed) {
          state = 'error';
          error = {
            code: 'invalid-metadata',
            message: 'Update metadata contained an invalid version number.',
          };
          emit();
          return getStatus();
        }

        if (isPrerelease(parsed.normalized)) {
          state = hadDownloaded ? (preferences.postponedVersion === hadDownloaded ? 'postponed' : 'downloaded') : 'up-to-date';
          latestVersion = hadDownloaded ?? currentVersion;
          emit();
          return getStatus();
        }

        if (!isStrictUpgrade(currentVersion, parsed.normalized, { allowPrerelease: false })) {
          state = 'up-to-date';
          latestVersion = currentVersion;
          downloadedVersion = null;
          releaseDate = null;
          releaseNotes = null;
          releaseUrl = null;
          progress = null;
          error = null;
          emit();
          return getStatus();
        }

        const outcome = applyAvailableUpdate(info);
        if (outcome.accepted && preferences.autoDownload) {
          // Trigger background download without failing checkForUpdates if download fails later.
          void downloadUpdate();
        }
        return getStatus();
      } catch (err) {
        lastCheckedAt = now().toISOString();
        const classified = classifyUpdateError(err, { isOnline });
        logger.warn?.(`[updater] check failed (${options.manual ? 'manual' : 'auto'}):`, err);
        if (hadDownloaded && !options.manual) {
          // Keep the already-downloaded update ready on silent background check failures.
          state = preferences.postponedVersion === hadDownloaded ? 'postponed' : 'downloaded';
        } else {
          error = classified;
          state = classified.code === 'offline' ? 'offline' : 'error';
          progress = null;
        }
        emit();
        return getStatus();
      } finally {
        activeCheck = null;
      }
    })();

    activeCheck = run;
    return run;
  }

  /**
   * Downloads an available update in the background. Single-flight.
   * @returns {Promise<UpdateStatus>}
   */
  async function downloadUpdate() {
    if (!environment.eligible || !updater) return getStatus();
    if (installing) return getStatus();
    if (activeDownload) return activeDownload;
    if (downloadedVersion && downloadedVersion === latestVersion) return getStatus();
    if (state !== 'available' && !(state === 'error' && latestVersion)) return getStatus();

    const run = (async () => {
      state = 'downloading';
      error = null;
      progress = { percent: 0, bytesPerSecond: 0, transferred: 0, total: 0 };
      emit();

      try {
        await updater.downloadUpdate();
        // If the updater resolved without emitting `update-downloaded` (e.g. simple mock),
        // finalize the downloaded state safely.
        if (state === 'downloading' && latestVersion && isStrictUpgrade(currentVersion, latestVersion)) {
          downloadedVersion = latestVersion;
          progress = {
            percent: 100,
            bytesPerSecond: 0,
            transferred: progress?.total ?? 0,
            total: progress?.total ?? 0,
          };
          state = preferences.postponedVersion === downloadedVersion ? 'postponed' : 'downloaded';
          emit();
        }
        return getStatus();
      } catch (err) {
        const classified = classifyUpdateError(err, { isOnline });
        logger.warn?.('[updater] download failed:', err);
        downloadedVersion = null;
        error = classified;
        state = classified.code === 'offline' ? 'offline' : 'error';
        progress = null;
        emit();
        return getStatus();
      } finally {
        activeDownload = null;
      }
    })();

    activeDownload = run;
    return run;
  }

  /**
   * Postpones the currently downloaded update ("Later"), remembering the version so
   * the notification banner does not reappear for the same release.
   */
  function postponeUpdate() {
    if (!environment.eligible || !updater) return getStatus();
    const version = downloadedVersion ?? latestVersion;
    if (!version) return getStatus();
    preferences = { ...preferences, postponedVersion: version };
    try {
      savePreferences(preferencesPath, preferences);
    } catch (err) {
      logger.warn?.('[updater] failed to save postponed version:', err);
    }
    if (downloadedVersion === version) {
      state = 'postponed';
      emit();
    }
    return getStatus();
  }

  /**
   * Persists a validated preference patch and updates timers accordingly.
   * @param {unknown} patch
   */
  function setPreferences(patch) {
    const validated = validatePreferencesPatch(patch);
    const prevAutoCheck = preferences.autoCheck;
    const prevAutoDownload = preferences.autoDownload;
    preferences = { ...preferences, ...validated, channel: 'stable' };
    savePreferences(preferencesPath, preferences);

    if (preferences.autoCheck !== prevAutoCheck) {
      syncSchedules();
    }
    // If the user just turned ON autoDownload while an update is already available, start downloading.
    if (!prevAutoDownload && preferences.autoDownload && state === 'available') {
      void downloadUpdate();
    }
    emit();
    return { ...preferences };
  }

  /** @returns {UpdatePreferences} */
  function getPreferences() {
    return { ...preferences };
  }

  /**
   * Returns true if a verified downloaded update is ready and `installOnQuit` is enabled.
   */
  function hasReadyInstallOnQuit() {
    return Boolean(
      environment.eligible &&
        updater &&
        preferences.installOnQuit &&
        downloadedVersion &&
        (state === 'downloaded' || state === 'postponed') &&
        !installing,
    );
  }

  /**
   * Runs graceful shutdown preparation (stopping the owned daemon / closing SQLite)
   * and invokes Squirrel.Mac / electron-updater installation.
   * @param {{ relaunch?: boolean }} [options]
   * @returns {Promise<{ ok: boolean, error?: string }>}
   */
  async function installUpdate(options = {}) {
    const relaunch = options.relaunch !== false;
    if (!environment.eligible || !updater) {
      return { ok: false, error: environment.message ?? 'Updates are unavailable.' };
    }
    if (!downloadedVersion || (state !== 'downloaded' && state !== 'postponed')) {
      return { ok: false, error: 'No downloaded update is ready to install.' };
    }
    if (installing) {
      return { ok: false, error: 'Update installation is already in progress.' };
    }

    installing = true;
    installingForQuit = !relaunch;
    clearSchedules();
    emit();

    try {
      await prepareForInstall();
      updater.autoRunAppAfterInstall = relaunch;
      updater.quitAndInstall(!relaunch, relaunch);
      return { ok: true };
    } catch (err) {
      installing = false;
      installingForQuit = false;
      const classified = classifyUpdateError(err, { isOnline });
      error = classified;
      state = 'error';
      emit();
      return { ok: false, error: classified.message };
    }
  }

  /**
   * Re-checks for updates when connectivity recovers (e.g. after wake from sleep or browser `online` event),
   * only if the controller is currently stuck in the `offline` state and automatic checks are enabled.
   * @returns {Promise<UpdateStatus>}
   */
  async function retryIfOffline() {
    if (disposed || !environment.eligible || !updater) return getStatus();
    if (state !== 'offline' || !preferences.autoCheck) return getStatus();
    return checkForUpdates({ manual: false });
  }

  /** @param {(status: UpdateStatus) => void} listener */
  function onStatusChanged(listener) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function dispose() {
    disposed = true;
    clearSchedules();
    listeners.clear();
  }

  return {
    start,
    dispose,
    getStatus,
    getPreferences,
    setPreferences,
    checkForUpdates,
    retryIfOffline,
    downloadUpdate,
    postponeUpdate,
    installUpdate,
    hasReadyInstallOnQuit,
    onStatusChanged,
  };
}
