const prefix = 'agentvan.phoneDraft.v1:';
const bytes = new TextEncoder();
const decode = (value: string) => Uint8Array.from(atob(value), char => char.charCodeAt(0));
type Entry = { secret: string; revision: number };

// Keys exist only during an authorized session. A pending read or write loses
// its place as soon as the user edits, sends or loses access to the chat.
export class PhoneDraftStorage {
  private entries = new Map<string, Entry>();
  constructor(private storage: () => Storage, private failed: () => void) {}

  async sync(allowed: Map<string, string>, current: (id: string) => string | undefined,
             restore: (id: string, text: string) => void) {
    try {
      const storage = this.storage();
      for (const [id, entry] of this.entries) {
        if (allowed.get(id) !== entry.secret) this.entries.delete(id);
      }
      for (let i = storage.length - 1; i >= 0; i--) {
        const name = storage.key(i);
        if (name?.startsWith(prefix) && !allowed.has(name.slice(prefix.length))) storage.removeItem(name);
      }
      const loading: Promise<void>[] = [];
      for (const [id, secret] of allowed) {
        if (this.entries.has(id)) continue;
        const entry = { secret, revision: 0 };
        this.entries.set(id, entry);
        const text = current(id);
        const saved = storage.getItem(prefix + id);
        if (text !== undefined) loading.push(this.write(id, text));
        else if (saved) loading.push(this.read(id, saved, entry, restore));
      }
      await Promise.all(loading);
    } catch {
      this.entries.clear();
      if (allowed.size) this.failed();
    }
  }

  private async read(id: string, saved: string, entry: Entry, restore: (id: string, text: string) => void) {
    try {
      const key = await crypto.subtle.importKey('raw', decode(entry.secret), 'AES-GCM', false, ['decrypt']);
      const encrypted = decode(saved);
      const data = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: encrypted.slice(0, 12),
        additionalData: bytes.encode(id) }, key, encrypted.slice(12));
      const text = new TextDecoder().decode(data);
      if (this.entries.get(id) === entry && !entry.revision && text.length <= 4000) restore(id, text);
    } catch {
      if (this.entries.get(id) === entry && !entry.revision) {
        this.storage().removeItem(prefix + id);
        this.failed();
      }
    }
  }

  async write(id: string, text: string) {
    const entry = this.entries.get(id);
    if (!entry) return;
    const revision = ++entry.revision;
    try {
      if (!text) return this.storage().removeItem(prefix + id);
      const key = await crypto.subtle.importKey('raw', decode(entry.secret), 'AES-GCM', false, ['encrypt']);
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: bytes.encode(id) },
        key, bytes.encode(text));
      if (this.entries.get(id) !== entry || entry.revision !== revision) return;
      this.storage().setItem(prefix + id, btoa(String.fromCharCode(...iv, ...new Uint8Array(data))));
    } catch {
      if (this.entries.get(id) === entry && entry.revision === revision) this.failed();
    }
  }
}
