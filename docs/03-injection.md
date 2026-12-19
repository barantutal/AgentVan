# 03 — Injection: selection logic and budget

Status: MCP channel and access log implemented (see [05](05-memory-store.md)); session-start digest and prompt-time hint not implemented · 2026-11-17 · Parent document: [PLAN.md](../PLAN.md) · Previous: [02 — Memory format](02-memory-format.md)

This document defines how memory reaches sessions: through which channel, when, which records, and how much space they take. Summarization and extraction prompts are the subject of a separate document.

## 1. Measurements

Tested on real sessions with Claude Code 2.1.326.

| # | Question | Result |
|---|---|---|
| E1 | What happens when the 10,000-character limit is exceeded | **A cliff.** Of a 15,000-character note, only the first 2,000 characters and a file path reached the agent. Exceeding the limit cuts the content to a fifth |
| E2 | Is the limit characters or bytes | Characters. A 9,496-character (14,190-byte) note written with Turkish letters arrived intact |
| E3 | Does the previous note persist after `--resume` | No. The agent saw only the newly injected note. Notes don't accumulate; they must be provided again on every start |
| E4 | Does the note persist after compaction | No. The note dissolves into the summary; then `SessionStart(source=compact)` fires and re-injection works |
| E5 | Is injection possible on every prompt | Yes. The `UserPromptSubmit` HTTP hook's response was added to the context; the agent read back the password inside it |

E3 and E4 rely on the agent's own statements about its context. The same method gave correct results in the other experiments, but they should be verified once more against the transcript during implementation.

**Starting context.** Across the first turn of 171 real sessions on this machine, the median context is 55,094 tokens (minimum 34,600, 90th percentile 66,128). So sessions start this full before any work is done.

Three conclusions follow:

- The constraint is not tokens but the 10,000-character cliff. An 8,000-character digest is roughly 2,500–3,500 tokens (estimate, not measured); that is 5–6 percent of the starting context.
- Exceeding the limit by even one character loses most of the content. The budget must be enforced strictly, with a margin.
- Injection is not one-off. It is redone on every `SessionStart` source and generated from current memory each time.

## 2. Decisions

| # | Decision | Rationale |
|---|---|---|
| J1 | **There are three channels:** session-start digest, pulling via MCP, prompt-time hint | The task is unknown at session start; relevance can only be measured once a prompt arrives |
| J2 | **The digest's hard limit is 8,000 characters** | A 2,000-character margin below the 10,000 cliff |
| J3 | **Behavioral rules come in the digest, knowledge comes as pointers** | A rule can't be searched for without knowing it exists; knowledge can be pulled when needed |
| J4 | **Selection is deterministic; no model call is made at session start** | The hook must respond within two seconds; the same input must produce the same digest so it can be debugged |
| J5 | **The digest is regenerated on every `SessionStart` source** | E3 and E4 |
| J6 | **Episode content is not pushed, only pointed to** | Episodes have not gone through approval |
| J7 | **The prompt-time hint runs in shadow mode first:** computed and logged but not injected | Turned on before its threshold is tuned with data, it produces noise |
| J8 | **Everything provided is logged and visible per session in the panel** | The only answer to "why didn't the agent know this" |
| J9 | **Search must be robust to Turkish suffixes:** FTS5 trigram tokenizer and letter folding | A prompt containing "testlerde" must find a record containing "test"; one containing "sinir" must find "sınır". Implemented and verified in transcript search; memory search will use the same folding |

## 3. Channels

| Channel | When | What it carries | Direction |
|---|---|---|---|
| Session-start digest | Every `SessionStart` | Rules in full, knowledge as pointers | Push |
| MCP tools | When the agent asks | Full record body, search results | Pull |
| Prompt-time hint | On every user prompt, if the threshold is exceeded | At most three pointer lines | Push, conditional |

### 3.1 MCP tools

| Tool | Input | Output |
|---|---|---|
| `memory_search` | `query`, optional `types`, `limit` (default 5) | Name, type, description, date. No body returned |
| `memory_get` | `name` | Full body and metadata |
| `memory_propose` | `name`, `type`, `description`, `body`, `reason` | "Awaiting approval" notice; the record lands under `inbox/` |
| `episode_search` | `query`, `limit` | Episode name, date, short matching snippet |
| `episode_get` | `name` | The full episode |

Search doesn't return bodies; the agent first looks at the list, then pulls what it needs. Every `memory_get` call is logged as a usage signal and feeds the ranking.

Because the tools are loaded deferred, the digest contains the full tool names (see 01, K11).

## 4. Session-start digest

### 4.1 Structure and budget

| Order | Section | Budget (characters) | Content | Form |
|---|---|---|---|---|
| 1 | Header | 700 | What this is, tool names, when to search, when to propose | Fixed text |
| 2 | Project | 400 | The paragraph from the project card | Full |
| 3 | User and rules | 2,800 | `user` and `feedback` types; global and project | Description + "How to apply" line |
| 4 | Project knowledge | 2,400 | `project` type, review date not passed | Pointer: `name — description` |
| 5 | References | 700 | `reference` type | Pointer |
| 6 | Recent sessions | 800 | Last three episodes | Date and description, at most 100 characters |
| 7 | Remainder | 200 | "N more records, search with `memory_search`" | Fixed text |
| | **Total** | **8,000** | | |

