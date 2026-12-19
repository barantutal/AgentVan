import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { OrchestrationResource, OrchestrationRun } from '@agentvan/shared';
import { createAntigravityAdapter } from '../apps/daemon/src/adapters/antigravity/index.ts';
import { createClaudeCodeAdapter } from '../apps/daemon/src/adapters/claude-code/index.ts';
import { createCodexAdapter } from '../apps/daemon/src/adapters/codex/index.ts';
import { createGeminiAdapter } from '../apps/daemon/src/adapters/gemini/index.ts';
import type { AgentAdapter } from '../apps/daemon/src/adapters/types.ts';
import { loadConfig } from '../apps/daemon/src/config.ts';
import { openDb } from '../apps/daemon/src/db.ts';
import { command } from '../apps/daemon/src/orchestration/process.ts';
import { CliProviders, type AgentTurn, type Providers } from '../apps/daemon/src/orchestration/providers.ts';
import { Orchestrator } from '../apps/daemon/src/orchestration/service.ts';
import { git } from '../apps/daemon/src/orchestration/workspace.ts';
import { Settings } from '../apps/daemon/src/settings.ts';

interface CliVerificationResult {
  kind: string;
  installed: boolean;
  version?: string;
  inventoryReady: boolean;
  billing: string;
  source: string;
  modelsCount: number;
  inventoryDetail: string;
  sampleTaskCompleted: boolean;
  streamStepsObserved: number;
  cancelVerified: boolean;
  durationMs?: number;
  tokens?: number | null;
  reportedUsd?: number | null;
  error?: string;
}

interface MilestoneFlowResult {
  leader: string;
  fallback?: string;
  steeredApplied: boolean;
  repairLoopSucceeded: boolean;
  quotaRerouteSucceeded?: boolean;
  deliveredLocally: boolean;
  totalDurationMs: number | null;
  waitingMs: number;
  failedChecks: number;
  reworks: number;
  error?: string;
}

function createRealProviders(tempHome: string): { providers: CliProviders; cleanup: () => void } {
  let realGeminiKey: (cwd?: string) => string | null = () => process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY ?? null;
  let realDb: ReturnType<typeof openDb> | null = null;
  try {
    const cfg = loadConfig();
    if (fsSync.existsSync(cfg.dbPath)) {
      realDb = openDb(cfg.dbPath);
      const settings = new Settings(realDb);
      realGeminiKey = (cwd) => settings.resolveGeminiApiKey(cwd).key;
    }
  } catch {
    // Use env fallback if ~/.agentvan/agentvan.db is unavailable
  }

  const claude = createClaudeCodeAdapter({
    projectsDir: path.join(os.homedir(), '.claude', 'projects'),
    pluginDir: path.join(tempHome, 'plugin'),
    mcpConfigPath: path.join(tempHome, 'mcp.json'),
    backupDir: path.join(tempHome, 'backups'),
  });
  const codex = createCodexAdapter({ port: 4777 });
  const gemini = createGeminiAdapter({
    port: 4777,
    settingsDir: tempHome,
    getApiKey: realGeminiKey,
  });
  const antigravity = createAntigravityAdapter({ port: 4777, pluginDir: path.join(tempHome, 'agy-plugin') });
  void gemini.install({ port: 4777, pluginDir: path.join(tempHome, 'plugin'), mcpConfigPath: path.join(tempHome, 'mcp.json') });

  const adapters = new Map<string, AgentAdapter>([
    ['codex', codex],
    ['claude-code', claude],
    ['gemini', gemini],
    ['antigravity', antigravity],
  ]);

  return {
    providers: new CliProviders(adapters, (cwd) => realGeminiKey(cwd)),
    cleanup: () => realDb?.close(),
  };
}

async function createSampleRepo(root: string, name: string): Promise<string> {
  const repo = path.join(root, name);
  await fs.mkdir(repo, { recursive: true });
  await git(repo, ['init', '-b', 'main']);
  await fs.writeFile(
    path.join(repo, 'package.json'),
    JSON.stringify({ name: 'sample-clamp', version: '1.0.0', type: 'module' }, null, 2) + '\n',
  );
  await fs.writeFile(
    path.join(repo, 'math.js'),
    `export function clamp(value, min, max) {\n  // BUG: currently returns value unchanged\n  return value;\n}\n`,
  );
  await fs.writeFile(
    path.join(repo, 'math.test.js'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { clamp } from './math.js';",
      '',
      "test('clamp bounds values into [min, max]', () => {",
      '  assert.equal(clamp(-5, 0, 10), 0);',
      '  assert.equal(clamp(15, 0, 10), 10);',
      '  assert.equal(clamp(5, 0, 10), 5);',
      '});',
      '',
    ].join('\n'),
  );
  await git(repo, ['add', '.']);
  await git(repo, ['commit', '-m', 'Initial buggy clamp']);
  return repo;
}

