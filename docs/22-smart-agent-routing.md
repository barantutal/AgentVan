# 22 — Smart Agent Routing

**Proposal for desktop and web Chat.** Help someone decide which agent and model to use before the first send. Keep the current choice until the user accepts a suggestion. This document describes planned behavior.

## First use

A developer writes “Find the root cause of the intermittent test failure” in a new chat and clicks **Suggest agent** beside the model picker. In this example both installed agents have models that offer high reasoning effort. Claude Code has used 96% of its five-hour limit and Codex has used 35% of its five-hour limit and 62% of its weekly limit.

> **Codex · Model A · High**
>
> Debugging · This model offers high reasoning effort. The tightest reported limit is weekly, with 38% remaining.
>
> **Alternative** · Claude Code · Model B · High · 4% remaining until 15:30.
>
> **Apply** · **Keep current**

Model names and readings here are illustrative. Show real picker labels and local reset times. **Apply** updates only the draft selection. **Send** remains a separate action. If the current choice wins, show its rationale and an alternative without requiring the user to reapply it.

Start with plain, local, text-only new chats. Hide the action for existing chats, session continuations, seeded handoffs, attachments, slash commands and empty drafts. Leave terminal launch, mobile, remote machines and [orchestration](11-orchestration.md) unchanged. [Smart Agent Handoff](../apps/web/src/smartHandoff.ts) still handles a limit or depleted credits after a turn fails. A suggestion cannot reserve quota or guarantee a successful send.

## Inputs and ownership

Implement the first version in the web client shared by the desktop shell and browser. No new routing endpoint, database table, inference call or credentials are needed.

| Input | Existing source | How to use it |
| --- | --- | --- |
| Draft and selection | [ChatView](../apps/web/src/components/ChatView.tsx) and [new session defaults](../apps/web/src/newSession.ts) | Classify the current text in memory. Treat the selected pair as the preference, including manual changes. Never write launch defaults. |
| Installed Chat agents | `chatAgents` and [ChatAgent](../packages/shared/src/chat.ts) | Wait for discovery. Only include available Claude Code, Codex and Antigravity. Gemini CLI remains terminal-only. |
| Model choices | [chatModels.ts](../apps/web/src/chatModels.ts) and [AgentModelChoice](../packages/shared/src/index.ts) | Use `fetchAgentModels` per candidate. Match aliases with `findModelChoice`, deduplicate resolved IDs within each agent and keep the picker's accepted value. Lists can be cached or fallbacks. |
| Usage | [api.providerLimits](../apps/web/src/api.ts) → [daemon probe](../apps/daemon/src/chat/providerInfo.ts) → [window parser](../apps/daemon/src/chat/nativeCommands.ts) | Query installed Codex and Claude Code only. Readings describe provider windows. Never infer a per-model allowance, remaining tokens or credits from them. Antigravity has unknown usage. |

On explicit request, start lookups concurrently and reuse in-flight requests. Send only the agent identifier and required lookup action. Never include the prompt, project path, file contents or conversation in routing requests or logs. The existing CLI lookups may contact their providers. Keep results in draft memory only. Never probe on keystrokes.

Use a three-second UI budget. Show partial results when it expires, label missing data and offer **Refresh**. Ignore late responses from closed or superseded requests. Keep typing, manual selection and sending available throughout.

## Decision rules

Add a pure `rankChatRoutes(input, now)` in `apps/web/src/smartRouting.ts`. Pass the task class, available agents, catalogs, usage observations, current choice and compatible settings. Return the best pair per agent with effort, reason codes, limiting window and exclusions. Keep UI strings separate from ranking. The following thresholds are initial product choices to test.

### 1. Translate the task into a model preference

Use the shared `fold` helper and a small table of English and Turkish word or phrase matches. Prefer specific phrases over isolated words. Let the user correct the detected class in the suggestion panel without another lookup.

| Task | Example signals | Preferred advertised effort |
| --- | --- | --- |
| Investigation or design | Root cause, debug, architecture, complex refactor | High |
| Implementation or review | Implement, add tests, review a diff | Medium |
| Small edit | Typo, formatting, short summary | Low |
| Unclear or conflicting signals | General request, multiple distinct tasks | Preserve the current effort if supported, otherwise use default |

