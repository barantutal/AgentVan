import { createDemo } from './demo.ts';

// Only the local iOS bundle is built in this mode. A URL can't opt into it.
export const isDemo = import.meta.env.MODE === 'ios-demo';
const demo = isDemo ? createDemo() : undefined;

export const agents: Record<string, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  gemini: 'Gemini',
  antigravity: 'Antigravity',
};
export class PhoneError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
export class Unpaired extends Error {}
export async function api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  if (demo) return demo(path, method, body) as T;
  const response = await fetch(path, {
    method,
    cache: 'no-store',
    signal: AbortSignal.timeout(9000),
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  if (response.status === 401) throw new Unpaired();
  if (!response.ok)
    throw new PhoneError(
      response.status,
      (await response.json().catch(() => null))?.error || 'Could not reach AgentVan.',
    );
  return response.json();
}
