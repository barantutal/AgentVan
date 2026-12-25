import type { AgentStatusDTO, ChatAgent, HandoffPackage, HandoffTriggerKind, LaunchAgent } from '@agentvan/shared';
import { useEffect, useState } from 'react';
import { api } from '../api.ts';
import {
  alternativeAgents,
  handoffChecklist,
  handoffCoverageSummary,
  handoffProvenanceLabel,
  handoffTriggerHeading,
  type HandoffAgentOption,
} from '../smartHandoff.ts';
import { useStore } from '../store.ts';
import { AgentLogo } from './AgentLogo.tsx';
import { Dropdown, MenuHeading, MenuOption } from './Dropdown.tsx';
import { Icon } from './Icon.tsx';

export function HandoffChecklist({
  pkg,
  loading = false,
  compact = false,
  showDetails = false,
  edited = false,
}: {
  pkg: HandoffPackage | null | undefined;
  loading?: boolean;
  compact?: boolean;
  showDetails?: boolean;
  edited?: boolean;
}) {
  const rows = handoffChecklist(pkg);
  const provenance = pkg ? handoffProvenanceLabel(pkg) : null;
  const coverage = handoffCoverageSummary(pkg);
  const workingTree = pkg?.structured.fileAttribution?.workingTree ?? [];

  return (
    <div className="space-y-2">
      {(provenance || coverage || edited) && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted">
          {provenance && <span className="font-medium text-text">{provenance}</span>}
          {coverage && <span>{coverage}</span>}
          {edited && <span className="rounded bg-attention/15 px-1.5 py-0.5 text-[10px] font-medium text-attention">Edited manually — checklist reflects generated draft</span>}
        </div>
      )}
      <ul className={compact ? 'grid grid-cols-1 gap-1 sm:grid-cols-2' : 'space-y-1'}>
        {rows.map(row => (
          <li
            key={row.key}
            className={`flex items-center gap-2 text-xs ${row.ready ? 'text-text' : 'text-faint'}`}
          >
            {row.ready ? (
              <Icon name="check" size={13} className="shrink-0 text-done" />
            ) : (
              <span
                aria-hidden
                className="ml-0.5 mr-0.5 inline-block size-2 shrink-0 rounded-full border border-border"
              />
            )}
            <span className="truncate">{row.label}</span>
            {row.count != null && row.count > 0 && (
              <span className="tabular-nums text-[11px] text-muted">({row.count})</span>
            )}
            {!row.ready && row.note && (
              <span className="truncate text-[10.5px] text-faint">· {row.note}</span>
            )}
          </li>
        ))}
      </ul>
      {loading && <p className="text-[11px] text-faint">Preparing handoff context…</p>}
      {showDetails && pkg && (
        <div className="space-y-2 rounded-md border border-border bg-bg p-2.5 text-[11.5px] leading-relaxed text-muted">
          {pkg.structured.goal && (
            <div>
              <div className="font-medium text-text">Current task summary</div>
              <p>{pkg.structured.goal}</p>
            </div>
          )}
          {pkg.structured.latestRequest && pkg.structured.latestRequest !== pkg.structured.goal && (
            <div>
              <div className="font-medium text-text">Latest request</div>
              <p>{pkg.structured.latestRequest}</p>
            </div>
          )}
          {pkg.structured.constraints && pkg.structured.constraints.length > 0 && (
            <div>
              <div className="font-medium text-text">Constraints</div>
              <ul className="mt-0.5 list-disc space-y-0.5 pl-4">
                {pkg.structured.constraints.map((item, i) => (
                  <li key={i}>{item}</li>
                ))}
              </ul>
            </div>
          )}
          {pkg.structured.modifiedFiles.length > 0 && (
            <div>
              <div className="font-medium text-text">Modified files</div>
              <ul className="mt-0.5 space-y-0.5 font-mono text-[11px]">
                {pkg.structured.modifiedFiles.map(file => (
                  <li key={file} className="truncate">{file}</li>
                ))}
              </ul>
            </div>
          )}
          {workingTree.length > 0 && (
            <div>
              <div className="font-medium text-text">Working tree changes (unattributed)</div>
              <ul className="mt-0.5 space-y-0.5 font-mono text-[11px]">
                {workingTree.map(file => (
                  <li key={file} className="truncate">{file}</li>
                ))}
              </ul>
            </div>
          )}
          {pkg.structured.completedSteps.length > 0 && (
            <div>
              <div className="font-medium text-text">Completed steps</div>
              <ul className="mt-0.5 list-disc space-y-0.5 pl-4">
                {pkg.structured.completedSteps.map((step, i) => (
                  <li key={i}>{step}</li>
                ))}
              </ul>
            </div>
          )}
          {pkg.structured.proposals && pkg.structured.proposals.length > 0 && (
            <div>
              <div className="font-medium text-text">Proposals (pending approval)</div>
              <ul className="mt-0.5 list-disc space-y-0.5 pl-4">
                {pkg.structured.proposals.map((item, i) => (
                  <li key={i}>{item}</li>
                ))}
              </ul>
            </div>
          )}
          {pkg.structured.remainingWork.length > 0 && (
            <div>
              <div className="font-medium text-text">Remaining work</div>
              <ul className="mt-0.5 list-disc space-y-0.5 pl-4">
                {pkg.structured.remainingWork.map((item, i) => (
                  <li key={i}>{item}</li>
                ))}
              </ul>
            </div>
          )}
          {pkg.structured.decisions.length > 0 && (
            <div>
              <div className="font-medium text-text">Important decisions</div>
              <ul className="mt-0.5 list-disc space-y-0.5 pl-4">
                {pkg.structured.decisions.map((decision, i) => (
                  <li key={i}>{decision}</li>
                ))}
              </ul>
            </div>
          )}
          {pkg.structured.verification && pkg.structured.verification.length > 0 && (
            <div>
              <div className="font-medium text-text">Verification</div>
              <ul className="mt-0.5 list-disc space-y-0.5 pl-4">
                {pkg.structured.verification.map((item, i) => (
                  <li key={i}>{item}</li>
                ))}
              </ul>
            </div>
          )}
          {pkg.aiSummarized && pkg.summaryProvider && (
            <p className="text-[11px] text-faint">Structured summary by {pkg.summaryProvider}</p>
          )}
        </div>
      )}
    </div>
  );
}

