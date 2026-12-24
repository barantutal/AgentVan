import { useEffect, useState } from 'react';
import {
  formatBytes,
  formatLastChecked,
  updateStatusLabel,
  useUpdateStore,
  type DesktopUpdateStatus,
} from '../updates.ts';

const HOMEBREW_SNIPPET = 'brew update\nbrew upgrade --cask barantutal/agentvan/agentvan';

function statusBadgeTone(status: DesktopUpdateStatus | null): string {
  switch (status?.state) {
    case 'up-to-date':
    case 'idle':
      return 'bg-done-soft text-done';
    case 'checking':
    case 'downloading':
      return 'bg-working-soft text-working';
    case 'available':
    case 'downloaded':
    case 'postponed':
      return 'bg-attention-soft text-attention';
    case 'error':
      return 'bg-error-soft text-error';
    case 'offline':
    case 'unavailable':
    default:
      return 'bg-raised text-muted';
  }
}

function statusDescription(status: DesktopUpdateStatus | null): string | null {
  if (!status) return null;
  switch (status.state) {
    case 'checking':
      return 'Checking GitHub Releases for a newer stable version…';
    case 'up-to-date':
    case 'idle':
      return 'You are running the latest stable release of AgentVan.';
    case 'available':
      return `AgentVan ${status.latestVersion} is available to download.`;
    case 'downloading':
      return `Downloading AgentVan ${status.latestVersion} in the background. You can keep working while it downloads.`;
    case 'downloaded':
      return `AgentVan ${status.latestVersion} has been downloaded and verified. Restart when you are ready to install it.`;
    case 'postponed':
      return `AgentVan ${status.latestVersion} is downloaded and ready whenever you want to restart and install it.`;
    case 'offline':
      return status.error?.message ?? 'No internet connection. AgentVan will continue working normally offline.';
    case 'error':
      return status.error?.message ?? 'The update check could not be completed.';
    case 'unavailable':
      return status.unavailableMessage ?? 'Automatic updates are unavailable for this build.';
    default:
      return null;
  }
}

function PreferenceSwitch({
  label,
  description,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  description: string;
  checked: boolean;
  disabled: boolean;
  onChange(next: boolean): void;
}) {
  return (
    <div className="flex items-center justify-between gap-4 py-2">
      <div className="min-w-0">
        <div className="text-[13px] text-text">{label}</div>
        <div className="text-[11.5px] leading-snug text-faint">{description}</div>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className={`flex h-5 w-9 shrink-0 items-center rounded-full border px-0.5 transition-colors disabled:opacity-50 ${
          checked ? 'border-accent bg-accent' : 'border-border bg-raised'
        }`}
      >
        <span
          className={`size-3.5 rounded-full transition-transform ${
            checked ? 'translate-x-4 bg-accent-text' : 'bg-muted'
          }`}
        />
      </button>
    </div>
  );
}

