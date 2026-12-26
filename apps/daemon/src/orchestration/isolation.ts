import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { command, type CommandOptions } from './process.ts';

export class IsolationUnavailable extends Error {
  constructor() { super('Check isolation is unavailable. Paused without running a local check.'); }
}

export function isolationBackend(platform: string = process.platform, exists = fs.existsSync) {
  if (platform === 'darwin' && exists('/usr/bin/sandbox-exec')) return 'sandbox-exec';
  if (platform === 'linux' && exists('/usr/bin/bwrap')) return 'bwrap';
  throw new IsolationUnavailable();
}

type Options = CommandOptions & { cwd: string; signal: AbortSignal };

// The checkout belongs to this verification only. Each command gets a new
// scratch directory. Do not inherit HOME, shell init, proxies or credentials.
async function isolated(args: string[], opts: Options) {
  if (!args[0] || args[0].startsWith('-')) throw new IsolationUnavailable();
  const backend = isolationBackend();
  const cwd = fs.realpathSync(opts.cwd);
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentvan-check-')));
  try {
    const home = backend === 'bwrap' ? '/tmp' : scratch;
    const env = { PATH: backend === 'bwrap' ? '/usr/bin:/bin:/usr/local/bin' : '/usr/bin:/bin:/usr/sbin:/sbin', HOME: home, TMPDIR: home, LANG: 'C', CI: '1' };
    const options = { ...opts, cwd, env };
    if (backend === 'bwrap') {
      const roots = ['/usr', '/lib', '/lib64', '/bin', '/sbin'].filter(p => fs.existsSync(p));
      return await command('/usr/bin/bwrap', [
        '--die-with-parent', '--new-session', '--unshare-all', '--cap-drop', 'ALL',
        ...roots.flatMap(p => ['--ro-bind', p, p]), '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp',
        '--bind', cwd, '/work', '--chdir', '/work', '--', ...args,
      ], options);
    }

    const literal = (p: string) => {
      if (/[\x00-\x1f]/.test(p)) throw new IsolationUnavailable();
      return JSON.stringify(p);
    };
    const runtime = fs.realpathSync(process.execPath);
    if (!process.versions.electron) {
      fs.symlinkSync(runtime, path.join(scratch, 'node'));
      env.PATH += ':' + scratch;
    }
    const profile = [
      '(version 1)', '(deny default)', '(import "dyld-support.sb")', '(allow process-fork process-exec sysctl-read file-map-executable)',
      '(allow file-read-metadata)',
      '(allow file-read* (subpath "/System/Library") (subpath "/usr/lib") (subpath "/usr/share")',
      ' (subpath "/bin") (subpath "/usr/bin") (subpath "/usr/sbin") (subpath "/sbin")',
      ' (literal "/dev/random") (literal "/dev/urandom") (literal ' + literal(runtime) + '))',
      '(allow file-read* file-write* (literal "/dev/null") (subpath ' + literal(cwd) + ') (subpath ' + literal(scratch) + '))',
    ].join('\n');
    return await command('/usr/bin/sandbox-exec', ['-p', profile, ...args], options);
  } finally {
    fs.rmSync(scratch, { force: true, recursive: true });
  }
}

// Probe the actual runtime, mounts and network namespace, not just binary
// presence. A listening loopback socket distinguishes a denial from no server.
export async function probeIsolation() {
  const backend = isolationBackend();
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentvan-probe-')));
  const listener = net.createServer(socket => socket.destroy());
  try {
    const cwd = path.join(root, 'work');
    fs.mkdirSync(cwd);
    const outside = path.join(root, 'outside');
    fs.writeFileSync(outside, 'fixture');
    await new Promise<void>((resolve, reject) => {
      listener.once('error', reject);
      listener.listen(0, '127.0.0.1', resolve);
    });
    const address = listener.address();
    if (!address || typeof address === 'string') throw new IsolationUnavailable();
    const script = `
      const fs = require('node:fs');
      fs.writeFileSync('inside', 'ok');
      fs.writeFileSync(process.env.HOME + '/scratch', 'ok');
      for (const action of [() => fs.readFileSync(process.argv[1]), () => fs.writeFileSync(process.argv[1], 'changed')]) {
        try { action(); process.exit(2); } catch(e) {
          if (!['EPERM','EACCES','ENOENT','EROFS'].includes(e.code)) throw e;
        }
      }
      const socket = require('node:net').connect(+process.argv[2], '127.0.0.1', () => process.exit(3));
      socket.on('error', e => {
        if (!['EPERM','EACCES','ENETUNREACH','EHOSTUNREACH','ECONNREFUSED'].includes(e.code)) throw e;
        console.log('restricted');
      });`;
    const runtime = backend === 'bwrap' ? 'node' : process.execPath;
    if (backend === 'sandbox-exec' && process.versions.electron) throw new IsolationUnavailable();
    const { stdout } = await isolated([runtime, '-e', script, outside, String(address.port)],
      { cwd, signal: AbortSignal.timeout(5000), timeout: 5000 });
    if (stdout.trim() !== 'restricted' || fs.readFileSync(outside, 'utf8') !== 'fixture' ||
        fs.readFileSync(path.join(cwd, 'inside'), 'utf8') !== 'ok') throw new IsolationUnavailable();
    return backend;
  } finally {
    listener.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

let capability: Promise<string | null> | undefined;
export function availableIsolation() {
  return capability ??= probeIsolation().catch(() => null);
}

export async function acceptanceCheck(profile: 'local' | 'isolated' | undefined, args: string[], opts: Options) {
  if (profile === undefined || profile === 'local') return command(args[0]!, args.slice(1), opts);
  if (profile !== 'isolated') throw new IsolationUnavailable();
  opts.signal.throwIfAborted();
  try { await probeIsolation(); } catch { throw new IsolationUnavailable(); }
  opts.signal.throwIfAborted();
  return isolated(args, opts);
}
