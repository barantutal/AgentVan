# Implementation prompt for the next agent

Implement image previews for agent replies in AgentVan. Work in the existing `work/chat-image-previews` Git worktree on `feat/chat-image-previews`. If already in that worktree, stay there. Confirm the Git root, branch and status first. Preserve unrelated changes and leave the main checkout untouched.

Read [the five-phase plan](chat-image-previews-plan.md), `CONTRIBUTING.md` and the relevant parts of `SECURITY.md`. Check the current implementation before choosing file names or data structures. The plan is the acceptance checklist. This task calls for working code, tests and user documentation.

## How to work

1. Start with a failing regression test for an ordinary assistant link such as `[📱 New design](/tmp/example-screen.png)`. Also test standard Markdown image syntax. Use generated fixtures and a disposable AgentVan home. Keep real conversations, credentials and personal screenshots out of tests and commits.
2. Work sequentially through the five phases below. At the beginning of each phase, state the goal, the files you expect to touch and how you will verify the result.
3. Implement one phase at a time. Run its focused tests and relevant type checks, inspect the diff, fix failures and commit the completed phase separately with an English commit message. Report the commit ID, test results and any gaps. Continue to the next phase without waiting for routine confirmation.
4. If a genuine blocker prevents completion, identify the affected phase and the smallest decision or missing dependency needed. Continue independent work where possible. Never report an unverified phase as complete.
5. Keep all changes local to this branch. Leave publishing, opening a PR, merging and releasing for a separate request.

## Phase checkpoints

| Phase | Deliverable | Evidence required before moving on |
| --- | --- | --- |
| 1 | Recognize local image links, establish authorized image access and connect a real producer of temporary screenshots | Parser and daemon tests, including denied access, invalid files and unchanged source links |
| 2 | Show responsive inline previews, captions, gallery, download and fallback states | Render tests and visual inspection of portrait, landscape, multiple and missing images |
| 3 | Add an accessible lightbox with zoom, pan and navigation | Browser interaction test covering focus, keyboard, touch, scroll and draft preservation |
| 4 | Persist authorized screenshots before temporary files disappear, deduplicate and clean up | Restart test after source deletion, archive/restore and shared-reference cleanup tests |
| 5 | Verify desktop, web, mobile and remote clients, permissions and docs | Full `npm run check`, client test matrix and a short reproducible demo |

## Guardrails

- A model-generated path is untrusted input. Tie reads to an authorized project, registered output or explicit user selection. Never allow arbitrary reads from `/tmp` or automatic remote image fetches. Enforce authorization on the daemon for thumbnails, originals and downloads.
- Keep the existing code preview for source files and existing HTTP(S) behavior for web links. Preserve the original Markdown for copying, quoting and search.
- Capture temporary images even if nobody opens the chat. Show a useful fallback for old links whose bytes no longer exist. Do not claim to have recovered a missing file.
- Follow the repository's English convention for code, tests, documentation and commits. Give the user progress updates and the final report in Turkish.

## Final handoff

List the five phase commits and the checks actually run. Describe the exact path from an agent-generated screenshot to a restored preview after restart. Include manual verification steps, storage and cleanup behavior, known limitations, and any devices or environments that were unavailable. Finish with the worktree path, branch and Git status.
