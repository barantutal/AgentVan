import { chatCheckouts, chatFiles, ReviewError } from './chat/changes.ts';
import { HandoffGitError, receiveGit } from './chat/handoffGit.ts';
import type { ChatAgent, HandoffGit, ManualReviewRequest, ChatReviewOptions } from '@agentvan/shared';
import type { ActivityService } from './activity.ts';
import { ChatError, projectDirectory, type ChatService } from './chat/service.ts';
import { ChatReviewError, type ChatReviewService } from './chat/reviewService.ts';
import { UploadError } from './chat/uploads.ts';
import { providerInfo, type InfoAgent } from './chat/providerInfo.ts';
import { homedir } from 'node:os';
import { sessionSource } from './chat/source.ts';
import type { ChatArchiveRequest, ChatCommand, ChatPreferenceRequest, SessionChatPreview } from '@agentvan/shared';
import type { Devices } from './mobile/devices.ts';
import { setupMobile } from './mobile/server.ts';
import { resourceMonitor } from './resources.ts';
import type { MemoryReviews } from './memory-review.ts';
import type { ReviewRequest, ReviewAction } from '@agentvan/shared';
import { availableIsolation } from './orchestration/isolation.ts';
import { git as orchestrationGit } from './orchestration/workspace.ts';
import type { Orchestrator } from './orchestration/service.ts';
import { routeRun } from './orchestration/routes.ts';
import type { IntegrationConnectRequest } from '@agentvan/shared';
import type { IntegrationAccounts } from './integrations/accounts.ts';
import { IntegrationError } from './integrations/providers.ts';
import type { RunOptions } from '@agentvan/shared';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ConfigError } from './adapters/claude-code/project-config.ts';
import {
  ALL_SEARCH_DOMAINS,
  CHAT_UPLOAD_FILE_LIMIT,
  HANDOFF_BUDGETS,
  isHandoffDestination,
  isHandoffMode,
  LAUNCH_AGENTS,
  MEMORY_TYPES,
  type CodeFilePreviewResponse,
  type CodeSearchResponse,
  type ExternalHookActionRequest,
  type ExternalMonitoringStatusDTO,
  type HandoffDestination,
  type HandoffMode,
  type MemoryImportRequest,
  type AgentStatusDTO,
  type AgentVanMemoryResponse,
  type ContextReport,
  type ProjectConfigChange,
  type EpisodeResponse,
  type EventsClientMessage,
  type LaunchAgent,
  type LaunchRequest,
  type MemoryActionRequest,
  type MemoryBulkRequest,
  type MemoryCreateRequest,
  type MemoryFields,
  type MemoryProjectDTO,
  type MemoryResponse,
  type ProjectDTO,
  type SearchResponse,
  type ServerMessage,
  type SettingsDTO,
  type SettingsUpdateRequest,
  type SummarizeRequest,
  type StateSnapshot,
  type TermClientMessage,
  type TranscriptResponse,
  REPLY_IMAGE_LIMITS,
  type ReplyImageMapResponse,
  type UnifiedSearchDomain,
  type UnifiedSearchResponse,
} from '@agentvan/shared';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import type { AgentAdapter } from './adapters/types.ts';
import { ReplyImageError, type ReplyImageService } from './chat/replyImages.ts';
import { CodePreviewError, readCodePreview } from './code-preview.ts';
import { CodeSearchService } from './code-search.ts';
import type { Config } from './config.ts';
import type { EpisodeService } from './episodes.ts';
import { ExternalHooksError, type ExternalHooksManager } from './external-hooks.ts';
import { buildHandoffPackage, handoffPrompt, workspaceStatus } from './handoff.ts';
import type { Indexer } from './indexer.ts';
import type { McpContext, McpServer } from './mcp.ts';
import { MemoryError, type MemoryStore, slugify } from './memory-store.ts';
import { ProjectCatalog } from './projects.ts';
import type { SearchIndex } from './search.ts';
import type { SessionService } from './sessions.ts';
import type { Notifier } from './notifier.ts';
import { isEffort, isModel, isSummaryModel, SettingsError, type Settings } from './settings.ts';
import { SleepController, SleepError } from './sleep.ts';
import { type Store, toSessionDTO } from './store.ts';
import { type LlmRunner, summarizeForHandoff, SummarizerError } from './summarizer.ts';
import { LaunchError, type TerminalManager } from './terminals.ts';
import { saveTerminalFile, TERMINAL_FILE_LIMIT } from './terminal-files.ts';
import { UnifiedSearchService } from './unified-search.ts';
import { expandHome } from './util.ts';

const COOKIE = 'agentvan_token';
const TERMINAL_ID = /^t[0-9a-f]{8}$/;

