# 02 — Memory file format and directory layout

Status: store, approval queue and episodes implemented (see [05](05-memory-store.md)); injection and taking over built-in memory not implemented · 2026-11-17 · Parent document: [PLAN.md](../PLAN.md) · Previous: [01 — Agent adapter and event model](01-adapter-and-event-model.md)

This document defines how memory lives on disk: store location, directory layout, file format, record lifecycle and the relation to Claude Code's built-in memory. Which record gets injected into which session, and the summarization prompts, are the subject of separate documents.

## 1. Findings that shaped the design

**Built-in memory on this machine (only the structure was examined, content was not read)**

- There are 60 memory files across 3 projects; 57 of them in a single project.
- That project's `MEMORY.md` index is 12,392 characters and is loaded into the context in every session. The file bodies total 126,000 characters.
- Of the 60 records, 51 are of type `project`, 5 `feedback`, 4 `reference`. There are no `user` records.
- The records came from 49 different sessions. Built-in memory has no approval step; a record takes effect the moment the agent writes it.
- Frontmatter fields: `name`, `description`, `metadata.type`, `metadata.modified`, `metadata.originSessionId`, `metadata.node_type`.
- Median body length is 1,955 characters, the largest 14,781. Median description line is 159 characters.
- The structure is flat: no subfolders, records link to each other with `[[name]]` (61 links).

**From Claude Code's documentation**

- Built-in memory lives under `~/.claude/projects/<project>/memory/`. The first 200 lines or 25 KB of `MEMORY.md` are loaded at the start of every session.
- The `autoMemoryEnabled` setting turns off built-in memory and can be set per project. `autoMemoryDirectory` moves the directory elsewhere.
- Plugins cannot carry `CLAUDE.md`. The ways to provide memory from outside are the session-start hook and MCP.
- There is no hook that fires when a memory file is written.
- Text the session-start hook can inject is limited to 10,000 characters.

Two conclusions follow. First, a hand-grown index file does not scale: a single project's index already exceeds the hook limit. Second, most records are quickly-aging project status information; a mechanism to manage staleness is essential.

## 2. Decisions

| # | Decision | Rationale |
|---|---|---|
| M1 | **The store is a single root under `~/.agentvan/memory/` and is a git repository** | Inside project repos, personal memory would leak into team repos. Inside `~/.claude`, we would be writing to an area Claude Code owns |
| M2 | **The file format is a superset of the built-in format** | Import and export are lossless; returning to built-in memory remains possible |
| M3 | **A record's status is determined by the directory it lives in**, not by a frontmatter field | Single source of truth. Approval is a file move and a single git commit |
| M4 | **There are five types:** the four built-in types (`user`, `feedback`, `project`, `reference`) and `episode` | The existing 60 records carry over with their types |
| M5 | **Episodes are written automatically, semantic records go through approval** | An episode is a record of what happened; it is not a claim that steers behavior. Episode content is not injected automatically, only searched |
| M6 | **The agent cannot write directly to active memory.** Via MCP it can only leave a proposal | The technical counterpart of the approval decision |
| M7 | **There is no hand-maintained index file.** The session-start digest is generated from the database every time, within a budget | The 12,392-character index exceeds the 10,000-character hook limit |
| M8 | **`project` records carry a review date**, default 30 days | A record past its date drops out of automatic injection, stays in search, and enters the review queue in the panel |
| M9 | **One file carries one piece of knowledge.** Soft limit of 2,000 characters for the body, 200 for the description | Consistent with current medians. A large file would eat the injection budget on its own |
| M10 | **A project's identity is a persistent short name, not a directory path** | Memory isn't lost when the repo moves or a second copy is opened |
| M11 | **Built-in memory is handled in two stages:** read-only observation first, then per-project takeover | See section 7 |

## 3. Directory layout

```
~/.agentvan/
├── agentvan.db                     # index; regenerated from files if deleted
├── config.json
└── memory/                       # git repository, source of truth
    ├── global/
    │   ├── active/               # approved, in use
    │   ├── inbox/                # proposals awaiting approval
    │   ├── rejected/             # rejected
    │   └── archive/              # retired
    └── projects/
        └── <project>/
            ├── project.md        # project card
            ├── active/
            ├── inbox/
            ├── rejected/
            ├── archive/
            └── episodes/
                └── 2026-11/
                    └── 2026-11-17-fad1bfc1-hook-experiments.md
```

`global` holds records valid in every project: who the user is, general working preferences. A project directory holds only what applies to that project.

Directories are flat, with no subfolders. Relations between records are expressed with `[[name]]` links, not folders.

### 3.1 Project card

```markdown
---
name: acme-app
paths:
  - /Users/<user>/projects/acme-app
remotes:
  - github.com/<org>/acme-app
created: 2026-11-17T09:00:00.000Z
---

A one-paragraph description of the project. The first line of the session-start digest comes from here.
```

