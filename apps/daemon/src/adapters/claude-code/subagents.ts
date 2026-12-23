import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChatSubagentTranscript, TranscriptItem } from '@agentvan/shared';
import { readNewLines } from '../../tail.ts';
import { emptySummary } from '../types.ts';
import { foldLine } from './transcript.ts';

const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHILD_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const MAX_SUBAGENT_ITEMS = 200;

function findClaudeSubagentFile(projectsDir: string, sessionId: string, childId: string): string | undefined {
  if (!SESSION_ID_RE.test(sessionId) || !CHILD_ID_RE.test(childId)) return;
  let dirs: fs.Dirent[];
  try {
    dirs = fs.readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return;
  }
  const names = childId.startsWith('agent-') ? [`${childId}.jsonl`] : [`agent-${childId}.jsonl`, `${childId}.jsonl`];
  for (const dir of dirs) {
    if (!dir.isDirectory()) continue;
    const subagentsDir = path.join(projectsDir, dir.name, sessionId, 'subagents');
    for (const fileName of names) {
      const candidate = path.join(subagentsDir, fileName);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
}

/**
 * Reads a read-only transcript preview for a Claude Code subagent stored under
 * `~/.claude/projects/<project>/<sessionId>/subagents/agent-<childId>.jsonl`.
 */
export async function readClaudeSubagentTranscript(
  sessionId: string,
  childId: string,
  projectsDir = path.join(process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude'), 'projects'),
): Promise<ChatSubagentTranscript | undefined> {
  const filePath = findClaudeSubagentFile(projectsDir, sessionId, childId);
  if (!filePath) return;

  const summary = emptySummary();
  const items: TranscriptItem[] = [];
  let model: string | undefined;
  let tokens = 0;
  const seenUsage = new Set<string>();

  await readNewLines(filePath, 0, line => {
    items.push(...foldLine(summary, line));
    try {
      const rec = JSON.parse(line) as {
        type?: string;
        message?: {
          id?: string;
          model?: string;
          usage?: {
            input_tokens?: number;
            output_tokens?: number;
            cache_read_input_tokens?: number;
            cache_creation_input_tokens?: number;
          };
        };
      };
      if (rec?.type === 'assistant' && rec.message) {
        if (typeof rec.message.model === 'string' && rec.message.model && rec.message.model !== '<synthetic>') {
          model = rec.message.model;
        }
        const usage = rec.message.usage;
        const key = typeof rec.message.id === 'string' && rec.message.id ? rec.message.id : undefined;
        if (usage && (!key || !seenUsage.has(key))) {
          if (key) seenUsage.add(key);
          const total =
            (usage.input_tokens ?? 0) +
            (usage.output_tokens ?? 0) +
            (usage.cache_read_input_tokens ?? 0) +
            (usage.cache_creation_input_tokens ?? 0);
          if (total > 0) tokens += total;
        }
      }
    } catch {
      // ignore malformed lines
    }
  });

  return {
    childId,
    ...(model ?? summary.model ? { model: model ?? summary.model ?? undefined } : {}),
    ...(tokens > 0 ? { tokens } : {}),
    items: items.slice(-MAX_SUBAGENT_ITEMS),
  };
}
