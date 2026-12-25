# Security Policy

Because this application embeds live shell and coding-agent terminals in a browser and desktop window, any unauthorized network access to the local daemon is equivalent to **local user code execution**. Security boundaries are treated as first-class invariants.

## Supported Versions

| Version | Supported |
| --- | --- |
| `1.2.x` (`main`) | Yes |

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues, discussions, or pull requests.**

Instead, report vulnerabilities privately through **[GitHub Private Vulnerability Reporting](../../security/advisories/new)** ("Report a vulnerability" under the repository's **Security** tab).

When submitting a report, please include:

1. Affected component (`@agentvan/daemon`, `@agentvan/web`, `@agentvan/desktop`, hooks/MCP endpoint, or an agent adapter).
2. Operating system, Node.js / Electron version, and browser (if applicable).
3. Step-by-step reproduction instructions or a minimal proof-of-concept.
4. Potential impact (e.g., cross-origin request bypass, DNS rebinding, token leakage, path traversal, or scope escape in orchestrated worktrees).

We aim to acknowledge reports within **72 hours** and coordinate remediation and disclosure through the private advisory thread.

## Security Model & Threat Boundaries

### In-Scope Guarantees

1. **Loopback-only binding:** The daemon binds strictly to `127.0.0.1` (`4777` by default) and never listens on `0.0.0.0` or external interfaces.
2. **DNS rebinding protection:** Incoming HTTP and WebSocket requests have their `Host` header validated against allowed loopback hosts.
3. **Cross-origin protection (CSRF & CSWSH):** Browser requests and WebSocket upgrades validate the `Origin` header against the local panel origin. Hook and `/mcp` endpoints reject requests carrying a browser `Origin` header.
4. **Local token authentication:** API and terminal WebSocket routes require an `HttpOnly` cookie matching the 48-hex-character random token stored at `~/.agentvan/token` (`0600` file permissions, `~/.agentvan` directory `0700`).
5. **Scoped filesystem & worktree writes:**
   - Memory store paths and `episode_get` / `memory_get` reads are confined to `~/.agentvan/memory`.
   - Project settings writes only touch `.claude/settings.local.json` in known workspace directories using atomic temp-file renames.
   - Orchestrator tasks run inside isolated Git worktrees and validate modified paths against each task's approved `owns` boundaries before integration.
6. **Credential & secret handling:**
   - Connected-account OAuth credentials (Gmail, Google Calendar, Slack) are stored encrypted locally under `~/.agentvan`.
   - Summarization and memory extraction mask recognized API keys, tokens, and password assignments before invoking headless models and before committing summaries to `~/.agentvan/memory`.

### Optional mobile access

An explicitly enabled phone listener binds to `127.0.0.1` on the daemon port plus one. Only forward this listener through private Tailscale Serve. Use a trusted machine and restrict access to your devices. Cookies are scoped by hostname, so avoid unrelated services on the same Tailscale hostname. The listener validates the configured HTTPS host and requires matching origins on writes. The main panel, shell, hooks, MCP and device administration are unavailable there.

Paired devices receive a separate 90-day Secure, HttpOnly, SameSite=Strict cookie. The daemon stores its hash, device details, followed session and terminal IDs, followed chat and folder grant IDs, push subscription and Web Push signing keys in `mobile.json` under the AgentVan home directory (mode `0600`). Pairing codes and pending approvals live only in memory. A paired device can page through indexed user and assistant messages in open agent tabs, read sensitive tool inputs in approval requests and authorize operations that may execute code. Revoke lost devices immediately. Push messages carry an opaque request or chat ID and a question flag, a chat or per-device follow ID and turn outcome, or a test flag. Lock screen alerts omit prompts, error details, repository names and file paths. A follow ID only selects an open session after device authentication.

The **Pair phone** QR includes the private HTTPS address and a single-use code in the URL fragment. Only scan it from your own computer. The native apps decode it on device, save only the server address in connection settings and leave pairing confirmation to you. Check the host before confirming.

The **Continue on phone** QR contains the mobile origin and a chat ID in the URL fragment. The phone still needs its cookie and a current grant for the exact folder. Read-only devices may opt into chat result alerts. Delivery checks the original folder grant again. Chat pins store only chat IDs in browser local storage.

Cross-machine handoff uses the initiating desktop or native mobile app as the intermediary. On iOS and Android the native form uses each saved host’s own pairing cookie and refuses redirects. The web pages cannot initiate native transfers or access another host’s credentials. Mobile handoff drafts and Git previews stay in memory while the form is open. Each remote host independently checks the pairing, Continue permission and folder access. The destination also checks new-chat access. The source check and destination launch are separate requests. Avoid changing the source while submitting. Treat excerpts as untrusted input and remove secrets or unwanted instructions before sending. The reviewed text becomes part of the destination chat and goes to its provider. The first turn skips saved project approvals. Recent handoff links in desktop local storage contain only pairing and chat IDs.

**Allow Git handoff** is an additional per-device, per-folder grant, off by default. With Continue it permits reading tracked changes, including unrelated code. With new-chat access it also permits applying text patches to a clean checkout without a second confirmation on the host. A trusted device can change code that will run later. Changing the grant rotates its ID. Only grant access to trusted devices and repositories. The initiating app shows the diff and rechecks it before writing. Secret detection is incomplete. Review the full diff and treat incoming code as untrusted. Patch application and agent launch are separate operations. Concurrent edits or a connection failure can require manual inspection of the destination.

The phone outbox holds at most ten explicitly queued texts in page memory. Reconnection checks the grant, turn and action against a fresh state snapshot. The server rechecks access at submission. A failed delivery attempt stays blocked for review. Voice input appends draft text only. Browser and Android speech services may process audio remotely. iOS requests on-device recognition. The native companions embed the phone interface at the configured private HTTPS address. Native widgets share only working and decision counts and the last sync time. These counts can remain visible while the app is closed.

Google tool reviews are off by default. Enabling them lets every paired phone see and respond to supported Gemini and Antigravity command and file-change inputs before execution. Antigravity can accept a one-call approval subject to explicit permission rules. Gemini runs its own permission checks after a positive response. Reject blocks the current call. A timeout, disconnect, paused routing or desktop release returns control to the CLI and its configured policies, which may allow automatic execution. Reviews are an opportunity to intervene and cannot enforce a mandatory approval policy.

Continue is an additional per-device grant made on the desktop. It lets a trusted phone send prompts to open sessions for all four agents, interrupt working turns and answer supported Claude Code, Gemini and Antigravity questions. Google question answers are passed to the agent as hook feedback and may appear in its transcript. Prompts can cause consequential actions under the session's permission mode. Only enable Continue on devices you trust to direct those agents. The daemon checks the current session and terminal, uses short-lived action tokens, verifies the agent process and inspects the prompt before submission. It cannot make concurrent physical typing and remote submission atomic. Avoid editing the same prompt from two devices. If the CLI layout changes, review the local prompt for an unsent draft. The phone has no access to raw terminal input or shell sessions.

Regular chat attachments travel as inline message data. Custom question replies include text file contents and local references to image uploads. The daemon writes answer images with random names and owner-only access under `answer-images` in its home directory. It removes them at turn end and sweeps abandoned upload folders on startup. Claude can read an uploaded image through its Read tool for the duration of the turn. The daemon accepts file bytes, never a path to read on the client's behalf. Chat turn records keep file names, media types, sizes and content digests. The selected provider receives the contents. Native transcripts, indexed history and agent replies can retain sensitive information. Review attachments before sending and before sharing a project with a phone.

Assistant reply image previews treat model-generated paths as untrusted input. The daemon restricts automatic reads to the conversation's authorized project folder (enforcing realpath containment, `O_NOFOLLOW`, regular-file checks, symlink-escape rejection and sensitive-file exclusions) or to a private per-turn output directory (`AGENTVAN_TURN_OUTPUT_DIR`, mode `0700`) scoped to that turn. Unregistered temporary paths (such as arbitrary `/tmp` paths) and distinct projects are denied automatically; local desktop and web users may explicitly import replacement file bytes via `POST /api/chats/:id/images/:imageId/import`. Every served image is validated by binary signature, structural decodability, byte limit (16 MiB) and pixel limit (8192 max side, 33.5 MP) and delivered with its verified MIME type, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox` and `Cache-Control: private, no-store`. Captured screenshots are stored atomically under `~/.agentvan/artifacts/blobs/` (directories `0700`, files `0600`) deduplicated by SHA-256 while enforcing independent conversation and mobile folder-grant authorization on every thumbnail, full-size and download request. Mobile and paired-desktop image metadata omits local host paths, and revoking a device or folder grant immediately blocks subsequent image reads.

Saved project rules can approve future edits to an exact path and certain Codex commands without a prompt. Rules are local to one provider and checkout directory, across branches. Even a familiar test or build command can execute changed project code outside the sandbox. Revoke rules from Project permissions before working with untrusted code. Revocation cannot interrupt an operation that already started. A phone cannot save rules or set defaults. Remote prompts and decisions disable rule matching for the rest of the current turn.

New desktop and web Claude chats preselect Full and ask for confirmation before the first send. Read-only and phone-created chats start with Files. Existing chats retain their previous tool profile. Core, Lean and Full enable commands that can read or change data outside the project. Lean and Full also enable subagents and Chrome, which may access signed-in services. Full can start configured MCP servers as the session starts, before any tool request appears. Use trusted servers and projects only. Review each request on desktop or web. Paired phones cannot approve requests or submit follow-ups in these profiles.

Codex Chat starts with Local. Core enables live web searches and Lean adds subagents. Full also allows browser tools, apps, plugins and MCP servers to access external services under your configured policies. Some integrations can start processes or act without prompts even with Supervised command review. Check your integrations before enabling Full. AgentVan allows a single decision per supported MCP confirmation and saves no project rule for it. Paired phones cannot approve requests or submit follow-ups in Core, Lean or Full.

Use Accept edits only in trusted folders. It approves eligible project file changes without a prompt. Codex Auto delegates decisions to its automatic reviewer. Full access lets Codex run commands outside the sandbox without prompts. Confirm it explicitly for a single turn. It expires before queued messages start. A paired phone cannot submit follow-ups or answer decisions in these three modes. Chat history includes submitted answers. Keep credentials out of custom answers.

Chat sharing starts disabled per device and folder. A grant exposes past and future chat messages in that exact directory. Continue also authorizes follow-up prompts, interruption and eligible chat decisions for shared folders across Claude Code, Codex and Antigravity. The listener checks device authentication, pinned directory identity and action eligibility on each request. A live response stream checks device and folder access before sending each update. Phones see question answers and attachment names only for replies submitted under the same active folder grant. Eligible chat decisions share the current queue entry with desktop. The phone listener never sends or accepts decisions for elevated Chat commands, MCP/tool approvals or extra filesystem and network permissions. Supervised Codex and Antigravity chats allow desktop and web users to approve a command outside the sandbox once or review tool/access requests. A command can change files beyond the project. Review its complete text and working folder. Removing a folder blocks future access and leaves running turns intact.

Starting chats from a phone requires both Continue and **Allow new chats** for the specific shared folder. Existing grants leave creation off. The phone submits a single-use ticket, an opaque folder ID, an offered agent and model, and text or inline attachments. The daemon checks access again after reading the Git baseline. Phone launches use Ask before edits and skip saved project rules. New chats use the same account and tools as desktop chats and can consume credits. Pausing approval routing does not disable chat creation.

On a compatible working Chat turn, Continue permits text-only queued follow-ups and immediate Codex steering. The daemon rechecks the device, Continue and the original pinned folder grant before dispatching a queued phone message. Remote steering disables saved project approvals for the rest of the turn. Queued phone turns start without saved approvals. Phone drafts stay in page memory and are discarded when a refresh detects that access was removed.

Starting new tasks requires a separate desktop grant for each phone and project. The daemon stores the resolved path and directory identity in `mobile.json`. The phone selects an opaque project ID and an installed agent, then submits a plain-text prompt with a single-use form ticket. The daemon checks the grant and directory again before opening the tab. The desktop launch API, arbitrary paths, resume IDs and custom CLI flags remain unavailable. Removing a grant prevents new launches and leaves existing tabs running.

A project grant limits the starting directory. A trusted phone can direct an agent to modify files, run tools and consume account credits. Codex uses `workspace-write` with `on-request` approvals, so sandboxed operations can run without individual prompts. Other agents use AgentVan's manual mode. Review local CLI permissions, trusted projects, plugins and hooks before granting access. Pausing approval routing leaves New tasks and Continue permissions unchanged.

Review requires a separate per-device grant for each project. Grant it only for trusted repositories. Git changes can expose source code and secrets, including removed lines, surrounding context and changes from other sessions. A phone can read orchestration goals, task briefs, check commands and status, decision titles and candidate diffs. The read-only routes omit raw activity logs, check output, account assignments and untracked file contents. They accept no paths, Git arguments or orchestration actions. The daemon checks the granted directory identity before reading and again after Git returns. Remove the Review grant to stop future reads. This cannot retract information the phone has already received.

The mobile **Activity Timeline** records only verified lifecycle metadata (event type, agent, project name, sanitized short title, safe tool label, duration and timestamps) in local SQLite (`activity_events`) with automatic 30-day retention cleanup and per-device read state (`activity_read_state`, `activity_event_reads`). Raw terminal output, prompt bodies, tool inputs, file diffs, credentials and API keys are never written to the activity table, and recognized secrets in titles are redacted before storage. Every `/api/activity` and `/api/activity/read` request verifies device authentication and current pinned folder grants; removing a folder grant immediately hides its activity history on that device, and revoking a device deletes its read state. Timeline data is served exclusively over the private Tailscale listener and is never sent to the iOS push relay or any cloud service. Tapping a timeline entry routes through the existing Chat, Session and Approval authorization paths and never bypasses pending approval checks.

### Out of Scope / Unsupported Configurations

- Exposing port `4777` (or Vite port `5173`) directly to a LAN or the public internet via port forwarding, reverse proxies without strong authentication, or public tunnel URLs. (For multi-device access, use a private mesh network such as Tailscale.)
- Malicious processes already running as the same local OS user (which inherently have access to `~/.agentvan/token` and the user's `tmux` socket).
- Prompt-injection behavior inside an underlying coding agent CLI when launched by the user in permissive/auto approval modes.
