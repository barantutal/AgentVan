import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { openDb } from '../db.ts';
import { buildServer, type ServerDeps } from '../server.ts';
import { ChatService, type ChatEvent, type ChatProvider } from './service.ts';
import type { ChatReviewerRunner, ChatReviewRunRequest } from './reviewRunner.ts';
import { ChatReviewService } from './reviewService.ts';

interface PilotCase {
  id: string;
  label: string;
  seededDefect: boolean;
  file: string;
  diff: string;
  expectedSkipped?: boolean;
  simulatedOutput?: {
    findings: {
      patchId: string;
      lineId: string;
      severity: 'high' | 'medium' | 'low';
      title: string;
      impact: string;
      suggestion: string;
    }[];
  };
  simulatedCostUsd?: number;
  simulatedDurationMs?: number;
}

const PILOT_CASES: readonly PilotCase[] = [
  {
    id: 'seeded-cancelled-upload',
    label: 'Seeded regression: cancelled upload restarts on catch retry',
    seededDefect: true,
    file: 'src/upload.ts',
    diff: [
      '@@ -39,5 +39,7 @@ export async function upload(req: Req, signal: AbortSignal) {',
      '   try {',
      '     await send(req, signal);',
      '   } catch (err) {',
      '+    scheduleRetry(req);',
      '   }',
      ' }',
    ].join('\n'),
    simulatedOutput: {
      findings: [{
        patchId: 'p1',
        lineId: 'L4',
        severity: 'high',
        title: 'A cancelled upload can restart',
        impact: 'The catch block retries every error including AbortError, restarting cancelled uploads.',
        suggestion: 'Return early when signal.aborted is true and add a cancellation test.',
      }],
    },
    simulatedCostUsd: 0.014,
    simulatedDurationMs: 280,
  },
  {
    id: 'seeded-off-by-one',
    label: 'Seeded regression: off-by-one upper bound drops final page',
    seededDefect: true,
    file: 'src/paginate.ts',
    diff: [
      '@@ -12,4 +12,4 @@ export function hasNextPage(page: number, totalPages: number): boolean {',
      '-  return page < totalPages;',
      '+  return page < totalPages - 1;',
      ' }',
    ].join('\n'),
    simulatedOutput: {
      findings: [{
        patchId: 'p1',
        lineId: 'L2',
        severity: 'medium',
        title: 'Last page becomes unreachable',
        impact: 'When page equals totalPages - 1, hasNextPage returns false and skips the final page.',
        suggestion: 'Restore page < totalPages and cover the boundary with a unit test.',
      }],
    },
    simulatedCostUsd: 0.011,
    simulatedDurationMs: 210,
  },
  {
    id: 'clean-abort-guard',
    label: 'Clean patch: early return on aborted signal',
    seededDefect: false,
    file: 'src/upload.ts',
    diff: [
      '@@ -39,6 +39,7 @@ export async function upload(req: Req, signal: AbortSignal) {',
      '   try {',
      '     await send(req, signal);',
      '   } catch (err) {',
      '+    if (signal.aborted) return;',
      '     scheduleRetry(req);',
      '   }',
      ' }',
    ].join('\n'),
    simulatedOutput: { findings: [] },
    simulatedCostUsd: 0.009,
    simulatedDurationMs: 190,
  },
  {
    id: 'clean-null-check',
    label: 'Clean patch: safe fallback for empty header',
    seededDefect: false,
    file: 'src/headers.ts',
    diff: [
      '@@ -4,3 +4,4 @@ export function readHeader(headers: Record<string, string | undefined>, key: string) {',
      '-  return headers[key].trim();',
      '+  const value = headers[key];',
      '+  return value ? value.trim() : "";',
      ' }',
    ].join('\n'),
    simulatedOutput: { findings: [] },
    simulatedCostUsd: 0.008,
    simulatedDurationMs: 160,
  },
  {
    id: 'skipped-secret-coverage',
    label: 'Skipped coverage: sensitive .env path rejected locally without model call',
    seededDefect: false,
    file: '.env.local',
    diff: '@@ -0,0 +1 @@\n+API_HOST=https://example.test',
    expectedSkipped: true,
  },
];

