import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const cookie = '__Host-agentvan_phone';
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const secret = /^[a-f0-9]{64}$/;
const imageIdRe = /^[A-Za-z0-9_-]{16,64}$/;
const imageMimes = ['image/png', 'image/jpeg', 'image/webp'];
const imageStatuses = ['ready', 'missing', 'unsupported', 'denied', 'oversized', 'invalid'];
const MAX_REMOTE_IMAGE_BYTES = 16 * 1024 * 1024;
const text = value => typeof value === 'string';
const policies = ['send', 'send-safe', 'stop', 'decide', 'queue', 'steer'];

function sanitizeRemoteImage(img) {
  if (!img || !text(img.id) || !imageIdRe.test(img.id) || !text(img.href) || !text(img.caption) ||
      !text(img.filename) || !imageStatuses.includes(img.status)) return null;
  const out = { id: img.id, href: img.href, caption: img.caption, filename: img.filename, status: img.status };
  if (img.status === 'ready') {
    if (!imageMimes.includes(img.mime) || !Number.isInteger(img.width) || img.width < 1 ||
        !Number.isInteger(img.height) || img.height < 1) return null;
    out.mime = img.mime;
    out.width = img.width;
    out.height = img.height;
    if (Number.isInteger(img.bytes) && img.bytes > 0) out.bytes = img.bytes;
  } else if (text(img.reason)) {
    out.reason = img.reason;
  }
  return out;
}

export function machineOrigin(value) {
  if (!text(value) || !/^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.ts\.net(:[0-9]{1,5})?\/?$/i.test(value)) return;
  if (!URL.canParse(value)) return;
  const url = new URL(value);
  if (url.port !== '0') return url.origin;
}

function validChat(c) {
  return c && text(c.id) && uuid.test(c.id) && text(c.grant) && text(c.turnId) &&
    text(c.title) && text(c.project) && text(c.model) && text(c.updatedAt) &&
    ['codex', 'claude-code', 'antigravity'].includes(c.agent) &&
    ['working', 'approval', 'stopping', 'ready', 'error', 'stopped'].includes(c.status) &&
    (c.action == null || policies.includes(c.action));
}

function validRequest(p) {
  if (!p) return true;
  if (!text(p.id)) return false;
  switch (p.tool) {
    case 'Edit':
    case 'Write':
      return text(p.path) && text(p.after) && (p.before == null || text(p.before));
    case 'Patch':
      return Array.isArray(p.changes) && p.changes.length > 0 && p.changes.every(c =>
        text(c.path) && text(c.diff) && text(c.kind) && (c.moveTo == null || text(c.moveTo)));
    case 'AskUserQuestion':
      return Array.isArray(p.questions) && p.questions.length > 0 && p.questions.every(q =>
        text(q.id) && text(q.question) && Array.isArray(q.options) &&
        q.options.every(o => text(o.label) && (o.description == null || text(o.description))));
    default: return false;
  }
}

// Parse remote responses before giving them to the trusted panel. Never forward /state
// wholesale: it also contains session information, device preferences and draft keys.
function result(op, data) {
  if (op === 'machinePatch' && text(data.turnId) && text(data.grant) && text(data.base) &&
      /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(data.base) && text(data.patch) && data.patch &&
      Buffer.byteLength(data.patch) <= 96 * 1024)
    return { turnId: data.turnId, grant: data.grant, base: data.base, patch: data.patch };
  if (op === 'receiveGit' && typeof data.applied === 'boolean') return { applied: data.applied };
  if (op === 'handoff' && text(data.turnId) && text(data.grant) && typeof data.readOnly === 'boolean' &&
      text(data.prompt) && data.prompt.length <= 4000)
    return { turnId: data.turnId, grant: data.grant, prompt: data.prompt, readOnly: data.readOnly };
  if (op === 'summary' && Array.isArray(data.chats) && data.chats.every(validChat)) {
    const resources = {};
    for (const key of ['cpu', 'ram', 'disk']) {
      const value = data.resources?.[key];
      if (Number.isInteger(value) && value >= 0 && value <= 100) resources[key] = value;
    }
    return { chats: data.chats, canCreate: data.canCreateChat === true, canContinue: data.canContinue === true,
      ...(Object.keys(resources).length ? { resources } : {}) };
  }
  if (op === 'history' && text(data.turnId) && Array.isArray(data.messages) &&
      data.messages.every(m => ['user', 'assistant'].includes(m.kind) && text(m.text) &&
        (m.turnKey == null || text(m.turnKey)) &&
        (m.itemId == null || text(m.itemId)) &&
        (m.images == null || (Array.isArray(m.images) && m.images.every(img => sanitizeRemoteImage(img) !== null))) &&
        (!m.activity || (Array.isArray(m.activity) && m.activity.every(text)))) &&
      (data.before == null || Number.isSafeInteger(data.before)) && validRequest(data.pending)) {
    return {
      ...data,
      messages: data.messages.map(m => m.images
        ? { ...m, images: m.images.map(sanitizeRemoteImage) }
        : m),
    };
  }
  if (op === 'options' && text(data.ticket) && Array.isArray(data.projects) && Array.isArray(data.agents) &&
      data.projects.every(p => text(p.id) && text(p.name)) && data.agents.every(a =>
        text(a.agent) && Array.isArray(a.models) && a.models.every(m => text(m.label) && text(m.value)))) return data;
  if (op === 'create' && text(data.id) && uuid.test(data.id)) return { id: data.id };
  if (op === 'act' && data.ok === true) return { ok: true };
  throw new Error('Unexpected response');
}

