import { createHash, createPrivateKey, randomBytes, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect } from 'node:http2';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const messages = {
  question: 'An agent has a question.',
  approval: 'An agent is waiting for permission.',
  done: 'An agent finished a turn.',
  stopped: 'An agent stopped before finishing.',
  failed: 'An agent encountered an error.',
  test: 'Test notification received.',
};
const hash = input => createHash('sha256').update(input).digest('hex');
const encode = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
const now = () => Math.floor(Date.now() / 1000);

export function provider(key, kid, team, topic) {
  if (key.asymmetricKeyDetails?.namedCurve !== 'prime256v1' || !/^[A-Z0-9]{10}$/.test(kid) ||
      !/^[A-Z0-9]{10}$/.test(team) || !/^[a-z0-9.-]+$/i.test(topic)) throw Error('Invalid APNs configuration');
  let expires = 0, auth, session;
  return async (token, event, ref, activity, route) => {
    if (expires <= now()) {
      const iat = now();
      const unsigned = encode({ alg: 'ES256', kid }) + '.' + encode({ iss: team, iat });
      const signature = sign('sha256', Buffer.from(unsigned), { key, dsaEncoding: 'ieee-p1363' });
      auth = 'bearer ' + unsigned + '.' + signature.toString('base64url');
      expires = iat + 2700;
    }
    if (!session || session.closed || session.destroyed) {
      const client = connect('https://api.push.apple.com');
      session = client;
      client.on('error', () => client.destroy());
      client.on('goaway', () => client.close());
      client.setTimeout(90000, () => client.close());
    }
    return new Promise((resolve, reject) => {
      const stream = session.request({
        ':method': 'POST', ':path': '/3/device/' + token, authorization: auth,
        'apns-topic': activity ? topic + '.push-type.liveactivity' : topic,
        'apns-push-type': activity ? 'liveactivity' : 'alert',
        'apns-priority': activity && event === 'update' && !activity.waiting ? '5' : '10',
        'apns-expiration': String(now() + (activity ? (event === 'end' ? 900 : 60) :
          ['approval', 'question', 'test'].includes(event) ? 90 : 3600)),
      });
      let status, body = '';
      const timer = setTimeout(() => { stream.close(); reject(Error('Timeout')); }, 6500);
      stream.on('response', headers => { status = headers[':status']; });
      stream.setEncoding('utf8');
      stream.on('data', chunk => { body += chunk; });
      stream.on('error', reject);
      stream.on('close', () => { clearTimeout(timer); if (!status) reject(Error('Closed')); });
      stream.on('end', () => {
        if (status === 200) return resolve(204);
        let reason;
        try { reason = JSON.parse(body).reason; } catch {}
        if (status === 410 || reason === 'BadDeviceToken') return resolve(410);
        console.warn('APNs rejected alert', status, /^[A-Za-z]+$/.test(reason ?? '') ? reason : 'Unknown');
        resolve(502);
      });
      if (activity) return stream.end(JSON.stringify(activityPayload(event, activity)));
      const aps = { alert: { title: 'AgentVan', body: messages[event] }, sound: 'default' };
      stream.end(JSON.stringify(event === 'test' ? { aps } : { aps, ref, route }));
    });
  };
}

export function activityPayload(event, { timestamp, working, waiting, run }) {
  const aps = { timestamp, event, 'content-state': { updated: timestamp * 1000, working, waiting } };
  if (event === 'start') Object.assign(aps, {
    'attributes-type': 'ChatActivityAttributes', attributes: { run }, 'input-push-token': 1,
    alert: { title: 'AgentVan', body: 'Shared chats are active.' },
  });
  if (event === 'end') aps['dismissal-date'] = timestamp - 1;
  else aps['stale-date'] = timestamp + 900;
  return { aps };
}

