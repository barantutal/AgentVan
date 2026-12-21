# AgentVan — Overall Plan

**AgentVan 1.0** expands feature 11 into a [phased plan for a chat-first workspace](docs/13-agentvan-1.md). The sections below preserve the original roadmap and its phase numbers.

> **Current status note:** This document captures the original architecture and phased design plan. In addition to Phase 0, Phase 1, and features `5`, `5b`, `6`, `7`, `7b`, `7c`, `9`, `10`, and `10b`, the codebase now also ships **additional CLI adapters** (OpenAI Codex, Google Gemini CLI, Google Antigravity CLI), **multi-CLI Git worktree orchestration & connected OAuth accounts** ([docs/11-orchestration.md](docs/11-orchestration.md)), and the **standalone Electron desktop app** (macOS & Linux). Automatic session-start memory injection (`8`, `8b`) remains the next memory milestone. See [README.md](README.md) for current usage.

## 1. Goal

Solve two needs in a single local-first app:

1. **Session panel:** manage all agent sessions from one web panel without juggling CLI tabs and tmux.
2. **Context and memory engine:** a memory layer that carries knowledge across sessions and gives the right information to the right session without bloating the context.

Order: panel first, then memory. The panel goes into daily use in the first week and collects the transcript and event stream that memory needs. The real difference is made on the memory and context side; the panel is the shell that feeds it.

## 2. Decisions made

| Topic | Decision |
|---|---|
| Usage | Single user, local on a Mac |
| Remote access | Out of scope. If needed, via Tailscale; the app opens no ports and builds no auth system of its own |
| Agent scope | The first agent is Claude Code. The session layer is built on an adapter interface from the start, so other CLI agents can be added later |
| Memory writes | Start approval-gated. Extracted knowledge arrives as a proposal and becomes permanent when the user approves it |
| Source of truth for memory | Markdown files. SQLite is only an index and can be regenerated from the files |
| tmux | Stays in the background as infrastructure; the user does not use it directly |

## 3. Architecture

```
Browser (React + xterm.js)
        │  WebSocket + HTTP
Daemon (Node 22, 127.0.0.1 only)
 ├─ Session manager    ── node-pty ── tmux ── agent CLI
 │        └─ Agent adapters (claude-code, others later)
 ├─ Event collector    ◄── agent hooks (POST via curl)
 ├─ Transcript reader  ◄── agent transcript files
 ├─ Memory engine      ── markdown files + SQLite index
 └─ MCP server         ──► sessions query memory here
```

### 3.1 Session manager

- Each session starts in its own tmux session. The terminal in the browser connects to it through `node-pty`.
- Sessions survive the daemon or the browser closing; on reopening, the panel finds the existing tmux sessions and attaches.
- The CLI interface is not rewritten; it is embedded as is.

### 3.2 Agent adapter

The session layer knows nothing agent-specific. Each agent provides an adapter that answers these questions:

| Responsibility | Claude Code equivalent |
|---|---|
| How to start, how to resume | `claude --session-id <uuid>`, `claude --resume <id>` |
| Where the transcript is, how to read it | `~/.claude/projects/<project>/<session>.jsonl` |
| Where status events come from | Hooks: `SessionStart`, `UserPromptSubmit`, `Notification`, `Stop`, `SessionEnd` |
| How memory is injected | `SessionStart` hook output and the MCP server |
| How it is installed | A Claude Code plugin carrying the hooks and the MCP server |

The adapter's output is translated into a common event and message model. The rest of the panel and the memory engine see only this common model.

For an agent without hooks, the adapter derives status from terminal output or from changes in the transcript file. Status information is coarser in that case.

Details: [docs/01-adapter-and-event-model.md](docs/01-adapter-and-event-model.md)

### 3.3 Status model

Session statuses: `working`, `needs permission`, `waiting for user`, `error`, `ended`, `unknown`. The "waiting" status is accompanied by a separate "unread" flag.

