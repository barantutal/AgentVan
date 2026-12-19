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
import { CliProviders } from '../apps/daemon/src/orchestration/providers.ts';
import { Orchestrator } from '../apps/daemon/src/orchestration/service.ts';
import { git } from '../apps/daemon/src/orchestration/workspace.ts';
import { Settings } from '../apps/daemon/src/settings.ts';

interface BenchmarkCase {
  id: 'small-fix' | 'independent-two-modules' | 'dependent-change';
  label: string;
  goal: string;
  independentVerifyScript: string;
}

interface TrialRecord {
  taskClass: BenchmarkCase['id'];
  mode: 'single-cli' | 'orchestrator-p1' | 'orchestrator-p2';
  cli: string;
  model: string;
  accepted: boolean;
  wallDurationMs: number;
  planningDurationMs: number;
  workerDurationMs: number;
  waitingMs: number;
  plannedTasks: number;
  failedChecks: number;
  reworks: number;
  tokens: number | null;
  reportedUsd: number | null;
  error?: string;
}

const CASES: BenchmarkCase[] = [
  {
    id: 'small-fix',
    label: 'Small single-file fix',
    goal: 'Fix slugify(input) in src/slug.js so leading and trailing hyphens are stripped and consecutive spaces/punctuation collapse to a single hyphen. Keep existing exports intact and verify with node --test.',
    independentVerifyScript: `
      import assert from 'node:assert/strict';
      import { slugify } from './src/slug.js';
      assert.equal(slugify('  ---Hello,   World!---  '), 'hello-world');
      assert.equal(slugify('Already-Clean'), 'already-clean');
      assert.equal(slugify('---'), '');
    `,
  },
  {
    id: 'independent-two-modules',
    label: 'Two independent modules',
    goal: [
      'Implement two independent modules with unit tests (they share no files):',
      '1) In src/slug.js (and tests/slug.test.js): add `slugifyTr(text, maxLen = 60)` that folds Turkish characters (ş->s, ı->i, İ->i, ğ->g, ü->u, ö->o, ç->c), collapses non-alphanumerics to `-`, strips edge hyphens, and truncates to `maxLen` without leaving a trailing hyphen.',
      '2) In src/currency.js (and tests/currency.test.js): add `formatAccounting(cents, currency = "USD")` returning `"$1,234.56"` for `123456` and `"($1,234.56)"` for `-123456` (supporting USD->"$", EUR->"€", TRY->"₺"), plus `allocateCents(totalCents, ratios)` that splits integer cents proportionally without losing remainder cents.',
      'Run `node --test` as the acceptance check.',
    ].join('\n'),
    independentVerifyScript: `
      import assert from 'node:assert/strict';
      import { slugifyTr } from './src/slug.js';
      import { formatAccounting, allocateCents } from './src/currency.js';
      assert.equal(slugifyTr('İkinci Kilometre Taşı: Güvenilir Kullanım!', 22), 'ikinci-kilometre-tasi');
      assert.equal(formatAccounting(123456, 'USD'), '$1,234.56');
      assert.equal(formatAccounting(-98765, 'TRY'), '(₺987.65)');
      assert.deepEqual(allocateCents(100, [1, 1, 1]), [34, 33, 33]);
    `,
  },
  {
    id: 'dependent-change',
    label: 'Dependent cross-module change',
    goal: [
      'Make a two-layer dependent update and verify with `node --test`:',
      '1) Upstream in src/invoice.js: extend `calculateInvoice(items, discountCents = 0)` where each item is `{ title, unitCents, qty, taxBps }` (basis points, e.g. 2000 = 20%). Compute `subtotalCents`, apply `discountCents` capped at `subtotalCents`, compute proportional `taxCents` rounded to nearest integer on discounted line amounts, and return `{ lines, subtotalCents, discountCents: appliedDiscount, taxCents, totalCents }`.',
      '2) Downstream in src/report.js (which imports calculateInvoice from ./invoice.js) and tests/invoice-report.test.js: update `renderInvoiceSummary(items, discountCents)` so it returns a multi-line string containing `Subtotal: <cents>`, `Discount: <cents>`, `Tax: <cents>`, and `Total: <cents>` matching calculateInvoice.',
    ].join('\n'),
    independentVerifyScript: `
      import assert from 'node:assert/strict';
      import { calculateInvoice } from './src/invoice.js';
      import { renderInvoiceSummary } from './src/report.js';
      const items = [
        { title: 'Pro Plan', unitCents: 10000, qty: 2, taxBps: 2000 },
        { title: 'Addon', unitCents: 5000, qty: 1, taxBps: 1000 },
      ];
      const inv = calculateInvoice(items, 5000);
      assert.equal(inv.subtotalCents, 25000);
      assert.equal(inv.discountCents, 5000);
      assert.equal(inv.taxCents, 3600);
      assert.equal(inv.totalCents, 23600);
      const summary = renderInvoiceSummary(items, 5000);
      assert.match(summary, /Subtotal:\\s*25000/);
      assert.match(summary, /Discount:\\s*5000/);
      assert.match(summary, /Tax:\\s*3600/);
      assert.match(summary, /Total:\\s*23600/);
    `,
  },
];

