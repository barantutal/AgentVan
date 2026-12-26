import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { acceptanceCheck, availableIsolation, isolationBackend, IsolationUnavailable } from './isolation.ts';

test('only supported backends may satisfy required isolation', () => {
  for (const platform of ['linux', 'darwin', 'win32']) {
    assert.throws(() => isolationBackend(platform, () => false), IsolationUnavailable);
  }
  assert.equal(isolationBackend('linux', p => p === '/usr/bin/bwrap'), 'bwrap');
  assert.equal(isolationBackend('darwin', p => p === '/usr/bin/sandbox-exec'), 'sandbox-exec');
  assert.throws(() => isolationBackend('win32', () => true), IsolationUnavailable);
});

test('required checks never silently inherit local access', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentvan-check-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'checkout with spaces');
  fs.mkdirSync(cwd);
  const options = { cwd, signal: new AbortController().signal, env: { SENTINEL: 'private fixture' } };
  const marker = path.join(root, 'outside');
  const write = ['node', '-e', 'require("node:fs").writeFileSync(process.argv[1], "outside")', marker];
  const backend = await availableIsolation();
  if (!backend) {
    await assert.rejects(acceptanceCheck('isolated', write, options), IsolationUnavailable);
    assert.equal(fs.existsSync(marker), false);
    t.diagnostic('Backend unavailable, verified refusal only');
    return;
  }
  const { stdout } = await acceptanceCheck('isolated', ['node', '-e',
    'if (process.env.SENTINEL || process.env.AGENTVAN_HOME) process.exit(9); console.log(process.env.HOME)'], options);
  assert.notEqual(stdout.trim(), os.homedir());
  if (backend === 'sandbox-exec') assert.equal(fs.existsSync(stdout.trim()), false);
  await assert.rejects(acceptanceCheck('isolated', write, options));
  assert.equal(fs.existsSync(marker), false);
  await assert.rejects(acceptanceCheck('isolated', ['node', '-e', 'setTimeout(() => {}, 5000)'], { ...options, timeout: 200 }), /timed out/);
  t.diagnostic('Verified ' + backend);
});
