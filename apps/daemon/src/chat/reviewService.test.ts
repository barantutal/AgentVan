import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { CHAT_REVIEW_AGENTS, type ChatAgent, type ChatReviewSelection, type ChatFrame } from '@agentvan/shared';
import { openDb } from '../db.ts';
import { SearchIndex } from '../search.ts';
import { buildServer, type ServerDeps } from '../server.ts';
import { ChatService, type ChatEvent, type ChatProvider } from './service.ts';
import type { ChatReviewerRunner, ChatReviewRunRequest, ChatReviewRunResult } from './reviewRunner.ts';
import { ChatReviewService } from './reviewService.ts';

const SAMPLE_DIFF = [
  '@@ -10,4 +10,5 @@ export function handleRetry(signal: AbortSignal) {',
  '   try {',
  '     runUpload(signal);',
  '   } catch (err) {',
  '+    scheduleRetry();',
  '   }',
  ' }',
].join('\n');

const SAMPLE_FINDING = {
  patchId: 'p1',
  lineId: 'L4',
  severity: 'high',
  title: 'Retry ignores cancellation',
  impact: 'Cancelled upload restarts on next timer tick.',
  suggestion: 'Return early when signal.aborted is true.',
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeEnv(
  runner: ChatReviewerRunner | ChatReviewerRunner[],
  opts: { timeoutMs?: number; maxQueued?: number } = {},
) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentvan-phase3-')));
  const db = openDb(':memory:');
  const calls: { emit: (event: ChatEvent) => void; stopped: boolean; steer?: (id: string, text: string) => Promise<void> }[] = [];
  const provider: ChatProvider = (_chat, _resume, _text, emit) => {
    const entry = {
      emit,
      stopped: false,
      steer: async () => {},
    };
    calls.push(entry);
    return {
      steer: entry.steer,
      interrupt() {
        entry.stopped = true;
        emit({ type: 'end' });
      },
      close() {},
    };
  };
  const reviews = new ChatReviewService(db, runner, opts);
  const chats = new ChatService(
    db,
    { codex: provider, 'claude-code': provider, antigravity: provider },
    () => {},
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    reviews,
  );
  const search = new SearchIndex(db);
  const offSearch = chats.onSaved((chat, turn) => search.upsertChatTurn(chat.id, turn));

  function cleanup() {
    offSearch();
    chats.close();
    reviews.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  return { dir, db, calls, chats, reviews, search, cleanup };
}

test('v22 and v23 schemas upgrade without losing existing chat defaults or review preferences', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentvan-review-upgrade-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const version of [22, 23]) for (const variant of ['main', 'preview']) {
    const file = path.join(dir, variant + version + '.db');
    const db = openDb(file);
    if (version === 22 || variant === 'preview') db.exec('ALTER TABLE sessions DROP COLUMN repo_root');
    if (variant === 'main') {
      db.exec(`DROP TABLE chat_reviews;
        DROP TABLE chat_review_preferences;
        INSERT INTO chat_defaults VALUES ('project', NULL, 'lean');`);
    } else {
      if (version === 22) db.exec(`DROP TABLE chat_defaults;
        CREATE TABLE chat_defaults (project TEXT PRIMARY KEY, mode TEXT NOT NULL);`);
      db.exec(`INSERT INTO chat_defaults (project, mode) VALUES ('project', 'supervised');
        INSERT INTO chats VALUES ('chat', '{}');
        ALTER TABLE chat_review_preferences DROP COLUMN options;
        ALTER TABLE chat_review_preferences DROP COLUMN effort;
        DROP INDEX chat_reviews_automatic;
        ALTER TABLE chat_reviews DROP COLUMN options;
        ALTER TABLE chat_reviews DROP COLUMN manual;
        ALTER TABLE chat_reviews DROP COLUMN effort;
        CREATE UNIQUE INDEX old_reviews ON chat_reviews(chat_id, turn_id, reviewer);
        INSERT INTO chat_reviews (id, chat_id, turn_id, reviewer, model, status, file_count, created_at, updated_at)
          VALUES ('old', 'chat', 'turn', 'claude-code', 'opus', 'completed', 5, 'now', 'now');
        INSERT INTO chat_review_preferences VALUES ('chat', 'auto', 'claude-code', 'opus', 'now');`);
    }
    db.pragma('user_version = ' + version);
    db.close();

    const upgraded = openDb(file);
    try {
      assert.ok(upgraded.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'repo_root'").get());
      assert.deepEqual(upgraded.prepare('SELECT mode, tool_profile FROM chat_defaults').get(),
        variant === 'main' ? { mode: null, tool_profile: 'lean' } : { mode: 'supervised', tool_profile: null });
      assert.deepEqual(upgraded.prepare('SELECT id, status, file_count, manual, options FROM chat_reviews').all(),
        variant === 'main' ? [] : [{ id: 'old', status: 'completed', file_count: 5, manual: 0, options: '{}' }]);
      assert.equal(upgraded.prepare('SELECT model FROM chat_review_preferences').pluck().get(),
        variant === 'main' ? undefined : 'opus');
    } finally {
      upgraded.close();
    }
  }
});

