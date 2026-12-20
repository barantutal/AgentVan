import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { LAUNCH_AGENTS, type LaunchAgent, type PhoneTaskOptions } from '@agentvan/shared';
import type { AgentAdapter } from '../adapters/types.ts';
import type { TerminalManager } from '../terminals.ts';
import { available, type Devices } from './devices.ts';

export type TaskDeps = {
  adapters?: ReadonlyMap<string, Pick<AgentAdapter, 'detect'>>;
  terminals?: Partial<Pick<TerminalManager, 'create'>>;
};

function promptText(raw: unknown) {
  if (typeof raw !== 'string' || raw.length > 4000) return;
  const text = raw.replace(/\r\n/g, '\n').trim();
  if (!text || /^[!/?#\\-]/.test(text.normalize('NFKC'))) return;
  if (/[\x00-\x09\x0b-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(text)) return;
  return text;
}

export function taskRoutes(
  api: FastifyInstance,
  deps: TaskDeps,
  identify: (req: FastifyRequest) => ReturnType<Devices['identify']>,
) {
  // One form per device. A retry after a lost response must never open another tab.
  const forms = new Map<string, { ticket: string; expires: number; agents: LaunchAgent[] }>();
  async function installed(agent: LaunchAgent) {
    try {
      return !!(await deps.adapters?.get(agent)?.detect())?.installed;
    } catch {
      return false;
    }
  }

  api.get('/tasks/options', async (req): Promise<PhoneTaskOptions> => {
    const device = identify(req)!;
    const candidates = device.projects?.length && deps.terminals?.create ? LAUNCH_AGENTS : [];
    const detected = await Promise.all(candidates.map(installed));
    const agents = candidates.filter((_, i) => detected[i]);
    const grants = identify(req)?.projects?.filter(available) ?? [];
    const projects = grants.map(({ id, path: cwd }) => {
      const name = path.basename(cwd) || cwd;
      const duplicate = grants.some((g) => g.id !== id && path.basename(g.path) === name);
      if (!duplicate) return { id, name };
      const label = path.basename(path.dirname(cwd)) + '/' + name;
      const ambiguous = grants.some((g) => g.id !== id && g.path.endsWith('/' + label));
      return { id, name: ambiguous ? label + ' · ' + id.slice(0, 6) : label };
    });
    const ticket = randomUUID();
    for (const [id, form] of forms) if (form.expires <= Date.now()) forms.delete(id);
    if (projects.length && agents.length) forms.set(device.id, { ticket, agents, expires: Date.now() + 30 * 60_000 });
    return { projects, agents, ticket };
  });

  api.post<{ Body: { ticket: string; project: string; agent: LaunchAgent; prompt: unknown } }>(
    '/tasks',
    { bodyLimit: 24576 },
    async (req, reply) => {
      const { ticket, project, agent, prompt } = req.body ?? {};
      const device = identify(req)!;
      const grant = device.projects?.find((p) => p.id === project);
      const authorized = () =>
        !reply.raw.destroyed && !!grant && !!identify(req)?.projects?.some((p) => p.id === grant.id && available(p));
      if (!grant || !authorized() || !deps.terminals?.create)
        return reply.code(403).send({ error: 'Project unavailable. Check this phone’s access on desktop.' });
      const form = forms.get(device.id);
      if (!form || form.ticket !== ticket || form.expires <= Date.now())
        return reply
          .code(409)
          .send({ error: 'Form expired or already submitted. Check your sessions before retrying.' });
      const text = promptText(prompt);
      if (
        !form.agents.includes(agent) ||
        Object.keys(req.body).some((k) => !['ticket', 'project', 'agent', 'prompt'].includes(k))
      )
        return reply.code(400).send({ error: 'Choose an installed agent and an allowed project.' });
      if (!text)
        return reply
          .code(400)
          .send({ error: 'Enter up to 4,000 characters of plain text. CLI commands are disabled.' });

      forms.delete(device.id);
      try {
        // TerminalManager detects the other three CLIs before opening their tabs.
        if (agent === 'claude-code' && (!(await installed(agent)) || !authorized()))
          return reply.code(409).send({ error: 'Agent or project unavailable. Refresh your choices.' });
        const { terminal } = await deps.terminals.create(
          {
            cwd: grant.path,
            agentKind: agent,
            prompt: text,
            permissionMode: agent === 'codex' ? 'acceptEdits' : 'manual',
          },
          authorized,
        );
        return { terminalId: terminal.id };
      } catch {
        return reply
          .code(409)
          .send({ error: 'Could not confirm the launch. Check AgentVan on desktop before retrying.' });
      }
    },
  );
}
