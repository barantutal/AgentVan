# 24 — Agent Review Agent

In local desktop and web Chat, a second agent can review file changes from a completed turn while the developer keeps working.

## What the developer sees

Open **Second opinion** in the composer. Select **Off** (default), **Review next turn** or **Auto-review this chat**. Choose a reviewer, model and optional reasoning effort, then confirm the disclosure. Effort options follow the selected model and reset when switching models or providers.

The disclosure identifies the CLI receiving the patches. Review input can include context, relative file names and full writes. Reviews may consume quota or incur charges. Antigravity and Gemini may store their own session records.

Keep the active choice visible beside the composer. For example, after Codex changes a retry handler and its test, Codex finishes normally. A separate card below that turn changes from **Claude is reviewing 2 files · Cancel** to the following illustrative result.

> **Claude Code · 1 finding · 2 files reviewed**
>
> **High · A cancelled upload can restart**
>
> `src/upload.ts` · patch 1 · line 42
>
> The catch block retries every error, including cancellation. Cancel an upload while the request is pending and the next timer starts another upload. Return early on cancellation and test that no second request is sent.
>
> **Show patch** · **Add to draft** · **Dismiss**

**Show patch** opens the reviewed excerpt and highlights the cited line. **Add to draft** appends selected findings as quoted feedback for verification, preserves existing text and leaves Send to the developer. Dismissal is local. A successful empty result reads **No issues found in the reviewed patches**. Never show a merge approval or mark a finding fixed just because another turn ran.

## Scope

- Codex, Claude Code and Antigravity can each be reviewed by either of the other two or by Gemini. Gemini Chat cannot edit files. Each automatic review uses one independent reviewer. Manual reviews are separate and leave chat preferences unchanged.
- Limit automatic review to direct local Chat sends. Exclude terminal sessions, orchestration, remote and phone submissions, slash commands, queued messages and review-generated requests. A steering message belongs to its existing turn. Leave edit approvals, automatic permission review, memory review and handoff unchanged.
- **This turn only** reviews the applied patch sequence. Shell edits, subagent edits, external tools and changes made outside Chat may be missing. **Auto** starts with the same evidence. Only explicit permission allows it to switch to **Working tree** on size or file-count overflow. A skipped card offers a separately confirmed **Review working tree** action.
- Keep fixes user-directed. No automatic reply, write, commit, merge, blocking gate or loop between agents. A user-sent fix is a new turn and can receive its own review.

## From a completed edit to a finding

### 1. Capture the right evidence

In the [Codex adapter](../apps/daemon/src/adapters/codex/chat.ts), extend the existing `edited` event with optional item ID and normalized `ChatFileChange[]` evidence. Emit evidence only for a completed `fileChange` using the adapter's accepted or verified automatic patch. Reject discrepancies between accepted and completed data. A proposal, permission grant or failed tool call alone never counts. Keep the existing path tracking for other features.

For Claude Code and Antigravity, match successful tool results to their edit IDs. Use the reported snippet, write body or patch. Snippets without source coordinates have patch-relative anchors.

In [ChatService](../apps/daemon/src/chat/service.ts), collect evidence in memory for an opted-in live turn, keyed by chat, turn and item ID. Deduplicate repeated events. Preserve edit order and give each patch a stable ordinal. When the same file changes twice, ask for problems remaining after the last edit. Anchor findings to the specific patch revision. Capture no text when disabled.

Normalize paths relative to the chat directory. Reject escaping paths, unsafe names, moves, binary content, ambiguous formats and sensitive paths. Reuse the path and secret checks from [handoffGit](../apps/daemon/src/chat/handoffGit.ts) and [maskSecrets](../apps/daemon/src/summarizer.ts). Codex patches need their own parser because their headers can differ from Git exports. Scan context, additions and deletions. Reject the whole review on a secret match or invalid evidence and name the file in the skip reason. In program source, treat an unquoted expression or type after a credential-like name as code. Quoted literals, values inside a string and known key formats still match. Config, shell and prose files keep the strict check. Pattern checks can miss secrets, which is why sharing requires opt-in.

Enforce **20 files and 64 KiB of serialized input per turn** during collection. Discard the buffer on overflow. Show the selected fallback or the reason for skipping. Never silently truncate. Freeze the ordered input and its digest at successful completion. Assign line IDs locally so the model can cite a changed line even without absolute source coordinates.

[Project comparisons](../apps/daemon/src/chat/projectReview.ts) use the chat folder. Working tree captures the Git diff against HEAD and non-ignored untracked files. Current branch compares the merge base of the specified base branch with HEAD. Pull request reads a numbered GitHub PR through `gh` and checks revision IDs and diff counts. These comparisons stop above 128 files or 1 MiB of annotated input. Review up to 192 KiB per batch and validate findings against that batch. Only show a completed result after every batch succeeds. Retain up to five distinct findings by severity.

