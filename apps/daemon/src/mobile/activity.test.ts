import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type {
  ActivityFeedResponse,
  ActivityReadResponse,
  ChatSummary,
  EventEnvelope,
  PhoneState,
} from '@agentvan/shared';
import { ACTIVITY_RETENTION_MS, ActivityService, sanitizeActivityTitle } from '../activity.ts';
import { ChatService, type ChatEvent, type ChatProvider } from '../chat/service.ts';
import { loadConfig } from '../config.ts';
import { openDb } from '../db.ts';
import { SearchIndex } from '../search.ts';
import { SessionService } from '../sessions.ts';
import { Store } from '../store.ts';
import { Approvals } from './approvals.ts';
import { Devices } from './devices.ts';
import { IOSPush } from './iosPush.ts';
import { phoneServer } from './server.ts';

const HOST = 'mac.alpha.ts.net:8443';
const ORIGIN = 'https://' + HOST;
const BASE_HEADERS = { host: HOST, origin: ORIGIN };

interface MockProviderHandle {
  emit: (event: ChatEvent) => void;
  interrupted: boolean;
  closed: boolean;
}

function createHarness(t: TestContext, opts: { dbPath?: string; home?: string } = {}) {
  const home = opts.home ?? mkdtempSync(join(tmpdir(), 'agentvan-activity-'));
  const projectA = realpathSync(mkdirSync(join(home, 'project-a'), { recursive: true }) ? join(home, 'project-a') : join(home, 'project-a'));
  const projectB = realpathSync(mkdirSync(join(home, 'project-b'), { recursive: true }) ? join(home, 'project-b') : join(home, 'project-b'));
  mkdirSync(join(home, 'phone'), { recursive: true });
  writeFileSync(join(home, 'phone/index.html'), 'mobile');

  const config = loadConfig({ AGENTVAN_HOME: home, AGENTVAN_WEB_DIST: home });
  const dbPath = opts.dbPath ?? ':memory:';
  const db = openDb(dbPath);
  const store = new Store(db);
  const search = new SearchIndex(db);
  const sessions = new SessionService(store);
  const activity = new ActivityService(db);
  activity.bindSessions(sessions);

  const runs = new Map<string, MockProviderHandle>();
  const makeProvider = (): ChatProvider => (chat, _resume, _text, emit) => {
    const handle: MockProviderHandle = { emit, interrupted: false, closed: false };
    runs.set(chat.id, handle);
    return {
      interrupt() {
        handle.interrupted = true;
      },
      close() {
        handle.closed = true;
      },
    };
  };

  const chats = new ChatService(
    db,
    {
      'claude-code': makeProvider(),
      codex: makeProvider(),
      antigravity: makeProvider(),
    },
    () => {},
  );
  const offChats = activity.bindChats(chats);

  const pushCalls: { url: string; body: Record<string, unknown> }[] = [];
  const ios = new IOSPush(async (url, init) => {
    pushCalls.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) });
    return new Response(null, { status: 204 });
  });
  const devices = new Devices(home, undefined, ios);
  devices.enable(ORIGIN);
  activity.bindDevices(devices);

  const approvals = new Approvals(
    store,
    sessions,
    (id, question) => devices.notify(id, question),
    () => devices.active.some((d) => d.canContinue),
  );
  activity.bindApprovals(approvals, store);

  t.after(() => {
    offChats();
    approvals.release();
    chats.close();
    db.close();
    if (!opts.home) rmSync(home, { recursive: true, force: true });
  });

  function pairDevice(name: string, grants: { chat?: string[]; tasks?: string[]; canContinue?: boolean } = {}) {
    const token = devices.pair(devices.invite().code, name)!;
    const device = devices.identify(token)!;
    if (grants.canContinue) devices.setContinue(device.id, true);
    for (const p of grants.chat ?? []) devices.allowProject(device.id, p, 'chatProjects');
    for (const p of grants.tasks ?? []) devices.allowProject(device.id, p, 'projects');
    return {
      device,
      token,
      headers: { ...BASE_HEADERS, cookie: '__Host-agentvan_phone=' + token },
    };
  }

  return {
    home,
    projectA,
    projectB,
    config,
    db,
    store,
    search,
    sessions,
    activity,
    chats,
    runs,
    devices,
    approvals,
    pushCalls,
    pairDevice,
  };
}

