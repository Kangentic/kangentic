---
type: Reference
title: Session state machine
description: The in-memory SessionStatus versus the persisted SessionRecordStatus (which adds the DB-only orphaned), every transition and its trigger including held pauses and OS-killed recovery, and how session events and store state are scoped by projectId.
tags: [sessions, state-machine, status, orphaned]
sources:
  - resource: src/shared/types.ts
    title: SessionStatus and SessionRecordStatus
  - resource: src/main/pty/session-manager.ts
  - resource: src/main/transition-engine/session-lifecycle.ts
  - resource: src/renderer/stores/session-store.ts
---
# Session state machine

An agent CLI session is spawned, queued, suspended, resumed and recovered through one state machine. The steps of each live in the sibling concepts listed in the [sessions index](index.md).

There are two separate state representations:

- **`SessionStatus`** -- in-memory runtime state of a `ManagedSession` inside `SessionManager`. Values: `running`, `queued`, `exited`, `suspended`.
- **`SessionRecordStatus`** -- persisted in the SQLite database as a `SessionRecord`. Values: `running`, `queued`, `suspended`, `exited`, `orphaned`.

The in-memory `SessionStatus` does not include `orphaned` (that is a DB-only concept discovered on next launch). Both types include `queued` - the DB record is created with `status: 'queued'` at spawn time and promoted to `running` when a concurrency slot opens.

```
                  +----------+
                  |  queued  |
                  +----+-----+
                       |
              slot opens (SessionQueue promotes)
                       |
                       v
+------------+    +----------+    +-----------+
| suspended  |<---| running  |--->|  exited   |
+-----+------+    +----+-----+    +-----------+
      |                |                ^
      |                | app crashes    | killed while queued
      |                v                |
      |           +----------+    +-----+----+
      +---------->| orphaned |<---|  queued   |
   (recovery)    +----------+  (app crashes)
```

## States

| State | Scope | Description |
|-------|-------|-------------|
| `queued` | Both | Waiting for a concurrency slot or a column's agent limit to open |
| `running` | Both | PTY is live, Claude Code CLI process is active |
| `suspended` | Both | PTY killed, but session ID and files preserved for resume. A start that never reached an agent leaves one too, with `Session.startBlockedReason` set so the card says why. `Session.suspendedBy` says who paused it, the value the pause was recorded with (`'system'` for an orphaned or exited record that startup marks suspended), so an idle pause reads "Paused while idle" |
| `exited` | Both | Process exited naturally or was killed; terminal state |
| `orphaned` | DB only | App crashed while session was running; discovered on next launch |

## Transitions

