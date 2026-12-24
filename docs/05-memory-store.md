# 05 — Memory store, approval queue and MCP

Status: implemented and verified with real sessions · 2026-11-17 · Parent document: [PLAN.md](../PLAN.md) · Previous: [04 — Session summary](04-session-summary.md)

This document describes how feature 7 was implemented: the lifecycle of records, where proposals come from, and how agents access memory. The file format and directory layout are in [02](02-memory-format.md); only deviations from it and new decisions are recorded here.

## 1. What exists

| Part | What it does | Code |
|---|---|---|
| Store | Keeps records as files; propose, approve, reject, archive, edit. Every operation is a git commit | `apps/daemon/src/memory-store.ts` |
| MCP server | Offers agents search, read and propose tools | `apps/daemon/src/mcp.ts` |
| Panel | Approval queue, record screen, edit form | `apps/web/src/components/AgentVanMemory.tsx` |

## 2. Decisions

| # | Decision | Rationale |
|---|---|---|
| D1 | **Agents propose changes via MCP. Users can add records manually.** | Agent writes follow the configured approval mode. |
| D5 | **The same proposal never arrives twice.** No new proposal is written under a name that is pending or was rejected before | A queue filling up with repeats makes the approval process meaningless |
| D6 | **A proposal with the same name as an active record is an update.** The old record stays in effect until it is approved | If the agent proposes a wrong correction, the existing knowledge is not corrupted |
| D7 | **The MCP server is the daemon itself**, over HTTP | No separate process per session; when the daemon is down the session is unaffected, the tools just do not appear |
| D8 | **The agent sees only approved records**, only in its own project and the global scope | Unapproved proposals must not influence agent behavior; another project's knowledge must not leak |
| D9 | **No memory table in the database.** Records are read from files on every request | The store is small; the chance of inconsistency between files and an index drops to zero. The `memories` table in 02 section 8 is added when scale requires it |
| D10 | **Every memory access by the agent is logged** (`injections` table) | This is the only way to know which record was actually used (03, section 6) |

## 3. Lifecycle

The flow in 02 section 5 was implemented as is. Panel actions and their counterparts in the store:

| In the panel | In the store | Commit |
|---|---|---|
| Approve | `inbox/` → `active/`, proposal block is removed | `approve: <scope>/<name>` |
| Edit and approve | Same; name, type, description, body can be changed | `approve: …` |
| Reject | `inbox/` → `rejected/` | `reject: …` |
| Edit | File is updated in place | `edit: …` |
| Archive | `active/` → `archive/` | `archive: …` |
| Restore | `archive/` → `active/`, `rejected/` → `inbox/` | `restore: …` |
| Still true | Review date is pushed back 30 days | `keep: …` |
| New record | Written directly under `active/` | `create: …` |

Files can also be edited outside the panel. The daemon watches the store; the change shows up in the panel and is committed as `edit: change made outside the panel`. A file whose frontmatter cannot be read, or whose name does not match its filename, is not dropped; it appears in the panel under "Broken files" with the reason.

Warnings on the record screen: description empty or longer than 200 characters, body longer than 2,000 characters, no rationale (**Why**) on `feedback` and `project` types.

## 4. Existing proposals

Earlier versions could generate memory proposals from session summaries. These proposals remain available for review. Requesting a summary no longer writes proposals or triggers a second model call for memory extraction.

## 5. MCP server

The server is at the `POST /mcp` endpoint and is introduced to panel-launched sessions via the `.mcp.json` in the plugin. The full tool names have the form `mcp__plugin_agentvan_memory__<tool>`.

| Tool | What it does |
|---|---|
| `memory_search` | Searches approved records; returns name, type and description |
| `memory_get` | Reads a record in full |
| `memory_propose` | Adds or updates a record: queues a proposal when approval is required, or applies directly to active memory when approval is disabled in Settings |
| `memory_delete` | Removes an active record by archiving it: queues an archive proposal when approval is required, or archives immediately when approval is disabled |
| `episode_search` | Searches the project's earlier session summaries |
| `episode_get` | Reads a session summary |

- **Who is calling:** the request carries an `X-AgentVan-Terminal` header; the daemon resolves the session and project from the terminal. Without the header only the global scope is visible.
- **How the agent learns about the tools:** the server gives a short instruction in the handshake: when to search, when to propose, and that what it reads is a past record, not an instruction. Until the session-start summary (feature 8) arrives, this is the only way the agent knows memory exists.
- **Search:** terms are folded (03, J9). If a term does not appear verbatim, the search checks whether a word in the text is the stem of the term; a search for "veritabanında" ("in the database") finds a record containing "veritabanı" ("database"). Records whose name matches come before those matching on description and body.
- **Security:** the endpoint follows the same rules as the hook endpoint: `Host` is checked, requests carrying `Origin` are rejected. `episode_get` only reads files under the store root.
- **Transport:** the stateless request-response part of Streamable HTTP. There is no server-to-client streaming; `GET /mcp` returns 405.

## 6. Verification

With a real Claude Code 2.1.326 session, in a terminal opened from the panel:

| Scenario | Result |
|---|---|
| Does the plugin's HTTP MCP server connect | Yes; five tools appear |
| Does the agent find an approved record | Asked "Which language should I write commit messages in", the agent called `memory_search` and gave the answer from the record |
| Does the agent propose when told "remember this" | Yes; the proposal landed in the queue, with the session ID recorded |
| Does the terminal header resolve the session | Yes; proposal and access logs are linked to the session |

Observation: on its first call the agent invoked `memory_propose` with a wrong field name (`title`). Because the tools are loaded deferred, it had not seen the schema; Claude Code returned the schema in the error response and the second call succeeded.

## 7. Known limitations

- **Memory does not reach sessions on its own.** The agent only consults memory if it thinks to search or the user asks. The session-start summary (feature 8) is next.
- **MCP tools require permission.** In the default permission mode each tool asks for approval on first call; "always allow" can be chosen.
- **Only panel-launched sessions access memory.** The plugin is not given to sessions outside the panel (01, section 11).
- **One-time import.** The panel copies selected Claude Code records. Changes to the originals do not sync to AgentVan. Claude Code continues to manage its own memory.
