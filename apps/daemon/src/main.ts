import { antigravityChat } from './adapters/antigravity/chat.ts';
import { ActivityService } from './activity.ts';
import { LaunchGate } from './launch-gate.ts';
import { AgentEvents } from './agent-events.ts';
import { codexChat } from './adapters/codex/chat.ts';
import { claudeChat } from './adapters/claude-code/chat.ts';
import { geminiChat } from './adapters/gemini/chat.ts';
import { sessionSource } from './chat/source.ts';
import { ChatService } from './chat/service.ts';
import { CliReviewRunner } from './chat/reviewRunner.ts';
import { ChatReviewService } from './chat/reviewService.ts';
import { ChatUploads } from './chat/uploads.ts';
import { ReplyImageService } from './chat/replyImages.ts';
import { ProjectCatalog } from './projects.ts';
import { Devices } from './mobile/devices.ts';
import { MemoryReviews } from './memory-review.ts';
import { extractConversationTurns, readUserTurns } from './review-evidence.ts';
import { CliProviders } from './orchestration/providers.ts';
import { Orchestrator } from './orchestration/service.ts';
import { createAntigravityAdapter } from './adapters/antigravity/index.ts';
import { createClaudeCodeAdapter } from './adapters/claude-code/index.ts';
import { createCodexAdapter } from './adapters/codex/index.ts';
import { createGeminiAdapter } from './adapters/gemini/index.ts';
import type { AgentAdapter } from './adapters/types.ts';
import { loadConfig } from './config.ts';
import { openDb } from './db.ts';
import fs from 'node:fs';
import { EpisodeService } from './episodes.ts';
import { ExternalHooksManager } from './external-hooks.ts';
import { ExternalProcessMonitor } from './external-monitor.ts';
import { Indexer } from './indexer.ts';
import { IntegrationAccounts } from './integrations/accounts.ts';
import { McpServer } from './mcp.ts';
import { MemoryStore } from './memory-store.ts';
import { SearchIndex } from './search.ts';
import { buildServer } from './server.ts';
import { SessionService } from './sessions.ts';
import { Notifier } from './notifier.ts';
import { Settings } from './settings.ts';
import { Store } from './store.ts';
import {
  AntigravityCliRunner,
  ClaudeCliRunner,
  CodexCliRunner,
  GeminiCliRunner,
  MultiCliRunner,
  type LlmRunner,
} from './summarizer.ts';
import { TerminalManager } from './terminals.ts';
import { Tmux } from './tmux.ts';
import path from 'node:path';
import { findBin } from './util.ts';
import { Watchdog } from './watchdog.ts';

const RECONCILE_MS = 3000;
const EXTERNAL_MONITOR_MS = 5000;
const SWEEP_MS = 60_000;