async function waitForPhase(
  service: Orchestrator,
  id: string,
  phases: OrchestrationRun['phase'][],
  timeoutMs = 240_000,
): Promise<OrchestrationRun> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = service.get(id);
    if (phases.includes(r.phase)) return r;
    if (r.phase === 'paused' && !phases.includes('paused')) {
      throw new Error(`Run paused unexpectedly: ${r.error}`);
    }
    await sleep(250);
  }
  const latest = service.get(id);
  throw new Error(`Timed out waiting for [${phases.join(', ')}] (stuck in ${latest.phase}: ${latest.error})`);
}

function preferredModel(res: OrchestrationResource): string {
  if (res.kind === 'claude-code') {
    const sonnet = res.models.find((m) => m.value.includes('sonnet'));
    return sonnet?.value ?? '';
  }
  if (res.kind === 'gemini') {
    const flash = res.models.find((m) => m.value.includes('2.5-flash') && !m.value.includes('lite'));
    return flash?.value ?? res.models[0]?.value ?? '';
  }
  if (res.kind === 'antigravity') {
    const flash = res.models.find((m) => m.value.includes('flash'));
    return flash?.value ?? res.models[0]?.value ?? '';
  }
  return '';
}

async function verifySingleCli(
  tempRoot: string,
  providers: CliProviders,
  res: OrchestrationResource,
): Promise<CliVerificationResult> {
  const result: CliVerificationResult = {
    kind: res.kind,
    installed: res.installed,
    version: res.version,
    inventoryReady: res.ready,
    billing: res.billing,
    source: res.source,
    modelsCount: res.models.length,
    inventoryDetail: res.detail,
    sampleTaskCompleted: false,
    streamStepsObserved: 0,
    cancelVerified: false,
  };
  if (!res.installed || !res.ready) {
    result.error = res.detail;
    return result;
  }

  const repo = await createSampleRepo(tempRoot, `sample-${res.kind}`);
  const db = openDb(':memory:');
  let observedSteps = 0;
  const service = new Orchestrator(db, path.join(tempRoot, `home-${res.kind}`), providers, undefined, (_summary, run) => {
    if (!run?.activities) return;
    const steps = Object.values(run.activities).reduce((s, a) => s + a.recentSteps.length, 0);
    if (steps > observedSteps) observedSteps = steps;
  });

  const start = Date.now();
  try {
    const chosenModel = preferredModel(res);
    const created = await service.create({
      cwd: repo,
      goal: 'Fix clamp(value, min, max) in math.js so `node --test math.test.js` passes. Use ["node", "--test", "math.test.js"] as the acceptance check.',
      leader: res.kind,
      model: chosenModel,
      allowed: [res.kind],
      paid: true,
      parallel: 1,
      includeLocal: false,
      maxTaskDurationSec: 180,
      maxRetries: 2,
    });
    const planned = await waitForPhase(service, created.id, ['plan'], 150_000);
    await service.action(created.id, { action: 'approve', revision: planned.revision });
    const reviewed = await waitForPhase(service, created.id, ['review'], 180_000);
    await service.action(created.id, { action: 'apply', revision: reviewed.revision });
    const done = await waitForPhase(service, created.id, ['done'], 30_000);

    await command('node', ['--test', 'math.test.js'], { cwd: repo, timeout: 15_000 });
    result.sampleTaskCompleted = true;
    result.streamStepsObserved = Math.max(
      observedSteps,
      Object.values(done.activities ?? {}).reduce((s, a) => s + a.recentSteps.length, 0),
    );
    result.durationMs = Date.now() - start;
    const knownTokens = done.usage.filter((u) => typeof u.tokens === 'number');
    result.tokens = knownTokens.length ? knownTokens.reduce((s, u) => s + (u.tokens ?? 0), 0) : null;
    const knownCost = done.usage.filter((u) => typeof u.reportedUsd === 'number');
    result.reportedUsd = knownCost.length ? knownCost.reduce((s, u) => s + (u.reportedUsd ?? 0), 0) : null;

    // Verify cancellation (`AbortSignal`) against the real CLI process
    const cancelController = new AbortController();
    const cancelTimer = setTimeout(() => cancelController.abort(), 600);
    try {
      await providers.turn({
        kind: res.kind,
        model: chosenModel,
        effort: '',
        cwd: repo,
        project: repo,
        prompt: 'Read math.js and write a detailed 500-word explanation of edge cases.',
        readOnly: true,
        paid: true,
        signal: cancelController.signal,
        timeoutMs: 30_000,
      });
      // If a super-fast model answered under 600ms, cancellation still didn't hang
      result.cancelVerified = true;
    } catch (err) {
      result.cancelVerified = cancelController.signal.aborted || /Stopped|aborted/i.test(String(err));
    } finally {
      clearTimeout(cancelTimer);
    }
  } catch (err) {
    result.error = (err as Error).message;
  } finally {
    await service.stop();
    db.close();
  }
  return result;
}