export interface ServerDeps {
  gate?: import('./launch-gate.ts').LaunchGate;
  agentEvents?: import('./agent-events.ts').AgentEvents;
  chatBins?: Partial<Record<InfoAgent, string>>;
  activity?: ActivityService;
  chats?: ChatService;
  replyImages?: ReplyImageService;
  chatReviews?: ChatReviewService;
  accounts: IntegrationAccounts;
  orchestration: Orchestrator;
  reviews: MemoryReviews;
  config: Config;
  store: Store;
  sessions: SessionService;
  terminals: TerminalManager;
  indexer: Pick<Indexer, 'state'>;
  adapters: Map<string, AgentAdapter>;
  search: SearchIndex;
  episodes: EpisodeService;
  summarizer?: LlmRunner | null;
  memory: MemoryStore;
  mcp: McpServer;
  settings: Settings;
  notifier: Notifier;
  externalHooks?: ExternalHooksManager;
  sleep?: SleepController;
  devices?: Devices;
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

export async function buildServer(deps: ServerDeps): Promise<FastifyInstance> {
  const { config, store, sessions, terminals, indexer, adapters, search, episodes, memory, mcp, settings, notifier } = deps;
  const sleep = deps.sleep ?? new SleepController();
  const app = Fastify({ logger: false, bodyLimit: 8 * 1024 * 1024 });

  const gate = deps.gate;
  if (gate) app.addHook('onRequest', (_req, _reply, done) => gate.scope(done));
  await app.register(cookie);
  await app.register(websocket, { options: { maxPayload: 1024 * 1024 } });

  // Don't fail clients that send a content-type on a bodyless request (e.g. DELETE).
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const text = typeof body === 'string' ? body : '';
    if (!text.trim()) return done(null, undefined);
    try {
      done(null, JSON.parse(text));
    } catch {
      const err = new Error('Invalid JSON') as Error & { statusCode?: number };
      err.statusCode = 400;
      done(err, undefined);
    }
  });

  // Raw file bytes (terminal file drops).
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

  const allowedHosts = new Set(config.allowedOrigins.map((o) => new URL(o).host));
  const hasToken = (req: FastifyRequest) => {
    const value = req.cookies[COOKIE];
    return typeof value === 'string' && safeEqual(value, config.token);
  };

  // An exposed web terminal means remote code execution. Three defences:
  //  1. Host check: blocks access from another domain via DNS rebinding.
  //  2. Origin check: blocks other sites from sending requests or opening WebSockets to this server.
  //  3. Token cookie: blocks other users on the same machine.
  app.addHook('onRequest', async (req, reply) => {
    const host = req.headers.host ?? '';
    if (!allowedHosts.has(host)) return reply.code(403).send({ error: 'forbidden host' });

    const url = req.url.split('?')[0] ?? '';
    const origin = req.headers.origin;

    if (url.startsWith('/hooks/') || url === '/mcp') {
      // Hooks and MCP calls come from the agent process, not a browser; requests carrying an Origin are rejected.
      if (origin) return reply.code(403).send({ error: 'forbidden origin' });
      return;
    }

    const isApi = url.startsWith('/api/') || url.startsWith('/ws/');
    if (!isApi) return; // Static files, /auth and the state-validated OAuth callback.

    if (origin && !config.allowedOrigins.includes(origin)) return reply.code(403).send({ error: 'forbidden origin' });
    if ((url.startsWith('/ws/') || req.method !== 'GET') && !origin) {
      return reply.code(403).send({ error: 'origin required' });
    }
    if (!hasToken(req)) return reply.code(401).send({ error: 'unauthorized' });
  });

  app.get('/auth', async (req: FastifyRequest<{ Querystring: { token?: string } }>, reply) => {
    const token = req.query.token ?? '';
    if (!safeEqual(token, config.token)) return reply.code(401).type('text/plain').send('Invalid token.');
    reply.setCookie(COOKIE, config.token, {
      httpOnly: true,
      sameSite: 'strict',
      path: '/',
      maxAge: 60 * 60 * 24 * 365,
    });
    return reply.redirect('/');
  });

  app.get('/api/permissions/pending', async (_req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return { count: deps.orchestration.permissions.list().filter(r => r.state !== 'active').length };
  });
  app.get<{ Querystring: { runId?: string; taskId?: string } }>('/api/permissions', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const service = deps.orchestration.permissions;
    return { requests: service.list().filter(r => (!req.query.runId || r.runId === req.query.runId) &&
      (!req.query.taskId || r.taskId === req.query.taskId)),
      history: service.history(req.query.runId, req.query.taskId) };
  });
  app.post<{ Body: { id: string; choice: import('@agentvan/shared').PermissionChoice } }>('/api/permissions', async (req, reply) => {
    if (typeof req.body?.id !== 'string' || Object.keys(req.body).length !== 2 || !Object.hasOwn(req.body, 'choice')) {
      return reply.code(400).send({ error: 'Invalid permission decision.' });
    }
    try {
      deps.orchestration.permissions.decide(req.body.id, req.body.choice);
      return { ok: true };
    } catch { return reply.code(409).send({ error: 'Permission no longer available. Refresh and review.' }); }
  });
  app.get('/api/integrations', async () => ({ accounts: deps.accounts.list(), slackRedirectUri: deps.accounts.redirectUri('slack') }));
  app.post<{ Body: IntegrationConnectRequest }>('/api/integrations/connect', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    try { return deps.accounts.start(req.body); }
    catch (error) {
      if (error instanceof IntegrationError) return reply.code(error.status).send({ error: error.message });
      return reply.code(500).send({ error: 'Could not start authorization.' });
    }
  });
  app.get<{ Params: { id: string } }>('/api/integrations/connect/:id', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    return deps.accounts.status(req.params.id);
  });
  app.delete<{ Params: { id: string } }>('/api/integrations/:id', async (req) => {
    deps.accounts.disconnect(req.params.id);
    deps.orchestration?.permissions?.cancel(r => r.accountId === req.params.id, 'disconnected');
    return { ok: true };
  });
  app.get<{ Params: { provider: string }; Querystring: { state?: string; code?: string } }>('/integrations/callback/:provider', async (req, reply) => {
    const result = await deps.accounts.complete(req.params.provider, req.query.state, req.query.code);
    reply.header('cache-control', 'no-store').header('referrer-policy', 'no-referrer').type('text/plain; charset=utf-8');
    if (result.status === 'failed') return reply.code(400).send(result.error);
    if (result.status === 'connected') deps.orchestration?.permissions?.cancel(r => r.accountId === result.account.id, 'reconnected');
    return reply.send('Account connected. Return to AgentVan to select it for a task.');
  });

  const mobile = config.home ? setupMobile(app, deps) : undefined;

  // --- hook intake ---

  app.post('/hooks/:agent', async (req: FastifyRequest<{ Params: { agent: string } }>, reply) => {
    const adapter = adapters.get(req.params.agent);
    if (!adapter) return reply.code(404).send();
    const headers: Record<string, string | undefined> = {};
    for (const [key, value] of Object.entries(req.headers)) headers[key] = Array.isArray(value) ? value[0] : value;
    try {
      if (headers['x-agentvan-decision'] === 'google') {
        if (gate?.blocked) return reply.send({});
        const result = await mobile?.()?.reviewGoogle(req.params.agent, headers['x-agentvan-terminal'], req.body, reply.raw);
        return reply.send(result ?? {});
      }
      for (const envelope of adapter.parseEvent(req.body, headers)) {
        sessions.handleEvent(envelope);
        if (headers['x-agentvan-decision'] === '1' && !gate?.blocked) {
          const result = await mobile?.()?.wait(envelope, req.body, reply.raw);
          if (result) {
            const decision = typeof result === 'string' ? { behavior: result } : result;
            return reply.send({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } });
          }
        }
      }
    } catch (err) {
      // The hook response must never stall or break the agent.
      console.error('[hooks] failed to handle event:', err);
    }
    // Empty body: the SessionStart command hook's output is added to the context,
    // so nothing should be written when there is no injection.
    return reply.code(200).send();
  });

  // --- state ---

  const snapshot = (): StateSnapshot => ({
    launchLock: gate?.snapshot(),
    agentCursor: deps.agentEvents?.cursor(),
    chats: deps.chats?.list(),
    chatAgents: deps.chats?.available(),
    sessions: store.listSessions().map((r) => store.toDTO(r)),
    removedHistory: store.listRemovedHistory(),
    terminals: store.listTerminals({ openOnly: true }),
    indexing: indexer.state,
    episodes: episodes.list(),
    orchestrationRuns: deps.orchestration?.summaries() ?? [],
  });

  app.get('/api/state', async () => snapshot());
  app.get('/api/emergency-stop', async (_req, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!gate?.emergencyEnabled) return reply.code(404).send({ error: 'Unavailable.' });
    return { revision: gate.snapshot().revision, items: gate.preview() };
  });
  app.post<{ Body: { revision: string } }>('/api/emergency-stop', async (req, reply) => {
    if (!gate?.emergencyEnabled) return reply.code(404).send({ error: 'Unavailable.' });
    if (typeof req.body?.revision !== 'string' || Object.keys(req.body).length !== 1) {
      return reply.code(400).send({ error: 'Expected only the current lock revision.' });
    }
    try { return gate.emergencyStop(req.body.revision); }
    catch (error) { return reply.code(409).send({ error: (error as Error).message }); }
  });
  app.post<{ Body: { locked: boolean; revision: string } }>('/api/launch-lock', async (req, reply) => {
    if (!gate) return reply.code(404).send({ error: 'Unavailable.' });
    if (typeof req.body?.locked !== 'boolean' || typeof req.body.revision !== 'string') {
      return reply.code(400).send({ error: 'Invalid launch lock request.' });
    }
    try { return gate.change(req.body.locked, req.body.revision); }
    catch (error) { return reply.code(409).send({ error: (error as Error).message }); }
  });
  app.get<{ Querystring: { after?: string; epoch?: string } }>('/api/agent-events', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!deps.agentEvents) return reply.code(404).send({ error: 'unavailable' });
    const { after, epoch } = req.query;
    if (after === undefined && epoch === undefined) return deps.agentEvents.page();
    if (typeof after !== 'string' || !/^\d+$/.test(after) || !Number.isSafeInteger(Number(after)) ||
        typeof epoch !== 'string' || !/^[a-f0-9]{32}$/.test(epoch)) {
      return reply.code(400).send({ error: 'Invalid event cursor.' });
    }
    return deps.agentEvents.page({ seq: Number(after), epoch });
  });
  const resources = resourceMonitor(config.home);
  app.get('/api/resources', async (_req, reply) => {
    reply.header('cache-control', 'no-store');
    return resources();
  });

  app.delete('/api/history', async (req: FastifyRequest<{ Querystring: { cwd?: string } }>, reply) => {
    const { cwd } = req.query;
    if (typeof cwd !== 'string') return reply.code(400).send({ error: 'Choose a project to remove from history.' });
    const sessionIds = store.removeProjectHistory(cwd);
    if (deps.replyImages) {
      for (const sid of sessionIds) deps.replyImages.deleteConversation('session', sid);
    }
    return { sessionIds };
  });

  app.post<{ Body: { cwd: string } }>('/api/chat-files', async (req, reply) => {
    const folder = req.body?.cwd;
    if (typeof folder !== 'string' || !folder || folder.length > 4096) return reply.code(400).send({ error: 'Invalid folder.' });
    return chatFiles(expandHome(folder));
  });

  app.post<{ Body: { cwd: string } }>('/api/chat-checkouts', async (req, reply) => {
    const folder = req.body?.cwd;
    if (typeof folder !== 'string' || folder.length > 4096) return reply.code(400).send({ error: 'Invalid folder.' });
    return chatCheckouts(expandHome(folder));
  });

  app.get('/api/projects', async (): Promise<ProjectDTO[]> => {
    return projectCatalog.list({ existingOnly: true }).map(({ aliases: _aliases, ...dto }) => dto);
  });

  // When the panel runs in a browser the folder picker is opened by the daemon (the desktop app uses its own dialog).
  app.post('/api/pick-directory', async (req: FastifyRequest<{ Body: { defaultPath?: unknown } }>, reply) => {
    const raw = req.body?.defaultPath;
    const start = typeof raw === 'string' && raw && fs.existsSync(raw) && fs.statSync(raw).isDirectory() ? raw : '';
    try {
      return { path: await chooseFolder(start) };
    } catch (err) {
      if (err instanceof FolderPickerUnavailableError) {
        return reply.code(501).send({ error: err.message });
      }
      console.error('[pick-directory] could not open folder picker:', err);
      return reply.code(500).send({ error: 'Could not open the folder picker. You can type or paste the folder path directly.' });
    }
  });

  app.get('/api/orchestration/project', async (req: FastifyRequest<{ Querystring: { cwd?: string } }>, reply) => {
    try {
      const cwd = req.query.cwd;
      if (!cwd || !path.isAbsolute(cwd)) throw new Error('Choose a Git repository.');
      const changes = await orchestrationGit(cwd, ['status', '--short', '--untracked-files=normal']);
      return { changes, isolation: await availableIsolation() };
    } catch (err) { return reply.code(400).send({ error: (err as Error).message }); }
  });
  app.get('/api/orchestration/resources', async (req: FastifyRequest<{ Querystring: { cwd?: string } }>) =>
    deps.orchestration.providers.inventory(req.query.cwd ?? ''));
  app.get('/api/orchestration/runs', async () => deps.orchestration.summaries());
  app.get('/api/orchestration/runs/:id/routes', async (req: FastifyRequest<{ Params: { id: string } }>, reply) => {
    try { return routeRun(deps.orchestration.get(req.params.id)); }
    catch { return reply.code(404).send({ error: 'Unknown run.' }); }
  });
  app.get('/api/orchestration/runs/:id', async (req: FastifyRequest<{ Params: { id: string } }>, reply) => {
    try { return deps.orchestration.get(req.params.id); }
    catch { return reply.code(404).send({ error: 'Unknown run.' }); }
  });
  app.post('/api/orchestration/runs', async (req: FastifyRequest<{ Body: RunOptions }>, reply) => {
    try { return await deps.orchestration.create(req.body); }
    catch (err) { return reply.code(400).send({ error: (err as Error).message }); }
  });
  app.post('/api/orchestration/runs/:id', async (req: FastifyRequest<{ Params: { id: string }; Body: Parameters<Orchestrator['action']>[1] }>, reply) => {
    try { return await deps.orchestration.action(req.params.id, req.body); }
    catch (err) { return reply.code(409).send({ error: (err as Error).message }); }
  });

  app.post<{ Body: { agent: InfoAgent; action: 'commands' | 'usage'; cwd?: string; full?: boolean } }>(
    '/api/chat-provider-info', async (req, reply) => {
      reply.header('cache-control', 'no-store');
      const { agent, action, cwd, full } = req.body ?? {};
      const validLookup =
        (action === 'commands' && (agent === 'codex' || agent === 'claude-code')) ||
        (action === 'usage' && (agent === 'codex' || agent === 'claude-code' || agent === 'antigravity'));
      if (!validLookup) return reply.code(400).send({ error: 'Unsupported lookup.' });
      const bin = deps.chatBins?.[agent];
      if (!bin) return reply.code(503).send({ error: 'Provider unavailable.' });
      try {
        const usage = action === 'usage';
        const project = usage ? homedir() : projectDirectory(cwd ?? '');
        return await providerInfo(bin, agent, project, !usage && full === true, usage);
      } catch (error) {
        if (error instanceof ChatError) return reply.code(400).send({ error: error.message });
        return reply.code(503).send({ error: 'Provider lookup failed. Check your CLI version and sign-in.' });
      }
    });

  app.get<{ Querystring: { agent?: string } }>('/api/chat-commands', async (req) => {
    const agent = req.query.agent;
    if (!deps.chats || (agent !== 'claude-code' && agent !== 'codex' && agent !== 'antigravity' && agent !== 'gemini')) return [];
    return deps.chats.commandsFor(undefined, agent);
  });

  app.get<{ Params: { id: string; childId: string } }>(
    '/api/chats/:id/subagent/:childId',
    async (req, reply) => {
      reply.header('cache-control', 'no-store');
      if (!deps.chats) return reply.code(503).send({ error: 'Chat is unavailable.' });
      try {
        return await deps.chats.subagentTranscript(req.params.id, req.params.childId);
      } catch (err) {
        if (err instanceof ChatError) return reply.code(404).send({ error: err.message });
        throw err;
      }
    },
  );

  const sendReplyImage = (
    reply: FastifyReply,
    served: ReturnType<ReplyImageService['readImage']>,
    download: boolean,
  ) => {
    reply
      .header('content-type', served.mime)
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'; sandbox")
      .header('cache-control', 'private, no-store');
    if (download) {
      reply.header('content-disposition', `attachment; filename="${served.downloadName}"`);
    }
    return reply.send(served.bytes);
  };

  app.get<{ Params: { id: string } }>(
    '/api/chats/:id/images',
    async (req, reply): Promise<ReplyImageMapResponse | undefined> => {
      reply.header('cache-control', 'no-store');
      if (!deps.replyImages) return { items: {} };
      try {
        return { items: deps.replyImages.listForChat(req.params.id, { includeLocalPaths: true }) };
      } catch (err) {
        if (err instanceof ReplyImageError) return reply.code(err.status).send({ error: err.message });
        if (err instanceof ChatError) return reply.code(404).send({ error: err.message });
        throw err;
      }
    },
  );

  app.get<{ Params: { id: string; imageId: string }; Querystring: { variant?: string; download?: string } }>(
    '/api/chats/:id/images/:imageId',
    async (req, reply) => {
      if (!deps.replyImages) return reply.code(503).send({ error: 'Image previews are unavailable.' });
      try {
        const served = deps.replyImages.readImage({
          scope: 'chat',
          conversationId: req.params.id,
          imageId: req.params.imageId,
        });
        return sendReplyImage(reply, served, req.query.download === '1' || req.query.download === 'true');
      } catch (err) {
        if (err instanceof ReplyImageError) return reply.code(err.status).send({ error: err.message });
        throw err;
      }
    },
  );

  app.post<{ Params: { id: string; imageId: string } }>(
    '/api/chats/:id/images/:imageId/import',
    { bodyLimit: REPLY_IMAGE_LIMITS.maxBytes + 64 * 1024 },
    async (req, reply) => {
      reply.header('cache-control', 'no-store');
      if (!deps.replyImages) return reply.code(503).send({ error: 'Image previews are unavailable.' });
      const ct = String(req.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase();
      if (ct !== 'application/octet-stream') {
        return reply.code(415).send({ error: 'Upload raw image bytes with application/octet-stream.' });
      }
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        return reply.code(400).send({ error: 'Empty image upload.' });
      }
      try {
        return deps.replyImages.importImage({
          scope: 'chat',
          conversationId: req.params.id,
          imageId: req.params.imageId,
          bytes: req.body,
        });
      } catch (err) {
        if (err instanceof ReplyImageError) return reply.code(err.status).send({ error: err.message });
        throw err;
      }
    },
  );

  const canSummarizeHandoff = (sourceAgent: LaunchAgent, excludeSource: boolean): boolean => {
    const runner = deps.summarizer;
    if (!runner || runner.available === false) return false;
    if (excludeSource && runner.hasProviderExcluding) return runner.hasProviderExcluding([sourceAgent]);
    return true;
  };

  const validTargetAgent = (raw: unknown): LaunchAgent | undefined =>
    typeof raw === 'string' && (LAUNCH_AGENTS as readonly string[]).includes(raw) ? (raw as LaunchAgent) : undefined;

  const parseHandoffOptions = (
    rawDestination: unknown,
    rawMode: unknown,
    defaultDestination: HandoffDestination,
  ): { ok: true; destination: HandoffDestination; mode: HandoffMode } | { ok: false; error: string } => {
    let destination = defaultDestination;
    if (rawDestination !== undefined && rawDestination !== '') {
      if (!isHandoffDestination(rawDestination)) {
        return { ok: false, error: 'Invalid handoff destination. Expected chat, terminal, or machine.' };
      }
      destination = rawDestination;
    }
    let mode: HandoffMode = 'smart';
    if (rawMode !== undefined && rawMode !== '') {
      if (!isHandoffMode(rawMode)) {
        return { ok: false, error: 'Invalid handoff mode. Expected smart or detailed.' };
      }
      mode = rawMode;
    }
    return { ok: true, destination, mode };
  };

  app.get('/api/chat-review-config', async (_req, reply) => {
    reply.header('cache-control', 'no-store');
    if (!deps.chatReviews) {
      return {
        reviewers: [],
        reviewer: 'claude-code' as const,
        available: false,
        unavailableReason: 'Second opinion reviews are unavailable.',
        defaultModel: 'sonnet',
      };
    }
    return deps.chatReviews.getConfig();
  });

  app.get<{ Params: { id: string } }>('/api/chats/:id/reviews', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    if (!deps.chatReviews) return reply.code(503).send({ error: 'Chat review is unavailable.' });
    try {
      return deps.chatReviews.listForChat(req.params.id);
    } catch (err) {
      if (err instanceof ChatReviewError) return reply.code(err.status).send({ error: err.message });
      throw err;
    }
  });

  app.post<{ Params: { id: string }; Body: ManualReviewRequest }>('/api/chats/:id/reviews', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    if (!deps.chatReviews) return reply.code(503).send({ error: 'Chat review is unavailable.' });
    try {
      return deps.chatReviews.startManual(req.params.id, req.body);
    } catch (err) {
      if (err instanceof ChatReviewError) return reply.code(err.status).send({ error: err.message });
      throw err;
    }
  });

  app.post<{ Params: { id: string }; Body: ChatReviewOptions & { expectedUpdatedAt?: unknown; mode?: unknown; model?: unknown; reviewer?: unknown; effort?: unknown } }>(
    '/api/chats/:id/review-preference',
    async (req, reply) => {
      reply.header('cache-control', 'no-store');
      if (!deps.chatReviews) return reply.code(503).send({ error: 'Chat review is unavailable.' });
      const mode = req.body?.mode;
      const model = req.body?.model;
      const reviewer = req.body?.reviewer;
      const effort = req.body?.effort;
      if (effort !== undefined && typeof effort !== 'string') {
        return reply.code(400).send({ error: 'Invalid review effort.' });
      }
      // A stale settings dialog must not restore a working-tree grant revoked in another tab.
      if (mode !== 'off' && req.body?.expectedUpdatedAt !== undefined &&
          req.body.expectedUpdatedAt !== (deps.chatReviews.getPreference(req.params.id).updatedAt ?? null)) {
        return reply.code(409).send({ error: 'Review settings changed. Reopen Second opinion.' });
      }
      if (mode === 'update-model') {
        if (typeof model !== 'string') return reply.code(400).send({ error: 'Invalid review model.' });
        // A stale model picker must never grant consent after another tab revoked it.
        const current = deps.chatReviews.getPreference(req.params.id);
        if (reviewer !== undefined && current.reviewer !== reviewer) {
          return reply.code(409).send({ error: 'Reviewer changed. Reopen Second opinion.' });
        }
        if (current.mode !== 'auto') {
          return reply.code(409).send({ error: 'Auto-review is off. Enable it before changing the model.' });
        }
      } else if (mode !== 'off' && mode !== 'auto') {
        return reply.code(400).send({ error: 'Invalid review mode.' });
      }
      if (model !== undefined && typeof model !== 'string') {
        return reply.code(400).send({ error: 'Invalid review model.' });
      }
      if (reviewer !== undefined && typeof reviewer !== 'string') {
        return reply.code(400).send({ error: 'Invalid reviewer agent.' });
      }
      try {
        return deps.chatReviews.setPreference(req.params.id, {
          mode: mode === 'update-model' ? 'auto' : mode,
          scope: req.body.scope,
          instructions: req.body.instructions,
          allowWorkingTree: req.body.allowWorkingTree,
          ...(model !== undefined ? { model } : {}),
          ...(effort !== undefined ? { effort } : {}),
          ...(reviewer !== undefined ? { reviewer: reviewer as ChatAgent } : {}),
        });
      } catch (err) {
        if (err instanceof ChatReviewError) return reply.code(err.status).send({ error: err.message });
        throw err;
      }
    },
  );

  app.post<{ Params: { id: string; reviewId: string }; Body: { turnId?: unknown } | undefined }>(
    '/api/chats/:id/reviews/:reviewId/cancel',
    async (req, reply) => {
      reply.header('cache-control', 'no-store');
      if (!deps.chatReviews) return reply.code(503).send({ error: 'Chat review is unavailable.' });
      const turnId = req.body?.turnId;
      if (typeof turnId !== 'string' || !turnId.trim()) {
        return reply.code(400).send({ error: 'turnId is required.' });
      }
      try {
        return deps.chatReviews.cancelReview(req.params.id, turnId, req.params.reviewId);
      } catch (err) {
        if (err instanceof ChatReviewError) return reply.code(err.status).send({ error: err.message });
        throw err;
      }
    },
  );

  app.post<{ Params: { id: string; reviewId: string }; Body: { turnId?: unknown; findingId?: unknown; dismissed?: unknown } | undefined }>(
    '/api/chats/:id/reviews/:reviewId/dismiss',
    async (req, reply) => {
      reply.header('cache-control', 'no-store');
      if (!deps.chatReviews) return reply.code(503).send({ error: 'Chat review is unavailable.' });
      const turnId = req.body?.turnId;
      const findingId = req.body?.findingId;
      const dismissed = req.body?.dismissed;
      if (typeof turnId !== 'string' || !turnId.trim() || typeof findingId !== 'string' || !findingId.trim()) {
        return reply.code(400).send({ error: 'turnId and findingId are required.' });
      }
      if (dismissed !== undefined && typeof dismissed !== 'boolean') {
        return reply.code(400).send({ error: 'dismissed must be a boolean.' });
      }
      try {
        return deps.chatReviews.dismissFinding(req.params.id, turnId, req.params.reviewId, findingId, dismissed ?? true);
      } catch (err) {
        if (err instanceof ChatReviewError) return reply.code(err.status).send({ error: err.message });
        throw err;
      }
    },
  );

  app.get<{ Params: { id: string; view: string }; Querystring: { file?: string; destination?: string; mode?: string } }>(
    '/api/chats/:id/:view', async (req, reply) => {
      reply.header('cache-control', 'no-store');
      if (!deps.chats) return reply.code(503).send({ error: 'Chat is unavailable.' });
      const { id, view } = req.params;
      try {
        if (view === 'changes') return await deps.chats.changes(id, req.query.file);
        if (view === 'handoff') {
          const parsed = parseHandoffOptions(req.query.destination, req.query.mode, 'chat');
          if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
          const chat = deps.chats.get(id);
          const episode = chat.sessionId ? episodes?.get(chat.sessionId)?.episode ?? null : null;
          const result = await deps.chats.handoff(id, episode, {
            destination: parsed.destination,
            mode: parsed.mode,
          });
          const excludeSource = Boolean(deps.chats.lastErrorKind(id));
          return { ...result, canSummarize: canSummarizeHandoff(chat.agent, excludeSource) };
        }
        if (view === 'machine-handoff') {
          const parsed = parseHandoffOptions('machine', req.query.mode, 'machine');
          if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
          return deps.chats.machineHandoff(id, undefined, { mode: parsed.mode });
        }
        if (view === 'machine-patch') return await deps.chats.machinePatch(id);
        return reply.code(404).send({ error: 'Unknown chat view.' });
      } catch (err) {
        if (err instanceof ChatError || err instanceof ReviewError || err instanceof HandoffGitError)
          return reply.code(409).send({ error: err.message });
        throw err;
      }
    });

  app.post<{ Params: { id: string }; Body: { targetAgent?: unknown; destination?: unknown; mode?: unknown; turnId?: unknown } | undefined }>(
    '/api/chats/:id/handoff/summarize', async (req, reply) => {
      reply.header('cache-control', 'no-store');
      if (!deps.chats) return reply.code(503).send({ error: 'Chat is unavailable.' });
      if (!deps.summarizer || deps.summarizer.available === false) {
        return reply.code(400).send({ error: 'No supported coding agent CLI is available to summarize this handoff.' });
      }
      const parsed = parseHandoffOptions(req.body?.destination, req.body?.mode, 'chat');
      if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
      const targetAgent = validTargetAgent(req.body?.targetAgent);
      const requestedTurnId = typeof req.body?.turnId === 'string' && req.body.turnId.trim() ? req.body.turnId.trim() : undefined;
      try {
        const { chat, turnId: initialTurnId, items, errorKind } = deps.chats.handoffItems(req.params.id);
        if (requestedTurnId && requestedTurnId !== initialTurnId) {
          return reply.code(409).send({ error: 'The conversation changed. Refresh the handoff draft and try again.' });
        }
        const excludeSource = Boolean(errorKind);
        const { content, extras, model, partial, partialReason } = await summarizeForHandoff(deps.summarizer, items, {
          preferProvider: targetAgent,
          excludeProviders: excludeSource ? [chat.agent] : undefined,
        });
        const result = await deps.chats.handoff(
          req.params.id,
          { content, stale: false, model },
          {
            aiSummarized: true,
            summaryProvider: model,
            summaryExtras: extras,
            summaryPartial: partial,
            summaryPartialReason: partialReason,
            expectedTurnId: initialTurnId,
            destination: parsed.destination,
            mode: parsed.mode,
          },
        );
        return { ...result, canSummarize: canSummarizeHandoff(chat.agent, excludeSource) };
      } catch (err) {
        if (err instanceof ChatError) return reply.code(409).send({ error: err.message });
        if (err instanceof SummarizerError) return reply.code(400).send({ error: err.message });
        throw err;
      }
    });

  app.post<{ Body: ChatPreferenceRequest }>('/api/chat-preferences', async (req, reply) => {
    if (!deps.chats) return reply.code(503).send({ error: 'Chat is unavailable.' });
    try { return deps.chats.preferences(req.body); }
    catch (err) {
      if (err instanceof ChatError) return reply.code(409).send({ error: err.message });
      throw err;
    }
  });

  app.post<{ Body: ChatArchiveRequest }>('/api/chats/archive', async (req, reply) => {
    if (!deps.chats) return reply.code(503).send({ error: 'Chat is unavailable.' });
    try {
      deps.chats.setArchived(req.body);
      return { ok: true };
    } catch (err) {
      if (err instanceof ChatError) return reply.code(409).send({ error: err.message });
      throw err;
    }
  });

  app.post<{ Body: HandoffGit & { cwd: string; agent: ChatAgent; projectId: string } }>(
    '/api/handoff-git', async (req, reply) => {
      const { cwd, agent, projectId } = req.body ?? {};
      if (agent === 'gemini') return reply.code(409).send({ error: 'Handoff into Gemini Chat is not supported yet.' });
      const authorized = () => !!projectId && !reply.raw.destroyed &&
        deps.chats?.preferences({ action: 'read', cwd, agent }).projectId === projectId;
      try {
        if (!authorized()) throw new ChatError('Choose the destination folder again.');
        return await receiveGit(cwd, req.body, authorized);
      } catch (err) {
        if (err instanceof ChatError || err instanceof HandoffGitError) return reply.code(409).send({ error: err.message });
        throw err;
      }
    });

  app.post<{ Body: ChatCommand }>('/api/chats', async (req, reply) => {
    if (!deps.chats) return reply.code(503).send({ error: 'Chat is unavailable.' });
    try { return await deps.chats.submit(req.body); }
    catch (err) {
      if (err instanceof ChatError) return reply.code(409).send({ error: err.message });
      throw err;
    }
  });

  app.post<{ Querystring: { name?: string; turnId?: string; action?: string; chatId?: string; cwd?: string } }>(
    '/api/chat-uploads',
    {
      bodyLimit: CHAT_UPLOAD_FILE_LIMIT,
      preParsing: async (req, reply, payload) => {
        if (!deps.chats) {
          return reply.code(503).send({ error: 'Chat is unavailable.' });
        }
        const ct = String(req.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase();
        if (ct !== 'application/octet-stream') {
          return reply.code(415).send({ error: 'Upload raw file bytes with application/octet-stream.' });
        }
        let release: (() => void) | undefined;
        try {
          release = deps.chats.beginUpload();
        } catch (err) {
          if (err instanceof UploadError) {
            return reply.code(err.status).send({ error: err.message });
          }
          throw err;
        }
        req.raw.once('close', release);
        reply.raw.once('close', release);
        reply.raw.once('finish', release);
        return payload;
      },
    },
    async (req, reply) => {
      reply.header('cache-control', 'no-store');
      if (!deps.chats) return reply.code(503).send({ error: 'Chat is unavailable.' });
      if (req.raw.aborted) return reply.code(499).send({ error: 'Upload cancelled.' });
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        return reply.code(400).send({ error: 'Empty file.' });
      }
      try {
        return deps.chats.stageUpload({
          name: req.query.name,
          bytes: req.body,
          turnId: req.query.turnId,
          action: req.query.action,
          chatId: req.query.chatId,
          cwd: req.query.cwd,
        });
      } catch (err) {
        if (err instanceof UploadError) return reply.code(err.status).send({ error: err.message });
        if (err instanceof ChatError) return reply.code(409).send({ error: err.message });
        throw err;
      }
    },
  );

  app.delete<{ Params: { id: string } }>('/api/chat-uploads/:id', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    if (!deps.chats) return reply.code(503).send({ error: 'Chat is unavailable.' });
    return { ok: true, cancelled: deps.chats.cancelUpload(req.params.id) };
  });

  app.get<{ Params: { id: string } }>('/ws/chat/:id', { websocket: true }, (socket, req) => {
    if (!deps.chats) return socket.close(1011);
    try {
      const off = deps.chats.subscribe(req.params.id, frame => {
        if (socket.bufferedAmount > 2097152) return socket.close(1013);
        if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(frame));
      });
      socket.on('close', off);
      socket.on('error', off);
    } catch { socket.close(1008); }
  });

  // --- terminals ---
  let cachedAgents: { at: number; list: AgentStatusDTO[] } | null = null;
  app.get('/api/agents', async (): Promise<AgentStatusDTO[]> => {
    const now = Date.now();
    if (cachedAgents && now - cachedAgents.at < 15_000) return cachedAgents.list;
    const list = await Promise.all(
      LAUNCH_AGENTS.map(async (kind): Promise<AgentStatusDTO> => {
        const adapter = adapters.get(kind);
        if (!adapter) return { kind, installed: false };
        try {
          const detected = await adapter.detect();
          return { kind, installed: detected.installed, version: detected.version };
        } catch {
          return { kind, installed: false };
        }
      }),
    );
    cachedAgents = { at: now, list };
    return list;
  });

  app.get('/api/agents/:agent/models', async (req: FastifyRequest<{ Params: { agent: string } }>) => {
    return await adapters.get(req.params.agent)?.listModels?.() ?? [];
  });

  app.post('/api/terminals', async (req: FastifyRequest<{ Body: LaunchRequest }>, reply) => {
    try {
      return await terminals.create(req.body ?? ({} as LaunchRequest));
    } catch (err) {
      if (err instanceof LaunchError) return reply.code(400).send({ error: err.message });
      console.error('[terminals] launch failed:', err);
      return reply.code(500).send({ error: 'Could not launch the terminal.' });
    }
  });

  // Copies a file dropped onto a terminal when the panel can't give the agent a readable path.
  app.post<{ Querystring: { name?: string } }>(
    '/api/terminal-files',
    { bodyLimit: TERMINAL_FILE_LIMIT },
    async (req, reply) => {
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) return reply.code(400).send({ error: 'Empty file.' });
      try {
        return { path: await saveTerminalFile(config.home, req.query.name, req.body) };
      } catch (err) {
        console.error('[terminals] could not save dropped file:', err);
        return reply.code(500).send({ error: 'Could not save the file.' });
      }
    },
  );

  app.delete('/api/terminals/:id', async (req: FastifyRequest<{ Params: { id: string }; Querystring: { session?: string } }>, reply) => {
    if (!TERMINAL_ID.test(req.params.id)) return reply.code(400).send({ error: 'invalid id' });
    const target = store.getTerminal(req.params.id);
    if (!target || target.closedAt || req.query.session !== (target.currentSessionId ?? '')) {
      return reply.code(409).send({ error: 'Terminal changed. Refresh and try again.' });
    }
    deps.agentEvents?.terminal(target, 'stop_requested');
    await terminals.kill(req.params.id);
    return { ok: true };
  });

  // --- sessions ---

  app.post('/api/sessions/:id/seen', async (req: FastifyRequest<{ Params: { id: string } }>) => {
    sessions.markSeen(req.params.id);
    return { ok: true };
  });

  app.get<{ Params: { id: string }; Querystring: { mode?: string } }>('/api/sessions/:id/chat', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const parsed = parseHandoffOptions('chat', req.query.mode, 'chat');
    if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
    const { id } = req.params;
    const source = sessionSource(store, search, id);
    if (!source) return reply.code(404).send({ error: 'Source session or project unavailable.' });
    const { cwd, messages, revision, canFork } = source;
    const row = store.getSession(id);
    const episode = episodes.get(id).episode;
    const win = search.handoffWindow(id, {
      limit: parsed.mode === 'detailed' ? 80 : 40,
      expectedTotal: row?.summary?.messageCount ?? null,
    });
    const prompt = handoffPrompt(win.messages, episode, await workspaceStatus(cwd), {
      destination: 'chat',
      mode: parsed.mode,
      maxCharsOverride: HANDOFF_BUDGETS.chat.sessionSummaryMaxChars,
      sourceMeta: {
        totalMessages: win.sourceCoverage === 'unknown' ? null : win.totalIndexed,
        sourceCoverage: win.sourceCoverage,
        ...(win.partialReason ? { partialReason: win.partialReason } : {}),
      },
    });
    return { cwd, messages, revision, canFork, prompt, hasSummary: !!episode?.content && !episode.stale } satisfies SessionChatPreview;
  });

  const sessionHandoffRevision = (row: NonNullable<ReturnType<Store['getSession']>>): string => {
    const counts = search.counts(row.id);
    return crypto
      .createHash('sha256')
      .update(JSON.stringify([
        row.id,
        row.cwd,
        row.transcriptPath,
        row.transcriptOffset,
        row.status,
        row.lastActivityAt,
        row.summary?.messageCount ?? 0,
        counts.conversational,
      ]))
      .digest('hex')
      .slice(0, 16);
  };

  app.get<{ Params: { id: string }; Querystring: { destination?: string; mode?: string } }>(
    '/api/sessions/:id/handoff', async (req, reply) => {
      reply.header('cache-control', 'no-store');
      const parsed = parseHandoffOptions(req.query.destination, req.query.mode, 'terminal');
      if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
      const row = store.getSession(req.params.id);
      if (!row || !adapters.has(row.agentKind)) return reply.code(404).send({ error: 'Session not found.' });
      const { cwd } = toSessionDTO(row);
      if (!cwd) return reply.code(400).send({ error: 'This session has no project directory.' });
      const revision = sessionHandoffRevision(row);
      const status = parsed.destination === 'machine' ? '' : await workspaceStatus(cwd);
      const sourceAgent = (LAUNCH_AGENTS as readonly string[]).includes(row.agentKind)
        ? (row.agentKind as LaunchAgent)
        : 'claude-code';
      const episode = parsed.destination === 'machine' ? null : episodes.get(row.id).episode;
      const win = search.handoffWindow(row.id, {
        limit: parsed.mode === 'detailed' ? 80 : 40,
        expectedTotal: row.summary?.messageCount ?? null,
      });
      const pkg = buildHandoffPackage({
        sourceKind: 'session',
        sourceId: row.id,
        sourceAgent,
        cwd,
        messages: win.messages,
        episode,
        gitStatus: status,
        destination: parsed.destination,
        mode: parsed.mode,
        maxCharsOverride: parsed.destination === 'chat' ? HANDOFF_BUDGETS.chat.sessionSummaryMaxChars : undefined,
        sourceMeta: {
          totalMessages: win.sourceCoverage === 'unknown' ? null : win.totalIndexed,
          sourceCoverage: win.sourceCoverage,
          ...(win.partialReason ? { partialReason: win.partialReason } : {}),
        },
      });
      const excludeSource = row.lastError?.kind === 'usage_limit' || row.lastError?.kind === 'credits_depleted';
      return { cwd, revision, prompt: pkg.prompt, package: pkg, canSummarize: canSummarizeHandoff(sourceAgent, excludeSource) };
    });

  app.post<{ Params: { id: string }; Body: { targetAgent?: unknown; destination?: unknown; mode?: unknown; revision?: unknown } | undefined }>(
    '/api/sessions/:id/handoff/summarize', async (req, reply) => {
      reply.header('cache-control', 'no-store');
      if (!deps.summarizer || deps.summarizer.available === false) {
        return reply.code(400).send({ error: 'No supported coding agent CLI is available to summarize this handoff.' });
      }
      const parsed = parseHandoffOptions(req.body?.destination, req.body?.mode, 'terminal');
      if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
      const row = store.getSession(req.params.id);
      if (!row || !adapters.has(row.agentKind)) return reply.code(404).send({ error: 'Session not found.' });
      const { cwd } = toSessionDTO(row);
      if (!cwd) return reply.code(400).send({ error: 'This session has no project directory.' });
      const initialRevision = sessionHandoffRevision(row);
      const requestedRevision = typeof req.body?.revision === 'string' && req.body.revision.trim() ? req.body.revision.trim() : undefined;
      if (requestedRevision && requestedRevision !== initialRevision) {
        return reply.code(409).send({ error: 'The session changed. Refresh the handoff draft and try again.' });
      }
      const sourceAgent = (LAUNCH_AGENTS as readonly string[]).includes(row.agentKind)
        ? (row.agentKind as LaunchAgent)
        : 'claude-code';
      const targetAgent = validTargetAgent(req.body?.targetAgent);
      const excludeSource = row.lastError?.kind === 'usage_limit' || row.lastError?.kind === 'credits_depleted';
      try {
        const adapter = adapters.get(row.agentKind);
        const win = search.handoffWindow(row.id, {
          limit: parsed.mode === 'detailed' ? 80 : 40,
          expectedTotal: row.summary?.messageCount ?? null,
        });
        let items: import('@agentvan/shared').TranscriptItem[];
        let sourcePartial = false;
        let sourcePartialReason: string | undefined;
        if (row.transcriptPath && adapter?.readItems) {
          const read = await adapter.readItems(row.transcriptPath, { limit: 1_000_000 });
          items = read.items;
          if (read.hasBefore || read.hasAfter) {
            sourcePartial = true;
            sourcePartialReason = 'Transcript read returned a partial window; older or newer items may be omitted.';
          }
        } else {
          items = win.messages.map((m, i) => ({
            id: `msg-${i}`,
            kind: m.kind,
            text: m.text,
            at: null,
          }));
          if (win.sourceCoverage !== 'complete' || row.transcriptPath) {
            sourcePartial = true;
            sourcePartialReason =
              win.partialReason ?? 'Full transcript was unavailable; summary was generated from indexed excerpts.';
          }
        }
        const { content, extras, model, partial, partialReason } = await summarizeForHandoff(deps.summarizer, items, {
          preferProvider: targetAgent,
          excludeProviders: excludeSource ? [sourceAgent] : undefined,
          sourcePartial,
          sourcePartialReason,
        });
        // Revalidate session revision after async model work to reject stale results.
        const latestRow = store.getSession(req.params.id);
        if (!latestRow || sessionHandoffRevision(latestRow) !== initialRevision) {
          return reply.code(409).send({ error: 'The session changed while generating the summary. Refresh the handoff draft and try again.' });
        }
        const status = parsed.destination === 'machine' ? '' : await workspaceStatus(cwd);
        const latestAfterStatus = store.getSession(req.params.id);
        if (!latestAfterStatus || sessionHandoffRevision(latestAfterStatus) !== initialRevision) {
          return reply.code(409).send({ error: 'The session changed while generating the summary. Refresh the handoff draft and try again.' });
        }
        const effectiveCoverage = partial ? 'partial' : win.sourceCoverage;
        const pkg = buildHandoffPackage({
          sourceKind: 'session',
          sourceId: row.id,
          sourceAgent,
          cwd,
          messages: win.messages,
          episode: { content, stale: false, model },
          gitStatus: status,
          aiSummarized: true,
          summaryProvider: model,
          summaryExtras: extras,
          summaryPartial: partial,
          destination: parsed.destination,
          mode: parsed.mode,
          maxCharsOverride: parsed.destination === 'chat' ? HANDOFF_BUDGETS.chat.sessionSummaryMaxChars : undefined,
          sourceMeta: {
            totalMessages: win.sourceCoverage === 'unknown' ? null : win.totalIndexed,
            sourceCoverage: effectiveCoverage,
            ...(partialReason ?? win.partialReason ? { partialReason: partialReason ?? win.partialReason } : {}),
          },
        });
        return { cwd, revision: initialRevision, prompt: pkg.prompt, package: pkg, canSummarize: canSummarizeHandoff(sourceAgent, excludeSource) };
      } catch (err) {
        if (err instanceof SummarizerError) return reply.code(400).send({ error: err.message });
        throw err;
      }
    });

  app.get(
    '/api/sessions/:id/transcript',
    async (
      req: FastifyRequest<{ Params: { id: string }; Querystring: { limit?: string; around?: string } }>,
      reply: FastifyReply,
    ): Promise<TranscriptResponse | undefined> => {
      const row = store.getSession(req.params.id);
      if (!row?.transcriptPath) return reply.code(404).send({ error: 'No transcript.' });
      const adapter = adapters.get(row.agentKind);
      if (!adapter) return reply.code(404).send({ error: 'No adapter.' });
      const limit = Math.min(10_000, Math.max(1, Number(req.query.limit ?? 300) || 300));
      try {
        const window = await adapter.readItems(row.transcriptPath, { limit, around: req.query.around || undefined });
        return { sessionId: row.id, ...window };
      } catch {
        return reply.code(404).send({ error: 'Could not read the transcript.' });
      }
    },
  );

  app.get<{ Params: { id: string }; Querystring: { limit?: string; around?: string } }>(
    '/api/sessions/:id/images',
    async (req, reply): Promise<ReplyImageMapResponse | undefined> => {
      reply.header('cache-control', 'no-store');
      if (!deps.replyImages) return { items: {} };
      const row = store.getSession(req.params.id);
      if (!row?.transcriptPath) return reply.code(404).send({ error: 'No transcript.' });
      const adapter = adapters.get(row.agentKind);
      if (!adapter) return reply.code(404).send({ error: 'No adapter.' });
      const limit = Math.min(10_000, Math.max(1, Number(req.query.limit ?? 400) || 400));
      try {
        const window = await adapter.readItems(row.transcriptPath, { limit, around: req.query.around || undefined });
        return { items: deps.replyImages.listForSession(row.id, window.items) };
      } catch (err) {
        if (err instanceof ReplyImageError) return reply.code(err.status).send({ error: err.message });
        return reply.code(404).send({ error: 'Could not read session images.' });
      }
    },
  );

  app.get<{ Params: { id: string; imageId: string }; Querystring: { variant?: string; download?: string } }>(
    '/api/sessions/:id/images/:imageId',
    async (req, reply) => {
      if (!deps.replyImages) return reply.code(503).send({ error: 'Image previews are unavailable.' });
      try {
        const served = deps.replyImages.readImage({
          scope: 'session',
          conversationId: req.params.id,
          imageId: req.params.imageId,
        });
        return sendReplyImage(reply, served, req.query.download === '1' || req.query.download === 'true');
      } catch (err) {
        if (err instanceof ReplyImageError) return reply.code(err.status).send({ error: err.message });
        throw err;
      }
    },
  );

  app.post<{ Params: { id: string; imageId: string } }>(
    '/api/sessions/:id/images/:imageId/import',
    { bodyLimit: REPLY_IMAGE_LIMITS.maxBytes + 64 * 1024 },
    async (req, reply) => {
      reply.header('cache-control', 'no-store');
      if (!deps.replyImages) return reply.code(503).send({ error: 'Image previews are unavailable.' });
      const ct = String(req.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase();
      if (ct !== 'application/octet-stream') {
        return reply.code(415).send({ error: 'Upload raw image bytes with application/octet-stream.' });
      }
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        return reply.code(400).send({ error: 'Empty image upload.' });
      }
      try {
        return deps.replyImages.importImage({
          scope: 'session',
          conversationId: req.params.id,
          imageId: req.params.imageId,
          bytes: req.body,
        });
      } catch (err) {
        if (err instanceof ReplyImageError) return reply.code(err.status).send({ error: err.message });
        throw err;
      }
    },
  );

  // --- per-session load selection (docs/10-session-load-selection.md) ---

  // The launcher can open a session in any directory, so no known project is required; the directory must exist.
  app.get('/api/launch-options', async (req: FastifyRequest<{ Querystring: { cwd?: string } }>, reply) => {
    const raw = req.query.cwd;
    const cwd = typeof raw === 'string' && raw ? path.resolve(expandHome(raw)) : null;
    const adapter = [...adapters.values()].find((a) => a.readLaunchOptions);
    if (!cwd || !adapter?.readLaunchOptions) return reply.code(404).send({ error: 'No options.' });
    try {
      if (!fs.statSync(cwd).isDirectory()) throw new Error();
    } catch {
      return reply.code(404).send({ error: `Directory not found: ${cwd}` });
    }
    return adapter.readLaunchOptions(cwd);
  });

  // --- project settings ---

  // Only known projects (directories with at least one session) are written to.
  const knownProject = (cwd: unknown): string | null => {
    if (typeof cwd !== 'string' || !cwd) return null;
    return store.listSessions().some((row) => toSessionDTO(row).projectCwd === cwd || row.cwd === cwd) ? cwd : null;
  };
  const configAdapter = () => [...adapters.values()].find((a) => a.readProjectConfig && a.applyProjectConfig);

  app.get('/api/project-config', async (req: FastifyRequest<{ Querystring: { cwd?: string } }>, reply) => {
    const cwd = knownProject(req.query.cwd);
    const adapter = configAdapter();
    if (!cwd || !adapter?.readProjectConfig) return reply.code(404).send({ error: 'This directory is not a known project.' });
    return adapter.readProjectConfig(cwd);
  });

  app.post(
    '/api/project-config',
    async (req: FastifyRequest<{ Body: { cwd?: string; change?: ProjectConfigChange } }>, reply) => {
      const cwd = knownProject(req.body?.cwd);
      const adapter = configAdapter();
      if (!cwd || !adapter?.applyProjectConfig) return reply.code(404).send({ error: 'This directory is not a known project.' });
      if (!req.body?.change) return reply.code(400).send({ error: 'No change specified.' });
      try {
        return adapter.applyProjectConfig(cwd, req.body.change);
      } catch (err) {
        if (err instanceof ConfigError) return reply.code(400).send({ error: err.message });
        console.error('[config] failed to write setting:', err);
        return reply.code(500).send({ error: 'Could not write the setting.' });
      }
    },
  );

  // --- context inspector ---

  // The report reads the whole transcript; it isn't recomputed while the file is unchanged.
  const reports = new Map<string, { size: number; report: ContextReport }>();
  app.get('/api/sessions/:id/context', async (req: FastifyRequest<{ Params: { id: string } }>, reply) => {
    const row = store.getSession(req.params.id);
    if (!row?.transcriptPath) return reply.code(404).send({ error: 'This session has no transcript.' });
    const adapter = adapters.get(row.agentKind);
    if (!adapter?.inspect) return reply.code(404).send({ error: 'No context breakdown for this agent.' });
    try {
      const { size } = await fs.promises.stat(row.transcriptPath);
      const cached = reports.get(row.id);
      if (cached?.size === size) return cached.report;
      const report = await adapter.inspect(row.id, row.transcriptPath);
      // Keep the few most recently viewed reports.
      if (reports.size >= 50) reports.clear();
      reports.set(row.id, { size, report });
      return report;
    } catch (err) {
      console.error('[inspect] failed to build report:', err);
      return reply.code(500).send({ error: 'Could not build the context breakdown.' });
    }
  });

  // --- memory MCP server ---

  app.post('/mcp', async (req, reply) => {
    // The calling session is found from the terminal id; for calls from outside the panel the project is unknown.
    const header = req.headers['x-agentvan-terminal'];
    const terminalId = (Array.isArray(header) ? header[0] : header)?.trim();
    const terminal = terminalId && TERMINAL_ID.test(terminalId) ? store.getTerminal(terminalId) : null;
    const session = terminal?.currentSessionId ? store.getSession(terminal.currentSessionId) : null;
    const ctx: McpContext = {
      sessionId: session?.id ?? null,
      cwd: session?.cwd ?? terminal?.cwd ?? null,
      agentKind: session?.agentKind ?? terminal?.agentKind ?? null,
    };

    const body = req.body;
    if (Array.isArray(body)) {
      const replies = (await Promise.all(body.map((m) => mcp.handle(m, ctx)))).filter((m) => m !== null);
      return replies.length ? reply.send(replies) : reply.code(202).send();
    }
    const response = await mcp.handle(body, ctx);
    return response === null ? reply.code(202).send() : reply.send(response);
  });
  // No server-to-client stream is offered; the transport specifies signalling this with 405.
  app.get('/mcp', async (_req, reply) => reply.code(405).header('allow', 'POST').send());
  app.delete('/mcp', async (_req, reply) => reply.code(405).header('allow', 'POST').send());

  // --- AgentVan memory store ---

  const memoryChanged = () => store.emit('change', { type: 'memory' });
  const guarded = async <T>(reply: FastifyReply, task: () => Promise<T>) => {
    try {
      const result = await task();
      memoryChanged();
      return result;
    } catch (err) {
      if (err instanceof MemoryError) return reply.code(400).send({ error: err.message });
      console.error('[memory] operation failed:', err);
      return reply.code(500).send({ error: 'Memory operation failed.' });
    }
  };

  app.get(
    '/api/agentvan-memory',
    async (): Promise<AgentVanMemoryResponse> => ({ memories: memory.list(), scopes: memory.scopes(), root: memory.root }),
  );

  app.post('/api/agentvan-memory', async (req: FastifyRequest<{ Body: MemoryCreateRequest }>, reply) =>
    guarded(reply, () => {
      const { scope, ...fields } = req.body ?? ({} as MemoryCreateRequest);
      return memory.create(String(scope ?? ''), fields as MemoryFields);
    }),
  );

  app.put('/api/agentvan-memory', async (req: FastifyRequest<{ Body: { id: string; edits: Partial<MemoryFields> } }>, reply) =>
    guarded(reply, () => memory.edit(String(req.body?.id ?? ''), req.body?.edits ?? {})),
  );

  app.post('/api/agentvan-memory/action', async (req: FastifyRequest<{ Body: MemoryActionRequest }>, reply) =>
    guarded(reply, () => {
      const { id, action, edits } = req.body ?? ({} as MemoryActionRequest);
      switch (action) {
        case 'approve':
          return memory.approve(String(id), edits ?? {}, req.body.quarantine);
        case 'reject':
          return memory.reject(String(id));
        case 'archive':
          return memory.archive(String(id));
        case 'restore':
          return memory.restore(String(id));
        case 'keep':
          return memory.keep(String(id));
        default:
          throw new MemoryError('Unknown action.');
      }
    }),
  );

  app.post('/api/agentvan-memory/bulk', async (req: FastifyRequest<{ Body: MemoryBulkRequest }>, reply) =>
    guarded(reply, async () => {
      const { ids, action } = req.body ?? ({} as MemoryBulkRequest);
      if (action !== 'approve' && action !== 'reject') throw new MemoryError('Unknown action.');
      if (!Array.isArray(ids) || ids.length === 0) throw new MemoryError('No records given.');
      return memory.bulk(action, ids.map(String));
    }),
  );

  const reviews = '/api/agentvan-memory/reviews';
  app.get(reviews, async () => deps.reviews.list());
  app.get(reviews + '/:id', async (req: FastifyRequest<{ Params: { id: string } }>, reply) => {
    try { return deps.reviews.get(req.params.id); }
    catch { return reply.code(404).send({ error: 'Review unavailable.' }); }
  });
  app.post(reviews, async (req: FastifyRequest<{ Body: ReviewRequest }>, reply) =>
    guarded(reply, async () => deps.reviews.start(req.body)));
  app.post(reviews + '/:id', async (req: FastifyRequest<{ Params: { id: string }; Body: ReviewAction }>, reply) =>
    guarded(reply, () => deps.reviews.action(req.params.id, req.body)));

  // --- session summary ---

  app.get('/api/sessions/:id/episode', async (req: FastifyRequest<{ Params: { id: string } }>): Promise<EpisodeResponse> =>
    episodes.get(req.params.id),
  );

  app.post(
    '/api/sessions/:id/episode',
    async (req: FastifyRequest<{ Params: { id: string }; Body: SummarizeRequest | undefined }>, reply) => {
      const { model, effort } = req.body ?? {};
      if (model !== undefined && (!isSummaryModel(model) || !model.trim())) {
        return reply.code(400).send({ error: 'Unknown model.' });
      }
      if (effort !== undefined && (!model || !isEffort(effort))) {
        return reply.code(400).send({ error: 'Unknown effort level.' });
      }
      const result = episodes.request(req.params.id, model, effort);
      if (!result.ok) return reply.code(400).send({ error: result.reason });
      return episodes.get(req.params.id);
    },
  );

  // --- settings ---

  app.get('/api/settings', async (): Promise<SettingsDTO> => settings.get());

  app.put('/api/settings', async (req: FastifyRequest<{ Body: SettingsUpdateRequest | undefined }>, reply) => {
    try {
      const updated = settings.update(req.body ?? {});
      if (req.body && 'monitorExternalSessions' in req.body) {
        sessions.setExternalMonitoringEnabled(updated.monitorExternalSessions);
      }
      store.emit('change', { type: 'settings', settings: updated });
      return updated;
    } catch (err) {
      if (err instanceof SettingsError) return reply.code(400).send({ error: err.message });
      throw err;
    }
  });

  // --- external session monitoring hooks ---

  app.get('/api/external-monitoring', async (_req, reply): Promise<ExternalMonitoringStatusDTO | undefined> => {
    if (!deps.externalHooks) return reply.code(503).send({ error: 'External session monitoring is unavailable.' });
    return deps.externalHooks.status();
  });

  app.post(
    '/api/external-monitoring/hooks',
    async (req: FastifyRequest<{ Body: ExternalHookActionRequest | undefined }>, reply) => {
      if (!deps.externalHooks) return reply.code(503).send({ error: 'External session monitoring is unavailable.' });
      const agent = validTargetAgent(req.body?.agent);
      const action = req.body?.action;
      if (!agent || (action !== 'install' && action !== 'uninstall')) {
        return reply.code(400).send({ error: 'Choose an agent and action (install or uninstall).' });
      }
      try {
        return deps.externalHooks.apply(agent, action);
      } catch (err) {
        if (err instanceof ExternalHooksError) return reply.code(400).send({ error: err.message });
        throw err;
      }
    },
  );

  // --- macOS sleep control (`sudo pmset -a disablesleep 0|1`) ---

  app.get('/api/system/sleep', async (_req, reply) => {
    try {
      return await sleep.get();
    } catch (err) {
      if (err instanceof SleepError) return reply.code(err.status).send({ error: err.message });
      console.error('[sleep] failed to read status:', err);
      return reply.code(500).send({ error: 'Could not read sleep status.' });
    }
  });

  app.put('/api/system/sleep', async (req: FastifyRequest<{ Body: { sleepDisabled?: unknown } | undefined }>, reply) => {
    if (typeof req.body?.sleepDisabled !== 'boolean') {
      return reply.code(400).send({ error: 'sleepDisabled must be a boolean.' });
    }
    try {
      const updated = await sleep.set(req.body.sleepDisabled);
      store.emit('change', { type: 'sleep', sleep: updated });
      return updated;
    } catch (err) {
      if (err instanceof SleepError) return reply.code(err.status).send({ error: err.message });
      console.error('[sleep] failed to update status:', err);
      return reply.code(500).send({ error: 'Could not update sleep setting.' });
    }
  });

  // --- built-in memory (read-only) & cross-project search ---

  const nativeMemory = async (): Promise<MemoryResponse> => {
    // Map the agent's project directory name to a working directory by looking at the sessions in it.
    const slug = (p: string) => p.replace(/[^A-Za-z0-9]/g, '-');
    const pathByDir = new Map<string, string>();
    for (const row of store.listSessions()) {
      const cwd = row.summary?.cwd ?? row.projectCwd ?? row.cwd;
      if (row.agentKind !== 'claude-code' || !row.transcriptPath || !cwd) continue;
      const dir = path.basename(path.dirname(row.transcriptPath));
      // If the directory name derives from the path itself it's an exact match; otherwise the first one seen will do.
      if (slug(cwd) === dir || !pathByDir.has(dir)) pathByDir.set(dir, cwd);
    }

    const projects: MemoryProjectDTO[] = [];
    let indexLimit = { lines: 200, bytes: 25_000 };
    for (const adapter of adapters.values()) {
      if (!adapter.listNativeMemory) continue;
      if (adapter.nativeMemoryIndexLimit) indexLimit = adapter.nativeMemoryIndexLimit;
      for (const project of await adapter.listNativeMemory()) {
        projects.push({
          dir: project.dir,
          path: pathByDir.get(project.dir) ?? null,
          index: project.index,
          memories: project.memories.map((m) => ({
            ...m,
            id: `${project.dir}/${m.file}`,
            projectDir: project.dir,
            revision: crypto.createHash('sha256').update(JSON.stringify([pathByDir.get(project.dir), m])).digest('hex'),
            importName: slugify(m.name, 64),
            importType: MEMORY_TYPES.find((type) => type === m.type) ?? 'reference',
          })),
        });
      }
    }
    projects.sort((a, b) => b.memories.length - a.memories.length);
    return { projects, indexLimit };
  };

  const projectCatalog = new ProjectCatalog({
    store,
    chats: deps.chats,
    memory,
    orchestration: deps.orchestration,
  });
  const unifiedSearch = new UnifiedSearchService({
    catalog: projectCatalog,
    store,
    search,
    episodes,
    memory,
    chats: deps.chats,
    listNativeMemory: async () => (await nativeMemory()).projects,
  });
  const codeSearch = new CodeSearchService(projectCatalog);

  const onStoreChange = (message: ServerMessage) => {
    if (
      message.type === 'chat' ||
      message.type === 'session' ||
      message.type === 'terminal' ||
      message.type === 'memory' ||
      message.type === 'orchestration' ||
      message.type === 'history-removed'
    ) {
      projectCatalog.invalidate();
      if (message.type === 'memory') unifiedSearch.invalidateNativeCache();
    }
  };
  store?.on('change', onStoreChange);
  app.addHook('onClose', async () => {
    store?.off('change', onStoreChange);
  });

  app.get('/api/search', async (req: FastifyRequest<{ Querystring: { q?: string } }>): Promise<SearchResponse> => {
    const query = String(req.query.q ?? '').slice(0, 200);
    return search.search(query);
  });

  app.get(
    '/api/search/unified',
    async (
      req: FastifyRequest<{
        Querystring: { q?: string; project?: string; domains?: string; archived?: string };
      }>,
    ): Promise<UnifiedSearchResponse> => {
      const query = String(req.query.q ?? '').slice(0, 200);
      const project = typeof req.query.project === 'string' && req.query.project.trim() ? req.query.project.trim() : undefined;
      const domainsRaw = typeof req.query.domains === 'string' ? req.query.domains.split(',').map((d) => d.trim()) : [];
      const domains = domainsRaw.filter((d): d is UnifiedSearchDomain => (ALL_SEARCH_DOMAINS as readonly string[]).includes(d));
      const includeArchived = req.query.archived === '1' || req.query.archived === 'true';
      return unifiedSearch.search({
        query,
        project,
        ...(domains.length ? { domains } : {}),
        includeArchived,
      });
    },
  );

  app.get(
    '/api/search/code',
    async (
      req: FastifyRequest<{
        Querystring: { q?: string; project?: string; case?: string; regex?: string; glob?: string };
      }>,
      reply,
    ): Promise<CodeSearchResponse> => {
      reply.header('cache-control', 'no-store');
      const controller = new AbortController();
      const onClose = () => controller.abort();
      req.raw.once('close', onClose);
      try {
        return await codeSearch.search({
          query: String(req.query.q ?? '').slice(0, 200),
          project: typeof req.query.project === 'string' && req.query.project.trim() ? req.query.project.trim() : undefined,
          caseSensitive: req.query.case === '1' || req.query.case === 'true',
          regex: req.query.regex === '1' || req.query.regex === 'true',
          glob: typeof req.query.glob === 'string' ? req.query.glob : undefined,
          signal: controller.signal,
        });
      } finally {
        req.raw.off('close', onClose);
      }
    },
  );

  app.get(
    '/api/code/file',
    async (
      req: FastifyRequest<{ Querystring: { project?: string; path?: string; line?: string; context?: string } }>,
      reply,
    ): Promise<CodeFilePreviewResponse | undefined> => {
      reply.header('cache-control', 'no-store');
      const project = typeof req.query.project === 'string' ? req.query.project : '';
      const relPath = typeof req.query.path === 'string' ? req.query.path : '';
      if (!project || !relPath) return reply.code(400).send({ error: 'Project and file path are required.' });
      const line = req.query.line ? Number(req.query.line) : undefined;
      const context = req.query.context ? Number(req.query.context) : undefined;
      try {
        return await readCodePreview(projectCatalog, {
          project,
          relPath,
          line: Number.isFinite(line) ? line : undefined,
          context: Number.isFinite(context) ? context : undefined,
        });
      } catch (err) {
        if (err instanceof CodePreviewError) return reply.code(err.status).send({ error: err.message });
        throw err;
      }
    },
  );

  app.get('/api/memory', nativeMemory);

  app.post('/api/agentvan-memory/import', async (req: FastifyRequest<{ Body: MemoryImportRequest }>, reply) =>
    guarded(reply, async () => {
      const { projectDir, records, scope } = req.body ?? {};
      if (!Array.isArray(records) || !records.length || (scope !== null && typeof scope !== 'string')) {
        throw new MemoryError('Select records and a destination.');
      }
      // Resolve IDs only against a fresh adapter listing. Never open a path supplied by the client.
      const project = (await nativeMemory()).projects.find((p) => p.dir === projectDir);
      if (!project) throw new MemoryError('Select a valid project.');
      const available = new Map(project.memories.map((m) => [m.id, m]));
      const selected = records.map((item) => {
        const record = available.get(item?.id);
        if (!record || record.revision !== item.revision) {
          throw new MemoryError('The selection changed on disk. Refresh and review it again.');
        }
        available.delete(record.id);
        return record;
      });
      if (scope !== null) return memory.importNative(scope, selected);
      if (!project.path) throw new MemoryError('Choose a destination for this project.');
      return memory.importNative(await memory.resolveProject(project.path), selected);
    }),
  );

  // --- WebSocket ---

  app.get('/ws/events', { websocket: true }, (socket) => {
    const send = (message: ServerMessage) => {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
    };
    send({ type: 'snapshot', settings: settings.get(), ...snapshot() });
    store.on('change', send);
    notifier.panelConnected(socket);
    socket.on('message', (data: Buffer) => {
      try {
        const message = JSON.parse(data.toString()) as EventsClientMessage;
        if (message?.type === 'hello') notifier.panelCapability(socket, message.canNotify === true);
      } catch {
        // unrecognized message
      }
    });
    const closed = () => {
      store.off('change', send);
      notifier.panelClosed(socket);
    };
    socket.on('close', closed);
    socket.on('error', closed);
  });

  app.get(
    '/ws/term/:id',
    { websocket: true },
    (socket, req: FastifyRequest<{ Params: { id: string }; Querystring: { cols?: string; rows?: string } }>) => {
      const id = req.params.id;
      const terminal = TERMINAL_ID.test(id) ? store.getTerminal(id) : null;
      if (!terminal || terminal.closedAt) {
        socket.close(4404, 'no terminal');
        return;
      }

      let term: ReturnType<TerminalManager['attach']>;
      try {
        term = terminals.attach(id, Number(req.query.cols ?? 120), Number(req.query.rows ?? 32));
      } catch (err) {
        console.error('[term] attach failed:', err);
        socket.close(4500, 'attach failed');
        return;
      }

      let closed = false;
      term.onData((data) => {
        if (socket.readyState === socket.OPEN) socket.send(data);
      });
      term.onExit(() => {
        closed = true;
        // The tmux client can end while the terminal stays open (the tmux server was lost
        // and the terminal is being restored, or the client was detached): the panel
        // reconnects, and gets 4404 once the terminal is closed.
        const open = !store.getTerminal(id)?.closedAt;
        if (socket.readyState === socket.OPEN) socket.close(open ? 4001 : 1000, open ? 'detached' : 'terminal closed');
      });

      socket.on('message', (raw) => {
        let message: TermClientMessage;
        try {
          message = JSON.parse(raw.toString()) as TermClientMessage;
        } catch {
          return;
        }
        if (message.t === 'i' && typeof message.d === 'string') {
          if (terminal.agentKind !== 'shell' && gate?.snapshot().locked) return;
          term.write(message.d);
          if (message.d.includes('\r')) sessions.userAnswered(id);
        } else if (message.t === 'r') {
          const cols = Number(message.cols);
          const rows = Number(message.rows);
          if (Number.isFinite(cols) && Number.isFinite(rows) && cols >= 20 && rows >= 5 && cols <= 500 && rows <= 300) {
            try {
              term.resize(Math.floor(cols), Math.floor(rows));
            } catch {
              // the pty may have closed
            }
          }
        }
      });

      const detach = () => {
        if (closed) return;
        closed = true;
        // Only this tmux client detaches; the session keeps running.
        term.kill();
      };
      socket.on('close', detach);
      socket.on('error', detach);
    },
  );

  // --- web UI ---

  if (fs.existsSync(path.join(config.webDist, 'index.html'))) {
    // wildcard must stay on: when off the file list is read once at startup, and newly named (hashed)
    // files from an `npm run build` run while the daemon is up can't be found.
    await app.register(fastifyStatic, { root: config.webDist });
    app.setNotFoundHandler((req, reply) => {
      const url = req.url.split('?')[0] ?? '';
      if (
        req.method === 'GET' &&
        // Returning index.html for a missing asset leads to a silent blank screen in the browser.
        !url.startsWith('/assets/') &&
        !url.startsWith('/api/') &&
        !url.startsWith('/ws/') &&
        !url.startsWith('/hooks/') &&
        url !== '/mcp'
      ) {
        return reply.sendFile('index.html');
      }
      return reply.code(404).send({ error: 'not found' });
    });
  } else {
    app.get('/', async (_req, reply) =>
      reply
        .type('text/plain; charset=utf-8')
        .send('The web UI is not built. Run `npm run build`, or use `npm run dev` for development.'),
    );
  }

  return app;
}

