import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseSleepDisabled, SleepController, SleepError, type ExecFn } from './sleep.ts';

test('parseSleepDisabled reads SleepDisabled from pmset -g output', () => {
  assert.equal(parseSleepDisabled('System-wide power settings:\n SleepDisabled\t\t1\n'), true);
  assert.equal(parseSleepDisabled('System-wide power settings:\n SleepDisabled\t\t0\n'), false);
  assert.equal(parseSleepDisabled('System-wide power settings:\n'), false);
});

test('non-darwin reports unsupported and rejects updates with 501', async () => {
  const controller = new SleepController({ platform: 'linux' });
  assert.deepEqual(await controller.get(), { supported: false, sleepDisabled: false });
  await assert.rejects(
    () => controller.set(true),
    (err: unknown) => err instanceof SleepError && err.status === 501,
  );
});

test('set uses sudo -n directly when passwordless sudo succeeds', async () => {
  const calls: Array<{ file: string; args: readonly string[] }> = [];
  let current = '0';
  const exec: ExecFn = async (file, args) => {
    calls.push({ file, args });
    if (file === '/usr/bin/sudo') {
      current = args[4] ?? '0';
      return { stdout: '', stderr: '' };
    }
    if (file === '/usr/bin/pmset' && args[0] === '-g') {
      return { stdout: `System-wide power settings:\n SleepDisabled\t\t${current}\n`, stderr: '' };
    }
    throw new Error(`unexpected call: ${file}`);
  };

  const controller = new SleepController({ platform: 'darwin', exec });
  assert.deepEqual(await controller.set(true), { supported: true, sleepDisabled: true });
  assert.deepEqual(await controller.set(false), { supported: true, sleepDisabled: false });
  assert.deepEqual(calls.map((c) => [c.file, ...c.args]), [
    ['/usr/bin/sudo', '-n', '/usr/bin/pmset', '-a', 'disablesleep', '1'],
    ['/usr/bin/pmset', '-g'],
    ['/usr/bin/sudo', '-n', '/usr/bin/pmset', '-a', 'disablesleep', '0'],
    ['/usr/bin/pmset', '-g'],
  ]);
});

test('set falls back to osascript administrator privileges when sudo -n requires a password', async () => {
  const calls: Array<{ file: string; args: readonly string[] }> = [];
  let current = '0';
  const exec: ExecFn = async (file, args) => {
    calls.push({ file, args });
    if (file === '/usr/bin/sudo') {
      throw Object.assign(new Error('sudo failed'), { stderr: 'sudo: a password is required' });
    }
    if (file === '/usr/bin/osascript') {
      current = '1';
      return { stdout: '', stderr: '' };
    }
    if (file === '/usr/bin/pmset' && args[0] === '-g') {
      return { stdout: `System-wide power settings:\n SleepDisabled\t\t${current}\n`, stderr: '' };
    }
    throw new Error(`unexpected call: ${file}`);
  };

  const controller = new SleepController({ platform: 'darwin', exec });
  assert.deepEqual(await controller.set(true), { supported: true, sleepDisabled: true });
  assert.equal(calls[1]?.file, '/usr/bin/osascript');
  assert.deepEqual(calls[1]?.args, [
    '-e',
    'do shell script "/usr/bin/pmset -a disablesleep 1" with administrator privileges',
  ]);
});

test('set reports cancellation cleanly when user cancels macOS auth prompt', async () => {
  const exec: ExecFn = async (file) => {
    if (file === '/usr/bin/sudo') throw new Error('password required');
    if (file === '/usr/bin/osascript') {
      throw Object.assign(new Error('osascript failed'), { stderr: 'execution error: User canceled. (-128)' });
    }
    throw new Error(`unexpected call: ${file}`);
  };

  const controller = new SleepController({ platform: 'darwin', exec });
  await assert.rejects(
    () => controller.set(true),
    (err: unknown) => err instanceof SleepError && err.status === 400 && /cancelled/i.test(err.message),
  );
});