test('Phase 3 exit test: two tabs, reconnects and duplicate completion produce one call while a new send stays responsive', async t => {
  const activeRuns: { req: ChatReviewRunRequest; gate: ReturnType<typeof deferred<ChatReviewRunResult>> }[] = [];
  const runner: ChatReviewerRunner = {
    reviewer: 'claude-code',
    defaultModel: 'sonnet',
    available: true,
    run(req) {
      const gate = deferred<ChatReviewRunResult>();
      activeRuns.push({ req, gate });
      return gate.promise;
    },
  };

  const { dir, calls, chats, reviews, cleanup } = makeEnv(runner);
  t.after(cleanup);

  // Two browser tabs subscribing + reconnects must never trigger extra review calls.
  const turn1Id = randomUUID();
  const chat = chats.command({
    action: 'create',
    agent: 'codex',
    cwd: dir,
    model: 'gpt-5.4',
    text: 'first turn',
    turnId: turn1Id,
    review: { mode: 'auto', reviewer: 'claude-code', model: 'sonnet' },
  });
  const framesA: ChatFrame[] = [];
  const framesB: ChatFrame[] = [];
  const offA = chats.subscribe(chat.id, f => framesA.push(structuredClone(f)));
  const offB = chats.subscribe(chat.id, f => framesB.push(structuredClone(f)));

  // Idempotent retry of the same turnId must not launch a second turn or review.
  chats.command({
    action: 'create',
    agent: 'codex',
    cwd: dir,
    model: 'gpt-5.4',
    text: 'first turn',
    turnId: turn1Id,
    review: { mode: 'auto', reviewer: 'claude-code', model: 'sonnet' },
  });
  assert.equal(calls.length, 1);

  calls[0]!.emit({ type: 'session', id: randomUUID() });
  calls[0]!.emit({
    type: 'edited',
    itemId: 'i1',
    paths: [path.join(dir, 'src/upload.ts')],
    changes: [{ path: path.join(dir, 'src/upload.ts'), kind: 'update', diff: SAMPLE_DIFF }],
  });
  calls[0]!.emit({ type: 'text', text: 'Updated retry handler.' });
  calls[0]!.emit({ type: 'end' });
  // Duplicate end notification must be ignored.
  calls[0]!.emit({ type: 'end' });

  // Simulate tab reconnects and repeated reads while review 1 is running.
  offA();
  const offA2 = chats.subscribe(chat.id, f => framesA.push(structuredClone(f)));
  const snap1 = reviews.listForChat(chat.id);
  const snap2 = reviews.listForChat(chat.id);
  assert.equal(snap1.preference.mode, 'auto');
  assert.equal(snap1.reviews.length, 1);
  assert.equal(snap1.reviews[0]!.status, 'running');
  assert.equal(snap2.reviews[0]!.id, snap1.reviews[0]!.id);
  assert.equal(activeRuns.length, 1);

  // Attempting to manually re-dispatch the same jobId produces zero duplicate calls.
  reviews.afterPublishSuccess(snap1.reviews[0]!.id);
  assert.equal(activeRuns.length, 1);

  // While review 1 is still running, a new Codex send stays immediately responsive!
  const turn2Id = randomUUID();
  const afterSend = chats.command({
    action: 'send',
    id: chat.id,
    previous: turn1Id,
    text: 'second turn while first review runs',
    turnId: turn2Id,
  });
  assert.equal(afterSend.status, 'working');
  assert.equal(calls.length, 2);

  calls[1]!.emit({
    type: 'edited',
    itemId: 'i2',
    paths: [path.join(dir, 'src/upload.ts')],
    changes: [{ path: path.join(dir, 'src/upload.ts'), kind: 'update', diff: SAMPLE_DIFF }],
  });
  calls[1]!.emit({ type: 'end' });

  // Concurrency is bounded to 1 active: review 2 stays queued until review 1 finishes.
  assert.equal(activeRuns.length, 1);
  const listMid = reviews.listForChat(chat.id).reviews;
  assert.equal(listMid.length, 2);
  assert.equal(listMid[0]!.status, 'running');
  assert.equal(listMid[1]!.status, 'queued');

  // Complete review 1 -> review 2 starts automatically.
  activeRuns[0]!.gate.resolve({ rawOutput: { findings: [SAMPLE_FINDING] }, model: 'sonnet', costUsd: 0.01, durationMs: 100 });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(activeRuns.length, 2);
  activeRuns[1]!.gate.resolve({ rawOutput: { findings: [] }, model: 'sonnet', costUsd: 0.005, durationMs: 80 });
  await reviews.drain();

  const finalList = reviews.listForChat(chat.id).reviews;
  assert.equal(finalList[0]!.status, 'completed');
  assert.equal(finalList[0]!.findings.length, 1);
  assert.equal(finalList[1]!.status, 'completed');
  assert.equal(finalList[1]!.findings.length, 0);

  // Review findings must NEVER leak into WebSocket ChatFrames, transcript turns, search index, or handoff prompt.
  const serializedFrames = JSON.stringify([...framesA, ...framesB]);
  assert.doesNotMatch(serializedFrames, /Retry ignores cancellation/);
  const handoff = await chats.handoff(chat.id);
  assert.doesNotMatch(handoff.prompt, /Retry ignores cancellation/);

  offA2();
  offB();
});