interface SmartHandoffCardProps {
  sourceKind: 'chat' | 'session';
  sourceId: string;
  sourceAgent: LaunchAgent;
  trigger: HandoffTriggerKind;
  onChooseAgent(option: HandoffAgentOption, pkg: HandoffPackage | null): void;
  onDismiss(): void;
}

export function SmartHandoffCard({
  sourceKind,
  sourceId,
  sourceAgent,
  trigger,
  onChooseAgent,
  onDismiss,
}: SmartHandoffCardProps) {
  const chatAgents = useStore(s => s.chatAgents);
  const [agentStatuses, setAgentStatuses] = useState<AgentStatusDTO[] | null>(null);
  const [pkg, setPkg] = useState<HandoffPackage | null>(null);
  const [loading, setLoading] = useState(true);
  const [showDetails, setShowDetails] = useState(false);

  useEffect(() => {
    let active = true;
    void api.agents().then(
      list => { if (active) setAgentStatuses(list); },
      () => {},
    );
    return () => { active = false; };
  }, []);

  useEffect(() => {
    let active = true;
    setLoading(true);
    const req = sourceKind === 'chat'
      ? api.chatHandoff(sourceId).then(res => res.package ?? null)
      : api.handoff(sourceId).then(res => res.package ?? null);
    void req.then(
      next => {
        if (active) {
          setPkg(next);
          setLoading(false);
        }
      },
      () => {
        if (active) setLoading(false);
      },
    );
    return () => { active = false; };
  }, [sourceKind, sourceId]);

  const options = alternativeAgents(sourceAgent, sourceKind === 'chat' ? 'chat' : 'terminal', {
    chatAgents: chatAgents as readonly ChatAgent[] | undefined,
    agentStatuses,
  });

  const heading = handoffTriggerHeading(sourceAgent, trigger);

  return (
    <section
      role="alert"
      aria-label={heading}
      className="rounded-xl border border-attention/50 bg-raised px-4 py-3 text-xs leading-snug text-text shadow-xs"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2">
          <AgentLogo agent={sourceAgent} size={16} />
          <div>
            <h3 className="text-[13px] font-semibold text-text">{heading}</h3>
            <p className="mt-0.5 text-muted">Continue this task with another agent?</p>
          </div>
        </div>
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss handoff suggestion"
          className="-mt-0.5 -mr-1 rounded-md p-1 text-faint hover:bg-hover hover:text-text"
        >
          <Icon name="close" size={14} />
        </button>
      </div>

      <div className="mt-2.5">
        <HandoffChecklist pkg={pkg} loading={loading} showDetails={showDetails} />
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        {options.length > 0 ? (
          <Dropdown
            label="Choose agent"
            trigger={
              <span className="flex items-center gap-1.5">
                <Icon name="switch" size={13} />
                <span>Choose agent</span>
                <Icon name="chevron" size={11} className="rotate-90 opacity-75" />
              </span>
            }
            triggerClassName="flex h-7 items-center rounded-md bg-accent px-3 text-xs font-semibold text-accent-text hover:opacity-90"
            menuClassName="w-60"
          >
            {hide => (
              <>
                <MenuHeading>Continue with</MenuHeading>
                {options.map(option => (
                  <MenuOption
                    key={option.agent}
                    label={
                      <span className="flex items-center gap-2">
                        <AgentLogo agent={option.agent} size={14} />
                        <span>{option.label}</span>
                      </span>
                    }
                    onSelect={() => {
                      hide();
                      onChooseAgent(option, pkg);
                    }}
                  />
                ))}
              </>
            )}
          </Dropdown>
        ) : (
          <span className="text-muted">
            Install another coding agent CLI (Codex, Claude Code, Antigravity, or Gemini) to hand off this task.
          </span>
        )}

        {pkg && (
          <button
            type="button"
            onClick={() => setShowDetails(v => !v)}
            className="rounded-md border border-border bg-panel px-2.5 py-1 text-xs font-medium text-muted hover:bg-hover hover:text-text"
          >
            {showDetails ? 'Hide details' : 'Preview handoff'}
          </button>
        )}

        <button
          type="button"
          onClick={onDismiss}
          className="rounded-md px-2 py-1 text-xs text-muted hover:bg-hover hover:text-text"
        >
          Dismiss
        </button>
      </div>
    </section>
  );
}