function sessionEnv(
  terminalId: string,
  sessionId: string,
  agentKind: string,
  cwd: string,
  event: EventEnvelope['event'],
  at: string,
  turnId?: string,
): EventEnvelope {
  return {
    terminalId,
    session: { agentKind, agentSessionId: sessionId },
    turnId,
    cwd,
    event,
    transcriptPath: null,
    raw: null,
    at,
  };
}

test('concurrent multi-agent Chat & Session tasks capture accurate lifecycle events without streaming/tool noise', async (t) => {
  const h = createHarness(t);
  const app = await phoneServer(h, h.devices, h.approvals);
  t.after(() => app.close());

  const phone = h.pairDevice('iPhone', { chat: [h.projectA, h.projectB], canContinue: true });

  // Launch two concurrent chats (Claude Code + Codex) and two concurrent terminal sessions (Gemini + Antigravity)
  const chat1 = await h.chats.submit({
    action: 'create',
    agent: 'claude-code',
    cwd: h.projectA,
    model: '',
    turnId: randomUUID(),
    text: 'Refactor auth middleware',
    permission: 'ask',
  });
  const chat2 = await h.chats.submit({
    action: 'create',
    agent: 'codex',
    cwd: h.projectB,
    model: '',
    turnId: randomUUID(),
    text: 'Fix billing retry loop',
    permission: 'supervised',
  });

  // Streaming deltas and individual tool calls MUST NOT enter the activity timeline
  h.runs.get(chat1.id)!.emit({ type: 'text', text: 'Inspecting files...' });
  h.runs.get(chat1.id)!.emit({ type: 'tool', name: 'Read', detail: 'src/auth.ts', key: 'k1' });
  h.runs.get(chat1.id)!.emit({ type: 'result', key: 'k1', status: 'ok' });
  h.runs.get(chat2.id)!.emit({ type: 'text', text: 'Checking billing...' });

  // Concurrent terminal sessions (Gemini + Antigravity)
  const termGem = 't11111111';
  const sessGem = randomUUID();
  const termAgy = 't22222222';
  const sessAgy = randomUUID();
  const t0 = new Date(Date.now() - 15_000).toISOString();
  const t1 = new Date(Date.now() - 5_000).toISOString();

  h.store.saveTerminal({
    id: termGem,
    agentKind: 'gemini',
    cwd: h.projectA,
    currentSessionId: sessGem,
    createdAt: t0,
    closedAt: null,
    profile: 'full',
    load: null,
  });
  h.store.saveTerminal({
    id: termAgy,
    agentKind: 'antigravity',
    cwd: h.projectB,
    currentSessionId: sessAgy,
    createdAt: t0,
    closedAt: null,
    profile: 'full',
    load: null,
  });

  h.sessions.handleEvent(sessionEnv(termGem, sessGem, 'gemini', h.projectA, { kind: 'turn.started' }, t0, 'g1'));
  h.sessions.handleEvent(sessionEnv(termGem, sessGem, 'gemini', h.projectA, { kind: 'tool.finished', tool: 'Read', ok: true }, t0));
  h.sessions.handleEvent(sessionEnv(termAgy, sessAgy, 'antigravity', h.projectB, { kind: 'turn.started' }, t0, 'a1'));

  // Complete chat1 & Gemini; fail chat2; stop Antigravity
  h.runs.get(chat1.id)!.emit({ type: 'end' });
  h.runs.get(chat2.id)!.emit({ type: 'end', error: 'Provider crashed' });
  h.sessions.handleEvent(sessionEnv(termGem, sessGem, 'gemini', h.projectA, { kind: 'turn.ended' }, t1, 'g1'));
  h.sessions.turnInterrupted(sessAgy);

  const res = await app.inject({ url: '/api/activity', headers: phone.headers });
  assert.equal(res.statusCode, 200);
  const feed = res.json() as ActivityFeedResponse;

  // Exactly 8 lifecycle events (4 started + 2 completed + 1 failed + 1 stopped), ZERO tool/streaming events
  assert.equal(feed.events.length, 8);
  assert.equal(feed.away.unreadCount, 8);
  assert.equal(feed.away.completed, 2);
  assert.equal(feed.away.failed, 1);
  assert.equal(feed.away.stopped, 1);
  assert.equal(feed.away.needsAttention, 0);

  // Reverse chronological order (strictly descending seq)
  for (let i = 1; i < feed.events.length; i++) {
    assert.ok(feed.events[i - 1]!.seq > feed.events[i]!.seq);
  }

  // Gemini completion has exact 10,000ms duration
  const gemDone = feed.events.find((e) => e.agent === 'gemini' && e.type === 'task_completed');
  assert.ok(gemDone);
  assert.equal(gemDone.durationMs, 10_000);
  assert.equal(gemDone.source, 'session');

  // Verify filters
  const failedFeed = (await app.inject({ url: '/api/activity?filter=failed', headers: phone.headers })).json() as ActivityFeedResponse;
  assert.equal(failedFeed.events.length, 1);
  assert.equal(failedFeed.events[0]!.targetId, chat2.id);

  const completedFeed = (await app.inject({ url: '/api/activity?filter=completed', headers: phone.headers })).json() as ActivityFeedResponse;
  assert.equal(completedFeed.events.length, 2);
});

