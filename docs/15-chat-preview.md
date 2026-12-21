# 15 — Chat Preview

**Phase 1 · 2026-12-20** · [AgentVan 1.0 roadmap](13-agentvan-1.md)

Phase 1 introduced Chat as an optional workspace alongside Sessions. See [Phase 5](19-chat-release.md) for current defaults. The existing terminal launcher, tab groups and grid keep their current behavior.

## What runs where

The [shared protocol](../packages/shared/src/chat.ts) connects the [React view](../apps/web/src/components/ChatView.tsx) to a [daemon controller](../apps/daemon/src/chat/service.ts). The same local host, origin and session cookie checks protect chat and terminal endpoints. Phone controls were added in [Phase 4](18-chat-mobile.md).

- `POST /api/chats` creates a chat, submits a follow-up, answers a request or stops a turn. A client-generated turn ID identifies retries. Follow-ups must name the previous turn. The controller accepts one running turn per chat.
- `/ws/events` carries chat summaries for the project list and the pending-action badge. `/ws/chat/:id` opens with a snapshot including any outstanding request. Further frames replace a single turn by ID. This allows a browser reload to catch up without resubmitting the prompt.
- The [Claude transport](../apps/daemon/src/adapters/claude-code/chat.ts) uses the bidirectional stdio protocol from [Phase 0](14-chat-probe.md). Each turn has its own process. Follow-ups resume the same Claude session, trading startup latency for releasing idle processes. AgentVan assigns the session UUID and prevents a second writer in the terminal launcher.
- SQLite keeps summaries and ordered turns in additive tables. State transitions checkpoint the current turn. Live deltas between checkpoints stay in memory. Claude's native transcript remains the only source for the existing History and full-text index. Removing a project from History hides its indexed results. The separate Chats list and Claude files remain.

## Permissions and recovery

The preview launches Claude with restricted tools and customizations disabled. It supports project reads, file searches, single-choice questions and explicit one-time decisions for Edit and Write. The daemon holds the original tool input and validates the chat, turn, request and selected option. Unknown or oversized permission requests are declined. Multiple simultaneous permission requests interrupt the turn. A pending decision expires after ten minutes.

Closing the browser leaves work with the daemon. Closing the daemon interrupts active turns and invalidates outstanding decisions. On startup, the controller marks unfinished turns as interrupted. Review the project before continuing. If Claude has no saved session, start a new chat. An interrupted response can lose its latest partial text after a crash. Previous edits stay on disk.

## Verification

Run `npm run check` for the build, type checks, existing tests and the new [controller](../apps/daemon/src/chat/service.test.ts) and [permission](../apps/daemon/src/adapters/claude-code/chat.test.ts) tests. The automated suite uses a fake provider.

For live checks, use a disposable folder with a single file containing `before`, an isolated AgentVan home and a separate tmux socket. These checks consume Claude quota.

1. Keep a shell terminal open. Start a chat, ask Claude to read the file and give it a short marker to remember.
2. Request a change to `after`. Reload at the permission card and deny the edit. Verify the file still contains `before`.
3. Request the same change again. Allow it once and verify the file contains `after`.
4. Ask for a long response, reload while it runs, then stop the stream. Ask for the original marker.
5. Ask Claude to present a single-choice question. Select an option and verify the answer, user message count in History and the original shell terminal.

The live checks target the web build in Chrome and the Electron development app on macOS. Packaging, Linux, provider switching, mobile approvals and memory integration remain outside this preview.