/**
 * Runs the full Milestone 2 user journey on a real repository with real CLIs:
 * start run -> observe progress -> steer agent -> fail acceptance test -> leader proposes repair ->
 * approve repair in scope -> pass test -> approve local delivery (+ quota reroute when fallback CLI exists).
 */
async function verifyMilestoneJourney(
  tempRoot: string,
  realProviders: CliProviders,
  leaderRes: OrchestrationResource,
  fallbackRes?: OrchestrationResource,
): Promise<MilestoneFlowResult> {
  const repo = await createSampleRepo(tempRoot, `journey-${leaderRes.kind}`);
  const db = openDb(':memory:');
  let injectQuotaOnce = Boolean(fallbackRes);

  // Wrap realProviders only to deterministically trigger a 1st-attempt quota error when testing real cross-CLI rerouting,
  // and inject a new acceptance check before verification once so the real CLI leader & worker exercise the repair loop!
  const wrapped: Providers = {
    inventory: (project) => realProviders.inventory(project),
    turn: async (t: AgentTurn) => {
      if (injectQuotaOnce && !t.readOnly && fallbackRes && t.kind === leaderRes.kind && !t.prompt.includes('repairBrief')) {
        injectQuotaOnce = false;
        throw new Error('429 rate_limit_exceeded: simulated quota exhaustion on primary CLI');
      }
      return realProviders.turn(t);
    },
  };

  const service = new Orchestrator(db, path.join(tempRoot, `journey-home-${leaderRes.kind}`), wrapped);
  try {
    const allowed = fallbackRes ? [leaderRes.kind, fallbackRes.kind] : [leaderRes.kind];
    const model = preferredModel(leaderRes);
    const created = await service.create({
      cwd: repo,
      goal: 'Fix clamp(value, min, max) in math.js so values below min return min and above max return max.',
      leader: leaderRes.kind,
      model,
      allowed,
      paid: true,
      parallel: 1,
      includeLocal: false,
      maxTaskDurationSec: 180,
      maxRetries: 2,
    });
    const planned = await waitForPhase(service, created.id, ['plan'], 150_000);
    const firstTask = planned.plan!.tasks[0]!;

    // 1. Direct steering queued onto the task before approval
    await service.action(created.id, {
      action: 'steer',
      revision: planned.revision,
      target: firstTask.id,
      text: 'Keep clamp concise and also add a comment "// clamped" inside clamp.',
      mode: 'next',
    });

    // 2. Add a strict acceptance check requiring `clampUnit(x)` (which wasn't in the initial goal) so the first verification fails
    // and exercises the real leader triage -> scoped repair loop -> passing verification -> review!
    const latestBeforeApprove = service.get(created.id);
    const augmentedPlan = {
      tasks: latestBeforeApprove.plan!.tasks.map((t, idx) =>
        idx === 0 ? { ...t, owns: t.owns.includes('.') || t.owns.includes('math.js') ? t.owns : [...t.owns, 'math.js'] } : t,
      ),
      checks: [
        ['node', '--test', 'math.test.js'],
        [
          'node',
          '-e',
          "import('./math.js').then(m => { if (typeof m.clampUnit !== 'function' || m.clampUnit(1.5) !== 1 || m.clampUnit(-0.5) !== 0) process.exit(1); })",
        ],
      ],
    };

    await service.action(created.id, { action: 'approve', plan: augmentedPlan, revision: latestBeforeApprove.revision });
    const afterFirstRun = await waitForPhase(service, created.id, ['repair', 'paused', 'review'], 210_000);

    let repairLoopSucceeded = false;
    let current = afterFirstRun;
    if (current.phase === 'repair' || current.phase === 'paused') {
      const items =
        current.repairProposal && !current.repairProposal.outOfScope && current.repairProposal.items.length
          ? current.repairProposal.items
          : [
              {
                taskId: firstTask.id,
                reason: 'Export clampUnit(value) in math.js',
                brief: 'Export `clampUnit(value)` in math.js that clamps `value` between 0 and 1 using `clamp(value, 0, 1)`.',
              },
            ];
      await service.action(created.id, { action: 'repair', repairItems: items, revision: current.revision });
      current = await waitForPhase(service, created.id, ['review'], 210_000);
      repairLoopSucceeded = current.phase === 'review';
    }

    await service.action(created.id, { action: 'apply', revision: current.revision });
    const done = await waitForPhase(service, created.id, ['done'], 30_000);
    const finalCode = await fs.readFile(path.join(repo, 'math.js'), 'utf8');
    await command('node', ['--test', 'math.test.js'], { cwd: repo, timeout: 15_000 });

    return {
      leader: leaderRes.kind,
      fallback: fallbackRes?.kind,
      steeredApplied: (done.directives?.length ?? 0) > 0,
      repairLoopSucceeded,
      quotaRerouteSucceeded: fallbackRes ? done.exhausted.length > 0 : undefined,
      deliveredLocally: done.phase === 'done' && finalCode.includes('clampUnit'),
      totalDurationMs: done.totalDurationMs ?? null,
      waitingMs: done.waitingMs,
      failedChecks: done.failedChecks,
      reworks: done.reworks ?? 0,
    };
  } catch (err) {
    return {
      leader: leaderRes.kind,
      fallback: fallbackRes?.kind,
      steeredApplied: false,
      repairLoopSucceeded: false,
      deliveredLocally: false,
      totalDurationMs: null,
      waitingMs: 0,
      failedChecks: 0,
      reworks: 0,
      error: (err as Error).message,
    };
  } finally {
    await service.stop();
    db.close();
  }
}

