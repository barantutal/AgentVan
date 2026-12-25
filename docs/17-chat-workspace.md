# 17 — Chat workspace

**Phase 3 · 2026-12-21** · [AgentVan 1.0 roadmap](13-agentvan-1.md)

Open a conversation in Chats and select **Handoff** or **Changes** in the header. The right panel has three tabs (**Changes**, **Context**, and **Handoff**). Drag its edge to resize it. The terminal icon toggles a separate bottom drawer.

## Changes

Select a path to inspect its staged and unstaged changes. The root shown above the list is the Git checkout containing the chat folder, including when the folder is a subdirectory of a linked worktree. The panel refreshes on chat state changes. Choose **Refresh** after editing files elsewhere.

- **Pre-existing** marks a path already changed when a new chat started.
- **Edited in this chat** marks a path the provider reported successfully editing after an approval. Both labels can apply. These labels describe the file's history. Other people or tools may have changed any line in the current diff.
- **Working tree** covers everything else, including changes of unknown origin in older chats.

The authenticated endpoint derives the checkout from the stored chat, rechecks Git status and accepts only a listed literal path. Review is read-only. The daemon saves paths and flags for attribution. It reads current diffs on demand. Git is optional for chatting. A missing baseline leaves earlier changes unattributed.

The list allows up to 5,000 files and 1 MiB of status output. Renames appear as deletion and addition. Submodules are excluded. Preview limits are 128 KiB per diff or untracked file and 2,000 rendered lines per section. Untracked links and special files are skipped.

## Context and shell

**Context** shows available token counts and links to the native transcript. Claude Code also supports the [detailed context inspector](08-context-inspector.md). Review matching inbox proposals or open [memory review](12-memory-review.md) history. Opening the panel never approves a memory or injects it into chat.

The panel links to [orchestration runs](11-orchestration.md) associated with the checkout or a recorded worker workspace. Choose **Back to chat** to return with the message draft intact. A new run starts at setup and retains the usual approval gates.

Choose **Shell** and **New shell** to start a tmux shell in the chat folder. Hide the drawer to leave the shell running. Confirm **Close shell** to end it. Manual commands run with your shell permissions.

## Handoff

Wait for the current turn to finish. **Handoff** prepares an editable draft locally without calling a model. It masks recognized secrets (including unterminated private key blocks) before selecting text, preserves complete Markdown blocks (tables, code fences, links, lists and headings with their body), and allocates space according to the destination:

- **Smart** (default): targets up to 16,000 characters for local Chat, 10,000 characters for Terminal (with shell-quoted byte headroom), and 3,500 characters for paired machines.
- **Detailed**: targets up to 48,000 characters for local Chat, 16,000 characters for Terminal, and 4,000 characters for paired machines.
- **Generate AI summary** (optional): runs only on explicit request, routes away from an exhausted source provider when possible, separates unapproved proposals from confirmed decisions and completed work, and revalidates the source turn before returning.

Switch between safe Markdown **Preview** and raw **Edit** views backed by the same draft. The header displays provenance (local excerpts, cached summary, outdated summary, or AI summary), included/omitted message counts or partial-history warnings, and destination capacity. Unsaved manual edits are preserved when refreshing, switching modes or receiving a late summary, with an explicit prompt to replace or keep your edits. The checklist marks itself outdated after manual edits and keeps agent-attributed file edits separate from unattributed working-tree changes. Chained handoffs unwrap prior AgentVan boilerplate and stale Git snapshots while keeping user edits intact.

Choose **Review in terminal launcher…** to open the same folder and editable draft in the terminal launcher. If a Chat draft exceeds terminal character or shell-quoted byte limits, the launcher retains your text, blocks launch and offers **Shorten to fit terminal** for review. Opening the launcher does not run a command.

Choose an installed chat agent, model, and permission mode before sending. Local handoffs default to a reviewed mode (**Supervised** for Codex and Antigravity, **Ask before edits** for Claude Code, or **Read only** when the source chat is read-only), and you can explicitly pick any mode supported by the target agent (including **Accept edits**, **Auto**, **Plan** for Claude Code, or confirmed one-turn **Full access** for Codex and Antigravity). Sending starts a separate thread in the same directory. Only the reviewed message is submitted as the first prompt. The daemon checks the source turn, directory and target agent. A changed source turn requires a fresh draft. Delivery retries reuse the same message ID. **Original chat** and **Context → Linked chats** connect the threads across reloads.

For a local handoff to Antigravity, you can also choose a tool profile before sending. **Full** is the default tool set; switching permissions to **Read only** restricts tools to **Files**.

### Across machines

The [desktop handoff](guide.md#cross-machine-handoff) prepares a separate, text-only draft (up to 3,500 characters in Smart mode or 4,000 in Detailed mode, validated against `phoneChatText`). It supports **Preview** and **Edit** views with unsaved-edit protection. For a remote source, the paired interface limits excerpts to visible chat text, respects upstream truncation and excludes tool details, attachments, project memory and Git status. The desktop checks the source turn, grant, permissions and original draft again before submitting the edited message. The new chat uses the destination’s folder and installed agent. A local folder is pinned by project identity. A remote folder is pinned by its sharing grant. The first turn uses restricted tools and skips saved approval rules.

An optional Git transfer runs separately from the text draft. The desktop requests the tracked diff only after **Review Git changes** and checks the destination with the base commit alone. On confirmation it compares a fresh source diff and submits the reviewed patch to the selected checkout. The host checks the folder identity, access, HEAD, clean status and patch with `git apply --check --index` before applying to the working tree. The remote form allows one write attempt. Chat creation takes its baseline after application, so transferred edits count as preexisting work.

The desktop reuses the local turn ID or the remote new-chat ticket on retries. Each remote host keeps one short-lived receipt per device for an identical retry. The receipt contains a request digest and identifiers. The desktop stores links separately from chat records so hosts never have to recognize each other’s chat IDs.

## Verification

Run `npm run check`. The [worktree tests](../apps/daemon/src/chat/changes.test.ts) exercise isolation, mixed staging, path restrictions and attribution. The [chat tests](../apps/daemon/src/chat/service.test.ts) cover stale handoffs, retries and source continuity.

Live checks used macOS Chrome and development Electron, a disposable linked Git worktree and an orchestration plan generated with a fixture provider. Claude Code and Codex each edited a file with approval, then handed off to the other agent. Checks included switching to the run and back, opening memory review and the context inspector, checking the shell directory, reloading a linked chat and preserving attribution after daemon restart. Packaged and Linux builds were outside these checks.
