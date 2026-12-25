import type {
  AgentStatusDTO,
  ChatAgent,
  ChatSummary,
  ChatTurn,
  HandoffPackage,
  HandoffTriggerKind,
  LaunchAgent,
  SessionDTO,
} from '@agentvan/shared';

const AGENT_NAMES: Record<LaunchAgent, string> = {
  'claude-code': 'Claude Code',
  codex: 'OpenAI Codex',
  gemini: 'Google Gemini',
  antigravity: 'Antigravity',
};

export function handoffAgentName(agent: LaunchAgent): string {
  return AGENT_NAMES[agent] ?? agent;
}

export function handoffTriggerHeading(agent: LaunchAgent, kind: HandoffTriggerKind): string {
  const name = handoffAgentName(agent);
  if (kind === 'credits_depleted') {
    return `${name} credits depleted`;
  }
  return `${name} usage limit reached`;
}

export function chatLimitTrigger(
  chat: Pick<ChatSummary, 'status' | 'archived'> | undefined,
  turns: readonly Pick<ChatTurn, 'id' | 'errorKind'>[] | undefined,
): { turnId: string; kind: HandoffTriggerKind } | null {
  if (!chat || chat.archived || chat.status !== 'error' || !turns?.length) return null;
  const last = turns.at(-1);
  if (!last?.errorKind) return null;
  if (last.errorKind !== 'usage_limit' && last.errorKind !== 'credits_depleted') return null;
  return { turnId: last.id, kind: last.errorKind };
}

export function sessionLimitTrigger(
  session: Pick<SessionDTO, 'status' | 'lastError'> | null | undefined,
): { at: string; kind: HandoffTriggerKind } | null {
  if (!session || session.status !== 'error' || !session.lastError) return null;
  const { kind, at } = session.lastError;
  if (kind !== 'usage_limit' && kind !== 'credits_depleted') return null;
  return { at, kind };
}

export interface HandoffChecklistRow {
  key: 'summary' | 'files' | 'completed' | 'remaining' | 'decisions';
  label: string;
  ready: boolean;
  count?: number;
  detail?: string;
  items?: string[];
  note?: string;
}

export function handoffProvenanceLabel(pkg: HandoffPackage | null | undefined): string {
  switch (pkg?.summarySource) {
    case 'ai':
      return pkg.summaryPartial ? 'AI summary (partial history)' : 'AI summary';
    case 'cached':
      return 'Cached summary';
    case 'stale':
      return 'Outdated cached summary';
    case 'local':
    default:
      return pkg?.aiSummarized ? 'AI summary' : 'Local excerpts';
  }
}

export function handoffCoverageSummary(pkg: HandoffPackage | null | undefined): string | null {
  const cov = pkg?.coverage;
  if (!cov) return null;
  const parts: string[] = [];
  parts.push(`${cov.includedMessages} message${cov.includedMessages === 1 ? '' : 's'} included`);
  if (cov.shortenedMessages > 0) {
    parts.push(`${cov.shortenedMessages} shortened`);
  }
  if (cov.sourceCoverage === 'complete' && cov.omittedMessages && cov.omittedMessages > 0) {
    parts.push(`${cov.omittedMessages} omitted`);
  } else if (cov.sourceCoverage === 'partial') {
    if (cov.omittedMessages !== null && cov.omittedMessages > 0) {
      parts.push(`${cov.omittedMessages} omitted (partial window)`);
    } else if (cov.omittedTurns && cov.omittedTurns > 0) {
      parts.push(`${cov.omittedTurns} earlier turn${cov.omittedTurns === 1 ? '' : 's'} outside window`);
    } else {
      parts.push('partial history');
    }
  } else if (cov.sourceCoverage === 'unknown') {
    parts.push('incomplete source history');
  }
  return parts.join(' · ');
}

export function handoffChecklist(pkg: HandoffPackage | null | undefined): HandoffChecklistRow[] {
  const structured = pkg?.structured;
  const sections = pkg?.sections;
  const isStale = pkg?.summarySource === 'stale';
  const isLocalOnly = pkg?.summarySource === 'local' || (!pkg?.summarySource && !pkg?.aiSummarized);
  const unsummarizedNote = isStale
    ? 'Outdated summary'
    : isLocalOnly
      ? 'Not summarized'
      : undefined;
  const workingTreeCount = structured?.fileAttribution?.workingTree.length ?? 0;

  return [
    {
      key: 'summary',
      label: 'Current task summary',
      ready: Boolean(sections?.summary),
      detail: structured?.goal || structured?.title || undefined,
    },
    {
      key: 'files',
      label: 'Modified files',
      ready: Boolean(sections?.files),
      count: structured?.modifiedFiles.length || undefined,
      items: structured?.modifiedFiles,
      note: !sections?.files && workingTreeCount > 0
        ? `${workingTreeCount} unattributed in Git`
        : undefined,
    },
    {
      key: 'completed',
      label: 'Completed steps',
      ready: Boolean(sections?.completed),
      count: structured?.completedSteps.length || undefined,
      items: structured?.completedSteps,
      note: !sections?.completed ? unsummarizedNote : undefined,
    },
    {
      key: 'remaining',
      label: 'Remaining work',
      ready: Boolean(sections?.remaining),
      count: structured?.remainingWork.length || undefined,
      items: structured?.remainingWork,
      note: !sections?.remaining ? unsummarizedNote : undefined,
    },
    {
      key: 'decisions',
      label: 'Important decisions',
      ready: Boolean(sections?.decisions),
      count: structured?.decisions.length || undefined,
      items: structured?.decisions,
      note: !sections?.decisions ? unsummarizedNote : undefined,
    },
  ];
}

export interface HandoffAgentOption {
  agent: LaunchAgent;
  label: string;
  surface: 'chat' | 'terminal';
}

export function alternativeAgents(
  source: LaunchAgent,
  surface: 'chat' | 'terminal',
  opts: { chatAgents?: readonly ChatAgent[]; agentStatuses?: readonly AgentStatusDTO[] | null },
): HandoffAgentOption[] {
  const installedSet = opts.agentStatuses
    ? new Set(opts.agentStatuses.filter(a => a.installed).map(a => a.kind))
    : null;
  const order: LaunchAgent[] = ['claude-code', 'codex', 'antigravity', 'gemini'];
  const options: HandoffAgentOption[] = [];

  for (const agent of order) {
    if (agent === source) continue;
    if (surface === 'chat') {
      if (agent === 'gemini') {
        if (installedSet?.has('gemini')) {
          options.push({ agent, label: `${AGENT_NAMES[agent]} (terminal)`, surface: 'terminal' });
        }
        continue;
      }
      const inChat = opts.chatAgents?.includes(agent) ?? false;
      if (inChat) {
        options.push({ agent, label: AGENT_NAMES[agent], surface: 'chat' });
      }
    } else {
      const installed = installedSet ? installedSet.has(agent) : true;
      if (installed) {
        options.push({ agent, label: AGENT_NAMES[agent], surface: 'terminal' });
      }
    }
  }
  return options;
}
