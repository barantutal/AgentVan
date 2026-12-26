import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, scryptSync } from 'node:crypto';
import { INTEGRATION_PROVIDERS, type AccountAssignment, type IntegrationAccount, type IntegrationAuthorization,
  type IntegrationConnection, type IntegrationConnectRequest, type IntegrationProvider } from '@agentvan/shared';
import type { DB } from '../db.ts';
import { accountIdentity, apiJson, GOOGLE_AUTH, GOOGLE_TOKEN, IntegrationError, readService, SCOPES, SLACK_AUTH, SLACK_TOKEN,
  type TokenResponse } from './providers.ts';

const CONNECTION_TTL = 10 * 60_000;
const idPattern = /^[0-9a-f-]{36}$/;

interface Client { clientId: string; clientSecret?: string }
interface Credentials extends Client { access: string; refresh?: string; expiresAt?: number }
interface Authorization extends Client { label?: string; provider: IntegrationProvider; verifier: string }
interface Flow { result: IntegrationConnection; expiresAt: number; authorization?: Authorization }
interface AccountRow extends IntegrationAccount { credentials: string }

function inputText(value: unknown, limit: number, name: string, optional = false): string | undefined {
  if (optional && (value === undefined || value === '')) return undefined;
  if (typeof value !== 'string' || !value.trim() || value.length > limit || /[\x00-\x1f\x7f]/.test(value)) {
    throw new IntegrationError(`Invalid ${name}.`);
  }
  return value.trim();
}

export class IntegrationAccounts {
  private key: Buffer;
  private legacyKey: Buffer;
  private flows = new Map<string, Flow>();
  private refreshing = new Map<string, Promise<Credentials>>();

  constructor(private db: DB, localToken: string, private port: number, private fetcher = fetch) {
    this.key = scryptSync(localToken, 'agentvan-integration-credentials-v1', 32);
    this.legacyKey = scryptSync(localToken, 'kervan-integration-credentials-v1', 32);
  }

  redirectUri(provider: IntegrationProvider) {
    const host = provider === 'slack' ? 'localhost' : '127.0.0.1';
    return `http://${host}:${this.port}/integrations/callback/${provider}`;
  }

  list(): IntegrationAccount[] {
    return this.db.prepare('SELECT id, provider, label, identity FROM integration_accounts ORDER BY provider, label, id').all() as IntegrationAccount[];
  }

  disconnect(id: string) {
    this.db.prepare('DELETE FROM integration_accounts WHERE id=?').run(id);
  }

  start(input: IntegrationConnectRequest): IntegrationAuthorization {
    const provider = input?.provider;
    if (typeof provider !== 'string' || !Object.hasOwn(INTEGRATION_PROVIDERS, provider)) throw new IntegrationError('Unknown integration provider.');
    const clientId = inputText(input.clientId, 512, 'OAuth client ID')!;
    const clientSecret = provider === 'slack' ? undefined : inputText(input.clientSecret, 512, 'Google OAuth client secret');
    const label = inputText(input.label, 80, 'account name', true);
    const now = Date.now();
    for (const [id, flow] of this.flows) if (flow.expiresAt <= now) this.flows.delete(id);
    if ([...this.flows.values()].filter(flow => flow.result.status === 'pending').length >= 12) throw new IntegrationError('Too many active connection attempts. Try again in a few minutes.', 429);
    const id = randomBytes(32).toString('base64url');
    const verifier = randomBytes(32).toString('base64url');
    this.flows.set(id, { expiresAt: now + CONNECTION_TTL, result: { status: 'pending' }, authorization: { provider, clientId, clientSecret, label, verifier } });
    setTimeout(() => this.flows.delete(id), CONNECTION_TTL).unref();
    const url = new URL(provider === 'slack' ? SLACK_AUTH : GOOGLE_AUTH);
    url.search = new URLSearchParams({
      client_id: clientId, state: id, redirect_uri: this.redirectUri(provider),
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
      ...(provider === 'slack' ? { scope: '', user_scope: SCOPES.slack } : {
        response_type: 'code', scope: `openid email ${SCOPES[provider]}`, access_type: 'offline', prompt: 'consent select_account',
      }),
    }).toString();
    return { id, url: url.href };
  }

