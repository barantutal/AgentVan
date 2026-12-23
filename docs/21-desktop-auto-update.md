# 21 — Desktop Auto Update (macOS)

**Desktop v1.2.2+** · [User guide](guide.md) · [Upgrade and recovery](19-chat-release.md#upgrade-and-recovery)

AgentVan Desktop includes built-in automatic updates on macOS powered by `electron-updater`, Apple Developer ID code signing, Apple notarization, and public GitHub Releases (`barantutal/AgentVan`).

> [!IMPORTANT]
> **Upgrading from Desktop 1.2.1 or earlier:** Existing Desktop 1.2.1 users must manually install the first auto-update-enabled release (**Desktop 1.2.2**) once via GitHub Releases (`.dmg` or `.zip`) or Homebrew. Subsequent stable releases update automatically inside the app.

---

## How automatic updates work

- **Startup check:** 30 seconds after launch, AgentVan checks GitHub Releases in the background without blocking startup.
- **Periodic checks:** While the app remains open, it checks every 6 hours.
- **Manual check:** Choose **AgentVan → Check for Updates…** in the macOS menu bar or open **Settings → Updates** and click **Check for Updates**.
- **Background download:** When a newer **Stable** release is available (and automatic downloads are enabled), the matching architecture ZIP (`arm64` for Apple Silicon or `x64` for Intel) downloads in the background while you continue working.
- **Non-blocking notification:** Once downloaded and verified (SHA-512 checksum + Apple Developer ID signature), AgentVan shows a non-blocking banner with **What's new**, **Later**, and **Restart and Update**, plus a small indicator dot on the Settings icon in the sidebar rail.
- **Postponing:** Choosing **Later** remembers that version so the notification does not repeatedly interrupt you; the update remains accessible in **Settings → Updates**.
- **Safe install on quit:** When **Install updates on quit** is enabled, quitting AgentVan (`Cmd+Q`) checks for active work first and applies the update cleanly after shutting down the desktop-owned daemon and closing SQLite. Closing the window (`red X`) only hides the window to the Dock and never triggers an update install.

---

## User settings

Open **Settings → Updates** (available only in the Desktop app; hidden in browser and mobile web views):

| Setting | Default | Behavior |
| --- | --- | --- |
| **Check for updates automatically** | ON | Checks 30 seconds after launch and every 6 hours while open. |
| **Download updates automatically** | ON | Downloads verified stable updates in the background; when OFF, stops at *Update available* until you click **Download Update**. |
| **Install updates on quit** | ON | Installs a ready update on safe quit (`Cmd+Q`) after active-work checks. |
| **Update channel** | Stable | Locked to Stable releases. Pre-releases (`-alpha`, `-beta`, `-rc`) are never offered automatically. |

Preferences persist across restarts and updates in `~/Library/Application Support/AgentVan/update-preferences.json`.

---

## Supported platforms and build eligibility

| Environment | Auto-update status |
| --- | --- |
| **macOS Apple Silicon (`arm64`) — official GitHub Release** | Supported (`AgentVan-<version>-mac-arm64.zip`) |
| **macOS Intel (`x64`) — official GitHub Release** | Supported (`AgentVan-<version>-mac-x64.zip`) |
| **macOS Homebrew Cask install** | Disabled (`Managed by Homebrew` guidance shown) |
| **macOS local / dev / preview / ad-hoc signed build** | Disabled (`Updates unavailable`) |
| **macOS running from DMG (`/Volumes/...`) or AppTranslocation** | Disabled until moved to `/Applications` |
| **Linux (`.deb` / `.tar.gz`)** | Manual updates via GitHub Releases (existing Linux packaging unchanged) |
| **Browser / CLI / Mobile companion** | Desktop-only UI hidden |

---

## Active agent and session safety

AgentVan never silently restarts while coding agents are working:

- **Interrupted by restarting the desktop daemon:**
  - Running Claude Code, Codex, and Antigravity **Chats** (`working` / `stopping`)
  - Pending **Chat approvals and questions** (`approval`)
  - Active **Orchestration runs** (`planning`, `running`, `verifying`, `triaging`, `applying`) and pending orchestration decisions
  - Unsaved chat composer drafts and in-memory attachments
- **Continues in `tmux` (briefly detached):**
  - Open agent and shell **Terminal sessions** run inside `tmux`, which AgentVan intentionally leaves running when the daemon shuts down. They normally reconnect when AgentVan reopens.
  - Live hooks and mobile approvals pause briefly during the restart, and persistence is not guaranteed if `tmux` itself exits.
- **External daemon:** If AgentVan connected to an already-running daemon (for example started with `npm start`), quitting or updating the desktop app does not terminate that external daemon; restart it separately after updating so versions match.
- **Data preservation:** SQLite (`~/.agentvan/agentvan.db`), local memory, user settings, and paired mobile device credentials (`~/.agentvan/devices.json`, `~/.agentvan/token`) live outside `AgentVan.app`. The desktop-owned daemon receives `SIGTERM` and closes SQLite cleanly before Squirrel.Mac replaces the bundle.

---

## Homebrew Cask behavior

If AgentVan detects that the running `AgentVan.app` is managed by Homebrew Cask—either because its real path resides under `/opt/homebrew/Caskroom/agentvan` or `/usr/local/Caskroom/agentvan`, or because `/Applications/AgentVan.app` matches an active Caskroom version receipt for the running version—in-app automatic updates are disabled to avoid desynchronizing Homebrew's cask records.

Instead, **Settings → Updates** shows **Managed by Homebrew** with copyable commands:

```bash
brew update
brew upgrade --cask barantutal/agentvan/agentvan
```

Checking the running version's Caskroom receipt avoids false positives when a user previously uninstalled Homebrew or manually replaced `/Applications/AgentVan.app` with a newer standalone GitHub Release.

---

## Privacy

- Update checks make standard HTTPS requests directly to public **GitHub Releases** (`github.com/barantutal/AgentVan`) to read release metadata (`latest-mac.yml`) and download signed release ZIP/blockmap assets.
- GitHub receives standard HTTP request metadata (such as your IP address and Electron user-agent header).
- AgentVan **never** transmits local files, chat transcripts, memory records, agent data, pairing tokens, or device identifiers in update requests.
- No custom update backend, database, telemetry service, or bundled GitHub token is used.

---

## Troubleshooting

- **Offline / GitHub unavailable / Rate limit:** The app continues working normally. Use **Retry** in **Settings → Updates** once connectivity returns, or download manually from GitHub Releases.
- **Updates unavailable (AppTranslocation or `/Volumes/`):** Drag `AgentVan.app` into `/Applications`, eject the DMG, and reopen AgentVan from `/Applications`.
- **Updates unavailable (unsigned / local build):** Official GitHub Releases are signed with Apple Developer ID and notarized. Local builds created without a Developer ID certificate use ad-hoc signing and disable auto-updates by design.
- **Signature or checksum failure:** Corrupted or tampered downloads are rejected and discarded automatically. Retry or install manually from GitHub Releases and verify `SHA256SUMS.txt`.
- **Squirrel.Mac / ShipIt install logs:** Inspect `~/Library/Caches/dev.agentvan.desktop.ShipIt/ShipIt_stderr.log` and `~/.agentvan/desktop-daemon.log`.

---

## Release pipeline and creating a release

1. Bump versions consistently (`package.json`, `apps/desktop/package.json`, `packages/cli/package.json`, `apps/daemon/package.json`, `apps/web/package.json`, `packages/shared/package.json`, and daemon client version strings).
2. Run `npm run check` locally and ensure all checks pass.
3. Merge to `main`, then create and push a SemVer tag (for example `v1.2.2`).
4. `.github/workflows/release.yml` automatically:
   - Verifies tag/package version parity and runs `npm run check`.
   - Builds both macOS `arm64` and `x64` targets in a single `electron-builder --mac --publish never` invocation so `latest-mac.yml` merges both architectures without overwriting either one.
   - Signs and notarizes both `.app` bundles, verifies `codesign`, `stapler`, and `spctl`, and runs `apps/desktop/scripts/verify-update-metadata.mjs` to validate `latest-mac.yml`, SHA-512 entries, `.blockmap` files, and bundled `Contents/Resources/app-update.yml`.
   - Publishes one single GitHub Release containing DMGs, ZIPs, `.blockmap` files, `latest-mac.yml`, Linux packages, CLI tarball, and `SHA256SUMS.txt`.
5. After the GitHub Release is published, update `Casks/agentvan.rb` with the new version and DMG SHA-256 hashes from `SHA256SUMS.txt`.

---

## Isolated real-upgrade testing (without publishing a public release)

To rehearse a real macOS upgrade end-to-end without affecting production users or publishing a public GitHub Release:

1. Build two Developer ID signed & notarized macOS builds in an isolated directory (for example `1.2.2` and `1.2.3-test` or a temporary bump `1.2.3`) using a dedicated test profile (`AGENTVAN_HOME` + `--user-data-dir`) so your live `~/.agentvan` profile is untouched.
2. Start the local-only static update feed server on `127.0.0.1`:
   ```bash
   node apps/desktop/scripts/test-update-server.mjs /path/to/newer-release-dir 4899
   ```
3. In the test build's **temporary** `app-update.yml` (inside your isolated copy only—never commit this), point `provider: generic` and `url: http://127.0.0.1:4899` to test download, SHA-512 verification, Squirrel.Mac signature verification, daemon shutdown, SQLite preservation, and relaunch locally.
4. Alternatively, test the real GitHub provider against a separate private or personal fork repository configured in a temporary test branch.

---

## Manual update and recovery

You can always update or recover manually without using the in-app updater:

1. Finish active chats/orchestrations and quit AgentVan (`Cmd+Q`).
2. Optionally back up `~/.agentvan` (including `agentvan.db`, `-wal`, `-shm`, `devices.json`, and `memory/`).
3. Download the matching `.dmg` or `.zip` from [GitHub Releases](https://github.com/barantutal/AgentVan/releases) and verify against `SHA256SUMS.txt`:
   ```bash
   shasum -a 256 -c SHA256SUMS.txt
   ```
4. Replace `/Applications/AgentVan.app` and relaunch. Your SQLite database, settings, memory, and paired phones remain intact.