function route(op, chat, before, body, imageId, variant) {
  if (op === 'summary') return '/api/state';
  if (op === 'options') return '/api/chats/options';
  if (op === 'receiveGit' && text(body?.ticket) && text(body.project) && text(body.base)) return '/api/handoff-git';
  if (op === 'create' && body && text(body.prompt) && text(body.ticket)) return '/api/chats';
  if (!text(chat) || !uuid.test(chat)) return;
  if (op === 'handoff') return '/api/chat/' + chat + '/handoff';
  if (op === 'machinePatch') return '/api/chat/' + chat + '/machine-patch';
  if (op === 'chatImage' && text(imageId) && imageIdRe.test(imageId)) {
    const v = variant === 'thumb' || variant === 'original' ? '?variant=' + variant : '';
    return '/api/chat/' + chat + '/images/' + imageId + v;
  }
  if (op === 'history') {
    if (before == null) return '/api/chat/' + chat;
    if (Number.isSafeInteger(before) && before > 0) return '/api/chat/' + chat + '?before=' + before;
  }
  if (op === 'act' && policies.includes(body?.action) && text(body.grant) && text(body.turnId))
    return '/api/chat/' + chat;
}

async function readBinary(response, limit) {
  const chunks = [];
  let bytes = 0;
  for await (const part of response.body) {
    bytes += part.length;
    if (bytes > limit) throw new Error('Response too large');
    chunks.push(part);
  }
  return Buffer.concat(chunks, bytes);
}

