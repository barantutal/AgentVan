<img src="apps/web/public/logo.svg" width="56" height="56" alt="AgentVan logo">

# AgentVan

AgentVan brings **Claude Code, Codex, Gemini CLI and Antigravity CLI** together in one local dashboard for macOS and Linux. Run agents side by side, search past sessions and review changes from your desktop.

[Desktop download](https://github.com/barantutal/AgentVan/releases/latest) · [iOS App Store](https://apps.apple.com/app/agentvan/id6850581411) · [Quick start](#quick-start) · [Pair a phone](#mobile-approvals) · [User guide](docs/guide.md) · [Website](https://barantutal.github.io/AgentVan/) · [Support](https://barantutal.github.io/AgentVan/support/) · [Privacy](https://barantutal.github.io/AgentVan/privacy/)

<p align="center">
  <img src="docs/assets/terminal-grid.png" width="960" alt="AgentVan desktop with four agent terminals and a pending approval">
</p>

## Continue on your phone

**[Get AgentVan on the App Store](https://apps.apple.com/app/agentvan/id6850581411)** for iPhone and iPad. Choose **Try Demo** to explore sample chats offline, or [pair your device](#mobile-approvals) to reply to shared chats, approve requests and review changes on your computer.

<p align="center">
  <img src="docs/assets/mobile-chats.png" width="29%" alt="Phone showing active chats and a pending question">
  <img src="docs/assets/mobile-approval.png" width="29%" alt="Approve or reject a command from your phone">
  <img src="docs/assets/mobile-review.png" width="29%" alt="Review a Git diff from your phone">
</p>

If your connection drops, you can queue up to ten texts while the page stays open. Reloading or closing the page clears them.

## Quick start

Install [AgentVan for macOS or Linux](https://github.com/barantutal/AgentVan/releases/latest) and sign in to at least one supported agent CLI. AgentVan uses `tmux` for persistent terminals. The desktop app checks for missing tools on first launch.

**macOS with Homebrew**

```sh
brew tap barantutal/agentvan https://github.com/barantutal/AgentVan
brew install --cask barantutal/agentvan/agentvan
```

**Browser on macOS or Linux** · Requires Node.js 22+ and `tmux`.

```sh
npx https://github.com/barantutal/AgentVan/releases/latest/download/AgentVan-cli.tgz
```

Open the private link printed in your terminal. Choose **Chats → New chat** to work in a project folder or **Sessions → New session** to launch an interactive terminal.

## Mobile approvals

Keep AgentVan running on an awake computer. Your phone and computer must be on the same private Tailscale network. Mobile access is off by default.

1. Open **Settings → Mobile approvals** on your computer. Run the Tailscale Serve command shown there, paste the resulting private HTTPS URL and select **Enable**. Keep the desktop dashboard private. Never use Funnel.
2. Choose **Pair phone** and scan the QR code. Check the host before tapping **Pair this device**. Codes are single-use and expire after five minutes.
3. Under your phone, open **Chats** and allow the project folder you want to share. Grant **Allow Continue** only to trusted devices. Enable **Allow new chats** separately for each folder.

| On your phone | How to get started |
| --- | --- |
| **iPhone or iPad** | [Install from the App Store](https://apps.apple.com/app/agentvan/id6850581411) and tap **Scan QR code**. For dictation and widgets, see [Companion setup](docs/20-mobile-apps.md). |
| **Browser or Home Screen web app** | Open the private URL in Safari or Chrome. For iPhone web push alerts, add it to the Home Screen before pairing. Enable notifications under **More**. |
| **Android** | Use the browser or [build the companion from source](docs/20-mobile-apps.md#build-and-connect). |

Desktop 1.2.0 supports encrypted reply drafts and automatic reconnection. Native push notifications require the iOS 1.2.0 distribution build and desktop 1.2.0 or later.

Desktop 1.2.1 adds **Continue with safe permissions** for eligible shared chats and supports **Background Live Activities** with the iOS 1.2.0 app on iOS 17.2 or later. See the [setup and privacy details](docs/20-mobile-apps.md#live-activities-on-ios).

Each app and browser pairs separately. Use **Needs you** to find pending decisions. For replies in shared chats, choose Claude **Files** or Codex **Local** with manual permissions. Some requests still require your computer.

[Phone setup and troubleshooting](https://barantutal.github.io/AgentVan/support/#pairing) · [Mobile permissions and alerts](docs/guide.md#mobile-approvals) · [Chat sharing](docs/18-chat-mobile.md#share-an-existing-chat-with-a-phone)

## Chat

Use **Claude Code**, **Codex** or **Antigravity** for project chats. Type `@` to insert a file path, attach images or text, and review edits in **Changes**. Choose **Queue** for the next turn or **Steer** to guide a running Codex or Antigravity turn. [Chat controls and permissions](docs/guide.md#chat)

All four agents also run in persistent terminals. Search previous sessions, resume a conversation or run multiple agents in separate Git worktrees.

## Documentation

- [Installation, scripts and configuration](docs/guide.md#quick-start) · [Agent setup](docs/guide.md#supported-coding-agents) · [Keyboard shortcuts](docs/guide.md#session-switcher--keyboard-shortcuts)
- [Memory and session summaries](docs/guide.md#memory--session-summaries) · [Context and token usage](docs/guide.md#spending-fewer-tokens) · [Worktree orchestration](docs/11-orchestration.md)
- [Upgrade and recovery](docs/19-chat-release.md#upgrade-and-recovery) · [Known limitations](docs/guide.md#known-limitations) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md)

AgentVan stores history and memory locally. Your chosen agents can send prompts and files to their providers. Protect your access links, pairing codes and local profile.

[MIT License](LICENSE) · [Font licenses](apps/web/public/fonts/OFL.txt) · [Code of Conduct](CODE_OF_CONDUCT.md)