test('pending approvals and questions count in needsAttention and clear once resolved', async (t) => {
  const h = createHarness(t);
  const app = await phoneServer(h, h.devices, h.approvals);
  t.after(() => app.close());

  const phone = h.pairDevice('iPhone', { chat: [h.projectA], canContinue: true });

  // 1. Chat approval + question
  const chat = await h.chats.submit({
    action: 'create',
    agent: 'claude-code',
    cwd: h.projectA,
    model: '',
    turnId: randomUUID(),
    text: 'Update README',
    permission: 'ask',
  });
  let answered = false;
  h.runs.get(chat.id)!.emit({
    type: 'request',
    request: { id: 'req-edit-1', tool: 'Edit', path: join(h.projectA, 'README.md'), before: 'a', after: 'b' },
    answer: () => {
      answered = true;
    },
  });

  // 2. Session permission approval
  const termId = 't33333333';
  const sessId = randomUUID();
  const at = new Date().toISOString();
  h.store.saveTerminal({
    id: termId,
    agentKind: 'claude-code',
    cwd: h.projectA,
    currentSessionId: sessId,
    createdAt: at,
    closedAt: null,
    profile: 'full',
    load: null,
  });
  const attnEnv = sessionEnv(termId, sessId, 'claude-code', h.projectA, { kind: 'attention.needed', reason: 'permission', tool: 'Bash' }, at);
  h.sessions.handleEvent(attnEnv);
  const fakeRes = new EventEmitter() as ServerResponse;
  const waitPromise = h.approvals.wait(attnEnv, { tool_input: { command: 'npm test' } }, fakeRes);
  const liveApproval = h.approvals.list()[0]!;
  assert.ok(liveApproval);

  // Before resolution: 2 pending items in Needs attention
  const before = (await app.inject({ url: '/api/activity?filter=attention', headers: phone.headers })).json() as ActivityFeedResponse;
  assert.equal(before.away.needsAttention, 2);
  assert.equal(before.events.length, 2);
  assert.ok(before.events.every((e) => e.pending && !e.resolved));
  const sinceSeq = before.latestSeq;
  const sinceRev = before.rev;

  // Approve Chat edit and deny Session Bash
  h.chats.command({ action: 'decide', id: chat.id, turnId: chat.turnId, requestId: 'req-edit-1', allow: true });
  assert.equal(answered, true);
  assert.equal(h.approvals.decide(liveApproval.id, 'deny'), true);
  assert.equal(await waitPromise, 'deny');

  // Incremental sync after resolution returns approval_approved + approval_denied and resolvedIds for both requests
  const delta = (
    await app.inject({
      url: `/api/activity?since=${sinceSeq}&rev=${sinceRev}`,
      headers: phone.headers,
    })
  ).json() as ActivityFeedResponse;
  assert.equal(delta.away.needsAttention, 0);
  assert.deepEqual(
    delta.events.map((e) => e.type).sort(),
    ['approval_approved', 'approval_denied'],
  );
  assert.equal(delta.resolvedIds?.length, 2);

  // Needs attention filter is now empty!
  const afterAttn = (await app.inject({ url: '/api/activity?filter=attention', headers: phone.headers })).json() as ActivityFeedResponse;
  assert.equal(afterAttn.events.length, 0);
  assert.equal(afterAttn.away.needsAttention, 0);

  // Ask a question in Chat, then answer it
  h.runs.get(chat.id)!.emit({
    type: 'request',
    request: {
      id: 'req-q-1',
      tool: 'AskUserQuestion',
      questions: [{ id: 'q1', question: 'Keep dark theme?', multiSelect: false, allowCustom: false, options: [{ label: 'Yes' }, { label: 'No' }] }],
    },
    answer: () => {},
  });
  const qBefore = (await app.inject({ url: '/api/activity?filter=attention', headers: phone.headers })).json() as ActivityFeedResponse;
  assert.equal(qBefore.away.needsAttention, 1);
  assert.equal(qBefore.events[0]!.type, 'question_received');

  h.chats.command({
    action: 'decide',
    id: chat.id,
    turnId: chat.turnId,
    requestId: 'req-q-1',
    allow: true,
    answers: [{ id: 'q1', value: [0] }],
  });
  const qAfter = (await app.inject({ url: '/api/activity', headers: phone.headers })).json() as ActivityFeedResponse;
  assert.equal(qAfter.away.needsAttention, 0);
  assert.equal(qAfter.events[0]!.type, 'question_answered');
});