async function json(response) {
  const chunks = [];
  let bytes = 0;
  for await (const part of response.body) {
    bytes += part.length;
    if (bytes > 8 * 1024 * 1024) throw new Error('Response too large');
    chunks.push(part);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

// No renderer-supplied URLs after pairing, no remote scripts or browser sessions.
// Persist the credential together with its origin so a file edit cannot redirect it.
export function machineClient(home, storage, request = fetch) {
  const file = path.join(home, 'desktop-machines.json');
  const hosts = new Map();
  const pairing = new Set();
  let loaded = false;
  const canSave = () => storage.isEncryptionAvailable() &&
    !['basic_text', 'unknown'].includes(storage.getSelectedStorageBackend?.());
  function load() {
    if (loaded) return;
    if (fs.existsSync(file)) {
      for (const item of JSON.parse(fs.readFileSync(file, 'utf8'))) {
        if (uuid.test(item.id) && text(item.origin) && machineOrigin(item.origin) === item.origin && text(item.encrypted))
          hosts.set(item.id, { id: item.id, origin: item.origin, encrypted: item.encrypted });
      }
    }
    loaded = true;
  }
  function save(entries) {
    const tmp = file + '.' + randomUUID();
    const saved = entries.filter(h => h.encrypted).map(({ id, origin, encrypted }) => ({ id, origin, encrypted }));
    fs.writeFileSync(tmp, JSON.stringify(saved), { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, file);
  }
  function tokenFor(host) {
    if (host.token) return host.token;
    if (!canSave()) return;
    const value = storage.decryptString(Buffer.from(host.encrypted, 'base64'));
    const saved = JSON.parse(value);
    if (saved.origin === host.origin && secret.test(saved.token)) return saved.token;
  }
  function list() {
    return [...hosts.values()].map(({ id, origin, encrypted }) => ({ id, origin, saved: !!encrypted }));
  }
  async function send(origin, endpoint, token, body) {
    const headers = { Origin: origin };
    if (token) headers.Cookie = cookie + '=' + token;
    if (body) headers['Content-Type'] = 'application/json';
    return request(origin + endpoint, {
      method: body ? 'POST' : 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(10000),
      body: body ? JSON.stringify(body) : undefined,
    });
  }
  async function pair(input) {
    const origin = machineOrigin(input.origin);
    if (!origin || !text(input.code) || !/^\d{8}$/.test(input.code)) return { error: 'invalid' };
    if (pairing.has(origin)) return { error: 'busy' };
    const previous = [...hosts.values()].find(h => h.origin === origin);
    if (previous?.id !== input.replace) return { error: 'duplicate' };
    pairing.add(origin);
    try {
      const response = await send(origin, '/pair', null, { code: input.code, name: 'AgentVan Desktop' });
      await response.body?.cancel();
      if (!response.ok) return { error: response.status === 400 ? 'code' : 'offline' };
      const token = response.headers.getSetCookie().find(s => s.startsWith(cookie + '='))?.split(';')[0].slice(cookie.length + 1);
      if (!token || !secret.test(token)) return { error: 'invalid' };
      const host = { id: randomUUID(), origin };
      try {
        if (canSave()) {
          host.encrypted = storage.encryptString(JSON.stringify({ origin, token })).toString('base64');
        } else host.token = token;
        const entries = [...hosts.values()].filter(h => h !== previous);
        save([...entries, host]);
      } catch {
        return { error: 'saveFailed' };
      }
      if (previous) hosts.delete(previous.id);
      hosts.set(host.id, host);
      return { data: { id: host.id, machines: list() } };
    } finally {
      pairing.delete(origin);
    }
  }
  return async function handle(input) {
    try { load(); } catch { return { error: 'storage' }; }
    const { op, id, chat, before, body, imageId, variant } = input ?? {};
    try {
      if (op === 'list') return { data: list() };
      if (op === 'pair') return await pair(input);
      const host = hosts.get(id);
      if (!host) return { error: 'removed' };
      if (op === 'forget') {
        if (pairing.has(host.origin)) return { error: 'busy' };
        save([...hosts.values()].filter(h => h !== host));
        hosts.delete(id);
        return { data: list() };
      }
      const endpoint = route(op, chat, before, body, imageId, variant);
      if (!endpoint) return { error: 'invalid' };
      let token;
      try { token = tokenFor(host); } catch { return { error: 'storage' }; }
      if (!token) return { error: 'storage' };
      const write = op === 'act' || op === 'create' || op === 'receiveGit';
      const response = await send(host.origin, endpoint, token, write ? body : undefined);
      if (!response.ok) {
        await response.body?.cancel();
        if (op === 'handoff' && response.status === 404) return { error: 'handoffUnavailable' };
        if (op === 'handoff' && response.status === 409) return { error: 'handoffBusy' };
        if (op === 'machinePatch' || op === 'receiveGit') {
          if (response.status === 403) return { error: 'gitDenied' };
          if (response.status === 404) return { error: 'handoffUnavailable' };
          if (response.status === 422) return { error: op === 'machinePatch' ? 'gitSource' : 'gitDestination' };
        }
        return { error: ({ 401: 'unpaired', 403: 'denied', 404: 'missing', 409: 'changed', 400: 'invalid' })[response.status] ?? 'offline' };
      }
      if (op === 'chatImage') {
        const mime = String(response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
        if (!imageMimes.includes(mime)) {
          await response.body?.cancel();
          return { error: 'invalid' };
        }
        const buf = await readBinary(response, MAX_REMOTE_IMAGE_BYTES);
        return hosts.get(id) === host ? { data: { mime, data: buf.toString('base64') } } : { error: 'removed' };
      }
      const data = result(op, await json(response));
      return hosts.get(id) === host ? { data } : { error: 'removed' };
    } catch {
      return { error: op === 'forget' ? 'storage' : 'offline' };
    }
  };
}
