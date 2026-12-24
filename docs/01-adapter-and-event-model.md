# 01 — Agent adapter and common event model

Status: validated by experiments and implemented (see sections 9 and 11) · 2026-11-17 · Parent document: [PLAN.md](../PLAN.md)

This document defines the agent-independent core of the session layer: the identity model, the state machine, the common event and transcript model, the adapter interface and the Claude Code adapter's mapping. Phase 0's skeleton and SQLite schema rest on it.

## 1. Findings that shaped the design

They come from two sources: the real transcript files on this machine (312 files, 10 projects; only field names were examined) and Claude Code's official hook documentation.

**Transcript side (verified from local data)**

- The files contain 23 different record types, and the sample shows 5 distinct CLI versions. The format changes quickly; we need only 7 of these (see 6.2), the rest will be ignored.
- The `cost-state` record provides the total cost and a per-model token breakdown ready-made. No need to keep a price table for the context inspector.
- The `ai-title` record provides the session title ready-made.
- The `compact_boundary` record contains the token count before and after compaction.
- The file name equals the session ID (zero mismatches across 60 files).
- Subagent transcripts are separate: `<session>/subagents/agent-<id>.jsonl` with a `.meta.json` alongside. Large tool outputs live under `<session>/tool-results/`.
- `~/.claude/settings.json` currently has no hooks at all, but it does have `enabledPlugins`. So there are no existing hooks to collide with at install, and the plugin mechanism is already in use.

**Hook side (verified from documentation)**

- There is a `type: "http"` hook: it POSTs the same JSON that would be given on stdin to a URL. Connection errors and non-2xx responses do not block the session by default. Allowed environment variables can be used in headers.
- With `--session-id <uuid>` the launching side can choose the session ID.
- The `Notification` hook carries `notification_type`: `permission_prompt`, `idle_prompt` and others.
- `SessionStart` and `UserPromptSubmit` can inject context: `hookSpecificOutput.additionalContext`, capped at 10,000 characters.
- The `SessionEnd` hook's default budget is 1.5 seconds.
- The `PostCompact` hook carries `compact_summary`: the summary the agent wrote itself, at no extra API cost.
- `/clear` starts a new session within the same process: `SessionEnd(reason=clear)` followed by `SessionStart(source=clear)`.

## 2. Decisions

| # | Decision | Rationale |
|---|---|---|
| K1 | **Terminal and session are separate entities.** A terminal is a tmux session; the agent session lives inside it. A terminal can host several agent sessions over time | `/clear` and `--resume` change the session ID in the same window |
| K2 | **The panel generates the session ID** and passes it with `--session-id` | Eliminates the problem of matching a tmux window to an agent session after the fact |
| K3 | **Subsequent sessions are matched through an environment variable.** The panel sets `AGENTVAN_TERMINAL_ID` in the terminal, and the hook sends it back as a header | This is how we know which terminal a new session ID after `/clear` belongs to |
| K4 | **All hooks are command hooks that call `curl`.** The first design used HTTP hooks; dropped for two reasons | `SessionStart` does not support HTTP hooks. For other events, an HTTP hook does not block the session while the daemon is down, but prints a red "hook failed" line on screen for every event. A command ending in `\|\| true` fails silently. The cost is about 25 ms per event (measured) |
| K5 | **Hooks are the source of status, transcripts the source of content.** The transcript is used only to correct status (see 4.3) | Using two sources for the same job produces inconsistency |
| K6 | **Sessions opened outside the panel are visible too**, but their terminal is not embedded in the panel | Since their transcripts are indexed, they appear in the list; marked `origin = external`. No live status for them for now (see section 11) |
| K7 | **Installation is packaged as a Claude Code plugin**; hooks and the MCP server ship together | The user's `settings.json` is not touched; removal is one step |
| K8 | **The `SessionEnd` hook does no work**, it only reports the event. The daemon summarizes later from the transcript | 1.5-second budget |
| K9 | **Unknown record types and fields are silently skipped**, counted and logged | The format changes across versions; the reader must not break, but drift must be visible |
| K10 | **The daemon uses its own tmux socket** (`tmux -L agentvan`) | The panel's sessions don't mix with the user's own tmux sessions; five are open on this machine |
| K11 | **Session-start injection includes the memory tool's name** | MCP tools are loaded deferred; the agent can only search for and find a tool if it knows the name |

## 3. Entities

```
Project 1 ──── n Terminal 1 ──── n Session 1 ──── n Session (subagent)
                                      │
                                      ├── n Event      (from hooks)
                                      └── n Message    (from transcript)
```

