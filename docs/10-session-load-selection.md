# 10 — Per-session load selection

Status: implemented and verified with real sessions in headless mode · 2026-11-18 · Parent document: [PLAN.md](../PLAN.md) · Previous: [09 — Settings management](09-settings-management.md)

Profiles (Full, Lean, Core) are ready-made bundles. One session may need Jira but not Artifact, another the exact opposite. The "Extra settings" section in the launcher lets you pick individually what gets loaded in a session. Selecting a profile fills in the checkboxes; changing a checkbox turns the profile into "Custom".

## 1. Verified behavior

Claude Code 2.1.327, Haiku, headless mode and the `/mcp` screen.

| Question | Result |
|---|---|
| Can claude.ai connections be turned off individually per session | Yes. `--settings '{"deniedMcpServers":[{"serverName":"claude.ai Gmail"}]}'` removed only Gmail; Jira, Slack, Figma remained |
| Can all connections be turned off via a setting | Yes. `env.ENABLE_CLAUDEAI_MCP_SERVERS = "false"` in `--settings` removed all of them (30,090 → 23,552 tokens) |
| Can a plugin be turned on and off per session | Yes. `enabledPlugins` in `--settings` is applied; the plugin's server appears as `plugin:<name>:<server>` |
| What happens without `ToolSearch` | 191,274 tokens with `--tools Bash,Read`, 18,043 with `--tools Bash,Read,ToolSearch`. MCP tools cannot be deferred |
| Does denying the `Skill` tool remove the skill list | No (30,090 → 30,734). Skills were not offered as a separate item |
| Where are connection names read from | `claude mcp list`: makes no model call, returns all servers and connections with their status, takes about 9 seconds. `claudeAiMcpEverConnected` in `~/.claude.json` is incomplete (12 vs. 24 connections) |

Sessions opened with the generated flags (headless mode, AgentVan plugin installed, first call):

| Selection | Tokens | Servers |
|---|---|---|
| Lean (profile) | 17,369 | memory only |
| Lean + Jira | 18,650 | memory, Atlassian Rovo |
| Core (profile, now with ToolSearch) | 9,553 | memory only |
| Core + Jira | 10,796 | memory, Atlassian Rovo |
| Full − Artifact, grafana only | 23,818 | memory, grafana |

Headless mode starts lighter than the panel (docs/06, section 3); the ratios should be similar in the panel, but this was not measured there.

## 2. Decisions

| # | Decision | Rationale |
|---|---|---|
| S1 | **`ToolSearch` is never turned off in any selection**; it was also added to the Core profile's tool list | Without it, MCP tools are loaded up front. Its cost to Core is about 900 tokens (8,676 → 9,553) |
| S2 | **Profiles stay unchanged**; if a selection matches a profile, it is launched with that profile's own flags | Measured behavior is preserved; only a genuinely custom selection goes down the new path |
| S3 | **If no server is selected**, `--strict-mcp-config` and the memory server, as in Lean | Nothing is loaded, plugin servers included |
| S4 | **If servers are selected**, the other known servers are turned off with `deniedMcpServers`; if no connection is selected, all claude.ai connections are turned off with the environment variable | Connections not on the list are turned off too |
| S5 | **If the other built-in tools are off**, tools are given as an allow list (`--tools`); **if on**, the unselected optional tools are denied | Makes selections such as Core + Jira possible |
| S6 | **Anything turned off in another layer is shown locked** | Deny lists are merged across layers; the session setting cannot enable it. Sources: project, shared and user settings, and those disabled via `/mcp` in `~/.claude.json` |
| S7 | **The selection is stored in the terminal record** (`terminals.load`) | Shown in the tooltip of the "custom" label in the header |
| S8 | **The selection is not remembered** | The decision made for profiles (docs/06, Y2) is kept |
| S9 | **The server list is cached per project for 5 minutes** | `claude mcp list` connects to every server; the launcher should not wait on every open |

## 3. Screen

An **Extra settings** link next to the "Load profile" field in the launcher.

| Section | Items |
|---|---|
| Built-in tools | Artifact, Workflow, Scheduling, Subagents, Other helpers, Other built-in tools (skills, worktree, tasks), Browser. File and shell tools, web search, ToolSearch and AgentVan memory are always on |
| claude.ai connections | Each connection separately; those not signed in are marked |
| MCP servers | Local and plugin servers |
| Plugins | Plugins named in settings |

Choosing **Custom** in the profile list keeps the current selection and opens Extra settings.

## 4. Implementation

| Part | Location |
|---|---|
| Selection type, tool groups, profile mappings | `packages/shared/src/index.ts` (`LoadSelection`, `OPTIONAL_TOOL_GROUPS`, `profileSelection`, `matchProfile`) |
| Generating flags from a selection | `apps/daemon/src/adapters/claude-code/profiles.ts` (`loadArgs`) |
| Server list and locks | `apps/daemon/src/adapters/claude-code/launch-options.ts`, `project-config.ts` (`readLoadBlocks`) |
| API | `GET /api/launch-options?cwd=` |
| UI | `apps/web/src/components/LoadPicker.tsx`, `Launcher.tsx` |

## 5. Known limitations

- **Not measured in the panel.** The numbers are from headless mode; panel sessions start heavier.
- **The server list is fetched with the daemon's environment.** If the daemon was started with `ENABLE_CLAUDEAI_MCP_SERVERS=false`, connections do not appear in the list and are not loaded into panel sessions either.
- **If the list cannot be fetched**, only built-in tools can be selected; server selection falls back to "memory only".
- **When a server is added on top of Lean**, plugin servers also enter the selection as separate items; unselected ones are turned off.
- **Skills cannot be turned off individually** (section 1).
