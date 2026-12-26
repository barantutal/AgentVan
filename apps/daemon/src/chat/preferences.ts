import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  validChatToolProfile,
  validProjectMode,
  type ChatAgent,
  type ChatPreferences,
  type ChatPreferenceRequest,
  type ChatRequest,
  type ChatSummary,
  type ChatToolProfile,
  type ProjectMode,
} from '@agentvan/shared';
import type { DB } from '../db.ts';
import { defaultProjectRoot } from '../git-project.ts';
import { filesInProject } from './paths.ts';

const digest = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

export function projectIdentity(cwd: string, agent: string) {
  const stat = fs.statSync(cwd, { bigint: true });
  return digest([agent, cwd, String(stat.dev), String(stat.ino), String(stat.birthtimeNs)]);
}

export function projectScope(cwd: string, agent: ChatAgent) {
  const folderId = projectIdentity(cwd, agent);
  const root = defaultProjectRoot(cwd);
  const defaultId = root === cwd ? folderId : projectIdentity(root, agent);
  // Bind the client's snapshot to both directories without changing saved approval keys.
  const projectId = defaultId === folderId ? folderId : digest([folderId, defaultId]);
  return { folderId, defaultId, projectId, defaultScopePath: root === cwd ? undefined : root };
}

export function defaultProjectPreferences(db: DB, project: string, agent: ChatAgent): { mode?: ProjectMode; toolProfile?: ChatToolProfile } {
  const row = db.prepare<[string], { mode: string | null; tool_profile: string | null }>(
    'SELECT mode, tool_profile FROM chat_defaults WHERE project = ?',
  ).get(project);
  if (!row) return {};
  const mode = validProjectMode(agent, row.mode) ? row.mode : undefined;
  const toolProfile = agent !== 'gemini' && validChatToolProfile(row.tool_profile) ? row.tool_profile : undefined;
  return { ...(mode ? { mode } : {}), ...(toolProfile ? { toolProfile } : {}) };
}

export function defaultMode(db: DB, project: string, agent: ChatAgent) {
  return defaultProjectPreferences(db, project, agent).mode;
}

export function preferences(
  db: DB,
  { folderId, defaultId, projectId, defaultScopePath }: ReturnType<typeof projectScope>,
  cmd: ChatPreferenceRequest,
): ChatPreferences | undefined {
  if (cmd.action !== 'read') {
    if (cmd.projectId !== projectId) return;
    if (cmd.action === 'default') {
      if (cmd.mode !== null && !validProjectMode(cmd.agent, cmd.mode)) return;
      if (cmd.toolProfile !== undefined) {
        if (cmd.agent === 'gemini') {
          if (cmd.toolProfile !== null) return;
        } else if (cmd.toolProfile !== null && !validChatToolProfile(cmd.toolProfile)) {
          return;
        }
      }
      db.transaction(() => {
        const existing = db.prepare<[string], { tool_profile: string | null }>(
          'SELECT tool_profile FROM chat_defaults WHERE project = ?',
        ).get(defaultId);
        const nextMode = cmd.mode;
        const nextToolProfile = cmd.toolProfile === undefined ? (existing?.tool_profile ?? null) : cmd.toolProfile;
        if (nextMode === null && nextToolProfile === null) {
          db.prepare('DELETE FROM chat_defaults WHERE project = ?').run(defaultId);
        } else {
          db.prepare(
            'INSERT INTO chat_defaults (project, mode, tool_profile) VALUES (?, ?, ?) ON CONFLICT(project) DO UPDATE SET mode = excluded.mode, tool_profile = excluded.tool_profile',
          ).run(defaultId, nextMode, nextToolProfile);
        }
        if (defaultId !== folderId) {
          if (cmd.toolProfile !== undefined) {
            db.prepare('DELETE FROM chat_defaults WHERE project = ?').run(folderId);
          } else {
            db.prepare('UPDATE chat_defaults SET mode = NULL WHERE project = ?').run(folderId);
            db.prepare('DELETE FROM chat_defaults WHERE project = ? AND mode IS NULL AND tool_profile IS NULL').run(folderId);
          }
        }
      })();
    } else if (cmd.action === 'revoke' && typeof cmd.id === 'string') {
      db.prepare('DELETE FROM chat_rules WHERE project = ? AND id = ?').run(folderId, cmd.id);
    } else return;
  }
  const rules = db.prepare<[string], ChatPreferences['rules'][number]>(
    'SELECT id, label FROM chat_rules WHERE project = ? ORDER BY rowid DESC').all(folderId);
  const defaults = defaultProjectPreferences(db, defaultId, cmd.agent);
  return {
    projectId,
    rules,
    ...defaults,
    ...(defaultScopePath ? { defaultScopePath } : {}),
  };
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