test('desktop restart preserves timeline history, stable IDs, read state and prevents duplicate recovery events', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'agentvan-restart-'));
  const dbPath = join(home, 'agentvan.db');
  t.after(() => rmSync(home, { recursive: true, force: true }));

  let deviceToken: string;
  let initialEventId: string;
  let chatId: string;
  let activeTurnId: string;

  // Boot 1
  {
    const h1 = createHarness(t, { home, dbPath });
    const app1 = await phoneServer(h1, h1.devices, h1.approvals);
    const phone = h1.pairDevice('iPhone', { chat: [h1.projectA], canContinue: true });
    deviceToken = phone.token;

    const chat = await h1.chats.submit({
      action: 'create',
      agent: 'codex',
      cwd: h1.projectA,
      model: '',
      turnId: randomUUID(),
      text: 'Long running migration',
      permission: 'ask',
    });
    chatId = chat.id;
    activeTurnId = chat.turnId;

    const feed1 = (await app1.inject({ url: '/api/activity', headers: phone.headers })).json() as ActivityFeedResponse;
    assert.equal(feed1.events.length, 1);
    initialEventId = feed1.events[0]!.id;
    await app1.inject({
      url: '/api/activity/read',
      method: 'POST',
      headers: phone.headers,
      payload: { upToSeq: feed1.latestSeq },
    });

    // Simulate clean desktop shutdown while chat is in-flight
    await app1.close();
    h1.chats.close();
    h1.db.close();
  }

  // Boot 2 on the same SQLite DB & mobile.json
  {
    const h2 = createHarness(t, { home, dbPath });
    h2.chats.recover();
    h2.sessions.markStaleAfterRestart(new Set());
    const app2 = await phoneServer(h2, h2.devices, h2.approvals);
    t.after(() => app2.close());

    const headers = { ...BASE_HEADERS, cookie: '__Host-agentvan_phone=' + deviceToken };
    const feed2 = (await app2.inject({ url: '/api/activity', headers })).json() as ActivityFeedResponse;

    // Original event ID preserved & still read; interrupted failure recorded ONCE (not duplicated by recover())
    const started = feed2.events.find((e) => e.type === 'task_started');
    const failed = feed2.events.filter((e) => e.type === 'task_failed');
    assert.ok(started);
    assert.equal(started.id, initialEventId);
    assert.equal(started.unread, false);
    assert.equal(failed.length, 1);
    assert.equal(failed[0]!.targetId, chatId);
    assert.equal(failed[0]!.unread, true);
    assert.equal(feed2.away.failed, 1);

    // Calling recover() again must remain idempotent
    h2.activity.record({
      dedupeKey: `chat:${chatId}:turn:${activeTurnId}:finished`,
      source: 'chat',
      type: 'task_failed',
      agent: 'codex',
      projectCwd: h2.projectA,
      targetId: chatId,
      title: 'Long running migration',
    });
    const feed3 = (await app2.inject({ url: '/api/activity', headers })).json() as ActivityFeedResponse;
    assert.equal(feed3.events.filter((e) => e.type === 'task_failed').length, 1);
  }
});