// Separate capabilities and token lifetimes for ActivityKit and ordinary alerts.
// A random run binds a late update token to exactly one push-to-start request.
function activities(db, deliver) {
  db.exec(`CREATE TABLE IF NOT EXISTS activities (
    id TEXT PRIMARY KEY, start TEXT UNIQUE NOT NULL, expires INTEGER NOT NULL,
    run TEXT, token TEXT, stamp INTEGER DEFAULT 0, working INTEGER, waiting INTEGER, muted INTEGER DEFAULT 0)`);
  const busy = new Set();
  const validToken = value => typeof value === 'string' && /^(?:[a-f0-9]{2}){16,256}$/.test(value);
  const count = value => Number.isInteger(value) && value >= 0 && value <= 1000000;
  const clear = db.prepare('UPDATE activities SET run=NULL,token=NULL,stamp=0,working=NULL,waiting=NULL,muted=0 WHERE id=?');
  return async (path, id, input) => {
    const { token, run, working, waiting } = input;
    if (path === '/v1/register' && input.activity === 'start') {
      if (!validToken(token)) return 400;
      if (db.prepare('SELECT COUNT(*) AS n FROM activities').get().n >= 50000) return 503;
      db.prepare(`INSERT OR REPLACE INTO activities(id,start,expires) VALUES (?,?,?)
        ON CONFLICT(id) DO UPDATE SET start=excluded.start,expires=excluded.expires`)
        .run(id, token, now() + 90 * 86400);
      return 204;
    }
    const row = db.prepare('SELECT * FROM activities WHERE id=? AND expires>?').get(id, now());
    if (!row) return 410;
    if (path === '/v1/register') {
      if (input.activity === 'rotate') {
        if (!validToken(token)) return 400;
        db.prepare('UPDATE activities SET start=?,expires=? WHERE id=?').run(token, now() + 90 * 86400, id);
        return 204;
      }
      if (!row.run || row.run !== run) return 410;
      if (input.activity === 'dismiss') {
        db.prepare('UPDATE activities SET token=NULL,muted=1 WHERE id=?').run(id);
        return 204;
      }
      if (input.activity !== 'token' || !validToken(token)) return 400;
      db.prepare('UPDATE activities SET token=? WHERE id=?').run(token, id);
      return 204;
    }
    if (input.activity !== 'counts' || !count(working) || !count(waiting) ||
        Object.keys(input).some(k => !['channel','activity','working','waiting'].includes(k))) return 400;
    if (busy.has(id)) return 202;
    const idle = working + waiting === 0;
    if (row.muted || (idle && !row.run)) {
      if (idle) clear.run(id);
      return 204;
    }
    const timestamp = now();
    // The app may still be waking to register the per-activity token. The
    // desktop retries the latest counts, even if the job has already finished.
    if (row.run && !row.token) {
      if (timestamp - row.stamp < 120) return 202;
      if (idle) clear.run(id);
      return 204;
    }
    if (row.working === working && row.waiting === waiting && timestamp - row.stamp < 480) return 204;
    if (timestamp <= row.stamp) return 202;
    const event = idle ? 'end' : row.run ? 'update' : 'start';
    const key = row.run ?? randomBytes(16).toString('hex');
    busy.add(id);
    try {
      const status = await deliver(row.token ?? row.start, event, undefined, { timestamp, working, waiting, run: key });
      if (status === 410) {
        if (event === 'start') {
          const deleted = db.prepare('DELETE FROM activities WHERE id=? AND start=?').run(id, row.start);
          return deleted.changes ? 410 : 202;
        }
        if (!idle) {
          const muted = db.prepare('UPDATE activities SET muted=1 WHERE id=? AND token=?').run(id, row.token);
          return muted.changes ? 204 : 202;
        }
      } else if (status !== 204) return status;
      if (idle) clear.run(id);
      else db.prepare('UPDATE activities SET run=?,stamp=?,working=?,waiting=? WHERE id=?')
        .run(key, timestamp, working, waiting, id);
      return 204;
    } finally { busy.delete(id); }
  };
}