async function seedBaselineRepo(dir: string) {
  await fs.mkdir(path.join(dir, 'src'), { recursive: true });
  await fs.mkdir(path.join(dir, 'tests'), { recursive: true });
  await git(dir, ['init', '-b', 'main']);
  await fs.writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'bench-fixture', version: '1.0.0', type: 'module', scripts: { test: 'node --test' } }, null, 2) + '\n',
  );
  await fs.writeFile(
    path.join(dir, 'src', 'slug.js'),
    `export function slugify(input) {\n  // Bug: leaves leading/trailing hyphens intact\n  return String(input).toLowerCase().replace(/[^a-z0-9]+/g, '-');\n}\n`,
  );
  await fs.writeFile(
    path.join(dir, 'src', 'currency.js'),
    `export function formatSimpleCents(cents) {\n  return (cents / 100).toFixed(2);\n}\n`,
  );
  await fs.writeFile(
    path.join(dir, 'src', 'invoice.js'),
    `export function calculateInvoice(items) {\n  const subtotalCents = items.reduce((s, i) => s + i.unitCents * i.qty, 0);\n  return { lines: items, subtotalCents, totalCents: subtotalCents };\n}\n`,
  );
  await fs.writeFile(
    path.join(dir, 'src', 'report.js'),
    `import { calculateInvoice } from './invoice.js';\n\nexport function renderInvoiceSummary(items) {\n  const inv = calculateInvoice(items);\n  return \`Subtotal: \${inv.subtotalCents}\\nTotal: \${inv.totalCents}\`;\n}\n`,
  );
  await fs.writeFile(
    path.join(dir, 'tests', 'baseline.test.js'),
    `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { formatSimpleCents } from '../src/currency.js';\n\ntest('baseline currency helper', () => {\n  assert.equal(formatSimpleCents(250), '2.50');\n});\n`,
  );
  await git(dir, ['add', '.']);
  await git(dir, ['commit', '-m', 'Baseline multi-module repo']);
}

function createProviders(tempHome: string): { providers: CliProviders; cleanup: () => void } {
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
    // ignore
  }
  const claude = createClaudeCodeAdapter({
    projectsDir: path.join(os.homedir(), '.claude', 'projects'),
    pluginDir: path.join(tempHome, 'plugin'),
    mcpConfigPath: path.join(tempHome, 'mcp.json'),
    backupDir: path.join(tempHome, 'backups'),
  });
  const codex = createCodexAdapter({ port: 4777 });
  const gemini = createGeminiAdapter({ port: 4777, settingsDir: tempHome, getApiKey: realGeminiKey });
  const antigravity = createAntigravityAdapter({ port: 4777, pluginDir: path.join(tempHome, 'agy-plugin') });
  void gemini.install({ port: 4777, pluginDir: path.join(tempHome, 'plugin'), mcpConfigPath: path.join(tempHome, 'mcp.json') });
  const adapters = new Map<string, AgentAdapter>([
    ['codex', codex],
    ['claude-code', claude],
    ['gemini', gemini],
    ['antigravity', antigravity],
  ]);
  return { providers: new CliProviders(adapters, (cwd) => realGeminiKey(cwd)), cleanup: () => realDb?.close() };
}

function pickModel(res: OrchestrationResource): string {
  if (res.kind === 'claude-code') return res.models.find((m) => m.value.includes('sonnet'))?.value ?? '';
  if (res.kind === 'gemini') return res.models.find((m) => m.value.includes('2.5-flash') && !m.value.includes('lite'))?.value ?? res.models[0]?.value ?? '';
  if (res.kind === 'antigravity') return res.models.find((m) => m.value.includes('flash'))?.value ?? res.models[0]?.value ?? '';
  return '';
}

async function runIndependentCheck(repo: string, script: string): Promise<boolean> {
  const verifyFile = path.join(repo, '__independent_verify__.mjs');
  await fs.writeFile(verifyFile, script);
  try {
    await command('node', [verifyFile], { cwd: repo, timeout: 15_000 });
    await command('node', ['--test'], { cwd: repo, timeout: 15_000 });
    return true;
  } catch {
    return false;
  } finally {
    await fs.rm(verifyFile, { force: true }).catch(() => {});
  }
}

