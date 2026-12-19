# 06 — Load profiles

Status: implemented and measured with real sessions · 2026-11-17 · Parent document: [PLAN.md](../PLAN.md) · Previous: [05 — Memory store](05-memory-store.md)

A session starts with tens of thousands of tokens loaded before the user types a single word: tool definitions, MCP servers, the skill list. This load is re-read on every turn. A load profile lets you choose how much of it is loaded when starting the session.

## 1. Where the load comes from

The first model call of a panel-launched session, on the Full profile (Claude Code 2.1.326, this machine's settings):

| Item | Size (characters) | Note |
|---|---|---|
| Built-in tool definitions | 80,750 | 17 tools. `Artifact` alone 38,645; `Workflow` 5,696, `SendFeedback` 5,618, `AskUserQuestion` 5,358, `Agent` 4,812, `ScheduleWakeup` 4,698 |
| Skill list | 25,421 | 82 skills and commands |
| Deferred tool names | 23,351 | Tool names of MCP servers; definitions are loaded later |
| System prompt | 15,749 | |
| MCP server instructions | 10,381 | |
| Subagent list | 4,913 | |
| Plugin hook outputs | 2,617 | |

The numbers were read from the request records in the transcript. This breakdown is a manual version of what the context inspector (feature 9) will show in the panel.

## 2. Profiles

| Profile | What is not loaded | What remains |
|---|---|---|
| **Full** | — | Everything |
| **Lean** | The user's MCP servers; large auxiliary tools: `Artifact`, `Workflow`, `SendFeedback`, `ScheduleWakeup`, `Cron*`, `DesignSync`, `PublishPlugin`, `RemoteTrigger`, `ShareOnboardingGuide`, `PushNotification` | File and shell tools, subagents, skills, plan mode, web search, browser, AgentVan memory |
| **Core** | In addition to Lean's exclusions: subagents, skills, browser and the remaining built-in tools | `Bash`, `Read`, `Edit`, `Write`, `Glob`, `Grep`, `NotebookEdit`, web search, asking the user, plan mode, AgentVan memory |

AgentVan's memory server and status hooks run on every profile.

Unavailable on the Lean profile: connections such as Slack, Gmail, Grafana, TeamCity; Artifact publishing; `/loop` and scheduled tasks; multi-agent workflows.

## 3. Measurement

Same prompt ("run `ls`, search memory, answer in one line"), Haiku 5.5, panel-launched session, total input of the first model call:

| Profile | First call (tokens) | vs. Full |
|---|---|---|
| Full | 52,853 | — |
| Lean | 25,569 | 52 percent less |
| Core | 16,431 | 69 percent less |

Shell command, memory search, permission prompt and status tracking worked on all three profiles.

Intermediate measurements (headless mode, single turn):

| Change | Haiku | Fable 5.2 |
|---|---|---|
| Default | 32,933 | 35,915 |
| MCP off only | 24,148 | 24,753 |
| MCP off, skills off | 22,589 | — |
| MCP off, large tools denied | 19,058 | — |
| MCP off, core tools | 8,676 | — |
| **Core tools, MCP on** | **151,861** | — |

Panel sessions start heavier than headless mode, because interactive mode loads extra tools such as `Artifact` and a longer skill list. The effect of profiles is therefore larger in the panel.

Only the first two rows were measured with Fable. Fable counts the same content at roughly 9 percent more tokens than Haiku; the ratios from the panel measurement are expected to come out similar on Fable, but this was not measured.

## 4. Decisions

| # | Decision | Rationale |
|---|---|---|
| Y1 | **The profile is chosen when the session starts** and does not change for the session's lifetime | The tool set is passed to Claude Code on the command line; it cannot be changed in a running session |
| Y2 | **The choice is not remembered** | The launcher opens with the same defaults every time; if a different profile is needed it is chosen for that session |
| Y3 | **The default is Lean** (along with model Opus and permission mode Auto) | Most sessions do not need connections; Full is chosen manually when needed |
| Y4 | **Lean does not stop at turning off MCP; it also removes the large auxiliary tools** | Turning off MCP alone saves 15 percent; `Artifact` alone is larger than the whole MCP load |
| Y5 | **Tools are restricted only when MCP is off** | Without `ToolSearch`, MCP tools cannot be deferred and all of them are loaded up front: 151,861 tokens. For the same reason, the browser integration is also turned off on the Core profile |
| Y6 | **Skills are not turned off separately** | `--disable-slash-commands` turns off commands along with skills; whether commands such as `/compact` still work was not verified. On the Core profile there is no `Skill` tool, so the skill list is not loaded anyway |
| Y7 | **On the lean profiles the memory server is provided via a separate config file** | `--strict-mcp-config` also turns off the plugin's MCP server |

## 5. Implementation

| Profile | Claude Code flags |
|---|---|
| Lean | `--strict-mcp-config --mcp-config ~/.agentvan/mcp-memory.json --disallowedTools <large tools>` |
| Core | `--strict-mcp-config --mcp-config ~/.agentvan/mcp-memory.json --tools <core tools, including ToolSearch> --no-chrome` |

The tool lists are in `apps/daemon/src/adapters/claude-code/index.ts`. The profile is stored in the terminal record and shown as a label in the terminal header. A session resumed with `--resume` also opens with the selected profile.

## 6. Known limitations

- **The numbers are specific to this machine.** The savings depend on the number of installed MCP servers and plugins.
- **The tool lists depend on the version.** If Claude Code adds a new large tool, the Lean profile does not remove it automatically; the list is updated by hand. This will become visible once the context inspector lands.
- **The skill list stays on the Lean profile** (25,421 characters). No safe way to turn it off has been verified (Y6).
- **Profile savings only affect the startup load.** In a long session what actually grows is the conversation itself; the remedy for that is `/compact` or a new session.