A session's project is resolved in this order: if the working directory is under a path in the `paths` list, that project; otherwise, if the git remote matches `remotes`, that project; if neither, the panel offers to create a new project.

## 4. File format

### 4.1 Semantic record

```markdown
---
name: real-database-in-tests
description: Integration tests run against a real database, no mocks
metadata:
  type: feedback
  created: 2026-11-17T09:12:40.000Z
  modified: 2026-11-17T09:12:40.000Z
  originAgent: claude-code
  originSessionId: fad1bfc1-083e-40f0-a635-27b753fbf5e7
  source: extracted
---

The database is not mocked in integration tests; a test container is used.

**Why:** A schema change in production slipped through while the mocked tests passed.

**How to apply:** Use the test container when writing a new integration test. Related: [[test-container-setup]]
```

| Field | Required | Description |
|---|---|---|
| `name` | Yes | Lowercase, hyphen-separated. Same as the file name. Unique within its scope |
| `description` | Yes | One line, at most 200 characters. Whether the record gets injected is decided by looking at this line |
| `metadata.type` | Yes | `user`, `feedback`, `project`, `reference` |
| `metadata.created`, `modified` | Yes | ISO 8601 |
| `metadata.originAgent`, `originSessionId` | No | The session the record came from |
| `metadata.source` | Yes | `extracted` (extracted from a summary), `agent` (proposed by the agent), `manual` (written by hand), `imported` (taken from built-in memory) |
| `metadata.reviewAfter` | Yes for `project` | Date. Once past, the record enters the review queue |
| `metadata.supersedes` | No | Name of the record it replaces |

`name`, `description`, `metadata.type`, `metadata.modified` and `metadata.originSessionId` are identical to the built-in format. The others are extensions.

For `feedback` and `project` types the body is expected to contain **Why** and **How to apply** lines. A rule without a written rationale is shown with a warning in the panel, because it is impossible to tell when it stops applying once conditions change.

### 4.2 Proposal

A proposal is a file in the same format as the target record and lives under `inbox/`. A `proposal` block is added to it:

```yaml
metadata:
  type: feedback
  proposal:
    action: create            # create | update | archive
    proposedBy: extractor     # extractor | agent | user
    proposedAt: 2026-11-17T09:12:40.000Z
    reason: The user corrected the mocked-test suggestion twice in this session
    evidence:
      - sessionId: fad1bfc1-083e-40f0-a635-27b753fbf5e7
        quote: "don't mock it, run against the real db"
```

- `create`: there is no active record with the same name.
- `update`: a record with the same name exists under `active/`; the panel shows the diff between the two.
- `archive`: the body is empty; it carries only the rationale.

On approval the `proposal` block is removed and the file moves under `active/`. On rejection it moves under `rejected/`. Rejected proposals are given to the extraction step as negative examples, so the same proposal doesn't keep coming back.

### 4.3 Episode

```markdown
---
name: 2026-11-17-fad1bfc1-hook-experiments
description: Claude Code hook behavior verified with eight experiments
metadata:
  type: episode
  agent: claude-code
  sessionId: fad1bfc1-083e-40f0-a635-27b753fbf5e7
  startedAt: 2026-11-17T05:48:35.000Z
  endedAt: 2026-11-17T05:52:11.000Z
  turns: 7
  costUsd: 0.42
  models: [claude-haiku-5-5]
  source: generated            # generated | compact_summary
  summarizedThrough: <ID of the last summarized message>
---

## Goal
## Done
## Decisions
## Open items
## Files
```

- A session has a single episode. Because `--resume` continues the same session ID, the episode is not rewritten; it is updated from the `summarizedThrough` field onward.
- `/clear` produces a new session, and therefore a new episode.
- The five headings are fixed. The extraction step produces proposals from the "Decisions" section; the "Open items" section shows where to pick up in the next session.
- The summary is generated from the transcript. Using the summary the agent writes itself during compaction (`compact_summary`) as raw material was designed but not implemented; no need for it so far.
- No episode is written for sessions with no user messages or that end in a single turn.

## 5. Lifecycle

```
extraction / agent / user
          │
          ▼
       inbox/ ──reject──► rejected/
          │
       approve
          ▼
       active/ ──archive──► archive/
          ▲                    │
          └──── restore ───────┘
```

| Transition | Who does it | Git commit |
|---|---|---|
| Creating a proposal | Extraction step, agent (MCP), user | `propose: <scope>/<name>` |
| Approval | Only the user, from the panel | `approve: <scope>/<name>` |
| Rejection | Only the user | `reject: <scope>/<name>` |
| Manual edit | User; from the panel or their own editor | `edit: <scope>/<name>` |
| Archiving | User; from the review queue or directly | `archive: <scope>/<name>` |
| Writing an episode | Daemon | `episode: <project>/<name>` |