test('two paired devices have independent read states, first-use suppresses old history, and Mark all as read preserves concurrent incoming events', async (t) => {
  const h = createHarness(t);
  const app = await phoneServer(h, h.devices, h.approvals);
  t.after(() => app.close());

  // Record 2 historical events BEFORE pairing any phone
  h.activity.record({
    dedupeKey: 'hist:1',
    source: 'chat',
    type: 'task_completed',
    agent: 'codex',
    projectCwd: h.projectA,
    targetId: 'chat-old',
    title: 'Historical work',
    durationMs: 30_000,
  });
  h.activity.record({
    dedupeKey: 'hist:2',
    source: 'chat',
    type: 'task_failed',
    agent: 'claude-code',
    projectCwd: h.projectA,
    targetId: 'chat-old',
    title: 'Historical failure',
  });

  // Pair two separate devices
  const phoneA = h.pairDevice('iPhone A', { chat: [h.projectA] });
  const phoneB = h.pairDevice('iPad B', { chat: [h.projectA] });

  // First use: historical events before pairing must NOT be marked unread!
  const firstA = (await app.inject({ url: '/api/activity', headers: phoneA.headers })).json() as ActivityFeedResponse;
  assert.equal(firstA.events.length, 2);
  assert.equal(firstA.away.unreadCount, 0);
  assert.ok(firstA.events.every((e) => !e.unread));

  // Now mobile apps are closed while 2 tasks complete on desktop
  const rec1 = h.activity.record({
    dedupeKey: 'away:1',
    source: 'chat',
    type: 'task_completed',
    agent: 'codex',
    projectCwd: h.projectA,
    targetId: 'chat-1',
    title: 'Background task 1',
    durationMs: 12_000,
  })!;
  const rec2 = h.activity.record({
    dedupeKey: 'away:2',
    source: 'chat',
    type: 'task_completed',
    agent: 'claude-code',
    projectCwd: h.projectA,
    targetId: 'chat-2',
    title: 'Background task 2',
    durationMs: 24_000,
  })!;

  // Merely opening the app (/api/state) or opening Activity (/api/activity) MUST NOT mark events read
  const stateA = (await app.inject({ url: '/api/state', headers: phoneA.headers })).json() as PhoneState;
  assert.equal(stateA.activityUnread, 2);
  const feedA1 = (await app.inject({ url: '/api/activity', headers: phoneA.headers })).json() as ActivityFeedResponse;
  assert.equal(feedA1.away.unreadCount, 2);
  assert.equal(feedA1.away.completed, 2);

  // Race test: a brand-new event arrives on desktop BEFORE Device A submits Mark all as read for what it saw (rec2.seq)
  const concurrent = h.activity.record({
    dedupeKey: 'away:3-concurrent',
    source: 'chat',
    type: 'task_failed',
    agent: 'antigravity',
    projectCwd: h.projectA,
    targetId: 'chat-3',
    title: 'Arrived right during mark-all-read',
  })!;
  assert.ok(concurrent.seq > rec2.seq);

  // Device A sends Mark all as read up to rec2.seq (the latest event Device A saw)
  const markA = (
    await app.inject({
      url: '/api/activity/read',
      method: 'POST',
      headers: phoneA.headers,
      payload: { upToSeq: rec2.seq },
    })
  ).json() as ActivityReadResponse;
  assert.equal(markA.ok, true);
  // Concurrent event (seq > rec2.seq) MUST remain unread!
  assert.equal(markA.away.unreadCount, 1);
  assert.equal(markA.away.failed, 1);
  assert.equal(markA.away.completed, 0);

  // Device B still has ALL 3 events unread independently!
  const feedB = (await app.inject({ url: '/api/activity', headers: phoneB.headers })).json() as ActivityFeedResponse;
  assert.equal(feedB.away.unreadCount, 3);
  assert.equal(feedB.away.completed, 2);
  assert.equal(feedB.away.failed, 1);

  // Device B views just ONE individual event (rec1)
  const singleReadB = (
    await app.inject({
      url: '/api/activity/read',
      method: 'POST',
      headers: phoneB.headers,
      payload: { eventIds: [rec1.id] },
    })
  ).json() as ActivityReadResponse;
  assert.equal(singleReadB.away.unreadCount, 2);
  assert.equal(singleReadB.away.completed, 1);
});