| Entity | Definition | Identity |
|---|---|---|
| Project | A working directory | Directory path |
| Terminal | A tmux session opened by the panel | Short ID generated by the panel; same name on the `agentvan` tmux socket |
| Session | An agent conversation | The `(agentKind, agentSessionId)` pair |
| Event | Something that happens in a session and affects status | Sequence number |
| Message | A user or agent message in the transcript | Message ID given by the agent |

A Session's `terminalId` field is empty for sessions outside the panel. Subagent sessions link to their parent session via `parentSessionId`.

## 4. Status model

### 4.1 Statuses

| Status | Meaning | In the panel |
|---|---|---|
| `starting` | The panel started it, no event from the agent yet | Spinner |
| `working` | The agent is working | Spinner |
| `needs_permission` | Waiting for permission for a tool | At the top, notification |
| `waiting` | Turn finished, the user's move | In the "waiting on me" box |
| `error` | Turn ended with an error | Warning |
| `ended` | Session closed | In the archive |
| `unknown` | The daemon missed events, status cannot be verified | Dimmed |

The "idle" status from PLAN.md was removed. In its place there is a separate `unread` flag accompanying the `waiting` status: it is set when a turn ends and cleared when the user views the terminal. This distinguishes "waiting and I haven't looked yet" from "waiting, I've seen it".

### 4.2 Transitions

| Common event | New status |
|---|---|
| `session.started` | `waiting` on launch or resume. Compaction preserves the current state. A duplicate startup preserves active work and pending permissions. |
| `turn.started` | `working` |
| `turn.delegated` | `working` while Claude waits for subagents. Pending approvals, errors and ended sessions keep their state. |
| `attention.needed` (permission) | `needs_permission` |
| `attention.needed` (question) | `needs_permission` |
| `attention.needed` (idle) | Unchanged; repeats the notification. Arrives 60 seconds after the turn ends |
| `tool.finished` | `working` |
| `turn.ended` | `waiting`, `unread = true` |
| `turn.failed` | `error`, `unread = true` |
| `session.ended` | `ended` |

A tool result clears a pending approval. For Codex, a tool result with a new turn ID can also recover a missed prompt submission. A delayed result or stop for a different turn cannot end the active turn or clear its permission request.

During automatic context compaction Codex emits another `SessionStart` with source `compact`. The turn continues across this event. The phone offers Continue only when the session is waiting. Explicit Codex rollout boundaries (`task_started`, `task_complete`, `turn_aborted`) can correct missed hooks for a live panel session when newer than the last event. A `task_complete` carrying an error marks the turn as failed even when no Stop hook arrives. Intermediate messages and token counts never signal completion.

The mobile listener observes transitions out of `working` or `needs_permission` for the current panel session. It distinguishes completed turns, failures and interrupts, ignores silent transcript backfills and keeps desktop notification settings independent. A nonzero CLI exit sets a session-local tmux option before the wrapper waits for Enter. Reconciliation maps that option to a single failure. A missing active terminal also reports a stop, while explicitly closing the tab in the panel stays quiet.

### 4.3 States the hooks miss

| Situation | Symptom | Correction |
|---|---|---|
| User interrupted the turn with Esc after output had started | No `Stop` arrives, stuck in `working` (verified) | A `user` record carrying an `interruptedMessageId` field lands in the transcript; when seen, status becomes `waiting`. Corrected in about a second |
| User interrupted the turn with Esc before output had started | Claude Code puts the prompt back in the input box; neither a hook nor a transcript record arrives (verified) | The watchdog looks at the terminal screen: if the "esc to interrupt" hint is gone, status becomes `waiting`. Corrected in about five seconds |
| User granted permission, the tool runs long | No event for the approval; shows `needs_permission` until the tool finishes | Pressing Enter in the panel terminal optimistically sets `working` |
| An event arrived while the daemon was down | Stale status | On startup every live session becomes `unknown` and is re-derived from the transcript's last record |
| tmux session was killed | `SessionEnd(reason=other)` arrives (verified) | Not needed; a periodic `tmux has-session` check still remains for forced kills |
| Agent process crashed | No event arrives | Check whether the process in the tmux window is alive |

## 5. Common model

### 5.1 Events

