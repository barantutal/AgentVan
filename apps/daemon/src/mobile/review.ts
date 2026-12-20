import type { FastifyInstance, FastifyRequest } from 'fastify';
import type {
  OrchestrationRun,
  OrchestrationRunSummary,
  PhoneChanges,
  PhoneDiff,
  PhoneRun,
  PhoneRunSummary,
  PhoneStats,
} from '@agentvan/shared';
import { command } from '../orchestration/process.ts';
import type { Orchestrator } from '../orchestration/service.ts';
import { cleanEnv } from '../util.ts';
import { available, type Devices } from './devices.ts';

export type ReviewDeps = { orchestration?: Pick<Orchestrator, 'summaries' | 'get'> };

// Use the same bounded preview for live Git changes and stored orchestration patches.
// Never send encoded binary patches or silently present a partial hunk as complete.
export function preview(patch: string): PhoneDiff {
  const result: PhoneDiff = { files: [], truncated: patch.length > 96_000 };
  const lines = patch.slice(0, 96_000).split('\n');
  if (result.truncated) lines.pop();
  let current: PhoneDiff['files'][number] | undefined;
  let hunk = false;
  let count = 0;
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      if (result.files.length >= 50) {
        result.truncated = true;
        break;
      }
      const header = line.slice(11);
      // Prefer the exact matching pair when the file name itself contains " b/".
      const half = (header.length - 1) / 2;
      const file = header.slice(2, half);
      const name = header === 'a/' + file + ' b/' + file ? file : header;
      current = { name, added: 0, removed: 0, lines: [] };
      result.files.push(current);
      hunk = false;
    } else if (current && line) {
      if (line === 'GIT binary patch' || line.startsWith('Binary files ')) {
        current.lines.push('Binary content hidden');
        current = undefined;
        continue;
      }
      if (line.startsWith('@@')) hunk = true;
      if (!hunk && /^(index |--- |\+\+\+ )/.test(line)) continue;
      if (++count > 1500) {
        result.truncated = true;
        break;
      }
      if (line.length > 1000) result.truncated = true;
      current.lines.push(line.length > 1000 ? line.slice(0, 1000) + '…' : line);
      if (hunk && line.startsWith('+')) current.added++;
      if (hunk && line.startsWith('-')) current.removed++;
    }
  }
  return result;
}

async function changes(cwd: string, stats: boolean): Promise<PhoneChanges | PhoneStats> {
  const env = { ...cleanEnv(), GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' };
  const git = async (args: string[]) =>
    (
      await command(
        'git',
        [
          '--no-optional-locks',
          '-c',
          'core.hooksPath=/dev/null',
          '-c',
          'core.fsmonitor=false',
          '-c',
          'core.quotePath=false',
          ...args,
        ],
        { cwd, env, timeout: 5000 },
      )
    ).stdout;
  const [patch, untracked] = await Promise.all([
    git([
      'diff',
      ...(stats ? ['--numstat', '-z'] : []),
      '--relative',
      '--no-ext-diff',
      '--no-textconv',
      '--no-color',
      '--no-renames',
      '--src-prefix=a/',
      '--dst-prefix=b/',
      '--submodule=short',
      'HEAD',
      '--',
      '.',
    ]),
    git(['ls-files', '--others', '--exclude-standard', '-z', '--', '.']),
  ]);
  const hidden = untracked.split('\0').length - 1;
  if (!stats) return { diff: preview(patch), untracked: hidden };

  // Count the entire diff independently of preview limits. Binary files report "-" for both counts.
  const result: PhoneStats = { count: 0, added: 0, removed: 0, names: [], untracked: hidden };
  for (const line of patch.split('\0')) {
    const match = /^(\d+|-)\t(\d+|-)\t(.+)$/s.exec(line);
    if (!match) continue;
    result.count++;
    result.added += Number(match[1]) || 0;
    result.removed += Number(match[2]) || 0;
    if (result.names.length < 4) result.names.push(match[3]!);
  }
  return result;
}

function summary(run: OrchestrationRunSummary | OrchestrationRun): PhoneRunSummary {
  return {
    id: run.id,
    goal: run.goal.slice(0, 300),
    phase: run.phase,
    updatedAt: run.updatedAt,
    decision: run.pendingDecision?.title.slice(0, 160),
  };
}

function detail(run: OrchestrationRun): PhoneRun {
  const tasks = run.plan?.tasks ?? [];
  const checks = run.plan?.checks ?? [];
  // A new verification cycle can initially retain evidence from its previous candidate.
  const verified = ['triaging', 'repair', 'review', 'applying', 'done'].includes(run.phase);
  return {
    ...summary(run),
    branch: run.branch,
    leader: run.leader,
    tasks: tasks.slice(0, 50).map(({ id, brief, agent }) => ({
      id,
      agent,
      brief: brief.slice(0, 500),
      status: run.activities?.[id]?.status ?? run.work[id]?.status ?? 'queued',
    })),
    checks: checks.slice(0, 30).map((args, index) => {
      const label = JSON.stringify(args);
      const evidence = verified ? run.evidence[index] : undefined;
      return {
        command: args.join(' ').slice(0, 300),
        status: evidence?.startsWith(label + ' ✓')
          ? 'passed'
          : evidence?.startsWith(label + ' ✗')
            ? 'failed'
            : 'pending',
      };
    }),
    diff: verified && run.diff ? preview(run.diff) : undefined,
    truncated:
      tasks.length > 50 ||
      checks.length > 30 ||
      run.goal.length > 300 ||
      tasks.some((t) => t.brief.length > 500) ||
      checks.some((args) => args.join(' ').length > 300),
  };
}

export function reviewRoutes(
  api: FastifyInstance,
  deps: ReviewDeps,
  identify: (req: FastifyRequest) => ReturnType<Devices['identify']>,
) {
  type Project = { project: string };
  const projectFor = (req: FastifyRequest<{ Params: Project }>) =>
    identify(req)?.reviews?.find((p) => p.id === req.params.project && available(p));
  const missing = { error: 'Review unavailable. Check project access on desktop.' };

  api.get<{ Params: Project; Querystring: { stats?: string } }>('/review/:project/changes', async (req, reply) => {
    const project = projectFor(req);
    if (!project) return reply.code(404).send(missing);
    try {
      const result = await changes(project.path, req.query.stats === '1');
      if (!projectFor(req)) return reply.code(404).send(missing);
      return result;
    } catch {
      return reply
        .code(409)
        .send({ error: 'Cannot preview this folder. Check that Git has a commit and the changes fit on mobile.' });
    }
  });
  api.get<{ Params: Project }>('/review/:project/runs', async (req, reply) => {
    const project = projectFor(req);
    if (!project) return reply.code(404).send(missing);
    return (deps.orchestration?.summaries() ?? [])
      .filter((r) => r.cwd === project.path)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, 30)
      .map(summary);
  });
  api.get<{ Params: Project & { run: string } }>('/review/:project/runs/:run', async (req, reply) => {
    const project = projectFor(req);
    if (!project) return reply.code(404).send(missing);
    try {
      const run = deps.orchestration?.get(req.params.run);
      if (!run || run.cwd !== project.path) return reply.code(404).send(missing);
      return detail(run);
    } catch {
      return reply.code(404).send(missing);
    }
  });
}