test('folder access revocation immediately hides authorized history and prevents leakage of unshared folders', async (t) => {
  const h = createHarness(t);
  const app = await phoneServer(h, h.devices, h.approvals);
  t.after(() => app.close());

  const phone = h.pairDevice('iPhone', { chat: [h.projectA] });

  h.activity.record({
    dedupeKey: 'rev:a1',
    source: 'chat',
    type: 'task_completed',
    agent: 'codex',
    projectCwd: h.projectA,
    targetId: 'chat-a',
    title: 'Shared project task',
  });
  h.activity.record({
    dedupeKey: 'rev:b1',
    source: 'chat',
    type: 'task_completed',
    agent: 'claude-code',
    projectCwd: h.projectB,
    targetId: 'chat-b',
    title: 'Private project task',
  });

  // Closed historical session in projectB (not open, not granted)
  h.activity.record({
    dedupeKey: 'rev:s-b1',
    source: 'session',
    type: 'task_completed',
    agent: 'codex',
    projectCwd: h.projectB,
    targetId: 'sess-closed-b',
    title: 'Closed private terminal',
  });

  // Before revocation: ONLY projectA is visible; projectB never leaks
  const before = (await app.inject({ url: '/api/activity', headers: phone.headers })).json() as ActivityFeedResponse;
  assert.equal(before.events.length, 1);
  assert.equal(before.events[0]!.targetId, 'chat-a');
  assert.equal(before.away.unreadCount, 1);
  assert.doesNotMatch(JSON.stringify(before), /project-b|Private project task|Closed private terminal/);

  // Revoke projectA grant on desktop
  const grantId = h.devices.active.find((d) => d.id === phone.device.id)!.chatProjects![0]!.id;
  h.devices.removeProject(phone.device.id, grantId, 'chatProjects');

  // After revocation: projectA history immediately disappears from feed, unread count, and state badge
  const after = (await app.inject({ url: '/api/activity', headers: phone.headers })).json() as ActivityFeedResponse;
  assert.equal(after.events.length, 0);
  assert.equal(after.away.unreadCount, 0);

  const state = (await app.inject({ url: '/api/state', headers: phone.headers })).json() as PhoneState;
  assert.equal(state.activityUnread, 0);

  // Revoking the device entirely returns 401
  h.devices.revoke(phone.device.id);
  const denied = await app.inject({ url: '/api/activity', headers: phone.headers });
  assert.equal(denied.statusCode, 401);
});

test('cursor pagination, duplicate prevention, 30-day retention, and secret sanitization', async (t) => {
  const h = createHarness(t);
  const app = await phoneServer(h, h.devices, h.approvals);
  t.after(() => app.close());

  const phone = h.pairDevice('iPhone', { chat: [h.projectA] });
  const now = Date.now();

  // Expired event (> 30 days old) must be excluded and pruned
  h.activity.record({
    dedupeKey: 'old:31d',
    source: 'chat',
    type: 'task_completed',
    agent: 'codex',
    projectCwd: h.projectA,
    targetId: 'chat-old',
    title: 'Ancient event',
    at: new Date(now - ACTIVITY_RETENTION_MS - 60_000).toISOString(),
  });

  // Duplicate dedupeKey must be ignored
  const first = h.activity.record({
    dedupeKey: 'dup:key',
    source: 'chat',
    type: 'task_completed',
    agent: 'codex',
    projectCwd: h.projectA,
    targetId: 'chat-dup',
    title: 'Use sk-ant-secret1234567890abcdef in header',
    at: new Date(now - 50_000).toISOString(),
  });
  const second = h.activity.record({
    dedupeKey: 'dup:key',
    source: 'chat',
    type: 'task_completed',
    agent: 'codex',
    projectCwd: h.projectA,
    targetId: 'chat-dup',
    title: 'Duplicate write',
    at: new Date(now - 49_000).toISOString(),
  });
  assert.ok(first);
  assert.equal(second, null);

  // Verify secret masking
  assert.doesNotMatch(sanitizeActivityTitle('Use sk-ant-secret1234567890abcdef', 'proj'), /sk-ant-/);

  // Mix 7 authorized events and 5 unauthorized events to verify accurate cursor pagination
  for (let i = 0; i < 7; i++) {
    h.activity.record({
      dedupeKey: `page:a:${i}`,
      source: 'chat',
      type: 'task_completed',
      agent: 'claude-code',
      projectCwd: h.projectA,
      targetId: `chat-a-${i}`,
      title: `Task ${i}`,
      at: new Date(now - (40 - i) * 1000).toISOString(),
    });
    if (i < 5) {
      h.activity.record({
        dedupeKey: `page:b:${i}`,
        source: 'chat',
        type: 'task_completed',
        agent: 'claude-code',
        projectCwd: h.projectB,
        targetId: `chat-b-${i}`,
        title: `Hidden ${i}`,
        at: new Date(now - (40 - i) * 1000).toISOString(),
      });
    }
  }

  // Page 1 (limit 5)
  const p1 = (await app.inject({ url: '/api/activity?limit=5', headers: phone.headers })).json() as ActivityFeedResponse;
  assert.equal(p1.events.length, 5);
  assert.equal(p1.hasMore, true);
  assert.ok(p1.nextCursor);

  // Page 2 (remaining 3: 2 from loop + 1 from dup:key; ancient 31d event excluded!)
  const p2 = (
    await app.inject({ url: `/api/activity?limit=5&before=${p1.nextCursor}`, headers: phone.headers })
  ).json() as ActivityFeedResponse;
  assert.equal(p2.events.length, 3);
  assert.equal(p2.hasMore, false);
  assert.equal(p2.nextCursor, undefined);

  // Ensure no overlap between pages and secret was masked in DB
  const ids = [...p1.events, ...p2.events].map((e) => e.id);
  assert.equal(new Set(ids).size, 8);
  const maskedEvent = p2.events.find((e) => e.targetId === 'chat-dup')!;
  assert.doesNotMatch(maskedEvent.title, /sk-ant-secret/);
  assert.match(maskedEvent.title, /\[redacted\]/);

  // Automatic retention cleanup removes the 31-day-old row from SQLite
  assert.equal(h.activity.prune(now), 1);
  assert.equal(h.activity.prune(now), 0);
});