test('Phase 3 exit test: off, stop, phone, queue, slash commands, fork and handoff preserve author results without unauthorized reviews', async t => {
  const activeRuns: { req: ChatReviewRunRequest; gate: ReturnType<typeof deferred<ChatReviewRunResult>> }[] = [];
  const runner: ChatReviewerRunner = {
    reviewer: 'claude-code',
    defaultModel: 'sonnet',
    available: true,
    run(req) {
      const gate = deferred<ChatReviewRunResult>();
      activeRuns.push({ req, gate });
      return gate.promise;
    },
  };

  const { dir, calls, chats, reviews, cleanup } = makeEnv(runner);
  t.after(cleanup);

  const turn1Id = randomUUID();
  const chat = chats.command({
    action: 'create',
    agent: 'codex',
    cwd: dir,
    model: 'gpt-5.4',
    text: 'enable auto review',
    turnId: turn1Id,
    review: { mode: 'auto', reviewer: 'claude-code' },
  });
  calls[0]!.emit({ type: 'session', id: randomUUID() });
  calls[0]!.emit({ type: 'text', text: 'Done 1.' });
  calls[0]!.emit({ type: 'end' });
  assert.equal(reviews.getPreference(chat.id).mode, 'auto');

  // 1) Stopped turn -> zero review created, author turn preserved as stopped.
  const turnStopId = randomUUID();
  chats.command({ action: 'send', id: chat.id, previous: turn1Id, text: 'stop me', turnId: turnStopId });
  calls[1]!.emit({
    type: 'edited',
    itemId: 'stop-1',
    paths: [path.join(dir, 'src/upload.ts')],
    changes: [{ path: path.join(dir, 'src/upload.ts'), kind: 'update', diff: SAMPLE_DIFF }],
  });
  chats.command({ action: 'stop', id: chat.id, turnId: turnStopId });
  assert.equal(chats.get(chat.id).status, 'stopped');
  assert.equal(activeRuns.length, 0);
  assert.equal(reviews.listForChat(chat.id).reviews.length, 0);

  // 2) Phone submission -> excluded from auto-review, and phone passing review intent is rejected.
  const phoneTurnId = randomUUID();
  assert.throws(() => chats.phoneCommand({
    action: 'send',
    id: chat.id,
    previous: turnStopId,
    text: 'phone try review',
    turnId: randomUUID(),
    review: { mode: 'next-turn' },
  }, 'grant-1'));
  chats.phoneCommand({
    action: 'send',
    id: chat.id,
    previous: turnStopId,
    text: 'phone edit',
    turnId: phoneTurnId,
  }, 'grant-1');
  calls[2]!.emit({
    type: 'edited',
    itemId: 'phone-1',
    paths: [path.join(dir, 'src/upload.ts')],
    changes: [{ path: path.join(dir, 'src/upload.ts'), kind: 'update', diff: SAMPLE_DIFF }],
  });
  calls[2]!.emit({ type: 'end' });
  assert.equal(chats.get(chat.id).status, 'ready');
  assert.equal(activeRuns.length, 0);

  // 3) Slash command (/compact) -> excluded from auto-review.
  const slashTurnId = randomUUID();
  chats.command({ action: 'send', id: chat.id, previous: phoneTurnId, text: '/compact', turnId: slashTurnId });
  calls[3]!.emit({
    type: 'edited',
    itemId: 'slash-1',
    paths: [path.join(dir, 'src/upload.ts')],
    changes: [{ path: path.join(dir, 'src/upload.ts'), kind: 'update', diff: SAMPLE_DIFF }],
  });
  calls[3]!.emit({ type: 'end' });
  assert.equal(activeRuns.length, 0);

  // 4) Queued message auto-dispatched from finish -> excluded from auto-review.
  const turnParentId = randomUUID();
  const queuedMsgId = randomUUID();
  chats.command({ action: 'send', id: chat.id, previous: slashTurnId, text: 'parent turn', turnId: turnParentId });
  chats.command({ action: 'queue', id: chat.id, turnId: turnParentId, messageId: queuedMsgId, text: 'queued follow-up' });
  // Finish parent without edits -> auto-dispatches queuedMsgId as calls[5]
  calls[4]!.emit({ type: 'end' });
  assert.equal(calls.length, 6);
  calls[5]!.emit({
    type: 'edited',
    itemId: 'queued-1',
    paths: [path.join(dir, 'src/upload.ts')],
    changes: [{ path: path.join(dir, 'src/upload.ts'), kind: 'update', diff: SAMPLE_DIFF }],
  });
  calls[5]!.emit({ type: 'end' });
  assert.equal(activeRuns.length, 0);

  // 5) Turning review OFF cancels active & queued jobs immediately and ignores late runner resolution.
  const turnActiveId = randomUUID();
  chats.command({ action: 'send', id: chat.id, previous: queuedMsgId, text: 'trigger review', turnId: turnActiveId });
  calls[6]!.emit({
    type: 'edited',
    itemId: 'act-1',
    paths: [path.join(dir, 'src/upload.ts')],
    changes: [{ path: path.join(dir, 'src/upload.ts'), kind: 'update', diff: SAMPLE_DIFF }],
  });
  calls[6]!.emit({ type: 'end' });
  assert.equal(activeRuns.length, 1);
  assert.equal(activeRuns[0]!.req.signal?.aborted, false);

  reviews.setPreference(chat.id, { mode: 'off' });
  assert.equal(activeRuns[0]!.req.signal?.aborted, true);
  // Late runner result must be ignored after cancellation.
  activeRuns[0]!.gate.resolve({ rawOutput: { findings: [SAMPLE_FINDING] }, model: 'sonnet', costUsd: 0.01, durationMs: 50 });
  await reviews.drain();
  const cancelled = reviews.listForChat(chat.id).reviews.find(r => r.turnId === turnActiveId)!;
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.reasonCode, 'revoked');
  assert.deepEqual(cancelled.findings, []);
  assert.equal(chats.get(chat.id).status, 'ready');

  // 6) Handoff chat NEVER inherits consent from source chat.
  reviews.setPreference(chat.id, { mode: 'auto' });
  const handoffChat = chats.command({
    action: 'create',
    agent: 'claude-code',
    cwd: dir,
    model: 'sonnet',
    from: { id: chat.id, turnId: turnActiveId },
    text: 'handoff summary',
    turnId: randomUUID(),
  });
  assert.equal(reviews.getPreference(handoffChat.id).mode, 'off');
});

