import type { IntegrationProvider } from '@agentvan/shared';

export const GOOGLE_AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN = 'https://oauth2.googleapis.com/token';
export const SLACK_AUTH = 'https://slack.com/oauth/v2/authorize';
export const SLACK_TOKEN = 'https://slack.com/api/oauth.v2.access';
export const SCOPES = {
  gmail: 'https://www.googleapis.com/auth/gmail.readonly',
  calendar: 'https://www.googleapis.com/auth/calendar.events.readonly',
  slack: 'search:read',
} satisfies Record<IntegrationProvider, string>;

const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me';
const CALENDAR = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';
const SLACK = 'https://slack.com/api';

export class IntegrationError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

export interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  token_type?: string;
  scope?: string;
}

const reconnectErrors = new Set(['invalid_grant', 'invalid_auth', 'token_revoked', 'token_expired', 'account_inactive']);
const setupErrors = new Set(['invalid_client', 'invalid_client_id', 'invalid_client_secret', 'bad_client_secret', 'bad_redirect_uri', 'invalid_scope', 'invalid_code_verifier']);

export async function apiJson<T>(fetcher: typeof fetch, url: string, init: RequestInit = {}): Promise<T> {
  const timeout = AbortSignal.timeout(12_000);
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  try {
    const response = await fetcher(url, { ...init, signal, redirect: 'error' });
    const body = await response.json().catch(() => null);
    const data = body && typeof body === 'object' ? body as { ok?: unknown; error?: unknown } : null;
    if (response.ok && data && data.ok !== false) return data as T;
    const code = typeof data?.error === 'string' ? data.error : '';
    if (response.status === 401 || reconnectErrors.has(code)) throw new IntegrationError('Authorization expired or was revoked. Connect the account again.', 401);
    if (setupErrors.has(code)) throw new IntegrationError('The provider rejected the OAuth client settings. Check the client credentials, scopes and redirect URL.');
    if (response.status === 403 || code === 'missing_scope') throw new IntegrationError('Access denied. Check that the API is enabled and the account granted the required permissions.', 403);
    if (response.status === 429 || code === 'ratelimited') throw new IntegrationError('The service is rate limited. Try again later.', 429);
    throw new IntegrationError('The service rejected the request.', 502);
  } catch (error) {
    init.signal?.throwIfAborted();
    if (error instanceof IntegrationError) throw error;
    throw new IntegrationError('Could not reach the service. Try again.', 502);
  }
}

function reader(fetcher: typeof fetch, token: string, signal?: AbortSignal) {
  return <T>(endpoint: string, params: Record<string, string | string[]> = {}) => {
    const url = new URL(endpoint);
    for (const [key, value] of Object.entries(params)) {
      for (const item of typeof value === 'string' ? [value] : value) url.searchParams.append(key, item);
    }
    return apiJson<T>(fetcher, url.href, { headers: { Authorization: 'Bearer ' + token }, signal });
  };
}

export async function accountIdentity(fetcher: typeof fetch, provider: IntegrationProvider, token: string) {
  const get = reader(fetcher, token);
  if (provider === 'slack') {
    const me = await get<{ team_id?: string; user_id?: string; team?: string; user?: string }>(SLACK + '/auth.test');
    if (!me.team_id || !me.user_id) throw new IntegrationError('Authorize a user account in a Slack workspace.');
    return { subject: me.team_id + '/' + me.user_id, identity: `${me.user || me.user_id} @ ${me.team || me.team_id}` };
  }
  const me = await get<{ sub?: string; email?: string }>('https://openidconnect.googleapis.com/v1/userinfo');
  if (!me.sub || !me.email) throw new IntegrationError('Allow Google to share your account email when connecting.');
  if (provider === 'gmail') await get(GMAIL + '/profile', { fields: 'emailAddress' });
  else await get(CALENDAR, { maxResults: '1', fields: 'kind' });
  return { subject: me.sub, identity: me.email };
}

export const READ_OPERATIONS = {
  gmail: ['search(query) — search mail with Gmail syntax', 'get(messageId) — read the selected message'],
  calendar: ['events(timeMin, timeMax) — busy intervals only, RFC 3339 range required. Incomplete results cannot establish availability.'],
  slack: ['search(query) — search Slack messages with Slack syntax'],
} satisfies Record<IntegrationProvider, string[]>;

function optionalString(value: unknown, max = 512) {
  if (value === undefined) return '';
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new IntegrationError('Invalid search or page argument.');
  return value.trim();
}

function timestamp(value: unknown) {
  const time = optionalString(value, 40);
  if (!time) return '';
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/i.test(time) || !Number.isFinite(Date.parse(time))) {
    throw new IntegrationError('Use RFC 3339 timestamps with a time zone.');
  }
  return new Date(time).toISOString();
}

function clampText(value: unknown, limit = 1500) {
  return typeof value === 'string' ? value.slice(0, limit) : undefined;
}

interface MailPart {
  mimeType?: string;
  filename?: string;
  headers?: { name: string; value: string }[];
  body?: { data?: string };
  parts?: MailPart[];
}
interface GmailMessage { id: string; threadId: string; snippet?: string; payload?: MailPart }

function messageSummary(message: GmailMessage) {
  const headers = message.payload?.headers ?? [];
  return {
    id: message.id, threadId: message.threadId, snippet: clampText(message.snippet),
    from: clampText(headers.find(header => header.name.toLowerCase() === 'from')?.value),
    subject: clampText(headers.find(header => header.name.toLowerCase() === 'subject')?.value),
    date: clampText(headers.find(header => header.name.toLowerCase() === 'date')?.value),
  };
}

