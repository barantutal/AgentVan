# 18 — Provider coverage and phone access

**Phase 4 · 2026-12-21** · [AgentVan 1.0 roadmap](13-agentvan-1.md)

## Chat capability checks

These results include historical tests from the 1.0.0-rc.1 candidate. The current Chat providers are Claude Code and Codex; the terminal launcher stays available for all four agents.

| Provider | Text, history and continuation | Interrupt and recovery | Changes | Questions |
| --- | --- | --- | --- | --- |
| Claude Code 2.1.353 | Live stream and native session | Stop and resume | Full Edit and Write previews, one-time decisions | Single choice |
| Codex 0.178.0 | Live stream and native thread | Stop and resume | Complete patches, one-time decisions | Single choice, asynchronous path tested live |
| Antigravity 1.6.3 | Live stream, `session/resume`, models + reasoning levels, mid-turn steering | Stop (`session/cancel`) and resume | Edit, Write, unified Patch, Command and MCP approvals | ACP `elicitation/create` (`ask_question`) and `interaction_*` questions |
| Gemini CLI 0.70.0 | ACP initialized and created a session. First model request returned HTTP 401. | Unverified | Unverified | Unverified |

Choose **Gemini · Open terminal…** to open the existing terminal launcher with the folder and draft prefilled. Gemini and Antigravity remain available in terminal mode. Gemini Chat remains disabled until a working login passes live tests. Never approve project trust on behalf of the user.

### Antigravity

Antigravity Chat runs Google's official `agy acp` (ACP v2) server over stdio. It supports account models and per-model reasoning levels, `session/resume`, file/command/MCP approvals, both `elicitation/create` (`ask_question`) and `interaction_*` questions, and mid-turn steering (`agy >= 1.5.0`). Paired phones can follow, start, and continue Antigravity chats in **Files** + **Ask before edits** mode (including **Continue with safe permissions**).

## Share an existing chat with a phone

