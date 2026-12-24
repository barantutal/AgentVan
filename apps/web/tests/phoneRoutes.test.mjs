import assert from 'node:assert/strict';
import test from 'node:test';
import { buildPhoneRoutes } from '../phone/phoneRoutesLogic.ts';

test('buildPhoneRoutes orders approvals ahead of working and error items, deduplicates approval sessions, and uses unified status vocabulary', () => {
  const approvals = [
    {
      id: 'req-1',
      sessionId: 'sess-1',
      tool: 'Bash',
      cwd: '/dev/checkout',
      input: 'npm test',
      expires: Date.now() + 60_000,
    },
    {
      id: 'req-2',
      sessionId: 'sess-2',
      tool: 'AskUserQuestion',
      cwd: '/dev/checkout',
      input: '',
      expires: Date.now() + 60_000,
      questions: [{ question: 'Proceed?', options: [{ label: 'Yes' }] }],
    },
  ];
  const sessions = [
    { id: 'sess-1', agent: 'claude-code', project: 'checkout', title: 'Fix double charge', status: 'needs_permission', updated: '2026-12-24T10:00:00Z' },
    { id: 'sess-2', agent: 'gemini', project: 'checkout', title: 'Refund flow', status: 'needs_permission', updated: '2026-12-24T10:01:00Z' },
    { id: 'sess-3', agent: 'codex', project: 'checkout', title: 'Cart totals', status: 'working', updated: '2026-12-24T10:02:00Z' },
    { id: 'sess-4', agent: 'claude-code', project: 'checkout', title: 'Idle task', status: 'waiting', updated: '2026-12-24T09:00:00Z' },
  ];
  const chats = [
    { id: 'chat-1', agent: 'claude-code', project: 'checkout', title: 'Review payment', status: 'approval', action: 'decide', updatedAt: '2026-12-24T10:03:00Z', grant: 'g1' },
    { id: 'chat-2', agent: 'codex', project: 'checkout', title: 'Build failed', status: 'error', updatedAt: '2026-12-24T10:04:00Z', grant: 'g1' },
    { id: 'chat-3', agent: 'codex', project: 'checkout', title: 'Old archived', status: 'ready', archived: true, updatedAt: '2026-12-24T08:00:00Z', grant: 'g1' },
  ];

  const items = buildPhoneRoutes(approvals, chats, sessions);

  // Approvals (2 session approvals + 1 chat approval) come first, then working, then error; idle & archived excluded.
  assert.equal(items.length, 5);
  assert.deepEqual(
    items.map((i) => [i.id, i.tone, i.statusLabel, i.stationMark]),
    [
      ['approval:req-1', 'approval', 'Awaiting approval', 'Ⅱ'],
      ['approval:req-2', 'approval', 'Asking a question', 'Ⅱ'],
      ['chat:chat-1', 'approval', 'Awaiting approval', 'Ⅱ'],
      ['session:sess-3', 'working', 'Working', '›'],
      ['chat:chat-2', 'error', 'Error', '!'],
    ],
  );
});

test('buildPhoneRoutes caps output to 6 active items', () => {
  const chats = Array.from({ length: 10 }, (_, i) => ({
    id: `c-${i}`,
    agent: 'claude-code',
    project: 'agentvan',
    title: `Task ${i}`,
    status: i < 2 ? 'approval' : 'working',
    action: i < 2 ? 'decide' : undefined,
    updatedAt: `2026-12-24T10:0${i}:00Z`,
    grant: 'g1',
  }));
  const items = buildPhoneRoutes([], chats, []);
  assert.equal(items.length, 6);
  assert.equal(items.filter((i) => i.pending).length, 2);
});