```ts
type AgentKind = 'claude-code' | (string & {});

interface SessionRef {
  agentKind: AgentKind;
  agentSessionId: string;
}

interface EventEnvelope {
  session: SessionRef;
  terminalId: string | null;   // from the AGENTVAN_TERMINAL_ID header
  cwd: string;
  at: string;                  // when the daemon received it, ISO 8601
  event: AgentEvent;
  raw: unknown;                // raw data sent by the agent, for debugging
}

type AgentEvent =
  | { kind: 'session.started'; source: 'new' | 'resume' | 'clear' | 'compact' | 'fork'; transcriptPath?: string }
  | { kind: 'turn.started'; prompt?: string }
  | { kind: 'turn.delegated' }
  | { kind: 'tool.finished'; tool: string; ok: boolean }
  | { kind: 'attention.needed'; reason: 'permission' | 'question' | 'idle'; message?: string }
  | { kind: 'turn.ended'; lastMessage?: string }
  | { kind: 'turn.failed'; error?: string }
  | { kind: 'context.compacted'; trigger: 'manual' | 'auto'; summary?: string }
  | { kind: 'subagent.started'; agentId: string; agentType?: string }
  | { kind: 'subagent.ended'; agentId: string; transcriptPath?: string }
  | { kind: 'session.ended'; reason: 'exit' | 'clear' | 'resume' | 'other' };
```

Raw events are written as-is to the `events` table; status is derived from this table. If a bug is found in the state machine, it can be fixed by replaying the events.

### 5.2 Transcript records

```ts
type TranscriptRecord =
  | { kind: 'message'; id: string; parentId: string | null; at: string;
      role: 'user' | 'assistant'; parts: Part[];
      model?: string; usage?: TokenUsage; synthetic?: boolean }
  | { kind: 'title'; title: string }
  | { kind: 'cost'; totalUsd: number; byModel: Record<string, TokenUsage & { usd: number }> }
  | { kind: 'compaction'; at: string; trigger: string; preTokens: number; postTokens: number }
  | { kind: 'turn_stats'; at: string; durationMs: number }
  | { kind: 'mode'; permissionMode: string }
  | { kind: 'link'; type: 'pr'; url: string };

type Part =
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'tool_call'; callId: string; name: string; input: unknown }
  | { type: 'tool_result'; callId: string; isError: boolean; text?: string; ref?: string }
  | { type: 'image' };

interface TokenUsage {
  input: number; output: number; cacheRead: number; cacheWrite: number;
}
```

The `synthetic` flag is for `user` records the user did not write: tool results, system injections, compaction summaries. Search and summarization must tell them apart.

**What goes into search:** text the user wrote, the agent's `text` parts, tool call names and a short summary of their input. `thinking` and `tool_result` contents are not indexed; most of the volume is there and it would drown search in noise. When needed, they are read from the transcript file.

## 6. Adapter interface

```ts
interface AgentAdapter {
  readonly kind: AgentKind;
  readonly capabilities: {
    liveEvents: boolean;        // is there a hook-like event source
    presetSessionId: boolean;   // can the launcher choose the ID
    resume: boolean;
    contextInjection: boolean;  // can context be provided at session start
    mcp: boolean;
    costReporting: boolean;
  };

  detect(): Promise<{ installed: boolean; version?: string }>;

  // Installation: registers the event source and the MCP server with the agent
  install(ctx: InstallContext): Promise<InstallReport>;
  uninstall(ctx: InstallContext): Promise<void>;

  // Launch: the daemon runs this inside tmux
  buildLaunch(opts: LaunchOptions): LaunchSpec;

  // Live events: raw payload → common events
  parseEvent?(payload: unknown, headers: Record<string, string>): EventEnvelope[];

  // Session-start injection: memory text → the response the agent expects
  buildInjection?(context: string): unknown;

  // Transcript
  discoverSessions(): AsyncIterable<DiscoveredSession>;
  readTranscript(path: string, fromOffset: number): Promise<{
    records: TranscriptRecord[];
    nextOffset: number;
    skipped: Record<string, number>;   // skipped record type → count
  }>;

  // For agents without hooks: infer status from terminal output
  inferStatus?(recentOutput: string): SessionStatus | null;
}

interface LaunchOptions {
  cwd: string;
  sessionId?: string;           // generated by the panel if presetSessionId
  resume?: string;
  model?: string;
  initialPrompt?: string;
  env: Record<string, string>;  // AGENTVAN_TERMINAL_ID goes here
}

interface LaunchSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
}
```

The rest of the daemon behaves according to the `capabilities` field. If `liveEvents` is off, status is derived from `inferStatus` and transcript changes, and the panel shows status for those sessions as "estimated". If `contextInjection` is off, memory is pulled only via MCP.

Transcript reading is incremental by byte offset. Each file's offset is kept in the database, an incomplete last line is left for the next read, and messages are deduplicated by the ID the agent assigns.

## 7. Claude Code adapter

### 7.1 Hook mapping

