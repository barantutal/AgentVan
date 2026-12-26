import type { ManualReviewRequest, SessionChatPreview, ChatPreferences, ChatPreferenceRequest, ChatCheckout, ChatChanges, ChatCommand, ChatReviewerConfig, ChatReviewSelection, ChatReviewPreference, ChatReviewPreferenceMode, ChatReviewRecord, ChatReviewsResponse, ChatSlashCommand, ChatSubagentTranscript, ChatSummary, ChatUploadResponse } from '@agentvan/shared';
import type { ReviewAction, MemoryReview, ReviewSummary, ReviewRequest } from '@agentvan/shared';
import type {
  AgentCursor,
  AgentEventPage,
  AntigravityUsageReport,
  ChatArchiveRequest,
  MachineDraft,
  HandoffDestination,
  HandoffGit,
  HandoffMode,
  HandoffPackage,
  HostResources,
  ChatAgent,
  LaunchAgent,
  UsageWindow,
  DirectiveMode,
  OrchestrationResource,
  OrchestrationRun,
  OrchestrationRunSummary,
  RouteRun,
  RepairItem,
  RunOptions,
  WorkPlan,
} from '@agentvan/shared';
import type {
  MobileSettings,
  PairingCode,
  AccountAssignment,
  AgentModelChoice,
  AgentStatusDTO,
  IntegrationAccount,
  IntegrationAuthorization,
  IntegrationConnection,
  IntegrationConnectRequest,
  AgentVanMemoryDTO,
  AgentVanMemoryResponse,
  CodeFilePreviewResponse,
  CodeSearchResponse,
  ContextReport,
  EpisodeResponse,
  ExternalHookActionRequest,
  ExternalMonitoringStatusDTO,
  ProjectConfigChange,
  ProjectConfigDTO,
  LaunchOptionsDTO,
  LaunchRequest,
  LaunchResponse,
  MemoryActionRequest,
  MemoryBulkRequest,
  MemoryBulkResult,
  MemoryCreateRequest,
  MemoryFields,
  MemoryResponse,
  MemoryImportRequest,
  ProjectDTO,
  ReplyImageMapResponse,
  ReplyImageRef,
  SearchResponse,
  SettingsDTO,
  SettingsUpdateRequest,
  SleepStateDTO,
  StateSnapshot,
  TranscriptResponse,
  UnifiedSearchDomain,
  UnifiedSearchResponse,
} from '@agentvan/shared';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function request<T>(path: string, init: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  const hasBody = init.body !== undefined;
  const response = await fetch(path, {
    method: init.method ?? 'GET',
    credentials: 'same-origin',
    // No content-type for requests without a body.
    headers: hasBody ? { 'content-type': 'application/json' } : undefined,
    body: hasBody ? JSON.stringify(init.body) : undefined,
    signal: init.signal,
  });
  if (!response.ok) {
    const detail = (await response.json().catch(() => null)) as { error?: string } | null;
    throw new ApiError(response.status, detail?.error ?? `Request failed (${response.status})`);
  }
  return (await response.json()) as T;
}

