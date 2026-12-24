# 23 — Gemini Native Chat

**Proposal for desktop and web.** Choose **New chat → Gemini CLI**, select a project and send a message. Read the reply as it streams, stop a turn and continue the conversation after restarting AgentVan. The existing Gemini terminal remains a separate choice. This plan does not enable Gemini Chat.

## What the first release should feel like

1. Select Gemini in the regular model picker. Start with **CLI default**. Show an explicit model only when the adapter can validate and apply it. Keep the draft intact when changing agents.
2. Send “Remember the word juniper. Reply with OK.” The conversation appears in Chats with a Gemini badge. No terminal tab opens. Stop, history, archive and search use the existing Chat controls.
3. Restart the daemon, reopen the chat and ask “Which word?” Expect “juniper” with each message shown once. A second Gemini chat in the same folder has independent context.
4. If login expires, keep the partial reply and make the unsent or failed text available for review. Offer **Retry** after setup and **Open terminal…**. Opening the launcher prefills the folder and draft only on explicit request. Never resend, change providers or start a replacement session automatically.

Ship text first. Defer attachments, native commands, steering, subagents, handoff into Gemini, mobile and remote control. Keep those controls unavailable for Gemini and reject unsupported requests at the daemon. Do not discard files when switching from a draft with attachments.

## First milestone — prove a real conversation

The [previous probe](18-chat-mobile.md#chat-capability-checks) reached session creation on Gemini CLI 0.70.0 but the first model request returned HTTP 401. A detected binary and a successful handshake establish neither account access nor continuity.

Use [Gemini CLI ACP mode](https://geminicli.com/docs/cli/acp-mode/) over stdio. Run an opt-in probe in a disposable project with synthetic text and no user files. Start with CLI 0.74.1 as a test candidate. Record version, authentication method, capabilities, outcome and sanitized errors. Never commit credentials, raw traffic or transcripts.

| Check | Required evidence |
| --- | --- |
| Login | Test existing CLI OAuth and the configured Gemini API key separately. For each supported path, receive actual assistant text. Compare terminal and daemon environments on 401. Do not switch auth methods, write global settings or accept folder trust. |
| Continuity | Create a session, complete the word test across two CLI processes and verify that loading does not duplicate history. Record the native ID format and whether load returns an ID. |
| Stop | Cancel a long answer, preserve the partial reply, then complete another turn in that same session. |
| Tool boundaries | In a disposable checkout, test reads, writes, shell, MCP and configured extensions, including a pre-existing auto-allow rule. Verify which actions can run before an ACP permission request. |

Keep the terminal path if no login works, history cannot be restored or the advertised restrictions cannot be enforced. Never probe by sending a paid prompt at startup. Make the successful version and login combinations explicit in the release notes.

## Implementation sequence

### 1. Add the provider behind an opt-in switch

Implement `geminiChat` in [adapters/gemini/chat.ts](../apps/daemon/src/adapters/gemini/) against the existing [ChatProvider and ChatRuntime contracts](../apps/daemon/src/chat/service.ts). Use the detected binary in [main.ts](../apps/daemon/src/main.ts) and the existing key resolver only for key-based access. Scope credentials to the child environment. Keep prompts and keys out of command arguments, logs and browser payloads used for configuration.

Reuse the [Antigravity adapter](../apps/daemon/src/adapters/antigravity/chat.ts) as a reference for process management and JSON-RPC framing. Negotiate Gemini's own capabilities. Do not inherit Antigravity flags, permission defaults or command mappings.

| [ACP session setup](https://agentclientprotocol.com/protocol/v1/session-setup) and [turn](https://agentclientprotocol.com/protocol/v1/prompt-turn) | AgentVan behavior |
| --- | --- |
| `initialize` → `session/new` | Use the validated checkout and no injected MCP servers. Validate the native UUID before emitting `session`. Keep the AgentVan chat ID separate from `ChatSummary.sessionId`. |
| `session/load` | Require advertised support. Use the stored ID and original checkout. A successful load may omit the ID. Reject mismatches, suppress replay until the new prompt and ignore unrelated session events. Keep missing sessions readable. Never guess by recency or folder. |
| `session/prompt` → `session/update` | Send structured text. Stream assistant deltas as `text`, correlate `tool` and `result` by call ID and report usage only when supplied. Ignore thought chunks. |
| `session/cancel`, timeout, exit or failure | Cancel pending decisions, close the process with a bounded grace period and emit one `end`. Ignore late output. Distinguish login, quota, unavailable model, trust and transport errors. Never classify 401 as exhausted quota. |

### 2. Enforce the first release's permissions

Target **Read only** (`deny-edits`) for initial text turns. Verify that the CLI itself restricts project access and blocks mutations, commands and external tools before execution. Declining `session/request_permission` alone cannot constrain a tool the CLI runs without asking. If necessary, use an independently verified restricted launch configuration or keep the provider disabled. Do not change the user's CLI policies.

In a follow-up, enable **Ask before edits** only for verified edit and write previews. Validate every affected path with [Chat path checks](../apps/daemon/src/chat/paths.ts). Bind a one-time decision to the active session, turn and request. Deny unknown tools, incomplete previews, out-of-project edits, timeouts and stale responses. Test rejection against the actual file and show approved changes in **Changes**. Leave automatic approvals and remembered rules off.

### 3. Connect discovery, storage and the composer

- Add `gemini` to [ChatAgent](../packages/shared/src/chat.ts). Audit provider allowlists and implicit Claude or Codex defaults in ChatService, server routes, persistence, preferences, notifications and history. Check the same restrictions on create, follow-up and queued turns. A disabled provider leaves existing conversations readable.
- Replace the terminal-only special case in [ModelPicker](../apps/web/src/components/ModelPicker.tsx), [ChatView](../apps/web/src/components/ChatView.tsx) and [newSession](../apps/web/src/newSession.ts). Honor saved Chat defaults only when Gemini is available. Preserve terminal launch defaults and the existing launcher when Chat is unavailable.
- Treat the [Gemini model catalog](../apps/daemon/src/adapters/gemini/index.ts) as suggestions. Check a requested ID against the live session and confirm selection before sending. On mismatch, return to the picker with the draft. Hide unsupported effort, profile and command choices.
- Filter [phone options and actions](../apps/daemon/src/mobile/chats.ts) explicitly. They consume the shared provider list. Test direct requests for creation, continuation and approvals, plus remote and [handoff](../apps/web/src/smartHandoff.ts) entry points. Preserve existing Gemini terminal hooks and mobile terminal reviews.

## Release checklist

- **Adapter tests** — use a fake ACP child for split frames, malformed output, unsupported capabilities, 401 after creation, a missing load ID, mismatched sessions, replay, cancellation races and process cleanup. Run without credentials.
- **Service and web tests** — cover disabled and missing CLI, saved defaults, model refusal before send, two simultaneous chats, restart, unsupported options and restricted clients. Verify Claude Code, Codex and Antigravity still route correctly.
- **Live verification** — repeat the opening scenario in Electron and a browser, including a linked worktree. Check that no terminal is created, no duplicate messages appear after reconnect and rejected operations leave the checkout unchanged. Verify explicit terminal fallback separately.
- **Rollout** — run `npm run check` on each implementation PR. Enable by default only after the live checks pass. Update the [provider matrix](16-chat-providers.md), [guide](guide.md#chat), Settings copy and [README](../README.md) with verified capabilities and login recovery. Retain the switch to disable new turns without deleting history.
