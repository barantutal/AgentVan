# 23 — Provider quota ring

**Proposal for desktop and web.** Place one ring immediately above the **Keyboard shortcuts** (?) button in the left rail. Opening it teaches the three positions. After that, a glance at the closed ring should answer “Which provider is running low?” The ring reports the lowest remaining percentage among the limits each local CLI can report. Session token counts, context size, daily spend and credits cannot tell us that percentage.

![Rail button and expanded popover with Codex above, Antigravity on the lower right and Claude on the lower left](assets/provider-quota-ring.svg)

*Illustrative values. Codex has 68% left in its weekly window. One Antigravity model group has 24% left for five hours. Claude has 6% left until 15:20. The user can see which window or group drove each color without opening a chat.*

## One visual rule

Use the same SVG component and clockwise slot table at both sizes. Start at 12 o’clock and measure clockwise. Leave a narrow gap at each boundary so identical colors remain distinguishable. Keep arc lengths fixed even at 0% and 100%. Never rotate, sort, hide or redistribute slots when a CLI is missing.

| Slot | Center | Provider key | Label |
| --- | --- | --- | --- |
| Top | 12 o’clock | `codex` | Codex |
| Lower right | 4 o’clock | `antigravity` | Antigravity |
| Lower left | 8 o’clock | `claude-code` | Claude |

Each slot spans 120° including its gap. Use a 22 px ring with a 3 px stroke inside the existing 40 px button and a roughly 116 px ring in the popover. Use the [shell color tokens](../apps/web/src/index.css). Proposed starting thresholds use the remaining value before display rounding.

| Remaining | Arc | Text equivalent |
| --- | --- | --- |
| Above 30% | Green (`--done`) | Available |
| Above 10% through 30% | Orange (`--attention`) | Low |
| 0% through 10% | Red (`--error`) | Critical, or “Limit reached” at exactly 0% |
| No current reading | Gray (`--faint`) | Checking, unavailable, stale or offline, with reason |

Show the same summary on hover and keyboard focus, for example “Codex 68% left · Antigravity 24% left · Claude 6% left”. Hover never starts a lookup. Use labels and numbers in the popover and an accessible button name with each provider’s state. Mark the SVG decorative. Avoid announcing every background update.

## Interaction

- In [Sidebar.tsx](../apps/web/src/components/Sidebar.tsx), insert `ProviderQuotaButton` inside `Rail` between `RailSleepIndicator` and the help button. Keep it available with the sidebar collapsed. It opens an overlay without changing the selected view or chat. Keep the bottom controls reachable on short screens, including when Machines and the sleep indicator are visible.
- Open on click, Enter or Space. Anchor to the right, constrain to the viewport and allow internal scrolling. Follow [Dropdown](../apps/web/src/components/Dropdown.tsx) for native `popover="auto"` behavior. Use a labelled non-modal dialog with `aria-expanded` and `aria-controls`. Focus **Refresh** when opened by keyboard. Escape restores trigger focus. Outside click and a second click dismiss it.
- Position each provider’s name and **% left** next to its own arc. Below, show the limiting window, model group if applicable and next reset in local time, including the day when needed. **All limits** expands the full breakdown with remaining percentages, resets and check times. At narrow widths keep the ring orientation and use position-labelled rows below it.
- Label the source **This computer** even while viewing a remote chat. Explain that the provider CLIs may contact their services. Show a shared check time only for a single successful refresh cycle. For mixed results show times and errors per provider. **Refresh** rechecks installed providers independently.

## Data and calculation

| Provider | Existing behavior | Planned work |
| --- | --- | --- |
| Codex | [Provider probe](../apps/daemon/src/chat/providerInfo.ts) reads `account/rateLimits/read`. [Parser](../apps/daemon/src/chat/nativeCommands.ts) handles primary and secondary windows. | Reuse [api.providerLimits](../apps/web/src/api.ts) and [UsageWindow](../packages/shared/src/index.ts). |
| Claude Code | The same probe uses `get_usage` with five-hour and seven-day limits, plus any model-scoped weekly limits it reports (such as **Fable**). | Reuse the same path. Preserve the existing [Chat usage command](../apps/web/src/components/ProviderCommands.tsx) and its “used” labels. |
| Antigravity | The [server](../apps/daemon/src/server.ts) currently accepts only the first two agents for this lookup. Local `agy` 1.6.4 exposes `agy usage --json`. | Add a usage-only branch. Parse `command.data.groups[].buckets[]` inside the Antigravity adapter. Retain a bounded group label, `window`, `remaining_fraction` and optional `reset_time`. Ignore the envelope’s `usage.total_tokens`. |

The local Antigravity sample included multiple model groups, `5h` and `weekly` windows, and a bucket without a reset time. Treat this as a version-specific observation. Test older or incompatible CLIs with a gray fallback. Never parse terminal text or map a generic quota error to 0%.

