# Image previews in agent replies

**Status** Proposed implementation in five phases. [Implementation prompt](chat-image-previews-prompt.md)

## User experience

An agent can send a screenshot as an ordinary Markdown link. Today a phone emoji in the label can look like a tiny thumbnail. Following the link can lead to a text-only code preview, and a temporary file may disappear before anyone opens the chat.

Use these synthetic examples as regression fixtures. Supply actual test images for the working links.

```markdown
[📱 New design](/tmp/example-screen.png)
![Details](./screens/details.webp)
[Before](screens/before.jpg) [After](screens/after.png)
[Source](src/view.ts:42) · [Website](https://example.org)
```

A valid screenshot should appear in place, with its caption, before the reader clicks. Clicking opens a large viewer. Closing it returns the reader to the same message. A missing image should explain what happened and offer a useful recovery action. Existing text and web links should still work.

## Starting points

Verify these against the checkout before editing. They describe the starting implementation.

| Area | Files | What to reuse or check |
| --- | --- | --- |
| Reply rendering | `apps/web/src/components/Markdown.tsx`, `TranscriptView.tsx`, `ChatView.tsx`, `ChatSubagents.tsx` | Shared assistant items, conversation context, search highlighting and scroll handling |
| Link resolution | `apps/web/src/markdownFileLink.ts`, `apps/web/tests/markdownFileLink.test.mjs` | Relative paths, project boundaries, escaped paths and existing line links |
| File access | `apps/daemon/src/code-preview.ts`, `apps/daemon/src/server.ts`, `apps/daemon/src/chat/attachments.ts` | Project catalog, containment, authenticated routes and PNG/JPEG/WebP signatures. The code viewer expects text. |
| Chat lifecycle | `apps/daemon/src/chat/service.ts`, `apps/daemon/src/db.ts`, `apps/daemon/src/config.ts` | Completed assistant items, stable identities, migrations, archive and configured data directory |
| Other clients | `apps/web/src/components/RemoteChat.tsx`, `apps/web/phone/Conversation.tsx`, `apps/daemon/src/mobile/chats.ts`, `docs/18-chat-mobile.md` | Separate renderers, device identity and folder grants |

## Delivery sequence

Complete each phase in order. Keep each phase testable on its own. Record its commit, checks, observed results and any remaining limitation in the handoff. Use synthetic screenshots and isolated application data.

### Phase 1 — Recognize images and authorize access

- [ ] Parse both ordinary links and Markdown image syntax in assistant content. Preserve the label or alt text. Consume the leading exclamation mark only for image syntax. Ignore inline code, fenced examples, incomplete streaming fragments and unrelated Markdown consumers.
- [ ] Recognize local PNG, JPEG, JPG and WebP candidates, including uppercase extensions, encoded spaces, parentheses and local file URLs. Leave HTTP(S) targets as ordinary external links without automatic network requests. Keep code links with line numbers intact.
- [ ] Resolve relative files against the conversation folder. Reuse the daemon's known-project checks for absolute paths. Validate the requesting conversation and its permissions on the server. Avoid automatic reads outside the conversation's authorized scope. Offer an explicit approved import for other files where appropriate.
- [ ] Define how a producer proves ownership of a temporary screenshot. Prefer a private, per-turn output directory or an authenticated attachment registered by the agent adapter. Trace at least one working producer from creation through the completed reply. A path in generated text alone grants no access. An unregistered temporary path can offer a local file picker for explicit import. Never expose a generic temporary-directory reader.
- [ ] Specify a small reference containing an opaque ID, caption, verified type, dimensions and availability. Use authenticated image responses bound to that conversation. Check real paths, symlinks, regular-file status, signatures, decodability, byte and pixel limits. Set the actual MIME type and disable sniffing. Keep raw bytes out of transcript events, SQLite message text, logs and handoff summaries.

**Exit check** Automated tests cover both syntaxes, distinct project roots, a registered temporary image, an unregistered path, malformed data, oversized images, traversal, symlink escape and unauthorized reads. The existing file-link suite passes. Document the chosen limits and permission boundaries.

### Phase 2 — Render inline cards