async function main() {
  const config = loadConfig();

  const tmuxBin = findBin('tmux', ['/opt/homebrew/bin', '/opt/local/bin', '/usr/local/bin']);
  if (!tmuxBin) {
    console.error('tmux not found. AgentVan runs terminals on tmux; install tmux first.');
    process.exit(1);
  }

  const db = openDb(config.dbPath);
  const store = new Store(db);
  const gate = new LaunchGate(db, state => store.emit('change', { type: 'launch-lock', state }),
    process.env.AGENTVAN_EMERGENCY_STOP !== '0' && (process.platform === 'darwin' || process.platform === 'linux'));
  gate.register(() => store.listSessions()
    .filter(row => row.origin === 'external' && !row.terminalId && row.status !== 'ended')
    .map(row => ({ kind: 'external', id: 'external:' + row.id, label: row.agentKind })));
  const settings = new Settings(db, process.env, undefined, {
    summaryModel: config.summaries.model === 'haiku' ? '' : config.summaries.model,
  });
  const sessions = new SessionService(store, {
    externalMonitoringEnabled: () => settings.get().monitorExternalSessions,
    internalDataDir: config.home,
  });
  const agentEvents = new AgentEvents(db, cursor => store.emit('change', { type: 'agent-events', cursor }));
  agentEvents.prune();
  store.on('change', message => {
    if (message.type === 'history-removed') agentEvents.changed();
    if (message.type === 'terminal' && message.terminal.closedAt) agentEvents.terminal(message.terminal, 'terminal_closed');
  });
  const activity = new ActivityService(db, agentEvents);
  activity.prune();
  activity.bindSessions(sessions);

  const mcpConfigPath = path.join(config.home, 'mcp-memory.json');
  const devices = new Devices(config.home);
  activity.bindDevices(devices);
  const claude = createClaudeCodeAdapter({
    usagePort: () => devices.active.length ? config.port : undefined,
    projectsDir: config.claudeProjectsDir,
    pluginDir: config.pluginDir,
    mcpConfigPath,
    backupDir: path.join(config.home, 'settings-backups'),
    modelsCachePath: path.join(config.home, 'claude-models.json'),
  });
  const codex = createCodexAdapter({ port: config.port });
  const gemini = createGeminiAdapter({
    port: config.port,
    settingsDir: config.home,
    getApiKey: (cwd) => settings.resolveGeminiApiKey(cwd).key,
    knownProjects: () => [
      ...new Set(
        store
          .listSessions()
          .map((s) => s.summary?.cwd || s.projectCwd || s.cwd)
          .filter((p): p is string => Boolean(p)),
      ),
    ],
  });
  const installedClis = new Map<string, boolean>();
  const externalHooks = new ExternalHooksManager({
    home: config.home,
    port: config.port,
    db,
    enabled: () => settings.get().monitorExternalSessions,
    isCliInstalled: (agent) => installedClis.get(agent) === true,
  });
  externalHooks.ensureRuntimeFiles();

  const antigravity = createAntigravityAdapter({
    port: config.port,
    // Side-by-side preview and test profiles must not replace the installed CLI plugin.
    pluginDir: process.env.AGENTVAN_ANTIGRAVITY_PLUGIN_DIR || undefined,
    externalWrapperPath: () =>
      externalHooks.isAntigravityExternalEnabled() ? externalHooks.wrapperPath : undefined,
    modelsCachePath: path.join(config.home, 'antigravity-models.json'),
  });
  const adapters = new Map<string, AgentAdapter>([
    [claude.kind, claude],
    [codex.kind, codex],
    [gemini.kind, gemini],
    [antigravity.kind, antigravity],
  ]);
  const [detectedCodex, detectedGemini, detectedAntigravity, detected] = await Promise.all([
    codex.detect(),
    gemini.detect(),
    antigravity.detect(),
    claude.detect(),
  ]);
  installedClis.set('claude-code', detected.installed);
  installedClis.set('codex', detectedCodex.installed);
  installedClis.set('gemini', detectedGemini.installed);
  installedClis.set('antigravity', detectedAntigravity.installed);
  if (!detected.installed && !detectedCodex.installed && !detectedGemini.installed && !detectedAntigravity.installed) {
    console.warn('Warning: no supported coding agent CLI (claude, codex, gemini, agy) was found.');
  }
  await claude.install({ port: config.port, pluginDir: config.pluginDir, mcpConfigPath });
  await gemini.install({ port: config.port, pluginDir: config.pluginDir, mcpConfigPath });
  await antigravity.install({ port: config.port, pluginDir: config.pluginDir, mcpConfigPath });
  // Pre-warm dynamic model lists in the background so New Chat and New Session open immediately.
  if (detected.installed) void claude.listModels?.().catch(() => {});
  if (detectedAntigravity.installed) void antigravity.listModels?.().catch(() => {});
  if (detectedCodex.installed) void codex.listModels?.().catch(() => {});

  const tmux = new Tmux(tmuxBin, config.tmuxSocket, config.tmuxConfPath);
  const terminals = new TerminalManager(tmux, store, sessions, adapters, gate);

  // Adopt terminals left from the previous run, mark the ones that have closed. After a
  // reboot the tmux server is gone; the terminals that were open are started again.
  await tmux.applyServerOptions();
  const live = await terminals.reconcile({ restoreAfter: 1 }).catch((err) => {
    console.warn('[terminals] could not list tmux sessions:', err instanceof Error ? err.message : err);
    return new Set<string>();
  });
  sessions.markStaleAfterRestart(live);

  const search = new SearchIndex(db);
  search.backfillChats();
  const indexers = [...adapters.values()].map(adapter => new Indexer(adapter, store, sessions, search, () => {
    store.emit('change', { type: 'indexing', indexing: indexer.state });
  }));
  const indexer = {
    get state() {
      return indexers.reduce((a, i) => ({ done: a.done + i.state.done, total: a.total + i.state.total, running: a.running || i.state.running }), { done: 0, total: 0, running: false });
    },
  };

  // Summarization works with any installed supported CLI (Claude Code, Codex, Gemini, or Antigravity).
  const summarizerCwd = path.join(config.home, 'tmp', 'summarizer');
  const summarizerRunners: Partial<Record<'claude-code' | 'codex' | 'gemini' | 'antigravity', LlmRunner>> = {};
  if (detected.bin) summarizerRunners['claude-code'] = new ClaudeCliRunner(detected.bin, config.summaries.model, summarizerCwd);
  if (detectedCodex.bin) summarizerRunners.codex = new CodexCliRunner(detectedCodex.bin, '', summarizerCwd);
  if (detectedGemini.bin) {
    summarizerRunners.gemini = new GeminiCliRunner(detectedGemini.bin, '', summarizerCwd, () => settings.resolveGeminiApiKey().key);
  }
  if (detectedAntigravity.bin) summarizerRunners.antigravity = new AntigravityCliRunner(detectedAntigravity.bin, '', summarizerCwd);

  const summarizer = new MultiCliRunner(summarizerRunners, {
    gate,
    getProvider: () => settings.get().summaryProvider,
    getModel: () => settings.get().summaryModel,
    claudeDefaultModel: config.summaries.model,
  });
  const memory = new MemoryStore(config.memoryDir);
  const memoryApprovalMode = () => settings.get().memoryApprovalMode;
  const episodes = new EpisodeService(db, store, search, adapters, memory, summarizer, gate);
  const memoryChanged = () => store.emit('change', { type: 'memory' });
  const mcp = new McpServer(memory, db, '1.8.0', memoryChanged, memoryApprovalMode, async (ctx, evidence) => {
    const session = ctx.sessionId && store.getSession(ctx.sessionId);
    if (!session || session.cwd !== ctx.cwd || session.agentKind !== ctx.agentKind || !session.transcriptPath) return false;
    const adapter = adapters.get(session.agentKind);
    if (!adapter) return false;
    const { items } = await adapter.readItems(session.transcriptPath, { limit: 250 });
    const normalize = (s: string) => s.trim().replace(/\s+/g, ' ');
    // An agent-supplied quote alone cannot attest to a different proposed body.
    return extractConversationTurns(items, session.id).some(turn =>
      evidence.every(value => normalize(turn.user).includes(normalize(value))));
  });

  const notifier = new Notifier(store, settings);
  sessions.onEvent = (prev, row, event) => {
    if (event.kind === 'subagent.started' || event.kind === 'subagent.ended') agentEvents.terminalChild(row, event);
    notifier.sessionEvent(prev, row, event);
  };
  const accounts = new IntegrationAccounts(db, config.token, config.port);
  const orchestration = new Orchestrator(
    db,
    config.home,
    new CliProviders(adapters, cwd => settings.resolveGeminiApiKey(cwd).key, gate),
    accounts,
    (summary, run) => store.emit('change', { type: 'orchestration', summary, run }),
    agentEvents, gate,
  );
  const reviews = new MemoryReviews(path.join(config.home, 'memory-reviews'), memory,
    orchestration.providers, readUserTurns(store, adapters, memory, search), memoryChanged, gate);
  const reviewDir = path.join(config.home, 'tmp', 'chat-review');
  const registerSession = (id: string) => store.registerReviewSession(id);
  const chatReviews = new ChatReviewService(db, [
    new CliReviewRunner('claude-code', { bin: detected.bin, cwd: path.join(reviewDir, 'claude') }),
    new CliReviewRunner('codex', { bin: detectedCodex.bin, cwd: path.join(reviewDir, 'codex') }),
    new CliReviewRunner('antigravity', {
      provider: detectedAntigravity.bin ? antigravityChat(detectedAntigravity.bin) : undefined,
      cwd: path.join(reviewDir, 'antigravity'), registerSession,
    }),
    new CliReviewRunner('gemini', {
      provider: detectedGemini.bin ? geminiChat({
        bin: detectedGemini.bin, settingsDir: config.home, getApiKey: () => settings.resolveGeminiApiKey().key,
        denyAllTools: true,
      }) : undefined,
      cwd: path.join(reviewDir, 'gemini'), registerSession,
    }),
  ], {}, gate);
  let chats!: ChatService;
  const projectCatalog = new ProjectCatalog({
    store,
    chats: { list: () => chats.list() },
    memory,
    orchestration,
  });
  const replyImages = new ReplyImageService({
    db,
    home: config.home,
    catalog: projectCatalog,
    store,
  });
  chats = new ChatService(db, {
    'claude-code': detected.bin ? claudeChat(detected.bin) : undefined,
    codex: detectedCodex.bin ? codexChat(detectedCodex.bin) : undefined,
    antigravity: detectedAntigravity.bin ? antigravityChat(detectedAntigravity.bin) : undefined,
    gemini: config.geminiChatEnabled && detectedGemini.bin
      ? geminiChat({
          bin: detectedGemini.bin,
          settingsDir: config.home,
          getApiKey: (cwd) => settings.resolveGeminiApiKey(cwd).key,
        })
      : undefined,
  }, (chat, request) => {
    store.emit('change', { type: 'chat', chat });
    if (request) notifier.chatRequest(chat, request);
  }, id => sessionSource(store, search, id), path.join(config.home, 'answer-images'), undefined, config.claudeProjectsDir,
    new ChatUploads(path.join(config.home, 'chat-uploads')), chatReviews, replyImages, agentEvents, gate);
  replyImages.bindChats(chats);
  const offChatActivity = activity.bindChats(chats);
  const offChatSearch = chats.onSaved((chat, turn) => search.upsertChatTurn(chat.id, turn));
  store.on('change', message => {
    if (message.type === 'session' && message.session.agentKind === 'codex') {
      chats.codexSessionUpdated(message.session.id);
    }
  });
  const app = await buildServer({
    gate,
    agentEvents,
    chatBins: { codex: detectedCodex.bin, 'claude-code': detected.bin, antigravity: detectedAntigravity.bin },
    activity,
    chats,
    replyImages,
    chatReviews,
    devices,
    reviews,
    accounts,
    orchestration,
    config,
    store,
    sessions,
    terminals,
    indexer,
    adapters,
    search,
    episodes,
    summarizer,
    memory,
    mcp,
    settings,
    notifier,
    externalHooks,
  });

  try {
    await app.listen({ host: config.host, port: config.port });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EADDRINUSE') {
      console.error(`Port ${config.port} is in use. Another AgentVan may be running; set a different port with AGENTVAN_PORT.`);
    } else {
      console.error(err);
    }
    process.exit(1);
  }

  chats.recover();
  chatReviews.recover();
  orchestration.recover();
  for (const i of indexers) void i.start();

  // Files in the store can also be edited outside the panel: changes are announced to
  // panels and committed. The daemon's own writes are already committed, so the second
  // commit is a no-op.
  fs.mkdirSync(config.memoryDir, { recursive: true });
  let memoryTimer: NodeJS.Timeout | null = null;
  let memoryWatcher: fs.FSWatcher | null = null;
  try {
    memoryWatcher = fs.watch(config.memoryDir, { recursive: true }, (_event, name) => {
      if (!name || name.startsWith('.git') || name.endsWith('.tmp')) return;
      if (memoryTimer) clearTimeout(memoryTimer);
      memoryTimer = setTimeout(() => {
        memoryChanged();
        void memory.commit('edit: change made outside the panel');
      }, 500);
    });
    memoryWatcher.on('error', () => {});
  } catch {
    // If the watch couldn't be set up, changes show on the next panel refresh.
  }
  const watchdog = new Watchdog(tmux, store, sessions, adapters);
  const externalMonitor = new ExternalProcessMonitor(store, sessions, {
    tmuxSocket: config.tmuxSocket,
    enabled: () => settings.get().monitorExternalSessions,
  });
  sessions.setExternalProcessChecker((id) => externalMonitor.isAlive(id));
  void externalMonitor.tick().catch(() => {});
  const externalMonitorTimer = setInterval(() => {
    void externalMonitor.tick().catch(() => {});
  }, EXTERNAL_MONITOR_MS);
  const reconcileTimer = setInterval(() => {
    void terminals
      .reconcile()
      .then(() => watchdog.tick())
      .catch(() => {});
  }, RECONCILE_MS);
  const sweepTimer = setInterval(() => {
    sessions.sweepExternal();
    agentEvents.prune();
    activity.prune();
    chats.sweepUploads();
  }, SWEEP_MS);

  const base = `http://${config.host}:${config.dev ? 5173 : config.port}`;
  console.log('');
  console.log(`  AgentVan is running${detected.version ? ` · ${detected.version}` : ''}`);
  console.log(`  Panel:     ${base}/auth?token=${config.token}`);
  console.log(`  Data:      ${config.home}`);
  console.log(
    `  Summaries: ${
      !summarizer.available
        ? 'off (no supported CLI found)'
        : `manual only · ${summarizer.activeProvider} (${summarizer.model})`
    }`,
  );
  console.log(`  Memory:    ${config.memoryDir}`);
  console.log('');

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    clearInterval(reconcileTimer);
    clearInterval(externalMonitorTimer);
    clearInterval(sweepTimer);
    externalHooks.clearPortFile();
    for (const i of indexers) i.stop();
    chats.close();
    chatReviews.close();
    offChatActivity();
    offChatSearch();
    episodes.stop();
    await reviews.stop();
    await orchestration.stop();
    memoryWatcher?.close();
    if (memoryTimer) clearTimeout(memoryTimer);
    // tmux sessions are left alone: terminals outlive the daemon.
    await app.close().catch(() => {});
    db.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
