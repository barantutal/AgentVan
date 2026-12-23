import { useEffect, useId, useRef } from 'react';
import { useStore } from '../store.ts';
import { shouldShowUpdateToast, useUpdateStore } from '../updates.ts';
import { Icon } from './Icon.tsx';
import { Markdown } from './Markdown.tsx';

/**
 * Non-blocking notification shown when a verified update has finished downloading.
 * Respects "Later" per version and never interrupts active coding work.
 */
export function UpdateNotification() {
  const available = useUpdateStore((s) => s.available);
  const status = useUpdateStore((s) => s.status);
  const installing = useUpdateStore((s) => s.installing);
  const postponeUpdate = useUpdateStore((s) => s.postponeUpdate);
  const openReleaseNotes = useUpdateStore((s) => s.openReleaseNotes);
  const requestInstall = useUpdateStore((s) => s.requestInstall);
  const settingsTab = useStore((s) => s.settingsTab);

  if (!available || settingsTab === 'updates' || !shouldShowUpdateToast(status) || !status?.latestVersion) {
    return null;
  }

  return (
    <aside
      role="status"
      aria-live="polite"
      aria-label={`AgentVan ${status.latestVersion} is ready`}
      className="fixed bottom-4 right-4 z-30 w-[min(370px,calc(100vw-32px))] rounded-xl border border-border bg-panel p-4 text-text shadow-2xl"
    >
      <div className="flex items-start gap-2.5">
        <span aria-hidden className="mt-1 size-2 shrink-0 rounded-full bg-accent" />
        <div className="min-w-0 flex-1">
          <div className="text-[13.5px] font-semibold text-text">
            AgentVan {status.latestVersion} is ready
          </div>
          <p className="mt-1 text-xs leading-relaxed text-muted">
            A new version has been downloaded and is ready to install.
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={openReleaseNotes}
              className="rounded-md border border-border bg-bg px-2.5 py-1.5 text-xs font-medium text-text hover:bg-raised"
            >
              What&apos;s new
            </button>
            <button
              type="button"
              onClick={() => void postponeUpdate()}
              className="rounded-md border border-border bg-bg px-2.5 py-1.5 text-xs font-medium text-muted hover:bg-raised hover:text-text"
            >
              Later
            </button>
            <button
              type="button"
              disabled={installing}
              onClick={() => void requestInstall()}
              className="ml-auto rounded-md bg-accent px-3 py-1.5 text-xs font-semibold text-accent-text hover:opacity-90 disabled:opacity-50"
            >
              {installing ? 'Preparing…' : 'Restart and Update'}
            </button>
          </div>
        </div>
      </div>
    </aside>
  );
}

/**
 * Safely renders untrusted release notes as sanitized Markdown/plain text (no raw HTML).
 */
export function ReleaseNotesDialog() {
  const open = useUpdateStore((s) => s.releaseNotesOpen);
  const status = useUpdateStore((s) => s.status);
  const installing = useUpdateStore((s) => s.installing);
  const close = useUpdateStore((s) => s.closeReleaseNotes);
  const openReleasePage = useUpdateStore((s) => s.openReleasePage);
  const requestInstall = useUpdateStore((s) => s.requestInstall);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    if (open) dialogRef.current?.showModal();
  }, [open]);

  if (!open || !status) return null;

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      onClose={close}
      onClick={(e) => {
        if (e.target === dialogRef.current) close();
      }}
      className="m-auto max-h-[min(560px,calc(100dvh-32px))] w-[min(560px,calc(100vw-32px))] overflow-hidden rounded-xl border border-border bg-panel p-0 text-text shadow-2xl backdrop:bg-black/50"
    >
      <div className="flex max-h-[min(560px,calc(100dvh-32px))] flex-col">
        <header className="flex shrink-0 items-center justify-between border-b border-border px-5 py-3.5">
          <div>
            <h2 id={titleId} className="text-[15px] font-semibold">
              What&apos;s new in AgentVan {status.latestVersion ?? ''}
            </h2>
            {status.releaseDate && (
              <p className="text-[11.5px] text-faint">
                Released {new Date(status.releaseDate).toLocaleDateString()}
              </p>
            )}
          </div>
          <button
            type="button"
            aria-label="Close"
            onClick={close}
            className="-mr-1 flex size-8 items-center justify-center rounded-md text-faint hover:bg-raised hover:text-text"
          >
            <Icon name="close" size={16} />
          </button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 text-[13px] leading-relaxed text-text">
          {status.releaseNotes ? (
            <Markdown text={status.releaseNotes} />
          ) : (
            <p className="text-muted">
              Release notes were not included in the update metadata. View the full changelog on GitHub Releases.
            </p>
          )}
        </div>

        <footer className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border bg-bg/60 px-5 py-3">
          <button
            type="button"
            onClick={() => void openReleasePage()}
            className="rounded-md border border-border bg-panel px-3 py-1.5 text-xs font-medium text-muted hover:bg-raised hover:text-text"
          >
            View on GitHub
          </button>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={close}
              className="rounded-md border border-border bg-panel px-3 py-1.5 text-xs font-medium text-text hover:bg-raised"
            >
              Close
            </button>
            {status.canInstall && (
              <button
                type="button"
                disabled={installing}
                onClick={() => {
                  close();
                  void requestInstall();
                }}
                className="rounded-md bg-accent px-3 py-1.5 text-xs font-semibold text-accent-text hover:opacity-90 disabled:opacity-50"
              >
                Restart and Update
              </button>
            )}
          </div>
        </footer>
      </div>
    </dialog>
  );
}

/**
 * Safety confirmation dialog shown when active agent work exists before restarting to install an update.
 * Explicitly distinguishes work that WILL be interrupted from tmux-backed sessions that normally survive restart.
 */