  status(id: string): IntegrationConnection {
    const flow = this.flows.get(id);
    if (flow && flow.expiresAt > Date.now()) return flow.result;
    this.flows.delete(id);
    return { status: 'failed', error: 'The authorization session expired. Start again.' };
  }

  async complete(provider: string, state: unknown, code: unknown): Promise<IntegrationConnection> {
    const flow = typeof state === 'string' ? this.flows.get(state) : undefined;
    const authorization = flow?.authorization;
    if (!flow || !authorization || authorization.provider !== provider || flow.expiresAt <= Date.now()) {
      return { status: 'failed', error: 'Invalid or expired authorization. Start again from AgentVan.' };
    }
    delete flow.authorization; // Consume the state before any asynchronous exchange.
    try {
      if (typeof code !== 'string' || !code || code.length > 4096) throw new IntegrationError('Authorization was declined or interrupted.');
      const { clientId, clientSecret, label, verifier } = authorization;
      const service = authorization.provider;
      const client = { clientId, clientSecret };
      const response = await this.exchange(service, client, {
        grant_type: 'authorization_code', code, redirect_uri: this.redirectUri(service), code_verifier: verifier,
      });
      if (!response.scope?.split(/[ ,]+/).includes(SCOPES[service])) throw new IntegrationError('Grant the requested read permission to connect this account.');
      const credentials = this.tokens(client, response);
      if ((service !== 'slack' || credentials.expiresAt !== undefined) && !credentials.refresh) {
        throw new IntegrationError('The provider did not grant offline access. Connect the account again.');
      }
      const { subject, identity } = await accountIdentity(this.fetcher, service, credentials.access);
      const row = this.db.prepare(`INSERT INTO integration_accounts (id, provider, subject, label, identity, credentials)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (provider, subject) DO UPDATE SET
        label=excluded.label, identity=excluded.identity, credentials=excluded.credentials RETURNING id, provider, label, identity`)
        .get(randomUUID(), service, subject, label ?? identity, identity, this.encrypt(credentials)) as IntegrationAccount;
      flow.result = { status: 'connected', account: row };
    } catch (error) {
      flow.result = { status: 'failed', error: error instanceof IntegrationError ? error.message : 'Could not save the account. Try again.' };
    }
    return flow.result;
  }

  validateAssignments(input: unknown, agents: string[], tasks?: { id: string; agent: string }[]): AccountAssignment[] {
    if (input === undefined) return [];
    if (!Array.isArray(input) || input.length > 100) throw new IntegrationError('Invalid account assignments.');
    const accountIds = new Set(this.list().map(account => account.id));
    const seen = new Set<string>();
    return input.map(entry => {
      if (typeof entry?.agent !== 'string' || !agents.includes(entry.agent) || typeof entry.accountId !== 'string' ||
        !idPattern.test(entry.accountId) || !accountIds.has(entry.accountId)) throw new IntegrationError('Assign a connected account to an available agent.');
      if (entry.taskId !== undefined && !tasks?.some(t => t.id === entry.taskId && t.agent === entry.agent)) {
        throw new IntegrationError('Select a current task and provider.');
      }
      const pair = `${entry.taskId ?? ''}/${entry.agent}/${entry.accountId}`;
      if (seen.has(pair)) throw new IntegrationError('An account can only be assigned once to the same agent.');
      seen.add(pair);
      return { taskId: entry.taskId, agent: entry.agent, accountId: entry.accountId };
    });
  }

  assigned(assignments: AccountAssignment[] | undefined, agent: string, taskId: string): IntegrationAccount[] {
    const ids = new Set(assignments?.filter(a => a.agent === agent && a.taskId === taskId).map(a => a.accountId));
    return ids.size ? this.list().filter(account => ids.has(account.id)) : [];
  }

