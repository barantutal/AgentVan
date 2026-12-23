import assert from 'node:assert/strict';
import test from 'node:test';
import {
  collectActiveWork,
  formatBytes,
  formatLastChecked,
  hasUpdateIndicator,
  isDesktopUpdatesAvailable,
  shouldShowUpdateToast,
  updateStatusLabel,
} from '../src/updates.ts';

function sampleStatus(overrides = {}) {
  return {
    state: 'up-to-date',
    currentVersion: '1.2.2',
    latestVersion: '1.2.2',
    releaseDate: null,
    releaseNotes: null,
    releaseUrl: null,
    channel: 'stable',
    lastCheckedAt: null,
    progress: null,
    error: null,
    unavailableReason: null,
    unavailableMessage: null,
    managedBy: null,
    postponedVersion: null,
    canCheck: true,
    canDownload: false,
    canInstall: false,
    canRetry: false,
    isExternalDaemon: false,
    ...overrides,
  };
}

test('Desktop-only guard hides updates in browser and mobile clients', () => {
  assert.equal(isDesktopUpdatesAvailable(undefined), false);
  assert.equal(isDesktopUpdatesAvailable({}), false);
  assert.equal(isDesktopUpdatesAvailable({ agentvanDesktop: {} }), false);
  assert.equal(
    isDesktopUpdatesAvailable({ agentvanDesktop: { updates: /** @type {any} */ ({ getStatus: async () => null }) } }),
    true,
  );
});

test('Sidebar indicator and non-blocking toast visibility respect state and Later postponement', () => {
  assert.equal(hasUpdateIndicator(null), false);
  assert.equal(hasUpdateIndicator(sampleStatus({ state: 'up-to-date' })), false);
  assert.equal(hasUpdateIndicator(sampleStatus({ state: 'unavailable' })), false);
  assert.equal(hasUpdateIndicator(sampleStatus({ state: 'available', latestVersion: '1.2.3' })), true);
  assert.equal(hasUpdateIndicator(sampleStatus({ state: 'downloading', latestVersion: '1.2.3' })), true);
  assert.equal(hasUpdateIndicator(sampleStatus({ state: 'downloaded', latestVersion: '1.2.3' })), true);
  assert.equal(hasUpdateIndicator(sampleStatus({ state: 'postponed', latestVersion: '1.2.3' })), true);

  assert.equal(shouldShowUpdateToast(sampleStatus({ state: 'downloaded', latestVersion: '1.2.3' })), true);
  assert.equal(
    shouldShowUpdateToast(sampleStatus({ state: 'downloaded', latestVersion: '1.2.3', postponedVersion: '1.2.3' })),
    false,
  );
  assert.equal(
    shouldShowUpdateToast(sampleStatus({ state: 'postponed', latestVersion: '1.2.3', postponedVersion: '1.2.3' })),
    false,
  );
  assert.equal(shouldShowUpdateToast(sampleStatus({ state: 'downloading', latestVersion: '1.2.3' })), false);
});

test('Status labels and formatting cover all required states', () => {
  assert.equal(updateStatusLabel(sampleStatus({ state: 'checking' })), 'Checking for updates');
  assert.equal(updateStatusLabel(sampleStatus({ state: 'up-to-date' })), 'Up to date');
  assert.equal(updateStatusLabel(sampleStatus({ state: 'available' })), 'Update available');
  assert.equal(updateStatusLabel(sampleStatus({ state: 'downloading' })), 'Downloading');
  assert.equal(updateStatusLabel(sampleStatus({ state: 'downloaded' })), 'Ready to install');
  assert.equal(updateStatusLabel(sampleStatus({ state: 'postponed' })), 'Update postponed');
  assert.equal(updateStatusLabel(sampleStatus({ state: 'offline' })), 'Offline');
  assert.equal(updateStatusLabel(sampleStatus({ state: 'error' })), 'Update failed');
  assert.equal(updateStatusLabel(sampleStatus({ state: 'unavailable' })), 'Updates unavailable');
  assert.equal(
    updateStatusLabel(sampleStatus({ state: 'unavailable', managedBy: 'homebrew' })),
    'Managed by Homebrew',
  );

  const now = Date.parse('2026-12-23T12:00:00Z');
  assert.equal(formatLastChecked(null, now), 'Never');
  assert.equal(formatLastChecked('2026-12-23T11:59:40Z', now), 'Just now');
  assert.equal(formatLastChecked('2026-12-23T11:58:00Z', now), '2 minutes ago');
  assert.equal(formatLastChecked('2026-12-23T10:00:00Z', now), '2 hours ago');
  assert.equal(formatBytes(1024 * 1024 * 18.4), '18 MB');
  assert.equal(formatBytes(1024 * 1024 * 2.5), '2.5 MB');
});

test('Renderer active work collection separates interrupting work from tmux terminals', () => {
  const report = collectActiveWork(
    {
      chats: {
        c1: /** @type {any} */ ({ id: 'c1', agent: 'claude-code', title: 'Write migration', status: 'working' }),
        c2: /** @type {any} */ ({ id: 'c2', agent: 'codex', title: 'Approve bash', status: 'approval' }),
      },
      orchestrationRuns: {
        r1: /** @type {any} */ ({ id: 'r1', goal: 'Parallel refactor', phase: 'running', pendingDecision: null }),
      },
      terminals: {
        t1: /** @type {any} */ ({ id: 't1', agentKind: 'gemini', cwd: '/proj', currentSessionId: 's1' }),
      },
      sessions: {
        s1: /** @type {any} */ ({ id: 's1', title: 'Gemini CLI', status: 'needs_permission', unread: true }),
      },
    },
    { isExternalDaemon: false, unsavedDraftCount: 1 },
  );

  assert.equal(report.hasInterruptingWork, true);
  assert.equal(report.interrupting.length, 4);
  assert.equal(report.tmuxSessions.length, 1);
  assert.equal(report.tmuxSessions[0]?.waitingForApproval, true);
});