// The phone registers a random channel. Only its paired desktop learns the
// sending capability. Never accept a host, topic or display text from a caller.
export function gateway(db, deliver) {
  db.exec('PRAGMA secure_delete=ON; CREATE TABLE IF NOT EXISTS phones (id TEXT PRIMARY KEY, token TEXT UNIQUE NOT NULL, expires INTEGER NOT NULL, recent TEXT)');
  const live = activities(db, deliver);
  const limits = new Map();
  const reset = setInterval(() => limits.clear(), 60000).unref();
  const prune = () => {
    db.prepare('DELETE FROM phones WHERE expires <= ?').run(now());
    db.prepare('DELETE FROM activities WHERE expires <= ?').run(now());
  };
  prune();
  const expiry = setInterval(prune, 3600000).unref();
  const server = createServer({ requestTimeout: 10000, headersTimeout: 8000 }, async (req, res) => {
    const reply = code => { res.writeHead(code, { 'cache-control': 'no-store' }); res.end(); };
    if (req.method === 'GET' && req.url === '/health') return reply(204);
    if (req.method !== 'POST' || !['/v1/register', '/v1/send', '/v1/revoke'].includes(req.url)) return reply(404);
    if (req.headers['content-type'] !== 'application/json' || req.headers.origin) return reply(403);
    let input, raw = '';
    try {
      req.setEncoding('utf8');
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 1024) return reply(413);
      }
      input = JSON.parse(raw);
    } catch { return reply(400); }
    if (typeof input?.channel !== 'string' || !/^[a-f0-9]{64}$/.test(input.channel)) return reply(400);
    const id = hash(input.channel);
    try {
      if (req.url === '/v1/revoke') {
        db.prepare('DELETE FROM activities WHERE id=?').run(id);
        db.prepare('DELETE FROM phones WHERE id=?').run(id);
        return reply(204);
      }
      if (input.activity !== undefined) {
        const sent = limits.get(id) ?? 0;
        if (sent >= 40) return reply(429);
        limits.set(id, sent + 1);
        return reply(await live(req.url, id, input));
      }
      if (req.url === '/v1/register') {
        if (typeof input.token !== 'string' || !/^(?:[a-f0-9]{2}){16,128}$/.test(input.token)) return reply(400);
        if (db.prepare('SELECT COUNT(*) AS n FROM phones').get().n >= 50000) return reply(503);
        db.prepare('INSERT OR REPLACE INTO phones(id,token,expires) VALUES (?,?,?)').run(id, input.token, now() + 90 * 86400);
        return reply(204);
      }
      if (typeof input.event !== 'string' || !Object.hasOwn(messages, input.event) ||
          typeof input.ref !== 'string' || !/^[a-f0-9]{32}$/.test(input.ref)) return reply(400);
      const phone = db.prepare('SELECT * FROM phones WHERE id=? AND expires>?').get(id, now());
      if (!phone) return reply(410);
      if (phone.recent === input.ref) return reply(204);
      const sent = limits.get(id) ?? 0;
      if (sent >= 15) return reply(429);
      limits.set(id, sent + 1);
      // An opaque routing hint lets the app resolve the ref only on the sending machine.
      const status = await deliver(phone.token, input.event, input.ref, undefined, id.slice(0, 32));
      if (status === 410) db.prepare('DELETE FROM phones WHERE id=? AND token=?').run(id, phone.token);
      if (status === 204) db.prepare('UPDATE phones SET recent=? WHERE id=?').run(input.ref, id);
      reply(status);
    } catch { reply(502); }
  });
  server.on('close', () => { clearInterval(expiry); clearInterval(reset); });
  return server;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077);
  const { APNS_KEY_ID, APNS_TEAM_ID, APNS_TOPIC } = process.env;
  const send = provider(createPrivateKey(readFileSync('/run/secrets/apns.p8')), APNS_KEY_ID, APNS_TEAM_ID, APNS_TOPIC);
  gateway(new DatabaseSync('/data/phones.sqlite'), send).listen(8080, '0.0.0.0');
}