Working tree and branch reviews can request one round of related context per batch. The daemon screens up to three tracked source files totaling at most 64 KiB. The reviewer has no shell or direct project access. Custom instructions can focus any review and are saved with chat preferences when configured there.

### 2. Run one independent review

After `ChatService.finish` publishes a successful turn, enqueue a job without awaiting inference. Skip failed, stopped, recovered or empty turns. Do not trigger from `onSaved`, rendering or reconnects. Save the local submission origin and review choice at launch, then check revocation again before dispatch. Never trust a client-supplied origin, patch or filesystem path.

[main.ts](../apps/daemon/src/main.ts) registers a [review runner](../apps/daemon/src/chat/reviewRunner.ts) for each CLI. Capture the reviewer, model and effort at launch. Switching reviewers cancels outstanding work. Each review uses a separate working directory with the restrictions described in [SECURITY.md](../SECURITY.md#second-opinion-agent-review-agent). An unavailable reviewer leaves the author chat usable without sending patches to another provider.

Treat patch text as untrusted data. Ask for at most five distinct, actionable defects introduced by the changes, ordered by impact. Require a concrete trigger, consequence and suggested fix or test. Exclude style preferences, speculative concerns and claims that tests ran. Send no original prompt, transcript, author explanation, attachments, project root or environment dump.

| Proposed output | Daemon validation |
| --- | --- |
| `findings[]` | Required array, zero to five entries. Missing or malformed output fails the review. |
| `patchId`, `lineId` | Resolve both against the frozen input. Derive the display path and excerpt locally. |
| `severity` | `high` for serious data loss or broken core flows, `medium` for reproducible incorrect behavior, `low` for a limited edge case. |
| `title`, `impact`, `suggestion` | Bounded plain text. Check for secrets, reject unexpected fields and duplicate findings. Render without executable markup. |

### 3. Keep the review separate from chat state

- Define review types in [shared](../packages/shared/src/chat.ts). Add a daemon review service and a [SQLite migration](../apps/daemon/src/db.ts) for chat preferences and review records. Use a unique key on `(chatId, turnId, reviewer)` for automatic reviews and a request UUID for each manual action. Reserve the job before publishing the final turn so the first client refresh sees it. Dispatch only after publication and only if an atomic transition from queued to running succeeds. A duplicate event or browser tab cannot start a second call. A review storage error must never fail the author turn.
- Follow `queued → running → completed | failed | cancelled` with `skipped` for ineligible input. Start with one active call per daemon, a bounded queue of three and a timeout of 90 seconds for patches or five minutes for project comparisons. Cancel via `AbortSignal`. Ignore late results. On restart mark unfinished jobs interrupted without replay. Never retry automatically.
- Keep raw input in memory only. Persist scope, target, status, reason code, digest, reviewer, requested model and effort, duration, reported cost when available, coverage counts, validated findings and dismissal state. On success, retain only cited hunks in a bounded in-memory cache for up to 15 minutes. Release the full input on every terminal state. After eviction, disable **Show patch** and explain that the snapshot expired. Remove records and excerpts when the chat is deleted. Exclude patch text, findings and raw CLI errors from logs.
- Expose authenticated local read, manual review, preference, cancel and dismiss routes in [server.ts](../apps/daemon/src/server.ts). Bind actions to the matching chat and turn. Pass one-turn intent atomically with local create/send. Consume it once on an accepted send. Turning review off cancels outstanding jobs for that chat. Never inherit consent on fork or handoff.
- Render a separate card in [ChatView](../apps/web/src/components/ChatView.tsx) with [ChatDiff](../apps/web/src/components/ChatDiff.tsx) for excerpts. Fetch by chat on open and after turn completion, polling only while jobs are active. Keep historical cards attached to their original turns, label older results and never link an old line to a live file without verification. Keep results out of the author transcript, search index, mobile frames and memory prompts.

## Delivery and acceptance

| Step | Deliverable | Exit test |
| --- | --- | --- |
| 1. Evidence | Adapter fixtures, capture limits, path checks and line mapping. No model calls. | Replay approved, auto-applied, blocked, duplicate and repeated edits. An unrelated dirty file and an earlier turn never enter the turn-only payload. |
| 2. One turn | Local opt-in, isolated runner, validation, result card and draft action. | With a fake runner, show the upload regression at the right line. A clean fixture returns zero findings. Invalid output, unknown anchors, secrets and overflow never produce a clean result. |
| 3. Automatic mode | Per-chat consent, scheduling, persistence, cancellation and recovery. | Two tabs, reconnects and duplicate completion produce one call. A new send stays responsive. Off, stop, phone, queue, timeout, quota failure and restart all preserve the author's result. |
| 4. Pilot | Update the [guide](guide.md) and [security notes](../SECURITY.md). Run `npm run check` and a manual desktop and browser smoke test with synthetic code. | Compare seeded regressions and clean patches. Record misses, false positives, skipped coverage, latency and available cost locally. Verify that disabling review stops further calls. |

Compare patch-only reviews with project comparisons on the same changes. Track missing context, unrelated findings and additional calls.
