# 24 — Agent Review Agent

**Proposal for local desktop and web Chat.** Let a developer ask Claude Code for an independent second opinion on the patches Codex applied during a turn. The developer can keep working while the review runs. The first release aims to catch concrete regressions before the next commit.

## What the developer sees

In the Codex composer, open **Second opinion** and choose **Off** (default), **Review next turn** or **Auto-review this chat**. Show the selected Claude model and a short disclosure before enabling either review mode.

> Send applied patches, including context lines and relative file names, to Claude Code using your local CLI account. Each review can consume quota or incur charges. Claude receives no chat history and cannot edit your project.

Keep the active choice visible beside the composer. For example, after Codex changes a retry handler and its test, Codex finishes normally. A separate card below that turn changes from **Claude is reviewing 2 files · Cancel** to the following illustrative result.

> **Claude Code · 1 finding · 2 files reviewed**
>
> **High · A cancelled upload can restart**
>
> `src/upload.ts` · patch 1 · line 42
>
> The catch block retries every error, including cancellation. Cancel an upload while the request is pending and the next timer starts another upload. Return early on cancellation and test that no second request is sent.
>
> **Show patch** · **Add to Codex draft** · **Dismiss**

**Show patch** opens the reviewed excerpt and highlights the cited line. **Add to Codex draft** appends selected findings as quoted feedback for verification, preserves existing text and leaves Send to the developer. Dismissal is local. A successful empty result reads **No issues found in the reviewed patches**. Never show a merge approval or mark a finding fixed just because another turn ran.

## First release boundaries

- Start with Codex → Claude Code. Codex already identifies completed patch operations, and AgentVan already has a one-shot Claude runner. Keep the reviewer interface provider-neutral. Add Claude → Codex once Claude edits have equivalent evidence and the reverse runner passes the same isolation tests.
- Limit automatic review to direct local Chat sends. Exclude terminal sessions, orchestration, remote and phone submissions, slash commands, queued messages and review-generated requests. A steering message belongs to its existing turn. Leave edit approvals, automatic permission review, memory review and handoff unchanged.
- Review the applied patch sequence. Shell edits, external tools and changes made outside Codex may be missing. Say so on the card. Never fall back to sending the working tree. The [Changes panel data](../apps/daemon/src/chat/service.ts) combines current Git state with chat-wide file history and can include another person's work.
- Keep fixes user-directed. No automatic reply, write, commit, merge, blocking gate or loop between agents. A user-sent fix is a new turn and can receive its own review.

## From a completed edit to a finding

### 1. Capture the right evidence

In the [Codex adapter](../apps/daemon/src/adapters/codex/chat.ts), extend the existing `edited` event with optional item ID and normalized `ChatFileChange[]` evidence. Emit evidence only for a completed `fileChange` using the adapter's accepted or verified automatic patch. Reject discrepancies between accepted and completed data. A proposal, permission grant or failed tool call alone never counts. Keep the existing path tracking for other features.

In [ChatService](../apps/daemon/src/chat/service.ts), collect evidence in memory for an opted-in live turn, keyed by chat, turn and item ID. Deduplicate repeated events. Preserve edit order and give each patch a stable ordinal. When the same file changes twice, ask for problems remaining after the last edit. Anchor findings to the specific patch revision. Capture no text when disabled.

Normalize paths relative to the chat directory. Reject escaping paths, unsafe names, moves, binary content, ambiguous formats and sensitive paths. Reuse the path and secret checks from [handoffGit](../apps/daemon/src/chat/handoffGit.ts) and [maskSecrets](../apps/daemon/src/summarizer.ts). Codex patches need their own parser because their headers can differ from Git exports. Scan context, additions and deletions. Reject the whole review on a secret match or invalid evidence. Pattern checks can miss secrets, which is why sharing requires opt-in.

Start with **20 files and 64 KiB of serialized input per turn**. Enforce limits during collection, discard the buffer on overflow and explain why review was skipped. Never silently truncate. Freeze the ordered input and its digest at successful completion. Assign line IDs locally so the model can cite a changed line even without absolute source coordinates.

### 2. Run one independent review

After `ChatService.finish` publishes a successful turn, enqueue a job without awaiting inference. Skip failed, stopped, recovered or empty turns. Do not trigger from `onSaved`, rendering or reconnects. Save the local submission origin and review choice at launch, then check revocation again before dispatch. Never trust a client-supplied origin, patch or filesystem path.

