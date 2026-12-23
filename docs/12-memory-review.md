# 12 — Review pending memories with an agent

Open **Memory → Review with agent** from the overview or a filtered inbox. Select projects or expand a project to choose proposals. Global memory starts unchecked. Choose a local Codex or Claude Code CLI, its model and optional effort. The account must be ready, with explicit permission for paid or unverified billing. A run never switches CLIs.

- **Preview decisions** is the default. Inspect the reasons and evidence, compare edited text, uncheck any unwanted changes, then apply the rest without calling the model again.
- **Review and apply** applies eligible decisions as each batch completes. The approval setting for future proposals stays unchanged. The panel can be closed while the daemon runs.
- **Stop review** cancels the current call. Completed batches remain available in the history selector. **Retry remaining** opens a fresh selection for failed and unprocessed items.
- **Open proposal** takes you to the usual manual controls. **Undo** restores one proposal. **Undo run** restores all unchanged results, including dismissed proposals.

## Decisions

| Outcome | When to use it | Effect |
| --- | --- | --- |
| Approve | Durable, actionable information supported by the user's words | Activate the proposal. |
| Edit and approve | A supported rule contains a temporary detail, unnecessary repetition or an obsolete path | Change the description and body together, preserving name, type, scope and provenance. |
| Dismiss | An existing memory covers the same fact, the proposal restates the code, or an instruction was for one task | Remove the proposal and retain a recoverable copy in local review history. |
| Needs you | Uncertain evidence, conflicting rules, global behavioral rules, changes to existing feedback rules, or archive requests | Leave the proposal pending. |

For example, “Keep the old export format because a customer imports it nightly. This week edit export-v1.ts.” can become a lasting compatibility rule with the customer dependency as its rationale. The weekly task and file path are temporary. Conversely, a codebase full of unit tests is weak evidence against a user's request for integration tests in future work.

[MemoryStore.propose](../apps/daemon/src/memory-store.ts) blocks previously rejected names and the [extractor](../apps/daemon/src/extractor.ts) treats rejections as negative examples. The agent cannot issue a permanent **Reject**. A dismissal leaves the name available for future proposals.

## Evidence and privacy

The daemon resolves the selected IDs and snapshots their contents and same-name active records. It sends separate requests per scope in batches of up to ten proposals, with a text budget. [Evidence retrieval](../apps/daemon/src/review-evidence.ts) includes:

- A short excerpt from an originating user message or Assistant → User Q&A exchange. The reader checks a stored quote first, pairs short user answers (such as "yes" or "var") with the preceding assistant question, and falls back to searching indexed chat history (scoped to the same project for project proposals). Global review omits code excerpts and project-scoped records.
- Up to two related active project or global records.
- Matching lines from the selected checkout's committed Git tree, including revision, paths and line numbers. The search covers common source extensions and Markdown. Local edits and untracked files are excluded. Select **Without code excerpts** to omit this step.

The selected CLI may send this data to its provider. Recognized secret patterns are masked, which cannot guarantee removal of every sensitive detail. Exclude confidential projects or review them manually. The reviewer runs from a temporary directory with private stdin, restricted tool settings and session persistence disabled. See [CLI options](../apps/daemon/src/orchestration/providers.ts).

## Write and recovery rules

[MemoryReviews](../apps/daemon/src/memory-review.ts) allows one running review at a time. The model supplies decisions, short reasons, evidence keys and optional edits. Unknown or repeated IDs invalidate the batch. Missing decisions, invalid edits or invalid evidence keys fail the affected item. The daemon checks the presence and source of cited evidence. Meaning and intent still require model judgment.

Activation requires a user citation (which may be a direct user message or an Assistant → User Q&A confirmation). Archives, global behavioral rules (`feedback` / `project`), memory type changes, and edits to existing `feedback` rule bodies require manual approval; factual updates (`user` / `reference` / `project` of the same type), global `user` / `reference` facts, and dismissals are eligible for automatic apply. Exact duplicate creates within a run can be dismissed only after the matching copy becomes active. Use preview to inspect uncertain decisions.

Before applying, the daemon rechecks user evidence and Git revision. Inside the store's serialized write queue it compares the original inbox file, active target and related records. A changed record is skipped. Undo checks the resulting files and protects later edits and dependent dismissals. Each write batch attempts a local Git commit limited to affected files.

The daemon keeps private JSON journals in `$AGENTVAN_HOME/memory-reviews/` (default `~/.agentvan/memory-reviews/`), outside searchable memory. They contain original record text, related records, evidence excerpts, decisions and before/after versions for undo. They persist across restarts. Treat this directory as sensitive. Deleting a journal with the daemon stopped removes that run's history and undo capability. Restart reconciles interrupted writes against disk and flags ambiguous cases for inspection. Scheduled reviews and automatic processing of future arrivals are outside this version.
