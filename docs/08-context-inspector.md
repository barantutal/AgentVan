# 08 — Context inspector

Status: implemented and verified with a real session · 2026-11-17 · Parent document: [PLAN.md](../PLAN.md) · Previous: [07 — Resume warning](07-resume-warning.md)

The inspector shows what fills a session's context: what was loaded at startup, what is there now, how it grew, how many times the cache was rewritten from scratch. The goal is to look and decide instead of guessing: which profile, when to start a new session, which tool or skill is expensive.

## 1. Data sources

Everything is read from the session's transcript file; there is no separate measurement or model call.

| Record | What it provides |
|---|---|
| `api-request-shape` | System prompt blocks and tool definitions. Deferred definitions (`defer_loading`) are flagged |
| `attachment` | System content attached to the prompt: skill list, MCP instructions, memory and instruction files, hook outputs. The `rendered` field is the exact text with which the content entered the prompt |
| `user` | Typed messages, tool outputs; also system text arriving in the user role (loaded skill content, subagent reports) |
| `assistant` | Reply text, tool calls, thinking blocks and the token breakdown of each model call |
| `system` / `compact_boundary` | Compaction points, tokens before and after |
| `cost-state` | Tokens per model and Claude Code's cost estimate |

In the 25 large transcripts examined:

- A single model reply is split across several `assistant` records, all carrying the same token breakdown (5,666 of 10,447 records are duplicates). Calls are deduplicated by message ID.
- In 2,296 of 2,578 thinking blocks the text is empty, with only an encrypted signature. Size is approximated from the signature.
- `api-request-blob` records are copies of request bodies but incomplete: of one request's 477 messages, the bodies of 262 were not in the file. Reconstructing a request exactly is therefore not possible.

## 2. Decisions

| # | Decision | Rationale |
|---|---|---|
| C1 | **Characters are exact, tokens are estimated.** Each section's total characters are scaled to the actual input tokens of the model call corresponding to that section | No need to ship a tokenizer; the ratio comes from the session's own content. In this session the ratio was 0.363 at the start, 0.385 at the end |
| C2 | **If the ratio is implausible, tokens are not shown** (outside 0.12–0.7) | If unmeasurable content dominates (e.g. many images), characters alone are better than a wrong number |
| C3 | **Two sections:** startup load (everything that went into the first model call) and current context (what has accumulated since the last compaction plus the fixed load) | The first answers the profile choice, the second the question "is it time for a new session" |
| C4 | **Deferred tool definitions are not counted** | They do not enter the context until the agent loads them via tool search; only their names take up space |
| C5 | **"Cold call":** any call other than the first that exceeds 20,000 tokens and reads less than 10 percent from the cache | The moment the whole context is rewritten; where cost spikes. The cause is classified: idle for over an hour, compaction, other |
| C6 | **Observations are generated from the data, no model call is made** | The same transcript always yields the same observations; no extra cost |
| C7 | **The report is computed on request**, and not recomputed unless the file size changes | A 2.6 MB transcript is read in 108 ms; no need to add load to the indexer |
| C8 | **Images are counted but not measured** | They consume tokens but their size cannot be derived from the transcript; they are excluded from estimates and reported separately |

## 3. Categories

| Category | Source |
|---|---|
| System prompt | `shape.system` |
| Built-in tool definitions, MCP tool definitions | `shape.tools` (excluding deferred ones), by tool name |
| Skill list | `skill_listing` attachment |
| Deferred tool names (MCP) | `deferred_tools_delta` attachment |
| MCP server instructions | `mcp_instructions_delta` attachment |
| Subagent list | `agent_listing_delta` attachment |
| Instruction and memory files | `instructions` and `nested_memory` attachments, by file name |
| Hook outputs | `hook_success`, `hook_additional_context` attachments, by hook name |
| What you typed | Messages typed by the user |
| Agent replies | Reply text |
| Thinking blocks | Length of the encrypted signature (approximate) |
| Tool calls, tool outputs | By tool name |
| Loaded skill content | System text beginning with "Base directory for this skill", by skill name |
| Subagent and session messages | Subagent reports, messages from other sessions |
| Attached files | `file`, `plan_file_reference`, `edited_text_file` attachments |
| Compaction summary | Post-compaction summary message |
| Other system notes | Remaining attachments and meta messages |

## 4. Observations

The report produces at most six or seven sentences using these rules:

- Share of MCP servers and large auxiliary tools in the startup load (if over 10,000 characters): what the Lean profile would save.
- Number of cold calls, tokens rewritten and how many came after a long idle period.
- Share of tool outputs (if over 30 percent) and the tool taking the most space.
- Loaded skill content (if over 20,000 characters).
- Number of images.
- Largest single item (if over 20,000 characters).
- Load of instruction and memory files (if over 10,000 characters).
- Load of the skill list (if over 15,000 characters).
- Number of compactions and the effect of the last one.

## 5. Screen

Opened from the "Context breakdown" button in the transcript view or from the token counter in the terminal header.

- **Four tiles:** current context, startup load, cache rewrites, cost.
- **Observations.**
- **Growth chart:** total input at each model call. Cold calls are marked, compactions shown with a vertical line. Individual calls can be read with the mouse or arrow keys; "Show as table" turns the same data into a table.
- **Two composition lists:** now and startup. Expanding a row reveals sub-items such as tool name or file name.
- **Largest single items** and **usage per model.**

The chart carries a single series; its color passed lightness and contrast checks in both themes (`#6688f0` on dark surface, `#3b5bdb` on light surface). The meaning of the cold-call marker is also given in text below the chart; it is not left to color alone.

## 6. What it showed for this session

The inspector was first run on the transcript of the very conversation that wrote it (Fable 5.2):

| Measure | Value |
|---|---|
| Startup load | 56,339 tokens |
| Current context | about 910,000 tokens |
| Model calls | 213 |
| Cold calls | 1, 315,557 tokens rewritten |

Startup load breakdown: built-in tool definitions 28,300 tokens (half of it `Artifact` alone), skill list 8,500, system prompt 6,400, MCP instructions 5,000, deferred tool names 4,700.

Current context breakdown: tool calls 40 percent (mostly file writes and long shell commands), thinking blocks 33 percent, tool outputs 9 percent, loaded skill content 6 percent. Loading a single skill (`claude-api`) takes up about 50,000 tokens and stays in context for the whole session.

## 7. Known limitations

- **Token counts are estimates.** Differences in tokens per character between categories (code, Turkish text, encrypted signatures) are not accounted for; the ratio is the section's average.
- **The share of thinking blocks is the most uncertain item.** Signature length only roughly reflects the size of the actual thinking text.
- **Single-turn reminders are counted cumulatively.** Some may drop out of context after one turn; since their share is small (under 1 percent in this session) they were not separated out.
- **Messages preserved through compaction are not counted.** Compaction keeps a few older messages; these fall outside the window.
- **Subagent context is not shown.** Only the main session is inspected; subagent cost appears as a total in the "usage per model" table.
- **No cross-session comparison.** The inspector looks at a single session; there is no view such as "most expensive sessions" or project average yet.
- **The record format is Claude Code's internal format** and may change between versions. Unknown records are skipped; if a category appears empty, this may be why.