function mailBody(root: MailPart | undefined) {
  const parts = root ? [root] : [];
  let plain = '';
  let html = '';
  while (parts.length && plain.length < 6000) {
    const part = parts.pop()!;
    if (part.filename) continue;
    if (part.parts) parts.push(...part.parts.slice().reverse());
    if (!part.body?.data) continue;
    if (part.mimeType === 'text/plain') plain += Buffer.from(part.body.data.slice(0, 24_000), 'base64url').toString('utf8') + '\n';
    if (part.mimeType === 'text/html' && !html) html = Buffer.from(part.body.data.slice(0, 24_000), 'base64url').toString('utf8');
  }
  return plain.trim() ? { body: plain.trim().slice(0, 6000) } : { bodyHtml: html.slice(0, 6000) };
}

export async function readService(fetcher: typeof fetch, provider: IntegrationProvider, token: string,
  operation: string, args: Record<string, unknown>, signal: AbortSignal) {
  const get = reader(fetcher, token, signal);
  const limit = args.limit ?? 5;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 10) throw new IntegrationError('Result limit must be between 1 and 10.');
  if (provider === 'gmail' && operation === 'get') {
    const id = optionalString(args.messageId, 128);
    if (!/^[a-z0-9_-]+$/i.test(id)) throw new IntegrationError('Provide a Gmail message ID from a search result.');
    const message = await get<GmailMessage>(GMAIL + '/messages/' + id, { format: 'full', fields: 'id,threadId,snippet,payload' });
    return { ...messageSummary(message), ...mailBody(message.payload) };
  }
  if (provider === 'gmail' && operation === 'search') {
    const q = optionalString(args.query);
    if (!q) throw new IntegrationError('Provide a Gmail search query.');
    const pageToken = optionalString(args.pageToken, 2048);
    const result = await get<{ messages?: { id: string }[]; nextPageToken?: string }>(GMAIL + '/messages', {
      q, maxResults: String(limit), ...(pageToken ? { pageToken } : {}),
    });
    const messages = await Promise.all((result.messages ?? []).slice(0, limit).filter(({ id }) => /^[a-z0-9_-]{1,128}$/i.test(id)).map(({ id }) => get<GmailMessage>(GMAIL + '/messages/' + id, {
      format: 'metadata', metadataHeaders: ['From', 'Subject', 'Date'], fields: 'id,threadId,snippet,payload(headers)',
    }).then(messageSummary)));
    return { messages, nextPageToken: result.nextPageToken };
  }
  if (provider === 'calendar' && operation === 'events') {
    const requestedTimeMin = timestamp(args.timeMin);
    const timeMax = timestamp(args.timeMax);
    const timeMin = requestedTimeMin;
    if (!timeMin || !timeMax) throw new IntegrationError('Calendar access needs a start and end time.');
    if (timeMin && timeMax && timeMin >= timeMax) throw new IntegrationError('The end of the date range must be after its start.');
    const q = optionalString(args.query);
    const pageToken = optionalString(args.pageToken, 2048);
    const result = await get<{ items?: Record<string, unknown>[]; nextPageToken?: string; timeZone?: string }>(CALENDAR, {
      ...(timeMin ? { timeMin } : {}), ...(timeMax ? { timeMax } : {}), ...(q ? { q } : {}), ...(pageToken ? { pageToken } : {}),
      singleEvents: 'true', orderBy: 'startTime', maxResults: String(limit),
      fields: 'nextPageToken,items(status,transparency,start(dateTime),end(dateTime))',
    });
    const busy: { start: string; end: string }[] = [];
    let incomplete = !!result.nextPageToken || !Array.isArray(result.items) || (result.items?.length ?? 0) > limit;
    for (const event of (result.items ?? []).slice(0, limit)) {
      if (event.status === 'cancelled' || event.transparency === 'transparent') continue;
      const start = timestamp((event.start as { dateTime?: string })?.dateTime);
      const end = timestamp((event.end as { dateTime?: string })?.dateTime);
      if (!start || !end || start >= end) { incomplete = true; continue; }
      if (start < timeMax && end > timeMin) busy.push({ start: start < timeMin ? timeMin : start, end: end > timeMax ? timeMax : end });
    }
    return { busy, incomplete };
  }
  if (provider === 'slack' && operation === 'search') {
    const query = optionalString(args.query);
    if (!query) throw new IntegrationError('Provide a Slack search query.');
    const page = args.page ?? 1;
    if (typeof page !== 'number' || !Number.isInteger(page) || page < 1 || page > 100) throw new IntegrationError('Slack page must be between 1 and 100.');
    const result = await get<{ messages?: { matches?: { channel?: { name?: string }; text?: string; ts?: string; user?: string; permalink?: string }[];
      paging?: { pages?: number } } }>(SLACK + '/search.messages', { query, count: String(limit), page: String(page) });
    return { nextPage: page < (result.messages?.paging?.pages ?? 0) ? page + 1 : undefined,
      messages: (result.messages?.matches ?? []).slice(0, limit).map(message => ({
        channel: message.channel?.name, text: clampText(message.text), ts: message.ts, user: message.user, permalink: message.permalink,
      })) };
  }
  throw new IntegrationError('This read operation is unavailable for the assigned service.');
}
