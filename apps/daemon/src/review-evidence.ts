import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fold, type AgentVanMemoryDTO, type TranscriptItem } from '@agentvan/shared';
import type { AgentAdapter } from './adapters/types.ts';
import { searchMemories, type MemoryStore } from './memory-store.ts';
import type { ConversationTurn, SearchIndex } from './search.ts';
import type { Store } from './store.ts';
import { maskSecrets } from './summarizer.ts';
import { cleanEnv } from './util.ts';

const exec = promisify(execFile);

export type { ConversationTurn };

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

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'this', 'that', 'from', 'have', 'has', 'are', 'was', 'were', 'will',
  'not', 'but', 'you', 'your', 'use', 'using', 'used', 'always', 'never', 'should', 'would', 'could',
  'project', 'before', 'after', 'when', 'where', 'what', 'why', 'how', 'apply', 'user', 'about',
  'into', 'also', 'only', 'just', 'then', 'than', 'more', 'some', 'any', 'all', 'can', 'does',
  'bir', 'icin', 'olan', 'olarak', 'daha', 'gibi', 'kadar', 'sonra', 'once', 'bunu', 'bunun', 'degil',
  'ama', 'veya', 'ile', 'var', 'yok', 'evet', 'hayir', 'tamam', 'olsun', 'yap', 'neden', 'nasil',
]);

const SOFT_ENDINGS: Record<string, string> = { p: 'b', t: 'd', k: 'g' };

export function evidenceTerms(text: string): string[] {
  const words = fold(text).match(/[a-z0-9_]{3,}/g) ?? [];
  return [...new Set(words.filter(w => !STOP_WORDS.has(w)))]
    .sort((a, b) => b.length - a.length)
    .slice(0, 20);
}

const normalize = (s: string) => fold(s).replace(/\s+/g, ' ').trim();
const compact = (s: string) => s.replace(/\s+/g, ' ').trim();
const safe = (s: string) => maskSecrets(s).text;

function termIndex(foldedText: string, term: string): number {
  const exact = foldedText.indexOf(term);
  if (exact !== -1) return exact;
  if (term.length >= 6) {
    const stem = foldedText.indexOf(term.slice(0, 5));
    if (stem !== -1) return stem;
  }
  if (term.length >= 5) {
    const soft = SOFT_ENDINGS[term.at(-1)!];
    if (soft) return foldedText.indexOf(term.slice(0, -1) + soft);
  }
  return -1;
}

function hitIndices(foldedText: string, keywords: string[]): number[] {
  const hits: number[] = [];
  for (const word of keywords) {
    const idx = termIndex(foldedText, word);
    if (idx !== -1) hits.push(idx);
  }
  return hits;
}

function sliceAround(raw: string, center: number, before: number, after: number): string {
  const text = compact(raw);
  const start = Math.max(0, center - before);
  const end = Math.min(text.length, center + after);
  const snippet = text.slice(start, end);
  return `${start > 0 ? '…' : ''}${snippet}${end < text.length ? '…' : ''}`;
}

function formatAssistantExcerpt(assistant: string, keywords: string[]): string {
  const text = compact(assistant);
  const folded = normalize(text);
  const hits = hitIndices(folded, keywords);
  if (hits.length) return sliceAround(text, hits[0]!, 140, 220);
  // Questions usually appear at the end of an assistant turn.
  return text.length > 340 ? '…' + text.slice(-340) : text;
}

/** Pairs each user reply with the immediately preceding assistant message (or question tool). */
export function extractConversationTurns(items: TranscriptItem[], sessionId?: string): ConversationTurn[] {
  const turns: ConversationTurn[] = [];
  let lastAssistant: string | undefined;
  for (const item of items) {
    if (item.kind === 'assistant' && item.text.trim()) {
      lastAssistant = item.text;
    } else if (item.kind === 'tool' && /question|ask/i.test(item.name) && item.summary?.trim()) {
      lastAssistant = lastAssistant ? `${lastAssistant}\n${item.summary}` : item.summary;
    } else if (item.kind === 'user' && item.text.trim()) {
      turns.push({
        user: item.text,
        ...(lastAssistant ? { assistant: lastAssistant } : {}),
        ...(sessionId ? { sessionId } : {}),
      });
      lastAssistant = undefined;
    }
  }
  return turns;
}