class FolderPickerUnavailableError extends Error {}

/** Opens a native folder picker (macOS osascript, or Linux zenity/kdialog); returns null if cancelled. */
function chooseFolder(defaultPath: string): Promise<string | null> {
  if (process.platform === 'darwin') {
    const script = [
      'on run argv',
      'activate',
      'if (item 1 of argv) is not "" then',
      'return POSIX path of (choose folder with prompt "Choose project directory" default location (POSIX file (item 1 of argv)))',
      'end if',
      'return POSIX path of (choose folder with prompt "Choose project directory")',
      'end run',
    ];
    const args = script.flatMap((line) => ['-e', line]);
    return new Promise((resolve, reject) => {
      execFile('/usr/bin/osascript', [...args, defaultPath], { timeout: 10 * 60_000 }, (err, stdout, stderr) => {
        if (err) {
          // -128: user cancelled
          if (/-128/.test(stderr)) return resolve(null);
          return reject(err);
        }
        const picked = stdout.trim();
        resolve(picked ? picked.replace(/(.)\/+$/, '$1') : null);
      });
    });
  }
  if (process.platform === 'linux') {
    const startDir = defaultPath ? `${defaultPath.replace(/\/+$/, '')}/` : '';
    const runPicker = (bin: string, args: string[]) =>
      new Promise<string | null>((resolve, reject) => {
        execFile(bin, args, { timeout: 10 * 60_000 }, (err, stdout) => {
          if (err) {
            const code = (err as NodeJS.ErrnoException).code;
            if (code === 'ENOENT') return reject(err);
            // Exit status 1 on zenity/kdialog means the user cancelled the dialog.
            return resolve(null);
          }
          const picked = stdout.trim();
          resolve(picked ? picked.replace(/(.)\/+$/, '$1') : null);
        });
      });
    const zenityArgs = ['--file-selection', '--directory', '--title=Choose project directory', ...(startDir ? [`--filename=${startDir}`] : [])];
    const kdialogArgs = ['--getexistingdirectory', startDir || '.', '--title', 'Choose project directory'];
    return runPicker('zenity', zenityArgs).catch((err) => {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      return runPicker('kdialog', kdialogArgs).catch((err2) => {
        if ((err2 as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new FolderPickerUnavailableError(
            'No desktop folder picker (zenity or kdialog) is installed. Type or paste the folder path directly.',
          );
        }
        throw err2;
      });
    });
  }
  return Promise.reject(
    new FolderPickerUnavailableError('Native folder picker is not available on this OS. Type or paste the folder path directly.'),
  );
}
