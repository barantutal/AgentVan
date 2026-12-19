import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

export interface Config {
  home: string;
  port: number;
  host: '127.0.0.1';
  dev: boolean;
  dbPath: string;
  token: string;
  tmuxSocket: string;
  tmuxConfPath: string;
  pluginDir: string;
  webDist: string;
  claudeProjectsDir: string;
  /** Origin values accepted on requests from a browser */
  allowedOrigins: string[];
  /** AgentVan's memory store (a git repository) */
  memoryDir: string;
  summaries: SummaryConfig;
  /** Whether to extract memory proposals from summaries */
  extraction: { auto: boolean };
}

export interface SummaryConfig {
  /** Summarize automatically when a session ends or stays idle for long */
  auto: boolean;
  /** `claude --model` value */
  model: string;
  /** An open session idle for this many minutes gets summarized */
  idleMinutes: number;
  /** Sessions with fewer user messages than this are not summarized automatically */
  minUserMessages: number;
}

interface FileConfig {
  summaries?: Partial<SummaryConfig>;
  extraction?: { auto?: boolean };
}

function readFileConfig(file: string): FileConfig {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as FileConfig) : {};
  } catch {
    return {}; // file missing or broken: defaults apply
  }
}

function summaryConfig(file: FileConfig, env: NodeJS.ProcessEnv): SummaryConfig {
  const f = file.summaries ?? {};
  const envAuto = env.AGENTVAN_SUMMARIES ?? env.KERVAN_SUMMARIES;
  const envModel = env.AGENTVAN_SUMMARY_MODEL ?? env.KERVAN_SUMMARY_MODEL;
  return {
    auto: envAuto ? envAuto !== 'off' && envAuto !== '0' : f.auto !== false,
    model: envModel ?? (typeof f.model === 'string' && f.model ? f.model : 'haiku'),
    idleMinutes: typeof f.idleMinutes === 'number' && f.idleMinutes >= 1 ? f.idleMinutes : 15,
    minUserMessages: typeof f.minUserMessages === 'number' && f.minUserMessages >= 1 ? f.minUserMessages : 2,
  };
}

function loadOrCreateToken(file: string): string {
  if (fs.existsSync(file)) {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (existing.length >= 32) return existing;
  }
  const token = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(file, `${token}\n`, { mode: 0o600 });
  return token;
}

/**
 * Earlier local builds used ~/.kervan (kervan.db) or ~/.agency (agency.db).
 * Moves an existing legacy directory to ~/.agentvan once when ~/.agentvan does not exist yet.
 * A custom AGENTVAN_HOME is left alone. The desktop app runs the same step (apps/desktop/src/main.js).
 */
export function migrateLegacyHome(home: string): void {
  if (home !== path.join(os.homedir(), '.agentvan') || fs.existsSync(home)) return;
  const candidates: Array<{ dir: string; dbPrefix: string }> = [
    { dir: path.join(os.homedir(), '.kervan'), dbPrefix: 'kervan.db' },
    { dir: path.join(os.homedir(), '.agency'), dbPrefix: 'agency.db' },
  ];
  const found = candidates.find((c) => fs.existsSync(c.dir));
  if (!found) return;

  fs.renameSync(found.dir, home);
  for (const suffix of ['', '-wal', '-shm']) {
    const from = path.join(home, `${found.dbPrefix}${suffix}`);
    if (fs.existsSync(from)) fs.renameSync(from, path.join(home, `agentvan.db${suffix}`));
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const home = env.AGENTVAN_HOME ?? env.KERVAN_HOME ?? path.join(os.homedir(), '.agentvan');
  migrateLegacyHome(home);
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });

  const port = Number(env.AGENTVAN_PORT ?? env.KERVAN_PORT ?? 4777);
  const dev = (env.AGENTVAN_DEV ?? env.KERVAN_DEV) === '1';
  const claudeConfigDir = env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude');

  const fileConfig = readFileConfig(path.join(home, 'config.json'));

  const allowedOrigins = [`http://127.0.0.1:${port}`, `http://localhost:${port}`];
  if (dev) allowedOrigins.push('http://127.0.0.1:5173', 'http://localhost:5173');

  const webDistEnv = env.AGENTVAN_WEB_DIST ?? env.KERVAN_WEB_DIST;
  const extractionEnv = env.AGENTVAN_EXTRACTION ?? env.KERVAN_EXTRACTION;

  return {
    home,
    port,
    host: '127.0.0.1',
    dev,
    dbPath: path.join(home, 'agentvan.db'),
    token: loadOrCreateToken(path.join(home, 'token')),
    tmuxSocket: env.AGENTVAN_TMUX_SOCKET ?? env.KERVAN_TMUX_SOCKET ?? 'agentvan',
    tmuxConfPath: path.join(home, 'tmux.conf'),
    pluginDir: path.join(home, 'plugin'),
    webDist: webDistEnv ? path.resolve(webDistEnv) : path.resolve(here, '../../web/dist'),
    claudeProjectsDir: path.join(claudeConfigDir, 'projects'),
    allowedOrigins,
    memoryDir: path.join(home, 'memory'),
    summaries: summaryConfig(fileConfig, env),
    extraction: {
      auto: extractionEnv ? extractionEnv !== 'off' && extractionEnv !== '0' : fileConfig.extraction?.auto !== false,
    },
  };
}
