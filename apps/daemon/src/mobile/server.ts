import fs from 'node:fs';
import path from 'node:path';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { mobileSnapshot } from '@agentvan/shared';
import type { MobileSettings, PhoneSession, PhoneState, ProviderUsage } from '@agentvan/shared';
import type { ServerDeps } from '../server.ts';
import {
  ACTIVITY_DEFAULT_LIMIT,
  ACTIVITY_MAX_LIMIT,
  isActivityFilter,
  type ActivityAccessScope,
} from '../activity.ts';
import { claudeUsage } from '../adapters/claude-code/usage.ts';
import { batteryMonitor } from './battery.ts';
import { resourceMonitor } from '../resources.ts';
import { toSessionDTO } from '../store.ts';
import { reviewRoutes, type ReviewDeps } from './review.ts';
import { taskRoutes, type TaskDeps } from './tasks.ts';
import { chatRoutes } from './chats.ts';
import { Continue, promptText } from './continue.ts';
import { Approvals } from './approvals.ts';
import { iosChannel } from './iosPush.ts';
import { available, Devices, LIFETIME, projectNames, subscription, validOrigin } from './devices.ts';

const COOKIE = '__Host-agentvan_phone';
type Deps = Pick<ServerDeps, 'store' | 'sessions' | 'search' | 'config' | 'chats' | 'replyImages' | 'activity' | 'gate'> &
  TaskDeps &
  ReviewDeps & {
    devices?: Devices;
    terminals?: Pick<ServerDeps['terminals'], 'phoneInput'>;
  };

function openSessions({ store }: Deps, control?: Continue, reviews?: { id: string; path: string }[]) {
  const sessions: PhoneSession[] = [];
  for (const t of store.listTerminals({ openOnly: true })) {
    if (!t.currentSessionId || t.agentKind === 'shell') continue;
    const s = store.getSession(t.currentSessionId);
    if (!s || s.origin !== 'panel' || s.terminalId !== t.id || t.agentKind !== s.agentKind) continue;
    const session: PhoneSession = {
      id: s.id,
      terminalId: t.id,
      reviewId: reviews?.find((p) => p.path === t.cwd)?.id,
      agent: s.agentKind,
      project: path.basename(t.cwd),
      title: (s.summary?.title || s.summary?.lastPrompt || '').slice(0, 160),
      messageVersion: s.summary?.messageCount,
      updated: s.lastEventAt || s.createdAt,
      status: s.status,
      question: s.attention?.reason === 'question' ? s.attention.message?.slice(0, 500) : undefined,
    };
    session.action = control?.offer(session, t.id);
    sessions.push(session);
  }
  return sessions;
}

