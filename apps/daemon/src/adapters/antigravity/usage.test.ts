import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildServer, type ServerDeps } from '../../server.ts';
import { providerInfo } from '../../chat/providerInfo.ts';
import { antigravityUsage, parseAntigravityDurationMinutes, parseAntigravityUsage } from './usage.ts';

function writeFakeCli(dir: string, name: string, scriptBody: string): string {
  const file = join(dir, name);
  writeFileSync(file, `#!${process.execPath}\n${scriptBody}\n`, 'utf8');
  chmodSync(file, 0o755);
  return file;
}

test('parseAntigravityDurationMinutes maps known windows and rejects invalid durations', () => {
  assert.equal(parseAntigravityDurationMinutes('5h'), 300);
  assert.equal(parseAntigravityDurationMinutes('weekly'), 10080);
  assert.equal(parseAntigravityDurationMinutes('daily'), 1440);
  assert.equal(parseAntigravityDurationMinutes('hourly'), 60);
  assert.equal(parseAntigravityDurationMinutes('30m'), 30);
  assert.equal(parseAntigravityDurationMinutes('7d'), 10080);
  assert.equal(parseAntigravityDurationMinutes('2w'), 20160);

  for (const invalid of ['', '0h', '-5h', 'quarterly', '999d', '1.5h', null, 300]) {
    assert.equal(parseAntigravityDurationMinutes(invalid), undefined);
  }
});

test('parseAntigravityUsage normalizes multi-group JSON, allows missing resets and discards envelope noise', () => {
  const resetA = '2027-01-15T12:00:00Z';
  const resetB = '2027-01-10T16:30:00Z';
  const report = parseAntigravityUsage({
    conversation_id: 'secret-conversation-id',
    status: 'SUCCESS',
    response: 'raw text summary that must be discarded',
    usage: { input_tokens: 999, total_tokens: 12345 },
    command: {
      name: 'usage',
      data: {
        description: 'account details',
        groups: [
          {
            name: '  Group\tA  ',
            description: 'extra metadata',
            buckets: [
              { id: 'a-weekly', window: 'weekly', remaining_fraction: 0.485, reset_time: resetA },
              { id: 'a-5h', window: '5h', remaining_fraction: 0.74, reset_time: resetB },
            ],
          },
          {
            name: 'Group B',
            buckets: [
              { id: 'b-weekly', window: 'weekly', remaining_fraction: 0.005, reset_time: resetA },
              { id: 'b-5h', window: '5h', remaining_fraction: 1 },
            ],
          },
        ],
      },
    },
  });

  assert.equal(report.partial, undefined);
  assert.deepEqual(report.limits, [
    { group: 'Group A', minutes: 10080, remainingPct: 48.5, resetsAt: Date.parse(resetA) },
    { group: 'Group A', minutes: 300, remainingPct: 74, resetsAt: Date.parse(resetB) },
    { group: 'Group B', minutes: 10080, remainingPct: 0.5, resetsAt: Date.parse(resetA) },
    { group: 'Group B', minutes: 300, remainingPct: 100 },
  ]);
});

test('parseAntigravityUsage rejects invalid fractions, malformed dates and unknown durations with partial coverage', () => {
  const validReset = '2027-02-01T10:00:00Z';
  const report = parseAntigravityUsage({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Group A',
            buckets: [
              { window: '5h', remaining_fraction: 0.25, reset_time: validReset },
              { window: '5h', remaining_fraction: -0.1, reset_time: validReset },
              { window: '5h', remaining_fraction: 1.5, reset_time: validReset },
              { window: '5h', remaining_fraction: Number.NaN, reset_time: validReset },
              { window: '5h', remaining_fraction: '0.5', reset_time: validReset },
              { window: '5h', remaining_fraction: 0.5, reset_time: 'not-a-date' },
              { window: '5h', remaining_fraction: 0.5, reset_time: '2027-02-01' },
              { window: 'quarter', remaining_fraction: 0.5, reset_time: validReset },
            ],
          },
          {
            name: '',
            buckets: [{ window: '5h', remaining_fraction: 0.8 }],
          },
        ],
      },
    },
  });

  assert.equal(report.partial, true);
  assert.deepEqual(report.limits, [
    { group: 'Group A', minutes: 300, remainingPct: 25, resetsAt: Date.parse(validReset) },
  ]);
});

test('parseAntigravityUsage rejects incompatible envelopes and non-SUCCESS statuses', () => {
  for (const bad of [
    null,
    [],
    {},
    { status: 'ERROR', command: { name: 'usage', data: { groups: [] } } },
    { status: 'SUCCESS', command: { name: 'other', data: { groups: [] } } },
    { status: 'SUCCESS', command: { name: 'usage', data: {} } },
  ]) {
    assert.throws(() => parseAntigravityUsage(bad));
  }
});

