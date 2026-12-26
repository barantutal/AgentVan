import { createHash } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import type { IntegrationProvider } from '@agentvan/shared';
import { openDb } from '../db.ts';
import { buildServer } from '../server.ts';
import { IntegrationAccounts } from './accounts.ts';
import { SCOPES } from './providers.ts';

test('OAuth callbacks consume state, save only encrypted credentials and authorize all three read services', async t => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const challenges = new Map<string, string>();
  const refreshed: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const params = init?.body as URLSearchParams;
    const access = new Headers(init?.headers).get('authorization');
    const token = (service: string, expires_in = 3600) => ({ access_token: `${service}-access`, refresh_token: `${service}-refresh`, expires_in });
    const checkedExchange = () => {
      const code = params.get('code')!;
      const challenge = createHash('sha256').update(params.get('code_verifier')!).digest('base64url');
      assert.equal(challenge, challenges.get(code));
      return code as IntegrationProvider;
    };
    if (url.hostname === 'oauth2.googleapis.com') {
      assert.equal(params.get('client_secret'), 'google-client-secret');
      if (params.get('grant_type') === 'refresh_token') {
        refreshed.push(params.get('refresh_token')!);
        return Response.json({ access_token: 'gmail-renewed', expires_in: 3600 });
      }
      const service = checkedExchange();
      return Response.json({ ...token(service, service === 'gmail' ? 1 : 3600), scope: `openid ${SCOPES[service]}` });
    }
    if (url.pathname === '/api/oauth.v2.access') {
      assert.equal(params.has('client_secret'), false);
      if (params.get('grant_type') === 'refresh_token') {
        refreshed.push(params.get('refresh_token')!);
        return Response.json({ ok: true, token_type: 'user', ...token('slack-rotated') });
      }
      assert.equal(checkedExchange(), 'slack');
      return Response.json({ ok: true, authed_user: { ...token('slack', 1), token_type: 'user', scope: SCOPES.slack } });
    }
    if (url.hostname === 'openidconnect.googleapis.com') return Response.json({ sub: 'google-user', email: 'test@example.test' });
    if (url.pathname.endsWith('/profile')) return Response.json({ emailAddress: 'test@example.test' });
    if (url.pathname === '/api/auth.test') return Response.json({ ok: true, team_id: 'T1', user_id: 'U1', team: 'Demo', user: 'Test User' });
    if (url.pathname.endsWith('/events')) {
      assert.equal(access, 'Bearer calendar-access');
      assert.doesNotMatch(url.searchParams.get('fields')!, /summary|description|location|htmlLink/);
      return Response.json({ nextPageToken: 'hidden', items: [{ summary: 'Team sync', description: 'secret',
        start: { dateTime: '2027-01-01T10:00:00Z' }, end: { dateTime: '2027-01-01T11:00:00Z' } }] });
    }
    if (url.pathname.endsWith('/messages')) {
      assert.equal(access, 'Bearer gmail-renewed');
      assert.equal(url.searchParams.get('q'), 'from:team@example.test');
      return Response.json({ messages: [{ id: 'M1' }] });
    }
    if (url.pathname.endsWith('/messages/M1')) {
      assert.equal(access, 'Bearer gmail-renewed');
      if (url.searchParams.get('format') === 'metadata') assert.deepEqual(url.searchParams.getAll('metadataHeaders'), ['From', 'Subject', 'Date']);
      return Response.json({ id: 'M1', snippet: 'New release', payload: { mimeType: 'text/plain',
        body: { data: Buffer.from('Release at noon.').toString('base64url') }, headers: [{ name: 'Subject', value: 'Release' }] } });
    }
    assert.equal(url.pathname, '/api/search.messages');
    assert.equal(access, 'Bearer slack-rotated-access');
    assert.equal(url.searchParams.get('query'), 'in:releases');
    return Response.json({ ok: true, messages: { matches: [{ text: 'Release approved', channel: { name: 'releases' } }] } });
  };
  const localToken = 'local-test-token';
  const origin = 'http://127.0.0.1:4777';
  const headers = { host: '127.0.0.1:4777', origin, cookie: 'agentvan_token=' + localToken };
  const accounts = new IntegrationAccounts(db, localToken, 4777, fetcher);
  const app = await buildServer({ accounts, config: { token: localToken, allowedOrigins: [origin, 'http://localhost:4777'], webDist: '/nonexistent' } } as Parameters<typeof buildServer>[0]);
  t.after(() => app.close());

  assert.equal((await app.inject({ url: '/api/integrations', headers: { host: headers.host } })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url: '/api/integrations/connect', headers: { ...headers, origin: 'https://untrusted.test' }, payload: {} })).statusCode, 403);
  const saved = new Map<IntegrationProvider, ReturnType<typeof accounts.list>[number]>();
  for (const provider of ['gmail', 'calendar', 'slack'] as const) {
    const response = await app.inject({ method: 'POST', url: '/api/integrations/connect', headers,
      payload: { provider, clientId: `${provider}-client`, clientSecret: provider === 'slack' ? undefined : 'google-client-secret' } });
    assert.equal(response.statusCode, 200, response.body);
    const flow = response.json();
    const authUrl = new URL(flow.url);
    assert.equal(authUrl.searchParams.get('state'), flow.id);
    assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(authUrl.searchParams.get(provider === 'slack' ? 'user_scope' : 'scope')?.includes(SCOPES[provider]), true);
    challenges.set(provider, authUrl.searchParams.get('code_challenge')!);
    const callback = new URL(authUrl.searchParams.get('redirect_uri')!);
    callback.searchParams.set('code', provider);
    callback.searchParams.set('state', 'incorrect');
    const callbackRequest = () => app.inject({ url: callback.pathname + callback.search, headers: { host: callback.host } });
    assert.equal((await callbackRequest()).statusCode, 400);
    callback.searchParams.set('state', flow.id);
    const connected = await callbackRequest();
    assert.equal(connected.statusCode, 200, connected.body);
    assert.equal((await callbackRequest()).statusCode, 400);
    const status = (await app.inject({ url: `/api/integrations/connect/${flow.id}`, headers })).json();
    assert.equal(status.status, 'connected');
    assert.deepEqual(Object.keys(status.account).sort(), ['id', 'identity', 'label', 'provider']);
    saved.set(provider, status.account);
  }
  const list = (await app.inject({ url: '/api/integrations', headers })).json();
  assert.equal(list.accounts.length, 3);
  const stored = db.prepare('SELECT credentials FROM integration_accounts').pluck().all().join(' ');
  assert.doesNotMatch(stored, /access|refresh|client-secret/);

  // A new service instance uses the existing encrypted account rows.
  const restarted = new IntegrationAccounts(db, localToken, 4777, fetcher);
  const signal = new AbortController().signal;
  const [search, message, events, slack] = await Promise.all([
    restarted.read(saved.get('gmail')!, 'search', { query: 'from:team@example.test' }, signal),
    restarted.read(saved.get('gmail')!, 'get', { messageId: 'M1' }, signal),
    restarted.read(saved.get('calendar')!, 'events', { timeMin: '2027-01-01T10:30:00Z', timeMax: '2027-01-02T00:00:00Z' }, signal),
    restarted.read(saved.get('slack')!, 'search', { query: 'in:releases' }, signal),
  ]);
  assert.deepEqual(refreshed, ['gmail-refresh', 'slack-refresh']);
  assert.match(JSON.stringify(search), /"subject":"Release"/);
  assert.doesNotMatch(JSON.stringify(search), /Release at noon|bodyHtml|"body"/);
  assert.match(JSON.stringify(message), /Release at noon\./);
  assert.deepEqual(events, { busy: [{ start: '2027-01-01T10:30:00.000Z', end: '2027-01-01T11:00:00.000Z' }], incomplete: true });
  assert.match(JSON.stringify(slack), /Release approved/);
  const slackAccount = saved.get('slack')!;
  const deleted = await app.inject({ method: 'DELETE', url: `/api/integrations/${slackAccount.id}`, headers });
  assert.equal(deleted.statusCode, 200);
  await assert.rejects(restarted.read(slackAccount, 'search', { query: 'in:releases' }, signal), /disconnected/);
});
