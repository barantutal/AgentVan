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