const reviews = '/api/agentvan-memory/reviews';
export const api = {
  hostResources: () => request<HostResources>('/api/resources'),
  chatPreferences: (body: ChatPreferenceRequest) => request<ChatPreferences>('/api/chat-preferences', { method: 'POST', body }),
  chatCheckouts: (cwd: string) => request<ChatCheckout[]>('/api/chat-checkouts', { method: 'POST', body: { cwd } }),
  chatFiles: (cwd: string) => request<string[]>('/api/chat-files', { method: 'POST', body: { cwd } }),
  chatCommands: (agent: string) => request<ChatSlashCommand[]>('/api/chat-commands?agent=' + encodeURIComponent(agent)),
  providerCommands: (agent: ChatAgent, cwd: string, full: boolean) =>
    request<{ commands: ChatSlashCommand[] }>('/api/chat-provider-info', { method: 'POST', body: { action: 'commands', agent, cwd, full } }),
  providerLimits: (agent: ChatAgent, signal?: AbortSignal) =>
    request<{ windows: UsageWindow[] }>('/api/chat-provider-info', { method: 'POST', body: { action: 'usage', agent }, signal }),
  antigravityLimits: (signal?: AbortSignal) =>
    request<AntigravityUsageReport>('/api/chat-provider-info', { method: 'POST', body: { action: 'usage', agent: 'antigravity' }, signal }),
  chatSubagent: (id: string, childId: string) => request<ChatSubagentTranscript>(
    '/api/chats/' + encodeURIComponent(id) + '/subagent/' + encodeURIComponent(childId)),
  chatImages: (id: string) => request<ReplyImageMapResponse>(
    '/api/chats/' + encodeURIComponent(id) + '/images'),
  async importChatImage(chatId: string, imageId: string, bytes: ArrayBuffer): Promise<ReplyImageRef> {
    const response = await fetch(
      `/api/chats/${encodeURIComponent(chatId)}/images/${encodeURIComponent(imageId)}/import`,
      {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/octet-stream' },
        body: bytes,
      },
    );
    if (!response.ok) {
      const detail = (await response.json().catch(() => null)) as { error?: string } | null;
      throw new ApiError(response.status, detail?.error ?? `Import failed (${response.status})`);
    }
    return (await response.json()) as ReplyImageRef;
  },
  chat: (body: ChatCommand) => request<ChatSummary>('/api/chats', { method: 'POST', body }),
  uploadChatFile: (params: {
    file: File;
    name: string;
    turnId: string;
    target: { action: 'create'; cwd: string } | { action: 'send'; chatId: string };
    signal?: AbortSignal;
    onProgress?: (loaded: number, total: number) => void;
  }): Promise<ChatUploadResponse> => {
    const qs = new URLSearchParams({
      name: params.name,
      turnId: params.turnId,
      action: params.target.action,
    });
    if (params.target.action === 'send') qs.set('chatId', params.target.chatId);
    else qs.set('cwd', params.target.cwd);
    const url = '/api/chat-uploads?' + qs.toString();

    if (typeof XMLHttpRequest !== 'undefined') {
      return new Promise<ChatUploadResponse>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        const onAbort = () => xhr.abort();
        if (params.signal) {
          if (params.signal.aborted) {
            reject(new DOMException('Upload cancelled.', 'AbortError'));
            return;
          }
          params.signal.addEventListener('abort', onAbort, { once: true });
        }
        const cleanup = () => params.signal?.removeEventListener('abort', onAbort);
        xhr.open('POST', url, true);
        xhr.withCredentials = true;
        xhr.setRequestHeader('content-type', 'application/octet-stream');
        xhr.upload.onprogress = event => {
          params.onProgress?.(event.loaded, event.lengthComputable ? event.total : params.file.size);
        };
        xhr.onload = () => {
          cleanup();
          const body = (() => {
            try { return JSON.parse(xhr.responseText) as ChatUploadResponse & { error?: string }; }
            catch { return null; }
          })();
          if (xhr.status >= 200 && xhr.status < 300 && body?.id) {
            params.onProgress?.(params.file.size, params.file.size);
            resolve(body);
          } else {
            reject(new ApiError(xhr.status, body?.error ?? `Upload failed (${xhr.status})`));
          }
        };
        xhr.onerror = () => {
          cleanup();
          reject(new Error('Upload failed due to a connection error.'));
        };
        xhr.onabort = () => {
          cleanup();
          reject(new DOMException('Upload cancelled.', 'AbortError'));
        };
        xhr.send(params.file);
      });
    }

    return (async () => {
      const response = await fetch(url, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/octet-stream' },
        body: params.file,
        signal: params.signal,
      });
      if (!response.ok) {
        const detail = (await response.json().catch(() => null)) as { error?: string } | null;
        throw new ApiError(response.status, detail?.error ?? `Upload failed (${response.status})`);
      }
      params.onProgress?.(params.file.size, params.file.size);
      return (await response.json()) as ChatUploadResponse;
    })();
  },
  cancelChatUpload: (id: string) =>
    request<{ ok: true; cancelled: boolean }>('/api/chat-uploads/' + encodeURIComponent(id), { method: 'DELETE' }),
  chatReviewConfig: () => request<{ reviewers: ChatReviewerConfig[] }>('/api/chat-review-config'),
  chatReviews: (id: string) => request<ChatReviewsResponse>('/api/chats/' + encodeURIComponent(id) + '/reviews'),
  setChatReviewPreference: (id: string, body: { mode: ChatReviewPreferenceMode | 'update-model'; expectedUpdatedAt?: string | null } & Partial<ChatReviewSelection>) =>
    request<ChatReviewPreference>('/api/chats/' + encodeURIComponent(id) + '/review-preference', { method: 'POST', body }),
  startManualReview: (id: string, body: ManualReviewRequest) =>
    request<ChatReviewRecord>('/api/chats/' + encodeURIComponent(id) + '/reviews', { method: 'POST', body }),
  cancelChatReview: (id: string, reviewId: string, turnId: string) =>
    request<ChatReviewRecord>('/api/chats/' + encodeURIComponent(id) + '/reviews/' + encodeURIComponent(reviewId) + '/cancel', { method: 'POST', body: { turnId } }),
  dismissChatReviewFinding: (id: string, reviewId: string, turnId: string, findingId: string, dismissed = true) =>
    request<ChatReviewRecord>('/api/chats/' + encodeURIComponent(id) + '/reviews/' + encodeURIComponent(reviewId) + '/dismiss', { method: 'POST', body: { turnId, findingId, dismissed } }),
  archiveChats: (body: ChatArchiveRequest) => request<{ ok: true }>('/api/chats/archive', { method: 'POST', body }),
  chatChanges: (id: string, file?: string) => request<ChatChanges>(
    '/api/chats/' + encodeURIComponent(id) + '/changes' + (file ? '?file=' + encodeURIComponent(file) : '')),
  chatHandoff: (id: string, opts?: { destination?: HandoffDestination; mode?: HandoffMode }) => {
    const params = new URLSearchParams();
    if (opts?.destination) params.set('destination', opts.destination);
    if (opts?.mode) params.set('mode', opts.mode);
    const qs = params.toString();
    return request<{ turnId: string; prompt: string; package?: HandoffPackage; canSummarize?: boolean }>(
      '/api/chats/' + encodeURIComponent(id) + '/handoff' + (qs ? '?' + qs : ''),
    );
  },
  summarizeChatHandoff: (
    id: string,
    opts?: LaunchAgent | { targetAgent?: LaunchAgent; destination?: HandoffDestination; mode?: HandoffMode; turnId?: string },
  ) => {
    const body = typeof opts === 'string' ? { targetAgent: opts } : (opts ?? {});
    return request<{ turnId: string; prompt: string; package: HandoffPackage; canSummarize: boolean }>(
      '/api/chats/' + encodeURIComponent(id) + '/handoff/summarize',
      { method: 'POST', body },
    );
  },
  machineHandoff: (id: string, opts?: { mode?: HandoffMode }) =>
    request<MachineDraft>(
      '/api/chats/' + encodeURIComponent(id) + '/machine-handoff' + (opts?.mode ? '?mode=' + encodeURIComponent(opts.mode) : ''),
    ),
  machinePatch: (id: string) => request<HandoffGit & { turnId: string }>('/api/chats/' + encodeURIComponent(id) + '/machine-patch'),
  receiveGit: (body: HandoffGit & { cwd: string; agent: ChatAgent; projectId: string }) =>
    request<{ applied: boolean }>('/api/handoff-git', { method: 'POST', body }),
  mobile: () => request<MobileSettings>('/api/mobile'),
  mobileAction: (action: 'enable' | 'disable' | 'revoke' | 'pause' | 'resume' | 'release' | 'enable-google-reviews' | 'disable-google-reviews' | 'allow-continue' | 'deny-continue' | 'allow-project' | 'remove-project' | 'allow-chat' | 'remove-chat' | 'allow-new-chats' | 'deny-new-chats' | 'allow-git-handoff' | 'deny-git-handoff' | 'allow-review' | 'remove-review', options?: { origin?: string; id?: string; project?: string }) =>
    request<MobileSettings>('/api/mobile', { method: 'POST', body: { action, ...options } }),
  mobilePair: () => request<PairingCode>('/api/mobile', { method: 'POST', body: { action: 'pair' } }),
  reviews: () => request<ReviewSummary[]>(reviews),
  review: (id: string) => request<MemoryReview>(reviews + '/' + id),
  startReview: (body: ReviewRequest) => request<MemoryReview>(reviews, { method: 'POST', body }),
  reviewAction: (id: string, body: ReviewAction) => request<MemoryReview>(reviews + '/' + id, { method: 'POST', body }),
  runProject: (cwd: string) => request<{ changes: string; isolation?: string | null }>('/api/orchestration/project?cwd=' + encodeURIComponent(cwd)),
  resources: (cwd: string) => request<OrchestrationResource[]>('/api/orchestration/resources?cwd=' + encodeURIComponent(cwd)),
  pendingAccess: () => request<{ count: number }>('/api/permissions/pending'),
  permissions: (runId?: string, taskId?: string) => request<import('@agentvan/shared').PermissionSnapshot>(
    '/api/permissions' + (runId ? '?runId=' + encodeURIComponent(runId) + (taskId ? '&taskId=' + encodeURIComponent(taskId) : '') : '')),
  decidePermission: (id: string, choice: import('@agentvan/shared').PermissionChoice) =>
    request<{ ok: true }>('/api/permissions', { method: 'POST', body: { id, choice } }),
  runList: () => request<OrchestrationRunSummary[]>('/api/orchestration/runs'),
  routeRun: (id: string, signal: AbortSignal) =>
    request<RouteRun>('/api/orchestration/runs/' + encodeURIComponent(id) + '/routes', { signal }),
  run: (id: string) => request<OrchestrationRun>('/api/orchestration/runs/' + id),
  createRun: (body: RunOptions) => request<OrchestrationRun>('/api/orchestration/runs', { method: 'POST', body }),
  assignRunAccounts: (run: OrchestrationRun, accountAssignments: AccountAssignment[]) =>
    request<OrchestrationRun>('/api/orchestration/runs/' + run.id, { method: 'POST', body: { action: 'accounts', revision: run.revision, accountAssignments } }),
  runAction: (run: OrchestrationRun, action: string, plan?: WorkPlan, note?: string, resources?: Pick<RunOptions, 'allowed' | 'model' | 'leader' | 'paid'>) =>
    request<OrchestrationRun>('/api/orchestration/runs/' + run.id, { method: 'POST', body: { action, revision: run.revision, plan, note, resources } }),
  steerRun: (id: string, target: string, text: string, mode: DirectiveMode = 'interrupt', revision = 0) =>
    request<OrchestrationRun>('/api/orchestration/runs/' + id, { method: 'POST', body: { action: 'steer', revision, target, text, mode } }),
  repairRun: (run: OrchestrationRun, repairItems: RepairItem[], note?: string) =>
    request<OrchestrationRun>('/api/orchestration/runs/' + run.id, { method: 'POST', body: { action: 'repair', revision: run.revision, repairItems, note } }),
  updateRunLimits: (
    run: OrchestrationRun,
    limits: Partial<Pick<RunOptions, 'parallel' | 'maxTaskDurationSec' | 'maxRetries' | 'maxPaidUsd' | 'maxTokens'>>,
  ) => request<OrchestrationRun>('/api/orchestration/runs/' + run.id, { method: 'POST', body: { action: 'limits', revision: run.revision, limits } }),
  agents: () => request<AgentStatusDTO[]>('/api/agents'),
  agentModels: (agent: string) => request<AgentModelChoice[]>(`/api/agents/${encodeURIComponent(agent)}/models`),
  state: () => request<StateSnapshot>('/api/state'),
  stopPreview: () => request<{ revision: string; items: import('@agentvan/shared').StopItem[] }>('/api/emergency-stop'),
  emergencyStop: (revision: string) =>
    request<import('@agentvan/shared').LaunchLockState>('/api/emergency-stop', { method: 'POST', body: { revision } }),
  changeLaunchLock: (locked: boolean, revision: string) =>
    request<import('@agentvan/shared').LaunchLockState>('/api/launch-lock', { method: 'POST', body: { locked, revision } }),
  agentEvents: (cursor?: AgentCursor) => request<AgentEventPage>(cursor
    ? `/api/agent-events?after=${cursor.seq}&epoch=${cursor.epoch}` : '/api/agent-events'),
  removeProjectHistory: (cwd: string) =>
    request<{ sessionIds: string[] }>('/api/history?cwd=' + encodeURIComponent(cwd), { method: 'DELETE' }),
  projects: () => request<ProjectDTO[]>('/api/projects'),
  pickDirectory: (defaultPath?: string) =>
    request<{ path: string | null }>('/api/pick-directory', { method: 'POST', body: { defaultPath } }),
  launch: (body: LaunchRequest) => request<LaunchResponse>('/api/terminals', { method: 'POST', body }),
  killTerminal: (id: string, session: string | null) =>
    request<{ ok: true }>(`/api/terminals/${id}?session=${encodeURIComponent(session ?? '')}`, { method: 'DELETE' }),
  /** Saves a file dropped onto a terminal on the daemon's machine and returns its path there. */
  async saveTerminalFile(name: string, bytes: ArrayBuffer): Promise<string> {
    const response = await fetch('/api/terminal-files?name=' + encodeURIComponent(name), {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/octet-stream' },
      body: bytes,
    });
    if (!response.ok) {
      const detail = (await response.json().catch(() => null)) as { error?: string } | null;
      throw new ApiError(response.status, detail?.error ?? `Request failed (${response.status})`);
    }
    return ((await response.json()) as { path: string }).path;
  },
  markSeen: (sessionId: string) => request<{ ok: true }>(`/api/sessions/${sessionId}/seen`, { method: 'POST', body: {} }),
  sessionChat: (id: string, opts?: { mode?: HandoffMode }) =>
    request<SessionChatPreview>(
      '/api/sessions/' + encodeURIComponent(id) + '/chat' + (opts?.mode ? '?mode=' + encodeURIComponent(opts.mode) : ''),
    ),
  handoff: (id: string, opts?: { destination?: HandoffDestination; mode?: HandoffMode }) => {
    const params = new URLSearchParams();
    if (opts?.destination) params.set('destination', opts.destination);
    if (opts?.mode) params.set('mode', opts.mode);
    const qs = params.toString();
    return request<{ cwd: string; revision?: string; prompt: string; package?: HandoffPackage; canSummarize?: boolean }>(
      `/api/sessions/${encodeURIComponent(id)}/handoff${qs ? '?' + qs : ''}`,
    );
  },
  summarizeSessionHandoff: (
    id: string,
    opts?: LaunchAgent | { targetAgent?: LaunchAgent; destination?: HandoffDestination; mode?: HandoffMode; revision?: string },
  ) => {
    const body = typeof opts === 'string' ? { targetAgent: opts } : (opts ?? {});
    return request<{ cwd: string; revision?: string; prompt: string; package: HandoffPackage; canSummarize: boolean }>(
      `/api/sessions/${encodeURIComponent(id)}/handoff/summarize`,
      { method: 'POST', body },
    );
  },
  transcript: (sessionId: string, opts?: { around?: string; limit?: number }) => {
    const limit = opts?.limit ?? 400;
    const around = opts?.around;
    return request<TranscriptResponse>(
      `/api/sessions/${sessionId}/transcript?limit=${limit}${around ? `&around=${encodeURIComponent(around)}` : ''}`,
    );
  },
  sessionImages: (sessionId: string, opts?: { around?: string; limit?: number }) => {
    const limit = opts?.limit ?? 400;
    const around = opts?.around;
    return request<ReplyImageMapResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/images?limit=${limit}${around ? `&around=${encodeURIComponent(around)}` : ''}`,
    );
  },
  async importSessionImage(sessionId: string, imageId: string, bytes: ArrayBuffer): Promise<ReplyImageRef> {
    const response = await fetch(
      `/api/sessions/${encodeURIComponent(sessionId)}/images/${encodeURIComponent(imageId)}/import`,
      {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/octet-stream' },
        body: bytes,
      },
    );
    if (!response.ok) {
      const detail = (await response.json().catch(() => null)) as { error?: string } | null;
      throw new ApiError(response.status, detail?.error ?? `Import failed (${response.status})`);
    }
    return (await response.json()) as ReplyImageRef;
  },
  episode: (sessionId: string) => request<EpisodeResponse>(`/api/sessions/${sessionId}/episode`),
  /** If `model` is given, the summary is written with that model (from scratch if needed) at the given effort */
  summarize: (sessionId: string, choice?: { model: string; effort?: string }) =>
    request<EpisodeResponse>(`/api/sessions/${sessionId}/episode`, { method: 'POST', body: choice ?? {} }),
  settings: () => request<SettingsDTO>('/api/settings'),
  integrationAccounts: () => request<{ accounts: IntegrationAccount[]; slackRedirectUri: string }>('/api/integrations'),
  connectIntegration: (body: IntegrationConnectRequest) => request<IntegrationAuthorization>('/api/integrations/connect', { method: 'POST', body }),
  integrationConnection: (id: string) => request<IntegrationConnection>('/api/integrations/connect/' + encodeURIComponent(id)),
  disconnectIntegration: (id: string) => request<{ ok: true }>('/api/integrations/' + encodeURIComponent(id), { method: 'DELETE' }),
  updateSettings: (change: SettingsUpdateRequest) =>
    request<SettingsDTO>('/api/settings', { method: 'PUT', body: change }),
  externalMonitoring: () => request<ExternalMonitoringStatusDTO>('/api/external-monitoring'),
  externalHookAction: (body: ExternalHookActionRequest) =>
    request<ExternalMonitoringStatusDTO>('/api/external-monitoring/hooks', { method: 'POST', body }),
  sleepState: () => request<SleepStateDTO>('/api/system/sleep'),
  setSleepDisabled: (sleepDisabled: boolean) =>
    request<SleepStateDTO>('/api/system/sleep', { method: 'PUT', body: { sleepDisabled } }),
  context: (sessionId: string) => request<ContextReport>(`/api/sessions/${sessionId}/context`),
  launchOptions: (cwd: string) => request<LaunchOptionsDTO>(`/api/launch-options?cwd=${encodeURIComponent(cwd)}`),
  projectConfig: (cwd: string) => request<ProjectConfigDTO>(`/api/project-config?cwd=${encodeURIComponent(cwd)}`),
  setProjectConfig: (cwd: string, change: ProjectConfigChange) =>
    request<ProjectConfigDTO>('/api/project-config', { method: 'POST', body: { cwd, change } }),
  search: (query: string) => request<SearchResponse>(`/api/search?q=${encodeURIComponent(query)}`),
  unifiedSearch: (
    params: { q: string; project?: string; domains?: UnifiedSearchDomain[]; archived?: boolean },
    signal?: AbortSignal,
  ) => {
    const qs = new URLSearchParams();
    qs.set('q', params.q);
    if (params.project) qs.set('project', params.project);
    if (params.domains?.length) qs.set('domains', params.domains.join(','));
    if (params.archived) qs.set('archived', '1');
    return request<UnifiedSearchResponse>(`/api/search/unified?${qs.toString()}`, { signal });
  },
  codeSearch: (
    params: { q: string; project?: string; caseSensitive?: boolean; regex?: boolean; glob?: string },
    signal?: AbortSignal,
  ) => {
    const qs = new URLSearchParams();
    qs.set('q', params.q);
    if (params.project) qs.set('project', params.project);
    if (params.caseSensitive) qs.set('case', '1');
    if (params.regex) qs.set('regex', '1');
    if (params.glob) qs.set('glob', params.glob);
    return request<CodeSearchResponse>(`/api/search/code?${qs.toString()}`, { signal });
  },
  codeFile: (
    params: { project: string; path: string; line?: number; context?: number },
    signal?: AbortSignal,
  ) => {
    const qs = new URLSearchParams();
    qs.set('project', params.project);
    qs.set('path', params.path);
    if (params.line != null) qs.set('line', String(params.line));
    if (params.context != null) qs.set('context', String(params.context));
    return request<CodeFilePreviewResponse>(`/api/code/file?${qs.toString()}`, { signal });
  },
  memory: () => request<MemoryResponse>('/api/memory'),
  agentvanMemory: () => request<AgentVanMemoryResponse>('/api/agentvan-memory'),
  importMemory: (body: MemoryImportRequest) =>
    request<MemoryBulkResult>('/api/agentvan-memory/import', { method: 'POST', body }),
  createMemory: (body: MemoryCreateRequest) => request<AgentVanMemoryDTO>('/api/agentvan-memory', { method: 'POST', body }),
  editMemory: (id: string, edits: Partial<MemoryFields>) =>
    request<AgentVanMemoryDTO>('/api/agentvan-memory', { method: 'PUT', body: { id, edits } }),
  memoryAction: (body: MemoryActionRequest) =>
    request<AgentVanMemoryDTO>('/api/agentvan-memory/action', { method: 'POST', body }),
  memoryBulk: (body: MemoryBulkRequest) =>
    request<MemoryBulkResult>('/api/agentvan-memory/bulk', { method: 'POST', body }),
};

export function wsUrl(path: string): string {
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
  return `${scheme}://${location.host}${path}`;
}
