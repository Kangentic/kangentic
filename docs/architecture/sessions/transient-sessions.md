---
type: Reference
title: Transient sessions
description: "Command Terminal slot claims, cold startup, saved prompt delivery, SSH ownership, restoring or resuming conversations, and rebuilding slots after a renderer reload."
tags: [sessions, transient, command-terminal, slots]
sources:
  - resource: src/main/ipc/handlers/transient-sessions.ts
  - resource: src/main/ipc/handlers/command-terminal-restore.ts
  - resource: src/renderer/stores/session-store/transient-recovery.ts
  - resource: src/shared/command-terminal/command-terminal-name.ts
  - resource: src/main/board-prompts/send-board-prompt.ts
  - resource: src/main/board-prompts/prompt-template.ts
  - resource: src/main/ipc/helpers/remote-command-terminals.ts
  - resource: src/main/pty/session-registry.ts
    title: ManagedSession.commandTerminalNamedByUser and its mapping in toSession
---
# Transient sessions

Command Terminals start from the command bar (Ctrl+Shift+P), a saved prompt, or a paired phone's `command-terminal` start. They differ from task-bound sessions in several ways:

- **No task association** - run at the project root with no Kanban task
- **Separate persistence** - conversation history and SSH ownership use their own project tables
- **No resume in place** - a suspend ends the terminal, since no task record keeps its place. What survives is the conversation: `CommandTerminalHistory` records each one the terminal held (`command_terminal_history`), and a later start can resume it by id (see [Resume](#resume)). A quit is not an end: the next launch brings a running terminal back as itself (see [Restored after a restart](#restored-after-a-restart))
- **Queued like any spawn** - at the concurrency limit the row starts `queued` and already holds its slot

A workflow's own agent is transient too. It has no task association, queues like any spawn, and
stores its conversation identity with the workflow. Pause keeps its row and Resume brings back
its conversation.
Everything in this section that is a Command Terminal's alone (the slot, the cap, the end) is
decided by `isCommandTerminalSession`, never by `transient`. See
[Workflow agent](../workflows/workflow-agent.md) for the workflow agent.

A shell pane's session is the third transient kind: the user's own shell with no agent, owned by a
task or a Command Terminal slot (`shellFor`). It holds no slot, never queues, and its row goes when
its PTY exits. `isCommandTerminalSession` excludes it. See
[Shell pane](../renderer/command-terminal.md#shell-pane).

## Identity survives a renderer reload

Which Command Terminal window owns which PTY is a `(projectId, slot)` pairing held in the
renderer's `transientSessions` map. That map is renderer-only memory, held in the session store
whose instance is pinned in `import.meta.hot.data`. A hot update keeps it, a full page reload does
not. Main keeps every transient PTY running regardless, so without recovery a reload left a live conversation with nothing pointing at it,
and the window came back as an empty fresh boot.

Main is the authority for the pairing. `ManagedSession` retains `commandTerminalSlot`,
`commandTerminalBranch`, `commandTerminalLabel` and `commandTerminalNamedByUser` (in memory, not a
DB row, so this does not make a transient session persistent), and `toSession` carries them to the
renderer on every session row. The flag marks a label the user set or cleared by hand
(`session:renameTransient`), which the namer and the resume seed then leave alone. A row main ends
only to start it again in its slot (a move to another account, `restartCommandTerminalOn`, or an
update of an SSH host's program, `remote/program-update.ts`, both through
`endCommandTerminalForRestart`) also
carries `commandTerminalRespawn` on its removal's snapshot: the window stays and adopts the slot's
next terminal, and closes after 60 s if none arrives. `planTransientRecovery`
(`src/renderer/stores/session-store/transient-recovery.ts`) rebuilds the map from that on every
`syncSessions`, for every project:

1. An entry already pointing at a running session is kept verbatim, which preserves the branch
   the HEAD tracker corrected. The name needs no recovery: main holds it on the session row.
2. Every other survivor claims the slot main recorded for it.
3. A survivor whose slot is taken, or that carries none, takes the lowest free slot, so no live
   PTY is left unreachable.

Step 3 is the one case where a terminal is renumbered; see
`src/shared/command-terminal/command-terminal-name.ts` for why that is preferred to orphaning it. A window that
mounts before recovery runs adopts an unpaired live PTY for its slot rather than spawning
(`findAdoptableTransientSession`), so the duplicate cannot be recreated by a race.

## Spawn Flow (`startCommandTerminal`)

`SESSION_SPAWN_TRANSIENT` and the phone's `command-terminal` start both run `startCommandTerminal`
(`src/main/ipc/handlers/transient-sessions.ts`). It first claims a slot: the window's requested
one (`slot-1` to `slot-4`) when it is free, else the lowest free one. The project's non-exited
Command Terminal rows, in-flight reservations and recorded SSH slots count as occupied. Workflow
agents and shell panes have no Command Terminal slot. A start past
`MAX_COMMAND_TERMINALS` is refused (`command-terminal-limit`). The reservation is taken before the
first await and released once the terminal's row registers, which holds the slot from then on. A
start that fails before that releases it too.

`resolveSpawnCli` finds the agent on the registered project's host, or uses local CLI detection for
a local project. An unavailable host refuses the launch before local detection. The following
steps use the registered path for configuration and adapter path mapping.

1. Resolve the target branch: the picker's choice, else the project default base
   (`resolveProjectDefaultBaseBranch`: board default for the path, then `git.defaultBaseBranch`,
   then `main`), after a throttled `fetchIfStale` of that branch. When the tree is on another
   branch, no branch was picked, and there are uncommitted TRACKED changes, it stays put and the
   response carries a `checkoutError` the renderer toasts ("Staying on ..."); nothing else runs.
   Otherwise the handler checks out the target if needed, then fast-forwards it onto
   `origin/<target>` (`--ff-only`, failure ignored) whenever the fetch produced a remote start
   point. A checkout git did not finish falls back to the current branch with a `checkoutError`,
   and git's own reason goes to the log rather than the toast. One where only the repository's
   `post-checkout` hook failed keeps the target branch, with no `checkoutError`. This runs
   on a cold spawn only; a reattach never fetches or checks out
2. Create a session directory at `.kangentic/sessions/<sessionId>/` for bridge files. It is named by the session, not by the tag: a restored terminal keeps its tag, and the project-open sweep running in the same cold open would delete last run's directory
3. `await adapter.ensureTrust(projectRoot, cliTarget)` - trust pre-population, `kangentic` MCP enablement,
   and for Claude the diff-panel write (see
   [Global Config Writes](../../integrations/agents/claude-code.md#global-config-writes-claudejson)). The Command
   Terminal bypasses the two spawn chokepoints, but not this: every path that builds an agent
   command applies the adapter's pre-spawn global-config state first. SSH starts pull the adapter's
   declared host files before trust and push changes after building the command
4. Build the agent command (with MCP server if enabled), passing `capturePromptText` so the
   prompt hook reports the first prompt's text for `CommandTerminalNamer`, and the terminal's own
   made-up task id as `taskProcessTag`
5. Call `SessionManager.spawn()` with `transient: true` and the claimed slot. An SSH start records
   its ownership first and gives the PTY relay the host checkout path and shell
6. If `spawn()` returns an exited row (the shell did not start, so node-pty refused it and its exit
   was already announced), end that row through `SessionManager.endCommandTerminal` and fail the
   start with `CommandTerminalStartError` code `spawn-failed`. A local refusal names the shell and
   points at Settings > Terminal. An SSH refusal points at the host connection and shell.
   The desktop window toasts the refusal and closes, and a phone's start gets
   `command-terminal-start-failed`. A shell that failed to start is never returned as a success

An unattended (phone) start runs the same steps with a non-interactive 5 s fetch, one 6 s git
budget, and no checkout while another running or queued session's cwd is the project root.

The start reads everything from the project its input names, never from the main window's
current project, so it needs no project open on the desktop: a phone and the detached Command
Terminal window both rely on that.

### Saved prompt delivery

A prompt picked in the board toolbar's Prompts menu sends the project and saved prompt IDs to the same
start handler, with the slot of the window the panel opened for it. A start with no panel to show it names no slot, and main picks one. Main reads that
project's prompts from its board files, snapshots the text, and refuses a removed prompt before
starting a PTY. A Command Terminal has no task, so the prompt's task template variables are
dropped (`interpolatePromptWithoutTask`). The new conversation counts as used. Its slot cannot be
replaced by an Earlier selection.

The adapter puts the opening text on the command line when it can preserve it. An opening too long
for its command line, or one a `.cmd` shim would refuse, is typed in where the adapter's
`firstPromptMayBeTyped` allows and refused otherwise
([A prompt too long for its command line](spawn-flow.md#a-prompt-too-long-for-its-command-line)). A typed opening
waits through queue promotion and for the agent's input to accept bracketed paste. It submits
once. If the app cannot confirm delivery, it leaves the terminal open and reports uncertainty.
The start answers only then, but it stops holding the slot once its terminal registers, so a branch
switch meanwhile can start the next terminal there.
Reattachment and restart carry the conversation ID. Only a new saved prompt selection carries
the saved text.

A saved prompt can also go to an agent that is already running (`send-board-prompt.ts`). A
Command Terminal's menu sends it over `session:sendBoardPrompt`, refused unless the session is a
running, writable Command Terminal whose agent has shown it started. A task's header and menu send it over `task:sendBoardPrompt`
with the project stamped at the click. A live, writable session gets the text pasted, with the
task's template variables filled in (`interpolatePromptForTask`, `src/main/board-prompts/prompt-template.ts`),
and answers `sent`. One whose agent is still starting also answers `sent`, and gets it from
held-messages once the agent runs. Any other task holds it through held-messages and answers `held`, and its
next agent gets it in its opening message. A held prompt is stored as written with the row's
`template` flag set, and its variables are filled in when the row is claimed, from the task as it
is then. A held message a person wrote has no flag and is never interpolated. Both read the text
from the project's board files at the send, so a prompt removed since the menu opened is
refused. A starter goes in the UI language, as a prompt the user typed would.

### Resume

A start with `resumeAgentSessionId` resumes an earlier conversation instead of a fresh one. It
reads the conversation's row from the project's history (`resolveResumedConversation`), refusing
with `conversation-gone` when the row is missing or its agent cannot resume by id
(`canResumeConversationById`). It then claims the conversation (`claimResume`), refusing with
`conversation-open` while a live terminal or another resume holds it, so two agents never write
one transcript. The command is built with the conversation's id and `resume`, the spawn is marked
`resuming` and touched (`hasUserInput`), and the terminal's label is seeded from the row so the
namer skips it. The command starts on the model and effort the conversation's context bar last
set, else the project's defaults. A picked model is saved only once the agent's status shows it
(a declined switch saves nothing, and a typed `/model` is never seen), see the
[`command_terminal_history` table](../../database/session-tables.md#command_terminal_history-table). The claim settles in the `finally`: a start that made no terminal
releases it at once, and one that did keeps it until the agent reports the conversation's id or the
terminal ends.

### Restored after a restart

SSH Command Terminals retain their session ID, project, host, task tag and slot in the project's
ownership table. Desktop quit leaves the host PTY running. When the project opens, and again when
its host connects, the desktop matches the record to the live PTY on that host and adopts it
through the relay. Only the host can confirm that the recorded PTY is gone. A record this app can
never take back is ended, so it does not hold its slot at every launch: its agent is one this
version does not know, its slot is unreadable, or the project now lives elsewhere. The process
below describes local conversation restoration.

`command-terminal-restore.ts` (`src/main/ipc/handlers/`) brings back what was running when the app
last went away. The signal is a used `command_terminal_history` row with no `ended_at`. A quit
removes no registry row, so a terminal open at a quit leaves its row open, a crash or an OS kill
leaves the same state, and nothing runs on the synchronous quit path. The pass is gated on
`agent.autoResumeSessionsOnRestart`, with no setting of its own (an SSH host program update's restart in
a slot, below, is not: it brings back a terminal it ended itself), and runs for every project, so the
sidebar count and a phone see the terminals. The cost is real: up to four idle agents per project at
about 1.15 GB of commit each, and no pause reaches them.

Reading Earlier erases the signal: `list()` deletes untouched open rows and stamps the rest ended.
So the pass has two halves:

- **The claim** (`claimCommandTerminalRestore`) is synchronous and runs once per launch, on the first
  touch from any caller: a cold open, `list()`, a phone's `list-earlier`, the panel's wait. It reads
  the newest `MAX_COMMAND_TERMINALS` open rows and `claimResume`s each, so `list()` reads them as
  live. `list()` calls it and waits for nothing more, since the spawn phase can run past a phone's
  10 s budget.
- **The start** (`startCommandTerminalRestore`) runs once, only from the three cold-open paths in
  `handlers/projects.ts`, after `resumeSuspendedSessions` and in a `finally`, so tasks keep first
  claim on `maxConcurrentSessions` and a chain that throws still settles its claims. It starts one
  row at a time, saved slots first, through `startCommandTerminal` with a third argument
  (`CommandTerminalRestoreStart`) that neither IPC nor a phone can reach. So the cap, the reservation,
  the name seed, the rule that a resume never fetches or checks out, and the stop of a `/bg`
  background session all hold, and there is no new spawn path.

The third argument takes the claim as held, keeps the saved process tag so the terminal's Stop still
reaches what it left running, starts at the saved grid (`restoredGrid`) so an agent restored with
the panel closed composes at it, and skips the `command_terminal` feature count. A `slot-taken`
falls back to the lowest free slot. Any other refusal logs one line and settles the claim, and the
conversation stays in Earlier. A fresh terminal never takes the place of one that cannot resume:
it would run a cold start's checkout with nobody at the desk.

With the panel closed a restored terminal behaves like a phone's. The toolbar button, the rail's item and the sidebar count
update live, and the next open adopts it. `useCommandBar.open()` and the detached window's mount
gate wait on `commandTerminalRestore:wait` first, because an empty panel would otherwise offer a
new conversation, which could take a slot the restore is about to fill. The wait has a 10 s ceiling, so a wedged pass never
leaves the shortcut dead, and past 150 ms the toolbar button and the rail's item show a spinner, so a press at boot
is answered. A panel left showing at quit reopens (`reopen-panel.ts`, see
[Command Terminal](../renderer/command-terminal.md#after-a-restart)).

At the session cap a restored terminal starts `queued` and holds its slot, so the reconcile,
`findAdoptableTransientSession` and `planTransientRecovery` count a queued terminal as live. Its
promotion replaces the placeholder row, so `performSpawn` carries the name and its
`commandTerminalNamedByUser` mark across.

A pty host crash takes the same route. A terminal's row goes as its PTY's exit is reported, before
`pty-host-lost` fires, so a `session-removed` listener in `register-all.ts` captures it by
`PTY_HOST_LOST_EXIT_CODE` and claims the conversation in that emit, or the rail would offer it in
Earlier while the host restarts. `recoverSessionsAfterPtyHostLoss` restores them after the tasks,
even when task recovery throws, and `commandTerminalRestore:wait` holds a panel open until then, or
its default window would start fresh in a slot the restore is about to take. The leftover reaper
skips such a terminal (`isRestorableAfterHostLoss`), since what it left running
is still its own. One that does not come back has ended, so `restoreLostCommandTerminals` reaps it
the way the reaper would have: the agent CLI's background session first, then its leftovers. A
refused restore at boot reaps nothing, as a quit reaps nothing. The crash closes the terminals'
windows, so the panel hides and the next open adopts them.

## Kill Flow (`SESSION_KILL_TRANSIENT`)

The handler calls `SessionManager.endCommandTerminal`, as a phone's stop, the agent-absence sweep
and the end settle do, and throws for a session that is not a Command Terminal.

1. `kill()` the session (a young typed-into one gets its exit sequence and the 1500 ms grace; a Claude session on Windows or Linux is closed at once) and capture `awaitExit`, then detach the session files without deleting them (`detachPreservingFiles`) and `remove()` the row from `SessionManager`, which announces `session-removed`; the handler returns at once, so the window closes immediately
2. Once the process has exited, delete the session directory from disk (best-effort). This is the only delete, so the agent's SessionEnd hook still has a directory to write into

A move to another account (`restartCommandTerminalOn`) ends a terminal through the same call with `{ respawn: true }`, which marks the removal's snapshot `commandTerminalRespawn` and starts the slot's next terminal on the same conversation and tag. An update of an SSH host's program ends a used terminal on that host the same way (`endCommandTerminalForRestart`), holds its slot and conversation while the host's program is replaced, and starts it again in its slot on the same account once the new program runs; a terminal nobody typed into has nothing to resume and ends without a restart ([Updating the program](../../platforms/ssh-remote.md#updating-the-program)). The leftover reaper then waits on the outcome (`respawnOutcome`): while the next start is in flight it checks again, once a terminal runs under the tag again it reaps nothing, and when the restart gave up the end is an ordinary one and is reaped as any other.

Transient sessions are counted by the `session_spawn` analytics event with `isTransient: true`
(volume) and by `feature_used: command_terminal` (adoption); see [Usage analytics](../../telemetry/usage-analytics.md).