test('Phase 3 exit test: bounded queue, timeout, quota failure, restart recovery, storage error and chat deletion', async t => {
  let behavior: 'hang' | 'quota' | 'gate' = 'gate';
  const gates: ReturnType<typeof deferred<ChatReviewRunResult>>[] = [];
  const runner: ChatReviewerRunner = {
    reviewer: 'claude-code',
    defaultModel: 'sonnet',
    available: true,
    run(req) {
      if (behavior === 'quota') {
        return Promise.reject(new Error('429 rate limit exceeded: raw secret diagnostic token=abc123'));
      }
      if (behavior === 'hang') {
        return new Promise((_res, rej) => {
          req.signal?.addEventListener('abort', () => rej(new Error('The model call was cancelled.')));
        });
      }
      const g = deferred<ChatReviewRunResult>();
      gates.push(g);
      return g.promise;
    },
  };

  const { dir, db, calls, chats, reviews, cleanup } = makeEnv(runner, { timeoutMs: 40, maxQueued: 3 });
  t.after(cleanup);

  let prevTurn = randomUUID();
  const chat = chats.command({
    action: 'create',
    agent: 'codex',
    cwd: dir,
    model: 'gpt-5.4',
    text: 'init',
    turnId: prevTurn,
    review: { mode: 'auto', reviewer: 'claude-code' },
  });
  calls[0]!.emit({ type: 'session', id: randomUUID() });
  calls[0]!.emit({ type: 'end' });

  const runEditTurn = (label: string) => {
    const tid = randomUUID();
    chats.command({ action: 'send', id: chat.id, previous: prevTurn, text: label, turnId: tid });
    prevTurn = tid;
    const c = calls.at(-1)!;
    c.emit({
      type: 'edited',
      itemId: 'item-' + tid,
      paths: [path.join(dir, 'src/upload.ts')],
      changes: [{ path: path.join(dir, 'src/upload.ts'), kind: 'update', diff: SAMPLE_DIFF }],
    });
    c.emit({ type: 'end' });
    return tid;
  };

  // 1) Bounded queue: 1 running + 3 queued = 4 accepted; 5th is skipped with queue_full.
  const turnIds = [1, 2, 3, 4, 5].map(n => runEditTurn(`edit ${n}`));
  const afterFive = reviews.listForChat(chat.id).reviews;
  assert.equal(afterFive.length, 5);
  assert.equal(afterFive[0]!.status, 'running');
  assert.equal(afterFive[1]!.status, 'queued');
  assert.equal(afterFive[2]!.status, 'queued');
  assert.equal(afterFive[3]!.status, 'queued');
  assert.equal(afterFive[4]!.status, 'skipped');
  assert.equal(afterFive[4]!.reasonCode, 'queue_full');
  assert.equal(chats.get(chat.id).status, 'ready');

  // Simulate daemon restart while jobs are still running/queued -> recover() marks them interrupted without replay.
  reviews.close();
  const restarted = new ChatReviewService(db, runner, { timeoutMs: 40, maxQueued: 3 });
  t.after(() => restarted.close());
  chats.setReviewHooks(restarted);
  const interrupted = restarted.recover();
  assert.equal(interrupted, 4);
  const afterRestart = restarted.listForChat(chat.id).reviews;
  for (let i = 0; i < 4; i += 1) {
    assert.equal(afterRestart[i]!.status, 'failed');
    assert.equal(afterRestart[i]!.reasonCode, 'interrupted_restart');
  }
  assert.equal(restarted.getPreference(chat.id).mode, 'auto');

  // 2) Timeout marks failed(timeout) and preserves author turn.
  behavior = 'hang';
  const timeoutTurn = runEditTurn('timeout turn');
  await restarted.drain();
  const timeoutRec = restarted.listForChat(chat.id).reviews.find(r => r.turnId === timeoutTurn)!;
  assert.equal(timeoutRec.status, 'failed');
  assert.equal(timeoutRec.reasonCode, 'timeout');
  assert.equal(chats.get(chat.id).status, 'ready');

  // 3) Quota failure classifies cleanly without leaking raw CLI error text and preserves author turn.
  behavior = 'quota';
  const quotaTurn = runEditTurn('quota turn');
  await restarted.drain();
  const quotaRec = restarted.listForChat(chat.id).reviews.find(r => r.turnId === quotaTurn)!;
  assert.equal(quotaRec.status, 'failed');
  assert.equal(quotaRec.reasonCode, 'quota_or_error');
  assert.doesNotMatch(quotaRec.reason ?? '', /raw secret diagnostic|token=abc123/);
  assert.equal(chats.get(chat.id).status, 'ready');

  // 4) Review storage error must NEVER fail the author turn.
  chats.setReviewHooks({
    prepareTurn() { return { enabled: true }; },
    beforePublishSuccess() { throw new Error('SQLITE_FULL simulated'); },
  });
  const storageTurn = runEditTurn('storage fault turn');
  assert.equal(chats.get(chat.id).status, 'ready');
  assert.equal(chats.get(chat.id).turnId, storageTurn);

  // 5) Deleting chat removes review records, preferences and cached excerpts.
  restarted.deleteForChat(chat.id);
  assert.equal(db.prepare('SELECT COUNT(*) FROM chat_reviews WHERE chat_id = ?').pluck().get(chat.id), 0);
  assert.equal(db.prepare('SELECT COUNT(*) FROM chat_review_preferences WHERE chat_id = ?').pluck().get(chat.id), 0);
  // Suppress unused variable warning for turnIds
  assert.equal(turnIds.length, 5);
});