async function waitRun(service: Orchestrator, id: string, targets: OrchestrationRun['phase'][], timeoutMs = 240_000): Promise<OrchestrationRun> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = service.get(id);
    if (targets.includes(r.phase)) return r;
    if (r.phase === 'paused' && !targets.includes('paused')) throw new Error(r.error || 'Run paused');
    await sleep(200);
  }
  throw new Error('Timed out waiting for ' + targets.join('/'));
}

async function runSingleCliTrial(
  baselineDir: string,
  workRoot: string,
  providers: CliProviders,
  res: OrchestrationResource,
  bench: BenchmarkCase,
): Promise<TrialRecord> {
  const repo = path.join(workRoot, `single-${bench.id}-${Date.now()}`);
  await git(workRoot, ['clone', '--local', baselineDir, repo]);
  const model = pickModel(res);
  const start = Date.now();
  try {
    const turnRes = await providers.turn({
      kind: res.kind,
      model,
      effort: '',
      cwd: repo,
      project: repo,
      prompt: bench.goal,
      readOnly: false,
      paid: true,
      signal: new AbortController().signal,
      timeoutMs: 240_000,
    });
    const wallDurationMs = Date.now() - start;
    const accepted = await runIndependentCheck(repo, bench.independentVerifyScript);
    return {
      taskClass: bench.id,
      mode: 'single-cli',
      cli: res.kind,
      model: model || 'default',
      accepted,
      wallDurationMs,
      planningDurationMs: 0,
      workerDurationMs: turnRes.usage.durationMs,
      waitingMs: 0,
      plannedTasks: 1,
      failedChecks: accepted ? 0 : 1,
      reworks: 0,
      tokens: turnRes.usage.tokens,
      reportedUsd: turnRes.usage.reportedUsd,
    };
  } catch (err) {
    return {
      taskClass: bench.id,
      mode: 'single-cli',
      cli: res.kind,
      model: model || 'default',
      accepted: false,
      wallDurationMs: Date.now() - start,
      planningDurationMs: 0,
      workerDurationMs: 0,
      waitingMs: 0,
      plannedTasks: 1,
      failedChecks: 1,
      reworks: 0,
      tokens: null,
      reportedUsd: null,
      error: (err as Error).message,
    };
  }
}

async function runOrchestratorTrial(
  baselineDir: string,
  workRoot: string,
  providers: CliProviders,
  res: OrchestrationResource,
  bench: BenchmarkCase,
  parallel: 1 | 2,
): Promise<TrialRecord> {
  const mode = parallel === 1 ? 'orchestrator-p1' : 'orchestrator-p2';
  const repo = path.join(workRoot, `${mode}-${bench.id}-${Date.now()}`);
  await git(workRoot, ['clone', '--local', baselineDir, repo]);
  const db = openDb(':memory:');
  const service = new Orchestrator(db, path.join(workRoot, `home-${mode}-${bench.id}-${Date.now()}`), providers);
  const model = pickModel(res);
  const start = Date.now();
  try {
    const created = await service.create({
      cwd: repo,
      goal: bench.goal,
      leader: res.kind,
      model,
      allowed: [res.kind],
      paid: true,
      parallel,
      includeLocal: false,
      maxTaskDurationSec: 240,
      maxRetries: 2,
    });
    let current = await waitRun(service, created.id, ['plan'], 180_000);
    const plannedTasks = current.plan?.tasks.length ?? 0;
    await service.action(created.id, { action: 'approve', revision: current.revision });
    current = await waitRun(service, created.id, ['review', 'repair'], 240_000);
    if (current.phase === 'repair') {
      if (current.repairProposal?.items.length) {
        await service.action(created.id, { action: 'repair', revision: current.revision });
        current = await waitRun(service, created.id, ['review'], 240_000);
      } else {
        await service.action(created.id, { action: 'plan', revision: current.revision });
        current = await waitRun(service, created.id, ['plan'], 180_000);
        await service.action(created.id, { action: 'approve', revision: current.revision });
        current = await waitRun(service, created.id, ['review'], 240_000);
      }
    }
    await service.action(created.id, { action: 'apply', revision: current.revision });
    const done = await waitRun(service, created.id, ['done'], 30_000);
    const wallDurationMs = Date.now() - start;
    const accepted = await runIndependentCheck(repo, bench.independentVerifyScript);
    const planningDurationMs = done.usage.filter((u) => u.phase === 'planning' || u.task === 'planning').reduce((s, u) => s + u.durationMs, 0);
    const workerDurationMs = Math.max(0, wallDurationMs - planningDurationMs - done.waitingMs);
    const knownTokens = done.usage.filter((u) => typeof u.tokens === 'number');
    const knownCost = done.usage.filter((u) => typeof u.reportedUsd === 'number');

    return {
      taskClass: bench.id,
      mode,
      cli: res.kind,
      model: model || 'default',
      accepted,
      wallDurationMs,
      planningDurationMs,
      workerDurationMs,
      waitingMs: done.waitingMs,
      plannedTasks,
      failedChecks: done.failedChecks,
      reworks: done.reworks ?? 0,
      tokens: knownTokens.length ? knownTokens.reduce((s, u) => s + (u.tokens ?? 0), 0) : null,
      reportedUsd: knownCost.length ? knownCost.reduce((s, u) => s + (u.reportedUsd ?? 0), 0) : null,
    };
  } catch (err) {
    return {
      taskClass: bench.id,
      mode,
      cli: res.kind,
      model: model || 'default',
      accepted: false,
      wallDurationMs: Date.now() - start,
      planningDurationMs: 0,
      workerDurationMs: 0,
      waitingMs: 0,
      plannedTasks: 0,
      failedChecks: 1,
      reworks: 0,
      tokens: null,
      reportedUsd: null,
      error: (err as Error).message,
    };
  } finally {
    await service.stop();
    db.close();
  }
}

