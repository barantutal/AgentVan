import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { AntigravityUsageLimit, ChatSlashCommand, UsageWindow } from '@agentvan/shared';
import { antigravityUsage } from '../adapters/antigravity/usage.ts';
import { codexChatArgs } from '../adapters/codex/chat.ts';
import { claudeCommands, codexSkills, providerLimits } from './nativeCommands.ts';

export type InfoAgent = 'codex' | 'claude-code' | 'antigravity';
export type ProviderInfoResult = {
  commands?: ChatSlashCommand[];
  windows?: UsageWindow[];
  limits?: AntigravityUsageLimit[];
  partial?: boolean;
};
const pending = new Map<string, Promise<ProviderInfoResult>>();

// Short, non-conversational probes. No thread, prompt, approval callbacks or session files.
export function providerInfo(bin: string, agent: InfoAgent, cwd: string, full: boolean, usage: boolean) {
  if (agent === 'antigravity' && !usage) return Promise.reject(new Error('Unsupported lookup'));
  const key = JSON.stringify([bin, agent, cwd, full, usage]);
  const running = pending.get(key);
  if (running) return running;
  if (pending.size >= 6) return Promise.reject(new Error('Provider probes busy'));
  if (agent === 'antigravity') {
    const task = antigravityUsage(bin, cwd).finally(() => pending.delete(key));
    pending.set(key, task);
    return task;
  }
  const codex = agent === 'codex';
  const args = codex ? codexChatArgs({ codexProfile: full ? 'full' : undefined }) : [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--restricted', '--strict-mcp-config', '--no-chrome', '--no-session-persistence', '--tools', '',
    ...(full ? [] : ['--safe-mode']),
  ];
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (/^(AGENTVAN_|CLAUDECODE$|CLAUDE_CODE_SESSION_ID|ANTHROPIC_|CODEX_(THREAD|SESSION|TOOL_CALL)_ID|OPENAI_API_KEY)/.test(name)) delete env[name];
  }
  env.AGENTVAN_MANAGED = '1';
  const task = new Promise<ProviderInfoResult>((resolve, reject) => {
    const child = spawn(bin, args, { cwd, env, stdio: ['pipe', 'pipe', 'ignore'] });
    const lines = createInterface({ input: child.stdout });
    const timer = setTimeout(() => done(), 12000);
    let closed = false;
    function done(info?: ProviderInfoResult) {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      lines.close();
      child.stdin.end();
      if (child.exitCode === null) setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }, 1500).unref();
      if (info) resolve(info);
      else reject(new Error('Provider lookup unavailable'));
    }
    child.once('error', () => done());
    child.once('close', () => done());
    child.stdin.on('error', () => done());
    const send = (value: object) => child.stdin.write(JSON.stringify(value) + '\n');
    const control = (request_id: string, subtype: string) => send({ type: 'control_request', request_id, request: { subtype } });
    let bytes = 0;
    lines.on('line', line => {
      if (closed) return;
      if ((bytes += line.length) > 8000000) return done();
      try {
        const msg = JSON.parse(line);
        if (codex) {
          if (msg.error) return done();
          if (msg.id === 'init' && msg.result) {
            send({ method: 'initialized' });
            send({ id: 'info', method: usage ? 'account/rateLimits/read' : 'skills/list', params: usage ? {} : { cwds: [cwd] } });
          } else if (msg.id === 'info' && msg.result) {
            if (usage) return done({ windows: providerLimits(agent, msg.result) });
            const commands = Array.from(codexSkills(msg.result, cwd), ([name, skill]) =>
              ({ name: 'skill:' + name, description: skill.description }));
            done({ commands });
          }
        } else if (msg.type === 'control_response') {
          const reply = msg.response;
          if (reply.subtype !== 'success') return done();
          if (reply.request_id === 'init') {
            if (usage) control('info', 'get_usage');
            else done({ commands: claudeCommands(reply.response?.commands, full) });
          } else if (reply.request_id === 'info') done({ windows: providerLimits(agent, reply.response) });
        }
      } catch { done(); }
    });
    if (codex) send({ id: 'init', method: 'initialize', params: { clientInfo: { name: 'agentvan', version: '1.7.2' } } });
    else control('init', 'initialize');
  }).finally(() => pending.delete(key));
  pending.set(key, task);
  return task;
}
