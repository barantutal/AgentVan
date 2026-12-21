import type { TranscriptItem } from '@agentvan/shared';

export const chatStatusLabel = { working: 'Working', approval: 'Needs you', stopping: 'Stopping', stopped: 'Stopped', error: 'Interrupted', ready: 'Ready' };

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

/** Only simplify the collapsed title. The review card always receives the full command. */
export function toolTitle(item: Tool) {
  if (item.files?.length) return item.files.length === 1 ? item.files[0]!.split('/').pop() : item.files.length + ' files';
  if (item.name !== 'Command') return item.summary;
  const shell = /^(?:\S*\/)?(?:ba|z|fi)?sh\s+-[a-z]*c\s+(['"])([\s\S]*)\1$/.exec(item.summary);
  const line = (shell?.[2] ?? item.summary).split('\n')[0]!.trim();
  if (!line || line === 'null') return 'Shell command';
  return line.replace(/\s+/g, ' ');
}