| From | To | Trigger |
|------|----|---------|
| `queued` | `running` | Concurrency slot opens, `SessionQueue` promotes. A queued resume's command carries its column's message, so the promotion delivers it and clears the record's `prompt_owed_swimlane_id`, `owed_messages` and `queued_at` |
| `queued` | `exited` | A queued fresh start a move ended (`settleQueuedRecord` with `'end'`): it gives up the id minted for it, and the destination builds its own opening. A queued record with no `agent_session_id` settles here on every path, a quit and a pause included, because with no conversation id a later Resume has nothing to name |
| `queued` | `suspended` | A queued fresh start that a quit or a pause interrupted (`settleQueuedRecord` with `'keep'`). It keeps its minted id, its `agent_never_ran_at` mark and its `prompt`, so the next launch or the Resume button starts it fresh on the opening it was queued with, and a user's Pause of it is a held pause that survives a relaunch. A move or a restore from Done into a column that starts no agent ends it (`endKeptFreshStart`, `suspended` to `exited` with its id given up), because its prompt was built for the column it queued in |
| `queued` | `suspended` | A queued resume that is quit, paused or moved before it starts (`settleQueuedRecord` to `suspendQueuedRecord`). `settleQueuedRecord` reads what the record is off its row (`queuedRecordKind`): an `agent_session_id` with no `agent_never_ran_at` mark is a resume. It never asks the session, whose `resuming` flag once said a recovered replay was a fresh start and cost a task its conversation. The record it resumed was already retired, so this one keeps the conversation. It keeps its column's message too: the engine stamped `prompt_owed_swimlane_id` when it wrote the record queued, so startup recovery and the Resume button open on the record's `prompt` while the task is still in that column (`owedQueuedPromptOf`). Opening the task resumes nothing and keeps the Resume button. A recovery that queues again stamps its new record, and one whose resume command cannot carry the message leaves the record for Resume, which types it in. A message the queued start was still to type stays on the record too (`owed_messages`), and Resume or recovery types it |
| `queued` | `suspended` | A start refused at promotion (`agent-start-refused`): its folder went while it waited (`worktree-missing` for a task worktree, else `folder-missing`), its command is too long for its shell (`prompt-too-long`), or its `.cmd` shim cannot be read past (`prompt-too-long` past cmd's typed budget, `shim-unreadable` for arguments cmd would act on; an agent's line past the budget only in bytes runs, unless cmd would act on it). The registry row pauses with the refusal's `reason` and the record settles as a pause settles it (`'keep'`): a fresh start or a resume is kept suspended as in the two rows above, so Resume is there to press, and a record with no `agent_session_id` exits as in the `queued` to `exited` row |
| (none) | `suspended` | A direct start refused by an `AgentStartRefusedError` before the old session is touched: its folder is gone (`AgentCwdMissingError`), or its command is too long for its shell (`AgentCommandTooLongError`, `prompt-too-long`), or a launch past cmd's typed budget, in any shell, has a `.cmd` shim it cannot read past (`AgentBatchShimUnresolvedError`, also `prompt-too-long`; an agent's line past it only in bytes runs, unless cmd would act on it), or a PowerShell or Git Bash launch whose `.cmd` shim it cannot read past has arguments cmd would act on (the same error, `shim-unreadable`, Sentry DESKTOP-4Z). `showRefusedStart` registers a suspended row with the reason, or puts it on the paused row the task already has, and the caller still rejects. A running session is left alone |
| (none) | `suspended` | Startup recovery finds a task whose worktree folder is gone and `canRecreateWorktree` says Resume can make it again. The task keeps its row and branch, and `registerSuspendedPlaceholder` carries `worktree-missing`. A worktree on an SSH host that the host cannot prove is the task's ends the same way with `worktree-taken`. A task nothing can recreate a worktree for falls back to the project checkout instead. That holds at startup, and at any later start whose `ensureTaskWorktree` makes no worktree while the task's worktree folder is gone and the project folder exists (it re-reads the row first, so a Done move's kept branch is never dropped, and it never demotes a project on an SSH host, whose worktree folder here is only a stand-in) |
| `running` | `suspended` | Task moved to Done or `auto_spawn=false` column (a move to Done also closes the task's pop-out windows and destroys its offscreen lane, `closeTaskWindows`) |
| `running` | `suspended` | A column or Board Profile edit flips `auto_spawn` to false while the task is already sitting there, with no move at all (`reconcileAutoSpawnChange`, `suspended_by='system'`) |
| `running` | `suspended` | The user pauses it (`suspended_by='user'`), or the idle timeout does while it waits on the user (`suspended_by='auto'`). Both go through `pauseTaskSession`, which writes the record before the PTY goes down. Both are held pauses: no restart or auto-spawn starts the task again until the user resumes it, and a column move does only as the owner's move of an `'auto'` pause into a column that starts agents. A person opening a task lifts an `'auto'` pause too ([Resume on open](resume.md#resume-on-open)). So is a `'low_memory'` row an earlier version wrote, except that a restart resumes one on a running workflow's task; nothing writes that value now |
| `running` | `exited` | Task moved to To Do (full cleanup via `cleanupTaskResources`; its pop-out windows close and its offscreen lane is destroyed, `closeTaskWindows`) |
| `running` | `exited` | Process exits naturally or is killed. Every `-> exited` transition also runs browser cleanups, guarded on the transition so a repeated `onExit` cannot re-run them and best-effort so a failure never stops the record being marked exited. `destroyLanesForSession` destroys any offscreen browser surface that session opened, which is the guarantee that a surface cannot outlive its agent (see decision 29 in the [Embedded browser decision log](../embedded-browser/decision-log.md#29-an-agents-browser-survives-the-user-closing-the-task-window)). `releaseViewportOverridesForSession` puts back any viewport the session overrode on a PANE it did not own: a pane is the user's and survives the agent, so an override left behind renders a desktop layout at a fraction of the pane's width with nothing on screen explaining why ([decision 38](../embedded-browser/decision-log.md#38-an-agent-chooses-its-viewport-and-the-mechanism-follows-the-surface)). A lane needs no such release, since its viewport is its window and the window is being destroyed. In the same promise, `releaseThrottlesForSession` lifts any network, CPU or request-hold throttle the session set, so a pane is not left slow |
| `running` | `exited` | The agent CLI exited on its own while its shell PTY survived, so no PTY exit ever fired. The bg-shell watcher's [agent-absence sweep](agent-absence-sweep.md) confirms it over two probes and retires the session |
| `running` | `suspended` | A task's agent launch never started (an adapter with `reportsAgentStart` showed no SessionStart, alt-screen entry or SessionEnd), found by the same sweep. It is paused through `pauseTaskSession` (`suspended_by='system'`, not a held pause) instead of retired, so the task keeps its Resume, and with no sign the agent ran it is started once more on a fresh PTY. If the pause does not land, the row is retired as in the row above ([A task whose launch never started is paused](agent-absence-sweep.md)) |
| `running` | `suspended` | An update of an SSH host's program stops the task agents on that host while every one is between turns. Each goes through `pauseTaskSession` (`suspended_by='system'`, not a held pause), re-checked under its task lock, and the update resumes exactly those records once the new program runs, whatever the resume settings say (`resumeSessionsAfterProgramUpdate`, [Updating the program](../../platforms/ssh-remote.md#updating-the-program)) |
| `running` | `orphaned` | App crashes, leftover `running` DB record found on next launch. Not a record on an SSH host that recovery's step 0 keeps (pending or rejoined): it stays `running` until its host answers ([Crash recovery](crash-recovery.md)) |
| `queued` | `orphaned` | App crashes, leftover `queued` DB record found on next launch. A queued resume's `prompt_owed_swimlane_id` survives the crash, so recovery replays its column's message as for a quit. So does `owed_messages` |
| `suspended` | `running` | Task moved to active column, resumed via `--resume` |
| `suspended` | `exited` | Replaced by a new session on resume, or an older record on the track of an agent recovery took back from an SSH host (`retireRecord`). Also a kept fresh start whose task moves or is restored into a column that starts no agent (`endKeptFreshStart`). A restore into To Do is not this case: it deletes the task's session records |
| `orphaned` | `running` | Session recovery on project open |
| `orphaned` | `queued` | Session recovery on project open, when the resumed spawn queues at the concurrency limit. `resume-suspended.ts` and `auto-spawn.ts` write the record `queued`, as the board path does, so a quit settles it as a queued record |
| `orphaned` | `exited` | Recovery dedup, failed recovery, or an older record on the track of an agent recovery took back from an SSH host (`retireRecord`) |
| `exited` | `exited` | A resume replaces a record that had already ended on its own (`retireRecord`'s fallback CAS). Confirms the row is out of the way without restamping `exited_at`, so the CLI's real end time survives a later restart; only the `suspended` and `orphaned` rows above get a fresh stamp |
| `orphaned` | `suspended` | Pause-on-restart setting upgrades a crashed session (`markRecordSuspended`) |
| `exited` | `running` | OS-killed (abnormal `exit_code`) session resumed by recovery on project open (`getInterruptedExited`); the new record is written `queued` instead when its spawn queues, as in the `orphaned` row above |
| `exited` | `suspended` | Interrupted-exited record CAS-upgraded by recovery (non-target / non-auto-spawn / auto-resume-off), a PTY exit during app shutdown (onExit hardening), or a launch whose shell died before its typed line ran, parked with `system` by the `exit` listener ahead of its one retry (`parkExitedLaunch`; the registry row turns `suspended` in place through `parkFailedLaunch`) |
| `running` | `suspended` | App shutdown race: PTY exits while `isShuttingDown()` (onExit hardening keeps it resumable) |

## Project-Scoped Session State

Sessions from non-active projects must not interfere with the active project's terminal panel, activity icons, or store state. This is enforced at three levels:

1. **IPC event forwarding** -- All session events (`data`, `usage`, `activity`, `event`, `status`, `removed`, `exit`) include the session's `projectId`. The renderer filters events by comparing against the current project.
2. **Cache getters** -- `getUsage`, `getActivity`, and `getEventsCache` accept an optional `projectId` parameter. When provided, `SessionManager` returns only data for sessions belonging to that project.
3. **Store scoping** -- `syncSessions()` fetches usage and events scoped to the current project, but activity unscoped (sidebar badges need cross-project data). On project switch, `activeSessionId`, `dialogSessionIds`, `openTaskId`, `sessionUsage`, and `sessionEvents` are cleared; `sessions` and `sessionActivity` are preserved for the sidebar. A generation counter invalidates any in-flight `syncSessions()` calls from the previous project, and a snapshot-based merge preserves IPC-delivered status updates that arrive during the async gap.

**Sidebar exception:** Activity state (`thinking`/`idle`) is always forwarded and stored regardless of project, so the sidebar can show badge counts for all projects. Auto-focus and sync triggers are gated to the current project only.

## See Also

- [Settings](../../settings/index.md) -- permission modes and session limits
- [Agents](../../integrations/agents/index.md) -- command building, hook injection, per-agent CLI details
- [Transition Engine](../automations/transition-engine.md) -- what triggers spawns and suspends
- [Activity Detection](../activity/index.md) -- thinking/idle state from hooks
