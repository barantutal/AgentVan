# 07 — Resume warning

Status: implemented and verified · 2026-11-17; compact suggestion (section 5) implemented, not tried in the UI · 2026-11-18; compact option in the terminal warning (U9) implemented, not tried in the UI · 2026-11-19 · Parent document: [PLAN.md](../PLAN.md) · Previous: [06 — Load profiles](06-lean-profile.md)

A long session's context is re-read on every message. If the session stays idle for more than an hour, the prompt cache expires and the next message forces the entire context to be rewritten; that is far more expensive than reading it. The warning makes this cost visible before the message is sent and suggests a cheaper path.

## 1. Measurements

Six sessions idle for varying durations were resumed without sending a prompt, and the fields Claude Code reports in its session-start hook were read (2.1.326):

| Idle time | Our context count | Claude Code's count | Cache expired |
|---|---|---|---|
| 12 minutes | 16,811 | 16,872 | No |
| 12 minutes | 26,367 | 26,614 | No |
| 55 minutes | 58,821 | 58,914 | No |
| 99 minutes | 56,793 | 56,873 | Yes |
| 133 minutes | 56,061 | 56,104 | Yes |
| 133 minutes | 44,471 | 44,708 | Yes |

- The context count shown by the panel (total input of the last model call in the transcript) matches Claude Code's own count within 1 percent. No separate data source is needed for the warning.
- The cache is valid at 55 minutes and expired at 99 minutes. The threshold was set at one hour.
- Claude Code estimates the rewrite cost at twice the input price ($0.0114 for 56,873 tokens on Haiku).

## 2. Decisions

| # | Decision | Rationale |
|---|---|---|
| U1 | **The warning appears in two places:** in the launcher before resuming a past session, and above an open terminal that has been idle for a long time | The second happens more often: a terminal is left open and returned to hours later |
| U2 | **Cache age is computed from the last model call**, not the last activity | Closing or resuming a session is activity but does not refresh the cache. The first version used last activity; a session that last hit the model two hours ago and was closed just now looked "cache valid" |
| U3 | **Three levels:** warning (100,000 tokens or more, cache expired), info (100,000 or more but cache valid; or 50,000 or more, cache expired), none | In a small session the rewrite cost is on par with opening a new session; not worth mentioning |
| U4 | **The suggested path is to open a new session from the summary** | A new session does not carry the context; work continues from the summary's open items. `/compact` also shrinks it, but first reads the whole context once |
| U5 | **If there is no summary, it is stale, or it was not written with the model in settings, summarize first** | The handoff summary is written with the model and effort chosen in settings (default Opus, `high`; Settings at the bottom left) and with trimmed input; quality matters because the new session gets everything from this summary. If the existing summary is from a different model, the session is re-summarized from scratch. Automatic background summaries stay on the configured model (Haiku). It is still cheaper than having the main model re-read a heavy session |
| U6 | **The warning does not block.** The button becomes "Resume anyway", nothing else changes | Sometimes the whole context really is needed |
| U7 | **A warning that was seen and dismissed does not reappear during the same idle period** | For a session resumed via "Resume anyway" in the launcher, the same warning is not repeated in its terminal. Once the session hits the model again, the record is invalidated |
| U8 | **Tokens are shown, not dollars** | On a subscription the bill is not in dollars; maintaining a price table also goes stale |
| U9 | **The terminal warning also offers `/compact`, as a secondary button** | Added 2026-11-19. If the user is mid-task and stays in the session, the next message rewrites the whole context anyway; compacting turns that one-time rewrite into a smaller context for every later message, and keeps more detail than the handoff summary (which is written from a trimmed transcript). When no matching summary exists, the new-session path also makes a model call, so the cost gap is smaller than U4 suggests. The new session stays the primary suggestion. Not offered in the launcher: there is no terminal to type into, and sending the command on resume would break K5. Like the compact suggestion, the button types the command and hides the warning for this idle period (U7) |

## 3. The new session's first prompt

"New session from summary" opens the launcher with the first prompt filled in. The prompt is generated from the summary and can be edited before sending:

```
I'm continuing work from an earlier session. That session's automatic summary is below;
it may contain errors, check the files when you need details.

Topic: …
Goal: …
Done: …
Decisions: …
Open items: …
Relevant files: …

First look at the open items and briefly tell me where we should pick up.
```

Empty sections are omitted. Generation lives in the `continuationPrompt` function in `packages/shared`.

## 4. Implementation

| Part | Code |
|---|---|
| Weight calculation and continuation prompt | `packages/shared/src/index.ts` (`contextWeight`, `continuationPrompt`) |
| Time of the last model call | `lastModelCallAt` in the transcript summary; `apps/daemon/src/adapters/claude-code/transcript.ts` |
| Warning component and new-session-from-summary flow | `apps/web/src/components/ContextNotice.tsx` (`ContextNotice`; `onCompact` for U9) |
| Launcher and terminal wiring | `Launcher.tsx`, `TerminalPane.tsx` |

No new backend endpoint; the warning is computed from two numbers the panel already knows.

## 5. Compact suggestion

Added: 2026-11-18. The resume warning appears after the cache expires; the compact suggestion covers the window before that. The two are never shown at the same time.

### 5.1 Measurement

Of the 223 sessions under `~/.claude/projects`, 125 have a peak context above 100,000 and 56 above 200,000. Of the 39 compactions with a recorded trigger, 30 are automatic; all automatic ones started between 203,000 and 968,000 and brought the context down to 14,000 – 33,000. Automatic compaction triggers when the window fills, most often in the middle of work.

### 5.2 Decisions

| # | Decision | Rationale |
|---|---|---|
| K1 | **The suggestion appears only when the turn has finished** (`waiting`) | Compacting mid-work erases the details the model is holding at that moment. End of turn is the only work-boundary signal we have |
| K2 | **Suggested only while the cache is valid** | Once the cache expires, compact forces the whole context to be rewritten; in that case U4 applies, with compact as the secondary option of U9 |
| K3 | **The "now" suggestion starts at 150,000 tokens** | Gets ahead of every measured automatic compaction. Since the window is 200,000 or 1M depending on the session, it is an absolute number, not a percentage |
| K4 | **"About to expire" suggestion: 100,000 or more, idle for 40 minutes** | The last 20 minutes in which compact is cheap; the remaining time is shown |
| K5 | **The button types the command into the prompt, does not send it** | The command carries a focus instruction and can be edited; if there is half-written text in the prompt, the user sees it |
| K6 | **A dismissed "now" suggestion reappears once the context grows by another 50,000**; the record is invalidated when the context drops below half | So it is not repeated at every turn end; and so it starts over after a compaction |
| K7 | **A dismissed "about to expire" suggestion is tied to U7** | Within the same idle period, neither it nor the resume warning that follows is repeated |

### 5.3 Implementation

| Part | Code |
|---|---|
| Suggestion level and dismissal rule | `packages/shared/src/index.ts` (`compact` in `contextWeight`, `compactDismissalHolds`) |
| Suggestion component and command text | `apps/web/src/components/ContextNotice.tsx` (`CompactNotice`, `COMPACT_COMMAND`) |
| Display condition | `apps/web/src/components/TerminalPane.tsx` |
| Writing text into the terminal | `TerminalView.tsx` (`inputRef`; sent as a paste) |

## 6. Known limitations

- **The compact suggestion infers the work boundary only from turn end.** The turn may be finished while the work is half done; the suggestion text says so. Signals such as a commit or a completed to-do list are not used.
- **Whether the compact call reads from the cache was not measured.** The suggestion rests on this assumption; it should be verified by looking at a compaction call's cache read in the context inspector.
- **The compact suggestion's dismissal record is kept in memory;** it resets when the panel reloads.

- **Older sessions do not have the time of the last model call recorded.** This field is new; for previously indexed sessions it falls back to last activity. For sessions closed long ago it makes no difference.
- **The cache lifetime is assumed to be a fixed hour.** If Claude Code changes it, the threshold is updated by hand.
- **The terminal warning is not shown in grid view;** there is no room on the tiles. The warning appears in tab view.
- **The new session's profile comes from the project's last choice,** not from the source session's profile.
