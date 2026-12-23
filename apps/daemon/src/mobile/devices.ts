import { createHash, createHmac, randomBytes, randomInt, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { generateVAPIDKeys, sendNotification, type PushSubscription } from 'web-push';
import type { PairingCode, PhoneSession } from '@agentvan/shared';
import type { TurnResult } from '../sessions.ts';
import { WAIT_SECONDS } from './approvals.ts';
import { IOSPush, type IOSChannel, type Notification } from './iosPush.ts';
import type { ChatSummary } from '@agentvan/shared';

export const LIFETIME = 90 * 86400;
type Project = { id: string; path: string; directory: string; create?: boolean; gitHandoff?: boolean };
type Device = {
  id: string;
  name: string;
  paired: number;
  hash: string;
  canContinue?: boolean;
  draftSeed?: string;
  chatProjects?: Project[];
  projects?: Project[];
  reviews?: Project[];
  push?: PushSubscription | IOSChannel;
  activity?: string;
  watches?: { session: string; terminal: string; key: string }[];
  chatWatches?: { chat: string; grant: string }[];
};
type Settings = {
  origin: string;
  routing: boolean;
  googleReviews?: boolean;
  keys: ReturnType<typeof generateVAPIDKeys>;
  devices: Device[];
};

const digest = (token: string) => createHash('sha256').update(token).digest('hex');

export function validOrigin(origin: unknown): origin is string {
  return (
    typeof origin === 'string' &&
    /^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.ts\.net(:\d{1,5})?$/.test(origin) &&
    URL.canParse(origin) &&
    new URL(origin).origin === origin
  );
}

// A phone must never be able to direct the daemon to an arbitrary HTTP service.
export function subscription(value: unknown): PushSubscription | null {
  const { endpoint, keys } = (value ?? {}) as Partial<PushSubscription>;
  if (typeof endpoint !== 'string' || !URL.canParse(endpoint) || !keys) return null;
  const url = new URL(endpoint);
  if (
    url.protocol !== 'https:' ||
    url.port ||
    url.username ||
    url.password ||
    url.hash ||
    !['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com'].includes(url.hostname)
  )
    return null;
  if (
    typeof keys.auth !== 'string' ||
    !/^[\w-]{22}$/.test(keys.auth) ||
    typeof keys.p256dh !== 'string' ||
    !/^[\w-]{87}$/.test(keys.p256dh)
  )
    return null;
  return { endpoint: url.href, keys: { auth: keys.auth, p256dh: keys.p256dh } };
}

// Pin the selected directory so a replaced folder or retargeted symlink needs a fresh grant.
function directory(cwd: string) {
  try {
    if (!path.isAbsolute(cwd) || cwd.trim() !== cwd || fs.realpathSync(cwd) !== cwd) return;
    const stat = fs.statSync(cwd, { bigint: true });
    if (stat.isDirectory()) return [stat.dev, stat.ino, stat.birthtimeNs].join('/');
  } catch {
    return;
  }
}

export function available(project: Project) {
  return directory(project.path) === project.directory;
}

export function projectNames(grants: Project[]) {
  return grants.map(({ id, path: cwd }) => {
    const name = path.basename(cwd) || cwd;
    const duplicate = grants.some((g) => g.id !== id && path.basename(g.path) === name);
    if (!duplicate) return { id, name };
    const label = path.basename(path.dirname(cwd)) + '/' + name;
    const ambiguous = grants.some((g) => g.id !== id && g.path.endsWith('/' + label));
    return { id, name: ambiguous ? label + ' · ' + id.slice(0, 6) : label };
  });
}

export class Devices {
  private file: string;
  private lastTest = new Map<string, number>();
  private data: Settings | null = null;
  private code: (PairingCode & { attempts: number }) | null = null;
  onPaired?: (deviceId: string) => void;
  onRevoked?: (deviceId: string) => void;
  onAccessChanged?: () => void;

  constructor(
    home: string,
    private readonly deliver = sendNotification,
    readonly ios = new IOSPush(),
  ) {
    this.file = path.join(home, 'mobile.json');
    if (!fs.existsSync(this.file)) return;
    try {
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Settings | null;
      if (saved && validOrigin(saved.origin) && saved.keys?.publicKey && Array.isArray(saved.devices))
        this.data = saved;
    } catch {
      console.warn('[mobile] Cannot read mobile.json. Mobile access is off.');
    }
  }

  get origin() {
    return this.data?.origin ?? null;
  }
  // Bound to this mobile listener. Disabling access invalidates all pairings and rotates the ID.
  get machineId() {
    return digest(this.publicKey).slice(0, 32);
  }
  get publicKey() {
    return this.data!.keys.publicKey;
  }
  get routing() {
    return !!this.data?.routing;
  }
  get googleReviews() {
    return this.data?.googleReviews === true;
  }

  setGoogleReviews(enabled: boolean) {
    this.save({ ...this.data!, googleReviews: enabled });
  }

  get active() {
    return this.data?.devices.filter((d) => d.paired + LIFETIME * 1000 > Date.now()) ?? [];
  }

  private save(data: Settings | null) {
    const previous = this.data;
    const tmp = this.file + '.' + randomUUID();
    fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, this.file);
    this.data = data;
    for (const device of previous?.devices ?? []) {
      const old = device.push;
      if (device.activity && !data?.devices.some(d => d.activity === device.activity)) {
        this.lastCounts.delete(device.activity);
        this.ios.revoke(device.activity);
      }
      if (old && 'ios' in old && !data?.devices.some(d => d.push && 'ios' in d.push && d.push.ios === old.ios))
        this.ios.revoke(old.ios);
    }
  }

  enable(origin: string) {
    if (!validOrigin(origin)) throw new Error('Invalid Tailscale URL');
    if (origin !== this.origin) {
      this.code = null;
      this.save({ origin, routing: true, devices: [], keys: generateVAPIDKeys() });
    }
  }

  disable() {
    this.code = null;
    this.save(null);
  }

  route(routing: boolean) {
    this.save({ ...this.data!, routing });
  }

  invite(): PairingCode {
    const code = randomInt(100_000_000).toString().padStart(8, '0');
    const expires = Date.now() + 300_000;
    this.code = { code, expires, attempts: 5 };
    return { code, expires };
  }

  pair(code: unknown, name: unknown) {
    if (!this.code || this.code.expires <= Date.now() || this.code.attempts <= 0) return null;
    this.code.attempts--;
    if (this.code.code !== code) return null;
    this.code = null;
    const token = randomBytes(32).toString('hex');
    const device = {
      id: randomUUID(),
      paired: Date.now(),
      hash: digest(token),
      name: typeof name === 'string' && name.trim() ? name.trim().slice(0, 40) : 'Phone',
    };
    this.save({ ...this.data!, devices: [...this.active, device] });
    this.onPaired?.(device.id);
    return token;
  }

  identify(token?: string) {
    if (!token) return;
    const hash = digest(token);
    return this.active.find((d) => d.hash === hash);
  }

  revoke(id: string) {
    this.save({ ...this.data!, devices: this.active.filter((d) => d.id !== id) });
    this.onRevoked?.(id);
  }

  setContinue(id: string, canContinue: boolean) {
    this.save({ ...this.data!, devices: this.active.map(d => d.id === id ?
      { ...d, canContinue, draftSeed: canContinue ? d.draftSeed : undefined } : d) });
  }

  setDrafts(id: string, enabled: boolean) {
    this.save({ ...this.data!, devices: this.active.map(d => d.id === id && d.canContinue ?
      { ...d, draftSeed: enabled ? d.draftSeed ?? randomBytes(32).toString('base64') : undefined } : d) });
  }

  draftKeys(device: Device) {
    if (!device.canContinue || !device.draftSeed) return;
    const seed = Buffer.from(device.draftSeed, 'base64');
    return Object.fromEntries((device.chatProjects ?? []).filter(available).map(({ id }) =>
      [id, createHmac('sha256', seed).update(id).digest('base64')]));
  }

  allowProject(id: string, cwd: string, scope: 'projects' | 'reviews' | 'chatProjects' = 'projects') {
    const device = this.active.find((d) => d.id === id);
    if (!device) return false;
    let real: string;
    try {
      real = fs.realpathSync(cwd);
    } catch {
      return false;
    }
    const key = directory(real);
    if (!key) return false;
    const projects = (device[scope] ?? []).filter((p) => p.path !== real);
    projects.push({ id: randomUUID(), path: real, directory: key });
    this.save({ ...this.data!, devices: this.active.map((d) => (d.id === id ? { ...d, [scope]: projects } : d)) });
    this.onAccessChanged?.();
    return true;
  }

  setChatCreation(id: string, project: string, create: boolean) {
    return this.setChatAccess(id, project, { create });
  }

  setChatAccess(id: string, project: string, access: { create: boolean } | { gitHandoff: boolean }) {
    const device = this.active.find(d => d.id === id);
    if (!device?.chatProjects?.some(p => p.id === project && available(p))) return false;
    // Rotate the grant so disabling and re-enabling cannot revive a stale form.
    const chatProjects = device.chatProjects.map(p => p.id === project ? { ...p, id: randomUUID(), ...access } : p);
    this.save({ ...this.data!, devices: this.active.map(d => d.id === id ?
      { ...d, chatProjects, chatWatches: d.chatWatches?.filter(w => w.grant !== project) } : d) });
    this.onAccessChanged?.();
    return true;
  }

  removeProject(id: string, project: string, scope: 'projects' | 'reviews' | 'chatProjects' = 'projects') {
    this.save({
      ...this.data!,
      devices: this.active.map((d) => (d.id === id ? {
        ...d, [scope]: d[scope]?.filter((p) => p.id !== project),
        chatWatches: scope === 'chatProjects' ? d.chatWatches?.filter(w => w.grant !== project) : d.chatWatches,
      } : d)),
    });
    this.onAccessChanged?.();
  }

  private lastCounts = new Map<string, { working: number; waiting: number; at: number }>();
  private updating = new Set<string>();

  setActivity(id: string, activity?: string) {
    this.save({ ...this.data!, devices: this.active.map(d => d.id === id ? { ...d, activity } : d) });
    if (activity) this.lastCounts.delete(activity);
  }

  async syncActivities(chats: ChatSummary[], time = Date.now()) {
    await Promise.all(this.active.map(async device => {
      const channel = device.activity;
      if (!channel || this.updating.has(channel)) return;
      const shared = chats.filter(c => !c.archived &&
        device.chatProjects?.some(p => p.path === c.cwd && available(p)));
      const working = shared.filter(c => c.status === 'working').length;
      const waiting = shared.filter(c => c.status === 'approval').length;
      const last = this.lastCounts.get(channel);
      if (last && working === last.working && waiting === last.waiting &&
          (!working && !waiting || time - last.at < 540000)) return;
      this.updating.add(channel);
      // Even a failed start may have reached Apple. Reconcile on the next tick,
      // including zero counts when the job ended during a request.
      this.lastCounts.delete(channel);
      try {
        const ok = await this.ios.activity(channel, working, waiting);
        if (!this.active.some(d => d.id === device.id && d.activity === channel)) return;
        if (ok) this.lastCounts.set(channel, { working, waiting, at: time });
        else this.setActivity(device.id);
      } catch {
        // A 202 while waiting for a token or a transient outage retries fresh counts.
      } finally { this.updating.delete(channel); }
    }));
  }

  subscribe(id: string, push?: Device['push']) {
    this.save({ ...this.data!, devices: this.active.map((d) => (d.id === id ? { ...d, push } : d)) });
  }

  watchChat(id: string, chat: string, grant: string, enabled: boolean) {
    const device = this.active.find(d => d.id === id);
    if (!device?.push || !device.chatProjects?.some(p => p.id === grant && available(p))) return false;
    const chatWatches = (device.chatWatches ?? []).filter(w => w.chat !== chat &&
      device.chatProjects?.some(p => p.id === w.grant));
    if (enabled) chatWatches.push({ chat, grant });
    this.save({ ...this.data!, devices: this.active.map(d => d.id === id ? { ...d, chatWatches } : d) });
    this.onAccessChanged?.();
    return true;
  }

  notifyChatResult(chat: string, cwd: string, result: TurnResult) {
    for (const device of this.active) {
      const watch = device.chatWatches?.find(w => w.chat === chat);
      if (device.push && watch && device.chatProjects?.some(p => p.id === watch.grant && p.path === cwd && available(p)))
        void this.send(device, { chat, result }).catch(() => console.warn('[mobile] Push delivery failed.'));
    }
  }

  watch(id: string, target: PhoneSession, enabled: boolean, open: PhoneSession[]) {
    const device = this.active.find((d) => d.id === id);
    if (!device || (enabled && !device.push)) return false;
    // Drop old bindings when preferences change. A new thread in the same tab starts unfollowed.
    const watches = (device.watches ?? []).filter(
      (w) =>
        open.some((s) => s.id === w.session && s.terminalId === w.terminal) && (enabled || w.session !== target.id),
    );
    if (enabled && !watches.some((w) => w.session === target.id))
      watches.push({ session: target.id, terminal: target.terminalId, key: randomUUID() });
    this.save({ ...this.data!, devices: this.active.map((d) => (d.id === id ? { ...d, watches } : d)) });
    this.onAccessChanged?.();
    return true;
  }

  notifyTurn(session: string, terminal: string, result: TurnResult) {
    for (const device of this.active) {
      const watch = device.watches?.find((w) => w.session === session && w.terminal === terminal);
      if (device.push && watch)
        void this.send(device, { watch: watch.key, result }).catch(() =>
          console.warn('[mobile] Push delivery failed.'),
        );
    }
  }

  notifyChat(chat: string, cwd: string, question: boolean) {
    if (!this.routing) return;
    for (const device of this.active) {
      if (device.push && device.canContinue && device.chatProjects?.some(p => p.path === cwd && available(p)))
        void this.send(device, { chat, question }).catch(() => console.warn('[mobile] Push delivery failed.'));
    }
  }

  notify(id: string, question = false) {
    for (const device of this.active) {
      if (device.push && (!question || device.canContinue))
        void this.send(device, { id, question }).catch(() => console.warn('[mobile] Push delivery failed.'));
    }
  }

  async testPush(token: string) {
    const device = this.identify(token);
    if (!device?.push || (this.lastTest.get(device.id) ?? 0) + 30000 > Date.now()) return false;
    this.lastTest.set(device.id, Date.now());
    return this.send(device, { test: true });
  }

  private async send(device: Device, payload: Notification) {
    const push = device.push;
    if (!push) return false;
    if ('ios' in push) {
      const accepted = await this.ios.send(push.ios, payload);
      if (!accepted && this.active.some(d => d.id === device.id && d.push === push)) this.subscribe(device.id);
      return accepted;
    }
    try {
      await this.deliver(push, JSON.stringify(payload), {
        TTL: 'result' in payload ? 3600 : WAIT_SECONDS,
        urgency: 'high',
        timeout: 8000,
        vapidDetails: { subject: this.origin!, ...this.data!.keys },
      });
      return true;
    } catch (err) {
      if ([404, 410].includes((err as { statusCode: number }).statusCode) && this.active.includes(device)) {
        this.subscribe(device.id);
        return false;
      } else throw err;
    }
  }
}
