# 13 — AgentVan 1.0

**Phase 5 · 1.0.0-rc.2 · Gemini in Terminal · 2026-12-21** · Expands [feature 11 in the original plan](../PLAN.md#53-high-effort). Phase numbers below apply only to 1.0.

**Current scope update:** Antigravity Chat support has been removed. Antigravity remains available in terminal mode; existing Antigravity chats remain readable but cannot be continued. The phase notes below preserve the original release-candidate test history.

## The first experience

Choose a project, start a chat, ask for a change, review the proposed action, and inspect the resulting diff without opening a terminal. Close the window and continue the same conversation later. Keep local agents, existing accounts, searchable history, memory and worktrees.

The left sidebar groups conversations by project. The center shows Markdown replies, collapsible tool activity, questions and approvals above a multiline composer. The right panel opens on demand for changes, context and memory. Keep a shell drawer for manual commands and the existing terminal workspace for interactive CLI sessions.

## Delivery plan

Each phase ends with a working demonstration. Keep Chat opt-in until the release checks pass. Ship small changes alongside the existing workspace.

### 0 · Prove the agent connection

**Passed** — [Live results, transport decisions and reproduction steps](14-chat-probe.md). Both providers passed. Claude Code completed the full scenario first.

Test Claude Code and Codex in a disposable project. Compare supported local interfaces for each provider. Record versions, account requirements, message streaming, tool events, approvals, questions, interrupt, resume and behavior after process loss. Mark unverified features explicitly.

**Exit** — Document a transport choice for each provider and demonstrate two linked turns, a denied edit, an interrupted turn and a resume on at least one. Start with whichever passes the complete flow first. If neither passes, resolve the missing capability before enabling live edits.

### 1 · Use one real chat end to end

**Passed** — [Chat Preview](15-chat-preview.md) runs with Claude Code in the web panel and Electron.

Add a Chat preview to web and Electron. Connect the first provider through the daemon. Include project and model selection, streaming replies, tool details, allow/deny, stop and a clear recovery action on failure. Reuse the [transcript renderer](../apps/web/src/components/TranscriptView.tsx) and history index.

**Exit** — Ask the agent to explain a file, request an edit, deny it and verify the file is unchanged. Approve a fresh request, inspect the file, reload during a reply, and continue in the same conversation. History shows each message once. Existing terminals stay attached.

### 2 · Make Claude Code and Codex usable daily

**Passed** — [Two chat providers](16-chat-providers.md), one-time approvals across tabs, attention notifications and explicit recovery after a daemon restart. Phase 3 adds the working-tree review panel and agent handoff.

Connect the second provider. Show controls according to verified capabilities. Restore conversations after a daemon restart, surface interrupted work and support explicit resume. Route pending actions to the sidebar and desktop notifications.

**Exit** — Run the Phase 1 scenario on both agents. Test two tabs, concurrent projects, expired requests and a restart during approval. Only one decision can succeed. No prompt or edit is automatically resubmitted. An unsupported action has a visible explanation.

### 3 · Review work in context

**Passed** — [Chat workspace](17-chat-workspace.md) with checkout diffs, context, memory review, linked runs, shell drawer and reviewed handoff in both directions.

Add a file list and diff panel scoped to the selected checkout. Distinguish pre-existing changes from agent edits when attribution is available. Label uncertain changes as working-tree changes. Link to [context](08-context-inspector.md), [memory review](12-memory-review.md) and [orchestration](11-orchestration.md). Add the shell drawer and explicit agent handoff with a reviewable summary.

**Exit** — From a chat, inspect a change in an isolated worktree, open its orchestration run, return to the same chat and hand off to the other agent. The original thread remains accessible. Memory approvals retain their existing rules.

### 4 · Extend provider and phone support

**Historically verified with a limitation** — [Provider checks and phone controls](18-chat-mobile.md). Antigravity passed the supported chat flows in the rc.1 candidate; it is now terminal-only. Gemini CLI returned HTTP 401 on the first prompt and remains available in terminal mode.

Run the same capability tests for Gemini and Antigravity. Enable each verified chat action individually. Keep terminal access for providers that lack a required interaction. Connect phone conversation, approval and continuation controls to eligible chat sessions with the existing per-device and project restrictions.

**Exit** — Publish a tested capability table for all four agents. Verify a phone and desktop racing to answer one request, device revocation and a phone with read-only access. Exercise terminal mode for every unsupported flow. Existing Antigravity chats remain readable but cannot be continued in Chat.

### 5 · Switch the default and release

**Release candidate 2** — [Default selection, upgrade and rollback checks](19-chat-release.md). Chat is available with Claude Code and Codex on desktop, web and paired phones.

Test upgrades using a copy of an existing profile. Validate search, history, memory, worktrees, terminal grid, shell sessions and reconnect on web and packaged desktop. Run `npm run check` and record live-provider smoke tests separately.

**Exit** — Enable Chat by default for supported new sessions only. Existing sessions reopen in their original mode. Verify switching the default back without losing chat history, running terminals or pending work. Document provider limitations and recovery steps before tagging 1.0.

## Implementation boundaries

- **Session ownership.** Build on the [session model](01-adapter-and-event-model.md). A chat has a stable local ID linked to provider session IDs. The daemon owns each live conversation. Only one runtime may write to a provider session at a time. Opening a shell does not transfer ownership.
- **Live data.** Define shared commands and ordered events in `packages/shared`. Use the authenticated daemon connection. Reconcile live messages with indexed transcripts by stable IDs. On reconnect, recover from a cursor or snapshot. Treat an uncertain send as unresolved until verified.
- **Agent adapters.** Keep provider protocols in the daemon. The [worker commands](../apps/daemon/src/orchestration/providers.ts) include batch-specific permission and persistence settings. Keep those isolated. Use structured events for chat and keep terminal rendering in terminal mode.
- **Permissions.** Bind each action to a specific session, turn and request. Reject stale or duplicate decisions. Preserve phone access checks. Never infer consent from silence, a disconnect or lack of protocol support.
- **Migration.** Prefer additive storage changes. Keep old transcripts readable. Defer automatic conversion of live CLI sessions and automatic memory injection to separate decisions.

## First three pull requests

1. **Provider experiments** — Record the Phase 0 matrix, reproducible steps and sanitized event fixtures. Confirm the first provider and estimate the remaining work from the results.
2. **Chat lifecycle** — Add shared types, a daemon session controller and a fake provider. Test ordered replay, cancellation, duplicate submissions and stale approvals without credentials.
3. **First live preview** — Connect the selected provider to the opt-in Chat screen. Run the Phase 1 scenario in both clients and record remaining gaps.
