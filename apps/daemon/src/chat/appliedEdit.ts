import type { ChatFileChange, ChatRequest } from '@agentvan/shared';

/** Only call on successful completion of the matching edit tool. No working-tree fallback. */
export function appliedChanges(request: ChatRequest): ChatFileChange[] | undefined {
  if (request.tool === 'Patch') return request.changes;
  if (request.tool === 'Write') return [{ path: request.path, kind: 'add', diff: request.after }];
  if (request.tool !== 'Edit' || request.before === undefined) return;
  // A snippet does not establish absolute line numbers. Keep the anchor patch-relative.
  const lines = (text: string, prefix: string) => text === '' ? []
    : text.replaceAll('\r\n', '\n').replace(/\n$/, '').split('\n').map(line => prefix + line);
  const diff = ['@@', ...lines(request.before, '-'), ...lines(request.after, '+')].join('\n');
  return [{ path: request.path, kind: 'update', diff }];
}
