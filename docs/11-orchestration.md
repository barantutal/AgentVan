# Orchestrator mode

Open **Orchestrator** from the left rail or **New session → Open Orchestrator**. Choose a Git repository on a named branch, describe the change, pick the lead CLI and model, and review the resource limits. The default concurrency ceiling is **2** tasks: for a small fix or tightly coupled sequential change, the planner assigns **1** task to itself; for genuinely independent modules with disjoint file ownership, it runs up to **2** workers in parallel. Each worker executes in an isolated Git worktree and receives its assignment, acceptance criteria, dependency handoffs, and any direct user guidance. Earlier accepted runs from the same repository provide timing, rework, and usage context to the planner.

## Accounts, streaming and telemetry

| CLI | Model & auth evidence | Headless streaming & billing |
| --- | --- | --- |
| Codex | Local model cache (`models_cache.json`) and `codex login status` | Streams JSONL events (`codex exec --json`); reports token counts, cost unreported, quota unknown. |
| Claude Code | Native CLI (`~/.local/bin/claude`), `auth status --json` and control-protocol model list | Streams NDJSON (`--output-format stream-json --verbose`); reports input/output/cached tokens and per-turn USD spend (API-equivalent on subscriptions). |
| Gemini CLI | AgentVan Gemini API key or local Gemini CLI Google login (`~/.gemini/oauth_creds.json`) | Streams NDJSON (`--output-format stream-json`); reports token stats, cost unreported, quota unknown. |
| Antigravity | Account models from `agy models`, resolving family + effort slugs automatically | Streams NDJSON (`--output-format stream-json` inside `--sandbox`); reports token usage, cost unreported, unverified billing requires paid permission. |