Effort support is a configurable heuristic. It makes no claim about provider quality, price or latency. Never infer capabilities from brand names or version numbers. Never enable the Codex priority tier as a side effect.

### 2. Filter candidates and compare limits

- Use non-legacy choices plus the current choice if still listed. Keep the CLI default (`model: ''`) eligible when selected or when no usable choices are listed. Only infer its effort options from an explicit `isDefault` entry. Do not fabricate a version or recommend an unlisted ID.
- Reject incompatible permission or tool combinations. Preserve read-only mode. Never silently broaden access, switch tool profiles or enable full access to make a route eligible. If switching agents cannot safely preserve the current settings, leave that switch to the manual picker.
- Stamp successful lookups locally at receipt. Ignore invalid windows, past resets and observations at least 60 seconds old. For each agent take the **highest** used percentage across valid windows. A weekly cap can bind even when the short window is nearly empty. Show which window limits the choice.
- **Available** is below 90% used. **Near limit** is 90% to below 100%. **Exhausted** is 100% in any active window and excludes every model for that agent. **Unknown** covers unsupported, empty, stale, timed-out and failed lookups. Never display unknown as zero usage.
- With no eligible agent, keep the picker unchanged. Explain exclusions and show the earliest useful retry time when known. For multiple exhausted windows on one agent, all must reset. Require a fresh lookup before treating that agent as available.

### 3. Rank and explain

Apply the following tie-breakers in order.

1. Prefer available over near-limit agents. Keep unknown agents as labeled alternatives behind both. If every eligible agent is unknown, compare model fit and explicitly say limits could not be checked.
2. Prefer a model offering the requested effort. Otherwise use its default effort. For an unclear task skip the effort preference.
3. Prefer the current pair, then the current agent, then a catalog default. Break remaining ties by more reported headroom, then stable agent and model IDs. Do not let response order decide.

Show the winner and at most one different-agent alternative. Explain the deciding facts, including any exhausted current agent. For an unclear task with no usable quota signal, keep an eligible current choice.

For example, suppose two models on the same agent have identical quota readings. Model A offers medium and high effort, while Model B offers low and medium. A root-cause investigation favors A. A typo fix favors B. A request to add tests keeps whichever of the two is already selected.

Invalidate the preview on draft, project, availability, model, permission or tool changes. Expire it at the first relevant reset or freshness deadline. On **Apply**, recheck eligibility and the request revision. Reuse the picker transition, effort validation and target project preference checks in ChatView. Guard against the current agent switch resetting tools or loading a more permissive project default. If verification fails, preserve the draft and offer refresh. Normal [daemon validation](../apps/daemon/src/chat/service.ts) remains authoritative at send time.

## Delivery and acceptance

| PR | Scope | Evidence required before merge |
| --- | --- | --- |
| 1. Policy | Pure classifier and ranking functions with synthetic catalogs and a fixed clock in `apps/web/tests/smartRouting.test.mjs` | English and Turkish cases, ambiguous prompts, alias and legacy handling, empty catalogs, unsupported effort, stable ties and incompatible settings. Changing only the task can change the winning model. |
| 2. Data | An on-demand hook around existing model and limit helpers with a request revision, timeout and expiry | Mock partial failure, missing Antigravity data, expired resets, 89.9/90/100% boundaries, a full weekly window with 5% short-term use, and all agents exhausted. Verify request payloads and no probes while typing. |
| 3. Composer | Accessible suggestion panel, task override, reasons, refresh, apply and dismissal. Update the user guide when shipped. | Keyboard and focus checks, manual override, stale results, target project defaults, read-only preservation and unchanged text. Verify no chat creation before Send and no changes to handoff or continuation flows. |

Run `npm run check` for each implementation PR. Before release, replay the opening example with mocked providers, then reverse the two usage readings and confirm the recommendation changes. Repeat with usage unavailable and confirm the uncertainty is visible. Compare task suggestions against a small reviewed set of synthetic prompts before tuning the rules. No automatic routing or collection of real prompts is required.