// A separate loopback listener. Never mount the desktop router, /auth, hooks, MCP or WebSockets here.
export async function phoneServer(
  deps: Deps, devices: Devices, approvals: Approvals,
  latestClaude: () => ProviderUsage | undefined = () => undefined,
) {
  const battery = batteryMonitor();
  const resources = resourceMonitor(deps.config.home);
  const app = Fastify({ logger: false, bodyLimit: 8192 });
  if (deps.activity) {
    deps.activity.bindApprovals(approvals, deps.store);
    deps.activity.bindDevices(devices);
  }
  const control = deps.terminals && new Continue(deps.store, deps.terminals);
  const gate = deps.gate;
  if (gate) {
    app.addHook('onRequest', (_req, _reply, done) => gate.scope(done));
    const unsubscribe = gate.onLock(() => {
      control?.invalidate();
      approvals.release();
    });
    app.addHook('onClose', async () => unsubscribe());
  }
  const canContinue = (token?: string) => devices.identify(token)?.canContinue === true;
  const origin = devices.origin!;
  const host = new URL(origin).host;
  if (deps.chats) {
    const chats = deps.chats;
    const timer = setInterval(() => {
      if (devices.active.some(d => d.activity)) void devices.syncActivities(chats.activeChats());
    }, 3000).unref();
    app.addHook('preClose', async () => { clearInterval(timer); });
  }
  app.addHook('onReady', async () => {
    deps.sessions.onTurnResult = (session, terminal, result) => {
      if (devices.origin === origin) devices.notifyTurn(session, terminal, result);
    };
  });
  app.addHook('onClose', async () => {
    deps.sessions.onTurnResult = undefined;
  });
  await app.register(cookie);
  app.addHook('onRequest', async (req, reply) => {
    reply
      .header('cache-control', 'no-store')
      .header('referrer-policy', 'no-referrer')
      .header('x-content-type-options', 'nosniff')
      .header(
        'content-security-policy',
        "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
      );
    if (
      devices.origin !== origin ||
      req.headers.host !== host ||
      ((req.headers.origin || req.method !== 'GET') && req.headers.origin !== origin)
    ) {
      return reply.code(403).send({ error: 'Invalid origin.' });
    }
  });
  app.post<{ Body: { code?: string; name?: string } }>('/pair', async (req, reply) => {
    const token = devices.pair(req.body?.code, req.body?.name);
    if (!token) return reply.code(400).send({ error: 'Check the code or generate a new one in Settings.' });
    reply.setCookie(COOKIE, token, { secure: true, httpOnly: true, sameSite: 'strict', path: '/', maxAge: LIFETIME });
    return { ok: true };
  });
  await app.register(
    async (api) => {
      api.addHook('preHandler', async (req, reply) => {
        if (!devices.identify(req.cookies[COOKIE])) return reply.code(401).send({ error: 'Pair this device.' });
      });
      const identify = (req: FastifyRequest) =>
        devices.origin === origin ? devices.identify(req.cookies[COOKIE]) : undefined;
      const phoneChats = chatRoutes(api, deps.chats, devices, identify, deps.adapters, deps.replyImages, gate);
      taskRoutes(api, deps, identify);
      reviewRoutes(api, deps, identify);

      const activityScope = (
        device: NonNullable<ReturnType<Devices['identify']>>,
        openList?: PhoneSession[],
      ): ActivityAccessScope => {
        const chatGrants = device.chatProjects?.filter(available) ?? [];
        const chatNames = projectNames(chatGrants);
        const chatFolders = new Map<string, string>();
        for (let i = 0; i < chatGrants.length; i++) {
          chatFolders.set(chatGrants[i]!.path, chatNames[i]!.name);
        }
        const taskGrants = device.projects?.filter(available) ?? [];
        const taskNames = projectNames(taskGrants);
        const sessionFolders = new Map<string, string>(chatFolders);
        for (let i = 0; i < taskGrants.length; i++) {
          sessionFolders.set(taskGrants[i]!.path, taskNames[i]!.name);
        }
        const open = openList ?? openSessions(deps);
        const openSessionIds = new Set(open.map((s) => s.id));
        const liveSessionNeedsAttention = new Set(
          open.filter((s) => s.status === 'needs_permission').map((s) => s.id),
        );
        const liveSessionApprovals = new Map<string, string>();
        for (const a of approvals.list()) {
          if (!a.questions || device.canContinue) liveSessionApprovals.set(a.id, a.sessionId);
        }
        const liveChatPending = new Map<string, string>();
        if (deps.chats) {
          for (const chat of deps.chats.activeChats()) {
            if (!chatFolders.has(chat.cwd)) continue;
            const pending = deps.chats.pending(chat.id);
            if (pending) liveChatPending.set(chat.id, pending.id);
          }
        }
        const activeChatGrantIds = new Set(chatGrants.map((g) => g.id));
        const followedChatIds = new Set(
          (device.chatWatches ?? [])
            .filter((w) => activeChatGrantIds.has(w.grant))
            .map((w) => w.chat),
        );
        const followedSessionIds = new Set(
          (device.watches ?? [])
            .filter((w) => open.some((s) => s.id === w.session && s.terminalId === w.terminal))
            .map((w) => w.session),
        );
        return {
          deviceId: device.id,
          chatFolders,
          sessionFolders,
          openSessionIds,
          liveChatPending,
          liveSessionApprovals,
          liveSessionNeedsAttention,
          followedChatIds,
          followedSessionIds,
        };
      };

      // Inactive machines only need switcher metadata. Never send transcripts, draft keys
      // or actionable approval payloads to the native overview.
      api.get('/machine', async req => {
        const device = identify(req)!;
        const { rows, working, waiting } = mobileSnapshot(phoneChats(device), Date.now());
        return { machineId: devices.machineId, rows, working, waiting,
          requests: approvals.list().filter(a => !a.questions || device.canContinue).map(a => a.id) };
      });

      api.get('/state', async (req): Promise<PhoneState> => {
        const device = identify(req)!;
        const reviews = device.reviews ?? [];
        const now = Date.now();
        const usage = [deps.store.latestCodexUsage(now), latestClaude()].flatMap(report => {
          if (!report) return [];
          const windows = report.windows.filter(w => w.resetsAt > now);
          return windows.length ? [{ ...report, windows }] : [];
        });
        const sessions = openSessions(deps, device.canContinue && !gate?.blocked ? control : undefined, reviews);
        for (const s of sessions)
          s.watchId = device.watches?.find((w) => w.session === s.id && w.terminal === s.terminalId)?.key;
        const badge = deps.activity ? deps.activity.badge(activityScope(device, sessions), now) : undefined;
        return {
          machineId: devices.machineId,
          chats: phoneChats(device),
          sharedChatFolders: device.chatProjects?.filter(available).length ?? 0,
          draftKeys: devices.draftKeys(device),
          canCreateChat: !!(device.canContinue && device.chatProjects?.some(p => p.create && available(p)) && deps.chats?.available().length),
          reviews: projectNames(reviews),
          sessions,
          canContinue: !!device.canContinue,
          approvals: approvals.list().filter((a) => !a.questions || device.canContinue),
          publicKey: devices.publicKey,
          subscribed: !!device.push,
          iosAlerts: !!device.push && 'ios' in device.push,
          iosActivity: deps.chats ? !!device.activity : undefined,
          battery: battery(now),
          resources: resources(),
          usage,
          ...(badge ? { activityUnread: badge.unread, activityAttention: badge.attention, activityRev: badge.rev } : {}),
          now,
        };
      });

      api.get<{
        Querystring: { filter?: string; limit?: string; before?: string; since?: string; rev?: string };
      }>('/activity', async (req, reply) => {
        if (!deps.activity) {
          const now = Date.now();
          return {
            events: [],
            away: { since: new Date(now).toISOString(), unreadCount: 0, completed: 0, failed: 0, stopped: 0, needsAttention: 0 },
            latestSeq: 0,
            rev: 0,
            hasMore: false,
            now,
          };
        }
        const device = identify(req)!;
        const { filter = 'all', limit: rawLimit, before: rawBefore, since: rawSince, rev: rawRev } = req.query;
        if (!isActivityFilter(filter)) return reply.code(400).send({ error: 'Invalid activity filter.' });
        if (rawBefore !== undefined && rawSince !== undefined) {
          return reply.code(400).send({ error: 'Choose either before or since cursor.' });
        }
        let limit = ACTIVITY_DEFAULT_LIMIT;
        if (rawLimit !== undefined) {
          if (typeof rawLimit !== 'string' || !/^[1-9]\d*$/.test(rawLimit)) {
            return reply.code(400).send({ error: 'Invalid activity limit.' });
          }
          limit = Math.min(ACTIVITY_MAX_LIMIT, +rawLimit);
        }
        let before: number | undefined;
        if (rawBefore !== undefined) {
          if (typeof rawBefore !== 'string' || !/^[1-9]\d*$/.test(rawBefore) || !Number.isSafeInteger(+rawBefore)) {
            return reply.code(400).send({ error: 'Invalid activity cursor.' });
          }
          before = +rawBefore;
        }
        let since: number | undefined;
        if (rawSince !== undefined) {
          if (typeof rawSince !== 'string' || !/^\d+$/.test(rawSince) || !Number.isSafeInteger(+rawSince)) {
            return reply.code(400).send({ error: 'Invalid sync cursor.' });
          }
          since = +rawSince;
        }
        let sinceRev: number | undefined;
        if (rawRev !== undefined) {
          if (typeof rawRev !== 'string' || !/^\d+$/.test(rawRev) || !Number.isSafeInteger(+rawRev)) {
            return reply.code(400).send({ error: 'Invalid sync revision.' });
          }
          sinceRev = +rawRev;
        }
        return deps.activity.feed(activityScope(device), { filter, limit, before, since, sinceRev });
      });

      api.post<{ Body: { eventIds?: unknown; upToSeq?: unknown } }>('/activity/read', async (req, reply) => {
        if (!deps.activity) {
          const now = Date.now();
          return {
            ok: true,
            away: { since: new Date(now).toISOString(), unreadCount: 0, completed: 0, failed: 0, stopped: 0, needsAttention: 0 },
            latestSeq: 0,
            rev: 0,
            now,
          };
        }
        const device = identify(req)!;
        const body = req.body ?? {};
        let eventIds: string[] | undefined;
        if (body.eventIds !== undefined) {
          if (
            !Array.isArray(body.eventIds) ||
            body.eventIds.length > 100 ||
            !body.eventIds.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 64)
          ) {
            return reply.code(400).send({ error: 'Invalid event list.' });
          }
          eventIds = body.eventIds;
        }
        let upToSeq: number | undefined;
        if (body.upToSeq !== undefined) {
          if (typeof body.upToSeq !== 'number' || !Number.isSafeInteger(body.upToSeq) || body.upToSeq < 0) {
            return reply.code(400).send({ error: 'Invalid read watermark.' });
          }
          upToSeq = body.upToSeq;
        }
        if (!eventIds?.length && upToSeq === undefined) {
          return reply.code(400).send({ error: 'Specify events or read position.' });
        }
        return deps.activity.markRead(activityScope(device), { eventIds, upToSeq });
      });
      api.get<{ Params: { id: string }; Querystring: { before?: string } }>('/messages/:id', async (req, reply) => {
        const id = req.params.id;
        if (!openSessions(deps).some((s) => s.id === id)) return reply.code(404).send({ error: 'Session closed.' });
        const { before } = req.query;
        if (
          before !== undefined &&
          (typeof before !== 'string' || !/^[1-9]\d*$/.test(before) || !Number.isSafeInteger(+before))
        )
          return reply.code(400).send({ error: 'Invalid message cursor.' });
        return deps.search.conversationPage(id, before ? +before : undefined);
      });
      api.post<{ Params: { id: string }; Body: { enabled?: boolean } }>('/sessions/:id/watch', async (req, reply) => {
        const { enabled } = req.body ?? {};
        if (typeof enabled !== 'boolean') return reply.code(400).send({ error: 'Choose a notification setting.' });
        const open = openSessions(deps);
        const target = open.find((s) => s.id === req.params.id);
        if (!target || target.status === 'ended') return reply.code(404).send({ error: 'Session closed.' });
        if (!devices.watch(identify(req)!.id, target, enabled, open))
          return reply.code(409).send({ error: 'Enable notifications on this phone first.' });
        return { ok: true };
      });
      api.post<{ Params: { id: string }; Body: { decision?: string } }>('/approvals/:id', async (req, reply) => {
        const decision = req.body?.decision;
        if (decision !== 'allow' && decision !== 'deny') return reply.code(400).send({ error: 'Invalid decision.' });
        if (gate?.blocked || !approvals.decide(req.params.id, decision))
          return reply.code(409).send({ error: 'Request is no longer pending.' });
        return { ok: true };
      });
      api.post<{ Params: { id: string }; Body: { answers?: unknown } }>(
        '/questions/:id',
        { bodyLimit: 16384 },
        async (req, reply) => {
          if (!canContinue(req.cookies[COOKIE])) return reply.code(403).send({ error: 'Continue access is disabled.' });
          if (gate?.blocked || !approvals.answer(req.params.id, req.body?.answers))
            return reply.code(409).send({ error: 'Check the answers or refresh the request.' });
          return { ok: true };
        },
      );
      api.post<{ Params: { id: string }; Body: { kind?: string; token?: string; message?: unknown } }>(
        '/sessions/:id/continue',
        async (req, reply) => {
          const authorized = () =>
            !reply.raw.destroyed && devices.origin === origin && canContinue(req.cookies[COOKIE]);
          if (!control || !authorized()) return reply.code(403).send({ error: 'Continue access is disabled.' });
          const { kind, token, message } = req.body ?? {};
          const text = promptText(message);
          if (
            typeof token !== 'string' ||
            (kind !== 'message' && kind !== 'stop') ||
            (kind === 'message' ? !text : message !== undefined)
          ) {
            return reply
              .code(400)
              .send({ error: 'Send a single line of plain text, up to 1,000 characters. CLI commands are disabled.' });
          }
          if (!(await control.run(req.params.id, { kind, token }, text, authorized)))
            return reply.code(409).send({
              error: 'Could not confirm the active prompt. Check the desktop for a draft or changed session.',
            });
          return { ok: true };
        },
      );
      api.post<{ Body: { enabled?: boolean } }>('/drafts', async (req, reply) => {
        const device = identify(req)!;
        if (!device.canContinue) return reply.code(403).send({ error: 'Continue access is disabled.' });
        if (typeof req.body?.enabled !== 'boolean') return reply.code(400).send({ error: 'Choose a draft setting.' });
        devices.setDrafts(device.id, req.body.enabled);
        return { ok: true };
      });
      api.post('/push/activity', async (req, reply) => {
        const channel = iosChannel(req.body)?.ios;
        if (!channel || !deps.chats) return reply.code(400).send({ error: 'Invalid activity channel.' });
        const device = identify(req)!;
        if (devices.active.some(d => (d.id !== device.id && d.activity === channel) ||
            (d.push && 'ios' in d.push && d.push.ios === channel)))
          return reply.code(409).send({ error: 'Channel already paired.' });
        if (device.activity !== channel) devices.setActivity(device.id, channel);
        return { ok: true };
      });
      api.delete('/push/activity', async (req) => {
        devices.setActivity(identify(req)!.id);
        return { ok: true };
      });
      api.post('/push/ios', async (req, reply) => {
        const push = iosChannel(req.body);
        if (!push) return reply.code(400).send({ error: 'Invalid iOS channel.' });
        const device = identify(req)!;
        if (devices.active.some(d => d.activity === push.ios ||
            (d.id !== device.id && d.push && 'ios' in d.push && d.push.ios === push.ios)))
          return reply.code(409).send({ error: 'Channel already paired.' });
        if (!device.push || !('ios' in device.push) || device.push.ios !== push.ios) devices.subscribe(device.id, push);
        return { ok: true };
      });
      api.get<{ Params: { ref: string } }>('/push/ios/:ref', async (req, reply) => {
        const device = identify(req)!;
        const target = device.push && 'ios' in device.push ? devices.ios.resolve(device.push.ios, req.params.ref) : undefined;
        if (target && ('chat' in target ? phoneChats(device).some(c => c.id === target.chat) :
          'watch' in target ? device.watches?.some(w => w.key === target.watch &&
            openSessions(deps).some(s => s.id === w.session && s.terminalId === w.terminal)) :
          approvals.list().some(a => a.id === target.request && (!a.questions || device.canContinue)))) return target;
        return reply.code(404).send({ error: 'Notification expired or unavailable.' });
      });
      api.post('/push', async (req, reply) => {
        const push = subscription(req.body);
        if (!push) return reply.code(400).send({ error: 'Unsupported push subscription.' });
        devices.subscribe(devices.identify(req.cookies[COOKIE])!.id, push);
        return { ok: true };
      });
      api.post('/push/test', async (req, reply) => {
        const sent = await devices.testPush(req.cookies[COOKIE]!).catch(() => false);
        if (!sent) return reply.code(400).send({ error: 'Check your subscription and retry in 30 seconds.' });
        return { ok: true };
      });
      api.delete('/push', async (req) => {
        devices.subscribe(devices.identify(req.cookies[COOKIE])!.id);
        return { ok: true };
      });
    },
    { prefix: '/api' },
  );
  await app.register(fastifyStatic, { root: path.join(deps.config.webDist, 'phone') });
  return app;
}