- [ ] Display a responsive preview for each authorized image in desktop and web Chat and session transcripts. Use up to 480 × 360 CSS pixels, constrained to the message width. Preserve aspect ratio with contain sizing. Keep portrait screenshots whole and avoid enlarging tiny originals.
- [ ] Place the caption, format, intrinsic dimensions, expand control and download action with the preview. Show controls on keyboard focus and touch as well as hover. Use descriptive accessible names, with a filename fallback for empty alt text.
- [ ] Group consecutive images in the same message into a responsive gallery in source order. Preserve surrounding prose, lists and search highlighting. Keep messages readable on narrow screens.
- [ ] Reserve space from dimensions, lazy-load thumbnails near the viewport and load full resolution on demand. Preserve scroll position during streaming and history loading. Handle loading, missing, unsupported and denied states without broken images. Offer copyable paths only where the user may see them.

**Exit check** Render single, grouped, portrait, landscape, missing and mixed text/code examples. Verify no stray punctuation, duplicate cards, layout overflow or unexpected scroll jumps. Download returns the intended file. Before Phase 3, expanding can show a basic full-size image in a dialog.

### Phase 3 — Add the lightbox

- [ ] Open a labelled modal over a dimmed conversation. Start fitted within 90% of the viewport. Provide fit, original size, zoom in/out, wheel zoom, drag to pan when zoomed, download and a clear close control.
- [ ] Support touch zoom and pan, visible previous/next controls and arrow keys within the current message. Show the position, for example 2 / 4. Reset zoom and pan when changing images.
- [ ] Keep keyboard focus inside the dialog, suspend conflicting chat shortcuts and prevent background scrolling. Close with Escape, the close control or a deliberate backdrop click. Restore the trigger's focus, conversation position and unsent draft. Revoke temporary object URLs and clean up listeners.

**Exit check** Exercise open, zoom, pan, switch, download and close in a real browser. Verify keyboard-only use, touch input, both themes and a failed full-size load. Closing must leave the same message in view.

### Phase 4 — Retain screenshots across restarts

- [ ] Capture approved temporary output as soon as it becomes available, before producer cleanup, even when the chat is closed. Associate it with the final message using stable conversation, turn, item and image identities. Reconcile partial or cancelled turns. A viewer click must never be required for capture.
- [ ] Store private artifacts under the configured AgentVan home, normally `~/.agentvan/artifacts/`. Write atomically with restrictive permissions. Keep metadata separate from the transcript. Deduplicate identical bytes while checking access independently for every reference. Never overwrite an old message's screenshot when a source filename is reused.
- [ ] Preserve images when a chat is archived and restored. On permanent deletion, remove only unreferenced managed copies. Leave source files alone. Verify the actual deletion lifecycle and document cleanup if only archive exists. Handle stale staging files, storage limits and interrupted writes.
- [ ] Resolve older messages lazily when their original files still exist and access is permitted. Explain unavailable files and support explicit reattachment where possible. A deleted, uncaptured screenshot cannot be reconstructed from its link.

**Exit check** Generate an approved temporary screenshot with no open UI, complete the reply, delete the original, restart the daemon and open the old chat. Verify the same pixels and download. Repeat with duplicate references, a reused filename, archive/restore, deletion of one owner, last-reference cleanup and a missing legacy file.

### Phase 5 — Verify clients and release readiness

- [ ] Exercise the desktop shell, local browser, phone UI and paired remote views. Integrate cards and the viewer on authorized clients. Recheck device, folder and conversation grants on every thumbnail, full-size and download request. Revoking access must prevent subsequent reads. Avoid leaking host paths, secrets or image bytes in notifications or relay traffic.
- [ ] Add integration coverage for the full screenshot lifecycle, including the original ordinary-link example. Check long histories, slow loads, keyboard use, narrow viewports, touch gestures and memory cleanup. Verify that user attachments, code previews, external links, quoting and search still behave as before.
- [ ] Update `docs/guide.md` and relevant mobile or privacy documentation with supported formats, storage, cleanup, limits and recovery. Run `npm run check` from this worktree. Report exact results and distinguish real device tests from emulation.

**Exit check** All applicable tests pass. Provide a short acceptance report for each client, a reproducible synthetic demo, the phase commits and any unverified environments. Treat unsupported access as an explicit unavailable state. Never broaden permissions to make a test pass.
