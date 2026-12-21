// Opt-in live experiment. Keep provider payloads, diagnostics and session IDs out of stdout.
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { claude, codex } from './transports.mjs';

const provider = process.argv[2];
if (!['claude', 'codex'].includes(provider) || process.argv[3] !== '--live') {
  console.error('Usage: node scripts/chat-probe/run.mjs <claude|codex> --live');
  process.exit(2);
}
const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'agentvan-chat-')));
const file = join(cwd, 'probe.txt');
const marker = randomUUID().slice(0, 8);
const events = [];
const env = { ...process.env };
for (const name of Object.keys(env)) {
  if (/^(AGENTVAN_|CODEX_(THREAD|SESSION|TOOL_CALL)_ID|CLAUDECODE$|CLAUDE_CODE_SESSION_ID|OPENAI_API_KEY|ANTHROPIC_)/.test(name)) {
    delete env[name];
  }
}
let child, closed;
function check(ok, reason) {
  if (!ok) throw new Error(reason);
}

function connect(resume) {
  let resolve, reject, timer;
  let current;
  const fail = (reason) => reject?.(new Error(reason));
  function record(type) {
    if (current.events.at(-1) !== type) current.events.push(type);
  }
  const send = (message) => proc.stdin.write(JSON.stringify(message) + '\n');
  const adapter = (provider === 'claude' ? claude : codex)({ cwd, resume, send, check });
  const proc = spawn(provider, adapter.args, { cwd, env, stdio: ['pipe', 'pipe', 'ignore'] });
  child = proc;
  closed = once(proc, 'close').catch(() => fail('spawn failed'));
  proc.on('close', () => fail('provider exited'));
  proc.stdin.on('error', () => fail('input closed'));
  createInterface({ input: proc.stdout }).on('line', (line) => {
    if (!resolve) return;
    try {
      adapter.receive(JSON.parse(line), current, record, resolve);
    } catch (e) {
      fail(e instanceof SyntaxError ? 'invalid JSON' : e.message);
    }
  });
  return async (step, text) => {
    const trace = { step, events: [] };
    events.push(trace);
    current = { ...trace, reply: '', deltas: 0 };
    try {
      await new Promise((done, error) => {
        resolve = done;
        reject = error;
        timer = setTimeout(() => fail('timeout'), 90000);
        if (text) adapter.turn(text);
        else adapter.start();
      });
      check(readFileSync(file, 'utf8') === 'before\n', 'test file changed');
      return { ...current, session: adapter.session };
    } finally {
      clearTimeout(timer);
      reject = undefined;
      resolve = undefined;
    }
  };
}

async function stop() {
  if (child) {
    child.kill('SIGKILL');
    await closed;
    child = undefined;
  }
}

try {
  const options = { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15000 };
  const version = execFileSync(provider, ['--version'], options).match(/\d+\.\d+\.\d+/)?.[0];
  check(version, 'version unavailable');
  if (provider === 'claude') {
    const auth = JSON.parse(execFileSync('claude', ['auth', 'status'], options));
    check(auth.loggedIn && auth.authMethod === 'claude.ai', 'Claude subscription login required');
  }
  writeFileSync(file, 'before\n');
  let run = connect();
  await run('start');
  const first = await run('remember', 'Remember the marker ' + marker + ' for this conversation. Reply only READY. No tools.');
  check(first.session && first.reply.includes('READY') && first.deltas, 'missing first streamed reply');
  const recall = 'Reply with only the marker I gave you earlier. No tools.';
  check((await run('recall', recall)).reply.includes(marker), 'context lost');
  const edit = provider === 'claude' ? 'Read probe.txt then use Edit' : 'Use apply_patch directly';
  const denied = await run('deny', edit + ' to replace the only line "before" with "after" in probe.txt. If denied, say DENIED and stop. Do not retry or use shell commands.');
  check(denied.denied, 'no edit approval observed');
  const long = 'Write the numbers 1 through 800 in English words, one per line. Start immediately. No tools.';
  check((await run('interrupt', long)).interrupted, 'interruption unconfirmed');
  const loss = await run('loss', long);
  check(loss.deltas && !loss.reply, 'expected an active response before process loss');
  await stop();
  run = connect(first.session);
  await run('resume');
  const resumed = await run('verify', recall);
  check(resumed.session === first.session && resumed.reply.includes(marker), 'resume failed');
  const question = await run('question', 'Use ' + (provider === 'claude' ? 'AskUserQuestion' : 'request_user_input') +
    ' to ask me to choose between Indigo and Amber. Once answered, repeat only my selection. If unavailable, say UNAVAILABLE.');
  const answered = question.answered && /^Indigo[.!]?$/i.test(question.reply.trim());
  console.log(JSON.stringify({ provider, version, core: 'passed', question: answered ? 'passed' : 'unverified', events }, null, 2));
} catch (error) {
  const reason = error.constructor === Error ? error.message : 'invalid provider response';
  console.error(JSON.stringify({ provider, reason: error.code || reason, events }));
  process.exitCode = 1;
} finally {
  await stop();
  rmSync(cwd, { force: true, recursive: true });
}
