import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { cleanEnv } from '../util.ts';
import { safeText } from './handoff.ts';

export interface CommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  input?: string | Buffer;
  timeout?: number;
  onLine?: (line: string, stream: 'stdout' | 'stderr') => void;
}

// An IPC disconnect also occurs on daemon crashes. Keeping this guard in the same
// process group as the CLI lets it stop shells and test processes on parent loss.
const supervisedCommand = `
  const { spawn } = require('node:child_process');
  delete process.env.ELECTRON_RUN_AS_NODE;
  process.on('disconnect', () => process.kill(-process.pid, 'SIGKILL'));
  const [bin, ...args] = process.argv.slice(1);
  const worker = spawn(bin, args, { stdio: 'inherit' });
  worker.once('error', error => { console.error(error.message); process.exit(1); });
  worker.once('exit', code => process.exit(code ?? 1));
`;

/** Each command owns its process group, including children started by a test runner. */
export function command(bin: string, args: string[], opts: CommandOptions = {}): Promise<{ stdout: string; stderr: string; bytes: Buffer }> {
  opts.signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const supervised = !!opts.signal && process.platform !== 'win32';
    const env: NodeJS.ProcessEnv = { ...(opts.env ?? cleanEnv()), AGENTVAN_MANAGED: '1' };
    for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) delete env[name];
    const child = supervised
      ? spawn(process.execPath, ['-e', supervisedCommand, '--', bin, ...args], {
          cwd: opts.cwd, env: { ...env, ELECTRON_RUN_AS_NODE: '1' }, detached: true, stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
        })
      : spawn(bin, args, { cwd: opts.cwd, env, detached: process.platform !== 'win32', stdio: 'pipe' });
    let failure = '';
    const stop = (reason: string) => {
      failure ||= reason;
      if (!child.pid) return;
      try {
        if (process.platform === 'win32') child.kill('SIGKILL');
        else process.kill(-child.pid, 'SIGKILL');
      } catch { /* already exited */ }
    };
    const abort = () => stop('Stopped.');
    const timer = setTimeout(() => stop('Command timed out.'), opts.timeout ?? 60_000);
    opts.signal?.addEventListener('abort', abort, { once: true });
    let size = 0;
    const collect = (stream: NodeJS.ReadableStream, channel: 'stdout' | 'stderr') => {
      const chunks: Buffer[] = [];
      const decoder = opts.onLine ? new StringDecoder('utf8') : null;
      let remainder = '';
      stream.on('data', (part: Buffer) => {
        size += part.length;
        if (size > 16 * 1024 * 1024) {
          stop('Command output exceeded 16 MiB.');
          return;
        }
        chunks.push(part);
        if (decoder && opts.onLine) {
          remainder += decoder.write(part);
          let nl = remainder.indexOf('\n');
          while (nl !== -1) {
            const line = remainder.slice(0, nl).replace(/\r$/, '');
            remainder = remainder.slice(nl + 1);
            if (line) {
              try { opts.onLine(line, channel); } catch { /* ignore listener errors */ }
            }
            nl = remainder.indexOf('\n');
          }
        }
      });
      stream.on('end', () => {
        if (decoder && opts.onLine) {
          remainder += decoder.end();
          const line = remainder.replace(/\r$/, '');
          if (line) {
            try { opts.onLine(line, channel); } catch { /* ignore listener errors */ }
          }
        }
      });
      return chunks;
    };
    const output = collect(child.stdout!, 'stdout');
    const errors = collect(child.stderr!, 'stderr');
    child.once('error', err => { failure = err.message; });
    child.once('close', code => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', abort);
      const bytes = Buffer.concat(output);
      const stdout = bytes.toString();
      const stderr = Buffer.concat(errors).toString();
      if (failure || code !== 0) reject(new Error(failure || safeText(stderr || stdout, Number.MAX_SAFE_INTEGER).slice(-2400) || bin + ' exited with ' + code));
      else resolve({ stdout, stderr, bytes });
    });
    child.stdin!.on('error', () => {});
    child.stdin!.end(opts.input);
  });
}
