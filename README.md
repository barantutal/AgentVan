<div align="center">
  <img src="apps/web/public/logo.svg" width="72" height="72" alt="AgentVan logo">
  <h1>AgentVan</h1>
  <p>
    <strong>One local dashboard for Claude Code, Codex, Gemini CLI and Antigravity CLI.</strong><br>
    Run agents side by side on macOS and Linux, search past sessions, review diffs and approve actions from your phone.
  </p>

  <p>
    <img src="apps/web/public/providers/claudecode.svg" width="16" height="16" alt="">&nbsp;Claude Code&nbsp;&nbsp;·&nbsp;&nbsp;
    <img src="apps/web/public/providers/codex.svg" width="16" height="16" alt="">&nbsp;Codex&nbsp;&nbsp;·&nbsp;&nbsp;
    <img src="apps/web/public/providers/gemini.svg" width="16" height="16" alt="">&nbsp;Gemini CLI&nbsp;&nbsp;·&nbsp;&nbsp;
    <img src="apps/web/public/providers/antigravity.svg" width="16" height="16" alt="">&nbsp;Antigravity CLI
  </p>

  <p>
    <a href="https://github.com/barantutal/AgentVan/releases/latest"><img src="docs/assets/desktop-badge.svg" height="44" alt="Download for macOS and Linux"></a>&nbsp;&nbsp;<a href="https://apps.apple.com/app/agentvan/id6850581411"><img src="docs/assets/app-store-badge.svg" height="44" alt="Download on the App Store"></a>
  </p>

  <p>
    <a href="#quick-start">Quick start</a> ·
    <a href="#mobile-approvals">Pair a phone</a> ·
    <a href="docs/guide.md">User guide</a> ·
    <a href="https://barantutal.github.io/AgentVan/">Website</a> ·
    <a href="https://barantutal.github.io/AgentVan/support/">Support</a> ·
    <a href="https://barantutal.github.io/AgentVan/privacy/">Privacy</a>
  </p>
</div>

<p align="center">
  <img src="docs/assets/terminal-grid.png" width="960" alt="AgentVan desktop with four agent terminals and a pending approval">
  <br>
  <sub>Four live coding agents side by side in the AgentVan desktop dashboard, with a pending command approval highlighted.</sub>
</p>

## Why AgentVan

