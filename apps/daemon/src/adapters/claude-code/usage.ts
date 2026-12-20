import fs from 'node:fs';
import path from 'node:path';
import type { ProviderUsage } from '@agentvan/shared';
import { usageWindow } from '../usage.ts';

interface Window {
  used_percentage?: unknown;
  resets_at?: unknown;
}

export function claudeUsage(body: unknown, reportedAt: number): ProviderUsage | undefined {
  const { five_hour, seven_day } = (body ?? {}) as { five_hour?: Window; seven_day?: Window };
  const windows = [
    ...usageWindow(300, five_hour?.used_percentage, five_hour?.resets_at),
    ...usageWindow(10080, seven_day?.used_percentage, seven_day?.resets_at),
  ];
  if (windows.length) return { agent: 'claude-code', reportedAt, windows };
}

// Only use an unconfigured status line. Treat unreadable or malformed settings as occupied.
function available(file: string) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 1024 * 1024) return false;
    const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
    return settings && typeof settings === 'object' && !Array.isArray(settings) && !('statusLine' in settings);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

export function addUsageStatusLine(args: string[], cwd: string, claudeDir: string, port: number) {
  if (!fs.existsSync('/usr/bin/jq') || !fs.existsSync('/usr/bin/curl')) return;
  if (!available(path.join(claudeDir, 'settings.json'))) return;
  // The launch directory can be a subdirectory of the project.
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    if (
      !available(path.join(dir, '.claude/settings.json')) ||
      !available(path.join(dir, '.claude/settings.local.json'))
    )
      return;
    if (path.dirname(dir) === dir || fs.existsSync(path.join(dir, '.git'))) break;
  }

  // Filter locally before sending anything. Never forward the workspace, identity or cost payload.
  const command =
    `/usr/bin/jq -c 'def window: {used_percentage, resets_at}; .rate_limits | ` +
    `{five_hour: (.five_hour | window), seven_day: (.seven_day | window)}' 2>/dev/null | ` +
    `/usr/bin/curl -q --noproxy '*' -s -o /dev/null -m 1 -H 'content-type: application/json' ` +
    `-H "X-AgentVan-Terminal: $AGENTVAN_TERMINAL_ID" --data-binary @- ` +
    `http://127.0.0.1:${port}/hooks/claude-usage || true`;
  const index = args.indexOf('--settings');
  const settings = index === -1 ? {} : JSON.parse(args[index + 1]!);
  settings.statusLine = { type: 'command', command };
  if (index === -1) args.push('--settings', JSON.stringify(settings));
  else args[index + 1] = JSON.stringify(settings);
}
