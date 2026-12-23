import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChatSubagentTranscript, TranscriptItem } from '@agentvan/shared';
import { readNewLines } from '../../tail.ts';
import { emptySummary } from '../types.ts';
import { foldLine } from './index.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_SUBAGENT_ITEMS = 200;

/**
 * Reads a read-only transcript preview for an Antigravity child subagent or swarm worker
 * stored under `~/.gemini/antigravity-cli/brain/<childId>/.system_generated/logs/`.
 */
export async function readAntigravitySubagentTranscript(
  childId: string,
  brainDir = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain'),
): Promise<ChatSubagentTranscript | undefined> {
  if (!UUID_RE.test(childId)) return;
  const logsDir = path.join(brainDir, childId, '.system_generated', 'logs');
  const fullPath = path.join(logsDir, 'transcript_full.jsonl');
  const compactPath = path.join(logsDir, 'transcript.jsonl');
  const filePath = fs.existsSync(fullPath) ? fullPath : fs.existsSync(compactPath) ? compactPath : undefined;
  if (!filePath) return;

  const summary = emptySummary();
  const items: TranscriptItem[] = [];
  await readNewLines(filePath, 0, line => {
    items.push(...foldLine(summary, line));
  });
  return {
    childId,
    ...(summary.model ? { model: summary.model } : {}),
    ...(summary.contextTokens != null ? { tokens: summary.contextTokens } : {}),
    items: items.slice(-MAX_SUBAGENT_ITEMS),
  };
}
