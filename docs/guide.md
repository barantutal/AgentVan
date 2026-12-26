# AgentVan user guide

[Overview](../README.md) · [Install](#quick-start) · [Pair a phone](#mobile-approvals) · [Chat](#chat) · [Terminals](#supported-coding-agents) · [Memory](#memory--session-summaries) · [Orchestration](#orchestrator-mode) · [Keyboard shortcuts](#session-switcher--keyboard-shortcuts) · [Configuration](#configuration) · [Limitations](#known-limitations)

[Get AgentVan for iPhone and iPad](https://apps.apple.com/app/agentvan/id6850581411) · [Mobile setup and Android builds](20-mobile-apps.md) · [Support](https://barantutal.github.io/AgentVan/support/)

## Visual Tour

| Unified Multi-CLI Terminal Grid & Attention Routing | Multi-CLI Git Worktree Orchestrator |
| --- | --- |
| ![AgentVan terminal grid view with live permission alerts](assets/terminal-grid.png) | ![AgentVan Live Agent Board and worktree delivery review](assets/orchestrator-board.png) |
| **Git-Backed Memory Store & Approval Queue** | **Context Growth & Cache-Rewrite Inspector** |
| ![AgentVan memory proposal review with verified quote](assets/memory-approval.png) | ![AgentVan context growth chart and startup load breakdown](assets/context-inspector.png) |

---

## Quick Start

Before upgrading from 0.x, [back up your profile and review the recovery steps](19-chat-release.md#upgrade-and-recovery).

### Install on macOS via Homebrew (Recommended)

Installs the Developer ID signed & Apple notarized **AgentVan.app** (and `tmux` automatically if not already installed):

```bash
brew tap barantutal/agentvan https://github.com/barantutal/AgentVan
brew install --cask barantutal/agentvan/agentvan
```

### Run Instantly via `npx` (macOS & Linux Browser)

With **Node.js `22+`** and **`tmux`** installed, launch the local daemon and open the authenticated browser panel in one command without cloning the repository:

```bash
npx https://github.com/barantutal/AgentVan/releases/latest/download/AgentVan-cli.tgz
```

Append `--port 4777`, `--home ~/.agentvan`, `--no-open`, or `--help` to the command as needed.

### Download Prebuilt Desktop App

Download the latest standalone installer from [**GitHub Releases**](https://github.com/barantutal/AgentVan/releases/latest) (no Node.js installation required):

- **macOS (Apple Silicon):** `AgentVan-<version>-mac-arm64.dmg` (or `.zip`)
- **macOS (Intel):** `AgentVan-<version>-mac-x64.dmg` (or `.zip`)
- **Linux (Debian / Ubuntu x64):** `AgentVan-<version>-linux-amd64.deb` (`sudo apt install ./AgentVan-*.deb`)
- **Linux (Generic x64):** `AgentVan-<version>-linux-x64.tar.gz`

On first launch, the app checks for `tmux`, `git`, `curl`, and supported agent CLIs and shows OS-specific install commands if anything required is missing.

### Prerequisites (Building / Running from Source)

- **Node.js** `22+` (only needed when running from source; packaged desktop builds bundle Electron's Node runtime)
- **tmux** (required; manages persistent agent terminals)
- **git** and **curl** (recommended; used for versioned memory, worktree orchestration, and agent lifecycle hooks)
- At least one coding agent CLI: **Claude Code** (`claude`), **OpenAI Codex** (`codex`), **Google Gemini CLI** (`gemini`), or **Google Antigravity CLI** (`agy`)

### Run in the Browser

```bash
npm install
npm start
```

On startup, the daemon prints a bootstrap link:

```text
Panel:  http://127.0.0.1:4777/auth?token=…
```

Open that link once to store an `HttpOnly` authentication cookie in your browser; after that, `http://127.0.0.1:4777` opens directly.

For development with hot reload, run:

```bash
npm run dev
```

This starts the daemon (`127.0.0.1:4777`) and Vite (`http://127.0.0.1:5173`) together.

### Run as a Desktop App (macOS & Linux)

To open the panel in its own Electron window without managing a separate daemon terminal:

```bash
npm run desktop             # Build the panel and launch the desktop app
npm run desktop:dist        # Package macOS .dmg and .zip: apps/desktop/release/AgentVan-<version>-mac-{arm64,x64}.{dmg,zip}
npm run desktop:dist:linux  # Package Linux x64 (.deb and .tar.gz in apps/desktop/release; requires Docker on first build)
```

- The desktop app starts the daemon automatically, authenticates itself, reads your login-shell `PATH` (so `tmux` and agent CLIs are found when launched from Finder/Dock), and logs daemon output to `~/.agentvan/desktop-daemon.log`.
- If a daemon is already running on port `4777` (e.g., via `npm start`), the desktop app connects to it and leaves it running on quit (`Cmd+Q`). Closing the window hides it to the Dock so notifications continue arriving; waiting session counts appear on the Dock badge.
- Packaged builds are standalone: they bundle the daemon (`esbuild`), web panel, and native modules, running on Electron's embedded Node runtime. On first launch, `apps/desktop/src/dependencies.js` checks for `tmux`, `git`, `curl`, and agent CLIs, showing OS-specific install commands if anything required is missing.
- **macOS signing:** Official GitHub Releases are Developer ID signed and Apple notarized. Local builds without a Developer ID certificate automatically fall back to ad-hoc signing (`apps/desktop/scripts/adhoc-sign.cjs`); if you transfer an unsigned local build to another Mac, allow it via **System Settings → Privacy & Security → Open Anyway** or run `xattr -dr com.apple.quarantine AgentVan.app`.
- **Automatic updates (macOS, Desktop 1.3.0+):** Signed macOS releases from GitHub Releases automatically check for stable updates 30 seconds after launch and every 6 hours, download in the background, and check for active chats/approvals/orchestrations before restarting. Manage preferences in **Settings → Updates** or via **AgentVan → Check for Updates…**. If you use Desktop 1.2.1 or earlier, install 1.3.0 manually once from GitHub Releases. Homebrew users continue to upgrade through Homebrew. See [Desktop Auto Update](21-desktop-auto-update.md).

### Provider limits ring

In the desktop and web left rail, the circular three-part indicator directly above **Settings & more** (the gear at the bottom) shows the lowest remaining quota reported by your local CLIs on this computer:

- **Top:** Codex
- **Lower right:** Antigravity
- **Lower left:** Claude

Each equal-sized slice uses green above 30% remaining, orange above 10% through 30%, red at 10% and below, and gray when a CLI is not installed, unavailable, offline, or its reading is older than ten minutes. Hover or focus the icon for a text summary, or click it to open **Provider limits** with the enlarged indicator, limiting window or Antigravity model group, local reset times, **Refresh**, and an expandable **All limits** breakdown. For Antigravity, the ring prioritizes the **Gemini Models** quota group when present; other model pools (such as Claude and GPT models) remain visible under **All limits**.

Readings refresh every five minutes while the window is visible (and on opening or returning to the window if at least one minute old). Checking invokes local provider CLIs (`codex`, `claude`, and `agy usage --json`), which may contact their services. Older or incompatible CLI versions fall back to gray. See [docs/23-provider-quota-ring.md](23-provider-quota-ring.md).

### macOS menu bar

Launch AgentVan Desktop once and close its window. The menu bar stays available until you quit with **⌘Q**. For example, **▶ 3  ! 2** means three jobs are running and two need your input.

Click the icon to see local agent terminals, chats and orchestration runs grouped by status. **Waiting for you** lists approvals, questions and orchestration decisions first. Selecting a row opens the matching session so you can review the full request before acting. The menu never approves an action.

Choose **Start Agent → agent name → project** to launch a fresh terminal with your saved model, profile and permission defaults where supported. Up to five folders from open agent terminals and recent unarchived chats appear here. **Choose Folder…** opens the macOS folder picker. The new session starts with an empty prompt.

**Running** shows elapsed time for the current terminal or chat turn, or the entire orchestration run. **Waiting for you** shows how long each request has been waiting. Times update in the background.

**Today** adds reported token counts and USD costs since local midnight for AgentVan terminals, linked chats and orchestration runs on this Mac. Completed work still counts. A linked chat and its transcript count once. Some providers only report tokens. **Partial** means some measured usage has no reported cost. **Cost unavailable** means no dollar amount was reported. Provider estimates may differ from your actual bill, especially on subscriptions.

Each active terminal, chat or run counts once. The Dock badge also tracks unread terminal results and errors, so the counts can differ. The menu bar shows just the icon when idle and a dash when the connection drops.

### Scripts Reference

| Command | Description |
| --- | --- |
| `npm start` | Builds the web panel and starts the local daemon on `127.0.0.1:4777` |
| `npm run dev` | Runs daemon and Vite dev server (`127.0.0.1:5173`) in watch mode |
| `npm run build:cli` | Bundles the standalone `agentvan` CLI package (`packages/cli/dist`) |
| `npm run desktop` | Builds the panel and opens the Electron desktop app |
| `npm run desktop:dist` | Packages standalone macOS (`arm64` + `x64`) archives |
| `npm run desktop:dist:linux` | Packages standalone Linux `x64` `.deb` and `.tar.gz` archives |
| `npm test` | Runs unit tests across workspaces |
| `npm run typecheck` | Runs strict TypeScript checks across workspaces |
| `npm run check` | Runs `typecheck`, `build`, and `test` end to end |

---

## Supported Coding Agents

AgentVan wraps each CLI through an isolated adapter without modifying your personal global CLI settings.

| Agent CLI | Transcript Indexing & Resume | Live Hooks & Memory MCP | Load Profiles & Context Inspector | Orchestrator Worker / Leader |
| --- | --- | --- | --- | --- |
| **Claude Code** (`claude`) | `~/.claude/projects/*/*.jsonl` (`--resume`) | Session-scoped `--plugin-dir` (`~/.agentvan/plugin`) | Yes (Full / Lean / Core / Custom + Inspector + `$` cost) | Yes |
| **OpenAI Codex** (`codex`) | `$CODEX_HOME/sessions` (`codex resume <uuid>`) | Lifecycle hooks + session-local MCP config override | Context token counts (no load profiles / `$` cost) | Yes |
| **Google Gemini CLI** (`gemini`) | `~/.gemini/tmp/<hash>/chats/session-*.{json,jsonl}` (`--resume`) | System defaults for hooks + MCP, optional local hooks extension | Input token counts | Yes |
| **Google Antigravity** (`agy`) | `~/.gemini/antigravity-cli/brain/<id>/.../transcript_full.jsonl` (`--conversation`) | Plugin at `~/.gemini/config/plugins/agentvan` (active only when `AGENTVAN_TERMINAL_ID` is set) | Token usage | Yes |

### Claude Code

Install via `curl -fsSL https://claude.ai/install.sh | bash` and sign in with `claude`. Hooks and the memory MCP bridge are generated under `~/.agentvan/plugin` and passed via `--plugin-dir` only to panel-launched sessions—your `~/.claude/settings.json` is never modified. Also powers background session summarization (`claude -p`) when installed.

### OpenAI Codex

Install with `npm install -g @openai/codex` and sign in via `codex login`. Choose a model ID (or leave at default), reasoning effort, display mode, and sandbox/approval policy in the launcher. Review AgentVan's hooks with `/hooks` when Codex prompts; workspace trust is never bypassed.

### Google Gemini CLI

Install with `npm install -g @google/gemini-cli` and configure your Gemini API key in **Settings → Integrations** (or export `GEMINI_API_KEY` / place it in `~/.gemini/.env`, or use Gemini CLI's local Google OAuth login). AgentVan sets `GEMINI_CLI_SYSTEM_DEFAULTS_PATH` for panel sessions to provide lifecycle hooks and memory MCP without editing `~/.gemini/settings.json`.

If Gemini reports **Skipping system defaults** because it requires root-owned files, enable live status, mobile Continue, tool reviews and questions with the local hooks extension. Start AgentVan once, review `~/.agentvan/gemini-hooks/hooks/hooks.json`, then run the following command and confirm the link in Gemini.

```sh
gemini extensions link "${AGENTVAN_HOME:-$HOME/.agentvan}/gemini-hooks"
```

Open a fresh Gemini tab in AgentVan. The link follows updates to the generated extension. It forwards lifecycle events only in AgentVan terminals and does not configure memory MCP or authentication. To remove the link, run `gemini extensions uninstall agentvan-hooks`.

### Google Antigravity CLI

Install with `curl -fsSL https://antigravity.google/cli/install.sh | bash` (shares credentials with Antigravity App via your system keyring or signs in on first run). The launcher discovers models from `agy models` grouped by family with per-model effort levels and execution modes (`auto`, `accept-edits`, `plan`, `manual`). Hooks fire only when `AGENTVAN_TERMINAL_ID` is present, leaving standalone `agy` runs untouched.

---

## Prompt templates

Open **New chat** or **New session** on desktop, or **New chat** or **New task** on a phone. Choose a project, agent and settings. With an empty prompt and no attachments, tap **▶ Review diff**, **▶ Run tests** or **▶ Git recap** to start immediately. The usual permissions and confirmation prompts still apply.

To preview a template, open **Manage**, select its name and choose **Use in draft**. You can edit the text and add files before sending. To save your own, type a prompt, choose **Save prompt…**, give it a name and select **Save template**. Open **Manage** to edit or delete saved templates.

Templates store only a name and up to 4,000 characters of plain text in this browser or app. They are available across projects on the same origin and do not sync between devices. Keep secrets out of templates. Clearing local site data removes them.

## Orchestrator Mode

Open **Orchestrator** from the left rail or **the terminal launcher → Open Orchestrator** to coordinate complex Git changes across one or more CLIs:

1. Select a Git repository on a named branch, describe the goal, pick a lead CLI/model, and choose which CLI accounts and resource ceilings (`parallel` workers, task timeout, max retries, paid spend limit, token ceiling) apply.
2. Review the leader's proposed task breakdown. Choose **Edit plan** to add tasks, reassign agents, adjust file ownership and dependencies, or change acceptance checks in the visual editor or JSON view. Approve the plan to start execution.
3. Independent tasks execute in isolated Git worktrees while the **Live Agent Board** streams steps, token telemetry, provider-reported cost, and quota status (rerouting pending work automatically if an account hits a rate/quota limit).
4. Use **Steer agent** at any time to interrupt a running worker with updated guidance or queue instructions for its next turn. If an acceptance check fails on the integrated tree, the leader triages the failure and proposes a scoped repair within approved file boundaries.
5. Inspect the final combined diff and passing check evidence, then click **Approve local delivery** to apply the patch to your working tree. Reopen **Previous runs** at any time to inspect or resume paused work.

Optional **Connected accounts** (**Settings → Integrations → Connected accounts**) let you authorize read-only Gmail, Google Calendar, and Slack OAuth integrations (encrypted locally) and grant specific agents lookup access per run. Full details and benchmark scripts: [docs/11-orchestration.md](11-orchestration.md).

---

## Chat

In a long chat or subagent conversation, click the top arrow to jump to the beginning or the bottom arrow to return to the latest reply and follow new messages. Click anywhere on the scrollbar or drag its handle to move quickly through the conversation. With the scrollbar focused, use **↑** and **↓** for small steps, **Page Up** and **Page Down** for larger steps, or **Home** and **End** to jump to either end.

Click a file link in an agent reply to preview the file at the referenced line. Relative links use the conversation folder. Absolute links can also open files in other known AgentVan projects. If no project matches, the path appears beside the link so you can copy it. Choose **Back** to return to the conversation.

### Image previews in agent replies

For automatic previews, open the project at its real directory path. A saved chat or session folder that resolves through a symbolic link cannot authorize reads from the target directory. Previously saved chat images remain available locally.

Assistant replies in desktop Chat, web Chat, session transcripts, paired phones and paired remote desktops render inline previews for authorized local PNG, JPEG (`.jpg`/`.jpeg`) and WebP images. Both standard Markdown images (`![Caption](./screens/shot.webp)`) and ordinary Markdown links (`[📱 New design](./screens/shot.png)`) are recognized while preserving the original Markdown for copying, quoting and search. Code links with line numbers (`[Source](src/view.ts:42)`), inline/fenced code examples and HTTP(S) links stay unchanged—AgentVan never fetches remote URLs automatically.

- **Responsive cards & gallery:** Previews render up to `480 × 360` CSS pixels with aspect-ratio preservation (`object-contain`), keeping portrait screenshots whole without enlarging small originals. Consecutive images in a reply group into a responsive gallery in source order. Each card shows its caption (or filename fallback), verified format, intrinsic dimensions, **Expand** and **Download**.
- **Lightbox viewer:** Click any preview or **Expand** to open a full-screen accessible modal fitted within 90% of the viewport. Supports Fit (`0`), Original 100% (`1`), Zoom In/Out (`+`/`-` and mouse wheel), drag-to-pan when zoomed, touch pinch-to-zoom and swipe, Previous/Next (`←`/`→`) within the message, **Download** and Escape / backdrop close. Closing restores trigger focus, scroll position and any unsent draft.
- **Authorization & per-turn temporary screenshots:** Model-generated paths are untrusted. Automatic reads are restricted to the conversation's authorized project directory (rejecting path traversal, `.git`, sensitive files, symlink escapes and distinct projects) or to the private per-turn output directory supplied to agent processes via `AGENTVAN_TURN_OUTPUT_DIR` (mode `0700`). Arbitrary paths such as unregistered `/tmp/...` files are never read automatically; on desktop and web you can choose **Import image…** to attach a local file explicitly by bytes.
- **Limits & verification:** Every image is verified on the daemon by magic bytes and structural decodability (not filename extension) with ceilings of **16 MiB** per image, **8192 × 8192** max side, **33.5 megapixels** max pixel count, **24** previews per message and a **512 MiB** managed artifact storage budget. Responses set the verified `Content-Type`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox` and `Cache-Control: private, no-store`.
- **Storage, persistence & cleanup:** Authorized screenshots from live turns are captured eagerly before producer cleanup—even when no UI window is open—and stored atomically under `~/.agentvan/artifacts/blobs/` (directories `0700`, files `0600`) deduplicated by SHA-256 while checking access independently per conversation. Reusing a source filename in a later turn never overwrites earlier messages. Archiving and restoring chats preserves managed artifacts; removing session history (`DELETE /api/history`) or permanently deleting a conversation garbage-collects unreferenced managed blobs while leaving project source files untouched. Daemon startup sweeps abandoned `turn-outputs/` directories, interrupted `.tmp` writes and orphan blobs. Older uncaptured messages resolve lazily when their source file still exists, or display a clear unavailable state with explicit **Import image…** recovery (deleted, uncaptured files cannot be reconstructed from a link).

Run `npm run desktop:preview` to try this checkout alongside a running installation. It opens Electron on local port 4787 with a separate `~/.agentvan-chat-preview` profile and tmux socket. Both installations still use the same local CLI accounts, native transcripts and project files.

In **Sessions**, choose **New session** to open the terminal launcher. In **Chats**, **+** opens a new chat. To change how an empty workspace opens, use **Settings → Agents → New session defaults → Open new sessions in**. Existing chats, terminals and outstanding approvals stay in place.

Open **Chats** to return to the last conversation you opened on this device. If you haven't opened one yet or the last one is archived or missing, a new chat opens. Choose **New chat** to start fresh. Choose a folder from **Recent**, browse or type a path, then select an available agent and model. The agent and model stay with the conversation. Press **Enter** to send and **Shift + Enter** for another line. Chat uses local CLI accounts. Codex requires a ChatGPT login.

- **Project chats** are grouped by project. Linked Git worktrees stay grouped under their parent repository with a branch label on each chat. Use **+** beside a project to start a chat in that project. Archive one chat or all inactive chats in a project to move them to **Archived**. Restore them there or send a message to bring a chat back. Archiving keeps the conversation history intact.
- **Current checkout / Worktree** shows the selected branch and other existing Git worktrees. It refreshes on window focus and every five seconds while the page is visible. Choosing a linked worktree keeps the parent project folder selected above while running the new chat in that worktree. Existing chats stay in their original checkouts.
- **Attach files** accepts files from the picker, clipboard or drag and drop on desktop and web. Attach up to four files per message: PNG, JPEG, WebP or small UTF-8 text files stay inline (up to 4 MiB combined and 128 KiB combined text for providers that support attachments). In regular local desktop and web **Claude Chat** turns, UTF-8 text files (such as TXT, CSV and logs) can be up to **20 MiB per file** and **20 MiB combined** (counting inline bytes too). Large text files upload when you click **Send** (with progress and cancellation) into a temporary private copy readable by Claude for that single turn only, then deleted when the turn ends. Follow-up turns require reattaching the file for fresh access. Remove files before using the terminal launcher, slash commands or switching to another provider. File contents go to the selected provider when you send.
- **PDFs in desktop Chat** work as local file paths with Claude Code, Codex, Antigravity and Gemini. Drop a saved PDF into the message or use **Insert file path** (the link icon) for any local file. The quoted path replaces the selection or appears at the cursor. You can edit it before sending. The paperclip and file paste also insert PDF paths when available. Images and text files keep their usual attachment behavior.
- **Sharing a path** sends the full path as message text. It uses no attachment slots and grants no extra permissions. The agent needs access to the original file and a way to read PDFs. If the path is temporary or unavailable, save the file on the agent’s machine. In a browser, paste the full path in quotes, for example `"/Docs/Q4 report.pdf"`. If access fails, paste the relevant text instead.
- **External file path hints (Claude Chat)** recognize standalone paths for potential attachments outside the current project in your draft using text alone (never reading disk automatically). PDFs and paths added with **Insert file path** skip the attachment prompt. Choose **Attach file** to select the file explicitly through the system picker, **Send as text** to send the path string without attaching a copy, or **Cancel** to keep editing your draft. If you pick a file with a different name, AgentVan asks you to confirm before replacing the path in your message with an attachment label.
- **Folder references** on desktop let you drag a folder into the message to insert its full path as an `@` reference. This leaves the working directory and permissions unchanged and does not upload the folder contents. On the web, paste the folder path manually.
- **Supervised** is the default for new Codex chats. Review a patch or an elevated command with **Allow once**. Separate filesystem and network requests show the requested rights and offer **Allow for this turn**. Review these requests on desktop or web. An elevated command can run outside the sandbox. A turn grant may cover multiple actions.
- **Claude tools** defaults to **Full** in new desktop and web chats. Confirm before sending the first message or choose **Files** for basic file tools and phone follow-ups. **Core** adds shell and web, **Lean** adds subagents and Chrome, and **Full** includes configured MCP servers. The selection applies to the next message and follow-ups. Review each tool request on desktop or web. See [Claude tool profiles](16-chat-providers.md#claude-tool-profiles).
- **Codex tools** defaults to **Full** in new desktop and web chats. Confirm before sending the first message to include available browser tools, apps, plugins and MCP servers. Choose **Local** for files and shell, **Core** to add live web search or **Lean** to also enable subagents. Enabling subagents in an existing chat starts a new native thread with conversation excerpts. Choose **Full** with **Supervised** to keep command and access review enabled. The separate **Full access** permission changes the sandbox for one turn. See [Codex tool profiles](16-chat-providers.md#codex-tool-profiles).
- **Ask before edits** reviews edits without saved rules and blocks Codex command escalation and extra access. Existing chats keep their mode. **Read only** limits Claude to file inspection and questions and blocks edit approvals for both agents. Permission changes apply on the next message.
- **Accept edits** automatically accepts eligible project edits for Claude Code and Codex. Unverified paths go to manual review. Codex still asks for commands requiring extra permissions unless a saved rule applies.
- **Auto** delegates Codex approval decisions to its native reviewer. It may grant access without asking you.
- **Full access** requires a separate confirmation. Codex can run commands outside the sandbox, change files and use the network without prompts. This mode lasts one turn and returns to **Supervised** before any queued message. Other modes persist for follow-ups.
- **Project permissions** (sliders beside the permission mode) sets the default for new chats with this agent in the selected project and its linked Git worktrees. Saved file and command rules stay scoped to the exact checkout folder. Choose **App default** to reset it. Existing conversations keep their mode.
- **Always allow in project** appears for eligible single-file edits and a limited set of exact Codex commands. Confirm only in trusted projects. Saved commands can run outside the sandbox even if scripts change. Use **Project permissions → Revoke** to require review again.
- **Suggest agent** appears beside the model picker in plain, local, text-only new chats after you enter a draft. Click it to check installed Chat agents, advertised reasoning effort levels and current Claude Code / Codex usage windows without sending your prompt, project path or files in the lookup. Review the rationale, optionally override the detected task type without another lookup, then choose **Apply** to update the draft selection (preserving your draft text, read-only mode, permissions and tool profile) or **Keep current**. **Send** remains a separate action. See [Smart Agent Routing](22-smart-agent-routing.md).
- **Second opinion** is available in local Codex, Claude Code and Antigravity chats. Choose a different installed reviewer from Codex, Claude Code, Antigravity or Gemini. Gemini Chat is read-only, so Gemini can only review. Choose a model and, where supported, its reasoning effort. For example, in Antigravity Chat select Codex, pick a model and set **Effort** to **High**. Choose **Review next turn** or **Auto-review this chat**, read the disclosure and confirm. The default is **Off**.
- In **Review scope**, **Auto** starts with reported edits from the successful local turn (20 files and 64 KiB). Check **Allow working tree review** to include the entire working tree if either limit is exceeded. Without permission, the card offers **Review working tree** for one confirmed review. **This turn only** always stays within the turn. Reported edits can include full file writes and miss shell and subagent edits. Automatic reviews skip phone submissions, slash commands, queued messages, stopped turns and failed turns.
- After a turn finishes, choose **Working tree**, **Current branch** or **Pull request** and click **Review now** for a one-time comparison. Working tree includes staged, unstaged and non-ignored new files, including unrelated edits. Current branch compares committed changes against the merge base with a local or remote-tracking branch such as `origin/main`. Pull request requires a chat at the repository root, a signed-in GitHub CLI (`gh`) and a PR number.
- Use **Custom instructions** to focus the review. Saved preferences retain these instructions. Project comparisons cover up to 128 files and 1 MiB of annotated changes. Large reviews may use multiple paid calls. For working tree and branch reviews the reviewer can request related tracked source files.
- **Show patch** displays a cited excerpt for up to 15 minutes. **Add to draft** quotes feedback without sending it. **Dismiss** hides a finding. Turning review off or switching reviewers cancels outstanding reviews for that chat. See [Agent Review Agent](24-agent-review-agent.md).
- **Fable** uses Claude Code's `fable` model alias. Access depends on the local Claude account.

**Continue a session in Chat.** Select an agent terminal or History entry, then click **Continue in chat** in the header. Existing chats reopen directly. For eligible Claude Code and Codex sessions, review recent messages and send a follow-up to create an independent copy with native history in the same folder. The original session remains available. **Reopen last chat** returns to a previous continuation.

**Use summary instead** prepares editable context from local records. This is also the fallback for other agents, a change of provider, or unavailable history. **Use AI summary** can run the configured summarizer and consume quota. Check the selected provider and edit the draft before sending. A session that is still working can change files in the shared project.

**While the agent works**, press Enter or select **Queue** to send a text follow-up after a successful turn. Remove waiting messages from the queue above the composer. Stopping or interrupting the turn leaves unsent messages available to add to your draft. **Steer** sends text to the current Codex turn when no blocking decision is pending. Queue and Steer accept text only.

**Drafts.** Switch between existing chats in the same window without losing text or selected files. Drafts stay in memory until sent, cleared or the page closes or reloads. After an interruption, **Unsent** entries remain available on desktop even after another turn. **Add to draft** copies the text. **Remove** dismisses the entry.

**Find and reuse.** Search by chat title, folder or agent. Pin frequent chats on each device. Choose **Quote** to append a reply or selected passage to your draft. On desktop, use ↑ and ↓ in an empty message to recall earlier prompts. Type `@` and part of a filename, then use Tab to insert a project-relative path. This inserts text only. Use the paperclip to attach file contents.

**Questions** can contain up to four prompts. Review options, select multiple answers when supported, or write a custom answer where allowed. With the form focused, use number keys to select options and Cmd/Ctrl + Enter to advance or submit. Choose **Attach to answer** inside a custom answer to send images or UTF-8 files, with or without text. The whole form shares the four-file, 4 MiB and 128 KiB text limits. Use **Back** to revise earlier answers. Answers are stored with their questions in the conversation. Never enter secrets.

Find questions and approvals under **Needs you**. Requests that pause work take priority over background questions. Review each request separately. Answering a question never grants access. **Stop** interrupts the current turn. Completed edits remain in place. Open a conversation under **Chats** or choose **Open chat** from History. If the daemon restarted during work, review the project, enter a new message and choose **Resume & send**.

Open **Changes** for the [chat workspace](17-chat-workspace.md). Review staged and unstaged changes, open **Context** for memory and orchestration, or choose **Handoff** to review a message for the other agent. The terminal icon opens a shell drawer in the chat folder.

Claude Code and Codex support question forms and file changes. Codex starts with a read-only sandbox unless you explicitly confirm Full access. Antigravity is available in the terminal workspace, not Chat. Existing Antigravity chat messages remain readable and can be handed off, but cannot be continued. See [provider coverage and phone access](18-chat-mobile.md). Use the terminal workspace for other permissions, custom tools and MCP. Messages are stored in AgentVan's local database and the agent's native session history. See [the chat design](15-chat-preview.md) and [provider differences and recovery](16-chat-providers.md).

---

## Desktop machines

Open **Machines** in the desktop app’s left rail to see this computer and shared chats on other computers. Each agent runs on its host. Leave the host awake with AgentVan running.

Each card shows average CPU usage across cores, physical RAM in use (including caches), and disk usage on the volume holding AgentVan data. The view refreshes about every five seconds. A dash means the reading is still warming up, the machine is offline, or its version does not provide the metric. Paired desktops receive percentages only. In containers the operating system may report host usage instead of container limits.

1. Join both computers to your private Tailscale network. On the host, follow [Mobile approvals](#mobile-approvals) to enable private HTTPS access. Choose **Pair phone** to generate a one-time code.
2. On the other desktop, open **Machines → Add machine**. Enter the host’s private HTTPS address including its port and the eight-digit code.
3. On the host, find **AgentVan Desktop** under **Settings → Mobile approvals**. Expand **Chats** and share a folder. Enable **Allow Continue** for replies, stopping turns, questions and eligible file reviews. Enable **Allow new chats** on a folder to start work there.
4. Search across machines or filter by host. Select a local chat to return to the local workspace. Select a remote chat to view its history and available actions. **New chat** on a remote machine lets you pick a shared folder, agent and model.

The list refreshes while **Machines** is open. Remote messages use the paired interface’s text limits. Some tools and approval requests require the host desktop. Text drafts stay in memory on this desktop, separately for each pairing and chat. If secure storage is unavailable, **Session only** means you will need to pair again after quitting.

Use **Forget** to remove a local pairing. Revoke the corresponding device on the host to invalidate access. Neither action stops work on that computer.

### Cross-machine handoff

To start from iOS or Android, see [Hand off a chat from your phone](20-mobile-apps.md#hand-off-a-chat-from-your-phone). Each host needs a separate pairing with the phone.

Use the desktop app to continue a task on this computer, on a paired computer or between two paired computers. Update AgentVan on the participating machines and check that the destination already has the right checkout. Remote machines need **Allow Continue**. On a remote destination, enable **Allow new chats** for the project folder as well.

1. Finish or stop the current turn and resolve any queued messages. In a local chat, open **Handoff → Continue on another machine**. In **Machines**, use the machines icon beside a local chat or open a remote chat and select **Continue on another machine**.
2. Choose a different computer, agent, model and project folder. If the agent differs from the original, check the selection before sending.
3. Review the editable message in **Preview** or **Edit** view. AgentVan builds the draft locally from the original request and bounded recent excerpts, up to 3,500 characters in Smart mode (or 4,000 in Detailed mode for a local source), masking recognized secret patterns before clipping. Remove any remaining sensitive details and add missing context or instructions.
4. For a message alone, select **Start on destination**. To bring code too, follow [Transfer Git changes](#transfer-git-changes) below. AgentVan checks the source again and opens a new chat with your reviewed message. A read-only chat supports text only and stays read-only on the destination. Other handoffs start in Ask mode.

The original chat stays available. The handoff excludes attachments, tool logs, agent sessions and running processes. Text you leave in the message, including any pasted code or paths, goes to the destination agent. If delivery is uncertain, check the destination before using **Retry handoff** in the same dialog.

Open **Machines → Overview → Recent handoffs** to revisit either chat while both are accessible. This desktop remembers up to 20 pairs of machine and chat IDs and shows up to five matching pairs. Forgetting a machine clears its links here.

#### Transfer Git changes

Use two existing Git checkout roots at the same commit. A clean worktree on the destination works well. Commit history, branches and untracked source files stay on the original computer. To include a new text file, stage it on the source before reviewing the diff.

1. On each remote host, go to **Settings → Mobile approvals → AgentVan Desktop → Chats**. Enable **Allow Git handoff** for the exact folder. This is off by default. With Continue, the paired device can read tracked edits. With **Allow new chats** as well, it can write changes without an additional prompt on that host. Only grant this to a trusted device.
2. In the desktop handoff dialog choose the destination folder and select **Review Git changes**. The destination must have no staged, unstaged or untracked files. The check sends the base commit ID ahead of the patch.
3. Inspect the whole diff for sensitive content, deletions and edits unrelated to the chat. It combines the staged and unstaged changes against HEAD. AgentVan accepts up to 50 regular text files and 96 KiB of diff. Unsupported changes such as binary files, symlinks, permission changes and detected secrets block the entire transfer. You can still send just the message.
4. Check the box naming the destination, then select **Apply and start**. AgentVan compares the source with your preview and checks the destination again. It applies the changes before starting the agent. Existing files have unstaged edits and new files appear as untracked. Neither computer gets a new commit.

Avoid concurrent edits during the transfer. If the connection drops, inspect the destination with `git status` and `git diff` and check for new files. Applied changes remain there even if chat creation fails. After a confirmed apply, **Retry handoff** retries only the chat.

---

## Memory & Session Summaries

### Switch Agent

In a terminal or a transcript under **History**, choose **Switch Agent** and select Claude Code, OpenAI Codex, Google Gemini, or Antigravity. Review the draft, edit the next steps, check the target model and permissions, then choose **Start with …**. This opens a fresh session in the same directory. Stop any ongoing edits first, as the original terminal stays open.

AgentVan prepares the draft locally (without calling a model) from bounded conversation history anchored on the first and latest requests, an existing summary when available, and a short Git status. Choose **Smart** (default) or **Detailed** to adjust the budget for the destination, or select **Generate AI summary** to request an optional structured summary (automatically excluding an exhausted source provider).

Review the draft in **Preview** or **Edit** view before starting. AgentVan masks recognized secrets before clipping, preserves complete Markdown blocks instead of splicing across tables or code fences, validates terminal character and shell-quoted byte limits, and protects unsaved manual edits when refreshing or switching modes. Check for private text and filenames before sharing the draft with a different provider. The new agent receives only the reviewed prompt and has its own session history and permissions.

### Session summaries

When you request a summary, AgentVan saves the result under `~/.agentvan/memory/projects/<project>/episodes/`, and displays it above the transcript. The summary covers goals, decisions, completed work and open items. AgentVan excludes raw tool outputs and masks recognized secrets.

In **Settings → Memory & Summaries**, choose Claude Code, Codex, Gemini CLI or Antigravity and a model. Summaries run on request and do not generate memory proposals.

### Find a past decision

Press **⌘K** or **Ctrl+K** and search for a term with at least three characters. **In summaries** searches titles, goals, completed work, decisions, open items and file names across projects. Select a result to open the summary with matching terms highlighted. Saved summaries remain searchable when no summarizer is available. Removing a session from History also hides its summary from this search.

### Import Claude Code memory

In **Memory → Overview**, find a project under **Built-in memory** and choose **Import to AgentVan**. Expand a record to preview its contents, select the records to copy and confirm the destination. You can also import from an individual record.

The copies become active immediately. Choose **Global** only for information agents in every project should be able to read. AgentVan skips names already in the destination and reports any skipped files. This is a one-time copy. Claude Code keeps its files, index and settings.

### Review with agent

Open **Memory → Review with agent** to clear a backlog of proposals. Filter the inbox first or select projects and individual records in the review panel. Choose Codex or Claude Code and a model.

- **Preview decisions** shows the reasons, supporting evidence and proposed edits. Uncheck any items you want to handle yourself, then apply the selected decisions.
- **Review and apply** lets the agent approve, edit and approve, or dismiss eligible proposals as each batch finishes. **Needs you** keeps uncertain decisions, global changes, archives and changes to existing rules in the queue.
- **Undo** restores an individual proposal or a whole run without overwriting later edits. A dismissed proposal can be suggested again.

The selected provider can receive short excerpts from user messages, related memories and matching lines from committed code. Choose **Without code excerpts** to omit repository content. See [review rules and local history](12-memory-review.md).

### Memory Store & MCP

1. Open the **Memory** tab in the left rail (a dot marks pending proposals; hover it for the count).
2. Inspect each proposal's rationale, verified user quote, and source session, then **Approve**, **Edit**, or **Reject** (rejected proposal names are not re-proposed).
3. Use **New record** to add durable preferences or project rules directly, or toggle approval requirements in **Settings** if you prefer immediate agent writes/archival.
4. Panel-launched sessions can search and read approved records in their project and global scopes—and propose additions, updates, or archives—via MCP tools. Every change in `~/.agentvan/memory` is recorded as a local Git commit and remains editable in any text editor. Details: [docs/02-memory-format.md](02-memory-format.md), [docs/05-memory-store.md](05-memory-store.md).
5. Browse, search and [import Claude Code memory](#import-claude-code-memory) from `~/.claude/projects/*/memory`.

> Note: Automatic session-start digest injection and prompt-time hints are designed ([docs/03-injection.md](03-injection.md)) and planned next; today agents pull memory on demand via MCP tools.

---

## Spending Fewer Tokens

- **Lean & Core profiles:** Starting a Claude Code session with **Lean** (the default) skips heavy auxiliary built-in tools and unused MCP servers, cutting initial context roughly in half (e.g., `52,853 → 25,569` tokens in measured interactive sessions; `16,431` on **Core**). Pick **Full** when you need connectors like Slack, Gmail, Grafana, or Artifact. Details: [docs/06-lean-profile.md](06-lean-profile.md).
- **Per-session custom selection:** Expand **Extra / Advanced settings** in the launcher to toggle individual built-in tool groups, `claude.ai` connectors, local MCP servers, and plugins (e.g., *Lean + Jira only*). Details: [docs/10-session-load-selection.md](10-session-load-selection.md).
- **Project settings:** Permanently disable heavy tools, MCP servers, or plugins a project never needs from **History → ⋯ → Project settings**. Writes atomically to that project's `.claude/settings.local.json` (benefiting external terminal sessions too). Details: [docs/09-settings-management.md](09-settings-management.md).
- **Resume & compact warnings:** Returning to a >100k-token session after an hour of inactivity warns you before rewriting the expired prompt cache, offering **New session from summary** or `/compact`. Details: [docs/07-resume-warning.md](07-resume-warning.md).
- **Context inspector:** Click **Context breakdown** in a transcript or the token counter in the terminal header to inspect startup load, growth over turns, cold-call cache rewrites, and largest context items. Details: [docs/08-context-inspector.md](08-context-inspector.md).
- **Usage measurement:** Run `python3 scripts/token-usage.py` to report real startup loads, profile distributions, and cache rewrites from local transcripts.

---

## Session Switcher & Keyboard Shortcuts

Click the switcher icon next to the grid button to search open agent sessions by title, workspace path, Git branch, or agent CLI. Preview pending questions or latest replies with `↑` / `↓` without clearing unread state.

| Action | macOS Desktop | Browser & Linux |
| --- | --- | --- |
| New CLI session in Sessions, new chat in Chats, new shell in Terminals | `Cmd+T` | `Ctrl+T` when available |
| Next / previous visible session | `Ctrl+Tab` / `Ctrl+Shift+Tab` | `Ctrl+Shift+→` / `Ctrl+Shift+←` |
| Open recent sessions | `Cmd+E` | `Ctrl+Shift+Space` |
| Jump to next session waiting on you | `Cmd+Shift+J` | `Ctrl+Shift+↓` |

`Ctrl+Tab` also works in the Linux desktop app. Plain shell terminals remain separate from agent session cycling.

---

## Architecture

```text
Browser / Electron Window (React + Vite + Tailwind + xterm.js)
        │  HTTP + WebSocket (cookie token + Host/Origin checks)
Daemon (Node 22 + Fastify, bound to 127.0.0.1 only)
 ├─ Terminal manager   ── node-pty ── tmux (-L agentvan) ── agent CLIs & shells
 ├─ Agent adapters     ── Claude Code · OpenAI Codex · Google Gemini · Antigravity
 ├─ Event intake       ◄── CLI lifecycle hooks (local HTTP POST via curl)
 ├─ Transcript index   ◄── incremental tailing ──► SQLite + FTS5 (~/.agentvan/agentvan.db)
 ├─ Memory & MCP       ── Git-backed Markdown (~/.agentvan/memory) + POST /mcp
 └─ Orchestrator       ── isolated Git worktrees + task planner + verification loop
```

| Directory | Contents |
| --- | --- |
| `packages/shared` | Shared TypeScript types, DTOs, context-weight rules, and search folding |
| `apps/daemon` | Local Fastify server, SQLite/FTS5 store, `tmux`/`node-pty` manager, memory engine, MCP server, and orchestrator |
| `apps/daemon/src/adapters` | CLI adapters for Claude Code, OpenAI Codex, Google Gemini, and Google Antigravity |
| `apps/web` | React + xterm.js web control panel |
| `apps/desktop` | Electron desktop wrapper, dependency setup screen, and macOS/Linux packaging scripts |
| `docs` | Architecture and design decision documents (`01`–`11`) |
| `scripts` | `node-pty` postinstall helper, token-usage analyzer, live CLI verifier, and orchestration benchmark |

---

## Mobile approvals

[iOS and Android companion apps](20-mobile-apps.md) share the paired phone interface. Both include native chat switching, voice input and a home screen widget. The web app also supports browser dictation where available. Offline text delivery is opt-in and requires keeping the page open.

Mobile access starts disabled. Use the companion app or a phone browser while AgentVan runs on an awake computer. Both devices need access to the same private Tailscale network. The desktop terminal stays local.

1. In **Settings → Mobile approvals**, copy the command for your computer. Check that the HTTPS port is free with `tailscale serve status`. With the default AgentVan port, run `tailscale serve --bg --https=8443 http://127.0.0.1:4778`. Use [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve) with HTTPS, never Funnel. Restrict access to your devices in Tailscale.
2. Paste the resulting private URL (such as `https://mac.example.ts.net:8443`) into Settings, click **Enable**, then **Pair phone**. Keep the QR and code private. Each code expires after five minutes or five failed attempts.
3. In the native app, choose **Scan QR code** to fill in the URL and code, or **Enter URL manually**. Verify the host and tap **Pair this device**.
   For browser access and optional push alerts, pair the web app separately with a fresh code. On iPhone, use Safari → Share → Add to Home Screen, open the installed web app and enter the code shown on the computer. On Android, open the link in Chrome and optionally install it. Tap **Pair this device**. Under **More**, tap **Enable notifications**, then **Send test notification**. Browser push services deliver generic alerts with opaque IDs.
4. Launch or resume a fresh tab in AgentVan to load the hooks. Keep the CLI's usual hook trust and approval checks enabled. For Claude Code and Codex, review the tool, directory and full input on the phone before tapping **Approve once** or **Reject**.

**Chats** opens first on the phone. Use **Sessions** for CLI tabs, **Review** for changes and runs, and **More** for device status, usage and notifications. **Needs you** on either Chats or Sessions brings pending chat and terminal decisions together.

**Chat sharing.** Under the paired device on desktop, open **Chats** and allow an exact project folder to share its past and future chats. **Allow Continue** enables messages, stop, answers and eligible file decisions for shared chats.

**Start a new chat.** Enable **Allow Continue** for the phone and **Allow new chats** beside the shared folder on desktop. On the phone, select **Chats → + New chat**, choose the project, Claude Code or Codex, and a model. Enter a message or attach files and tap **Start chat**. The conversation also appears on desktop. Expand **Activity** to see tool names. Tap a chat notification to review a pending question or edit. See [phone controls and restrictions](18-chat-mobile.md#share-an-existing-chat-with-a-phone).

**Continue in Chat.** If a shared chat used desktop-only tools or automatic permissions, enable **Allow Continue** and wait for the turn to finish. Tap **Continue with safe permissions**, write your reply and tap **Send safely** while connected. This switches the chat to Claude **Files** or Codex **Local** with **Ask before edits** until you change it on desktop. Chat accepts multiple lines and up to four images or text files. During compatible working turns, tap **Queue** for the next turn or **Steer** to guide Codex immediately. Both take text only. Terminal sessions keep their separate single-line controls.

**Continue on phone.** Choose the phone icon in a desktop chat to open its link or QR code. The phone must already have access to the folder. Tap **Follow** or **Enable alerts** to receive a notification when the chat finishes, stops or fails. Tap **Following** to turn off alerts for that chat. [Phone access and alerts](18-chat-mobile.md#share-an-existing-chat-with-a-phone) explains how device permissions apply.

<details>
<summary>Preview Chats on a phone</summary>

<img src="assets/mobile-chats.png" width="260" alt="Chats with one pending question, a working agent and recent conversations">
<img src="assets/mobile-new-chat.png" width="260" alt="New chat with project, agent, model and first message">
<img src="assets/mobile-chat-question.png" width="260" alt="A Codex conversation with a pending question and two choices">

</details>

**Gemini and Antigravity tool reviews.** In desktop **Settings → Mobile approvals**, enable **Review Gemini and Antigravity tool calls on paired phones**. This is off by default and applies to all paired phones. It pauses supported commands and file changes for up to two minutes before the CLI checks its normal permissions, including in auto mode. Read the directory and full arguments before deciding.

| CLI | Supported tools | Phone decision |
| --- | --- | --- |
| Antigravity | `run_command`, `write_file`, `edit_file` | **Approve once** requests one-call approval under [Antigravity’s explicit permission rules](https://antigravity.google/docs/hooks/?tab=cli). **Reject** blocks this call. |
| Gemini | `run_shell_command`, `write_file`, `replace` | **Pass to Gemini** lets [Gemini’s normal checks](https://geminicli.com/docs/hooks/reference/#beforetool) run. It may ask again on desktop. **Reject** blocks this call. |

On timeout, disconnect or release, the hook returns no decision. A CLI that would normally run the tool automatically can still do so. If Gemini skips system defaults, see [Gemini CLI setup](#google-gemini-cli).

<details>
<summary>Preview a phone approval</summary>

<img src="assets/mobile-approval.png" width="320" alt="AgentVan phone view showing a Codex request to run npm test, with Reject and Approve once buttons">

</details>

**While you're away.** The phone lists open agent tabs. **Conversation** starts with the latest 12 indexed messages. Scroll up inside it or tap **Load earlier messages** to read older pages. The phone shows up to 4,000 characters per message and marks shortened text. Plan reviews, unsupported dialogs, missing inputs and previews over 32,000 characters stay on the computer. A mobile response goes to the matching live hook. Other CLI policies may still block the action.

**Follow a session.** Open a session and tap **Follow** or **Enable & follow**. This phone will receive an alert when the agent finishes a turn, reports a failure or stops mid-turn. An interrupt also counts as a stop. Tap the alert to open the session while its tab is still active. A finished turn can still require more work. Alerts depend on the agent's lifecycle signals and Web Push or [iOS push delivery](20-mobile-apps.md#alerts).

- Tap **Following** to stop alerts for that session. Following applies to the current session and tab on this phone. A new session in the same tab starts with alerts off.
- **Turn off notifications** pauses all alerts on the phone, preserving follow choices. **Pause approvals** on desktop affects only approval and question routing.
- With **Review** access, the session shows tracked files and line counts when you open it and after a turn. The snapshot compares the granted folder with `HEAD` and includes other work in that folder. Tap **Review project changes** to inspect the diff.

<details>
<summary>Preview turn alerts, changes and conversation history</summary>

<img src="assets/mobile-tracking.png" width="300" alt="A followed phone session with a working tree summary, conversation and follow-up field">

</details>

**Check battery and usage.** On the phone’s **More** screen, expand **Usage limits** to see the latest reported percentages, reset times in your local time zone and laptop charging status. Any paired phone can see these details. Battery readings refresh about every 30 seconds while the phone is connected. The panel hides battery information when macOS or Linux reports no usable laptop battery.

- Codex limits come from new usage records in AgentVan sessions. Claude Code reports its five-hour and weekly windows through its [status line](https://code.claude.com/docs/en/statusline). Launch or resume Claude Code in AgentVan after pairing. This requires `/usr/bin/jq` and `/usr/bin/curl`. AgentVan skips this integration if a user or project status line is already configured.
- These are snapshots. Check the report time, especially after switching accounts or using another device. Expired windows disappear until the CLI reports again. AgentVan makes no additional provider requests. Gemini and Antigravity limits are unavailable.

<details>
<summary>Preview battery and provider limits on a phone</summary>

<img src="assets/mobile-usage.png" width="320" alt="Example phone view showing laptop battery, Codex and Claude Code usage percentages and reset times">

</details>

**Continue a session.** In desktop **Settings → Mobile approvals**, choose **Allow Continue** next to a trusted phone. This is off by default, including for phones paired before the upgrade. Refresh the phone if needed. Use **Disable Continue** to remove this access while keeping approvals.

- In a **Ready** Claude Code, Codex, Gemini CLI or Antigravity CLI session, review recent messages, then use **Send message** to reply to the agent or give it the next instruction. Enter up to 1,000 characters on one line. AgentVan checks for an empty prompt and verifies the visible text before submitting it. If the CLI is displaying a dialog, a local draft, or an unfamiliar layout, check the desktop. An unconfirmed message can remain as a draft.
- For supported Claude Code `AskUserQuestion`, Gemini `ask_user` and Antigravity `ask_question` requests, tap **Answer** and choose options or write your own response. Gemini also supports yes/no and free-text questions. Google CLIs receive the answers as hook feedback and skip the duplicate question dialog. This can appear as a blocked question tool in the transcript. Questions require **Allow Continue** and work independently of the Google tool review setting. Submit all answers together. Questions with previews and plan approvals still need desktop review. For ordinary conversational questions, use **Send message** after the agent finishes its turn.
- In a **Working** session, select **Stop current turn** and confirm. AgentVan sends Escape when the CLI displays its interrupt hint. The tab stays open and any changes already made remain. Some CLIs restore the interrupted prompt as a draft.
- Messages and interrupts require a live panel session with working lifecycle hooks. If Gemini shows a system defaults warning, see [Gemini CLI setup](#google-gemini-cli). They use the current CLI permission mode. A request for a changed session or a closed terminal is rejected. **Pause approvals** routes permission requests and structured questions to the desktop. Message and interrupt access is controlled separately per phone.

<details>
<summary>Preview a follow-up and a multiple-choice question</summary>

<img src="assets/mobile-continue.png" width="300" alt="Recent conversation and a follow-up message in AgentVan on a phone">
<img src="assets/mobile-question.png" width="300" alt="Two options selected in a Claude Code question">

</details>

**Start a new task.** In desktop **Settings → Mobile approvals**, expand **New tasks** under a trusted phone. Choose a project from recent sessions and click **Allow**. Repeat for each project you want to use. Each phone starts with an empty list. Continue and New tasks are independent.

1. On the phone, tap **Sessions → + New task**. If you just changed access, tap **Refresh choices** or reopen the form.
2. Choose a project and an installed agent. Tap a [prompt template](#prompt-templates) to start immediately, or enter a prompt of up to 4,000 characters and tap **Start task**. AgentVan opens a desktop tab and shows the session on the phone when it connects. Check the desktop for sign-in, project trust or hook review if it takes a while.
3. Codex starts with workspace write and approval on request. It can edit files and run commands inside the sandbox. Claude Code, Gemini CLI and Antigravity start in manual mode. Continue supports all four CLIs. Enable Google tool reviews separately to review supported calls. Some permissions still require the desktop.

Use **Remove** beside a project to prevent future launches. Existing sessions keep running. The folder sets the starting directory. Agent permissions and CLI configuration determine which files and tools it can use.

<details>
<summary>Preview a new task on a phone</summary>

<img src="assets/mobile-new-task.png" width="300" alt="AgentVan task form with the project, Codex, a test request and the Start task button">

</details>

**Review a project.** In desktop **Settings → Mobile approvals**, expand **Review** under a trusted phone. Select a project from your session or orchestration history and click **Allow**. Review starts off for every phone. Grant it separately from New tasks and Continue.

- Tap **Review** on the phone and choose a project, or open a matching session and tap **Review project changes**.
- **Changes** compares the folder with `HEAD`, including staged and unstaged changes across sessions. Tap a file to expand its diff. Use **Refresh** for a new snapshot. The view counts untracked files without showing names or contents. Binary content is hidden and incomplete previews are marked.
- **Runs** shows up to 30 recent orchestration runs for the selected project. Open a run for task status, acceptance checks, pending decisions and candidate changes when available. Active run details refresh every eight seconds while visible. Make orchestration decisions on desktop.

<details>
<summary>Preview project changes and a run on a phone</summary>

<img src="assets/mobile-review.png" width="300" alt="A tracked TypeScript file with added and removed lines in the phone review screen">
<img src="assets/mobile-runs.png" width="300" alt="An orchestration run with two completed tasks, a passed check and a delivery decision waiting on desktop">

</details>

**Back at your desk.** Use **Release all to CLI** to release pending hooks immediately, or **Pause approvals** to keep future prompts local. With a paired device and routing enabled, the CLI can wait up to two minutes even if the phone is offline. Timeouts return control to the CLI with no decision. There is no mobile shell, raw keyboard API or device management route.

**Disconnect.** Revoke a phone in Settings or choose **Disable & revoke all**. Tailscale Serve is configured independently. Remove the forwarding rule you created with `tailscale serve --https=8443 off` (adjust the HTTPS port if needed) before reusing the local port.

## Security

Exposing a web terminal over a network is equivalent to remote code execution. AgentVan enforces strict local-only defaults:

- Binds exclusively to `127.0.0.1` (never `0.0.0.0`).
- Validates the `Host` header against DNS rebinding attacks.
- Validates the `Origin` header on HTTP and WebSocket routes to prevent cross-site requests and WebSocket hijacking.
- Requires an `HttpOnly` cookie carrying the random local secret from `~/.agentvan/token` (`0600`).

For phone access use the [separate mobile listener](#mobile-approvals). Keep port 4777 private. To report a security issue privately, see [SECURITY.md](../SECURITY.md).

---

## Configuration

| Environment Variable | Default | Description |
| --- | --- | --- |
| `AGENTVAN_PORT` | `4777` | Local port the daemon listens on (`127.0.0.1` only) |
| `AGENTVAN_HOME` | `~/.agentvan` | Directory for `agentvan.db`, `token`, `memory/`, and generated plugin configs |
| `AGENTVAN_TMUX_SOCKET` | `agentvan` | Dedicated `tmux -L` socket name for panel terminals |
| `AGENTVAN_SUMMARY_MODEL` | `haiku` | Initial model for summaries, and the Claude Code fallback when the Settings model is left blank. Overridden by the CLI/model chosen in **Settings** once saved |
| `AGENTVAN_WEB_DIST` | `apps/web/dist` | Path to the built web panel assets served by the daemon |

Summary defaults can also be set in `~/.agentvan/config.json` (environment variables take priority over this file, and saved Settings take priority over both):

```json
{
  "summaries": { "model": "haiku" }
}
```

To attach to a panel terminal directly from an external shell: `tmux -L agentvan attach -t <terminal-id>`.

> **Legacy migration note:** Earlier local builds used `~/.kervan` (`kervan.db`) or `~/.agency` (`agency.db`). On first start, if `~/.agentvan` does not exist yet, the daemon and desktop app automatically migrate your existing data directory to `~/.agentvan`.

---

## Design Documentation

Overall roadmap and architectural overview: [PLAN.md](../PLAN.md).

| Document | Topic |
| --- | --- |
| [docs/01-adapter-and-event-model.md](01-adapter-and-event-model.md) | Common adapter interface, terminal/session identity, and status state machine |
| [docs/02-memory-format.md](02-memory-format.md) | Markdown memory file format, directory layout, and built-in memory relation |
| [docs/03-injection.md](03-injection.md) | Session-start digest budget, ranking, and prompt-time hint design |
| [docs/04-session-summary.md](04-session-summary.md) | Rolling headless summarization pipeline and secret masking |
| [docs/05-memory-store.md](05-memory-store.md) | Git-backed memory store, approval queue, and MCP tools |
| [docs/06-lean-profile.md](06-lean-profile.md) | Startup context measurements and Full / Lean / Core load profiles |
| [docs/07-resume-warning.md](07-resume-warning.md) | Prompt-cache expiration detection, handoff summaries, and `/compact` suggestions |
| [docs/08-context-inspector.md](08-context-inspector.md) | Per-session context breakdown, growth chart, and cold-call detection |
| [docs/09-settings-management.md](09-settings-management.md) | Atomic project-level `.claude/settings.local.json` load controls |
| [docs/10-session-load-selection.md](10-session-load-selection.md) | Per-session custom tool, connector, MCP server, and plugin picker |
| [docs/11-orchestration.md](11-orchestration.md) | Multi-CLI Git worktree orchestration, connected OAuth accounts, and benchmarks |
| [docs/12-memory-review.md](12-memory-review.md) | Agent-assisted inbox review, evidence, privacy and undo |
| [docs/13-agentvan-1.md](13-agentvan-1.md) | AgentVan 1.0 roadmap for a chat-first workspace |
| [docs/14-chat-probe.md](14-chat-probe.md) | Phase 0 experiments with Claude Code and Codex |
| [docs/15-chat-preview.md](15-chat-preview.md) | Phase 1 Claude Code chat, permissions and reconnect behavior |
| [docs/16-chat-providers.md](16-chat-providers.md) | Phase 2 Codex, chat notifications and session recovery |
| [docs/17-chat-workspace.md](17-chat-workspace.md) | Phase 3 changes, context, shell and agent handoff |
| [docs/18-chat-mobile.md](18-chat-mobile.md) | Phase 4 provider coverage and phone access |
| [docs/19-chat-release.md](19-chat-release.md) | Phase 5 session defaults, upgrade, rollback and release checks |
| [docs/20-mobile-apps.md](20-mobile-apps.md) | iOS and Android builds, QR pairing, dictation, widgets and offline delivery |
| [docs/21-desktop-auto-update.md](21-desktop-auto-update.md) | macOS Desktop auto-updates, active-session safety, Homebrew handling, privacy, and release pipeline |
| [docs/22-smart-agent-routing.md](22-smart-agent-routing.md) | Task and usage-aware agent and model suggestions before the first Chat message |
| [docs/23-provider-quota-ring.md](23-provider-quota-ring.md) | Three-part provider quota ring in the desktop and web sidebar |
| [docs/24-agent-review-agent.md](24-agent-review-agent.md) | Independent second-opinion reviews of applied Chat edits |

---

## Known Limitations

- **External sessions have no live status:** Sessions started outside AgentVan are indexed from their transcripts and searchable, but live status requires launching or resuming (`--resume`) them inside the panel.
- **Permission-grant transition:** Because Claude Code emits no dedicated event when a permission prompt is accepted, pressing `Enter` in the panel terminal optimistically transitions status back to `working`; `Esc` interrupts before output starts are reconciled within a few seconds by the terminal screen watchdog.
- **Mouse text selection:** `tmux` captures mouse drag selection into copy mode; hold `Option` (`Alt`) to use native browser selection.
- **Search scope:** Thinking blocks and raw tool outputs are excluded from FTS5 indexing (the index covers user messages, assistant replies, tool names, short tool summaries and saved session summaries). Standalone search terms must be at least 3 characters.
- **Automatic memory push:** Agents can search and read approved memory via MCP today, while automatic session-start digest injection ([docs/03-injection.md](03-injection.md)) is not yet wired up.
