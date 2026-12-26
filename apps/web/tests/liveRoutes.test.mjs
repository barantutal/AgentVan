import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ALL_PROJECTS_KEY,
  collectLiveRoutes,
  computeRouteTracks,
  describeChatRequest,
  filterProjectRoutes,
  partitionVisibleRoutes,
  pendingQueueInfo,
  pickInitialRouteId,
  reconcileRouteSelection,
  resolveActiveRoutesProject,
  resolveProjectMode,
  summarizeChatTurns,
  writeProjectMode,
} from '../src/liveRoutes.ts';

test('paused and summary-only runs stay separate across projects and warnings preserve the selected route', () => {
  const orchestrationRuns = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [
    String(i), { id: String(i), goal: 'Same task', cwd: i % 2 ? '/repo/a' : '/repo/b',
      phase: i === 0 ? 'paused' : 'running', pendingDecision: null, updatedAt: String(i) },
  ]));
  const input = { orchestrationRuns, chats: {}, terminals: {}, sessions: {}, tabOrder: [], removedHistory: new Set() };
  const selected = 'orchestration:0';
  orchestrationRuns[1].loopWarning = { id: 'one' };
  const { routes, projects } = collectLiveRoutes(input);
  assert.equal(routes.length, 9);
  assert.equal(routes.find(r => r.id === selected).status, 'idle');
  assert.equal(projects.find(p => p.key === '/repo/a').warningCount, 1);
  assert.equal(projects.find(p => p.key === '/repo/b').warningCount, 0);
  assert.equal(reconcileRouteSelection(selected, routes), selected);
  const { visible } = partitionVisibleRoutes(routes, false, selected);
  assert.ok(visible.some(r => r.id === selected));
  assert.ok(visible.some(r => r.id === 'orchestration:1' && r.warning.id === 'one'));
  assert.equal(collectLiveRoutes({ ...input, dismissed: new Set(['one']) }).routes.some(r => r.warning), false);
});

function makeChat(overrides = {}) {
  return {
    id: 'c1',
    agent: 'claude-code',
    cwd: '/dev/checkout-web',
    model: 'claude-sonnet-4-5',
    title: 'Prevent double charge',
    updatedAt: '2026-12-24T10:00:00.000Z',
    turnId: 't1',
    status: 'ready',
    ...overrides,
  };
}

function makeTerminal(overrides = {}) {
  return {
    id: 'term-1',
    agentKind: 'codex',
    cwd: '/dev/checkout-web',
    createdAt: '2026-12-24T09:50:00.000Z',
    currentSessionId: 'sess-1',
    closedAt: null,
    ...overrides,
  };
}

function makeSession(overrides = {}) {
  return {
    id: 'sess-1',
    agentKind: 'codex',
    cwd: '/dev/checkout-web',
    projectCwd: '/dev/checkout-web',
    title: 'Fix cart totals',
    status: 'working',
    unread: false,
    messageCount: 6,
    lastActivityAt: '2026-12-24T10:02:00.000Z',
    startedAt: '2026-12-24T09:50:00.000Z',
    costUsd: null,
    contextTokens: null,
    contextEstimated: false,
    hasTranscript: true,
    ...overrides,
  };
}

