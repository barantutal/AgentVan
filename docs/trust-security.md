# Trust and Security

## Try a task permission

1. Connect a read-only account under **Settings → Integrations**. Start a run without assigning accounts to the planner.
2. In the plan, open **Connected accounts** and select a worker and account. Save the assignments. Leaving everything unchecked is supported. Only selected workers receive the account label, provider and local ID.
3. Approve the plan. If the worker requests data, open the run, select the worker in **Live Routes**, or open **Settings → Permissions**. Check the provider, model, account, operation, parameters and expiry.
4. Deny, allow once, or allow up to four identical reads during this worker execution. Each new scope requires a new decision. The overall limit is four lookups per worker execution. A denied request stops the attempt. Remove the selection and resume to proceed without that account.
5. Review the private answer. Finish privately to discard it. A single complete Calendar lookup can also offer a validated UTC slot for sharing. Only the approved timestamps enter the persisted task summary. The summary is visible to the run, including consumers of the handoff.
6. Revoke active access from the same card. **Stop agents** invalidates pending decisions and active grants. Unlocking starts a new lock revision. Reconnecting or disconnecting invalidates local access. Manage remote OAuth revocation separately with the service.

| Account operation | Model input |
| --- | --- |
| Calendar events | Busy intervals clipped to the approved range and an incomplete flag. Pagination, missing times and all-day events prevent a shareable suggestion. |
| Gmail search | Up to five message summaries including IDs, sender, date, subject and snippet. The message body requires a separate get decision. |
| Gmail get | The requested message summary and a bounded plain text or HTML body. |
| Slack search | Up to five matches including message text, channel, author ID, timestamp and link. |

## Lifetime and audit

The daemon owns each continuation. It derives the project identity, run, task, provider, model, revision and requesting attempt. A later model turn can use the results only while all previous grants for that worker remain valid. Leaders and repairs have no account tools. A new provider needs a new task selection. Legacy agent-wide selections appear as hints.

The authenticated local API accepts only a pending ID and decision. Paired devices have no account decision endpoint. Chat decisions keep their own one-time, turn and project rules. A chat rule or a memory cannot authorize an account lookup.

The ten-minute lifetime starts at request creation. A transaction consumes a use before transport. Failures never refund it. Cancellation signals stop outstanding network and model work where possible. Checks at dispatch and return discard invalidated results. Data already submitted to a provider cannot be recalled. A dispatch event means submission was attempted. It cannot prove receipt.

Live parameters and answers exist in daemon and panel memory. Review shows up to 4,000 characters as untrusted text. The permission journal contains local correlation IDs, provider and operation metadata, times and reason codes. The most recent 100 events in scope are visible for 30 days. Startup and new requests prune old records. Restart invalidates all grants. This local database is not tamper-proof against programs running as the same OS user.

## Memory

Verified MCP changes need matching evidence from the originating user transcript. A supplied confirmation flag alone is insufficient. Unverified proposals, native imports and proposals flagged as access changes require individual review. Existing active files remain untouched during migration. Older pending records without verification enter quarantine when read.

Check the proposed content, source and previous record before approval. A changed proposal or target invalidates the open review. Quarantined records cannot be bulk approved or sent to model review. Reject a proposal to keep it out of active context. Archive an accepted entry to remove it from future active searches. Memory approval never changes permission settings.

## Execution boundaries

| Stage | File and tool controls | Network and environment |
| --- | --- | --- |
| Chat | Existing provider-specific permissions and project rules | Provider dependent |
| Terminal and external sessions | Local user access | Local user access |
| Codex leader and worker | Read-only or workspace-write CLI mode | Provider dependent |
| Claude Code leader and worker | Read tools or edit and shell tools | Provider dependent |
| Gemini and Antigravity leader and worker | Plan mode for read-only work, sandbox flags for writable work | Provider dependent |
| Local acceptance checks, the default | Temporary candidate checkout, supervised command and deadline | Local environment |
| Required isolated checks | Fresh scratch directory, writable candidate checkout, supervised command and deadline | Restricted environment, temporary home and network restrictions checked before launch |

Enable **Require isolation** in execution options when the runtime probe succeeds. macOS uses sandbox-exec with system runtime access. Linux uses Bubblewrap with a private network namespace and system tool mounts. Availability depends on the installed runtime, platform and OS policy. The probe writes a local fixture, attempts to read and overwrite a sibling and attempts a loopback connection to a listening socket. Required checks pause on failure without local fallback. Tools requiring a user profile, package download or access to Git metadata outside the checkout may fail. Review project contents before running commands. The checkout itself may contain sensitive files.

These restrictions apply to mediated operations. They do not isolate independent CLI sessions, prevent providers retaining data or guarantee an OS sandbox for model turns. Git delivery still requires explicit local approval.

## Rollout and rollback

Use a temporary `AGENTVAN_HOME` and a dedicated `AGENTVAN_TMUX_SOCKET` for validation. Run `npm run check` with fake providers. Repeat the isolation tests on each target OS. Only a successful runtime probe enables the isolated profile.

Set `AGENTVAN_ACCOUNT_READS` in the daemon environment before startup.

| Value | Behavior |
| --- | --- |
| Absolute project root | Pilot on the matching canonical project only |
| `on` or unset | Enable the task selection and approval flow on supported runs |
| `off` or any other non-path value | Block new account work. Remove selections to continue without accounts. |

For rollback, stop active work, set the value to `off` and restart this daemon. Retain the database, lock state and memory queue. Inspect the stop report before unlocking. Do not restore an older daemon that ignores these controls.