test('a phone answer during a local turn discards review evidence for that turn', async t => {
  let runs = 0;
  const { dir, calls, chats, reviews, cleanup } = makeEnv({
    reviewer: 'claude-code', defaultModel: 'sonnet', available: true,
    async run() {
      runs++;
      return { rawOutput: { findings: [] }, model: 'sonnet', costUsd: null, durationMs: 1 };
    },
  });
  t.after(cleanup);
  const { id, turnId } = chats.command({ action: 'create', agent: 'codex', cwd: dir,
    model: 'gpt-5.4', text: 'edit', turnId: randomUUID(), review: { mode: 'auto' } });
  const { emit } = calls[0]!;
  emit({ type: 'request', request: { id: 'q', tool: 'AskUserQuestion',
    questions: [{ id: 'q', question: 'Color?', options: [{ label: 'Blue' }], multiSelect: false, allowCustom: false }] },
    answer: () => {} });
  chats.phoneCommand({ action: 'decide', id, turnId, requestId: 'q', allow: true, answer: 'Blue' }, 'phone');
  emit({ type: 'edited', itemId: 'phone-answer', paths: ['src/upload.ts'],
    changes: [{ path: 'src/upload.ts', kind: 'update', diff: SAMPLE_DIFF }] });
  emit({ type: 'end' });
  await reviews.drain();
  assert.equal(runs, 0);
  assert.equal(reviews.getPreference(id).mode, 'auto');
  assert.equal(chats.get(id).status, 'ready');
});

