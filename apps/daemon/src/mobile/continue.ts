import { randomUUID } from 'node:crypto';
import type { PhoneSession } from '@agentvan/shared';
import type { Store } from '../store.ts';
import type { TerminalManager } from '../terminals.ts';
import { supportsContinue } from './composer.ts';

type Action = NonNullable<PhoneSession['action']>;
type Ticket = Action & { terminal: string; updated: string; validUntil: number; busy: boolean };

export function promptText(raw: unknown) {
  if (
    typeof raw !== 'string' ||
    raw.length > 1000 ||
    /[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(raw)
  )
    return;
  const text = raw.trim();
  // Only ordinary single-line text, never CLI commands, shell mode or keyboard shortcuts.
  if (!text || /^[!/?#\\]/.test(text.normalize('NFKC')) || text.endsWith('\\')) return;
  return text;
}

/** A phone action is valid only for the observed turn, across all paired devices. */
export class Continue {
  private tickets = new Map<string, Ticket>();
  constructor(
    private store: Store,
    private terminals: Pick<TerminalManager, 'phoneInput'>,
  ) {}

  invalidate() { this.tickets.clear(); }

  private current(id: string, ticket: Ticket) {
    const row = this.store.getSession(id);
    const t = this.store.getTerminal(ticket.terminal);
    return (
      t &&
      !t.closedAt &&
      t.currentSessionId === id &&
      row?.terminalId === t.id &&
      row.origin === 'panel' &&
      row.hookSeen &&
      row.agentKind === t.agentKind &&
      supportsContinue(t.agentKind) &&
      row.lastEventAt === ticket.updated &&
      row.status === (ticket.kind === 'message' ? 'waiting' : 'working')
    );
  }

  offer(s: PhoneSession, terminal: string): Action | undefined {
    if (s.status !== 'working' && s.status !== 'waiting') return;
    const kind = s.status === 'waiting' ? 'message' : 'stop';
    const previous = this.tickets.get(s.id);
    if (previous?.busy && previous.kind === kind && previous.updated === s.updated) return;
    if (
      previous &&
      previous.validUntil > Date.now() &&
      previous.terminal === terminal &&
      previous.updated === s.updated &&
      previous.kind === kind
    )
      return { kind, token: previous.token };
    const ticket: Ticket = {
      kind,
      terminal,
      updated: s.updated,
      token: randomUUID(),
      validUntil: Date.now() + 60_000,
      busy: false,
    };
    if (!this.current(s.id, ticket)) return;
    for (const [id, t] of this.tickets) if (!t.busy && t.validUntil <= Date.now()) this.tickets.delete(id);
    this.tickets.set(s.id, ticket);
    return { kind, token: ticket.token };
  }

  async run(id: string, action: Action, message: string | undefined, authorized: () => boolean) {
    const t = this.tickets.get(id);
    if (!t || t.busy || t.token !== action.token || t.kind !== action.kind || Date.now() >= t.validUntil) return false;
    const valid = () => !!(this.tickets.get(id) === t && authorized() && this.current(id, t));
    if (!valid()) return false;
    t.busy = true;
    try {
      const agent = this.store.getSession(id)!.agentKind;
      const delivered = await this.terminals.phoneInput(t.terminal, agent, message, valid);
      if (delivered) {
        // Avoid a second submit while the real CLI hook or transcript is catching up.
        const timer = setTimeout(() => {
          if (this.tickets.get(id) === t) this.tickets.delete(id);
        }, 4000);
        timer.unref();
        return true;
      }
    } catch {
      // The CLI or pane may have disappeared after the last poll.
    }
    if (this.tickets.get(id) === t) this.tickets.delete(id);
    return false;
  }
}