test('collectLiveRoutes combines chats, open agent terminals, external sessions and orchestration while deduplicating and excluding shells', () => {
  const c1 = makeChat({ id: 'c1', status: 'approval', sessionId: 'sess-chat', updatedAt: '2026-12-24T10:01:00.000Z' });
  const c2 = makeChat({ id: 'c2', agent: 'codex', status: 'working', title: 'Cart totals', from: { id: 'c1', turnId: 't1' }, updatedAt: '2026-12-24T10:05:00.000Z' });
  const archived = makeChat({ id: 'c-old', archived: true, status: 'ready' });
  const termAgent = makeTerminal({ id: 'term-1', currentSessionId: 'sess-1' });
  const termDuplicateOfChat = makeTerminal({ id: 'term-dup', currentSessionId: 'sess-chat' });
  const termShell = makeTerminal({ id: 'term-shell', agentKind: 'shell', currentSessionId: null });
  const sess1 = makeSession({
    id: 'sess-1',
    terminalId: 'term-1',
    origin: 'panel',
    status: 'needs_permission',
    attention: { reason: 'permission', tool: 'Bash', message: 'npm test', since: '2026-12-24T10:01:30.000Z' },
  });
  const sessExt = makeSession({
    id: 'sess-ext',
    origin: 'external',
    agentKind: 'gemini',
    title: 'Refund tests',
    status: 'working',
    external: true,
    externalHost: 'iTerm2',
    lastActivityAt: new Date().toISOString(),
  });

  const { routes, projects } = collectLiveRoutes({
    chats: { c1, c2, 'c-old': archived },
    terminals: { 'term-1': termAgent, 'term-dup': termDuplicateOfChat, 'term-shell': termShell },
    tabOrder: ['term-1', 'term-dup', 'term-shell'],
    sessions: { 'sess-1': sess1, 'sess-ext': sessExt },
    removedHistory: new Set(),
    orchestrationRuns: {
      run1: {
        id: 'run1',
        goal: 'Ship checkout v2',
        cwd: '/dev/checkout-web',
        phase: 'review',
        createdAt: '2026-12-24T09:00:00.000Z',
        updatedAt: '2026-12-24T10:03:00.000Z',
        pendingDecision: { kind: 'review', title: 'Review diff', detail: '3 files changed' },
      },
    },
    machineLabel: 'Mac Studio',
  });

  const ids = routes.map((r) => r.id);
  assert.ok(ids.includes('chat:c1'));
  assert.ok(ids.includes('chat:c2'));
  assert.ok(ids.includes('terminal:term-1'));
  assert.ok(ids.includes('orchestration:run1'));
  assert.ok(!ids.includes('chat:c-old'), 'archived ready chats should be excluded');
  assert.ok(!ids.includes('terminal:term-shell'), 'plain shell terminals should be excluded');
  assert.ok(!ids.includes('terminal:term-dup'), 'terminals linked to an existing chat should be deduplicated');

  // Terminal attention must stay terminal-attention (never fabricated chat-approval buttons).
  const termRoute = routes.find((r) => r.id === 'terminal:term-1');
  assert.equal(termRoute.requestKind, 'terminal-attention');
  assert.equal(termRoute.pending, true);
  assert.equal(termRoute.identity.agentInstanceId, 'session:sess-1');
  assert.ok(termRoute.capabilities.canTerminate);
  assert.equal(routes.find(r => r.source === 'external').capabilities.reason, 'observe_only');
  assert.equal(routes.find(r => r.source === 'orchestration').identity.agentInstanceId, 'run:run1');

  // Handoff link is exposed in detail metadata without merging tracks.
  const c2Route = routes.find((r) => r.id === 'chat:c2');
  assert.ok(c2Route.capabilities.canInterrupt);
  assert.equal(c2Route.identity.agentInstanceId, 'chat:c2');
  assert.equal(c2Route.identity.parentAgentId, undefined);
  assert.deepEqual(c2Route.handoffLink, { direction: 'from', chatId: 'c1', title: 'Prevent double charge' });

  // Project group aggregates counts accurately.
  assert.equal(projects.length, 1);
  assert.equal(projects[0].label, 'checkout-web');
  assert.equal(projects[0].pendingCount, 3);
});