  async read(account: IntegrationAccount, operation: string, args: Record<string, unknown>, signal: AbortSignal,
    check: () => void = () => {}) {
    signal.throwIfAborted();
    const row = this.account(account.id);
    const credentials = await this.currentCredentials(row);
    signal.throwIfAborted();
    const guarded: typeof fetch = (url, init) => {
      signal.throwIfAborted();
      check();
      const current = this.account(row.id);
      if (current.provider !== account.provider || current.label !== account.label || current.identity !== account.identity) {
        throw new IntegrationError('Account changed. Review access again.');
      }
      return this.fetcher(url, init);
    };
    const result = await readService(guarded, row.provider, credentials.access, operation, args, signal);
    this.account(row.id); // A disconnect during the fetch invalidates the read as well.
    return result;
  }

  private account(id: string) {
    const row = this.db.prepare('SELECT id, provider, label, identity, credentials FROM integration_accounts WHERE id=?').get(id) as AccountRow | undefined;
    if (!row) throw new IntegrationError('This account was disconnected.', 404);
    return row;
  }

  private async currentCredentials(row: AccountRow) {
    const current = this.decrypt(row.credentials);
    if (current.expiresAt === undefined || Date.now() < current.expiresAt - 60_000) return current;
    if (!current.refresh) throw new IntegrationError('Authorization expired. Connect the account again.', 401);
    const pending = this.refreshing.get(row.id);
    if (pending) return pending;
    const job = this.exchange(row.provider, current, { grant_type: 'refresh_token', refresh_token: current.refresh }).then(response => {
      const next = this.tokens(current, response, current.refresh);
      const updated = this.db.prepare('UPDATE integration_accounts SET credentials=? WHERE id=? AND credentials=?')
        .run(this.encrypt(next), row.id, row.credentials);
      if (!updated.changes) throw new IntegrationError('This account changed during authorization. Retry the read.');
      return next;
    }).finally(() => this.refreshing.delete(row.id));
    this.refreshing.set(row.id, job);
    return job;
  }

  private async exchange(provider: IntegrationProvider, client: Client, params: Record<string, string>) {
    const slack = provider === 'slack';
    const response = await apiJson<TokenResponse & { authed_user?: TokenResponse }>(this.fetcher, slack ? SLACK_TOKEN : GOOGLE_TOKEN, {
      method: 'POST', body: new URLSearchParams({ client_id: client.clientId,
        ...(client.clientSecret ? { client_secret: client.clientSecret } : {}), ...params }),
    });
    const token = slack ? response.authed_user ?? response : response;
    if (slack && token.token_type !== 'user') throw new IntegrationError('Slack did not return a user authorization.');
    return token;
  }

  private tokens({ clientId, clientSecret }: Client, response: TokenResponse, previousRefresh?: string): Credentials {
    if (typeof response.access_token !== 'string' || !response.access_token) throw new IntegrationError('The provider did not return an access token.');
    const expiresAt = typeof response.expires_in === 'number' && Number.isFinite(response.expires_in)
      ? Date.now() + response.expires_in * 1000 : undefined;
    return { clientId, clientSecret, access: response.access_token, refresh: response.refresh_token ?? previousRefresh, expiresAt };
  }

  private encrypt(credentials: Credentials) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(credentials), 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url');
  }

  private decrypt(value: string): Credentials {
    const data = Buffer.from(value, 'base64url');
    for (const candidateKey of [this.key, this.legacyKey]) {
      try {
        const decipher = createDecipheriv('aes-256-gcm', candidateKey, data.subarray(0, 12));
        decipher.setAuthTag(data.subarray(12, 28));
        return JSON.parse(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8')) as Credentials;
      } catch {
        // try next key
      }
    }
    throw new IntegrationError('The saved credentials are unavailable. Connect the account again.', 401);
  }
}
