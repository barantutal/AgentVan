import fs from 'node:fs';
import path from 'node:path';
import type { IndexingState, TranscriptItem } from '@agentvan/shared';
import { type AgentAdapter, emptySummary } from './adapters/types.ts';
import type { SearchIndex } from './search.ts';
import type { SessionService } from './sessions.ts';
import type { Store } from './store.ts';
import { readNewLines } from './tail.ts';

const DEBOUNCE_MS = 250;
const RESCAN_MS = 60_000;

/**
 * Discovers transcript files and summarizes them incrementally.
 * Each file's offset is kept in the database; after a restart only new
 * bytes are read.
 */
export class Indexer {
  private readonly queue: string[] = [];
  private readonly queued = new Set<string>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private running = false;
  private backfill = { done: 0, total: 0, active: false };
  private watcher: fs.FSWatcher | null = null;
  private rescanTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly adapter: AgentAdapter,
    private readonly store: Store,
    private readonly sessions: SessionService,
    private readonly search: SearchIndex,
    private readonly onProgress?: () => void,
  ) {}

  get state(): IndexingState {
    return { done: this.backfill.done, total: this.backfill.total, running: this.backfill.active };
  }

  async start(): Promise<void> {
    const files = await this.adapter.listTranscripts();
    this.backfill = { done: 0, total: files.length, active: files.length > 0 };
    this.publish();
    for (const file of files) this.enqueue(file);

    try {
      this.watcher = fs.watch(this.adapter.transcriptRoot, { recursive: true }, (_event, name) => {
        if (!name || !this.adapter.isSessionTranscript(name)) return;
        this.schedule(path.join(this.adapter.transcriptRoot, name));
      });
      this.watcher.on('error', () => {
        // If the watch breaks, the periodic rescan carries on.
      });
    } catch {
      // If the root directory doesn't exist, only the periodic rescan runs.
    }

    this.rescanTimer = setInterval(() => void this.rescan(), RESCAN_MS);
    this.rescanTimer.unref();
  }

  stop(): void {
    this.watcher?.close();
    if (this.rescanTimer) clearInterval(this.rescanTimer);
    for (const timer of this.timers.values()) clearTimeout(timer);
  }

  private async rescan(): Promise<void> {
    for (const file of await this.adapter.listTranscripts()) this.enqueue(file);
  }

  private schedule(file: string): void {
    const existing = this.timers.get(file);
    if (existing) clearTimeout(existing);
    this.timers.set(
      file,
      setTimeout(() => {
        this.timers.delete(file);
        this.enqueue(file);
      }, DEBOUNCE_MS),
    );
  }

  private enqueue(file: string): void {
    if (this.queued.has(file)) return;
    this.queued.add(file);
    this.queue.push(file);
    void this.drain();
  }

  private async drain(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (;;) {
        const file = this.queue.shift();
        if (!file) break;
        this.queued.delete(file);
        try {
          await this.process(file);
        } catch {
          // The file may have been deleted or be unreadable; move on to the next.
        }
        if (this.backfill.active) {
          this.backfill.done += 1;
          if (this.backfill.done >= this.backfill.total) this.backfill.active = false;
          if (!this.backfill.active || this.backfill.done % 20 === 0) this.publish();
        }
      }
    } finally {
      this.running = false;
    }
  }

  private async process(file: string): Promise<void> {
    const sessionId = this.adapter.sessionIdFromTranscript(file);
    // Internal ACP review prompts can contain raw patches. Never index their transcripts.
    const acp = this.adapter.kind === 'antigravity' || this.adapter.kind === 'gemini';
    if (acp && this.store.isReviewSession(sessionId)) return;
    const stat = await fs.promises.stat(file);
    const row = this.store.getSession(sessionId);

    let offset = row?.transcriptPath === file ? row.transcriptOffset : 0;
    // Upgrade the usage counters once for active files, without rescanning older history.
    const upgrade = offset > 0 && !row?.summary?.usageIndexed && stat.mtimeMs >= new Date().setHours(0, 0, 0, 0);
    if (upgrade) offset = 0;
    let summary = offset > 0 && row?.summary ? row.summary : emptySummary();
    if (stat.size === offset) return;
    if (stat.size < offset) {
      // File shrank: read from the start.
      offset = 0;
      summary = emptySummary();
    }
    let reset = offset === 0;
    let items: TranscriptItem[] = [];
    let next: number;
    if (this.adapter.readTranscript) {
      const result = await this.adapter.readTranscript(file, summary, offset);
      if (result.reset) reset = true;
      items = result.items;
      next = result.nextOffset;
    } else {
      next = await readNewLines(file, offset, (line) => {
        for (const item of this.adapter.foldLine(summary, line)) items.push(item);
      });
    }
    // Registration may have completed while the provider's first frame was being read.
    if (next === offset || (acp && this.store.isReviewSession(sessionId))) return;
    summary.usageIndexed = true;
    // Keep an unchanged file's search index intact during the usage upgrade.
    if (!upgrade || next !== row?.transcriptOffset) {
      if (reset) this.search.removeSession(sessionId);
      this.search.add(sessionId, items);
    }

    this.sessions.applyTranscript({
      sessionId,
      agentKind: this.adapter.kind,
      transcriptPath: file,
      summary,
      offset: next,
      fileModifiedAt: stat.mtime.toISOString(),
      // During the initial bulk scan, hundreds of rows aren't broadcast one by one; the snapshot is refreshed at the end.
      silent: this.backfill.active,
    });
  }

  private publish(): void {
    if (this.onProgress) { this.onProgress(); return; }
    this.store.emit('change', { type: 'indexing', indexing: this.state });
  }
}
