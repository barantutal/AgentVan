import { spawn } from 'node:child_process';
import type { AntigravityUsageLimit, AntigravityUsageReport } from '@agentvan/shared';

const MAX_WINDOW_MINUTES = 31 * 1440;
const MAX_GROUPS = 32;
const MAX_BUCKETS_PER_GROUP = 32;
const MAX_TOTAL_LIMITS = 128;
const MAX_GROUP_LABEL_LENGTH = 80;
const DEFAULT_TIMEOUT_MS = 12_000;
const DEFAULT_MAX_BYTES = 1_000_000;

const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})$/;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f]/g;
const SANITIZE_ENV_RE = /^(AGENTVAN_|CLAUDECODE$|CLAUDE_CODE_SESSION_ID|ANTHROPIC_|CODEX_(THREAD|SESSION|TOOL_CALL)_ID|OPENAI_API_KEY)/;

/** Maps known Antigravity usage window labels to positive integer minutes. */
export function parseAntigravityDurationMinutes(raw: unknown): number | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim().toLowerCase();
  if (!value) return undefined;
  if (value === 'weekly') return 7 * 1440;
  if (value === 'daily') return 1440;
  if (value === 'hourly') return 60;
  const match = /^(\d+)([mhdw])$/.exec(value);
  if (!match) return undefined;
  const amount = Number(match[1]);
  if (!Number.isSafeInteger(amount) || amount < 1) return undefined;
  const unit = match[2];
  const multiplier = unit === 'm' ? 1 : unit === 'h' ? 60 : unit === 'd' ? 1440 : 7 * 1440;
  const minutes = amount * multiplier;
  if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > MAX_WINDOW_MINUTES) return undefined;
  return minutes;
}

function parseIsoTimestampMs(raw: unknown): number | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!ISO_TIMESTAMP_RE.test(trimmed)) return undefined;
  const ms = Date.parse(trimmed);
  if (!Number.isSafeInteger(ms) || ms <= 0 || ms > 8_640_000_000_000_000) return undefined;
  return ms;
}

function sanitizeGroupLabel(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(CONTROL_CHARS_RE, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_GROUP_LABEL_LENGTH);
  return cleaned || undefined;
}

/**
 * Parses `agy usage --json` output into normalized group limits.
 * Discards raw CLI text, identifiers, descriptions and envelope token counters.
 */
export function parseAntigravityUsage(raw: unknown): AntigravityUsageReport {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Unsupported Antigravity usage output');
  }
  const envelope = raw as Record<string, unknown>;
  if (typeof envelope.status === 'string' && envelope.status !== 'SUCCESS') {
    throw new Error('Antigravity usage lookup did not succeed');
  }
  const command = envelope.command;
  if (!command || typeof command !== 'object' || Array.isArray(command)) {
    throw new Error('Unsupported Antigravity usage output');
  }
  const cmdObj = command as Record<string, unknown>;
  if (cmdObj.name !== 'usage') {
    throw new Error('Unsupported Antigravity usage output');
  }
  const data = cmdObj.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Unsupported Antigravity usage output');
  }
  const groups = (data as Record<string, unknown>).groups;
  if (!Array.isArray(groups)) {
    throw new Error('Unsupported Antigravity usage output');
  }

  const limits: AntigravityUsageLimit[] = [];
  let partial = false;

  if (groups.length > MAX_GROUPS) partial = true;
  for (const rawGroup of groups.slice(0, MAX_GROUPS)) {
    if (!rawGroup || typeof rawGroup !== 'object' || Array.isArray(rawGroup)) {
      partial = true;
      continue;
    }
    const groupObj = rawGroup as Record<string, unknown>;
    const label = sanitizeGroupLabel(typeof groupObj.name === 'string' ? groupObj.name : groupObj.label);
    if (!label || !Array.isArray(groupObj.buckets)) {
      partial = true;
      continue;
    }
    if (groupObj.buckets.length > MAX_BUCKETS_PER_GROUP) partial = true;
    for (const rawBucket of groupObj.buckets.slice(0, MAX_BUCKETS_PER_GROUP)) {
      if (limits.length >= MAX_TOTAL_LIMITS) {
        partial = true;
        break;
      }
      if (!rawBucket || typeof rawBucket !== 'object' || Array.isArray(rawBucket)) {
        partial = true;
        continue;
      }
      const bucket = rawBucket as Record<string, unknown>;
      const minutes = parseAntigravityDurationMinutes(bucket.window);
      const fraction = bucket.remaining_fraction;
      if (
        minutes === undefined ||
        typeof fraction !== 'number' ||
        !Number.isFinite(fraction) ||
        fraction < 0 ||
        fraction > 1
      ) {
        partial = true;
        continue;
      }

      let resetsAt: number | undefined;
      if (bucket.reset_time !== undefined && bucket.reset_time !== null && bucket.reset_time !== '') {
        resetsAt = parseIsoTimestampMs(bucket.reset_time);
        if (resetsAt === undefined) {
          partial = true;
          continue;
        }
      }

      const remainingPct = Math.round(fraction * 100 * 1e6) / 1e6;
      limits.push(resetsAt !== undefined ? { group: label, minutes, remainingPct, resetsAt } : { group: label, minutes, remainingPct });
    }
  }

  return partial ? { limits, partial: true } : { limits };
}

/**
 * Runs `agy usage --json` directly (no shell, neutral cwd, bounded time and output)
 * and returns normalized group limits.
 */
export function antigravityUsage(
  bin: string,
  cwd: string,
  options: { timeoutMs?: number; maxBytes?: number } = {},
): Promise<AntigravityUsageReport> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (SANITIZE_ENV_RE.test(name)) delete env[name];
  }
  env.AGENTVAN_MANAGED = '1';

  return new Promise<AntigravityUsageReport>((resolve, reject) => {
    const child = spawn(bin, ['usage', '--json'], { cwd, env, stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const killChild = () => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGTERM');
        } catch {
          // Process may have already exited.
        }
        setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            try {
              child.kill('SIGKILL');
            } catch {
              // Ignore cleanup errors.
            }
          }
        }, 1500).unref();
      }
    };

    const fail = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killChild();
      reject(new Error('Provider lookup unavailable'));
    };

    const succeed = (report: AntigravityUsageReport) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(report);
    };

    const timer = setTimeout(fail, timeoutMs);

    child.once('error', fail);
    child.stdout.on('data', (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        fail();
        return;
      }
      chunks.push(chunk);
    });
    child.once('close', (code, signal) => {
      if (settled) return;
      if (code !== 0 || signal !== null) {
        fail();
        return;
      }
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) {
        fail();
        return;
      }
      try {
        const parsed = JSON.parse(text);
        succeed(parseAntigravityUsage(parsed));
      } catch {
        fail();
      }
    });
  });
}
