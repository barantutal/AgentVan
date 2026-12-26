# Visibility and control

Live Routes groups work by project. Select a run to inspect the leader, workers, dependencies, results received for the current attempt, recent steps and reported usage. Arrow keys, Home and End move between tasks. Missing usage is shown as “Not reported”. Warnings appear after three matching check failures in ten minutes or five matching structured tool failures in two minutes. They never trigger an automatic stop.

## Stop agents on this computer

1. Open **Stop agents** in the workspace bar. Review the local targets. The daemon takes a fresh inventory at confirmation and checks again during cancellation.
2. Choose **Stop agents and lock** once. The local daemon blocks launches and agent terminal input, invalidates pending approvals and requests cancellation. Unsaved terminal state can be lost. Queued messages remain unsent.
3. Check **Stop report**. **Stopped** means the managed runner exited, the verified tmux session disappeared or the run paused with a saved checkpoint. **Completed** includes a Git delivery that finished. Shells, external sessions and other computers are outside scope. Detached processes may continue.
4. Inspect **Stop failed**, **Unverified** and **Inspect Git changes** before continuing. After ten seconds outstanding work is marked unverified or flagged for Git inspection. Late confirmations can update this report. A daemon restart does not count as proof of termination. Check the local diff before retrying an interrupted delivery. No automatic rollback is performed.
5. Choose **Unlock launches** locally when ready. This opens admission without resending messages, resuming paused runs or restoring closed terminals. If a lock write failed, check the lock again after restarting.

**Settings → General → Lock launches** remains available independently. This blocks new work and clears approvals. Existing agents may continue.

## Rollout and recovery

Keep the lifecycle journal and launch lock available throughout rollout. Verify the read-only route details and alerts first. The stop control is enabled by default on macOS and Linux. Set `AGENTVAN_EMERGENCY_STOP=0` in the daemon environment and restart to hide the stop control and disable new emergency requests. A saved lock remains effective and can still be opened locally. The last report is saved with the lock in the local SQLite database. Avoid downgrading to a build that ignores the lock until active work has been inspected.

## Release verification

Use Node 22, Git, installed workspace dependencies and tmux on the test machine. Run `npm run check` from the workspace root. For the platform-specific regression suite run the following from the same directory.

```sh
node_modules/.bin/tsx --test \
  apps/daemon/src/emergency-tmux.test.ts apps/daemon/src/emergency-stop.test.ts \
  apps/daemon/src/launch-gate.test.ts apps/daemon/src/agent-events.test.ts \
  apps/daemon/src/terminals.test.ts apps/daemon/src/orchestration.test.ts \
  apps/daemon/src/loop-warning.test.ts apps/daemon/src/mobile/mobile.test.ts
```

The tmux test uses a temporary AgentVan home, a random private socket, a fake agent and two independent sessions. It checks the real session inventory and reopens the database after server loss. A skipped tmux test is insufficient for release. Orchestration tests use temporary Git repositories and fake providers.

| Scenario | Expected evidence |
| --- | --- |
| Two projects, identical task names, provider change | Distinct run IDs, separate warning counts and preserved selection |
| Replayed or missing events | Cursor recovery without duplicate lifecycle events |
| Untrusted handoff | Masked secrets and unchanged authority |
| Concurrent stop requests | One operation ID, rejected stale unlock, independent outcomes |
| Delayed cancellation, storage failure or restart | No false confirmation, admission closed, eventual evidence displayed when available |
| In-flight launch and Git apply | Managed terminal gone, completed checkpoints preserved, delivery finishes or requires inspection |
| Paired clients | Phone listener exposes neither emergency endpoint nor unlock. Old approval tickets fail |
| Narrow screen | Preview, cancel, confirm, report and explicit unlock remain accessible |