test('Phase 3 HTTP routes enforce authentication, Host/Origin, chat+turn binding and no-store headers', async t => {
  const gate = deferred<ChatReviewRunResult>();
  const runner: ChatReviewerRunner = {
    reviewer: 'claude-code',
    defaultModel: 'sonnet',
    available: true,
    run: () => gate.promise,
  };
  const { dir, calls, chats, reviews, cleanup } = makeEnv(runner);
  t.after(cleanup);

  const host = '127.0.0.1:4777';
  const origin = 'http://' + host;
  const config = { allowedOrigins: [origin], token: 'secret-token', webDist: dir, home: '' };
  const app = await buildServer({ config, chats, chatReviews: reviews } as unknown as ServerDeps);
  t.after(async () => { await app.close(); });

  const authHeaders = { host, origin, cookie: 'agentvan_token=secret-token' };

  // Unauthenticated and cross-origin requests are rejected.
  assert.equal((await app.inject({ method: 'GET', url: '/api/chat-review-config', headers: { host } })).statusCode, 401);
  assert.equal((await app.inject({ method: 'GET', url: '/api/chat-review-config', headers: { host, origin: 'https://evil.example', cookie: authHeaders.cookie } })).statusCode, 403);

  const cfgRes = await app.inject({ method: 'GET', url: '/api/chat-review-config', headers: authHeaders });
  assert.equal(cfgRes.statusCode, 200);
  assert.equal(cfgRes.headers['cache-control'], 'no-store');
  assert.equal(cfgRes.json().available, true);

  // Create Codex chat & Claude chat
  const codexTurn = randomUUID();
  const codexChat = chats.command({
    action: 'create',
    agent: 'codex',
    cwd: dir,
    model: 'gpt-5.4',
    text: 'edit file',
    turnId: codexTurn,
    review: { mode: 'next-turn', reviewer: 'claude-code' },
  });
  calls[0]!.emit({ type: 'session', id: randomUUID() });
  calls[0]!.emit({
    type: 'edited',
    itemId: 'http-1',
    paths: [path.join(dir, 'src/upload.ts')],
    changes: [{ path: path.join(dir, 'src/upload.ts'), kind: 'update', diff: SAMPLE_DIFF }],
  });
  calls[0]!.emit({ type: 'end' });

  const manualUrl = `/api/chats/${codexChat.id}/reviews`;
  const payload = { requestId: randomUUID(), turnId: codexTurn, reviewer: 'claude-code', model: 'sonnet',
    scope: 'branch', target: '--bad-ref' };
  assert.equal((await app.inject({ method: 'POST', url: manualUrl, headers: { host, origin }, payload })).statusCode, 401);
  const invalid = await app.inject({ method: 'POST', url: manualUrl, headers: authHeaders, payload });
  assert.equal(invalid.statusCode, 400);
  assert.equal(invalid.headers['cache-control'], 'no-store');

  const claudeChat = chats.command({
    action: 'create',
    agent: 'claude-code',
    cwd: dir,
    model: 'sonnet',
    text: 'hello',
    turnId: randomUUID(),
  });
  calls[1]!.emit({ type: 'end' });

  // The only registered runner is Claude, so this chat has no independent reviewer.
  const nonCodexPref = await app.inject({
    method: 'POST',
    url: `/api/chats/${claudeChat.id}/review-preference`,
    headers: authHeaders,
    payload: { mode: 'auto' },
  });
  assert.equal(nonCodexPref.statusCode, 400);

  // Read reviews shows running job immediately after turn completion.
  const listRes = await app.inject({ method: 'GET', url: `/api/chats/${codexChat.id}/reviews`, headers: authHeaders });
  assert.equal(listRes.statusCode, 200);
  assert.equal(listRes.headers['cache-control'], 'no-store');
  const reviewId = listRes.json().reviews[0].id as string;
  assert.equal(listRes.json().reviews[0].status, 'running');

  // Complete review so we can test dismiss binding.
  gate.resolve({ rawOutput: { findings: [SAMPLE_FINDING] }, model: 'sonnet', costUsd: 0.01, durationMs: 90 });
  await reviews.drain();

  const completed = (await app.inject({ method: 'GET', url: `/api/chats/${codexChat.id}/reviews`, headers: authHeaders })).json();
  const findingId = completed.reviews[0].findings[0].id as string;

  // Wrong turnId or wrong chatId is rejected (bound to matching chat & turn).
  assert.equal((await app.inject({
    method: 'POST',
    url: `/api/chats/${codexChat.id}/reviews/${reviewId}/dismiss`,
    headers: authHeaders,
    payload: { turnId: randomUUID(), findingId, dismissed: true },
  })).statusCode, 404);
  assert.equal((await app.inject({
    method: 'POST',
    url: `/api/chats/${claudeChat.id}/reviews/${reviewId}/dismiss`,
    headers: authHeaders,
    payload: { turnId: codexTurn, findingId, dismissed: true },
  })).statusCode, 404);

  // Matching chat + turn succeeds.
  const dismissRes = await app.inject({
    method: 'POST',
    url: `/api/chats/${codexChat.id}/reviews/${reviewId}/dismiss`,
    headers: authHeaders,
    payload: { turnId: codexTurn, findingId, dismissed: true },
  });
  assert.equal(dismissRes.statusCode, 200);
  assert.equal(dismissRes.json().findings[0].dismissed, true);

  // Enable and disable automatic mode via HTTP preference route.
  const enablePref = await app.inject({
    method: 'POST',
    url: `/api/chats/${codexChat.id}/review-preference`,
    headers: authHeaders,
    payload: { mode: 'auto', model: 'sonnet', effort: 'medium' },
  });
  assert.equal(enablePref.statusCode, 200);
  assert.equal(enablePref.json().mode, 'auto');
  const stale = await app.inject({
    method: 'POST', url: `/api/chats/${codexChat.id}/review-preference`, headers: authHeaders,
    payload: { mode: 'update-model', model: 'sonnet', allowWorkingTree: true, expectedUpdatedAt: 'stale' },
  });
  assert.equal(stale.statusCode, 409);
  assert.ok(!reviews.getPreference(codexChat.id).allowWorkingTree);
  assert.equal(reviews.getPreference(codexChat.id).effort, 'medium');
  const changeModel = () => app.inject({
    method: 'POST',
    url: `/api/chats/${codexChat.id}/review-preference`,
    headers: authHeaders,
    payload: { mode: 'update-model', model: 'opus' },
  });
  assert.equal((await changeModel()).json().model, 'opus');
  assert.equal(reviews.getPreference(codexChat.id).effort, undefined);

  const disablePref = await app.inject({
    method: 'POST',
    url: `/api/chats/${codexChat.id}/review-preference`,
    headers: authHeaders,
    payload: { mode: 'off' },
  });
  assert.equal(disablePref.statusCode, 200);
  assert.equal(disablePref.json().mode, 'off');
  assert.equal((await changeModel()).statusCode, 409);
  assert.equal(reviews.getPreference(codexChat.id).mode, 'off');

  // No visible job exists for an opted-in turn that is still editing.
  const pendingId = randomUUID();
  chats.command({ action: 'send', id: codexChat.id, previous: codexTurn, turnId: pendingId,
    text: 'edit again', review: { mode: 'next-turn' } });
  const edit = () => calls[2]!.emit({ type: 'edited', itemId: randomUUID(), paths: ['src/upload.ts'],
    changes: [{ path: 'src/upload.ts', kind: 'update', diff: SAMPLE_DIFF }] });
  edit();
  assert.equal(reviews.listForChat(codexChat.id).reviews.length, 1);
  const revoked = await app.inject({ method: 'POST', url: `/api/chats/${codexChat.id}/review-preference`,
    headers: authHeaders, payload: { mode: 'off' } });
  assert.equal(revoked.statusCode, 200);
  edit();
  calls[2]!.emit({ type: 'end' });
  await reviews.drain();
  assert.equal(chats.get(codexChat.id).status, 'ready');
  assert.equal(reviews.listForChat(codexChat.id).reviews.length, 1);
});

