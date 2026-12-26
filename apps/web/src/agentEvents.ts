import type { AgentCursor, AgentEventPage, AgentLifecycleEvent } from '@agentvan/shared';

// One reader per local panel. WebSocket messages carry a watermark only.
// Epoch changes invalidate every cached entry (deletion, retention or new DB).
export function agentEventReader(
  read: (after?: AgentCursor) => Promise<AgentEventPage>,
  publish: (events: AgentLifecycleEvent[]) => void,
) {
  let cursor: AgentCursor | undefined;
  let events: AgentLifecycleEvent[] = [];
  let wanted: AgentCursor | undefined;
  let reading = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;

  async function drain() {
    if (reading || !wanted) return;
    reading = true;
    try {
      if (cursor && cursor.epoch === wanted.epoch && cursor.seq >= wanted.seq) return;
      while (wanted) {
        const version = generation;
        const page = await read(cursor);
        if (version !== generation) continue;
        cursor = page.cursor;
        events = (page.reset ? page.events : events.concat(page.events)).slice(-500);
        publish(events);
        if (page.more) continue;
        // The HTTP response may have overtaken a pending socket notification.
        if (cursor.epoch !== wanted.epoch || cursor.seq >= wanted.seq) wanted = undefined;
      }
    } catch {
      if (wanted) retry = setTimeout(drain, 2000);
    } finally {
      reading = false;
    }
  }

  return {
    update(head: AgentCursor) {
      clearTimeout(retry);
      if ((wanted ?? cursor)?.epoch !== head.epoch) {
        generation++;
        cursor = undefined;
        events = [];
        publish(events);
      }
      wanted = head;
      void drain();
    },
    disconnect() {
      clearTimeout(retry);
      generation++;
      wanted = undefined;
    },
  };
}
