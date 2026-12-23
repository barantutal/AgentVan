import { PHONE_PAGE_SIZE } from '@agentvan/shared';
import type {
  ActivityAwaySummary, ActivityEventDTO, ActivityEventType, ActivityFeedResponse, ActivityFilter,
  ActivityReadResponse, ChatAnswer, PhoneChanges, PhoneChat, PhoneChatPage, PhoneMessage, PhoneRun,
  PhoneSession, PhoneState,
} from '@agentvan/shared';

const ago = (minutes = 0) => new Date(Date.now() - minutes * 60_000).toISOString();
const user = (text: string) => ({ kind: 'user' as const, text, truncated: false, turnStart: true });
const assistant = (text: string) => ({ kind: 'assistant' as const, text, truncated: false });
const changes: PhoneChanges = {
  untracked: 0,
  diff: {
    truncated: false,
    files: [
      { name: 'src/trails/search.ts', added: 5, removed: 1, lines: [
        '@@ -4,5 +4,9 @@', '   trails: Trail[],', '   query: string,', ' ) {',
        '-  return trails.filter(t => t.name === query)',
        '+  const term = query.trim().toLowerCase()', '+  if (!term) return trails',
        '+  return trails.filter(t =>', '+    t.name.toLowerCase().includes(term)', '+  )', ' }',
      ] },
      { name: 'tests/search.test.ts', added: 3, removed: 0, lines: [
        '@@ -8,0 +9,3 @@', "+it('matches partial names', () => {",
        "+  expect(search([pine], 'PINE')).toEqual([pine])", '+})',
      ] },
    ],
  },
};

type Input = {
  text?: string; prompt?: string; message?: string; project?: string; agent?: 'claude-code' | 'codex';
  decision?: 'allow' | 'deny'; allow?: boolean; answers?: ChatAnswer[]; attachments?: { name: string }[];
  eventIds?: string[]; upToSeq?: number;
};

