# 14 — Live chat experiments

**Phase 0 passed · 2026-12-20** · [AgentVan 1.0 roadmap](13-agentvan-1.md)

Start the preview with **Claude Code**. It passed the complete scenario first. Codex also passed after the probe handled questions embedded in messages. Both can run behind the local daemon with a separate process per conversation and no new network listener. These results cover the tested installations on macOS with Node 22.22.0.

## Observations

| Check | Claude Code 2.1.353 | Codex CLI 0.178.0 |
| --- | --- | --- |
| Account used | Existing Claude.ai login | Existing ChatGPT login, OpenAI provider |
| Live text | `stream_event` text delta | `item/agentMessage/delta` |
| Two linked turns | Recalled a random marker without tools | Same |
| Tool activity | Assistant tool-use blocks | File change item started |
| Refuse a proposed edit | Denied `Edit` via `can_use_tool` | Declined `item/fileChange/requestApproval` |
| File after denial | Original contents preserved | Original contents preserved |
| Stop during output | Interrupt acknowledgment and error result | Interrupt acknowledgment and interrupted turn |
| Force process loss during a new reply | Fresh process resumed the same session and recalled the marker | Fresh process resumed the same thread and recalled the marker |
| Multiple choice | Answered `AskUserQuestion` with updated input | Answered an async question with `turn/steer` |

The marker was present only in the first prompt. Recovery proves that earlier context survived. The test makes no guarantee about recovery of partial text, pending approvals or in-flight edits. A lost provider process should leave an interrupted turn with an explicit recovery action. A browser disconnect should leave the daemon process running.

## Transport decisions

- **Claude Code** — Keep a bidirectional [CLI stream](https://code.claude.com/docs/en/cli-reference) open with input and output set to `stream-json`, partial messages enabled and permission prompts routed over stdio. Use a dedicated session ID and explicit resume. A one-shot invocation would require rebuilding the conversation after each turn. Treat the control envelope as version-sensitive. Tie an error result to a stop only when the local interrupt has been acknowledged. Evaluate the [Agent SDK](https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode) if the CLI control format changes.
- **Codex** — Use [App Server](https://developers.openai.com/codex/app-server/) over stdio. Check the returned policy, account, sandbox and reviewer before sending a prompt. Use the thread, turn and request IDs for routing. Keep `exec --json` for batch work. The installed CLI can describe its protocol with `codex app-server generate-ts --out <temporary-directory>`.
- **Questions** — The first Codex run waited 90 seconds for a standalone request. The question was part of a completed agent message. Sending the selection with the active `expectedTurnId` produced an acknowledgment and the correct answer. Text deltas can occur before or after the question. The separate `item/tool/requestUserInput` path remains unverified live.

## Reproduce

From the repository root, run the fixture tests without credentials.

```sh
node --test scripts/chat-probe/transports.test.mjs
```

The following commands use the signed-in accounts, consume provider quota and leave provider-managed session history. The probe creates and removes a temporary project for each run. Use a trusted local CLI configuration. Account detection does not guarantee a particular billing arrangement.

```sh
node scripts/chat-probe/run.mjs claude --live
node scripts/chat-probe/run.mjs codex --live
```

Inspect `core` and `question` separately. The [probe](../scripts/chat-probe/run.mjs) prints event labels and versions. Compare the sanitized [Claude](../scripts/chat-probe/fixtures/claude.json) and [Codex](../scripts/chat-probe/fixtures/codex.json) traces. Consecutive duplicates and repeated text deltas are collapsed. The [transport code](../scripts/chat-probe/transports.mjs) contains the exact options and test-only answers. Keep automated decisions out of the production adapter.

## Phase 1 scope

Budget roughly **5–8 engineering days** for the first preview. Allow 1–2 for shared commands, replay and fake-provider tests, 2–3 for the Claude adapter and daemon, and 2–3 for the composer, timeline and web/Electron checks. Revisit the estimate after testing transcript reconciliation with the real index.

Before enabling writes, verify a fresh explicit approval against a disposable file, duplicate and expired decisions, and recovery during an outstanding request. Also verify browser reload, terminal coexistence, history deduplication and local memory integration. This probe used restricted tools and disabled customizations. It exercised neither a full AgentVan daemon restart nor the packaged desktop client.