test('initial selection picks oldest pending decision and single-focus rule preserves current selection when new approval arrives', () => {
  const olderPending = makeChat({ id: 'c-old-p', status: 'approval', updatedAt: '2026-12-24T09:55:00.000Z' });
  const newerPending = makeChat({ id: 'c-new-p', status: 'approval', updatedAt: '2026-12-24T10:05:00.000Z' });
  const working = makeChat({ id: 'c-work', status: 'working', updatedAt: '2026-12-24T10:06:00.000Z' });

  const { routes } = collectLiveRoutes({
    chats: { 'c-old-p': olderPending, 'c-new-p': newerPending, 'c-work': working },
    terminals: {},
    tabOrder: [],
    sessions: {},
    removedHistory: new Set(),
    orchestrationRuns: {},
    machineLabel: 'Mac Studio',
  });

  // First open picks oldest pending decision.
  assert.equal(pickInitialRouteId(routes), 'chat:c-old-p');

  // If user selected `chat:c-work`, a newly arriving approval does NOT steal selection.
  assert.equal(reconcileRouteSelection('chat:c-work', routes), 'chat:c-work');

  // If previously selected route disappears, falls back to oldest pending.
  assert.equal(reconcileRouteSelection('chat:gone', routes), 'chat:c-old-p');

  // Queue info steps cleanly through pending approvals.
  assert.deepEqual(pendingQueueInfo(routes, 'chat:c-old-p'), {
    total: 2,
    currentPosition: 1,
    nextPendingId: 'chat:c-new-p',
  });
  assert.deepEqual(pendingQueueInfo(routes, 'chat:c-work'), {
    total: 2,
    currentPosition: 0,
    nextPendingId: 'chat:c-old-p',
  });
});

test('partitionVisibleRoutes collapses beyond 6 while keeping all pending decisions and the selected row visible', () => {
  const chats = {};
  for (let i = 0; i < 8; i++) {
    chats[`c${i}`] = makeChat({
      id: `c${i}`,
      title: `Task ${i}`,
      status: i < 2 ? 'approval' : 'ready',
      updatedAt: `2026-12-24T10:0${i}:00.000Z`,
    });
  }
  const { routes } = collectLiveRoutes({
    chats,
    terminals: {},
    tabOrder: [],
    sessions: {},
    removedHistory: new Set(),
    orchestrationRuns: {},
  });

  const { visible, collapsed } = partitionVisibleRoutes(routes, false, 'chat:c7');
  assert.equal(visible.length, 6);
  assert.equal(collapsed.length, 2);
  assert.ok(visible.some((r) => r.id === 'chat:c0'));
  assert.ok(visible.some((r) => r.id === 'chat:c1'));
  assert.ok(visible.some((r) => r.id === 'chat:c7'));

  const expanded = partitionVisibleRoutes(routes, true, 'chat:c7');
  assert.equal(expanded.visible.length, 8);
  assert.equal(expanded.collapsed.length, 0);
});

test('computeRouteTracks omits station dots when no verified events exist and scales smoothly across row counts', () => {
  const geom = computeRouteTracks(4, 70, [3, 0, 2, 1], false);
  assert.equal(geom.height, 280);
  assert.equal(geom.tracks.length, 4);
  assert.equal(geom.tracks[0].dotXs.length, 3);
  assert.equal(geom.tracks[1].dotXs.length, 0);
  assert.equal(geom.tracks[2].dotXs.length, 2);
  assert.equal(geom.tracks[3].dotXs.length, 1);

  const narrow = computeRouteTracks(4, 70, [3, 2, 0, 1], true);
  assert.equal(narrow.tracks[0].dotXs.length, 1);
  assert.equal(narrow.tracks[2].dotXs.length, 0);
});

test('describeChatRequest preserves unabbreviated command text and provider capabilities', () => {
  const longCmd = 'npm test -- payment.test.ts --runInBand --reporter=verbose --filter="double charge idempotency"';
  const desc = describeChatRequest(
    {
      id: 'req-1',
      tool: 'Command',
      cwd: '/dev/checkout-web',
      command: longCmd,
      reason: 'Verify double charge protection',
      projectRule: 'npm test -- payment.test.ts',
    },
    'Claude Code',
  );
  assert.equal(desc.heading, 'Allow Claude Code to run this command?');
  assert.equal(desc.command, longCmd);
  assert.equal(desc.approveLabel, 'Allow once');
  assert.equal(desc.projectRule, 'npm test -- payment.test.ts');
  assert.equal(desc.isQuestion, false);

  const permDesc = describeChatRequest(
    {
      id: 'req-2',
      tool: 'Permissions',
      cwd: '/dev/checkout-web',
      network: true,
      files: [{ access: 'read', path: '/etc/hosts' }],
    },
    'Codex',
  );
  assert.equal(permDesc.approveLabel, 'Allow for this turn');
});

