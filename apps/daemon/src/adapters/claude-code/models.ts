import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { EFFORT_CHOICES, MODEL_CHOICES, type AgentModelChoice } from '@agentvan/shared';

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._\-[\]]{0,63}$/;
const EFFORT_VALUES = new Set(EFFORT_CHOICES.map((e) => e.value));
const PROBE_TIMEOUT_MS = 10_000;
const MAX_PROBE_BYTES = 8 * 1024 * 1024;

export const CLAUDE_FALLBACK_MODELS: AgentModelChoice[] = MODEL_CHOICES.map((m) => ({
  value: m.value,
  label: m.label,
  efforts: EFFORT_CHOICES.map((e) => e.value),
}));

function parseEfforts(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is string => typeof v === 'string' && EFFORT_VALUES.has(v));
}

function defaultLabelFromEntry(entry: Record<string, unknown>, resolvedModel: string): string {
  if (typeof entry.description === 'string') {
    const head = entry.description.split(/\s*[·|]\s*/)[0]?.trim();
    if (head && head.length <= 48 && !/^for\b/i.test(head)) return head;
  }
  return resolvedModel;
}

/**
 * Parses `response.models` from Claude Code's `initialize` control response.
 * Keeps primary (latest) models at top level, marks `overflow: true` entries as `legacy: true`,
 * and annotates the choice matching the CLI's `default` entry with `isDefault: true` so pickers
 * can show which concrete version "Default model" resolves to without rendering a duplicate row.
 */
export function parseClaudeModels(rawModels: unknown): AgentModelChoice[] {
  if (!Array.isArray(rawModels)) return [];

  let defaultEntry: Record<string, unknown> | undefined;
  const seen = new Set<string>();
  const choices: AgentModelChoice[] = [];

  for (const item of rawModels) {
    if (!item || typeof item !== 'object') continue;
    const m = item as Record<string, unknown>;
    const value = typeof m.value === 'string' ? m.value.trim() : '';
    if (!value) continue;

    if (value === 'default') {
      defaultEntry ??= m;
      continue;
    }

    const label = typeof m.displayName === 'string' ? m.displayName.trim() : '';
    if (!label || !MODEL_ID.test(value) || seen.has(value)) continue;
    seen.add(value);

    const resolvedModel = typeof m.resolvedModel === 'string' && m.resolvedModel.trim() ? m.resolvedModel.trim() : undefined;
    const choice: AgentModelChoice = {
      value,
      label,
      efforts: parseEfforts(m.supportedEffortLevels),
      ...(m.overflow === true ? { legacy: true } : {}),
      ...(resolvedModel ? { resolvedModel } : {}),
    };
    choices.push(choice);
  }

  const defaultResolved =
    typeof defaultEntry?.resolvedModel === 'string' && defaultEntry.resolvedModel.trim()
      ? defaultEntry.resolvedModel.trim()
      : '';

  if (defaultEntry && defaultResolved) {
    const match =
      choices.find((c) => !c.legacy && (c.resolvedModel === defaultResolved || c.value === defaultResolved)) ??
      choices.find((c) => c.resolvedModel === defaultResolved || c.value === defaultResolved);
    if (match) {
      match.isDefault = true;
    } else if (MODEL_ID.test(defaultResolved)) {
      choices.unshift({
        value: defaultResolved,
        label: defaultLabelFromEntry(defaultEntry, defaultResolved),
        efforts: parseEfforts(defaultEntry.supportedEffortLevels),
        resolvedModel: defaultResolved,
        isDefault: true,
      });
    }
  }

  return choices;
}

/** Probes Claude Code's control protocol (`initialize`) without starting a model turn or saving a session. */
export function probeClaudeModels(bin: string, baseEnv: NodeJS.ProcessEnv = process.env): Promise<AgentModelChoice[]> {
  const env = { ...baseEnv };
  for (const key of Object.keys(env)) {
    if (/^(AGENTVAN_|CLAUDECODE$|CLAUDE_CODE_SESSION_ID)/.test(key)) delete env[key];
  }
  env.AGENTVAN_MANAGED = '1';

  const args = [
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--restricted',
    '--strict-mcp-config',
    '--no-chrome',
    '--no-session-persistence',
    '--tools',
    '',
    '--safe-mode',
  ];

  return new Promise<AgentModelChoice[]>((resolve) => {
    let child;
    try {
      child = spawn(bin, args, { env, stdio: ['pipe', 'pipe', 'ignore'] });
    } catch {
      resolve([]);
      return;
    }

    const lines = createInterface({ input: child.stdout });
    let settled = false;
    let bytes = 0;

    const finish = (models: AgentModelChoice[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      lines.close();
      child.stdin.end();
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        }, 1500).unref();
      }
      resolve(models);
    };

    const timer = setTimeout(() => finish([]), PROBE_TIMEOUT_MS);
    timer.unref();

    child.once('error', () => finish([]));
    child.once('close', () => finish([]));
    child.stdin.on('error', () => finish([]));

    lines.on('line', (line) => {
      if (settled) return;
      if ((bytes += line.length) > MAX_PROBE_BYTES) return finish([]);
      try {
        const msg = JSON.parse(line);
        if (msg?.type === 'control_response' && msg.response?.request_id === 'models') {
          if (msg.response.subtype !== 'success') return finish([]);
          finish(parseClaudeModels(msg.response.response?.models));
        }
      } catch {
        // ignore non-JSON lines
      }
    });

    child.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } }) + '\n');
  });
}

export function readClaudeModelsCache(filePath: string | undefined): AgentModelChoice[] | null {
  if (!filePath) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!Array.isArray(parsed)) return null;
    const valid: AgentModelChoice[] = [];
    for (const item of parsed) {
      if (
        !item ||
        typeof item !== 'object' ||
        typeof item.value !== 'string' ||
        !MODEL_ID.test(item.value) ||
        typeof item.label !== 'string' ||
        !item.label.trim() ||
        !Array.isArray(item.efforts) ||
        !item.efforts.every((e: unknown) => typeof e === 'string')
      ) {
        continue;
      }
      valid.push({
        value: item.value,
        label: item.label,
        efforts: item.efforts,
        ...(item.legacy === true ? { legacy: true } : {}),
        ...(item.isDefault === true ? { isDefault: true } : {}),
        ...(typeof item.resolvedModel === 'string' && item.resolvedModel ? { resolvedModel: item.resolvedModel } : {}),
      });
    }
    return valid.length ? valid : null;
  } catch {
    return null;
  }
}

export function writeClaudeModelsCache(filePath: string | undefined, list: AgentModelChoice[]): void {
  if (!filePath || !list.length) return;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(list));
    fs.renameSync(tmp, filePath);
  } catch {
    // Best-effort cache write; in-memory cache still works.
  }
}