| Hook | Matcher | Common event |
|---|---|---|
| `SessionStart` | all | `session.started` (`startup` → `new`, others unchanged) |
| `UserPromptSubmit` | — | `turn.started` |
| `PostToolUse`, `PostToolUseFailure` | all | `tool.finished` |
| `PermissionRequest` | all | `attention.needed` (permission); (question) if the tool is `AskUserQuestion` |
| `Elicitation` | all | `attention.needed` (question) |
| `Notification` | `idle_prompt` | `attention.needed` (idle) |
| `Stop` | — | `turn.delegated` if `background_tasks` includes a running subagent, otherwise `turn.ended` |
| `StopFailure` | — | `turn.failed` |
| `PostCompact` | all | `context.compacted` (with its summary) |
| `SubagentStart`, `SubagentStop` | all | `subagent.started`, `subagent.ended` |
| `SessionEnd` | — | `session.ended` |

Every hook goes to the same endpoint: `POST http://127.0.0.1:<port>/hooks/claude-code`, with the header `X-AgentVan-Terminal: $AGENTVAN_TERMINAL_ID`. This endpoint does not require the token; only `Host` is checked, and requests carrying `Origin` (i.e. coming from a browser) are rejected. The daemon returns 200 immediately.

The hook command forwards stdin to this endpoint with `curl -s -m 2 --data-binary @- … || true`. For everything except `SessionStart` the response is discarded (`-o /dev/null`). The `SessionStart` response is printed to stdout and carries the memory injection; when there is no injection the body is empty, because everything written to stdout is added to the context. If the daemon is down or can't respond within two seconds, the session proceeds without waiting.

`Notification(permission_prompt)` is not used for the permission signal: `PermissionRequest` arrives instantly while the notification lags six seconds.

Details to watch:

