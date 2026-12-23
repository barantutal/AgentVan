import { randomBytes } from 'node:crypto';
import type { TurnResult } from '../sessions.ts';

export type IOSChannel = { ios: string };
export type Notification = { chat?: string; watch?: string; id?: string; question?: boolean; result?: TurnResult; test?: boolean };
type Link = { chat: string } | { watch: string } | { request: string };

export function iosChannel(input: unknown): IOSChannel | undefined {
  const channel = (input as { channel?: unknown })?.channel;
  if (typeof channel === 'string' && /^[a-f0-9]{64}$/.test(channel)) return { ios: channel };
}

// Keep navigation targets local. A ref is meaningful only to the paired
// device and only while the corresponding request, watch or grant exists.
export class IOSPush {
  private links = new Map<string, { channel: string; target: Link; expires: number }>();
  private readonly request: typeof fetch;
  constructor(request = fetch) { this.request = request; }

  private async post(path: 'send' | 'revoke', data: object) {
    const response = await this.request('https://push.barantutal.com.tr/v1/' + path, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(data),
    });
    await response.body?.cancel();
    if (response.status === 410) return false;
    if (response.status !== 204) throw new Error('iOS notification unavailable');
    return true;
  }

  activity(channel: string, working: number, waiting: number) {
    return this.post('send', { channel, activity: 'counts', working, waiting });
  }

  resolve(channel: string, ref: string) {
    const item = this.links.get(ref);
    if (item?.channel === channel && item.expires > Date.now()) return item.target;
  }

  revoke(channel: string) {
    for (const [ref, item] of this.links) if (item.channel === channel) this.links.delete(ref);
    void this.post('revoke', { channel }).catch(() => console.warn('[mobile] iOS channel cleanup unavailable.'));
  }

  async send(channel: string, payload: Notification) {
    const event = payload.test ? 'test' : payload.result ?? (payload.question ? 'question' : 'approval');
    const ref = randomBytes(16).toString('hex');
    const target = payload.chat ? { chat: payload.chat } : payload.watch ? { watch: payload.watch } :
      payload.id ? { request: payload.id } : undefined;
    if (target) {
      for (const [key, item] of this.links) if (item.expires <= Date.now()) this.links.delete(key);
      if (this.links.size >= 1024) this.links.delete(this.links.keys().next().value!);
      this.links.set(ref, { channel, target, expires: Date.now() + 3600000 });
    }
    return this.post('send', { channel, event, ref });
  }
}