Status is produced from hook events, not by parsing terminal output. States the hooks miss are corrected by checking the transcript and tmux.

### 3.4 Memory architecture

| Layer | Contents | How it fills | How it is used |
|---|---|---|---|
| Episodic | Session summaries | Automatic summary at session end and before compaction | Search, "what did we do last in this project" |
| Semantic | Decisions, preferences, project facts | Extraction from summaries, with user approval | Short injection at session start, the rest via MCP |
| Procedural | CLAUDE.md, skills, rules | By hand, editing from the panel | The agent already loads it |

Principles:

- **Pull beats push.** Only a small index is injected at session start. The agent pulls details itself with an MCP tool.
- **Every injection is logged.** Which memory record was given to which session, and when. That is the only way to measure whether memory helps.
- **Approval queue.** Automatic extraction does not write directly to permanent memory; it lands in a proposal queue in the panel.
- **Scope.** Every record is either global or belongs to a project.
- **Staleness.** Project status information carries a review date; a record past its date drops out of automatic injection.

Details: [docs/02-memory-format.md](docs/02-memory-format.md)

### 3.5 Data model (first draft)

| Table | Purpose |
|---|---|
| `projects` | Working directories |
| `terminals` | tmux sessions opened by the panel. A terminal can host several agent sessions over time |
| `sessions` | Agent sessions: agent kind, terminal, status, title, cost, transcript path |
| `events` | Raw events from hooks |
| `messages` | Messages parsed from transcripts, FTS5-indexed |
| `memories` | Index of the Markdown files: type, scope, status (proposal / approved / archived) |
| `injections` | Which memory record was given to which session |

## 4. Tech stack

| Layer | Choice | Rationale |
|---|---|---|
| Backend | Node 22, Fastify, `ws`, `node-pty` | `node-pty` works smoothly on Node |
| Frontend | React, Vite, xterm.js, Tailwind | xterm.js is the standard for web terminals |
| Data | SQLite (`better-sqlite3`), FTS5 | Single file, no setup, built-in full-text search |
| Summarization and extraction | Headless `claude -p`, Haiku-class model | Needs no API key; cheap and fast, the job is simple |
| Agent integration | MCP server; later the Claude Agent SDK | MCP works independently of the agent |
| Language | TypeScript end to end | One language, shared types |

## 5. Features

### 5.1 Small effort, big impact

| # | Feature | Effort |
|---|---|---|
| 1 | List of all sessions: project, last message, date | 1 day |
| 2 | Live status, "waiting on me" box, desktop notification | 1 day |
| 3 | Terminal in the browser: tab and grid view, attach, close | 2–3 days |
| 4 | New session launcher: project, model, preset prompt | Half a day |
| 5 | Full-text search across all transcripts | Done |
| 5b | View and search existing Claude Code memory in the panel (read-only) | Done |

Items 2 and 3 alone solve the tmux pain.

### 5.2 Medium effort

| # | Feature | Effort |
|---|---|---|
| 6 | Automatic summary at session end | Done |
| 7 | Memory store, MCP server (`search`, `write`), editing UI, approval queue | Done |
| 7b | Load profiles: Full, Lean, Core in the launcher. Startup load drops from 52,853 tokens to 25,569 and 16,431 | Done |
| 7c | Resume warning: before resuming a large, old session, show the tokens that will be rewritten; suggest starting a new session from the summary | Done |
| 9 | Context inspector: per-session load breakdown (tools, MCP, skills, memory, conversation) and cost | Done |
| 10 | Project settings: permanently turn off tool, MCP server and plugin load per project; size of instruction files. Measured: from 33,042 tokens to 16,846. Editing CLAUDE.md and turning off skills one by one stayed out of scope ([09](docs/09-settings-management.md)) | Done |
| 10b | Per-session load selection: pick servers, connectors, plugins and tools one by one in the launcher; ToolSearch is always on ([10](docs/10-session-load-selection.md)) | Done |
| 8 | Project memory injection at session start (8,000-character digest) | 2 days |
| 8b | Prompt-time hint: shadow mode first, turned on based on data | 2 days |