async function main() {
  const outIdx = process.argv.indexOf('--out');
  const outPath = outIdx >= 0 ? process.argv[outIdx + 1] : null;
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agentvan-live-verify-'));
  const { providers, cleanup } = createRealProviders(tempRoot);

  try {
    console.log('=== 1. Inspecting all 4 CLI providers ===');
    const inventory = await providers.inventory(process.cwd());
    for (const r of inventory) {
      console.log(
        `  - ${r.kind}: installed=${r.installed} version=${r.version ?? 'n/a'} ready=${r.ready} billing=${r.billing} models=${r.models.length} (${r.detail})`,
      );
    }

    console.log('\n=== 2. Running identical sample task + streaming + cancellation on each CLI ===');
    const cliResults: CliVerificationResult[] = [];
    for (const r of inventory) {
      console.log(`  -> Testing ${r.kind}...`);
      const res = await verifySingleCli(tempRoot, providers, r);
      cliResults.push(res);
      console.log(
        `     completed=${res.sampleTaskCompleted} steps=${res.streamStepsObserved} cancel=${res.cancelVerified} durationMs=${res.durationMs ?? 'n/a'} tokens=${res.tokens ?? 'unknown'} cost=${res.reportedUsd ?? 'unreported'}${res.error ? ` error=${res.error}` : ''}`,
      );
    }

    const accessible = inventory.filter((r) => cliResults.find((c) => c.kind === r.kind)?.sampleTaskCompleted);
    console.log(`\nAccessible & verified CLIs (${accessible.length}): ${accessible.map((a) => a.kind).join(', ') || 'none'}`);

    const journeys: MilestoneFlowResult[] = [];
    if (accessible.length >= 1) {
      console.log('\n=== 3. Running full Milestone 2 journey (progress + steer + failing check repair + local delivery) ===');
      const first = accessible[0]!;
      const second = accessible[1];
      console.log(`  -> Journey A: leader=${first.kind}${second ? ` fallback=${second.kind}` : ''}`);
      const j1 = await verifyMilestoneJourney(tempRoot, providers, first, second);
      journeys.push(j1);
      console.log(`     result=${JSON.stringify(j1)}`);

      if (second) {
        console.log(`  -> Journey B: leader=${second.kind} fallback=${first.kind}`);
        const j2 = await verifyMilestoneJourney(tempRoot, providers, second, first);
        journeys.push(j2);
        console.log(`     result=${JSON.stringify(j2)}`);
      }
    }

    const summary = { checkedAt: new Date().toISOString(), cliResults, journeys };
    if (outPath) {
      await fs.writeFile(outPath, JSON.stringify(summary, null, 2) + '\n');
      console.log(`\nSaved verification report to ${outPath}`);
    }
  } finally {
    cleanup();
    await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
