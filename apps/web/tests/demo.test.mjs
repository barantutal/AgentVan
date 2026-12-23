import assert from 'node:assert/strict';
import test from 'node:test';
import { createDemo } from '../phone/demo.ts';

test('demo decisions are local, single-use and reset with a fresh workspace', () => {
  for (const decision of ['allow', 'deny']) {
    const demo = createDemo();
    const before = demo('/api/state');
    const { id, sessionId } = before.approvals[0];
    const path = '/api/approvals/' + id;
    demo(path, 'POST', { decision });
    const after = demo('/api/state');
    assert.equal(before.approvals.length, 1);
    assert.equal(after.approvals.length, 0);
    assert.equal(after.sessions.find(s => s.id === sessionId).status, 'waiting');
    assert.match(demo('/api/messages/' + sessionId).at(-1).text, decision === 'allow' ? /passed/ : /declined/);
    assert.throws(() => demo(path, 'POST', { decision }), /unavailable/);
    assert.throws(() => demo('/pair', 'POST', {}), /unavailable/);
  }
});

test('demo supports question replies, new chats, session actions and project review', () => {
  const demo = createDemo();
  const state = demo('/api/state');
  const question = state.chats.find(c => c.question);
  const path = '/api/chat/' + question.id;
  const { pending } = demo(path);
  const answer = pending.questions[0].options[1];
  demo(path, 'POST', { allow: true, answers: [{ value: [1] }] });
  assert.equal(demo(path).pending, undefined);
  assert.equal(demo(path).messages.at(-2).text, answer.label);
  assert.notEqual(demo(path).turnId, question.turnId);
  demo(path, 'POST', { text: 'Add a test', attachments: [{ name: 'file.txt', data: 'discard me' }] });
  assert.match(demo(path).messages.at(-2).text, /file.txt/);
  assert.doesNotMatch(JSON.stringify(demo(path)), /discard me/);
  const input = { project: 'atlas', agent: 'codex', prompt: 'Demo only' };
  const { id } = demo('/api/chats', 'POST', input);
  assert.equal(demo('/api/chat/' + id).messages[0].text, input.prompt);
  const { terminalId } = demo('/api/tasks', 'POST', input);
  demo('/api/sessions/' + terminalId + '/continue', 'POST', { message: 'Follow up' });
  assert.equal(demo('/api/messages/' + terminalId).at(-2).text, 'Follow up');
  const changes = demo('/api/review/atlas/changes');
  const [run] = demo('/api/review/atlas/runs');
  assert.deepEqual(demo('/api/review/atlas/runs/' + run.id).diff, changes.diff);
  assert.doesNotMatch(JSON.stringify(createDemo()('/api/state')), /Demo only/);
});

test('demo provides realistic Activity Timeline with While you were away, filters, pagination, live resolution and read state', () => {
  const demo = createDemo();
  const state = demo('/api/state');
  assert.ok(state.activityUnread > 0);
  assert.equal(state.activityAttention, 2);

  const feed = demo('/api/activity?limit=5');
  assert.equal(feed.events.length, 5);
  assert.equal(feed.hasMore, true);
  assert.ok(feed.nextCursor);
  assert.equal(feed.away.completed, 3);
  assert.equal(feed.away.failed, 1);
  assert.equal(feed.away.needsAttention, 2);

  const page2 = demo('/api/activity?limit=10&before=' + feed.nextCursor);
  assert.ok(page2.events.length > 0);
  assert.ok(page2.events.every(e => e.seq < feed.nextCursor));

  // Resolving demo Bash approval clears it from Needs attention and appends approval_approved
  const attnBefore = demo('/api/activity?filter=attention');
  assert.equal(attnBefore.events.length, 2);
  demo('/api/approvals/' + state.approvals[0].id, 'POST', { decision: 'allow' });
  const attnAfter = demo('/api/activity?filter=attention');
  assert.equal(attnAfter.events.length, 1);
  assert.equal(attnAfter.away.needsAttention, 1);

  // Mark all as read up to the earlier watermark preserves the newly appended approval_approved + task_completed events
  const readRes = demo('/api/activity/read', 'POST', { upToSeq: feed.latestSeq });
  assert.equal(readRes.ok, true);
  assert.equal(readRes.away.unreadCount, 2);
});