Order is top to bottom, not by number: first the token savers (7c, 9, 10), then injection, which adds load to every session (8, 8b). Injection comes after the context inspector has made the load visible, so the cost it adds can be measured.

### 5.3 High effort

| # | Feature | When |
|---|---|---|
| 11 | Structured chat UI with the Agent SDK: permission approval from the web, diff view | When embedding the terminal is not enough |
| 12 | Embedding-based hybrid search | If FTS5 falls short |
| 13 | Memory merging, deduplication, aging | When memory grows |
| 14 | Multi-session orchestration: worktrees, task board | After the panel has settled |
| 15 | Second agent adapter | When the need arises |
| 16 | Memory evaluation: does injection actually help | After item 8 |

## 6. Roadmap

| Phase | Duration | Scope | Outcome |
|---|---|---|---|
| 0 | Done | Project skeleton, daemon, SQLite schema, adapter interface, validation experiments | A working empty app |
| 1 | Done | Features 1–4 | Panel in daily use, no need to touch tmux by hand |
| 2 | Done | Features 5, 5b, 6, 7 | Sessions get summarized, memory accumulates with approval, agents can search memory |
| 3 | 1 week (7b, 7c and 9 done; 10 left) | Token savings: 7b, 7c, 9, 10 | Sessions start lighter; where the load comes from is visible and manageable |
| 4 | 1 week | Injection: 8, 8b | Approved memory carries over to new sessions automatically |
| 5 | Open-ended | Picks from 5.3 based on usage | — |

## 7. Risks

| Risk | Mitigation |
|---|---|
| A web terminal, if exposed, means remote code execution | The daemon binds only to `127.0.0.1` and requires a local token. Remote access only via Tailscale |
| The transcript format is not an official API and can change between versions | Parsing is isolated in a single adapter module; unknown fields don't raise errors, they are skipped |
| Automatic extraction accumulates wrong or stale information | Approval queue; source session and date on every record; 30-day review for project information |
| Two memory systems in the same project produce double injection and unapproved writes | Read-only observation first; built-in memory is turned off in a project once taken over |
| Sessions start heavy: the first call on the Full profile is 52,853 tokens | Load profiles (docs/06); the context inspector will show the load item by item |
| If injection exceeds 10,000 characters, only 2,000 characters reach the agent | Hard limit of 8,000 characters, length validation before sending; the rest on demand via MCP |
| The adapter abstraction is built too early and wrong with only one agent | The interface is kept small and is expected to be revised when a second agent is added |

## 8. Existing alternatives

There are tools doing similar work on the panel side: Claude Code's desktop app and claude.ai/code, claude-squad and vibe-kanban in open source, and claude-mem for memory. Their current state has not been verified; a short review should be done before starting Phase 1.

## 9. Topics to detail

- ~~Full signature of the adapter interface and the common event model~~ → [docs/01-adapter-and-event-model.md](docs/01-adapter-and-event-model.md)
- ~~Format of memory files, directory layout and relation to Claude Code's own memory directory~~ → [docs/02-memory-format.md](docs/02-memory-format.md)
- ~~Summarization prompt~~ → [docs/04-session-summary.md](docs/04-session-summary.md)
- ~~Extraction prompt and approval queue flow~~ → [docs/05-memory-store.md](docs/05-memory-store.md)
- ~~Selection logic and token budget for session-start injection~~ → [docs/03-injection.md](docs/03-injection.md)
- Panel screen design: session list, grid, memory screen
- ~~Data source for the context inspector~~ → [docs/08-context-inspector.md](docs/08-context-inspector.md)
- Cross-session view for the inspector: most expensive sessions, average startup load per project
- ~~Plugin packaging: shipping hooks and the MCP server in one package~~ → docs/05, section 5. Permanent install (sessions outside the panel) is still open
- ~~Criteria for memory evaluation~~ → [docs/03-injection.md](docs/03-injection.md), section 6