The live board displays **Actual Token Data**, **Provider-Reported Cost**, and **Quota Status** in three separate panels so missing provider telemetry is never fabricated or conflated:
- Tokens show actual `input / output / cached / total` counts where emitted and explicitly note turns with unknown tokens.
- Provider-reported cost separates paid API spend (tracked against the run's **Paid spend limit ($)**) from subscription API-equivalent estimates, and flags unreported-cost turns. An optional **Token ceiling** protects runs using CLIs that do not report USD cost.
- Remaining account quota is shown as **Quota: Unknown** until a provider returns a rate/usage limit error, at which point its pool is marked **Exhausted** and pending work reroutes within the approved pool (promoting a surviving approved CLI if the leader's own pool was exhausted).

## Gmail, Google Calendar and Slack

1. In **Settings → Integrations → Connected accounts**, select a service. For Gmail or Google Calendar, enable the corresponding API in your Google Cloud project and enter the client ID and secret from a **Desktop app** OAuth client. If your consent screen is in testing, include your Google account as a test user. [Google Desktop OAuth setup](https://developers.google.com/identity/protocols/oauth2/native-app)
2. For Slack, create a Slack app, enable **PKCE** under **OAuth & Permissions**, and add `search:read` under **User Token Scopes**. Register the redirect URL shown in AgentVan (`http://localhost:4777/integrations/callback/slack` on the default port), then enter the Slack app’s client ID in AgentVan. [Slack PKCE setup](https://docs.slack.dev/authentication/using-pkce/) · [Slack message search scope](https://docs.slack.dev/reference/methods/search.messages/)
3. Select **Connect account**, follow the authorization link in your browser, then return to AgentVan. Repeat for each identity or service you want to use. These connections use existing Google and Slack identities.
4. In **Orchestrator → Connected accounts**, check the accounts each agent may use and generate the plan. Assignments apply to that run and can be edited while it is paused, awaiting repair, or awaiting review.

The daemon encrypts credentials locally and refreshes access on demand when the provider issues refresh tokens. Assigning an account lets the agent request read-only results relevant to the run. **Disconnect** deletes the local credentials and stops new reads from existing assignments. [Google Workspace API data policy](https://developers.google.com/workspace/workspace-api-user-data-developer-policy)

## Live board, direct steering, repair loop and limits

1. **Live Agent Board:** Each card (for the Leader and every worker task) streams its current step, recent step log, latest output, live elapsed time, retry/rework counters, and any decision it is waiting on. Runs awaiting human input appear in the sidebar with an attention badge.
2. **Direct agent steering (`Steer agent`):** Send targeted instructions to the leader or any individual worker at any point:
   - On a **running** worker, *Interrupt & apply now* stops only that worker's subprocess (leaving parallel workers undisturbed), preserves its uncommitted worktree progress, and restarts the task immediately with your guidance. *Queue for next turn* stores the guidance without interrupting.
   - On a **completed** writable task during review or pause, *Rework task now* re-opens that task on the integrated tree within its approved `owns` paths and re-verifies.
3. **Post-test-failure repair loop:** When an acceptance command fails on the integrated worktree, the leader diagnoses the failure output in read-only triage and proposes which **existing task** should perform the fix (`phase: repair`). Confirming **Start repair in approved scope** runs only the selected task(s) on the integrated tree while strictly enforcing their originally approved `owns` file boundaries, then re-runs all acceptance checks and returns directly to delivery review (`phase: review`) once green. If a fix requires files outside every task's approved scope, the leader flags `outOfScope` so you can replan explicitly.
4. **Resource limits and completion metrics:** Alongside concurrent agents (`1–8`), each run enforces a **per-task duration limit** (default `10 min`), **max retries / repairs** (default `2`), **paid spend limit ($)** (default `$2.00` when paid billing is enabled), and an optional **token ceiling**. Completed runs persist frozen **elapsed time**, **active execution time**, **human wait time**, **failed checks**, **reworks**, and **delivery reviews**.
5. **Local delivery:** Inspect the combined diff and passing test evidence, then click **Approve local delivery** to apply the reviewed patch to the target working tree. If the target branch advanced in the meantime, AgentVan re-integrates and re-runs acceptance checks before applying.

## Comparing throughput, cost and quality

Use `npx tsx scripts/verify-clis.ts` to verify live planning, streaming, cancellation, quota rerouting, steering, and post-failure repair across installed CLIs, and `npx tsx scripts/benchmark-orchestration.ts` to compare Single CLI against Orchestrator (`parallel = 1` vs `parallel = 2`) on clean checkouts with identical independent acceptance checks:

| Task class (measured on Claude Code Sonnet) | Single CLI | Orchestrator (`parallel = 1`) | Orchestrator (`parallel = 2`) | Sizing takeaway |
| --- | --- | --- | --- | --- |
| Small single-file fix | `17.3s` · `37.4k` tok (`$0.0387`) | `35.6s` (`1` task) · `70.1k` tok (`$0.0803`) | `32.8s` (`1` task) · `58.3k` tok (`$0.0720`) | Single CLI is fastest; inside Orchestrator, planner assigns `1` task. |
| Two independent modules | `24.5s` · `31.8k` tok (`$0.0602`) | `54.1s` (`38.7s` worker, `2` tasks) · `93.5k` tok (`$0.1231`) | `41.7s` (`26.4s` worker, `2` tasks) · `92.8k` tok (`$0.1300`) | `parallel = 2` cuts worker wall time by ~32% (`38.7s → 26.4s`) at comparable token spend. |
| Dependent cross-module change | `23.5s` · `39.9k` tok (`$0.0556`) | `44.5s` (`1` task) · `64.2k` tok (`$0.0962`) | `43.3s` (`1` task) · `64.5k` tok (`$0.0982`) | Sequential coupling gains nothing from extra concurrency; `1` task avoids handoff overhead. |

Keep the default concurrency ceiling at `2` with decomposability-aware planning (`1` agent for localized or sequential edits, `2` parallel agents when file ownership is disjoint), increasing concurrency further only when tasks split into three or more independent modules.
