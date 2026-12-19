import { execFile } from 'node:child_process';
import type { SleepStateDTO } from '@agentvan/shared';

export class SleepError extends Error {
  constructor(
    message: string,
    readonly status: number = 500,
  ) {
    super(message);
  }
}

export interface ExecResult {
  stdout: string;
  stderr: string;
}

export type ExecFn = (file: string, args: readonly string[], timeoutMs: number) => Promise<ExecResult>;

function defaultExec(file: string, args: readonly string[], timeoutMs: number): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    execFile(file, [...args], { timeout: timeoutMs, encoding: 'utf8' }, (err, stdout, stderr) => {
      if (err) {
        const enriched = err as Error & { stdout?: string; stderr?: string };
        enriched.stdout = stdout;
        enriched.stderr = stderr;
        reject(enriched);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

/** Parses `SleepDisabled` from `pmset -g` output. */
export function parseSleepDisabled(output: string): boolean {
  const match = /^\s*SleepDisabled\s+([01])\b/m.exec(output);
  return match?.[1] === '1';
}

function errorText(err: unknown): string {
  if (err && typeof err === 'object') {
    const record = err as { stderr?: unknown; message?: unknown };
    if (typeof record.stderr === 'string' && record.stderr.trim()) return record.stderr.trim();
    if (typeof record.message === 'string' && record.message.trim()) return record.message.trim();
  }
  return String(err);
}

/**
 * Reads and toggles macOS system sleep (`sudo pmset -a disablesleep 0|1`).
 * Tries non-interactive `sudo -n` first so passwordless sudo works silently;
 * falls back to macOS's native administrator prompt via `osascript` when a password is required.
 */
export class SleepController {
  private readonly platform: NodeJS.Platform;
  private readonly exec: ExecFn;
  private updating = false;

  constructor(options: { platform?: NodeJS.Platform; exec?: ExecFn } = {}) {
    this.platform = options.platform ?? process.platform;
    this.exec = options.exec ?? defaultExec;
  }

  async get(): Promise<SleepStateDTO> {
    if (this.platform !== 'darwin') return { supported: false, sleepDisabled: false };
    try {
      const { stdout } = await this.exec('/usr/bin/pmset', ['-g'], 5_000);
      return { supported: true, sleepDisabled: parseSleepDisabled(stdout) };
    } catch (err) {
      throw new SleepError(`Could not read pmset status: ${errorText(err)}`, 500);
    }
  }

  async set(sleepDisabled: boolean): Promise<SleepStateDTO> {
    if (this.platform !== 'darwin') {
      throw new SleepError('Sleep control is only supported on macOS.', 501);
    }
    if (this.updating) {
      throw new SleepError('A sleep setting change is already in progress.', 409);
    }

    const value = sleepDisabled ? '1' : '0';
    this.updating = true;
    try {
      let applied = false;
      try {
        await this.exec('/usr/bin/sudo', ['-n', '/usr/bin/pmset', '-a', 'disablesleep', value], 10_000);
        applied = true;
      } catch {
        // Passwordless sudo is not configured or no cached credential; fall back to native macOS auth dialog.
      }

      if (!applied) {
        try {
          await this.exec(
            '/usr/bin/osascript',
            ['-e', `do shell script "/usr/bin/pmset -a disablesleep ${value}" with administrator privileges`],
            120_000,
          );
        } catch (err) {
          const detail = errorText(err);
          if (/-128/.test(detail) || /user cancel/i.test(detail)) {
            throw new SleepError('Authentication cancelled.', 400);
          }
          throw new SleepError(`Could not update sleep setting: ${detail}`, 500);
        }
      }

      return await this.get();
    } finally {
      this.updating = false;
    }
  }
}