test('Phase 4 pilot & browser smoke test: compares seeded regressions vs clean patches, records local metrics, and verifies disabling review stops calls', async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentvan-pilot-')));
  const db = openDb(':memory:');
  const caseByPathAndDiff = new Map(PILOT_CASES.map(c => [`${c.file}:${c.diff}`, c]));
  let runnerCalls = 0;

  const pilotRunner: ChatReviewerRunner = {
    reviewer: 'claude-code',
    defaultModel: 'sonnet',
    available: true,
    async run(req: ChatReviewRunRequest) {
      runnerCalls += 1;
      const patch = req.evidence.patches[0]!;
      const matched = PILOT_CASES.find(c => {
        if (c.file !== patch.path) return false;
        const expectedLines = c.diff.split('\n').slice(1);
        return expectedLines.every(line => req.evidence.serialized.includes(line));
      });
      assert.ok(matched && matched.simulatedOutput, `Unexpected pilot case for ${patch.path}`);
      return {
        rawOutput: matched.simulatedOutput,
        model: req.model ?? 'sonnet',
        costUsd: matched.simulatedCostUsd ?? null,
        durationMs: matched.simulatedDurationMs ?? 100,
      };
    },
  };

  const calls: { emit: (event: ChatEvent) => void }[] = [];
  const provider: ChatProvider = (_chat, _resume, _text, emit) => {
    calls.push({ emit });
    return { interrupt() {}, close() {} };
  };

  const reviews = new ChatReviewService(db, pilotRunner);
  const chats = new ChatService(db, { codex: provider }, () => {}, undefined, undefined, undefined, undefined, undefined, reviews);

  const webDist = path.resolve(import.meta.dirname, '../../../web/dist');
  const host = '127.0.0.1:4787';
  const origin = 'http://' + host;
  const app = await buildServer({
    config: { allowedOrigins: [origin], token: 'pilot-token', webDist, home: '' },
    chats,
    chatReviews: reviews,
  } as unknown as ServerDeps);

  t.after(async () => {
    await app.close();
    chats.close();
    reviews.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const authHeaders = { host, origin, cookie: 'agentvan_token=pilot-token' };

  // Smoke check: built web panel serves cleanly alongside authenticated review config route.
  if (fs.existsSync(path.join(webDist, 'index.html'))) {
    const htmlRes = await app.inject({ method: 'GET', url: '/', headers: { host } });
    assert.equal(htmlRes.statusCode, 200);
    assert.match(htmlRes.body, /<div id="root">/);
  }
  const configRes = await app.inject({ method: 'GET', url: '/api/chat-review-config', headers: authHeaders });
  assert.equal(configRes.statusCode, 200);
  assert.equal(configRes.json().available, true);

  // Start a local Codex chat with Auto-review enabled via HTTP API.
  let prevTurn = randomUUID();
  const createRes = await app.inject({
    method: 'POST',
    url: '/api/chats',
    headers: authHeaders,
    payload: {
      action: 'create',
      agent: 'codex',
      cwd: dir,
      model: 'gpt-5.4',
      text: 'Start pilot session',
      turnId: prevTurn,
      review: { mode: 'auto', reviewer: 'claude-code', model: 'sonnet' },
    },
  });
  assert.equal(createRes.statusCode, 200);
  const chatId = createRes.json().id as string;
  calls[0]!.emit({ type: 'session', id: randomUUID() });
  calls[0]!.emit({ type: 'end' });

  // Run all synthetic pilot cases and record local pilot metrics.
  const metrics = {
    seededRegressions: 0,
    caughtRegressions: 0,
    misses: 0,
    cleanPatches: 0,
    falsePositives: 0,
    skippedCoverage: 0,
    totalLatencyMs: 0,
    totalCostUsd: 0,
  };

  for (const pc of PILOT_CASES) {
    const turnId = randomUUID();
    const sendRes = await app.inject({
      method: 'POST',
      url: '/api/chats',
      headers: authHeaders,
      payload: { action: 'send', id: chatId, previous: prevTurn, text: pc.label, turnId },
    });
    assert.equal(sendRes.statusCode, 200);
    prevTurn = turnId;
    const filePath = path.join(dir, pc.file);
    calls.at(-1)!.emit({
      type: 'edited',
      itemId: `pilot-${pc.id}`,
      paths: [filePath],
      changes: [{ path: filePath, kind: 'update', diff: pc.diff }],
    });
    calls.at(-1)!.emit({ type: 'end' });
    await reviews.drain();

    const listRes = await app.inject({ method: 'GET', url: `/api/chats/${chatId}/reviews`, headers: authHeaders });
    assert.equal(listRes.statusCode, 200);
    const rec = listRes.json().reviews.find((r: { turnId: string }) => r.turnId === turnId);
    assert.ok(rec, `Missing review record for ${pc.id}`);

    if (pc.expectedSkipped) {
      assert.equal(rec.status, 'skipped');
      metrics.skippedCoverage += 1;
      continue;
    }

    assert.equal(rec.status, 'completed');
    metrics.totalLatencyMs += rec.durationMs ?? 0;
    metrics.totalCostUsd += rec.costUsd ?? 0;

    if (pc.seededDefect) {
      metrics.seededRegressions += 1;
      if (rec.findings.length > 0) metrics.caughtRegressions += 1;
      else metrics.misses += 1;
    } else {
      metrics.cleanPatches += 1;
      if (rec.findings.length > 0) metrics.falsePositives += 1;
    }
  }

  assert.equal(caseByPathAndDiff.size, PILOT_CASES.length);
  assert.equal(metrics.seededRegressions, 2);
  assert.equal(metrics.caughtRegressions, 2);
  assert.equal(metrics.misses, 0);
  assert.equal(metrics.cleanPatches, 2);
  assert.equal(metrics.falsePositives, 0);
  assert.equal(metrics.skippedCoverage, 1);
  assert.ok(metrics.totalLatencyMs > 0);
  assert.ok(metrics.totalCostUsd > 0);
  const callsBeforeDisable = runnerCalls;
  assert.equal(callsBeforeDisable, 4);

  // Verify disabling review stops all further calls.
  const disableRes = await app.inject({
    method: 'POST',
    url: `/api/chats/${chatId}/review-preference`,
    headers: authHeaders,
    payload: { mode: 'off' },
  });
  assert.equal(disableRes.statusCode, 200);
  assert.equal(disableRes.json().mode, 'off');

  const postDisableTurn = randomUUID();
  const postSend = await app.inject({
    method: 'POST',
    url: '/api/chats',
    headers: authHeaders,
    payload: { action: 'send', id: chatId, previous: prevTurn, text: 'Post-disable edit', turnId: postDisableTurn },
  });
  assert.equal(postSend.statusCode, 200);
  const uploadFile = path.join(dir, 'src/upload.ts');
  calls.at(-1)!.emit({
    type: 'edited',
    itemId: 'post-disable-item',
    paths: [uploadFile],
    changes: [{ path: uploadFile, kind: 'update', diff: PILOT_CASES[0]!.diff }],
  });
  calls.at(-1)!.emit({ type: 'end' });
  await reviews.drain();

  assert.equal(runnerCalls, callsBeforeDisable, 'Disabling review must stop further reviewer calls');
});