- The `SessionStart` payload has no `permission_mode` or `prompt_id`; the common fields don't arrive with every event.
- A `SessionStart` coming from `--resume` additionally carries `context_tokens`, `seconds_since_last_response`, `prompt_cache_likely_expired` and `estimated_cache_write_usd`. The panel can show these on the session card.
- `SubagentStop` can arrive without a preceding `SubagentStart` and with an empty `agent_type` (Claude Code's own background agents). Unmatched closes are ignored.
- If the environment variable is undefined, `curl` does not send the header at all; this means `origin = external`.

The `PostCompact` summary is stored directly as raw material for episodic memory.

### 7.2 Transcript mapping

| Record type | Common record | Note |
|---|---|---|
| `user` | `message` | `synthetic` if it carries `tool_result` or is `isMeta` / `isCompactSummary` |
| `assistant` | `message` | `message.usage` and `message.model` are taken |
| `ai-title` | `title` | Last one wins |
| `cost-state` | `cost` | Last one wins |
| `system` / `compact_boundary` | `compaction` | `compactMetadata.preTokens`, `postTokens` |
| `system` / `turn_duration` | `turn_stats` | |
| `permission-mode` | `mode` | |
| `pr-link` | `link` | |
| The other 15 types | — | Skipped, counted |

Past sessions are discovered by scanning `~/.claude/projects/*/*.jsonl`. Subagent files are linked to their parent session via `parentSessionId`.

The transcript of a one-word turn came to 454 KB, and 97% of it was types we skip (`attachment`, `api-request-*`). The reader should check a line's type before fully parsing it. No transcript file is created for a session in which no message has been written; the session record is opened from the hook and the file comes later.

### 7.3 Launch

| Request | Command |
|---|---|
| New session | `claude --session-id <uuid>` |
| Resume | `claude --resume <id>` (same ID and same file continue) |
| Model choice | `--model <name>` |

All of them run inside `tmux -L agentvan new-session -d -s <terminalId> -e AGENTVAN_TERMINAL_ID=<terminalId>`.

The full name of an MCP tool has the form `mcp__plugin_<plugin>_<server>__<tool>`.

## 8. Impact on the schema

Changes relative to the draft in PLAN.md 3.5:

| Table | Change |
|---|---|
| `terminals` | New: `id`, `project_id`, `agent_kind`, `tmux_name`, `created_at`, `closed_at` |
| `sessions` | `agent_kind`, `agent_session_id` (unique together), `terminal_id` (nullable), `parent_session_id`, `origin`, `status`, `unread`, `title`, `transcript_path`, `transcript_offset`, `cost_usd` |
| `events` | `session_id`, `kind`, `payload` (common event), `raw` (raw payload), `received_at` |
| `messages` | `session_id`, `agent_message_id` (unique together), `role`, `synthetic`, `model`, token fields, `search_text` (FTS5) |

## 9. Experiment results

Tested on 2026-11-17 with Claude Code 2.1.326 against real sessions in an isolated test environment.

| # | Question | Result | Impact |
|---|---|---|---|
| D1 | Can an HTTP hook response inject context | **No.** `SessionStart` does not support HTTP hooks at all. Injection works with a command hook: the agent read back the injected secret word | K4 changed |
| D2 | What happens when the environment variable is undefined | The hook still runs; the header is empty or absent | K3 and K6 hold |
| D3 | Does `Stop` arrive on a turn interrupted with Esc | **No.** Waited six seconds, no event arrived. A record carrying `interruptedMessageId` landed in the transcript | The correction in 4.3 is mandatory |
| D4 | Does `--resume` keep the ID | Yes: same ID, appends to the same file, `source=resume` | K1 and K2 hold |
| D5 | Can a plugin carry hooks and an MCP server together | Yes: `hooks/hooks.json` and `.mcp.json` worked in a single plugin, and the agent called the MCP tool | K7 holds |
| D6 | Which signal does a question-asking tool arrive with | `PermissionRequest`, `tool_name = AskUserQuestion` | 7.1 updated |
| D7 | When does `idle_prompt` arrive | 60 seconds after the turn ends | Can be used for a repeat notification |
| D8 | Which signal for permission | `PermissionRequest` arrived in 0.1 seconds, `Notification` after 6 seconds | `PermissionRequest` is used |

Also verified: the ID given with `--session-id` arrives unchanged in hooks; `/clear` generates a new ID and the terminal header is preserved; `SessionEnd` still arrives when the tmux session is killed.

**Not tested**

- Which signal plan approval (`ExitPlanMode`) arrives with. Expected to come the same way as `AskUserQuestion`.
- The event that arrives when permission is denied.
- The `StopFailure`, `PostCompact` and `Elicitation` payloads; these events were not triggered in the experiment.
- The plugin's behavior with a permanent install (via marketplace or settings) instead of `--plugin-dir`.

## 10. Known limitations

- The abstraction was written looking at a single real agent. `AgentEvent` and the `capabilities` list are expected to change when a second adapter is added.
- Sessions outside the panel can be observed but not managed from the panel. The way to bring them into the panel is to reopen them inside the panel with `--resume`.
- The transcript mapping was written against files from versions 2.1.312–2.1.326. The skipped-record counters are the only way to notice a version change; they should be visible in the panel.
- The watchdog relies on screen text and stops working if Claude Code's UI text changes. Because it validates itself, it doesn't make wrong corrections: it does not touch a session until it has seen the busy hint in that session at least once.

## 11. Implementation status

Phase 0 and Phase 1 were implemented and validated end to end with real sessions (2026-11-17).

| Design element | Status | Code |
|---|---|---|
| Common event and transcript types | Present | `packages/shared/src/index.ts` |
| State machine | Present, unit-tested | `apps/daemon/src/status.ts` |
| Adapter interface | Present; `buildInjection` will come with the memory layer | `apps/daemon/src/adapters/types.ts` |
| Claude Code hook mapping | Present, unit-tested | `apps/daemon/src/adapters/claude-code/hooks.ts` |
| Transcript summary, incremental reading | Present, unit-tested | `apps/daemon/src/adapters/claude-code/transcript.ts`, `apps/daemon/src/tail.ts` |
| Plugin generation | Present; hooks only, the MCP server will come with the memory layer | `apps/daemon/src/adapters/claude-code/plugin.ts` |
| Terminal/session split, `/clear` matching | Present | `apps/daemon/src/sessions.ts` |
| Watchdog | Present | `apps/daemon/src/watchdog.ts` |

Deviations from the design:

- **External session monitoring uses two layers.** Out of the box (without touching any user CLI configuration), AgentVan infers live `working`, `needs_permission` (questions), `waiting` and `error` status from watched transcripts and tracks OS process liveness and host app hints (`ExternalProcessMonitor`). For instant permission prompts, errors and exit signals, users can opt into per-agent external hooks from **Settings → Agents → External session monitoring**, which installs a non-blocking wrapper (`~/.agentvan/hooks/external-hook.sh`) with automatic config backups and skips AgentVan-managed terminals, chats and orchestrator runs.
- **The `messages` table only feeds search.** User prompts, agent text and tool call summaries are stored with a trigram index (`apps/daemon/src/search.ts`); there are no model or token fields. The transcript view is still read from the file.
- **Subagent sessions are not indexed.** `parentSessionId` is not used yet.

Measurements: 233 transcripts (about 420 MB) are processed together with the search index in about four seconds on first startup; on later startups only new bytes are read. Indexed text is 3.5 MB (about 13,800 records), the database is 21 MB, search takes under 20 ms.