test('every editing agent can use every other reviewer with its own model and effort', async t => {
  const runs: { reviewer: ChatAgent; model?: string; effort?: string }[] = [];
  const runners: ChatReviewerRunner[] = CHAT_REVIEW_AGENTS.map(reviewer => ({
    reviewer, defaultModel: '', available: true,
    async run({ model, effort }) {
      runs.push({ reviewer, model, effort });
      return { rawOutput: { findings: [] }, model: model ?? '', durationMs: 1, costUsd: null };
    },
  }));
  const { dir, calls, chats, reviews, cleanup } = makeEnv(runners);
  t.after(cleanup);
  const modelFor = { codex: 'gpt-5.4', 'claude-code': 'opus', antigravity: 'gemini-3-pro', gemini: 'gemini-2.5-pro' };
  for (const agent of CHAT_REVIEW_AGENTS) {
    if (agent === 'gemini') continue;
    const create = { action: 'create' as const, agent, cwd: dir, text: 'edit', model: modelFor[agent] };
    assert.throws(() => chats.command({ ...create, turnId: randomUUID(),
      review: { mode: 'auto', reviewer: agent } }), /reviewer/);
    for (const reviewer of CHAT_REVIEW_AGENTS) {
      if (agent === reviewer) continue;
      const choice: ChatReviewSelection = { reviewer, model: modelFor[reviewer], effort: reviewer === 'gemini' ? undefined : 'high' };
      const chat = chats.command({ ...create, turnId: randomUUID(), review: { mode: 'auto', ...choice } });
      const emit = calls.at(-1)!.emit;
      if (agent !== 'claude-code') emit({ type: 'session', id: randomUUID() });
      emit({ type: 'edited', itemId: 'tool', paths: ['a.ts'], changes: [{ path: 'a.ts', kind: 'update', diff: SAMPLE_DIFF }] });
      emit({ type: 'end' });
      await reviews.drain();
      assert.deepEqual(runs.at(-1), choice);
      const { preference, reviews: records } = reviews.listForChat(chat.id);
      for (const row of [preference, records[0]!]) {
        assert.equal(row.reviewer, choice.reviewer);
        assert.equal(row.model, choice.model);
        assert.equal(row.effort, choice.effort);
      }
      assert.equal(records[0]?.status, 'completed');
      assert.throws(() => reviews.setPreference(chat.id, { mode: 'auto', reviewer, effort: 'bogus' }), /effort/);
      assert.throws(() => reviews.setPreference(chat.id, { mode: 'auto', reviewer: 'gemini', effort: 'high' }), /effort/);
    }
  }
  assert.equal(runs.length, 9);
});

