# 18 — Provider coverage and phone access

**Phase 4 · 2026-12-21** · [AgentVan 1.0 roadmap](13-agentvan-1.md)

## Chat capability checks

These results include historical tests from the 1.0.0-rc.1 candidate. The current Chat providers are Claude Code and Codex; the terminal launcher stays available for all four agents.

| Provider | Text, history and continuation | Interrupt and recovery | Changes | Questions |
| --- | --- | --- | --- | --- |
| Claude Code 2.1.353 | Live stream and native session | Stop and resume | Full Edit and Write previews, one-time decisions | Single choice |
| Codex 0.178.0 | Live stream and native thread | Stop and resume | Complete patches, one-time decisions | Single choice, asynchronous path tested live |
| Antigravity 1.6.1 | Historical rc.1 Chat tests; existing chats are now read-only | Continue in a terminal session | Use terminal mode | Use terminal mode |
| Gemini CLI 0.70.0 | ACP initialized and created a session. First model request returned HTTP 401. | Unverified | Unverified | Unverified |

Choose **Gemini · Open terminal…** to open the existing terminal launcher with the folder and draft prefilled. Gemini and Antigravity remain available in terminal mode. Gemini Chat remains disabled until a working login passes live tests. Never approve project trust on behalf of the user.

### Antigravity

The Antigravity terminal adapter remains available for `agy` sessions. The earlier Chat adapter was removed: new Antigravity chats and follow-ups are rejected, while existing chat records remain readable and can be handed off to Claude Code or Codex. No database migration is needed. Use a terminal session to continue working with Antigravity.

Use trusted projects in terminal mode. The agent runs under its CLI settings and sandbox. Earlier rc.1 Chat tests covered a reviewed single-file edit; that chat functionality is no longer available. Use terminal mode for Antigravity permissions, custom tools or interactive dialogs.

## Share an existing chat with a phone

1. [Pair the phone](../README.md#mobile-approvals) on the desktop. In **Settings → Mobile approvals**, open **Chats** under that device. Select a folder from recent sessions or chats and choose **Allow**.
2. Open **Chats** on the phone. Each grant covers past and future chats started in exactly that folder. New tasks and Git review grants are independent. Without Continue, the phone can only read shared chats.
3. Enable **Allow Continue** for that device to send a plain-text follow-up, stop an active turn, answer a listed question or review an eligible edit. A device with Continue already enabled gets those controls when the folder is shared. Existing Antigravity chat records remain read-only on the phone; Google tool reviews continue to apply to supported terminal hooks.
4. Choose **Remove** to withdraw a folder or **Revoke** to disconnect the device. Existing sessions keep running on the computer.

Current shared Chat forms support multiple questions, Claude multiple selection, and custom text where permitted. A custom answer can include an image or UTF-8 text file, even with no typed response. Each phone can review answers and filenames it submitted under its current folder grant. Project defaults and saved approvals are managed on desktop or web. Following a phone prompt or decision, the daemon skips saved project approvals for the rest of that turn. In Accept edits, Auto or Full access mode, a phone can stop a working turn. Use desktop or web for new prompts and decisions in these modes.

## Start a chat on the phone

On desktop, enable **Allow Continue** for the phone. Expand **Chats** and check **Allow new chats** next to a shared folder. Creation starts disabled, including for previously shared folders. The New tasks grant only controls terminal launches.

On the phone, open **Chats → + New chat**. Choose a folder, an available agent and a model, or keep the agent default. Enter a plain-text prompt of up to 4,000 characters and tap **Start chat**. New chats from a phone use Ask before edits and skip saved rules. Follow-ups accept one line of up to 1,000 characters. Refresh the options after changing permissions. If the connection drops during launch, check Chats before submitting again.

**Needs you** appears on Chats and Sessions for actionable questions and reviews. Enable notifications under **More** to open the relevant conversation from an alert. Chat alerts require access to the folder, Continue and active approval routing.

The phone polls the dedicated listener for status and streams the open working turn using server-sent events. If streaming fails, the phone falls back to polling. It receives user and assistant text in pages of six turns, up to 4,000 characters per message. Assistant messages support Markdown. **Activity** shows the last 100 tool and decision labels for each turn. Tool logs and raw terminal input stay on desktop. Codex command and extra access approvals require desktop or web. Use the desktop for requests over 32,000 serialized characters, unsupported paths and decisions while approval routing is paused. Pausing routing leaves messaging and stop controls available. A phone decision uses the same pending request as the desktop. The first valid response wins. Decisions expire with the chat request. Phone access does not create a second approval timer.

## Verification

Run `npm run check` for the protocol, chat controller and phone route tests. For live checks, use a disposable checkout with a single text file and the installed CLI accounts.

- Send a unique marker, retrieve it in another turn and verify the native transcript. Deny an edit and check the file. Approve a new edit and inspect Changes. Stop a streaming reply and resume after a reload.
- Pair a test browser, verify the chat is hidden, share only that checkout and verify read-only mode. Enable Continue and send a follow-up. Race a phone approval against a desktop denial. Expect one file change and a conflict for the later decision. Revoke the device and check that it returns to pairing.
- Historical rc.1 checks used a development Electron window and phone-sized Chromium client to exercise Antigravity Chat. The phone also answered a Claude question and both handoff directions were checked. A local test proxy supplied the expected private HTTPS origin to the separate loopback listener. Physical phones, Tailscale transport, push delivery, packaged builds and Linux were outside those runs.