The user can write a record directly under `active/` in the panel or in their editor; the approval process is for what the agent and the extraction step write.

A `project` record past its review date is not archived automatically. The panel offers three options: still correct (date pushed out 30 days), update, archive.

## 6. Write and read rules

- **Atomic writes.** The daemon writes to a temporary file, then renames it. A half-written file is never seen.
- **External edits.** The store is watched; changes the user makes in an editor are reflected in the index and committed.
- **Broken files are not discarded.** A file whose frontmatter can't be read is marked "invalid" in the index and shown in the panel.
- **Links.** `[[name]]` is looked up first in the same scope, then in `global`. A link with no target is not an error; it is a "worth writing" marker.
- **Secret scanning.** Before proposals and episodes are written, they are scanned for key, token and password patterns. If found, the value is masked and the proposal is flagged in the panel.
- **Git.** The daemon commits and never pushes. Connecting the store to a remote is the user's decision.

## 7. Relation to Claude Code's built-in memory

Built-in memory writes without approval and loads its index into every session. Running both memory systems permanently side by side in the same project means double injection and unapproved writes. The transition is therefore in two stages.

**Stage 1 — Observation (default)**

- Built-in memory directories are indexed read-only; they appear in the panel with the `built-in` label and are searchable.
- No settings change; Claude Code works as before.
- AgentVan does not inject semantic records into these projects; it only writes episodes.
- Gain: the existing 60 records are visible and searchable in the panel from day one.

Stage 1 was implemented (2026-11-17). Records are not loaded into the database; the files are read from disk every time the memory screen opens (`apps/daemon/src/adapters/claude-code/memory.ts`). The `memories` table will come with AgentVan's own store; built-in records will then enter the index with the `native` status.

**Manual import (available)**

The panel previews one or more records in a project. Import resolves the reviewed IDs against a fresh directory listing and checks the content revisions before writing. The destination defaults to the source project when its directory is known. Otherwise the user must select an existing destination. Global access requires explicit selection.

The daemon copies the selected records into `active/` with `source: imported`, the original session ID when present, and a 30-day review date for project records. It normalizes names to lowercase slugs, uses the name for missing descriptions, and maps unknown types to `reference`. It skips existing names across all statuses. The originals, `MEMORY.md` and Claude settings stay unchanged.

**Stage 2 — Full takeover (planned)**

1. Built-in records go through a review screen and are copied under `active/` (`source: imported`). Records of type `project` are assigned a review date.
2. `autoMemoryEnabled: false` is written to the project's `.claude/settings.local.json`.
3. Memory in that project now comes from AgentVan: the session-start digest and MCP.
4. The built-in directory is not deleted; it stays as a backup. Removing the setting is enough to go back.

When built-in memory is turned off, the agent also loses its "remember this" instruction. The session-start digest therefore briefly includes the proposal tool's name and when to use it.

**Rejected option:** pointing the `autoMemoryDirectory` setting at the AgentVan store. The agent would then write to active memory without approval (contradicts M6), and the 200-line index limit would remain as is.

## 8. Index schema

| Table | Fields |
|---|---|
| `memories` | `id`, `scope` (`global` or a project), `name`, `type`, `status` (`active`, `inbox`, `rejected`, `archive`, `native`, `invalid`), `path`, `description`, `body`, `content_hash`, `created_at`, `modified_at`, `origin_agent`, `origin_session_id`, `source`, `review_after` |
| `memories_fts` | FTS5: `name`, `description`, `body` |
| `memory_links` | `from_id`, `to_name`, `to_id` (empty if there is no target) |
| `episodes` | `id`, `project`, `session_id`, `name`, `path`, `started_at`, `ended_at`, `summarized_through`; body in FTS5 |

`status` is derived from the directory. The whole table can be regenerated by scanning the files; `content_hash` avoids reprocessing unchanged files.

Implementation note: the `memories`, `memories_fts` and `memory_links` tables don't exist yet. Since the store is small, records are read from files on every request and searched in memory (05, D9). Global search uses a separate trigram FTS5 index over the visible summary fields in `episodes.content`. Migration indexes existing rows and triggers keep the index current. Transcript reindexing leaves this index intact.

## 9. Open points

| # | Topic | When it gets settled |
|---|---|---|
| A1 | Does `autoMemoryEnabled: false` work as expected as a project setting, and does the agent's memory instruction really go away | With a small experiment before Stage 2 |
| A2 | Is built-in memory's project key based on the git root or the working directory; the documentation says two different things | When import is written |
| A3 | ~~Language of the episode headings and whether fixed-heading parsing is sufficient~~ | Closed (04, S3): the model returns schema-conforming JSON, the daemon writes the five fixed headings; content is in the user's language |
| A4 | How long rejected proposals are kept | Once the extraction step is running |
| A5 | There are no `user` records at all; should the user be offered a short introduction form at first setup | During panel design |