Inject a dedicated [ClaudeCliRunner](../apps/daemon/src/summarizer.ts) from [main.ts](../apps/daemon/src/main.ts) with a neutral working directory, explicit model, empty tool list, strict MCP configuration, disabled slash commands and no session persistence. Use stdin for the patch payload. Bypass automatic provider fallback. If Claude is unavailable, show the reason and leave Codex usable.

Treat patch text as untrusted data. Ask for at most five distinct, actionable defects introduced by the changes, ordered by impact. Require a concrete trigger, consequence and suggested fix or test. Exclude style preferences, speculative concerns and claims that tests ran. Send no original prompt, transcript, author explanation, attachments, project root or environment dump.

| Proposed output | Daemon validation |
| --- | --- |
| `findings[]` | Required array, zero to five entries. Missing or malformed output fails the review. |
| `patchId`, `lineId` | Resolve both against the frozen input. Derive the display path and excerpt locally. |
| `severity` | `high` for serious data loss or broken core flows, `medium` for reproducible incorrect behavior, `low` for a limited edge case. |
| `title`, `impact`, `suggestion` | Bounded plain text. Check for secrets, reject unexpected fields and duplicate findings. Render without executable markup. |

### 3. Keep the review separate from chat state

- Define review types in [shared](../packages/shared/src/chat.ts). Add a daemon review service and a [SQLite migration](../apps/daemon/src/db.ts) for chat preferences and review records. Use a unique key on `(chatId, turnId, reviewer)`. Reserve the job before publishing the final turn so the first client refresh sees it. Dispatch only after publication and only if an atomic transition from queued to running succeeds. A duplicate event or browser tab cannot start a second call. A review storage error must never fail the author turn.
- Follow `queued → running → completed | failed | cancelled` with `skipped` for ineligible input. Start with one active call per daemon, a bounded queue of three and a 90-second execution timeout. Cancel via `AbortSignal`. Ignore late results. On restart mark unfinished jobs interrupted without replay. Never retry automatically.
- Keep raw input in memory only. Persist status, reason code, digest, requested model, duration, reported cost when available, coverage counts, validated findings and dismissal state. On success, retain only cited hunks in a bounded in-memory cache for up to 15 minutes. Release the full input on every terminal state. After eviction, disable **Show patch** and explain that the snapshot expired. Remove records and excerpts when the chat is deleted. Exclude patch text, findings and raw CLI errors from logs.
- Expose authenticated local read, preference, cancel and dismiss routes in [server.ts](../apps/daemon/src/server.ts). Bind actions to the matching chat and turn. Pass one-turn intent atomically with local create/send. Consume it once on an accepted send. Turning review off cancels outstanding jobs for that chat. Never inherit consent on fork or handoff.
- Render a separate card in [ChatView](../apps/web/src/components/ChatView.tsx) with [ChatDiff](../apps/web/src/components/ChatDiff.tsx) for excerpts. Fetch by chat on open and after turn completion, polling only while jobs are active. Keep historical cards attached to their original turns, label older results and never link an old line to a live file without verification. Keep results out of the author transcript, search index, mobile frames and memory prompts.

## Delivery and acceptance

| Step | Deliverable | Exit test |
| --- | --- | --- |
| 1. Evidence | Adapter fixtures, capture limits, path checks and line mapping. No model calls. | Replay approved, auto-applied, blocked, duplicate and repeated edits. An unrelated dirty file and an earlier turn never enter the payload. |
| 2. One turn | Local opt-in, isolated runner, validation, result card and draft action. | With a fake runner, show the upload regression at the right line. A clean fixture returns zero findings. Invalid output, unknown anchors, secrets and overflow never produce a clean result. |
| 3. Automatic mode | Per-chat consent, scheduling, persistence, cancellation and recovery. | Two tabs, reconnects and duplicate completion produce one call. A new send stays responsive. Off, stop, phone, queue, timeout, quota failure and restart all preserve the author's result. |
| 4. Pilot | Update the [guide](guide.md) and [security notes](../SECURITY.md). Run `npm run check` and a manual desktop and browser smoke test with synthetic code. | Compare seeded regressions and clean patches. Record misses, false positives, skipped coverage, latency and available cost locally. Verify that disabling review stops further calls. |

The pilot should answer two questions before expanding coverage. How often does patch-only review catch a defect worth fixing? How often does it miss necessary context? If context is the limiting factor, test an optional, previewable task summary before adding broader repository access.
