# Contributing

Thank you for your interest in contributing! This guide covers local setup, repository architecture, coding conventions, and pull request expectations.

## Prerequisites

- **Node.js** `>= 22` (see [`.nvmrc`](.nvmrc))
- **npm** (ships with Node.js; workspace-enabled)
- **tmux** (required by the terminal manager)
- **git** and **curl** (used by the versioned memory store, worktree orchestrator, and agent lifecycle hooks)
- At least one supported coding agent CLI for manual testing:
  - [Claude Code](https://code.claude.com/docs/en/setup) (`claude`)
  - [OpenAI Codex CLI](https://github.com/openai/codex) (`codex`)
  - [Google Gemini CLI](https://github.com/google-gemini/gemini-cli) (`gemini`)
  - [Google Antigravity CLI](https://antigravity.google) (`agy`)

> Note: Unit tests and type checking run cleanly without requiring live agent credentials or active subscriptions.

## Local Development Setup

1. Clone the repository and install dependencies:

   ```bash
   npm install
   ```

   `postinstall` runs `scripts/fix-pty.mjs` automatically so `node-pty`'s `spawn-helper` binary has execute permissions on macOS.

2. Start the daemon and web panel in watch mode:

   ```bash
   npm run dev
   ```

   - Daemon runs on `http://127.0.0.1:4777` ( prints the one-time `/auth?token=…` bootstrap link on startup).
   - Vite dev server runs on `http://127.0.0.1:5173`.

3. To test the Electron desktop shell against your local checkout:

   ```bash
   npm run desktop
   ```

4. To isolate development data from your personal `~/.agentvan` store and tmux socket:

   ```bash
   AGENTVAN_HOME=/tmp/agentvan-dev AGENTVAN_TMUX_SOCKET=agentvan-dev npm run dev
   ```

## Repository Structure

| Path | Package | Responsibility |
| --- | --- | --- |
| `packages/shared` | `@agentvan/shared` | Shared TypeScript types, DTOs, context-weight logic, and text folding |
| `apps/daemon` | `@agentvan/daemon` | Fastify HTTP/WebSocket server, SQLite/FTS5 index, tmux + `node-pty` manager, memory store, MCP server, and orchestrator |
| `apps/daemon/src/adapters` | — | Agent adapters (`claude-code`, `codex`, `gemini`, `antigravity`) implementing the common event & transcript model |
| `apps/web` | `@agentvan/web` | React + Vite + Tailwind + xterm.js web panel |
| `apps/desktop` | `@agentvan/desktop` | Electron wrapper, OS dependency checker, staging & packaging scripts |
| `docs/` | — | Numbered architecture and design decision records (`01` through `11`) |
| `scripts/` | — | Postinstall fix, token-usage measurement, live CLI verification, and orchestration benchmarks |

## Quality Checks

Before opening a pull request, make sure all three checks pass locally:

```bash
npm run typecheck   # TypeScript strict check across workspaces
npm test            # Node test runner across @agentvan/daemon and @agentvan/web
npm run build       # Production Vite bundle for @agentvan/web
```

## Coding & Architecture Standards

- **Language:** Write all code, identifiers, comments, commit messages, tests, and documentation in **English**. (Non-English test strings are used only where specifically testing Unicode/Turkish diacritic and suffix folding.)
- **Respect user configuration:** Never modify a user's global agent configuration (`~/.claude/settings.json`, `~/.gemini/settings.json`, etc.) behind the scenes. Lifecycle hooks and MCP endpoints must remain scoped to panel-launched sessions or explicit project-local `.claude/settings.local.json` toggles.
- **Preserve security invariants:** Changes touching `apps/daemon/src/server.ts`, `mcp.ts`, `memory-store.ts`, or `orchestration/` must maintain `127.0.0.1` binding, `Host`/`Origin` validation, token checks, path-traversal guards, and unit test coverage. See [SECURITY.md](SECURITY.md).
- **Adding or modifying an agent adapter:** Review [docs/01-adapter-and-event-model.md](docs/01-adapter-and-event-model.md) and `apps/daemon/src/adapters/types.ts`. Keep agent-specific transcript/hook parsing encapsulated inside `apps/daemon/src/adapters/<agent>/` with fixture-driven unit tests, and skip unknown transcript fields gracefully rather than throwing.
- **No personal data or secrets:** Never commit real session transcripts, `.jsonl` dumps, machine-specific paths (`/Users/<name>/...`), API keys, or `.claude/settings.local.json`.

## Submitting Changes

1. Open an issue first for major architectural changes or new agent adapters so we can align on design.
2. Create a focused branch from `main`.
3. Add or update unit tests covering the behavior you changed.
4. Update the relevant design doc under `docs/` or `README.md` if user-facing behavior, flags, or architecture decisions changed.
5. Open a pull request filling out the PR template.

By contributing to this project, you agree that your contributions will be licensed under its [MIT License](LICENSE).
