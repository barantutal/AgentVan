import { createHash, createPrivateKey, sign } from 'node:crypto';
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
  return async (token, event, ref) => {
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
        'apns-topic': topic, 'apns-push-type': 'alert', 'apns-priority': '10',
        'apns-expiration': String(now() + (['approval', 'question', 'test'].includes(event) ? 90 : 3600)),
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
      const aps = { alert: { title: 'AgentVan', body: messages[event] }, sound: 'default' };
      stream.end(JSON.stringify(event === 'test' ? { aps } : { aps, ref }));
    });
  };
}

// The phone registers a random channel. Only its paired desktop learns the
// sending capability. Never accept a host, topic or display text from a caller.
export function gateway(db, deliver) {
  db.exec('PRAGMA secure_delete=ON; CREATE TABLE IF NOT EXISTS phones (id TEXT PRIMARY KEY, token TEXT UNIQUE NOT NULL, expires INTEGER NOT NULL, recent TEXT)');
  const limits = new Map();
  const reset = setInterval(() => limits.clear(), 60000).unref();
  const prune = () => db.prepare('DELETE FROM phones WHERE expires <= ?').run(now());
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
      if (req.url === '/v1/register') {
        if (typeof input.token !== 'string' || !/^(?:[a-f0-9]{2}){16,128}$/.test(input.token)) return reply(400);
        if (db.prepare('SELECT COUNT(*) AS n FROM phones').get().n >= 50000) return reply(503);
        db.prepare('INSERT OR REPLACE INTO phones(id,token,expires) VALUES (?,?,?)').run(id, input.token, now() + 90 * 86400);
        return reply(204);
      }
      if (req.url === '/v1/revoke') {
        db.prepare('DELETE FROM phones WHERE id=?').run(id);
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
      const status = await deliver(phone.token, input.event, input.ref);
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