export function setupMobile(app: FastifyInstance, deps: Deps) {
  const devices = deps.devices ?? new Devices(deps.config.home);
  let latestClaude: ProviderUsage | undefined;
  // Desktop hook only. Status line updates must not affect session activity or enter the event log.
  app.post('/hooks/claude-usage', { bodyLimit: 1024 }, async (req, reply) => {
    const id = req.headers['x-agentvan-terminal'];
    if (typeof id === 'string' && devices.active.length) {
      const terminal = deps.store.getTerminal(id);
      if (terminal?.agentKind === 'claude-code' && !terminal.closedAt) {
        latestClaude = claudeUsage(req.body, Date.now()) ?? latestClaude;
      }
    }
    return reply.code(204).send();
  });
  const approvals = new Approvals(
    deps.store,
    deps.sessions,
    (id, question) => devices.notify(id, question),
    () => devices.active.some((d) => d.canContinue),
    () => devices.googleReviews,
  );
  const port = deps.config.port + 1;
  let server: FastifyInstance | undefined;
  let changing = false;
  const stop = async () => {
    approvals.release();
    latestClaude = undefined;
    await server?.close();
    server = undefined;
  };
  const start = async () => {
    if (!fs.existsSync(path.join(deps.config.webDist, 'phone/index.html'))) throw new Error('Missing phone build');
    const listener = await phoneServer(deps, devices, approvals, () => latestClaude);
    await listener.listen({ host: '127.0.0.1', port });
    server = listener;
  };
  app.addHook('onListen', async () => {
    if (devices.origin)
      await start().catch(() => console.warn('[mobile] Unable to start phone listener. Check Settings.'));
  });
  app.addHook('preClose', stop);

  function settings(): MobileSettings {
    return {
      origin: devices.origin,
      port,
      running: !!server,
      routing: devices.routing,
      googleReviews: devices.googleReviews,
      pending: approvals.list().length,
      devices: devices.active.map(({ id, name, paired, push, canContinue, projects, reviews, chatProjects }) => ({
        id,
        name,
        paired,
        subscribed: !!push,
        canContinue: !!canContinue,
        chatProjects: (chatProjects ?? []).map(p => ({ id: p.id, path: p.path, create: p.create,
          gitHandoff: p.gitHandoff, unavailable: !available(p) || undefined })),
        reviews: (reviews ?? []).map(({ id, path }) => ({ id, path })),
        projects: (projects ?? []).map(({ id, path }) => ({ id, path })),
      })),
    };
  }

  app.get('/api/mobile', async (_req, reply) => {
    reply.header('cache-control', 'no-store');
    return settings();
  });
  app.post<{ Body: { action: string; origin?: string; id?: string; project?: string } }>(
    '/api/mobile',
    async (req, reply) => {
      reply.header('cache-control', 'no-store');
      const { action, origin, id, project } = req.body ?? {};
      if (changing) return reply.code(409).send({ error: 'Mobile settings are changing.' });
      changing = true;
      try {
        if (action === 'enable' && validOrigin(origin) && !server) {
          devices.enable(origin);
          await start();
        } else if (action === 'disable') {
          devices.disable();
          await stop();
        } else if (server && action === 'pair') {
          return devices.invite();
        } else if (server && id && (action === 'allow-continue' || action === 'deny-continue')) {
          devices.setContinue(id, action === 'allow-continue');
        } else if (server && id && typeof project === 'string' &&
            (action === 'allow-git-handoff' || action === 'deny-git-handoff')) {
          if (!devices.setChatAccess(id, project, { gitHandoff: action === 'allow-git-handoff' }))
            return reply.code(400).send({ error: 'Check the shared chat folder.' });
        } else if (server && id && typeof project === 'string' &&
            (action === 'allow-new-chats' || action === 'deny-new-chats')) {
          if (!devices.setChatCreation(id, project, action === 'allow-new-chats'))
            return reply.code(400).send({ error: 'Check the shared chat folder.' });
        } else if (
          server &&
          (action === 'allow-project' || action === 'allow-review' || action === 'allow-chat') &&
          id &&
          typeof project === 'string'
        ) {
          const scope = action === 'allow-chat' ? 'chatProjects' : action === 'allow-review' ? 'reviews' : 'projects';
          const known = (scope === 'chatProjects' && deps.chats?.list().some(c => c.cwd === project)) ||
              deps.store.listSessions().some(row => toSessionDTO(row).projectCwd === project) ||
              (scope === 'reviews' && deps.orchestration?.summaries().some(run => run.cwd === project));
          if (!path.isAbsolute(project) || !known || !devices.allowProject(id, project, scope))
            return reply.code(400).send({ error: 'Choose an available project from your history.' });
        } else if (
          server &&
          (action === 'remove-project' || action === 'remove-review' || action === 'remove-chat') &&
          id &&
          typeof project === 'string'
        ) {
          devices.removeProject(id, project, action === 'remove-chat' ? 'chatProjects' : action === 'remove-review' ? 'reviews' : 'projects');
        } else if (server && action === 'revoke' && id) {
          devices.revoke(id);
          if (!devices.active.length) approvals.release();
        } else if (server && (action === 'pause' || action === 'resume')) {
          devices.route(action === 'resume');
          if (!devices.routing) approvals.release();
        } else if (server && (action === 'enable-google-reviews' || action === 'disable-google-reviews')) {
          devices.setGoogleReviews(action === 'enable-google-reviews');
        } else if (action === 'release') {
          approvals.release();
        } else {
          return reply.code(400).send({ error: 'Use the HTTPS address from Tailscale Serve, without a path.' });
        }
        return settings();
      } catch {
        if (action === 'enable' && !server && devices.origin && !devices.active.length) devices.disable();
        return reply.code(500).send({ error: `Check the web build, port ${port} and AgentVan folder permissions.` });
      } finally {
        changing = false;
      }
    },
  );
  return () => (server && devices.routing && devices.active.length ? approvals : undefined);
}
