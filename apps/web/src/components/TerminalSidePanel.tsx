import { isShellTerminal, type TerminalDTO } from '@agentvan/shared';
import type { ReactNode } from 'react';
import { useStore } from '../store.ts';
import { Icon } from './Icon.tsx';
import { ResizablePanel } from './ResizablePanel.tsx';
import { TerminalPane } from './TerminalPane.tsx';

const action = 'flex size-7 shrink-0 items-center justify-center rounded-md text-muted hover:bg-hover hover:text-text';

export function TerminalSidePanel({ terminal, onSelect, onMove, onHide, children }: {
  terminal?: TerminalDTO;
  onSelect: (id: string) => void;
  onMove: () => void;
  onHide: () => void;
  children: ReactNode;
}) {
  const terminalId = terminal?.id;
  const hasTerminals = useStore((s) => Object.values(s.terminals).some(isShellTerminal));
  const confirming = useStore((s) => !!terminalId && s.confirmClose === terminalId);
  const closing = useStore((s) => !!terminalId && s.closing[terminalId] === true);
  const requestClose = useStore((s) => s.requestClose);
  const openShellLauncher = useStore((s) => s.openShellLauncher);

  return (
    <ResizablePanel side="right" label="Terminal panel" className="border-l border-border bg-panel @max-[460px]/workspace:absolute @max-[460px]/workspace:inset-y-0 @max-[460px]/workspace:right-0 @max-[460px]/workspace:z-10">
      <div data-side-terminal={terminalId ?? ''} className="flex min-h-0 flex-1 flex-col">
        <header className="flex h-10 shrink-0 items-center gap-1.5 border-b border-border px-2.5">
          <Icon name="terminal" size={14} className="text-muted" />
          <select
            aria-label="Side panel terminal"
            value={terminalId ?? ''}
            onChange={(e) => onSelect(e.target.value)}
            className="h-7 min-w-0 flex-1 rounded-md bg-panel px-1 text-[13px] font-medium text-text hover:bg-raised"
          >
            <option value="" disabled>Select a terminal</option>
            {children}
          </select>
          <button
            type="button"
            className={action}
            onClick={openShellLauncher}
            aria-label="New shell terminal"
            title="New shell terminal"
          >
            <Icon name="plus" size={14} />
          </button>
          {terminalId && (
            <button type="button" className={action} onClick={onMove} aria-label="Open in main area" title="Open in main area">
              <Icon name="expand" size={14} />
            </button>
          )}
          {terminalId && (
            <button
              type="button"
              onClick={() => requestClose(terminalId)}
              disabled={closing}
              aria-label={closing ? 'Closing' : confirming ? 'Are you sure? Close terminal' : 'Close terminal'}
              title="Close terminal"
              className={confirming || closing ? 'h-7 shrink-0 rounded-md bg-error-soft px-2 text-xs font-semibold text-error' : action}
            >
              {closing ? 'Closing…' : confirming ? 'Close?' : <Icon name="close" size={14} />}
            </button>
          )}
          <button type="button" className={action} onClick={onHide} aria-label="Hide right panel" title="Hide right panel">
            <Icon name="panel-right-close" size={15} />
          </button>
        </header>
        {terminal ? (
          <TerminalPane key={terminal.id} terminal={terminal} focused tile={false} sidePanel />
        ) : (
          <div className="m-auto flex flex-col items-center gap-3 p-4 text-center">
            <p className="text-sm text-muted">
              {hasTerminals ? 'Select an open shell terminal above.' : 'No open shell terminals yet.'}
            </p>
            {!hasTerminals && (
              <button
                type="button"
                onClick={openShellLauncher}
                className="flex h-8 items-center gap-1.5 rounded-md bg-accent px-3 text-xs font-semibold text-accent-text hover:opacity-90"
              >
                <Icon name="plus" size={13} />
                New terminal
              </button>
            )}
          </div>
        )}
      </div>
    </ResizablePanel>
  );
}