export function userEvidence(
  record: AgentVanMemoryDTO,
  rawTurns: ReadonlyArray<string | ConversationTurn>,
): string | undefined {
  const turns: ConversationTurn[] = rawTurns.map(t => (typeof t === 'string' ? { user: t } : t));
  const quoted =
    record.proposal?.evidence.find(e => e.sessionId === record.originSessionId)?.quote ??
    record.proposal?.evidence[0]?.quote;
  const quote = quoted && normalize(quoted);
  const keywords = evidenceTerms(record.name + ' ' + record.description + ' ' + record.body);

  // 1. Prefer an exact match on a stored quote. Very short quotes (< 8 chars, e.g. "var" / "yes")
  //    require surrounding assistant or user keyword support so unrelated short replies don't match.
  if (quote && quote.length <= 300) {
    for (const turn of turns) {
      const userText = normalize(turn.user);
      const i = userText.indexOf(quote);
      if (i === -1) continue;
      const userHits = hitIndices(userText, keywords).length;
      const assistantHits = turn.assistant ? hitIndices(normalize(turn.assistant), keywords).length : 0;
      if (quote.length < 8 && assistantHits === 0 && userHits < 2) continue;
      const userSnippet = compact(turn.user).slice(Math.max(0, i - 160), i + quote.length + 160);
      if (turn.assistant && (compact(turn.user).length < 180 || quote.length < 40 || userHits < 2)) {
        return safe(`Assistant: ${formatAssistantExcerpt(turn.assistant, keywords)}\nUser: ${userSnippet}`);
      }
      return safe(userSnippet);
    }
  }

  // 2. Fall back to keyword matching over user messages and Assistant -> User Q&A pairs.
  const minHits = keywords.length === 1 ? 1 : 2;
  let bestScore = 0;
  let result: string | undefined;
  for (const turn of turns) {
    if (!turn.user.trim()) continue;
    const userFolded = normalize(turn.user);
    const userHits = hitIndices(userFolded, keywords);
    const qaFolded = turn.assistant ? normalize(turn.assistant + ' ' + turn.user) : userFolded;
    const qaHits = turn.assistant ? hitIndices(qaFolded, keywords) : userHits;
    if (qaHits.length < minHits) continue;

    // Prefer more matched keywords, breaking ties in favor of direct user wording over Q&A pairs.
    const score = qaHits.length * 10 + Math.min(userHits.length, 5);
    if (score > bestScore) {
      bestScore = score;
      if (userHits.length >= minHits && compact(turn.user).length >= 30) {
        result = safe(compact(turn.user).slice(Math.max(0, userHits[0]! - 200), userHits[0]! + 500));
      } else if (turn.assistant) {
        const userText = compact(turn.user);
        const userSnippet = userHits.length
          ? sliceAround(userText, userHits[0]!, 140, 220)
          : userText.slice(0, 340);
        result = safe(`Assistant: ${formatAssistantExcerpt(turn.assistant, keywords)}\nUser: ${userSnippet}`);
      } else {
        result = safe(compact(turn.user).slice(Math.max(0, userHits[0]! - 200), userHits[0]! + 500));
      }
    }
  }
  return result;
}

export function readUserTurns(
  store: Store,
  adapters: Map<string, AgentAdapter>,
  memory: MemoryStore,
  search?: SearchIndex,
) {
  return async (record: AgentVanMemoryDTO): Promise<ConversationTurn[]> => {
    const originTurns: ConversationTurn[] = [];
    const session = record.originSessionId && store.getSession(record.originSessionId);
    if (session && session.transcriptPath && session.agentKind === record.originAgent) {
      const cwd = session.summary?.cwd ?? session.projectCwd ?? session.cwd;
      const adapter = adapters.get(session.agentKind);
      const scopeOk =
        record.scope === 'global' || (Boolean(cwd) && (await memory.findProject(cwd!)) === record.scope);
      if (adapter && scopeOk) {
        const { items } = await adapter.readItems(session.transcriptPath, { limit: 1_000_000 });
        originTurns.push(...extractConversationTurns(items, session.id));
      }
    }

    if (originTurns.length && userEvidence(record, originTurns)) return originTurns;
    if (!search) return originTurns;

    // Fall back to searching indexed chat history (including Assistant -> User Q&A pairs).
    const keywords = evidenceTerms(record.name + ' ' + record.description + ' ' + record.body);
    if (!keywords.length) return originTurns;

    let sessionIds: string[] | undefined;
    if (record.scope !== 'global') {
      const cwdScope = new Map<string, string | null>();
      sessionIds = [];
      for (const s of store.listSessions()) {
        const cwd = s.summary?.cwd ?? s.projectCwd ?? s.cwd;
        if (!cwd) continue;
        let resolved = cwdScope.get(cwd);
        if (resolved === undefined) {
          resolved = await memory.findProject(cwd);
          cwdScope.set(cwd, resolved);
        }
        if (resolved === record.scope) sessionIds.push(s.id);
      }
      if (!sessionIds.length) return originTurns;
    }

    const historyTurns = search.findEvidenceTurns(keywords, { sessionIds });
    return [...originTurns, ...historyTurns];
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
  const keywords = evidenceTerms(record.name + ' ' + record.description + ' ' + record.body)
    .filter(t => t.length >= 4)
    .slice(0, 4);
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
  memory: MemoryStore,
  record: AgentVanMemoryDTO,
  active: AgentVanMemoryDTO[],
  messages: ReadonlyArray<string | ConversationTurn>,
  root?: string,
): Promise<Context> {
  const evidence: Evidence = {};
  const dependencies: Context['dependencies'] = {};
  const user = userEvidence(record, messages);
  if (user) evidence.user = user;
  const rev = record.scope === 'global' ? undefined : await revision(root);
  if (root && rev) {
    const lines = await codeEvidence(record, root, rev);
    if (lines) evidence.code = rev.slice(0, 10) + '\n' + lines;
  }
  const pool = active.filter(r => r.scope === record.scope || r.scope === 'global');
  const current = pool.find(r => r.scope === record.scope && r.name === record.name);
  const related = searchMemories(pool.filter(r => r !== current), evidenceTerms(record.name + ' ' + record.description).join(' '), { limit: 2 });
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