test('switching reviewers revokes pending capture and never forwards the old patches', async t => {
  const seen: ChatAgent[] = [];
  const runners: ChatReviewerRunner[] = CHAT_REVIEW_AGENTS.map(reviewer => ({
    reviewer, defaultModel: '', available: true,
    async run() {
      seen.push(reviewer);
      return { rawOutput: { findings: [] }, model: '', durationMs: 1, costUsd: null };
    },
  }));
  const { dir, calls, chats, reviews, cleanup } = makeEnv(runners);
  t.after(cleanup);
  const chat = chats.command({ action: 'create', agent: 'antigravity', cwd: dir, text: 'edit', model: '',
    turnId: randomUUID(), review: { mode: 'auto', reviewer: 'codex', effort: 'high' } });
  const edit = () => calls.at(-1)!.emit({ type: 'edited', itemId: 'tool', paths: ['a.ts'],
    changes: [{ path: 'a.ts', kind: 'update', diff: SAMPLE_DIFF }] });
  calls[0]!.emit({ type: 'session', id: randomUUID() });
  edit();
  const changed = reviews.setPreference(chat.id, { mode: 'auto', reviewer: 'gemini' });
  assert.equal(changed.effort, undefined);
  calls[0]!.emit({ type: 'end' });
  await reviews.drain();
  assert.deepEqual(seen, []);
  chats.command({ action: 'send', id: chat.id, previous: chat.turnId, text: 'edit again', turnId: randomUUID() });
  edit();
  calls[1]!.emit({ type: 'end' });
  await reviews.drain();
  assert.deepEqual(seen, ['gemini']);
});
