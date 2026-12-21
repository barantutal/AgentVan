# 19 — AgentVan 1.0 release candidate

**Phase 5 · 1.0.0-rc.1 · 2026-12-21** · [Roadmap](13-agentvan-1.md)

This candidate has been tested locally in Chrome and packaged Electron on macOS arm64. The local desktop bundle is ad hoc signed. Intel macOS, Linux packages, Apple notarization and public distribution remain unverified for this candidate.

## Starting a session

The first snapshot supplies the saved preferences and detected chat agents together. A workspace with no open terminals starts in the composer when the default agent supports Chat and the All tabs filter is selected. Opening the composer launches no provider process.

| Action | Result |
| --- | --- |
| New session, session + or the application shortcut (Cmd+T / Ctrl+T) | Chat for available Claude Code, Codex and Antigravity providers. Terminal for Gemini, missing chat support or an older daemon. |
| Sessions → New CLI session | Terminal launcher, even with Chat selected |
| Open in terminal on a new chat | Review the folder, draft and agent in the launcher before starting a separate session |
| Chats → New chat | Explicit composer, even with Terminal selected |
| Terminals → + or the shortcut in Terminals | Plain shell |
| Sessions → Chats or Continue in chat | Preview the selected session. Send to fork Claude Code or Codex history where available, or review an editable handoff. |
| History → Open chat | Original chat with its own agent, model and turn history |
| History → Go to terminal or Resume in panel | Existing terminal or native CLI resume |

Choose **Settings → New session defaults → Open new sessions in → Terminal** to restore the previous launch behavior. Choose **Chat** to switch back. Each change takes effect across connected clients for future sessions. The preference does not restart providers, resolve pending requests or convert transcripts. Chat uses the selected agent and Claude model. The launcher's permission mode, load profile, effort and Codex display are terminal options. Chat has its own edit controls and [attachment limits](../README.md#chat). Phone sharing still requires a [separate device and project grant](18-chat-mobile.md).

## Upgrade and recovery

1. For a trial alongside a running installation, run `npm run desktop:preview`. The preview uses port 4787, its own profile and tmux socket. It still shares native CLI accounts, transcripts and project files. Use a disposable checkout for experiments.
2. Before upgrading an installation, finish active turns and back up the profile. For a filesystem copy, quit the daemon first and copy the entire profile including memory and SQLite sidecars. Protect the backup like the original. Native provider transcripts and project files live outside the profile.
3. Start only one daemon per profile. If an old panel appears, quit the previous desktop process or service and restart with the matching web bundle. Check any explicit `AGENTVAN_WEB_DIST` override. A nested desktop launch ignores another macOS app bundle's inherited panel path.
4. On a lost connection, reopen the chat and check the last turn before sending again. Use **Retry** for uncertain delivery while the original message ID is available. A daemon restart interrupts unfinished work and invalidates old approvals. Inspect **Changes** before **Resume & send**. If a provider never created its native session, start a new chat.
5. For a UI rollback, switch the preference to Terminal. For a binary downgrade, keep the upgraded profile intact and use a separate pre-upgrade backup with the earlier build. Older builds do not manage the new chat tables.

## Verification

**Automated checks.** `npm run check` passed type checking, web and phone builds, 291 daemon tests, 5 desktop tests and 17 web tests. The suite uses fake providers for chat. It covers default selection, invalid preferences, terminal fallback, preserving an unresolved request and nested desktop asset resolution.

**Upgrade rehearsal.** Created private SQLite online backups from two local profiles, opened only the copies with the candidate and ran SQLite quick checks. Compared ordered row digests for sessions, messages, terminals, episodes, orchestration runs and existing chat tables before and after migration and preference changes. Schema 13 upgraded to 15. A schema 15 preview reopened with its five chat turns intact. Reopening the database preserved the terminal preference. The original profile databases were never opened for migration. Temporary copies were removed.

**Two-client checks.** A packaged desktop daemon served Chrome and Electron using a disposable profile and a linked Git worktree. Both clients opened Chat on first launch, found a native transcript through search, returned from History to the originating chat, displayed the checkout diff, opened its orchestration plan and memory review, and ran a command in a two-shell grid. Closing both event and chat sockets preserved the draft and restored the session on each client. A cold start retained three chats, two shells and a Gemini terminal with their original IDs.

### Live provider smoke tests

| Provider | Candidate result |
| --- | --- |
| Claude Code | Read and edited a fixture. Changed the default to Terminal in Chrome while desktop awaited approval. Reloaded desktop, verified the same unresolved turn and unchanged file, then approved once and checked the diff. |
| Codex | Selected via saved default. Sent a text-only prompt in Chrome and verified the reply. Requires a ChatGPT login. |
| Antigravity | Selected via saved default. Verified a text reply in desktop with Claude Sonnet 5.5 Low explicitly selected. The tested edit flow is limited to a reviewed single file. |
| Gemini CLI | Verified terminal routing, startup and persistence. Chat remains disabled after the [Phase 4 authentication failure](18-chat-mobile.md). |

**Composer checks.** Claude Code, Codex and Antigravity each identified a color from a test image and a marker from a separate text attachment. Claude Code read a second attachment on a read-only follow-up and left the test file unchanged. The installed Claude Code CLI advertised `fable` during initialization. Model inference used the default Claude model. Chrome and Electron checks covered selecting, pasting, dropping and removing files and switching between linked worktrees.

**Session continuation.** Claude Code and Codex recalled a test marker from separate native forks. The preview displays the 12 most recent indexed messages, clipped at 4,000 characters each. The first message checks the indexed session, folder, provider and revision before asking the CLI to fork. A fork keeps a local display snapshot. Follow-ups resume the new ID. An edited summary sent to another agent omitted the prior messages and preserved the original terminal.

See the [provider capability matrix](18-chat-mobile.md) for tested versions, limits and phone controls. Before publishing, repeat the package checks on the remaining targets, complete signing and distribution checks, and keep Gemini in Terminal until live authentication and interaction tests pass.