1. Normalize each reported limit to `{ group?, minutes, remainingPct, resetsAt? }` in a separate view model. Keep existing shared phone and Chat payloads compatible. For Codex and Claude use `100 - used`. For Antigravity multiply the fraction by 100, map known durations to minutes and parse ISO resets to epoch milliseconds. Accept an absent reset as “Reset unknown” only for a valid Antigravity bucket.
2. Reject non-finite or out-of-range numbers, malformed dates, unknown durations and windows whose reset is at or before now. Never silently replace missing values with zero. Mark partial coverage when some reported groups cannot be read.
3. Choose the **minimum** remaining percentage across valid windows and groups. Break ties by shorter duration then stable group label. Example — 82% left for five hours and 6% left for the week gives a red 6% weekly reading. For Antigravity, prefer the **Gemini** model group(s) when present so third-party pools (such as Claude and GPT models) do not override Antigravity's primary Gemini arc, falling back to all groups if no Gemini group is reported. For Claude, a model-scoped weekly limit (such as Fable) is listed in **All limits** and in the Chat usage command, but the account-wide windows drive the arc while any is active. Smart routing ignores model-scoped limits. Name the limiting group and show all groups in **All limits**. Never imply all models are blocked.
4. Format to whole percentages where possible, keeping enough precision at boundaries to explain the color. Show “<1% left” for a positive remainder below 1%. Never infer a refill from the clock. When a window resets, drop it and recompute from the others while fetching a new reading.

## Keeping the closed ring useful

- Once the daemon is connected, the document is visible and `chatAgents` discovery has completed, fetch installed providers concurrently. Render each response as it arrives. Distinguish a missing CLI, unsupported version, empty result and failed lookup where the source permits. Keep the other arcs usable on failure.
- Start with a five-minute refresh interval while visible, including with the popover closed. Recheck on opening or returning to the foreground if the observation is at least one minute old. Schedule the earliest known reset separately. Coalesce concurrent triggers per provider and rate-limit repeated reset and manual retries. Back off on failures. Avoid probes on keystrokes, tab changes and component rerenders.
- Keep readings in memory, timestamped at successful receipt. A failed refresh can retain an unexpired reading with a visible warning and its original timestamp. At ten minutes turn it gray, including when the reset is unknown. On disconnect clear the readings and stop timers. Re-evaluate expiry on wake before showing colors. Ignore superseded responses after reconnect or provider changes.
- Each lookup can start a CLI. Measure startup cost, process cleanup and request frequency with several windows before shipping. Share in-flight work across clients in the daemon. If periodic probes prove expensive, favor a longer visible interval with explicit refresh and adjust the stale cutoff accordingly.

## Implementation sequence

1. **Daemon and contract.** Wire `detectedAntigravity.bin` in [main.ts](../apps/daemon/src/main.ts). Extend `POST /api/chat-provider-info` for `{ action: 'usage', agent: 'antigravity' }` only. Dispatch before the existing Codex/Claude split. Never route Antigravity to Claude’s control protocol or change command discovery. Return a typed list of normalized group limits through a dedicated API helper. Use fixed arguments, no shell, a neutral working directory, time and output bounds, process cleanup and the existing concurrency guard. Preserve authentication and no-store headers. Never send a prompt, project path or conversation. Discard raw CLI output, identifiers, account details and diagnostics.
2. **Model and refresh.** Add `apps/web/src/providerQuota.ts` for normalization, expiry, limiting selection, formatting and color boundaries. Keep scheduling and connection lifecycle in `useProviderQuota.ts`. Exercise both with synthetic responses and a controlled clock.
3. **Rail and popover.** Add `ProviderQuotaRing.tsx` and `ProviderQuotaButton.tsx` under `apps/web/src/components/`. Drive both sizes and the accessible summary from the same snapshot. Leave mobile, OS menu bar, remote hosts, routing, handoff and automatic provider selection unchanged.
4. **Verify and document.** Run `npm run check` after implementation. Add usage instructions to the guide once shipped. Record the tested CLI versions and source limitations without committing personal readings.

## Acceptance checks

- [x] Synthetic daemon tests cover valid multi-group JSON, missing resets, empty output, invalid fractions, unsupported flags, timeouts and disallowed Antigravity command lookups. Existing Codex and Claude responses still pass.
- [x] Web tests cover 0%, 0.5%, 10%, just above 10%, 30%, just above 30%, 100%, tied windows, expired limits, partial results and all-gray states.
- [x] Clock tests verify one lookup per provider per cycle, no hidden or disconnected polling, stale expiry, reset handling, out-of-order results and no duplicate calls on rapid reopen.
- [ ] In browser and desktop, check both themes, keyboard and screen reader output, narrow and short windows, collapsed sidebar and no layout shift. The small and large rings always agree.
- [ ] Show the example once, close it, then change which provider is red. A tester can identify that provider from the small ring and reopen it to explain the percentage and reset.

## Tested CLI versions and source limitations

- **Antigravity (`agy` 1.6.4):** Verified `agy usage --json` schema (`command.name === "usage"`, `command.data.groups[].buckets[]` with `window`, `remaining_fraction`, optional `reset_time`). Older or incompatible `agy` versions that reject `--json` or emit non-JSON output fall back to gray.
- **Codex (`codex-cli` 0.178.0) and Claude Code:** Reuses the existing daemon `providerInfo` usage probes (`account/rateLimits/read` and `get_usage`). Readings reflect local CLI accounts on this computer only and require the CLI to be installed and signed in.
