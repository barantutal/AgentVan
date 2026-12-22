import { phoneChatText, type PhoneChat } from '@agentvan/shared';

export interface PendingText {
  id: string;
  chat: string;
  grant: string;
  turnId: string;
  action: 'send' | 'queue';
  text: string;
  status: 'waiting' | 'sending' | 'review' | 'unknown';
}

// An explicit offline send is valid only for the exact turn the user saw.
// Keep the entries in memory. Never retry an ambiguous POST automatically.
export class PhoneOutbox {
  private items: PendingText[] = [];
  private listeners = new Set<() => void>();
  snapshot = () => this.items;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  private update(items: PendingText[]) {
    this.items = items;
    this.listeners.forEach(listener => listener());
  }
  add(chat: PhoneChat, raw: string) {
    const text = phoneChatText(raw);
    const action = chat.action === 'send' ? 'send' : chat.canQueue ? 'queue' : undefined;
    if (!action || !text || this.items.length >= 10) return false;
    this.update([...this.items, { id: crypto.randomUUID(), chat: chat.id, grant: chat.grant,
      turnId: chat.turnId, text, action, status: 'waiting' }]);
    return true;
  }
  remove(id: string) {
    this.update(this.items.filter(item => item.id !== id || item.status === 'sending'));
  }
  reconcile(chats: PhoneChat[]) {
    const kept = this.items.filter(item => chats.some(c => c.id === item.chat && c.grant === item.grant));
    if (kept.length !== this.items.length) this.update(kept);
  }
  async dispatch(chats: PhoneChat[], post: (item: PendingText) => Promise<void>) {
    if (this.items.some(i => i.status === 'sending')) return;
    // One request per fresh state snapshot. A blocked entry holds only its own chat.
    const seen = new Set<string>();
    for (const entry of this.items) {
      if (seen.has(entry.chat)) continue;
      seen.add(entry.chat);
      if (entry.status !== 'waiting') continue;
      const chat = chats.find(c => c.id === entry.chat && c.grant === entry.grant);
      const set = (status: PendingText['status']) => this.update(this.items.map(i =>
        i.id === entry.id ? { ...i, status } : i));
      if (!chat || chat.turnId !== entry.turnId ||
          (entry.action === 'send' ? chat.action !== 'send' : !chat.canQueue || (chat.queuedCount ?? 0) >= 10)) {
        set('review');
        continue;
      }
      set('sending');
      try {
        await post(entry);
        this.update(this.items.filter(i => i.id !== entry.id));
      } catch {
        set('unknown');
      }
      return;
    }
  }
}

export const outbox = new PhoneOutbox();