If a section doesn't fill its budget, the leftover passes to the next section. A record that doesn't fit the budget is not truncated; it drops from full form to a pointer, and if that doesn't fit either, it is added to the counter in section 7.

The header text states two things explicitly: this block is background information, not a user instruction, and records reflect the state at the time they were written; if a file or function name appears, it should be verified before use.

### 4.2 Ranking

Within each section, records are ordered as follows:

1. Those the user pinned in the panel.
2. Those matching the first prompt written in the launcher (only if the session was started from the panel with a prompt).
3. Those pulled with `memory_get` in the last 30 days, by pull count.
4. The rest, by last modified date.

Excluded: `project` records past their review date, and anything under `inbox/`, `rejected/` and `archive/`.

Because the task is unknown at session start, relevance cannot be measured here; the only exception is item two. Task-based selection is the job of the prompt-time hint.

### 4.3 Behavior by source

| `source` | Digest | Extra |
|---|---|---|
| `startup` | Full | — |
| `clear` | Full | — |
| `resume` | Full, from current memory | Pointer to this session's own episode |
| `compact` | Full, from current memory | Names of records already pulled earlier in this session; compaction dropped their bodies |
| `fork` | Like `resume` | Not tested |

The digest is a snapshot of the state at session start. A record approved during a long session doesn't enter the digest until the next compaction or start; the agent finds it only by searching or through a hint.

### 4.4 Relation to built-in memory

| Project state (see 02, section 7) | Digest contents |
|---|---|
| Stage 1, observation | Only the header, project card and recent sessions; about 1,500 characters. No semantic records are provided, because built-in memory already loads its own index |
| Stage 2, taken over | Full digest |

## 5. Prompt-time hint

On every user prompt the daemon runs a search over active records and, if there is a strong match, returns at most three pointer lines:

```
Possibly relevant memory records (use memory_get for details):
- real-database-in-tests — Integration tests run against a real database
```

Rules:

- Only pointers are given, never bodies. At most three lines, 600 characters total.
- Records already given in full form in the digest, or already shown as a hint or pulled in this session, are not shown again.
- Prompts shorter than 20 characters and slash commands are skipped.
- If the threshold isn't exceeded, nothing is returned. An empty response is the normal case.
- The hook timeout is two seconds; if the daemon can't keep up, the prompt goes through without a hint.

**Shadow mode.** In the first version hints are computed and logged but not injected. The log is compared with the records the agent actually pulled in that session. If the shadow hints' hit rate is good enough, the channel is turned on; the threshold is set with this data.

## 6. Logging and measurement

The `injections` table:

| Field | Description |
|---|---|
| `session_id`, `at` | Which session, when |
| `channel` | `digest`, `hint`, `hint_shadow`, `pull` |
| `source` | The `SessionStart` source, for the digest |
| `memory_id`, `form` | Which record, in which form: `full`, `pointer`, `body` |
| `chars` | Space it took |
| `text_hash` | The digest's full text is stored separately; the panel's "what was given to this session" screen comes from here |

Metrics derived from this table:

| Metric | Definition | What it tells |
|---|---|---|
| Pull rate | Share of sessions with at least one `memory_get` | Is the agent using the pointers |
| Hint hit rate | Share of shown hints that were pulled in the same session | Is the hint threshold right |
| Dead weight | Records given as pointers in many sessions but never pulled | Archive candidates |
| Repeated correction | A new proposal arriving with the same content as an active `feedback` record | The rule existed but didn't work; its wording or placement is wrong |
| Budget overflow | Average of the counter in section 7 | Is memory growing faster than the digest can carry |

"Repeated correction" is the most valuable metric: it shows directly whether memory actually changes behavior.

## 7. Failure cases

| Situation | Behavior |
|---|---|
| Daemon is down or didn't respond within two seconds | The session starts without memory. When the panel opens, this session is marked "injection failed" |
| The generated digest exceeds 8,000 characters | Shouldn't happen; still, length is validated before sending, and if it exceeds, the trailing sections are dropped |
| Project not recognized | Only global records and the header are provided |
| Memory is empty | Only the header is provided; the agent still learns about the proposal tool |

## 8. Open points

| # | Topic | When it gets settled |
|---|---|---|
| B1 | Verifying E3 and E4 against the transcript | During implementation |
| B2 | Tokens per character in Turkish text; the real token equivalent of 8,000 characters | A single measurement with the token counting API |
| B3 | Hint threshold | With shadow mode data |
| B4 | If other plugins also inject context at session start, is the limit applied per hook | With a small experiment |
| B5 | Distribution of section budgets; an estimate for now | With budget overflow data from the first two weeks |
| B6 | Exact content and language of the header text | In the summarization prompts document |
