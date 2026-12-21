import type { TranscriptItem } from '@agentvan/shared';

type Tool = Extract<TranscriptItem, { kind: 'tool' }>;
type Activity = { kind: 'activity'; id: string; tools: Tool[]; reads: number };
const exploration = new Set(['Glob', 'Grep', 'Read']);

/** Keep the first ID stable as more calls stream in, so an open group stays open. */
export function groupActivity(items: TranscriptItem[]) {
  const rows: (TranscriptItem | Activity)[] = [];
  for (const item of items) {
    if (item.kind !== 'tool' || !exploration.has(item.name)) {
      rows.push(item);
      continue;
    }
    const last = rows.at(-1);
    const group: Activity = last?.kind === 'activity' ? last : { kind: 'activity', id: item.id, tools: [], reads: 0 };
    if (group !== last) rows.push(group);
    group.tools.push(item);
    if (item.name === 'Read') group.reads++;
  }
  return rows;
}

export function activityLabel({ tools, reads }: Activity) {
  const searches = tools.length - reads;
  return [
    searches && (searches === 1 ? '1 search' : searches + ' searches'),
    reads && (reads === 1 ? '1 file read' : reads + ' file reads'),
  ].filter(Boolean).join(' · ');
}