// One in-memory workspace per page. Never forward an unknown request to a real server.
export function createDemo() {
  const projects = [{ id: 'atlas', name: 'Atlas' }, { id: 'notes', name: 'Field Notes' }];
  const state: PhoneState = {
    now: Date.now(), canContinue: true, canCreateChat: true, publicKey: '', subscribed: false,
    reviews: projects.slice(0, 1), chats: [], sessions: [], approvals: [],
    battery: { percent: 92, state: 'discharging' },
    usage: [
      { agent: 'codex', reportedAt: Date.now(), windows: [{ minutes: 300, used: 32, resetsAt: Date.now() + 7200000 }] },
      { agent: 'claude-code', reportedAt: Date.now(), windows: [{ minutes: 300, used: 18, resetsAt: Date.now() + 10800000 }] },
    ],
  };
  const pages = new Map<string, PhoneChatPage>();
  const history = new Map<string, PhoneMessage[]>();
  const run: PhoneRun = {
    id: 'search', goal: 'Improve trail search', branch: 'feature/trail-search', leader: 'codex',
    phase: 'done', updatedAt: ago(3), truncated: false, diff: changes.diff,
    tasks: [
      { id: 'T1', agent: 'codex', brief: 'Match partial names regardless of case.', status: 'done' },
      { id: 'T2', agent: 'claude-code', brief: 'Cover partial matches in the test suite.', status: 'done' },
    ],
    checks: [{ command: 'npm test -- search', status: 'passed' }],
  };

  function addChat(title: string, project: string, agent: PhoneChat['agent'], minutes: number,
                   messages: PhoneChatPage['messages'], pending?: PhoneChatPage['pending']) {
    const id = crypto.randomUUID(), turnId = crypto.randomUUID();
    state.chats.push({
      id, project, title, agent, turnId, grant: 'sample', model: '', updatedAt: ago(minutes),
      status: pending ? 'approval' : 'ready', action: pending ? 'decide' : 'send',
      question: pending?.tool === 'AskUserQuestion',
    });
    pages.set(id, { turnId, messages, pending });
    return id;
  }
  const offlineSearchChat = addChat('Plan offline search', 'Atlas', 'codex', 1, [
    user('Make trail search work when hikers lose their connection.'),
    assistant('I can search a local index offline. A larger index will use more space on the device.'),
  ], { id: 'scope', tool: 'AskUserQuestion', questions: [{
    id: 'trails', question: 'Which trails should be available offline?', recommended: 0,
    multiSelect: false, allowCustom: true, options: [
      { label: 'Saved trails', description: 'Keep a small index of bookmarked trails.' },
      { label: 'Downloaded regions', description: 'Include every trail in each offline map.' },
      { label: 'All trails', description: 'Download the full index for every region.' },
    ],
  }] });
  const fixSearchChat = addChat('Fix trail search', 'Atlas', 'codex', 2, [
    user('Why does searching for “Pine” miss Pine Ridge Trail?'),
    assistant('The filter compares the entire trail name and treats uppercase and lowercase letters differently.'),
    user('Match any part of the name and ignore case.'),
    assistant('Updated **trail search** in search.ts.\n\n- “pine” finds Pine Ridge Trail.\n- Extra spaces are ignored.\n- Clearing the search restores all trails.\n\nOpen **Review** to inspect the diff.'),
  ]);
  const mapMarkersChat = addChat('Update map markers', 'Field Notes', 'claude-code', 6, [
    user('Make nearby trailheads easier to spot.'), assistant('I added a high-contrast pin and a distance label for each trailhead.'),
  ]);
  const savedRoutesChat = addChat('Test saved routes', 'Atlas', 'codex', 15, [
    user('Can hikers still see their saved routes offline?'), assistant('Yes. The offline route test passed with three saved routes and no network.'),
  ]);
  // Mark Fix trail search as followed so the Following filter has realistic sample events.
  state.chats.find(c => c.id === fixSearchChat)!.following = true;

  function addSession(title: string, project: string, agent: string, status: PhoneSession['status'], messages: string[]) {
    const id = crypto.randomUUID();
    state.sessions.push({
      id, terminalId: id, title, project, agent, status, updated: ago(state.sessions.length),
      reviewId: project === 'Atlas' ? 'atlas' : undefined,
      action: status === 'needs_permission' ? undefined : { kind: status === 'working' ? 'stop' : 'message', token: id },
    });
    history.set(id, messages.map((text, i) => ({ id: i + 1, kind: i % 2 ? 'assistant' : 'user', text, truncated: false })));
    return id;
  }
  const tests = addSession('Run the search tests', 'Atlas', 'claude-code', 'needs_permission',
    ['Check the search filter again.', 'Ready to run the trail search tests.']);
  state.approvals.push({ id: 'test', sessionId: tests, tool: 'Bash', cwd: '/projects/atlas',
    input: JSON.stringify({ command: 'npm test -- search' }, null, 2), expires: Infinity });
  const auditSession = addSession('Audit map accessibility', 'Field Notes', 'codex', 'working',
    ['Check map accessibility.', 'Checking VoiceOver labels for the map controls…']);
  const reviewSession = addSession('Review trail changes', 'Atlas', 'gemini', 'waiting',
    ['Review trail search.', 'I checked the filter. Add a regression test for whitespace-only queries.']);

  type DemoEvent = Omit<ActivityEventDTO, 'unread'> & { updatedRev: number };
  let activitySeq = 0;
  let activityRev = 0;
  let lastSeenSeq = 0;
  let lastSeenAt = ago(47);
  const readSeqs = new Set<number>();
  const activityLog: DemoEvent[] = [];

  function pushActivity(entry: {
    source: 'chat' | 'session';
    type: ActivityEventType;
    agent: string;
    project: string;
    targetId: string;
    terminalId?: string;
    title: string;
    requestId?: string;
    tool?: string;
    durationMs?: number;
    resolved?: boolean;
    pending?: boolean;
    following?: boolean;
    minutesAgo: number;
  }) {
    activitySeq += 1;
    activityRev += 1;
    activityLog.push({
      id: crypto.randomUUID(),
      seq: activitySeq,
      source: entry.source,
      type: entry.type,
      agent: entry.agent,
      project: entry.project,
      targetId: entry.targetId,
      ...(entry.terminalId ? { terminalId: entry.terminalId } : {}),
      title: entry.title,
      ...(entry.requestId ? { requestId: entry.requestId } : {}),
      ...(entry.tool ? { tool: entry.tool } : {}),
      ...(entry.durationMs != null ? { durationMs: entry.durationMs } : {}),
      ...(entry.resolved !== undefined ? { resolved: entry.resolved } : {}),
      ...(entry.pending ? { pending: true } : {}),
      ...(entry.following ? { following: true } : {}),
      createdAt: ago(entry.minutesAgo),
      updatedRev: activityRev,
    });
  }

  // Older history (already read before the user stepped away 47 minutes ago)
  pushActivity({
    source: 'chat', type: 'task_completed', agent: 'codex', project: 'Atlas',
    targetId: savedRoutesChat, title: 'Test saved routes', durationMs: 190_000, minutesAgo: 3 * 1440 + 40,
  });
  pushActivity({
    source: 'chat', type: 'task_stopped', agent: 'antigravity', project: 'Atlas',
    targetId: fixSearchChat, title: 'Generate GPX export', durationMs: 19_000, following: true, minutesAgo: 1440 + 180,
  });
  pushActivity({
    source: 'chat', type: 'question_answered', agent: 'claude-code', project: 'Field Notes',
    targetId: mapMarkersChat, title: 'Update map markers', tool: 'AskUserQuestion', minutesAgo: 1440 + 120,
  });
  pushActivity({
    source: 'session', type: 'approval_denied', agent: 'claude-code', project: 'Field Notes',
    targetId: auditSession, terminalId: auditSession, title: 'Prune map cache', tool: 'Bash', minutesAgo: 1440 + 65,
  });
  pushActivity({
    source: 'chat', type: 'approval_approved', agent: 'codex', project: 'Atlas',
    targetId: fixSearchChat, title: 'Fix trail search', tool: 'Edit', following: true, minutesAgo: 1440 + 30,
  });
  lastSeenSeq = activitySeq;

  // Unread activity from the last 47 minutes ("While you were away · 47 min")
  pushActivity({
    source: 'session', type: 'task_completed', agent: 'gemini', project: 'Atlas',
    targetId: reviewSession, terminalId: reviewSession, title: 'Review trail changes', durationMs: 54_000, minutesAgo: 38,
  });
  pushActivity({
    source: 'chat', type: 'task_completed', agent: 'claude-code', project: 'Field Notes',
    targetId: mapMarkersChat, title: 'Update map markers', durationMs: 135_000, minutesAgo: 26,
  });
  pushActivity({
    source: 'chat', type: 'task_failed', agent: 'antigravity', project: 'Field Notes',
    targetId: mapMarkersChat, title: 'Sync offline tiles', durationMs: 42_000, minutesAgo: 18,
  });
  pushActivity({
    source: 'chat', type: 'task_completed', agent: 'codex', project: 'Atlas',
    targetId: fixSearchChat, title: 'Fix trail search', durationMs: 108_000, following: true, minutesAgo: 9,
  });
  pushActivity({
    source: 'session', type: 'task_started', agent: 'codex', project: 'Field Notes',
    targetId: auditSession, terminalId: auditSession, title: 'Audit map accessibility', minutesAgo: 5,
  });
  pushActivity({
    source: 'session', type: 'approval_requested', agent: 'claude-code', project: 'Atlas',
    targetId: tests, terminalId: tests, title: 'Run the search tests', requestId: 'test', tool: 'Bash',
    pending: true, resolved: false, minutesAgo: 3,
  });
  pushActivity({
    source: 'chat', type: 'question_received', agent: 'codex', project: 'Atlas',
    targetId: offlineSearchChat, title: 'Plan offline search', requestId: 'scope', tool: 'AskUserQuestion',
    pending: true, resolved: false, minutesAgo: 1,
  });

  function resolveDemoRequest(source: 'chat' | 'session', targetId: string, requestId: string) {
    for (const item of activityLog) {
      if (item.source === source && item.targetId === targetId && item.requestId === requestId && item.pending) {
        activityRev += 1;
        item.pending = false;
        item.resolved = true;
        item.updatedRev = activityRev;
      }
    }
  }

  function computeDemoAway(): ActivityAwaySummary {
    let unreadCount = 0;
    let completed = 0;
    let failed = 0;
    let stopped = 0;
    let needsAttention = 0;
    for (const item of activityLog) {
      if (item.seq <= lastSeenSeq) continue;
      if (!readSeqs.has(item.seq)) {
        unreadCount += 1;
        if (item.type === 'task_completed') completed += 1;
        else if (item.type === 'task_failed') failed += 1;
        else if (item.type === 'task_stopped') stopped += 1;
      }
      if (item.pending) needsAttention += 1;
    }
    return { since: lastSeenAt, unreadCount, completed, failed, stopped, needsAttention };
  }

  function matchesDemoFilter(item: DemoEvent, filter: ActivityFilter) {
    if (filter === 'all') return true;
    if (filter === 'attention') return !!item.pending;
    if (filter === 'completed') return item.type === 'task_completed';
    if (filter === 'failed') return item.type === 'task_failed';
    return !!item.following;
  }

  function toDemoDTO(item: DemoEvent): ActivityEventDTO {
    const { updatedRev: _rev, ...rest } = item;
    return { ...rest, unread: item.seq > lastSeenSeq && !readSeqs.has(item.seq) };
  }

  function finish(session: PhoneSession, response: string, prompt?: string) {
    const rows = history.get(session.id)!;
    if (prompt) rows.push({ ...user(prompt), id: rows.length + 1 });
    rows.push({ ...assistant(response), id: rows.length + 1 });
    session.messageVersion = rows.length;
    session.status = 'waiting';
    session.action = { kind: 'message', token: session.id };
    session.updated = ago();
    return {};
  }

  function route(path: string, method: string, input: Input) {
    if (method === 'GET') {
      if (path === '/api/state') {
        const away = computeDemoAway();
        return {
          ...state,
          activityUnread: away.unreadCount,
          activityAttention: away.needsAttention,
          activityRev,
          now: Date.now(),
        };
      }
      if (path === '/api/activity' || path.startsWith('/api/activity?')) {
        const params = new URLSearchParams(path.includes('?') ? path.slice(path.indexOf('?') + 1) : '');
        const filter = (params.get('filter') || 'all') as ActivityFilter;
        const limit = Math.min(100, Math.max(1, Number(params.get('limit') || 30)));
        const before = params.has('before') ? Number(params.get('before')) : undefined;
        const since = params.has('since') ? Number(params.get('since')) : undefined;
        const sinceRev = params.has('rev') ? Number(params.get('rev')) : undefined;
        const desc = [...activityLog].sort((a, b) => b.seq - a.seq);
        const away = computeDemoAway();
        if (since !== undefined) {
          const events = desc.filter(i => i.seq > since && matchesDemoFilter(i, filter)).map(toDemoDTO);
          const resolvedIds = sinceRev !== undefined
            ? desc.filter(i => i.seq <= since && i.updatedRev > sinceRev && i.resolved && !i.pending).map(i => i.id)
            : [];
          return {
            events,
            ...(resolvedIds.length ? { resolvedIds } : {}),
            away,
            latestSeq: activitySeq,
            rev: activityRev,
            hasMore: false,
            now: Date.now(),
          } satisfies ActivityFeedResponse;
        }
        const filtered = desc.filter(i => (before === undefined || i.seq < before) && matchesDemoFilter(i, filter));
        const page = filtered.slice(0, limit).map(toDemoDTO);
        const hasMore = filtered.length > limit;
        return {
          events: page,
          away,
          latestSeq: activitySeq,
          rev: activityRev,
          ...(hasMore ? { nextCursor: page.at(-1)?.seq } : {}),
          hasMore,
          now: Date.now(),
        } satisfies ActivityFeedResponse;
      }
      if (path === '/api/tasks/options' || path === '/api/chats/options') {
        const agents = ['codex', 'claude-code'];
        return { ticket: 'demo', projects, agents: path.includes('/tasks/') ? agents : agents.map(agent => ({ agent, models: [] })) };
      }
      if (path === '/api/review/atlas/changes') return changes;
      if (path === '/api/review/atlas/changes?stats=1') {
        const { files } = changes.diff;
        return { count: files.length, names: files.map(f => f.name), untracked: 0,
          added: files.reduce((n, f) => n + f.added, 0), removed: files.reduce((n, f) => n + f.removed, 0) };
      }
      if (path === '/api/review/atlas/runs') return [run];
      if (path === '/api/review/atlas/runs/search') return run;
      const messages = path.match(/^\/api\/messages\/([^/]+)(?:\?before=(\d+))?$/);
      if (messages) {
        const rows = history.get(messages[1]!)!;
        return rows.filter(row => !messages[2] || row.id < Number(messages[2])).slice(-PHONE_PAGE_SIZE);
      }
      const chat = state.chats.find(c => path === '/api/chat/' + c.id);
      if (chat) return pages.get(chat.id);
    }
    if (method === 'POST') {
      if (path === '/api/activity/read') {
        if (typeof input.upToSeq === 'number' && input.upToSeq >= 0) {
          const clamped = Math.min(input.upToSeq, activitySeq);
          lastSeenSeq = Math.max(lastSeenSeq, clamped);
          lastSeenAt = new Date().toISOString();
          for (const seq of [...readSeqs]) if (seq <= lastSeenSeq) readSeqs.delete(seq);
          activityRev += 1;
        }
        if (Array.isArray(input.eventIds)) {
          for (const id of input.eventIds) {
            const found = activityLog.find(e => e.id === id);
            if (found && found.seq > lastSeenSeq) readSeqs.add(found.seq);
          }
          activityRev += 1;
        }
        return {
          ok: true,
          away: computeDemoAway(),
          latestSeq: activitySeq,
          rev: activityRev,
          now: Date.now(),
        } satisfies ActivityReadResponse;
      }
      const text = [input.prompt || input.text, ...(input.attachments ?? []).map(f => '📎 ' + f.name)].filter(Boolean).join('\n');
      const project = projects.find(p => p.id === input.project);
      const reply = /test/i.test(text)
        ? 'In this demo, 12 tests passed. Open **Review → Runs** to inspect the sample checks.'
        : 'Demo reply · Your message stays here. Try asking about the tests or check the changes in Review.';
      if (project && input.agent) {
        if (path === '/api/chats') {
          const id = addChat(text.slice(0, 60), project.name, input.agent, 0, [user(text), assistant(reply)]);
          pushActivity({ source: 'chat', type: 'task_started', agent: input.agent, project: project.name, targetId: id, title: text.slice(0, 60), minutesAgo: 0 });
          pushActivity({ source: 'chat', type: 'task_completed', agent: input.agent, project: project.name, targetId: id, title: text.slice(0, 60), durationMs: 4_000, minutesAgo: 0 });
          return { id };
        }
        if (path === '/api/tasks') {
          const terminalId = addSession(text.slice(0, 60), project.name, input.agent, 'waiting',
            [text, 'Demo task created. You can send a follow-up below.']);
          pushActivity({ source: 'session', type: 'task_started', agent: input.agent, project: project.name, targetId: terminalId, terminalId, title: text.slice(0, 60), minutesAgo: 0 });
          pushActivity({ source: 'session', type: 'task_completed', agent: input.agent, project: project.name, targetId: terminalId, terminalId, title: text.slice(0, 60), durationMs: 6_000, minutesAgo: 0 });
          return { terminalId };
        }
      }
      const chat = state.chats.find(c => path === '/api/chat/' + c.id);
      if (chat) {
        const page = pages.get(chat.id)!;
        if (page.pending?.tool === 'AskUserQuestion') {
          const pendingId = page.pending.id;
          const value = input.answers?.[0]?.value;
          const selected = typeof value === 'string' ? value : page.pending.questions[0]?.options[value?.[0] ?? -1]?.label;
          if (input.allow) page.messages.push(user(selected || 'Attached an answer'));
          page.messages.push(assistant(input.allow ? 'I’ll use that scope for the offline index.' : 'Skipped. The search plan is unchanged.'));
          delete page.pending;
          chat.status = 'ready';
          chat.action = 'send';
          chat.question = false;
          resolveDemoRequest('chat', chat.id, pendingId);
          if (input.allow) {
            pushActivity({ source: 'chat', type: 'question_answered', agent: chat.agent, project: chat.project, targetId: chat.id, title: chat.title, requestId: pendingId, tool: 'AskUserQuestion', following: chat.following, minutesAgo: 0 });
          }
          pushActivity({ source: 'chat', type: 'task_completed', agent: chat.agent, project: chat.project, targetId: chat.id, title: chat.title, durationMs: 14_000, following: chat.following, minutesAgo: 0 });
        } else {
          page.messages.push(user(text), assistant(reply));
          pushActivity({ source: 'chat', type: 'task_completed', agent: chat.agent, project: chat.project, targetId: chat.id, title: chat.title, durationMs: 8_000, following: chat.following, minutesAgo: 0 });
        }
        chat.updatedAt = ago();
        chat.turnId = page.turnId = crypto.randomUUID();
        return {};
      }
      const approval = state.approvals.find(a => path === '/api/approvals/' + a.id);
      if (approval) {
        state.approvals = state.approvals.filter(a => a !== approval);
        const session = state.sessions.find(s => s.id === approval.sessionId)!;
        resolveDemoRequest('session', session.id, approval.id);
        pushActivity({
          source: 'session',
          type: input.decision === 'allow' ? 'approval_approved' : 'approval_denied',
          agent: session.agent,
          project: session.project,
          targetId: session.id,
          terminalId: session.terminalId,
          title: session.title,
          requestId: approval.id,
          tool: approval.tool,
          minutesAgo: 0,
        });
        pushActivity({
          source: 'session',
          type: 'task_completed',
          agent: session.agent,
          project: session.project,
          targetId: session.id,
          terminalId: session.terminalId,
          title: session.title,
          durationMs: 11_000,
          minutesAgo: 0,
        });
        return finish(session,
          input.decision === 'allow' ? 'Simulated run complete. All 12 tests passed.' : 'Request declined. No tests were run.');
      }
      const session = state.sessions.find(s => path === '/api/sessions/' + s.id + '/continue');
      if (session) {
        pushActivity({
          source: 'session',
          type: input.message ? 'task_completed' : 'task_stopped',
          agent: session.agent,
          project: session.project,
          targetId: session.id,
          terminalId: session.terminalId,
          title: session.title,
          durationMs: input.message ? 7_000 : 21_000,
          minutesAgo: 0,
        });
        return finish(session, input.message ? 'Demo reply · Follow-up received.' : 'Demo task stopped.', input.message);
      }
    }
    throw new Error('This action is unavailable in the demo.');
  }

  // Match HTTP response isolation so a later decision cannot mutate the current React snapshot.
  return (path: string, method = 'GET', body?: unknown) => structuredClone(route(path, method, (body ?? {}) as Input));
}