async function main() {
  const cliFlagIdx = process.argv.indexOf('--cli');
  const preferredCli = cliFlagIdx >= 0 ? process.argv[cliFlagIdx + 1] : null;
  const outIdx = process.argv.indexOf('--out');
  const outPath = outIdx >= 0 ? process.argv[outIdx + 1] : null;

  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agentvan-bench-'));
  const { providers, cleanup } = createProviders(tempRoot);
  try {
    const baseline = path.join(tempRoot, 'baseline');
    await seedBaselineRepo(baseline);
    const inventory = await providers.inventory(baseline);
    const ready = inventory.filter((r) => r.ready);
    if (!ready.length) throw new Error('No ready CLI providers available for benchmarking.');
    const target = (preferredCli ? ready.find((r) => r.kind === preferredCli) : undefined) ?? ready[0]!;

    console.log(`Benchmarking on real CLI: ${target.kind} (${pickModel(target) || 'default'})`);
    const records: TrialRecord[] = [];
    for (const bench of CASES) {
      console.log(`\n=== Case: ${bench.label} (${bench.id}) ===`);
      const single = await runSingleCliTrial(baseline, tempRoot, providers, target, bench);
      records.push(single);
      console.log(`  single-cli      -> accepted=${single.accepted} wall=${(single.wallDurationMs / 1000).toFixed(1)}s tokens=${single.tokens ?? 'unknown'} cost=${single.reportedUsd ?? 'unreported'}`);

      const p1 = await runOrchestratorTrial(baseline, tempRoot, providers, target, bench, 1);
      records.push(p1);
      console.log(`  orchestrator-p1 -> accepted=${p1.accepted} tasks=${p1.plannedTasks} wall=${(p1.wallDurationMs / 1000).toFixed(1)}s (plan=${(p1.planningDurationMs / 1000).toFixed(1)}s) tokens=${p1.tokens ?? 'unknown'} reworks=${p1.reworks}`);

      const p2 = await runOrchestratorTrial(baseline, tempRoot, providers, target, bench, 2);
      records.push(p2);
      console.log(`  orchestrator-p2 -> accepted=${p2.accepted} tasks=${p2.plannedTasks} wall=${(p2.wallDurationMs / 1000).toFixed(1)}s (plan=${(p2.planningDurationMs / 1000).toFixed(1)}s) tokens=${p2.tokens ?? 'unknown'} reworks=${p2.reworks}`);
    }

    console.log('\n=== Summary Table ===');
    console.log('| Task class | Mode | Accepted | Tasks | Wall (s) | Plan (s) | Tokens | Cost | Failed checks | Reworks |');
    console.log('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const r of records) {
      console.log(
        `| ${r.taskClass} | ${r.mode} | ${r.accepted ? 'yes' : 'no'} | ${r.plannedTasks} | ${(r.wallDurationMs / 1000).toFixed(1)} | ${(r.planningDurationMs / 1000).toFixed(1)} | ${r.tokens ?? 'unknown'} | ${r.reportedUsd === null ? 'unreported' : '$' + r.reportedUsd.toFixed(4)} | ${r.failedChecks} | ${r.reworks} |`,
      );
    }

    if (outPath) {
      await fs.writeFile(outPath, JSON.stringify({ runAt: new Date().toISOString(), cli: target.kind, records }, null, 2) + '\n');
      console.log(`\nSaved benchmark report to ${outPath}`);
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
