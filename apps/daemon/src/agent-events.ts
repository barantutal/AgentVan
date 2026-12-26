import { createHash, randomUUID } from 'node:crypto';
import {
  chatIdentity, childIdentity, runIdentity, sessionIdentity,
  type AgentCursor, type AgentLifecycleEvent, type AgentEventKind, type AgentEventPage,
  type ChatSubagent, type ChatSummary, type OrchestrationRun, type TerminalDTO,
} from '@agentvan/shared';
import type { RecordActivityInput } from './activity.ts';
import type { ChatActivityEvent } from './chat/service.ts';
import type { DB } from './db.ts';
import type { SessionRow } from './store.ts';

const retention = 30 * 86400_000;
const pageSize = 100;
const fingerprint = (...values: unknown[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
type Entry = Omit<AgentLifecycleEvent, 'seq' | 'occurredAt' | 'eventId' | 'projectId'>;
type RunDetails = Pick<Entry, 'attemptId' | 'resultCode' | 'fromAgentId'> & { taskId?: string; provider?: string; model?: string };

// Only allowlisted metadata crosses this boundary. Never serialize the original
// activity, turn, command, check output or provider error into this journal.
export class AgentEvents {
  constructor(private readonly db: DB, private readonly notify?: (cursor: AgentCursor) => void) {}

  cursor(): AgentCursor {
    return this.db.prepare<[], AgentCursor>(`SELECT value AS epoch,
      (SELECT coalesce(max(seq), 0) FROM agent_events) AS seq FROM meta WHERE key='agent_epoch'`).get()!;
  }

  page(after?: AgentCursor): AgentEventPage {
    return this.db.transaction(() => {
      const head = this.cursor();
      const reset = !after || after.epoch !== head.epoch || after.seq > head.seq;
      const rows = reset
        ? this.db.prepare<[number], {seq: number; body: string}>(
          'SELECT seq,body FROM agent_events ORDER BY seq DESC LIMIT ?').all(pageSize).reverse()
        : this.db.prepare<[number, number], {seq: number; body: string}>(
          'SELECT seq,body FROM agent_events WHERE seq > ? ORDER BY seq LIMIT ?').all(after.seq, pageSize);
      const events = rows.map(({seq, body}) => ({ ...JSON.parse(body), seq }) as AgentLifecycleEvent);
      const seq = events.at(-1)?.seq ?? head.seq;
      return { cursor: { epoch: head.epoch, seq }, reset, more: seq < head.seq, events };
    })();
  }

  changed() {
    try {
      this.notify?.(this.cursor());
    } catch {
      console.warn('[agent-events] could not notify the panel');
    }
  }

  prune(now = Date.now()) {
    const deleted = this.db.transaction(() => {
      const result = this.db.prepare('DELETE FROM agent_events WHERE created_ms < ?').run(now - retention);
      if (result.changes) this.db.prepare("UPDATE meta SET value=lower(hex(randomblob(16))) WHERE key='agent_epoch'").run();
      return result.changes;
    })();
    if (deleted) this.changed();
  }

  private append(entry: Entry, cwd: string, key: unknown, target = entry.agentInstanceId, at?: string) {
    // A journal failure must not turn a successful provider call into a retry,
    // or prevent an interrupt.
    try {
      this.write(entry, cwd, key, target, at);
    } catch {
      console.warn('[agent-events] could not record lifecycle event');
    }
  }

  private write(entry: Entry, cwd: string, key: unknown, target: string, at?: string) {
    if (target.startsWith('session:') && this.removed(target.slice('session:'.length))) return;
    const ms = at && Number.isFinite(Date.parse(at)) ? Date.parse(at) : Date.now();
    if (ms < Date.now() - retention) return;
    const body = {
      ...entry, eventId: randomUUID(), projectId: fingerprint(cwd), occurredAt: new Date(ms).toISOString(),
      model: entry.model && /^[a-zA-Z0-9._/\[\]-]{1,100}$/.test(entry.model) ? entry.model : undefined,
    };
    const result = this.db.prepare(`INSERT INTO agent_events(dedupe_key,target,created_ms,body,origin)
      VALUES(?,?,?,?,?) ON CONFLICT(dedupe_key) DO NOTHING`)
      .run(fingerprint(entry.agentInstanceId, key), target, ms, JSON.stringify(body), entry.fromAgentId ?? null);
    if (result.changes) this.changed();
  }

  chatHandoff(chat: ChatSummary) {
    if (chat.from) this.append({ ...chatIdentity(chat.id), provider: chat.agent, model: chat.model, attemptId: chat.turnId,
      kind: 'handoff', fromAgentId: chatIdentity(chat.from.id).agentInstanceId }, chat.cwd, 'handoff');
  }

  chat(event: ChatActivityEvent) {
    const { chat, turnId, type } = event;
    const identity = chatIdentity(chat.id);
    if (type === 'request_resolved' && !event.requestId) return;
    const attemptId = chat.retryAttemptId ?? turnId;
    this.append({ ...identity, provider: chat.agent, model: chat.model, attemptId, kind: type },
      chat.cwd, [attemptId, type, 'requestId' in event && event.requestId]);
  }

  chatStop(chat: ChatSummary) {
    this.append({ ...chatIdentity(chat.id), provider: chat.agent, model: chat.model,
      attemptId: chat.retryAttemptId ?? chat.turnId, kind: 'stop_requested' }, chat.cwd, [chat.turnId, 'stop_requested']);
  }

  child(chat: ChatSummary, child: ChatSubagent) {
    const kind = ({ running: 'task_started', completed: 'task_completed',
      failed: 'task_failed', stopped: 'task_stopped' } as const)[child.status];
    if (!kind) return;
    this.append({ ...childIdentity(chat.id, chat.turnId, child.id), kind, provider: chat.agent,
      model: child.model, attemptId: fingerprint(chat.turnId, child.id) }, chat.cwd, kind, chatIdentity(chat.id).agentInstanceId);
  }

  session(input: RecordActivityInput) {
    if (input.source !== 'session' || input.agent === 'shell') return;
    const identity = sessionIdentity({ id: input.targetId, origin: 'panel' });
    const attemptId = input.turnKey ? fingerprint(input.targetId, input.turnKey) : undefined;
    this.append({ ...identity, provider: input.agent, kind: input.type, attemptId, model: input.model },
      input.projectCwd, input.dedupeKey, identity.agentInstanceId, input.at);
  }

  private removed(id: string) {
    return !!this.db.prepare('SELECT 1 FROM removed_history WHERE session_id=?').get(id);
  }

  terminalChild(row: SessionRow, event: Extract<import('@agentvan/shared').AgentEvent,
    { kind: 'subagent.started' | 'subagent.ended' }>) {
    if (row.origin !== 'panel' || !row.terminalId || row.agentKind === 'shell') return;
    const parentAgentId = sessionIdentity(row).agentInstanceId;
    const attemptId = fingerprint(parentAgentId, event.agentId);
    this.append({ source: 'subagent', agentInstanceId: 'terminal-child:' + attemptId, parentAgentId,
      provider: row.agentKind, attemptId, kind: event.kind === 'subagent.started' ? 'task_started' : 'subagent_ended' },
      row.projectCwd ?? row.cwd ?? '', event.kind, parentAgentId, row.lastEventAt ?? undefined);
  }

  terminal(terminal: TerminalDTO, kind: 'stop_requested' | 'terminal_closed') {
    const id = terminal.currentSessionId;
    if (!id || terminal.agentKind === 'shell') return;
    this.append({ ...sessionIdentity({ id, origin: 'panel' }), provider: terminal.agentKind, kind },
      terminal.cwd, [terminal.id, terminal.createdAt, kind]);
  }

  run(r: OrchestrationRun, kind: AgentEventKind, key: string, details: RunDetails = {}) {
    const { taskId, provider, model, ...extra } = details;
    const task = taskId === undefined ? undefined : r.plan?.tasks.find(t => t.id === taskId);
    this.append({ ...runIdentity(r.id, taskId), kind, provider: provider ?? task?.agent ?? r.leader,
      model: model ?? task?.model ?? r.model, ...extra }, r.cwd, [kind, key], runIdentity(r.id).agentInstanceId);
  }
}
