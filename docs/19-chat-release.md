# 19 — AgentVan 1.0 upgrade and recovery

**Phase 5 · 1.0.0 · 2026-12-22** · [Roadmap](13-agentvan-1.md)

AgentVan 1.0 adds project chats for Claude Code and Codex on desktop, web and paired phones. You can archive and restore conversations, review tool requests and answer questions. See the [Chat guide](../README.md#chat) for permission controls and limits.

New desktop and web chats preselect **Full** tools and ask for confirmation before the first send. To continue a Claude chat from your phone, choose **Files**. See [Claude tool profiles](16-chat-providers.md#claude-tool-profiles) and [Codex tool profiles](16-chat-providers.md#codex-tool-profiles).

**Current scope update:** Antigravity is no longer a Chat provider and remains available through the terminal. Existing Antigravity chats are preserved for reading and handoff, but cannot be continued. The release-candidate test observations below are historical and are not claims of current Chat support.

## Starting a session

When Chat is the default and the selected agent supports it, a workspace with no open terminals and the All sessions filter selected reopens the last chat on this device. If that chat is archived or missing, the workspace opens a blank composer. Opening the composer launches no provider process.

| Action | Result |
| --- | --- |
| Sessions → +, New session or Cmd+T / Ctrl+T | Terminal launcher, even with Chat selected |
| Open in terminal on a new chat | Review the folder, draft and agent in the launcher before starting a separate session |
| Chats → +, New chat or Cmd+T / Ctrl+T | Blank composer, even with Terminal selected |
| Terminals → + or the shortcut in Terminals | Plain shell |
| Sessions → Continue in chat | Preview the selected session. Send to fork Claude Code or Codex history where available, or review an editable handoff. |
| History → Open chat | Original chat with its own agent, model and turn history |
| History → Go to terminal or Resume in panel | Existing terminal or native CLI resume |

Choose **Settings → Agents → New session defaults → Open new sessions in → Terminal** to restore the previous launch behavior. Choose **Chat** to switch back. Each change takes effect across connected clients for future sessions. The preference does not restart providers, resolve pending requests or convert transcripts. Chat uses the selected agent and Claude model. The launcher's permission mode, load profile, effort and Codex display are terminal options. Chat has its own edit controls and [attachment limits](../README.md#chat). Phone sharing still requires a [separate device and project grant](18-chat-mobile.md).

## Upgrade and recovery

1. For a trial alongside a running installation, run `npm run desktop:preview`. The preview uses port 4787, its own profile and tmux socket. It still shares native CLI accounts, transcripts and project files. Use a disposable checkout for experiments.
2. Before upgrading an installation, finish active turns and back up the profile. For a filesystem copy, quit the daemon first and copy the entire profile including memory and SQLite sidecars. Protect the backup like the original. Native provider transcripts and project files live outside the profile.
3. Start only one daemon per profile. If an old panel appears, quit the previous desktop process or service and restart with the matching web bundle. Check any explicit `AGENTVAN_WEB_DIST` override. A nested desktop launch ignores another macOS app bundle's inherited panel path.
4. On a lost connection, reopen the chat and check the last turn before sending again. Use **Retry** for uncertain delivery while the original message ID is available. A daemon restart interrupts unfinished work and invalidates old approvals. Inspect **Changes** before **Resume & send**. If a provider never created its native session, start a new chat.
5. For a UI rollback, switch the preference to Terminal. For a binary downgrade, keep the upgraded profile intact and use a separate pre-upgrade backup with the earlier build. Older builds do not manage the new chat tables.

## Verification

**1.0.0 checks.** On Node 22.22.0, `npm run check` passed type checking, the web and phone production builds and all 358 tests (329 daemon, 5 desktop and 24 web). `npm pack -w agentvan` produced `agentvan-1.0.0.tgz`. The live provider and upgrade checks below were performed on earlier candidates.

**RC3 checks.** Node 22 passed type checking, web and phone builds and 355 tests (328 daemon, 5 desktop and 22 web). Chromium and WebKit checks used the production web bundle with simulated API responses. They covered keyboard navigation and narrow layouts in Settings, Claude tool selection and confirmation, terminal navigation, memory naming, orchestration options and loading older transcript entries.

**RC2 automated checks.** `npm run check` passed type checking, web and phone builds and all 352 tests (328 daemon, 5 desktop and 19 web). `npm pack -w agentvan` produced the CLI archive.

**Historical rc.1 automated checks.** `npm run check` passed type checking, web and phone builds, 291 daemon tests, 5 desktop tests and 17 web tests. The suite used fake providers for chat. It covered default selection, invalid preferences, terminal fallback, preserving an unresolved request and nested desktop asset resolution.

**Checks after removing Antigravity Chat (before rc.2).** `npm run check` passed type checking, web and phone builds, 290 daemon tests, 5 desktop tests and 17 web tests (312 total).

### Earlier rc.1 checks

**Upgrade rehearsal.** Created private SQLite online backups from two local profiles, opened only the copies with the candidate and ran SQLite quick checks. Compared ordered row digests for sessions, messages, terminals, episodes, orchestration runs and existing chat tables before and after migration and preference changes. Schema 13 upgraded to 15. A schema 15 preview reopened with its five chat turns intact. Reopening the database preserved the terminal preference. The original profile databases were never opened for migration. Temporary copies were removed.

**Two-client checks.** A packaged desktop daemon served Chrome and Electron using a disposable profile and a linked Git worktree. Both clients opened Chat on first launch, found a native transcript through search, returned from History to the originating chat, displayed the checkout diff, opened its orchestration plan and memory review, and ran a command in a two-shell grid. Closing both event and chat sockets preserved the draft and restored the session on each client. A cold start retained three chats, two shells and a Gemini terminal with their original IDs.

### Live provider smoke tests

| Provider | Candidate result |
| --- | --- |
| Claude Code | Read and edited a fixture. Changed the default to Terminal in Chrome while desktop awaited approval. Reloaded desktop, verified the same unresolved turn and unchanged file, then approved once and checked the diff. |
| Codex | Selected via saved default. Sent a text-only prompt in Chrome and verified the reply. Requires a ChatGPT login. |
| Antigravity | Historical rc.1 test: selected via saved default and verified a text reply in desktop with Claude Sonnet 5.5 Low explicitly selected. Antigravity is no longer available in Chat. |
| Gemini CLI | Verified terminal routing, startup and persistence. Chat remains disabled after the [Phase 4 authentication failure](18-chat-mobile.md). |

**Historical composer checks.** Claude Code, Codex and Antigravity each identified a color from a test image and a marker from a separate text attachment in the rc.1 candidate. Claude Code read a second attachment on a read-only follow-up and left the test file unchanged. The installed Claude Code CLI advertised `fable` during initialization. Model inference used the default Claude model. Chrome and Electron checks covered selecting, pasting, dropping and removing files and switching between linked worktrees.

**Session continuation.** Claude Code and Codex recalled a test marker from separate native forks. The preview displays the 12 most recent indexed messages, clipped at 4,000 characters each. The first message checks the indexed session, folder, provider and revision before asking the CLI to fork. A fork keeps a local display snapshot. Follow-ups resume the new ID. An edited summary sent to another agent omitted the prior messages and preserved the original terminal.

See the [provider capability matrix](18-chat-mobile.md) for tested versions, limits and phone controls. The [release workflow](../.github/workflows/release.yml) packages the CLI and Linux and macOS apps, verifies macOS signatures and publishes checksums with the downloads.
