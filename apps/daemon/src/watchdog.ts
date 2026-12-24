import type { AgentAdapter } from './adapters/types.ts';
import type { SessionService } from './sessions.ts';
import type { Store } from './store.ts';
import type { Tmux } from './tmux.ts';

/** After the busy indicator disappears, how many consecutive idle checks trigger the correction. */
const IDLE_CHECKS = 2;

interface Watch {
  updated: string | null;
  idleChecks: number;
}

/**
 * Fixes sessions stuck in `working` and recovers live `unknown` sessions after a restart.
 *
 * When the user interrupts a turn with Esc the agent sends no `Stop`. If output had
 * started, an interrupt entry lands in the transcript (see SessionService.applyTranscript);
 * if interrupted before any output, no trace is left. Then the terminal screen is the only evidence.
 *
 * After a daemon restart, in-flight sessions are marked `unknown` until a live hook arrives.
 * If the terminal screen still shows the busy indicator, the watchdog restores `working`.
 *
 * Since the screen text can change between versions, it validates itself: no idle correction is
 * made for a session until its busy indicator has been seen at least once.
 */
export class Watchdog {
  private readonly watches = new Map<string, Watch>();

  constructor(
    private readonly tmux: Pick<Tmux, 'capturePane'>,
    private readonly store: Store,
    private readonly sessions: SessionService,
    private readonly adapters: ReadonlyMap<string, Pick<AgentAdapter, 'inferBusy'>>,
  ) {}

  async tick(): Promise<void> {
    const active = new Set<string>();

    for (const terminal of this.store.listTerminals({ openOnly: true })) {
      const sessionId = terminal.currentSessionId;
      if (!sessionId) continue;
      const row = this.store.getSession(sessionId);
      if (!row || (row.status !== 'working' && row.status !== 'unknown') || this.sessions.isDelegated(sessionId)) continue;
      const adapter = this.adapters.get(row.agentKind);
      if (!adapter?.inferBusy) continue;

      if (row.status === 'working') active.add(sessionId);
      const screen = await this.tmux.capturePane(terminal.id);
      const busy = screen === null ? null : adapter.inferBusy(screen);
      if (busy === null) {
        const watch = this.watches.get(sessionId);
        if (watch) watch.idleChecks = 0;
        continue;
      }

      // Hooks can arrive during capture or a complete turn can pass between ticks.
      const latest = this.store.getSession(sessionId);
      if (
        latest?.status !== row.status ||
        this.sessions.isDelegated(sessionId) ||
        latest.lastEventAt !== row.lastEventAt ||
        latest.terminalId !== terminal.id ||
        this.store.getTerminal(terminal.id)?.currentSessionId !== sessionId
      ) {
        this.watches.delete(sessionId);
        continue;
      }
      if (row.status === 'unknown') {
        if (busy && this.sessions.recoverWorking(sessionId)) {
          active.add(sessionId);
          this.watches.set(sessionId, { updated: row.lastEventAt, idleChecks: 0 });
        }
        continue;
      }
      if (busy) {
        this.watches.set(sessionId, { updated: row.lastEventAt, idleChecks: 0 });
        continue;
      }
      const watch = this.watches.get(sessionId);
      if (watch && watch.updated === row.lastEventAt && ++watch.idleChecks >= IDLE_CHECKS) {
        this.watches.delete(sessionId);
        this.sessions.turnInterrupted(sessionId);
      }
    }

    // Drop tracking for sessions no longer working; the next turn starts clean.
    for (const id of this.watches.keys()) if (!active.has(id)) this.watches.delete(id);
  }
}