test('antigravityUsage handles valid JSON, empty output, plain text, unsupported flags, timeouts and oversized output', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agentvan-agy-usage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const validCli = writeFakeCli(
    dir,
    'agy-valid',
    `
    if (process.argv[2] !== 'usage' || process.argv[3] !== '--json') process.exit(2);
    process.stdout.write(JSON.stringify({
      status: 'SUCCESS',
      usage: { total_tokens: 9999 },
      command: {
        name: 'usage',
        data: {
          groups: [
            { name: 'Model Group 1', buckets: [{ window: '5h', remaining_fraction: 0.24, reset_time: '2027-03-01T15:00:00Z' }] },
            { name: 'Model Group 2', buckets: [{ window: 'weekly', remaining_fraction: 0.8 }] },
          ],
        },
      },
    }));
    `,
  );
  const result = await antigravityUsage(validCli, dir);
  assert.deepEqual(result, {
    limits: [
      { group: 'Model Group 1', minutes: 300, remainingPct: 24, resetsAt: Date.parse('2027-03-01T15:00:00Z') },
      { group: 'Model Group 2', minutes: 10080, remainingPct: 80 },
    ],
  });

  const emptyCli = writeFakeCli(dir, 'agy-empty', '');
  await assert.rejects(() => antigravityUsage(emptyCli, dir));

  const textCli = writeFakeCli(dir, 'agy-text', `process.stdout.write('Quota exceeded: 0% left\\n');`);
  await assert.rejects(() => antigravityUsage(textCli, dir));

  const unsupportedCli = writeFakeCli(dir, 'agy-old', `process.stderr.write('unknown flag: --json'); process.exit(2);`);
  await assert.rejects(() => antigravityUsage(unsupportedCli, dir));

  const slowCli = writeFakeCli(dir, 'agy-slow', `setTimeout(() => {}, 10000);`);
  await assert.rejects(() => antigravityUsage(slowCli, dir, { timeoutMs: 120 }));

  const loudCli = writeFakeCli(dir, 'agy-loud', `process.stdout.write('x'.repeat(2048));`);
  await assert.rejects(() => antigravityUsage(loudCli, dir, { maxBytes: 256 }));
});

test('providerInfo rejects Antigravity command discovery and coalesces concurrent usage probes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agentvan-agy-coalesce-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const countFile = join(dir, 'count.txt');

  const slowValidCli = writeFakeCli(
    dir,
    'agy-count',
    `
    const fs = require('node:fs');
    const prev = fs.existsSync(${JSON.stringify(countFile)}) ? Number(fs.readFileSync(${JSON.stringify(countFile)}, 'utf8')) : 0;
    fs.writeFileSync(${JSON.stringify(countFile)}, String(prev + 1));
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        status: 'SUCCESS',
        command: { name: 'usage', data: { groups: [{ name: 'Group A', buckets: [{ window: '5h', remaining_fraction: 0.5 }] }] } },
      }));
    }, 80);
    `,
  );

  await assert.rejects(() => providerInfo(slowValidCli, 'antigravity', dir, false, false), /Unsupported lookup/);
  const [first, second] = await Promise.all([
    providerInfo(slowValidCli, 'antigravity', dir, false, true),
    providerInfo(slowValidCli, 'antigravity', dir, false, true),
  ]);
  assert.deepEqual(first, second);
  assert.equal(readFileSync(countFile, 'utf8'), '1');
});

test('POST /api/chat-provider-info supports Antigravity usage only, preserves auth and no-store, and blocks commands', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agentvan-agy-http-'));
  const host = '127.0.0.1:4777';
  const origin = 'http://' + host;
  const fakeAgy = writeFakeCli(
    dir,
    'agy-http',
    `
    process.stdout.write(JSON.stringify({
      status: 'SUCCESS',
      usage: { total_tokens: 42 },
      command: {
        name: 'usage',
        data: {
          groups: [{ name: 'Synthetic Group', buckets: [{ window: 'weekly', remaining_fraction: 0.62, reset_time: '2027-04-01T09:00:00Z' }] }],
        },
      },
    }));
    `,
  );

  const config = { allowedOrigins: [origin], token: 'secret', webDist: dir, home: '' };
  const app = await buildServer({
    config,
    chatBins: { antigravity: fakeAgy },
  } as unknown as ServerDeps);
  t.after(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const headers = { host, origin, cookie: 'agentvan_token=secret', 'content-type': 'application/json' };

  // Unauthenticated lookup is rejected.
  const unauth = await app.inject({
    method: 'POST',
    url: '/api/chat-provider-info',
    headers: { host, origin, 'content-type': 'application/json' },
    payload: { agent: 'antigravity', action: 'usage' },
  });
  assert.equal(unauth.statusCode, 401);

  // Antigravity command discovery is disallowed.
  const disallowed = await app.inject({
    method: 'POST',
    url: '/api/chat-provider-info',
    headers,
    payload: { agent: 'antigravity', action: 'commands', cwd: dir },
  });
  assert.equal(disallowed.statusCode, 400);
  assert.equal(disallowed.headers['cache-control'], 'no-store');

  // Antigravity usage returns normalized group limits with no-store.
  const ok = await app.inject({
    method: 'POST',
    url: '/api/chat-provider-info',
    headers,
    payload: { agent: 'antigravity', action: 'usage' },
  });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.headers['cache-control'], 'no-store');
  assert.deepEqual(ok.json(), {
    limits: [{ group: 'Synthetic Group', minutes: 10080, remainingPct: 62, resetsAt: Date.parse('2027-04-01T09:00:00Z') }],
  });
});