export function UpdatesPanel() {
  const status = useUpdateStore((s) => s.status);
  const preferences = useUpdateStore((s) => s.preferences);
  const saving = useUpdateStore((s) => s.savingPreferences);
  const installing = useUpdateStore((s) => s.installing);
  const actionError = useUpdateStore((s) => s.actionError);
  const refresh = useUpdateStore((s) => s.refresh);
  const checkForUpdates = useUpdateStore((s) => s.checkForUpdates);
  const downloadUpdate = useUpdateStore((s) => s.downloadUpdate);
  const postponeUpdate = useUpdateStore((s) => s.postponeUpdate);
  const setPreferences = useUpdateStore((s) => s.setPreferences);
  const openReleaseNotes = useUpdateStore((s) => s.openReleaseNotes);
  const openReleasePage = useUpdateStore((s) => s.openReleasePage);
  const requestInstall = useUpdateStore((s) => s.requestInstall);

  const [nowMs, setNowMs] = useState(() => Date.now());
  const [copiedBrew, setCopiedBrew] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      await refresh();
      if (cancelled) return;
      const { status: current, preferences: prefs } = useUpdateStore.getState();
      if (current?.state === 'offline' && prefs?.autoCheck !== false) {
        const lastTs = current.lastCheckedAt ? Date.parse(current.lastCheckedAt) : Number.NaN;
        if (!Number.isFinite(lastTs) || Date.now() - lastTs > 15_000) {
          await window.agentvanDesktop?.updates?.notifyOnline?.().catch(() => {});
        }
      }
    })();
    const timer = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [refresh]);

  const unavailable = !status || status.state === 'unavailable';
  const homebrew = status?.managedBy === 'homebrew';
  const percent = status?.progress ? Math.min(100, Math.max(0, Math.round(status.progress.percent))) : 0;
  const description = statusDescription(status);

  const copyHomebrewCommands = async () => {
    try {
      if (window.agentvanDesktop?.copy) await window.agentvanDesktop.copy(HOMEBREW_SNIPPET);
      else await navigator.clipboard.writeText(HOMEBREW_SNIPPET);
      setCopiedBrew(true);
      setTimeout(() => setCopiedBrew(false), 2000);
    } catch {
      // Clipboard optional.
    }
  };

  return (
    <div className="space-y-5">
      <fieldset className="min-w-0">
        <legend className="mb-3 text-[13px] font-semibold">Updates</legend>
        <div className="divide-y divide-border rounded-lg border border-border bg-bg">
          <div className="flex items-center justify-between gap-4 px-3.5 py-2.5 text-[13px]">
            <span className="text-muted">Current version</span>
            <span className="font-mono text-xs font-medium tabular-nums text-text">
              {status?.currentVersion ?? '—'}
            </span>
          </div>
          <div className="flex items-center justify-between gap-4 px-3.5 py-2.5 text-[13px]">
            <span className="text-muted">Latest version</span>
            <span className="font-mono text-xs font-medium tabular-nums text-text">
              {status?.latestVersion ?? (status?.state === 'up-to-date' ? status.currentVersion : '—')}
            </span>
          </div>
          <div className="flex items-center justify-between gap-4 px-3.5 py-2.5 text-[13px]">
            <span className="text-muted">Status</span>
            <span className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-[11.5px] font-semibold ${statusBadgeTone(status)}`}>
              {updateStatusLabel(status)}
            </span>
          </div>
          <div className="flex items-center justify-between gap-4 px-3.5 py-2.5 text-[13px]">
            <span className="text-muted">Update channel</span>
            <span className="text-xs font-medium text-text">Stable</span>
          </div>
          <div className="flex items-center justify-between gap-4 px-3.5 py-2.5 text-[13px]">
            <span className="text-muted">Last checked</span>
            <span className="text-xs tabular-nums text-muted">
              {formatLastChecked(status?.lastCheckedAt ?? null, nowMs)}
            </span>
          </div>
        </div>

        {description && (
          <p className={`mt-2.5 text-xs leading-relaxed ${status?.state === 'error' ? 'text-error' : 'text-muted'}`}>
            {description}
          </p>
        )}

        {status?.state === 'downloading' && status.progress && (
          <div className="mt-3 space-y-1.5 rounded-lg border border-border bg-bg p-3">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-text">Downloading update…</span>
              <span className="font-mono tabular-nums text-muted">{percent}%</span>
            </div>
            <div
              role="progressbar"
              aria-label="Update download progress"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={percent}
              className="h-2 w-full overflow-hidden rounded-full bg-raised"
            >
              <div
                className="h-full rounded-full bg-accent transition-[width] duration-200"
                style={{ width: `${percent}%` }}
              />
            </div>
            {status.progress.total > 0 && (
              <div className="flex items-center justify-between text-[11px] tabular-nums text-faint">
                <span>
                  {formatBytes(status.progress.transferred)} / {formatBytes(status.progress.total)}
                </span>
                {status.progress.bytesPerSecond > 0 && (
                  <span>{formatBytes(status.progress.bytesPerSecond)}/s</span>
                )}
              </div>
            )}
          </div>
        )}

        {homebrew && (
          <div className="mt-3 rounded-lg border border-border bg-bg p-3.5">
            <div className="flex items-center justify-between gap-2">
              <div className="text-xs font-semibold text-text">Managed by Homebrew</div>
              <button
                type="button"
                onClick={() => void copyHomebrewCommands()}
                className="rounded-md border border-border bg-panel px-2.5 py-1 text-[11.5px] font-medium text-text hover:bg-raised"
              >
                {copiedBrew ? 'Copied' : 'Copy commands'}
              </button>
            </div>
            <pre className="mt-2 overflow-x-auto rounded-md border border-border bg-panel px-3 py-2 font-mono text-xs text-text">
              {HOMEBREW_SNIPPET}
            </pre>
            <p className="mt-2 text-[11.5px] leading-snug text-faint">
              In-app updates are disabled for Homebrew Cask installations so Homebrew version records stay accurate.
            </p>
          </div>
        )}

        <div className="mt-3 flex flex-wrap items-center gap-2">
          {!unavailable && (
            <button
              type="button"
              disabled={!status?.canCheck || installing}
              onClick={() => void checkForUpdates()}
              className="rounded-md border border-border bg-raised px-3 py-1.5 text-xs font-medium text-text hover:bg-hover disabled:opacity-50"
            >
              {status?.state === 'checking'
                ? 'Checking…'
                : status?.canRetry
                  ? 'Retry'
                  : 'Check for Updates'}
            </button>
          )}

          {status?.canDownload && (
            <button
              type="button"
              onClick={() => void downloadUpdate()}
              className="rounded-md bg-accent px-3 py-1.5 text-xs font-semibold text-accent-text hover:opacity-90"
            >
              Download Update
            </button>
          )}

          {status?.canInstall && (
            <>
              <button
                type="button"
                disabled={installing}
                onClick={() => void requestInstall()}
                className="rounded-md bg-accent px-3 py-1.5 text-xs font-semibold text-accent-text hover:opacity-90 disabled:opacity-50"
              >
                {installing ? 'Preparing restart…' : 'Restart and Update'}
              </button>
              <button
                type="button"
                onClick={openReleaseNotes}
                className="rounded-md border border-border bg-panel px-3 py-1.5 text-xs font-medium text-text hover:bg-raised"
              >
                What&apos;s new
              </button>
              {status.state === 'downloaded' && (
                <button
                  type="button"
                  onClick={() => void postponeUpdate()}
                  className="rounded-md border border-border bg-panel px-3 py-1.5 text-xs font-medium text-muted hover:bg-raised hover:text-text"
                >
                  Later
                </button>
              )}
            </>
          )}

          {(status?.state === 'error' || status?.state === 'offline' || status?.state === 'unavailable') && !homebrew && (
            <button
              type="button"
              onClick={() => void openReleasePage()}
              className="rounded-md border border-border bg-panel px-3 py-1.5 text-xs font-medium text-muted hover:bg-raised hover:text-text"
            >
              Open GitHub Releases
            </button>
          )}
        </div>

        {actionError && (
          <p role="alert" className="mt-2 text-xs text-error">
            {actionError}
          </p>
        )}
      </fieldset>

      {!homebrew && (
        <fieldset className="min-w-0">
          <legend className="mb-2 text-[13px] font-semibold">Automatic update preferences</legend>
          <div className="divide-y divide-border rounded-lg border border-border bg-bg px-3.5">
            <PreferenceSwitch
              label="Check for updates automatically"
              description="Checks GitHub Releases 30 seconds after launch and every 6 hours while open."
              checked={preferences?.autoCheck ?? true}
              disabled={unavailable || !preferences || saving}
              onChange={(autoCheck) => void setPreferences({ autoCheck })}
            />
            <PreferenceSwitch
              label="Download updates automatically"
              description="Downloads verified stable releases in the background without interrupting your work."
              checked={preferences?.autoDownload ?? true}
              disabled={unavailable || !preferences || saving}
              onChange={(autoDownload) => void setPreferences({ autoDownload })}
            />
            <PreferenceSwitch
              label="Install updates on quit"
              description="Applies a downloaded update when you quit AgentVan safely (Cmd+Q), after checking for active tasks."
              checked={preferences?.installOnQuit ?? true}
              disabled={unavailable || !preferences || saving}
              onChange={(installOnQuit) => void setPreferences({ installOnQuit })}
            />
          </div>
          <p className="mt-2 text-[11.5px] leading-snug text-faint">
            Only signed stable releases from <code className="font-mono">barantutal/AgentVan</code> are offered.
            Update checks never send local files, chats, agent data, or device identifiers.
          </p>
        </fieldset>
      )}
    </div>
  );
}