| | |
| --- | --- |
| **Multi-agent workspace** | Run Claude Code, Codex, Gemini CLI and Antigravity CLI side by side in persistent `tmux` terminals, or switch to structured project chats. |
| **Live Routes** | Switch to an optional route map (`⌘⇧O` / `Ctrl+Shift+O`) that unites open terminals and chats per project, spotlights pending approvals and lets you review diffs and decide in one place. |
| **[macOS menu bar](docs/guide.md#macos-menu-bar)** | Start agents in recent projects, see elapsed time and pending approvals, and track daily tokens and reported costs with the window closed. |
| **Worktrees & orchestration** | Coordinate parallel agents across isolated Git worktrees, search past sessions and review diffs before applying changes. |
| **Context & local memory** | Inspect token growth and cache rewrites per turn, and approve agent-proposed project rules stored locally on your machine. |
| **Private mobile companion** | Reply to shared chats, approve commands and review Git diffs from iPhone, iPad or a mobile browser over Tailscale. |
| **[Desktop machines](docs/guide.md#desktop-machines)** | Pair another computer over Tailscale, search shared chats and start or continue work on its host from the desktop app. |
| **[Cross-machine handoff](docs/guide.md#cross-machine-handoff)** | From desktop or the [native mobile apps](docs/20-mobile-apps.md#hand-off-a-chat-from-your-phone), continue a chat on another computer with an editable message and optional reviewed Git changes. Choose the destination folder, agent and model. |

<p align="center">
  <img src="docs/assets/live-routes.png" width="960" alt="AgentVan Live Routes showing four parallel coding agents across Claude Code, Codex, Gemini CLI and Antigravity with an inline command approval">
  <br>
  <sub><strong>Live Routes</strong> — Track parallel chats and terminals across projects, inspect read-only Git diffs and approve commands from a single focused view.</sub>
</p>

<details>
<summary><strong>More desktop views</strong> — Orchestrator, Context Inspector &amp; Memory</summary>
<br>
<p align="center">
  <img src="docs/assets/orchestrator-board.png" width="900" alt="AgentVan Orchestrator board coordinating agents across Git worktrees">
  <br>
  <sub><strong>Orchestrator</strong> — Coordinate worktree tasks, track token usage and review combined diffs before delivery.</sub>
</p>
<br>
<p align="center">
  <img src="docs/assets/context-inspector.png" width="900" alt="AgentVan Context Inspector showing token growth and cache rewrites">
  <br>
  <sub><strong>Context Inspector</strong> — See startup load, compaction points and cache rewrites across a session.</sub>
</p>
<br>
<p align="center">
  <img src="docs/assets/memory-approval.png" width="900" alt="AgentVan Memory review queue for approving local rules">
  <br>
  <sub><strong>Local Memory</strong> — Review and approve rules proposed by agents before they are saved locally.</sub>
</p>
</details>

---

## Continue on your phone

Step away from your desk without pausing your agents. Install the native **iPhone and iPad** companion from the App Store—tap **Try Demo** to explore sample chats completely offline, or [pair your device](#mobile-approvals) over Tailscale to reply to shared chats, approve requests and review Git diffs on your computer.

<p align="center">
  <img src="docs/assets/mobile-chats.png" width="28%" alt="Phone showing active chats and a pending question">&nbsp;&nbsp;
  <img src="docs/assets/mobile-approval.png" width="28%" alt="Approve or reject a command from your phone">&nbsp;&nbsp;
  <img src="docs/assets/mobile-review.png" width="28%" alt="Review a Git diff from your phone">
  <br>
  <sub>Active chats &amp; questions · One-tap command approvals · Read-only Git diff review</sub>
</p>

- **Try offline first** — Open **Try Demo** in the iOS app to test chats, approvals and diff review without a computer or account.
- **Stay in the loop** — Follow a chronological **Activity Timeline** with a deterministic **While you were away** summary, plus native push alerts, Home Screen widgets and Lock Screen / Dynamic Island **Live Activities** (iOS 17.2+).
- **Built for spotty connections** — Automatic reconnection, encrypted reply drafts and an offline queue for up to ten texts while the page stays open *(reloading or closing the page clears queued texts)*.

---

## Quick start

Install [AgentVan for macOS or Linux](https://github.com/barantutal/AgentVan/releases/latest) and sign in to at least one supported agent CLI. AgentVan uses `tmux` for persistent terminals—the desktop app checks for missing tools on first launch.

### macOS with Homebrew

```sh
brew tap barantutal/agentvan https://github.com/barantutal/AgentVan
brew install --cask barantutal/agentvan/agentvan
```

### Browser CLI on macOS or Linux

Requires **Node.js 22+** and `tmux`.

```sh
npx https://github.com/barantutal/AgentVan/releases/latest/download/AgentVan-cli.tgz
```

Open the private link printed in your terminal. Choose **Chats → New chat** to work in a project folder, or **Sessions → New session** to launch an interactive terminal.

---

## Mobile approvals

> [!IMPORTANT]
> Keep AgentVan running on an awake computer. Your phone and computer must be on the same private Tailscale network. Mobile access is **off by default**—keep the desktop dashboard private and **never use Funnel**.

1. Open **Settings → Mobile approvals** on your computer. Run the Tailscale Serve command shown there, paste the resulting private HTTPS URL and select **Enable**.
2. Choose **Pair phone** and scan the QR code. Verify the host before tapping **Pair this device**. Codes are single-use and expire after five minutes.
3. Under your paired phone, open **Chats** and allow the project folder you want to share. Grant **Allow Continue** only to trusted devices, and enable **Allow new chats** separately for each folder.

| On your phone | How to get started |
| --- | --- |
| **iPhone or iPad** | [Install from the App Store](https://apps.apple.com/app/agentvan/id6850581411) and tap **Scan QR code**. For dictation and widgets, see [Companion setup](docs/20-mobile-apps.md). |
| **Browser or Home Screen web app** | Open the private URL in Safari or Chrome. For iPhone web push alerts, add it to the Home Screen before pairing and enable notifications under **More**. |
| **Android** | Use the mobile browser or [build the companion from source](docs/20-mobile-apps.md#build-and-connect). |

> [!NOTE]
> - **Desktop 1.2.0+** supports encrypted reply drafts, automatic reconnection and native push notifications (with the iOS 1.2.0 distribution build).
> - **Desktop 1.2.1+** adds **Continue with safe permissions** for eligible shared chats and **Background Live Activities** with the iOS 1.2.0 app on iOS 17.2 or later. See [Live Activities setup and privacy](docs/20-mobile-apps.md#live-activities-on-ios).
> - **Desktop 1.3.0+** adds **macOS in-app automatic updates** for Apple Silicon and Intel. If you use Desktop 1.2.1 or earlier, install 1.3.0 manually once from GitHub Releases. Homebrew users continue to update through Homebrew. See [Desktop Auto Update](docs/21-desktop-auto-update.md).
> - **Desktop 1.3.0+** adds the **Activity Timeline** and **While you were away** summary for shared chats and open terminal sessions on paired phones.
> - Each app and browser pairs separately. Use **Needs you** to find pending decisions. For replies in shared chats, choose Claude **Files** or Codex **Local** with manual permissions—some requests still require your computer.

[Phone setup and troubleshooting](https://barantutal.github.io/AgentVan/support/#pairing) · [Mobile permissions and alerts](docs/guide.md#mobile-approvals) · [Chat sharing](docs/18-chat-mobile.md#share-an-existing-chat-with-a-phone)

---

## Chat

Use **Claude Code**, **Codex** or **Antigravity** for structured project chats. Type `@` to insert a file path, attach images or text, and review edits in **Changes**. Choose **Queue** for the next turn or **Steer** to guide a running Codex or Antigravity turn. See [Chat controls and permissions](docs/guide.md#chat).

All four agents also run in persistent terminals—search previous sessions, resume any conversation or run multiple agents in separate Git worktrees.

---

## Documentation

| Topic | Guides |
| --- | --- |
| **Getting started** | [Installation, scripts and configuration](docs/guide.md#quick-start) · [Agent setup](docs/guide.md#supported-coding-agents) · [Keyboard shortcuts](docs/guide.md#session-switcher--keyboard-shortcuts) |
| **Workflow & tokens** | [Memory and session summaries](docs/guide.md#memory--session-summaries) · [Context and token usage](docs/guide.md#spending-fewer-tokens) · [Worktree orchestration](docs/11-orchestration.md) |
| **Operations & trust** | [Desktop auto-updates](docs/21-desktop-auto-update.md) · [Upgrade and recovery](docs/19-chat-release.md#upgrade-and-recovery) · [Known limitations](docs/guide.md#known-limitations) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) |

---

<p align="center">
  <sub>AgentVan stores history and memory locally. Your chosen agents can send prompts and files to their providers—protect your access links, pairing codes and local profile.</sub>
  <br><br>
  <a href="LICENSE">MIT License</a> ·
  <a href="apps/web/public/fonts/OFL.txt">Font licenses</a> ·
  <a href="CODE_OF_CONDUCT.md">Code of Conduct</a>
</p>
