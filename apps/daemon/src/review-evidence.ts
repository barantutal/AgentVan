import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fold, type AgentVanMemoryDTO } from '@agentvan/shared';
import type { AgentAdapter } from './adapters/types.ts';
import { searchMemories, type MemoryStore } from './memory-store.ts';
import type { Store } from './store.ts';
import { maskSecrets } from './summarizer.ts';
import { cleanEnv } from './util.ts';

const exec = promisify(execFile);
export interface Evidence {
  user?: string;
  code?: string;
  active?: string;
  active2?: string;
}
export interface Context {
  evidence: Evidence;
  dependencies: Record<string, string | null>;
  revision?: string;
}

const terms = (text: string) => [...new Set(fold(text).match(/[a-z0-9_]{5,}/g))].slice(0, 18);
const normalize = (s: string) => fold(s).replace(/\s+/g, ' ').trim();
const safe = (s: string) => maskSecrets(s).text;

export function userEvidence(record: AgentVanMemoryDTO, messages: string[]): string | undefined {
  const quoted = record.proposal?.evidence.find(e => e.sessionId === record.originSessionId)?.quote;
  const keywords = terms(record.name + ' ' + record.description + ' ' + record.body);
  let best = 1;
  let result: string | undefined;
  for (const message of messages) {
    const text = normalize(message);
    const quote = quoted && normalize(quoted);
    if (quote && quote.length <= 300 && text.includes(quote)) {
      const i = text.indexOf(quote);
      return safe(message.replace(/\s+/g, ' ').trim().slice(Math.max(0, i - 160), i + quote.length + 160));
    }
    const hits = keywords.filter(word => text.includes(word));
    if (hits.length > best) {
      best = hits.length;
      const i = text.indexOf(hits[0]!);
      result = safe(message.replace(/\s+/g, ' ').trim().slice(Math.max(0, i - 200), i + 500));
    }
  }
  return result;
}

export function readUserTurns(store: Store, adapters: Map<string, AgentAdapter>, memory: MemoryStore) {
  return async (record: AgentVanMemoryDTO) => {
    const session = record.originSessionId && store.getSession(record.originSessionId);
    if (!session || !session.transcriptPath || session.agentKind !== record.originAgent || record.scope === 'global') return [];
    const cwd = session.summary?.cwd ?? session.projectCwd ?? session.cwd;
    const adapter = adapters.get(session.agentKind);
    if (!adapter || !cwd || await memory.findProject(cwd) !== record.scope) return [];
    const { items } = await adapter.readItems(session.transcriptPath, { limit: 1_000_000 });
    return items.flatMap(item => item.kind === 'user' ? [item.text] : []);
  };
}

async function git(cwd: string, args: string[]) {
  const env = cleanEnv();
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
  const result = await exec('git', ['--no-pager', ...args], { cwd, env, timeout: 8000, maxBuffer: 2_000_000 });
  return result.stdout.trim();
}

export async function revision(root: string | undefined) {
  if (!root) return undefined;
  try {
    if (await git(root, ['rev-parse', '--show-prefix'])) return undefined;
    return await git(root, ['rev-parse', '--verify', 'HEAD']);
  } catch { return undefined; }
}

/** Search a committed tree, never untracked files, symlink targets or a model-supplied path. */
async function codeEvidence(record: AgentVanMemoryDTO, root: string, rev: string) {
  const keywords = terms(record.name + ' ' + record.description + ' ' + record.body)
    .filter(t => !['always', 'should', 'project', 'using', 'before', 'after'].includes(t))
    .sort((a, b) => b.length - a.length).slice(0, 4);
  if (!keywords.length) return undefined;
  const extensions = ['ts', 'tsx', 'js', 'jsx', 'mjs', 'py', 'go', 'rs', 'java', 'kt', 'swift', 'rb', 'php', 'cs', 'cpp', 'c', 'h', 'md', 'vue'];
  try {
    const matches = await git(root, ['grep', '-I', '-n', '-i', '-F', '--no-textconv', '--max-count=3',
      ...keywords.flatMap(k => ['-e', k]), rev, '--', ...extensions.map(ext => '*.' + ext),
      ':(exclude)**/vendor/**', ':(exclude)**/node_modules/**', ':(exclude)**/dist/**']);
    return safe(matches.split('\n').filter(line => !/secret|credential|password|private.key|token/i.test(line))
      .map(line => ({ line, score: keywords.filter(k => fold(line).includes(k)).length }))
      .sort((a, b) => b.score - a.score).map(m => m.line)
      .slice(0, 6).map(line => line.slice(rev.length + 1, rev.length + 241)).join('\n')) || undefined;
  } catch { return undefined; }
}

export async function contextFor(
  memory: MemoryStore, record: AgentVanMemoryDTO, active: AgentVanMemoryDTO[], messages: string[], root?: string,
): Promise<Context> {
  const evidence: Evidence = {};
  const dependencies: Context['dependencies'] = {};
  const user = userEvidence(record, messages);
  if (user) evidence.user = user;
  const rev = await revision(root);
  if (root && rev) {
    const lines = await codeEvidence(record, root, rev);
    if (lines) evidence.code = rev.slice(0, 10) + '\n' + lines;
  }
  const pool = active.filter(r => r.scope === record.scope || r.scope === 'global');
  const current = pool.find(r => r.scope === record.scope && r.name === record.name);
  const related = searchMemories(pool.filter(r => r !== current), terms(record.name + ' ' + record.description).join(' '), { limit: 2 });
  if (current) related.unshift(current);
  for (const [i, r] of related.slice(0, 2).entries()) {
    const id = i === 0 ? 'active' : 'active2';
    const source = memory.reviewSource(r.id);
    if (source === null || memory.get(r.id)?.body !== r.body) continue;
    evidence[id] = safe(r.id + ' — ' + r.description + '\n' + r.body).slice(0, 1400);
    dependencies[r.id] = source;
  }
  return { evidence, dependencies, revision: rev };
}
