import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ChatAgent, ChatPreferences, ChatPreferenceRequest, ChatRequest, ChatSummary, ProjectMode } from '@agentvan/shared';
import type { DB } from '../db.ts';
import { filesInProject } from './paths.ts';

const digest = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

export function projectIdentity(cwd: string, agent: string) {
  const stat = fs.statSync(cwd, { bigint: true });
  return digest([agent, cwd, String(stat.dev), String(stat.ino), String(stat.birthtimeNs)]);
}

function validMode(agent: ChatAgent, value: unknown): value is ProjectMode {
  if (agent === 'gemini') return value === 'deny-edits';
  return value === 'ask' || value === 'deny-edits' || value === 'accept-edits' || value === 'auto' ||
    (agent === 'claude-code' && value === 'plan') ||
    ((agent === 'codex' || agent === 'antigravity') && value === 'supervised');
}

export function defaultMode(db: DB, project: string, agent: ChatAgent) {
  const mode = db.prepare<[string], string>('SELECT mode FROM chat_defaults WHERE project = ?').pluck().get(project);
  return validMode(agent, mode) ? mode : undefined;
}

export function preferences(db: DB, projectId: string, cmd: ChatPreferenceRequest): ChatPreferences | undefined {
  if (cmd.action !== 'read') {
    if (cmd.projectId !== projectId) return;
    if (cmd.action === 'default') {
      if (cmd.mode === null) db.prepare('DELETE FROM chat_defaults WHERE project = ?').run(projectId);
      else if (validMode(cmd.agent, cmd.mode)) {
        db.prepare('INSERT INTO chat_defaults VALUES (?, ?) ON CONFLICT(project) DO UPDATE SET mode = excluded.mode')
          .run(projectId, cmd.mode);
      } else return;
    } else if (cmd.action === 'revoke' && typeof cmd.id === 'string') {
      db.prepare('DELETE FROM chat_rules WHERE project = ? AND id = ?').run(projectId, cmd.id);
    } else return;
  }
  const rules = db.prepare<[string], ChatPreferences['rules'][number]>(
    'SELECT id, label FROM chat_rules WHERE project = ? ORDER BY rowid DESC').all(projectId);
  return { projectId, rules, mode: defaultMode(db, projectId, cmd.agent) };
}

// Match the original request, never a client-supplied path, command, prefix or rule.
export function projectRule(chat: ChatSummary, project: string | undefined, request: ChatRequest) {
  if (!project || chat.permission === 'deny-edits' || chat.permission === 'plan' || chat.permission === 'full' || chat.permission === 'auto') return;
  const { cwd, agent } = chat;
  try {
    if (fs.realpathSync(cwd) !== cwd || projectIdentity(cwd, agent) !== project) return;
    if (request.tool === 'Command') {
      const { command, network, environment, reason } = request;
      if ((agent !== 'codex' && agent !== 'antigravity') || chat.permission === 'ask' || network || request.cwd !== cwd) return;
      // Keep shell expansion, pipelines and arbitrary arguments out of saved approvals.
      const literal = command.match(/^(?:\/(?:bin|usr\/bin)\/(?:zsh|bash|sh) -lc '([^']+)')$/)?.[1] ?? command;
      if (!/^(?:(?:npm|pnpm|yarn|bun) (?:run )?(?:test|check|lint|typecheck|build)|git (?:status|diff|log|branch)(?: --(?:short|stat|oneline|show-current))?)$/.test(literal)) return;
      return { project, fingerprint: digest(['Command', command, environment, reason]), label: 'Run · ' + command };
    }
    if (request.tool !== 'Edit' && request.tool !== 'Patch') return;
    const change = request.tool === 'Patch' ? request.changes[0] : undefined;
    if (request.tool === 'Patch' && (request.changes.length !== 1 || change?.kind !== 'update' || change.moveTo !== undefined)) return;
    if (!filesInProject(cwd, request)) return;
    const file = path.resolve(cwd, request.tool === 'Patch' ? change!.path : request.path);
    if (!fs.lstatSync(file).isFile() || /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(file)) return;
    return { project, fingerprint: digest([request.tool, file]), label: 'Edit · ' + path.relative(cwd, file) };
  } catch { return; }
}

type Rule = NonNullable<ReturnType<typeof projectRule>>;

export function remembered(db: DB, rule: Rule) {
  return !!db.prepare('SELECT 1 FROM chat_rules WHERE project = ? AND fingerprint = ?').get(rule.project, rule.fingerprint);
}

export function remember(db: DB, rule: Rule) {
  db.prepare('INSERT INTO chat_rules VALUES (?, ?, ?, ?) ON CONFLICT(project, fingerprint) DO NOTHING')
    .run(randomUUID(), rule.project, rule.fingerprint, rule.label);
}
