import { PHONE_PAGE_SIZE } from '@agentvan/shared';
import type {
  ChatAnswer, PhoneChanges, PhoneChat, PhoneChatPage, PhoneMessage, PhoneRun, PhoneSession, PhoneState,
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
  addChat('Plan offline search', 'Atlas', 'codex', 1, [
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
  addChat('Fix trail search', 'Atlas', 'codex', 2, [
    user('Why does searching for “Pine” miss Pine Ridge Trail?'),
    assistant('The filter compares the entire trail name and treats uppercase and lowercase letters differently.'),
    user('Match any part of the name and ignore case.'),
    assistant('Updated **trail search** in search.ts.\n\n- “pine” finds Pine Ridge Trail.\n- Extra spaces are ignored.\n- Clearing the search restores all trails.\n\nOpen **Review** to inspect the diff.'),
  ]);
  addChat('Update map markers', 'Field Notes', 'claude-code', 6, [
    user('Make nearby trailheads easier to spot.'), assistant('I added a high-contrast pin and a distance label for each trailhead.'),
  ]);
  addChat('Test saved routes', 'Atlas', 'codex', 15, [
    user('Can hikers still see their saved routes offline?'), assistant('Yes. The offline route test passed with three saved routes and no network.'),
  ]);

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
  addSession('Audit map accessibility', 'Field Notes', 'codex', 'working',
    ['Check map accessibility.', 'Checking VoiceOver labels for the map controls…']);
  addSession('Review trail changes', 'Atlas', 'gemini', 'waiting',
    ['Review trail search.', 'I checked the filter. Add a regression test for whitespace-only queries.']);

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
      if (path === '/api/state') return { ...state, now: Date.now() };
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
      const text = [input.prompt || input.text, ...(input.attachments ?? []).map(f => '📎 ' + f.name)].filter(Boolean).join('\n');
      const project = projects.find(p => p.id === input.project);
      const reply = /test/i.test(text)
        ? 'In this demo, 12 tests passed. Open **Review → Runs** to inspect the sample checks.'
        : 'Demo reply · Your message stays here. Try asking about the tests or check the changes in Review.';
      if (project && input.agent) {
        if (path === '/api/chats') return { id: addChat(text.slice(0, 60), project.name, input.agent, 0, [user(text), assistant(reply)]) };
        if (path === '/api/tasks') return { terminalId: addSession(text.slice(0, 60), project.name, input.agent, 'waiting',
          [text, 'Demo task created. You can send a follow-up below.']) };
      }
      const chat = state.chats.find(c => path === '/api/chat/' + c.id);
      if (chat) {
        const page = pages.get(chat.id)!;
        if (page.pending?.tool === 'AskUserQuestion') {
          const value = input.answers?.[0]?.value;
          const selected = typeof value === 'string' ? value : page.pending.questions[0]?.options[value?.[0] ?? -1]?.label;
          if (input.allow) page.messages.push(user(selected || 'Attached an answer'));
          page.messages.push(assistant(input.allow ? 'I’ll use that scope for the offline index.' : 'Skipped. The search plan is unchanged.'));
          delete page.pending;
          chat.status = 'ready';
          chat.action = 'send';
          chat.question = false;
        } else page.messages.push(user(text), assistant(reply));
        chat.updatedAt = ago();
        chat.turnId = page.turnId = crypto.randomUUID();
        return {};
      }
      const approval = state.approvals.find(a => path === '/api/approvals/' + a.id);
      if (approval) {
        state.approvals = state.approvals.filter(a => a !== approval);
        return finish(state.sessions.find(s => s.id === approval.sessionId)!,
          input.decision === 'allow' ? 'Simulated run complete. All 12 tests passed.' : 'Request declined. No tests were run.');
      }
      const session = state.sessions.find(s => path === '/api/sessions/' + s.id + '/continue');
      if (session) return finish(session, input.message ? 'Demo reply · Follow-up received.' : 'Demo task stopped.', input.message);
    }
    throw new Error('This action is unavailable in the demo.');
  }

  // Match HTTP response isolation so a later decision cannot mutate the current React snapshot.
  return (path: string, method = 'GET', body?: unknown) => structuredClone(route(path, method, (body ?? {}) as Input));
}
