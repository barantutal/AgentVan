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
