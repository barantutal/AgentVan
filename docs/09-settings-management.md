# 09 — Settings management

Status: implemented and verified with a real session · 2026-11-17 · Parent document: [PLAN.md](../PLAN.md) · Previous: [08 — Context inspector](08-context-inspector.md)

The project settings screen lets you permanently choose what is not loaded into any session opened in a project. A load profile ([06](06-lean-profile.md)) only affects a single session launched from the panel; the settings here also apply to sessions you open in the project from your own terminal.

## 1. Measurements

Claude Code 2.1.326, Haiku, headless mode, input tokens of the first model call in an empty project. Baseline: 32,933 tokens, 27 MCP servers, 82 skills and commands.

| Setting (`.claude/settings.local.json`) | First call | Effect |
|---|---|---|
| No change | 32,933 | |
| 12 large tool names in `permissions.deny` | 28,664 | Tool definitions leave the context |
| `enabledPlugins["postman@…"] = false` | 29,771 | Skills and commands drop from 82 to 63, the plugin's MCP server is not loaded |
| `env.ENABLE_CLAUDEAI_MCP_SERVERS = "false"` | 26,722 | All claude.ai connections go away, local servers remain |
| `deniedMcpServers: [{ "serverName": "grafana" }]` | | Only the named server goes away |
| `permissions.deny: ["mcp__*"]` | 27,570 | Servers connect but their tools are hidden; not used |
| `disabledMcpServers` | 32,933 | No effect in a settings file; not used |
| All four together | 17,605 | |

A separate measurement with the file written by the panel: from 33,042 tokens to 16,846 (tools from 275 to 16, MCP servers from 27 to 0, skills from 82 to 63). When the toggles are switched back on, the file becomes `{}` and the load measures 33,042 again.

## 2. Decisions

| # | Decision | Rationale |
|---|---|---|
| A1 | **The only file written is the project's `.claude/settings.local.json`** | It is personal, stays out of the repo, and affects only that project. User settings (`~/.claude/settings.json`) and shared project settings are read only |
| A2 | **No entry AgentVan does not know about is touched** | The file holds permission rules, environment variables, model choice. Only four kinds of entries are added or removed; the content and order of the rest are preserved |
| A3 | **Reverting leaves no trace** | When everything turned off is turned back on, emptied containers are deleted; the file returns to its original state |
| A4 | **A broken file is not written to** | If the file is not valid JSON, the screen warns, the toggles are locked, and the server rejects write requests |
| A5 | **A backup is taken before the first change**, under `~/.agentvan/settings-backups`, not in the project | Leaves no untracked file in the project. If the file did not exist to begin with, the backup is an empty object; content AgentVan itself wrote is not stored as the "original state" |
| A6 | **Writes are atomic** (temp file, then rename) | A half-written settings file breaks Claude Code in that project |
| A7 | **Writes go only to known projects** (directories with at least one session) | The panel cannot be made to write a file into an arbitrary directory |
| A8 | **A setting turned off in another layer is shown locked** | Something denied in user or shared settings cannot be enabled from the local file; in Claude Code, deny lists are merged across layers |
| A9 | **Large tools are a single toggle** | Making the user pick twelve tools one by one adds decision load; the list is the same as in the lean profile (`HEAVY_TOOLS`) |
| A10 | **A warning is shown if the file is not ignored by git** | If the local settings are committed by mistake, they affect everyone's sessions on the team |

## 3. Screen

Choose **Project settings** from the three-dot menu next to a project in History, or use the **Project settings** button in the context breakdown.

| Section | Contents |
|---|---|
| Tools | Large auxiliary tools (Artifact, Workflow, scheduling tools and the like) |
| MCP servers | One toggle for all claude.ai connections; a separate toggle for each server whose name is known |
| Plugins | Every plugin named in user or project settings |
| Instruction and memory files | Files loaded into every session and their sizes; read only |

Server names are read from `~/.claude.json` (user level and project-specific) and the project's `.mcp.json`. claude.ai connection names are not stored locally, so they cannot be listed individually.

Changes take effect in new sessions; open sessions keep the settings they were started with.

## 4. Relationship to profiles

| | Load profile | Project setting |
|---|---|---|
| Scope | A single session launched from the panel | Every session in the project |
| How | Command-line flags | `.claude/settings.local.json` |
| When | A choice that varies with the task | Things you have decided "this project never needs" |

The two can be used together. Since the Lean and Core profiles do not load MCP servers anyway, server toggles have no additional effect in those sessions.

## 5. Out of scope

- **Editing CLAUDE.md and rule files.** The screen shows their sizes, it does not change their content.
- **Turning off skills individually.** There is a `skillOverrides` setting for skills not coming from a plugin; it was not measured and not added.
- **Copying one project's settings to another** and editing user-level settings.
- **Excluding instruction files** (`claudeMdExcludes`) and turning off built-in memory (`autoMemoryEnabled`).

## 6. Verification

- Unit tests: reading, the four kinds of change, reverting, preservation of foreign entries, backup, broken file, setting turned off in another layer, invalid name (9 tests).
- Real session: the 33,042 → 16,846 → 33,042 measurement above.
- Browser: toggles writing to the file, state read from the file after page reload, keyboard use, lock on a broken file and the server returning 400, 404 on an unknown directory, light and dark themes.

## 7. Known limitations

- The settings keys were measured on Claude Code 2.1.326. Their effects may change between versions; since the context inspector shows a session's startup load, the result can be checked there.
- The panel does not show estimated savings. Savings depend on the number of servers and plugins on the machine; measuring them requires opening a session and looking at the context breakdown.
- When large tools are turned off, tools such as Artifact and Workflow cannot be used at all in that project; when needed, the toggle has to be switched back on and a new session started.
