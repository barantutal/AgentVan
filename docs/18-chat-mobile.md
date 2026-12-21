# 18 — Provider coverage and phone access

**Phase 4 · 2026-12-21** · [AgentVan 1.0 roadmap](13-agentvan-1.md)

## Chat capability checks

These results apply to the tested macOS installations. The two original providers were tested in [Phase 2](16-chat-providers.md). The terminal launcher stays available for all four.

| Provider | Text, history and continuation | Interrupt and recovery | Changes | Questions |
| --- | --- | --- | --- | --- |
| Claude Code 2.1.353 | Live stream and native session | Stop and resume | Full Edit and Write previews, one-time decisions | Single choice |
| Codex 0.178.0 | Live stream and native thread | Stop and resume | Complete patches, one-time decisions | Single choice, asynchronous path tested live |
| Antigravity 1.6.1 | Live ACP text, native transcript and explicit session load | Cancellation and recall after process loss | One-file edit with matching before and after text, allow once or deny | Text question and follow-up message |
| Gemini CLI 0.70.0 | ACP initialized and created a session. First model request returned HTTP 401. | Unverified | Unverified | Unverified |

Choose **Gemini · Open terminal…** to open the existing terminal launcher with the folder and draft prefilled. The terminal screen was checked for Gemini and Antigravity up to the project trust prompt. Gemini Chat remains disabled until a working login passes live tests. Never approve project trust on behalf of the user.

### Antigravity

The [adapter](../apps/daemon/src/adapters/antigravity/chat.ts) uses `agy acp --include-default-customizations=false --sandbox`. Each turn initializes an [ACP session](https://agentclientprotocol.com/protocol/v1/session-setup) over stdio. AgentVan loads the saved native session for a follow-up and ignores replayed messages during loading. It selects an explicit model only when the provider advertises that exact ID. The live run used Claude Sonnet 5.5 Low through Antigravity after the account reported no remaining Gemini model quota. Select a model explicitly to change the default when creating a chat or handing off. No automatic provider or model substitution occurs.

Use trusted projects. The agent runs under its CLI settings and sandbox. AgentVan offers no client-side shell, filesystem or MCP services. For [tool requests](https://agentclientprotocol.com/protocol/v1/tool-calls), the chat adapter accepts a complete single-file `edit_file` request with matching arguments, diff and one-time choices. A successful completion records the file in Changes. Other permission requests are declined. Use terminal mode for other tool permissions or interactive dialogs.

## Share an existing chat with a phone

1. [Pair the phone](../README.md#mobile-approvals) on the desktop. In **Settings → Mobile approvals**, open **Chats** under that device. Select a folder with a chat and choose **Allow**.
2. Open **Chats** on the phone. Each grant covers past and future chats started in exactly that folder. New tasks and Git review grants are independent. Without Continue, the phone can only read shared chats.
3. Enable **Allow Continue** for that device to send a plain-text follow-up, stop an active turn, answer a listed question or review an eligible edit. A device with Continue already enabled gets those controls when the folder is shared. Antigravity file decisions also require **Review Gemini and Antigravity tool calls on paired phones**.
4. Choose **Remove** to withdraw a folder or **Revoke** to disconnect the device. Existing sessions keep running on the computer.

The phone polls the dedicated listener. It receives user and assistant text in pages of six turns, up to 4,000 characters per message. Tool logs and raw terminal input stay on desktop. Use the desktop for requests over 32,000 serialized characters, unsupported paths and decisions while approval routing is paused. Pausing routing leaves messaging and stop controls available. A phone decision uses the same pending request as the desktop. The first valid response wins. Decisions expire with the chat request. Phone access does not create a second approval timer.

## Verification

Run `npm run check` for the protocol, chat controller and phone route tests. For live checks, use a disposable checkout with a single text file and the installed CLI accounts.

- Send a unique marker, retrieve it in another turn and verify the native transcript. Deny an edit and check the file. Approve a new edit and inspect Changes. Stop a streaming reply and resume after a reload.
- Pair a test browser, verify the chat is hidden, share only that checkout and verify read-only mode. Enable Continue and send a follow-up. Race a phone approval against a desktop denial. Expect one file change and a conflict for the later decision. Revoke the device and check that it returns to pairing.
- A development Electron window and a phone-sized Chromium client exercised the Antigravity flow. The phone also answered a Claude question. Both handoff directions were checked. A local test proxy supplied the expected private HTTPS origin to the separate loopback listener. Physical phones, Tailscale transport, push delivery, packaged builds and Linux were outside these runs.