1. [Pair the phone](../README.md#mobile-approvals) on the desktop. In **Settings → Mobile approvals**, open **Chats** under that device. Select a folder from recent sessions or chats and choose **Allow**.
2. Open **Chats** on the phone. Each grant covers past and future chats started in exactly that folder. New tasks and Git review grants are independent. Without Continue, the phone can only read shared chats.
3. Enable **Allow Continue** for that device to send a follow-up, stop an active turn, answer a listed question or review an eligible edit. A device with Continue already enabled gets those controls when the folder is shared. Existing Antigravity chat records remain read-only on the phone. Google tool reviews continue to apply to supported terminal hooks.
4. Choose **Remove** to withdraw a folder or **Revoke** to disconnect the device. Existing sessions keep running on the computer.

Open **Continue on phone** in a desktop chat to see which paired devices share the folder. Scan the QR or copy the link to a paired browser. The link identifies the chat and grants no access. When no phone has access, **Mobile settings** opens the pairing and folder controls.

Search by title, project or agent. Pins are local to each browser. Archived chats appear in **Archived** and sending a new message restores them. **Quote** appends an assistant reply or selected text to your draft. **Use again** copies an earlier text prompt into the draft for editing. Neither action sends anything.

Current shared Chat forms support multiple questions, Claude multiple selection, and custom text where permitted. A custom answer can include an image or UTF-8 text file, even with no typed response. Each phone can review answers and filenames it submitted under its current folder grant. Project defaults and saved approvals are managed on desktop or web. Following a phone prompt or decision, the daemon skips saved project approvals for the rest of that turn. In Accept edits, Auto or Full access mode, a phone can stop a working turn. Use desktop or web for new prompts and decisions in these modes.

## Start a chat on the phone

On desktop, enable **Allow Continue** for the phone. Expand **Chats** and check **Allow new chats** next to a shared folder. Creation starts disabled, including for previously shared folders. The New tasks grant only controls terminal launches.

On the phone, open **Chats → + New chat**. Choose a folder, an available agent and a model, or keep the agent default. Enter a message or attach files and tap **Start chat**. New chats from a phone use Ask before edits and skip saved rules. Refresh the options after changing permissions. If the connection drops during launch, check Chats before submitting again.

First messages and follow-ups accept up to 4,000 characters across multiple lines. Attach up to four PNG, JPEG, WebP or UTF-8 files, with a combined limit of 4 MiB and a text limit of 128 KiB. The provider receives their contents.

Drafts stay in memory by default. With Continue, choose **More → Save text drafts** to keep encrypted copies of unsent replies to existing chats on this device. Reopening requires a connection and the same device and folder access. The computer retains a per-device secret and supplies keys for current grants. Files, new chats, question answers and offline sends stay in memory. Sending or clearing a draft removes the saved text. Disabling storage removes saved copies on the next sync. Losing Continue or pairing invalidates the keys. Changing a folder grant invalidates that folder’s drafts. Clearing browser data also removes saved drafts.

If a shared chat used desktop-only tools or automatic permissions, wait for the turn to finish. Tap **Continue with safe permissions** to compose a reply. **Cancel** leaves the chat settings alone. **Send safely** switches this chat to Claude **Files** or Codex **Local** with **Ask before edits** for this and later turns. You can change the settings again on desktop. Project defaults stay the same. This action requires **Allow Continue** and a live connection. It cannot approve an existing request.

While the agent works, **Queue** holds text for the next successful turn. **Steer** sends text to the current Codex turn when available. Both require Continue, the same shared folder and a working turn with no pending request. The daemon rechecks the phone grant before queued work starts. The phone shows the queue count. Review queued and unsent text on desktop.

**Needs you** appears on Chats and Sessions for actionable questions and reviews. Enable notifications under **More** to open the relevant conversation from an alert. Approval and question alerts require access to the folder, Continue and active approval routing.

**Follow** enables completion, stop and failure alerts for an individual shared chat. Read-only phones can also follow. Queued work sends one alert when the queue finishes or stops. Turning notifications off pauses alerts. Removing the folder or changing its **Allow new chats** setting clears associated follows. Tap **Follow** again after restoring access.

The phone polls the dedicated listener for status and streams the open working turn using server-sent events. If streaming fails, the phone falls back to polling. It receives user and assistant text in pages of six turns, up to 4,000 characters per message. Assistant messages support Markdown. **Activity** shows the last 100 tool and decision labels for each turn. Tool logs and raw terminal input stay on desktop. Codex command and extra access approvals require desktop or web. Use the desktop for requests over 32,000 serialized characters, unsupported paths and decisions while approval routing is paused. Pausing routing leaves messaging and stop controls available. A phone decision uses the same pending request as the desktop. The first valid response wins. Decisions expire with the chat request. Phone access does not create a second approval timer.

### Reading long conversations

Use **Load earlier messages** at the top of a chat to read older turns. New replies follow the bottom while you are there. Scroll up to pause following, then tap **↓ Latest** to return to the latest reply and follow live output again.

### Reply image previews on phones and paired desktops

Shared chats render authorized PNG, JPEG and WebP screenshots inline with a touch-friendly pinch/pan lightbox and download action. Paired remote desktops (**Machines**) fetch image bytes through the desktop IPC client (`chatImage`) using the saved pairing credential with `redirect: 'error'` and revoke temporary object URLs automatically.

- Every thumbnail, full-size and download request (`/api/chat/:id/images/:imageId`) rechecks device authentication, active pairing, pinned folder grant and conversation ownership on the host daemon with `Cache-Control: private, no-store`.
- Removing a folder grant or revoking a device immediately blocks subsequent image reads.
- Mobile and remote image metadata omits local host paths (`displayPath`) and local file-import actions; push notifications and relay traffic never include host paths, secrets or image bytes.
- Read-only terminal session views (`/api/messages/:id`) do not expose local filesystem image routes and keep links as plain text rather than broadening permissions.

### Activity Timeline

Open the **Activity** tab on the phone to review a reverse-chronological timeline of verified Chat and terminal Session lifecycle events across Claude Code, Codex, Gemini CLI and Antigravity: task starts, completions, failures, stops, approval requests/decisions and questions/answers. Streaming deltas and individual tool calls are excluded.

- **While you were away** deterministically summarizes unread completions, failures, stops and currently unresolved items needing your attention since this device's last read position. First-time access initializes the baseline so older history is not marked unread.
- **Per-device read state** tracks individual viewed events and **Mark all as read** using an explicit sequence watermark so concurrently arriving events are never swallowed.
- **Filters & pagination** support **All**, **Needs attention**, **Completed**, **Failed** and **Following** with cursor-based pagination (`before`) and lightweight incremental sync (`since` / `rev`).
- **Local-first privacy** stores events in local SQLite (`activity_events`) with automatic 30-day retention cleanup, omits raw terminal output, prompts, tool inputs and credentials, masks recognized secrets in titles, checks device and folder grants on every request and never sends timeline data to the push relay. Removing a folder grant immediately hides its timeline history on that device.

## Verification

Run `npm run check` for the protocol, chat controller and phone route tests. For live checks, use a disposable checkout with a single text file and the installed CLI accounts.

- Send a unique marker, retrieve it in another turn and verify the native transcript. Deny an edit and check the file. Approve a new edit and inspect Changes. Stop a streaming reply and resume after a reload.
- Pair a test browser, verify the chat is hidden, share only that checkout and verify read-only mode. Enable Continue and send a follow-up. Race a phone approval against a desktop denial. Expect one file change and a conflict for the later decision. Revoke the device and check that it returns to pairing.
- Historical rc.1 checks used a development Electron window and phone-sized Chromium client to exercise Antigravity Chat. The phone also answered a Claude question and both handoff directions were checked. A local test proxy supplied the expected private HTTPS origin to the separate loopback listener. Physical phones, Tailscale transport, push delivery, packaged builds and Linux were outside those runs.
