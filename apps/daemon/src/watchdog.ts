import type { AgentAdapter } from './adapters/types.ts';
import type { SessionService } from './sessions.ts';
import type { Store } from './store.ts';
import type { Tmux } from './tmux.ts';

/** After the busy indicator disappears, how many consecutive idle checks trigger the correction. */
const IDLE_CHECKS = 2;

interface Watch {
  sawBusy: boolean;
  idleChecks: number;
}

/**
 * Fixes sessions stuck in `working`.
 *
 * When the user interrupts a turn with Esc the agent sends no `Stop`. If output had
 * started, an interrupt entry lands in the transcript (see SessionService.applyTranscript);
 * if interrupted before any output, no trace is left. Then the terminal screen is the only evidence.
 *
 * Since the screen text can change between versions, it validates itself: no correction is
 * made for a session until its busy indicator has been seen at least once.
 */
export class Watchdog {
  private readonly watches = new Map<string, Watch>();

  constructor(
    private readonly tmux: Tmux,
    private readonly store: Store,
    private readonly sessions: SessionService,
    private readonly adapters: Map<string, AgentAdapter>,
  ) {}

  async tick(): Promise<void> {
    const active = new Set<string>();

    for (const terminal of this.store.listTerminals({ openOnly: true })) {
      const sessionId = terminal.currentSessionId;
      if (!sessionId) continue;
      const row = this.store.getSession(sessionId);
      if (!row || row.status !== 'working') continue;
      const adapter = this.adapters.get(row.agentKind);
      if (!adapter?.inferBusy) continue;

      active.add(sessionId);
      const screen = await this.tmux.capturePane(terminal.id);
      if (screen === null) continue;
      const busy = adapter.inferBusy(screen);
      if (busy === null) continue;

      const watch = this.watches.get(sessionId) ?? { sawBusy: false, idleChecks: 0 };
      if (busy) {
        watch.sawBusy = true;
        watch.idleChecks = 0;
      } else if (watch.sawBusy) {
        watch.idleChecks += 1;
      }
      this.watches.set(sessionId, watch);

      if (watch.sawBusy && watch.idleChecks >= IDLE_CHECKS) {
        this.watches.delete(sessionId);
        this.sessions.turnInterrupted(sessionId);
      }
    }

    // Drop tracking for sessions no longer working; the next turn starts clean.
    for (const id of this.watches.keys()) if (!active.has(id)) this.watches.delete(id);
  }
}
