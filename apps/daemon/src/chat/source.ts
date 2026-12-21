import fs from 'node:fs';
import type { SessionChatPreview } from '@agentvan/shared';
import { toSessionDTO, type Store } from '../store.ts';
import type { SearchIndex } from '../search.ts';

export type SessionSource = Pick<SessionChatPreview, 'cwd' | 'revision' | 'canFork' | 'messages'> & { agent: string };

/** Resolve by indexed ID on both preview and send. The browser never supplies a transcript path. */
export function sessionSource(store: Store, search: SearchIndex, id: string): SessionSource | undefined {
  const row = store.getSession(id);
  if (!row || store.ownsChat(id) || store.listRemovedHistory().includes(id)) return;
  const { cwd, agentKind, status } = toSessionDTO(row);
  if (!cwd) return;
  const messages = search.conversationPage(id);
  let file: fs.Stats | undefined;
  try { if (row.transcriptPath) file = fs.statSync(row.transcriptPath); }
  catch { /* A local summary can still be used if the provider transcript was moved. */ }
  const canFork = (agentKind === 'claude-code' || agentKind === 'codex') &&
    /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id) &&
    !['starting', 'working', 'needs_permission'].includes(status) && !!file && file.isFile() && messages.length > 0;
  return { cwd, agent: agentKind, canFork, messages,
    revision: [messages.at(-1)?.id, row.transcriptOffset, file && file.size, file && file.mtimeMs].join('-') };
}
