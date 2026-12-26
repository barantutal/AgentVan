# 16 — Claude Code and Codex in Chat Preview

**Phase 2 · 2026-12-21** · [AgentVan 1.0 roadmap](13-agentvan-1.md)

Select an installed agent and a model when starting a chat. The daemon binds that chat to one provider. A missing agent, expired login or unavailable thread never switches the chat to another provider. The original terminal workspace remains available.

| Capability | Claude Code 2.1.353 | Codex CLI 0.178.0 | Antigravity CLI 1.6.3 |
| --- | --- | --- | --- |
| Transport | Bidirectional CLI streaming JSON | [App Server](https://developers.openai.com/codex/app-server/) over stdio | Agent Client Protocol (ACP v2) over stdio (`agy acp`) |
| Identity | Local chat UUID also identifies the Claude session | Separate local chat UUID and native thread ID | Separate local chat UUID and native Antigravity session ID |
| Login | Local Claude Code login | ChatGPT login with OpenAI as the model provider | Local `agy login` (Google / Workspace / Enterprise) |
| Model choices | Claude aliases | Local Codex model cache, CLI default if unavailable | Live `agy models` & ACP `configOptions` with per-model reasoning levels |
| Project inspection | Read, Glob, Grep | Commands in the read-only sandbox | Native file reads and searches inside the workspace |
| File decisions | Edit and Write previews | Review a patch with all affected files | Edit, Write and unified Patch previews (`edit_file`, `write_file`, `replace_file_content`, ACP diffs) |
| Commands and access | One-time review on desktop and web with Core, Lean or Full | Supervised mode on desktop and web. One command, eligible saved command rules or a turn-scoped access grant | Supervised mode on desktop and web. Command, MCP and tool approvals with `agy.security.warning` notices |
| Questions | Single or multiple selections and custom answers | Direct forms respect the other-answer flag. Asynchronous questions use turn steering | Both ACP `elicitation/create` (`ask_question` single/multi-select + custom text) and `interaction_*` choices |
| During a turn | Queue text follow-ups | Queue text follow-ups or steer the current turn | Queue text follow-ups or steer the current turn (`agy >= 1.5.0`) |
| Background tasks | Agent and Task calls | Codex child threads | Subagents and swarm workers |
| Permission modes | Ask before edits, Read only, Accept edits | Also Supervised (default), Auto and one-turn Full access | Also Supervised (default), Auto (when advertised) and one-turn Full access |

## Slash commands

Type `/` at the start of a desktop or web chat message. Search by name or description, use ↑ and ↓ to navigate, then press Enter or Tab or click a result. Esc closes the menu. The badge identifies the source. AgentVan actions run locally. Provider commands go into the draft for review before sending, except for the immediate usage lookup.

| AgentVan command | Action |
| --- | --- |
| `/model` | Open the model and reasoning picker |
| `/permissions` | Choose permissions for the next message |
| `/tools` | Choose a tool profile when permissions allow it |
| `/new` | Open a new chat in the current folder using the default agent |
| `/handoff` | Open the Handoff panel for an existing chat and review the draft before sending |

The same commands work in Claude Code, Codex and Antigravity. During a turn, only `/new` is available among the AgentVan actions. Local commands are never queued or sent as prompts. Any text following a picker command stays in the draft.

### Native Codex and Claude commands

| Command | Behavior |
| --- | --- |
| `/goal <objective>` | Start work toward a completion condition. In an existing chat, send `/goal` to check it or `/goal clear` to remove it. Codex also accepts `/goal pause` and `/goal resume`. |
| `/compact` | Summarize context in an existing native session. Claude also accepts instructions after the command. |
| `/usage-limits` | Check the provider's usage windows and local reset times. Claude also lists weekly limits that apply to one model, such as Fable. This opens a panel without creating a turn or saving account information to chat history. Some accounts do not report limits. |
| `/skill:<name> <request>` | Invoke a skill from the selected project's catalog. The daemon checks availability again on send. |

Choose a folder to load skills. Reopen the menu to refresh them. Codex resolves enabled skills through `skills/list` and submits a structured skill input. Claude keeps restricted mode and the selected tool profile. It enables slash expansion only for supported command turns, checks the CLI's initialization response and exposes a subset of bundled skills. Full can also show custom skills when Claude reports them. Restricted mode can hide project customizations.

Goals may use multiple provider turns and consume quota. Choose a permission mode other than one-turn Full access. Native turns run on the same connection while the goal is active. Use Stop to interrupt work immediately. In Codex this also requests a pause. Commands sent during work join the queue, except for usage lookups. Finish starting a chat from a handoff or switching to a new Codex thread before sending commands. Use attachments with skills or regular messages.

## Antigravity tool profiles

New desktop and web Antigravity chats preselect **Full** tools with **Supervised** permissions and ask for confirmation before the first send. Read-only and phone-created chats use **Files**. Non-Full profiles start `agy acp` with `--include-default-customizations=false`; non-Full-access turns keep `--sandbox` enabled.

| Profile | Available tools |
| --- | --- |
| Files | Project file reads, edits and interactive questions. Read only disables edits and locks the picker to Files. |
| Core | Files plus shell commands and web search |
| Lean | Core plus subagents and swarm tools |
| Full | Lean plus skills, global rules and configured MCP servers |

Native Antigravity Auto requires Full tools. With Files, Core or Lean, AgentVan uses the reviewed ACP mode so it can enforce the selected profile on permission requests. If the CLI cannot confirm a compatible mode, the turn stops before the prompt is sent.

Antigravity Chat also supports `/` slash-command autocomplete (`available_commands_update`, plus defaults like `/plan`, `/goal`, `/boost`, `/compact`), read-only inline subagent/swarm work inspection (strictly scoped to child session IDs launched in that chat), post-settle continuation for background commands and scheduled wakes, and temporary answer-image reads scoped to images uploaded in the current turn. Model lists are pre-warmed at daemon startup and cached on disk with stale-while-revalidate refresh so New Chat and New Session open immediately.

## Claude tool profiles

Choose a profile beside the permissions selector before sending. A follow-up can change the tools while resuming the same Claude session. Queued messages keep the current profile. New desktop and web chats preselect Full. Confirm its use on first send or select another profile. Chats started on a phone and older chats without a selection use Files.

| Profile | Available tools |
| --- | --- |
| Files | Read, Glob, Grep, questions and file edits. Read only disables edits and locks the picker to Files. |
| Core | Files plus Bash, WebFetch and WebSearch |
| Lean | Core plus subagents, tool search and Claude in Chrome. Browser actions require a connected browser. |
| Full | Lean plus MCP servers available to the CLI in restricted mode |

The [Claude Chat adapter](../apps/daemon/src/adapters/claude-code/chat.ts) keeps restricted mode on for all four profiles. Only Full allows configured MCP servers to start. Use it in trusted projects. The first switch to Full requires confirmation. Chrome and MCP availability depend on the local installation and account.

Review the tool name, input and project folder before choosing **Allow once** or **Deny**. Accept edits and saved file rules never approve shell, web, subagent or MCP requests. A paired phone cannot send follow-ups or approve requests while Core, Lean or Full is selected.

### External text files in Claude Chat

Regular local desktop and web Claude Chat turns support larger UTF-8 text files (such as TXT, CSV and log reports) up to **20 MiB per file** and **20 MiB combined** (including any inline attachments, up to four files overall). Legacy inline limits (4 MiB combined, 128 KiB combined text, existing image limits) remain unchanged for small attachments, question answers, Codex, Antigravity and mobile.

When you select a file (from the paperclip picker, drag and drop, clipboard or the composer's **Attach file** path hint), AgentVan uploads the bytes on Send to `POST /api/chat-uploads` and stages a private copy in a random per-turn directory under the AgentVan data folder outside your project checkout. The Claude adapter keeps `--restricted` enabled and passes only that turn's private directory via `--add-dir`, alongside a structured untrusted-data manifest recommending chunked `Read` or approved processing. The private copy is deleted on turn completion, Stop, timeout, error, failed launch or daemon shutdown, and abandoned copies are swept on startup. Follow-up turns receive no previous `--add-dir` and require reattachment for fresh access.

Sharing an external file scopes only Claude's built-in file tools (`Read`, `Glob`, `Grep`) to the temporary copy for that turn; it grants no new shell, write, edit or MCP permission. In **Read only** mode, Claude can inspect the copy with `Read` while edits and commands remain blocked. In edit-capable profiles with shell access (`Core`, `Lean`, `Full`), running Python or writing output files still uses the normal approval flow. Deleting the private copy protects the original file from edits through that copy, but cannot erase content already captured in Claude's native session transcript or replies.

## Codex tool profiles

New desktop and web chats preselect **Full**. Confirm its use on first send or select another profile. Use the picker beside permissions to change tools for the next message in a new or existing chat. The same selection applies to queued follow-ups. **Read only** locks the picker to Local. Older clients without a selection use Local.

Codex 0.178 preserves disabled subagents when resuming or forking a thread. Switching from Local or Core to Lean or Full starts a new native Codex thread inside the same AgentVan chat. AgentVan sends bounded excerpts of the first and last five turns and the current request. Earlier messages stay visible in Chat. Reattach files needed in the new thread. If startup fails before Codex confirms the new thread, the previous thread and profile remain available. When continuing a terminal session with subagents disabled, use the summary option to start with subagents.

| Profile | Available tools |
| --- | --- |
| Local | Project files and shell under the selected permission mode |
| Core | Local plus live web search |
| Lean | Core plus Codex subagents |
| Full | Lean plus available browser tools, apps, plugins and configured MCP servers |

The [Codex adapter](../apps/daemon/src/adapters/codex/chat.ts) starts a fresh App Server for each turn. It keeps hooks off and leaves the user's configuration files unchanged. Tool availability depends on the local installation, account and provider policy. Full retains configured MCP tool policies, so some tools can run without asking. The separate Full access permission expires after one turn. Selecting Full tools preserves the current sandbox and reviewer.

For a native MCP confirmation, AgentVan matches the server, environment, tool and arguments to a single active call in the current thread and turn. Choose **Allow once** or **Deny** on desktop or web. AgentVan declines unrelated forms, sign-in links and ambiguous requests. A paired phone cannot send follow-ups or review requests in Core, Lean or Full.

## Project permissions

Use the sliders beside the permission picker to change the default for new chats with this agent in this directory. Full access is excluded. A manual selection takes priority. Handoffs retain their separate conservative policy. Project identity includes the canonical folder, device, inode, creation time and provider. Another checkout has separate settings.

A reviewed request can create a rule for a Claude Edit or a single Codex update to one existing regular project file. Links, moves, additions, deletions, Write and multi-file patches need separate review in manual modes. A file rule covers future edits to the path, including new content on a different branch. Codex can remember selected Git inspections or package scripts such as `npm run check`. Commands must match the original command string, working folder, environment ID and reason. Network approval targets and additional permission profiles are excluded. A changed script can still execute new code under the same command.

The daemon checks rules in SQLite for each eligible request and answers the individual provider callback. This works across new provider processes and daemon restarts. It adds a project rule marker to history. Revoking an approval affects subsequent requests. Read only continues to block mutations, and Ask before edits blocks Codex command escalation. Auto and Full access follow the provider's own policies.

## Inspecting Codex subagents

With **Lean** or **Full** tools, expand **background tasks** above the composer and select a running agent to see its read-only context. Choose **← main** or press **Esc** to return. Once the agent finishes, reopen it from **Open context** on its Agent card.

The [Codex adapter](../apps/daemon/src/adapters/codex/subagents.ts) tracks child threads separately from tool calls. A successful spawn can leave the child running. Model, activity and cumulative token counts appear as Codex reports them. When only the parent reports activity, context can take a moment to appear while AgentVan indexes the child rollout. History shows up to 200 indexed items after verifying the child and its original parent thread against the chat. Older Agent cards without a recorded child ID cannot open a context.

## Ownership and recovery

The [controller](../apps/daemon/src/chat/service.ts) stores the Codex thread ID before submitting the first prompt. Existing Claude chats default to their original agent and session ID. The terminal launcher checks both identifiers to prevent a second AgentVan writer. The native index remains the source for History. Codex can record a choice as another user message when the answer is sent through `turn/steer`.

On reconnect, the client replaces its view with a snapshot. A second tab can observe a pending decision. The first valid response consumes it. Approval requires the local chat, turn and request IDs to match. The [Codex adapter](../apps/daemon/src/adapters/codex/chat.ts) also checks the native thread, turn and patch item. Changed patches and patch directory grants cannot be approved. In Supervised mode the daemon validates the command or the entire requested permission profile and keeps the original request in memory. Approvals require an explicit scope. An unknown access type or incomplete command is blocked automatically. The adapter checks the returned sandbox, approval policy and reviewer against the requested mode before sending the prompt. Auto uses Codex auto review. Full access requires explicit confirmation and resets to Supervised on completion, error, stop or recovery. Accept edits uses the same project path checks as phone file review. It sends other paths to manual review.

Each question form is validated as a whole. The daemon maps selected indexes to the original labels, rejects duplicate or mismatched answers and limits custom text to 1,000 characters. Secret or unsupported forms are skipped. While the web chat stays open, an intervening approval preserves the background question draft. Submitted questions and answers are saved in the turn. Custom replies accept up to four attachments across the form. Text goes into the provider answer as JSON data. Image references point to private temporary files available for the current turn. The agent must open the image to see it. The chat history shows attachment names and sizes after the files expire.

Up to ten follow-ups can wait in a turn. A successful turn starts the oldest one and passes on the rest. A stop, failure or daemon restart leaves them unsent. Codex steering uses the active provider turn ID and waits for its acknowledgement before appending the message. Neither message path answers an approval.

When Codex reports a failed turn, Chat distinguishes depleted workspace credits, usage limits and temporary rate limits. It also suggests next steps for authentication, model availability, context length and server overload errors. Chat uses the error from that turn and skips any extra account lookup. Unknown errors keep a generic message so raw diagnostics stay out of chat history.

Each request has a ten-minute deadline. Blocking requests appear before asynchronous questions. Only the current request is actionable. Resolving or cancelling a request leaves the others queued. Expiration of the last blocking request with no other decisions pending interrupts the turn.

Questions and approvals appear at the top of **Chats**. Attention notifications follow the existing settings. Clicking a panel notification opens the local chat. Native fallback delivery depends on the desktop environment. A timeout, stop or daemon restart invalidates the outstanding decision. Check the working tree before resuming with a new prompt. If the provider never created a thread or cannot restore it, start a new chat. An interrupted turn may lose partial text since its last checkpoint.

## Gemini Chat (opt-in preview)

Native Gemini Chat (`gemini --acp`) is implemented behind the opt-in `AGENTVAN_GEMINI_CHAT=1` daemon switch and remains off by default until live login, continuity and tool-boundary checks pass with a working Gemini CLI OAuth login or Gemini Developer API key. When enabled, desktop and web chats run in **Read only** (`deny-edits`) mode with an AgentVan-managed policy TOML (`--policy` / `--admin-policy`), `--extensions none`, and `--allowed-mcp-server-names __agentvan_none__` so file writes, shell commands, web requests, MCP servers and external tools are blocked before execution. Requested models are verified against the live ACP session before sending; attachments, reasoning effort, tool profiles, native commands, steering, subagents, handoff into Gemini and mobile/remote controls remain disabled. Disabling the switch leaves existing Gemini chats readable while blocking new turns. See [23 — Gemini Native Chat](23-gemini-native-chat.md) for the full rollout plan.

Gemini ACP treats messages starting with `/` or `$` after trimming whitespace as possible native commands. Chat rejects both prefixes. To discuss a path or command, put introductory text before it.

Before each launch, the daemon checks system defaults, user, project and system settings. This preview requires readable, strict JSON objects for existing settings files. It refuses to launch when any scope defines hooks, including disabled hooks and AgentVan notification hooks, because Gemini can run them outside its tool policy. Use the terminal if you need these settings. The check happens before launch and does not protect against concurrent changes to settings.

For API-key sessions without a configured auth selection or gateway, the daemon sets `GEMINI_CLI_AUTH_OVERRIDE=gemini-api-key` in the child process so Gemini CLI 0.74.1 can reload the session. It leaves saved login settings unchanged.

## Verification

Run `npm run check` for the [protocol](../apps/daemon/src/adapters/codex/chat.test.ts), [controller](../apps/daemon/src/chat/service.test.ts) and [notification](../apps/daemon/src/notifier.test.ts) tests alongside the existing suite. Run the [live preview checks](15-chat-preview.md#verification) on disposable projects with both providers. Live checks consume quota.

- Keep Claude and Codex active in separate folders. Verify each file and chat independently.
- Open an approval in two tabs. Deny it in one, then submit the old approval from the other. Expect a conflict and unchanged contents.
- Restart the test daemon with both file decisions pending. Verify both chats are interrupted, stale requests fail, and no edits or messages replay. Send an explicit follow-up to each chat and verify recall of the original marker.

The live runs covered macOS Chrome and development Electron. The Codex asynchronous question path was exercised live. The separate blocking question path and notification routing have automated coverage. Packaged builds, Linux and phone controls were outside these checks.
