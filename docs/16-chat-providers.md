# 16 — Claude Code and Codex in Chat Preview

**Phase 2 · 2026-12-21** · [AgentVan 1.0 roadmap](13-agentvan-1.md)

Select an installed agent and a model when starting a chat. The daemon binds that chat to one provider. A missing agent, expired login or unavailable thread never switches the chat to another provider. The original terminal workspace remains available.

| Capability | Claude Code 2.1.353 | Codex CLI 0.178.0 |
| --- | --- | --- |
| Transport | Bidirectional CLI streaming JSON | [App Server](https://developers.openai.com/codex/app-server/) over stdio |
| Identity | Local chat UUID also identifies the Claude session | Separate local chat UUID and native thread ID |
| Login | Local Claude Code login | ChatGPT login with OpenAI as the model provider |
| Model choices | Claude aliases | Local Codex model cache, CLI default if unavailable |
| Project inspection | Read, Glob, Grep | Commands in the read-only sandbox |
| File decisions | Edit and Write previews | One-time approval for a displayed patch, including all affected files |
| Questions | Single-choice tool input | Single-choice server request or a question embedded in an agent message |

## Ownership and recovery

The [controller](../apps/daemon/src/chat/service.ts) stores the Codex thread ID before submitting the first prompt. Existing Claude chats default to their original agent and session ID. The terminal launcher checks both identifiers to prevent a second AgentVan writer. The native index remains the source for History. Codex can record a choice as another user message when the answer is sent through `turn/steer`.

On reconnect, the client replaces its view with a snapshot. A second tab can observe a pending decision. The first valid response consumes it. Approval requires the local chat, turn and request IDs to match. The [Codex adapter](../apps/daemon/src/adapters/codex/chat.ts) also checks the native thread, turn and patch item. Changed patches, directory grants and command escalations cannot be approved through this UI. The adapter verifies manual review, a read-only sandbox and disabled sandbox network access before sending prompts.

Questions and approvals appear at the top of **Chats**. Attention notifications follow the existing settings. Clicking a panel notification opens the local chat. Native fallback delivery depends on the desktop environment. A timeout, stop or daemon restart invalidates the outstanding decision. Check the working tree before resuming with a new prompt. If the provider never created a thread or cannot restore it, start a new chat. An interrupted turn may lose partial text since its last checkpoint.

## Verification

Run `npm run check` for the [protocol](../apps/daemon/src/adapters/codex/chat.test.ts), [controller](../apps/daemon/src/chat/service.test.ts) and [notification](../apps/daemon/src/notifier.test.ts) tests alongside the existing suite. Run the [live preview checks](15-chat-preview.md#verification) on disposable projects with both providers. Live checks consume quota.

- Keep Claude and Codex active in separate folders. Verify each file and chat independently.
- Open an approval in two tabs. Deny it in one, then submit the old approval from the other. Expect a conflict and unchanged contents.
- Restart the test daemon with both file decisions pending. Verify both chats are interrupted, stale requests fail, and no edits or messages replay. Send an explicit follow-up to each chat and verify recall of the original marker.

The live runs covered macOS Chrome and development Electron. The Codex asynchronous question path was exercised live. The separate blocking question path and notification routing have automated coverage. Packaged builds, Linux and phone controls were outside these checks.