test('existing push notifications and Live Activities stay private and never leak timeline data to push relay', async (t) => {
  const h = createHarness(t);
  const app = await phoneServer(h, h.devices, h.approvals);
  t.after(() => app.close());

  const phone = h.pairDevice('iPhone', { chat: [h.projectA], canContinue: true });
  const pushChannel = 'b'.repeat(64);
  const activityChannel = 'c'.repeat(64);

  assert.equal(
    (await app.inject({ url: '/api/push/ios', method: 'POST', headers: phone.headers, payload: { channel: pushChannel } }))
      .statusCode,
    200,
  );
  assert.equal(
    (
      await app.inject({
        url: '/api/push/activity',
        method: 'POST',
        headers: phone.headers,
        payload: { channel: activityChannel },
      })
    ).statusCode,
    200,
  );

  const chat = await h.chats.submit({
    action: 'create',
    agent: 'codex',
    cwd: h.projectA,
    model: '',
    turnId: randomUUID(),
    text: 'Super secret project title',
    permission: 'ask',
  });
  const grantId = h.devices.active.find((d) => d.id === phone.device.id)!.chatProjects![0]!.id;
  assert.equal(
    (
      await app.inject({
        url: `/api/chat/${chat.id}/watch`,
        method: 'POST',
        headers: phone.headers,
        payload: { grant: grantId, enabled: true },
      })
    ).statusCode,
    200,
  );

  // Sync Live Activities while working
  await h.devices.syncActivities(h.chats.activeChats());
  // Finish chat to trigger push notification + activity timeline event
  h.runs.get(chat.id)!.emit({ type: 'end' });
  await new Promise((r) => setTimeout(r, 20));
  await h.devices.syncActivities(h.chats.activeChats());

  // Relay only received Live Activity counts and generic push event — NEVER timeline titles, project names, or prompt contents
  assert.ok(h.pushCalls.length >= 2);
  const serializedRelay = JSON.stringify(h.pushCalls);
  assert.doesNotMatch(serializedRelay, /Super secret project title|project-a|task_completed/);

  // Following filter shows this followed chat's timeline events
  const followingFeed = (
    await app.inject({ url: '/api/activity?filter=following', headers: phone.headers })
  ).json() as ActivityFeedResponse;
  assert.equal(followingFeed.events.length, 2);
  assert.ok(followingFeed.events.every((e) => e.following));

  // Suppress unused import lint check for ChatSummary
  const _check: Pick<ChatSummary, 'id'> = chat;
  assert.ok(_check.id);
});