test('summarizeChatTurns counts verified events and extracts latest command/message', () => {
  const summary = summarizeChatTurns([
    {
      id: 'turn-1',
      items: [
        { id: 'i1', kind: 'tool', name: 'Bash', summary: 'npm test -- payment.test.ts' },
        { id: 'i2', kind: 'assistant', text: 'All 8 payment tests passed.' },
      ],
    },
  ]);
  assert.equal(summary.verifiedEventCount, 2);
  assert.equal(summary.latestCommand, 'Bash: npm test -- payment.test.ts');
  assert.equal(summary.latestMessage, 'All 8 payment tests passed.');
});

test('filterProjectRoutes, resolveActiveRoutesProject, and writeProjectMode handle project switching cleanly', () => {
  const { routes, projects } = collectLiveRoutes({
    chats: {
      a: makeChat({ id: 'a', cwd: '/dev/alpha', updatedAt: '2026-12-24T10:05:00.000Z' }),
      b: makeChat({ id: 'b', cwd: '/dev/beta', updatedAt: '2026-12-24T10:01:00.000Z' }),
    },
    terminals: {},
    tabOrder: [],
    sessions: {},
    removedHistory: new Set(),
    orchestrationRuns: {},
  });
  assert.equal(filterProjectRoutes(routes, ALL_PROJECTS_KEY).length, 2);
  assert.equal(filterProjectRoutes(routes, '/dev/alpha').length, 1);
  assert.equal(filterProjectRoutes(routes, '/dev/beta').length, 1);

  assert.equal(resolveActiveRoutesProject(ALL_PROJECTS_KEY, projects), ALL_PROJECTS_KEY);
  assert.equal(resolveActiveRoutesProject('/dev/beta/', projects), '/dev/beta');
  assert.equal(resolveActiveRoutesProject('/dev/nonexistent', projects), '/dev/alpha');
  assert.equal(resolveActiveRoutesProject(null, projects), '/dev/alpha');

  const modes = writeProjectMode({}, '/dev/alpha/', 'routes');
  assert.equal(resolveProjectMode(modes, '/dev/alpha', 'tabs'), 'routes');
  assert.equal(resolveProjectMode(modes, '/dev/beta', 'tabs'), 'tabs');
  // ALL_PROJECTS_KEY is a cross-project filter and should not be persisted as a project directory.
  assert.equal(writeProjectMode(modes, ALL_PROJECTS_KEY, 'routes'), modes);
});

test('partitionVisibleRoutes supports incremental page expansion for large projects', () => {
  const chats = {};
  for (let i = 0; i < 20; i++) {
    chats[`c${i}`] = makeChat({
      id: `c${i}`,
      title: `Task ${i}`,
      status: i === 0 ? 'approval' : 'ready',
      updatedAt: `2026-12-24T10:${String(i).padStart(2, '0')}:00.000Z`,
    });
  }
  const { routes } = collectLiveRoutes({
    chats,
    terminals: {},
    tabOrder: [],
    sessions: {},
    removedHistory: new Set(),
    orchestrationRuns: {},
  });

  const page1 = partitionVisibleRoutes(routes, false, 'chat:c0', 6);
  assert.equal(page1.visible.length, 6);
  assert.equal(page1.collapsed.length, 14);

  const page2 = partitionVisibleRoutes(routes, false, 'chat:c0', 14);
  assert.equal(page2.visible.length, 14);
  assert.equal(page2.collapsed.length, 6);

  const page3 = partitionVisibleRoutes(routes, false, 'chat:c0', 22);
  assert.equal(page3.visible.length, 20);
  assert.equal(page3.collapsed.length, 0);
});