export function InstallUpdateDialog() {
  const report = useUpdateStore((s) => s.installConfirmReport);
  const status = useUpdateStore((s) => s.status);
  const installing = useUpdateStore((s) => s.installing);
  const cancel = useUpdateStore((s) => s.cancelInstallConfirm);
  const postpone = useUpdateStore((s) => s.postponeUpdate);
  const confirmInstall = useUpdateStore((s) => s.confirmInstall);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    if (report) dialogRef.current?.showModal();
  }, [report]);

  if (!report || !status) return null;

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      onClose={cancel}
      onClick={(e) => {
        if (e.target === dialogRef.current) cancel();
      }}
      className="m-auto max-h-[min(580px,calc(100dvh-32px))] w-[min(520px,calc(100vw-32px))] overflow-hidden rounded-xl border border-border bg-panel p-0 text-text shadow-2xl backdrop:bg-black/50"
    >
      <div className="flex max-h-[min(580px,calc(100dvh-32px))] flex-col">
        <header className="flex shrink-0 items-center justify-between border-b border-border px-5 py-3.5">
          <h2 id={titleId} className="text-[15px] font-semibold">
            {report.hasInterruptingWork
              ? `Active work will be interrupted`
              : `Restart AgentVan to install ${status.latestVersion}?`}
          </h2>
          <button
            type="button"
            aria-label="Close"
            onClick={cancel}
            className="-mr-1 flex size-8 items-center justify-center rounded-md text-faint hover:bg-raised hover:text-text"
          >
            <Icon name="close" size={16} />
          </button>
        </header>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4 text-[13px]">
          {report.hasInterruptingWork && (
            <section className="rounded-lg border border-attention/30 bg-attention-soft/50 p-3.5">
              <h3 className="text-xs font-semibold uppercase tracking-[0.04em] text-attention">
                Will be interrupted by restarting
              </h3>
              <p className="mt-1 text-xs text-muted">
                These tasks depend on the running desktop daemon or window memory. We recommend finishing them or
                choosing <strong>Install Later</strong>.
              </p>
              <ul className="mt-2.5 space-y-1.5">
                {report.interrupting.map((item) => (
                  <li key={`${item.kind}:${item.id}`} className="rounded-md border border-border/70 bg-panel px-2.5 py-2">
                    <div className="truncate text-xs font-medium text-text">{item.title}</div>
                    <div className="text-[11.5px] text-muted">{item.detail}</div>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {report.tmuxSessions.length > 0 && (
            <section className="rounded-lg border border-border bg-bg p-3.5">
              <h3 className="text-xs font-semibold uppercase tracking-[0.04em] text-muted">
                Continues in tmux (briefly detached)
              </h3>
              <p className="mt-1 text-xs text-faint">
                These terminal sessions run inside <code className="font-mono">tmux</code> and normally outlive a
                daemon restart, reconnecting when AgentVan reopens. Live hooks and mobile approvals pause briefly during
                the restart; persistence is not guaranteed if <code className="font-mono">tmux</code> exits.
              </p>
              <ul className="mt-2.5 space-y-1">
                {report.tmuxSessions.slice(0, 6).map((item) => (
                  <li key={item.id} className="flex items-center justify-between gap-2 text-xs text-text">
                    <span className="truncate">{item.title}</span>
                    {item.waitingForApproval ? (
                      <span className="shrink-0 rounded-full bg-attention-soft px-2 py-0.5 text-[10.5px] font-semibold text-attention">
                        Waiting for approval
                      </span>
                    ) : item.working ? (
                      <span className="shrink-0 rounded-full bg-working-soft px-2 py-0.5 text-[10.5px] font-semibold text-working">
                        Working
                      </span>
                    ) : (
                      <span className="shrink-0 text-[11px] text-faint">tmux</span>
                    )}
                  </li>
                ))}
                {report.tmuxSessions.length > 6 && (
                  <li className="text-[11.5px] text-faint">
                    …and {report.tmuxSessions.length - 6} more tmux terminal session
                    {report.tmuxSessions.length - 6 === 1 ? '' : 's'}
                  </li>
                )}
              </ul>
            </section>
          )}

          {report.isExternalDaemon && (
            <section className="rounded-lg border border-border bg-bg p-3 text-xs text-muted">
              <strong className="font-semibold text-text">External daemon detected:</strong> AgentVan connected to an
              already-running daemon process and will not stop it. Restart that daemon separately after updating so its
              version matches the desktop app.
            </section>
          )}
        </div>

        <footer className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border bg-bg/60 px-5 py-3">
          <button
            type="button"
            onClick={cancel}
            className="rounded-md border border-border bg-panel px-3 py-1.5 text-xs font-medium text-muted hover:bg-raised hover:text-text"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void postpone()}
            className={
              report.hasInterruptingWork
                ? 'rounded-md bg-accent px-3 py-1.5 text-xs font-semibold text-accent-text hover:opacity-90'
                : 'rounded-md border border-border bg-panel px-3 py-1.5 text-xs font-medium text-text hover:bg-raised'
            }
          >
            Install Later
          </button>
          <button
            type="button"
            disabled={installing}
            onClick={() => void confirmInstall()}
            className={
              report.hasInterruptingWork
                ? 'rounded-md border border-error/40 bg-error-soft px-3 py-1.5 text-xs font-semibold text-error hover:border-error disabled:opacity-50'
                : 'rounded-md bg-accent px-3 py-1.5 text-xs font-semibold text-accent-text hover:opacity-90 disabled:opacity-50'
            }
          >
            {report.hasInterruptingWork ? 'Restart and Update Anyway' : 'Restart and Update'}
          </button>
        </footer>
      </div>
    </dialog>
  );
}
