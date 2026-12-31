---
type: Reference
title: Held messages
description: How a message for a task with no running agent (from an agent, a Move to column row or the phone) is held in the sent-messages log and delivered in the next agent's opening message (numbered, after the column's message, apart from a slash command), the claim that settles each held row once, the session-live flush for every other start, and what clears them.
tags: [sessions, messages, mcp, automations, mobile]
sources:
  - resource: src/main/held-messages/held-messages.ts
  - resource: src/main/held-messages/send-target.ts
    title: whether a person's message is pasted or held for a starting agent
  - resource: src/main/db/repositories/sent-session-message-repository.ts
  - resource: src/main/ipc/helpers/agent-spawn.ts
    title: spawnAgent folds held messages into the opening message
  - resource: src/main/ipc/helpers/idle-restart-keeps-recap.ts
    title: an idle settings restart keeps what waits on a return recap
  - resource: src/main/ipc/handlers/session-resume.ts
  - resource: src/main/agent/mcp-http/steering-tools.ts
  - resource: src/main/automations/turn-end/deliver-message.ts
  - resource: src/main/automations/turn-end/hold-move-message.ts
    title: a moved task's message held, and the hold recorded on its run
  - resource: src/main/automations/turn-end/move-message-outcome.ts
    title: the run detail a moved task's message writes
  - resource: src/main/mobile-bridge/handlers/send-user-message.ts
    title: the phone's chat to a task whose agent is not running, or is still starting, is held
  - resource: src/main/artifacts/local/artifact-delivery.ts
    title: the Artifacts view's notes and Edit for an agent that is not running, or is still starting
  - resource: src/main/transition-engine/resume-prompt-delivery.ts
  - resource: src/main/ipc/handlers/task-move.ts
    title: a move to Done or To Do clears held messages
  - resource: src/main/ipc/helpers/exit-message-carry.ts
    title: an exit message held for a restarted agent's resume
  - resource: src/main/held-messages/task-edit-note-delivery.ts
    title: a note about another agent's edit, held for a task's paused agent
  - resource: src/main/ipc/handlers/task-archive.ts
    title: an unarchive into To Do clears held messages
  - resource: src/main/db/repositories/task-repository.ts
    title: a task delete takes its sent-messages log
  - resource: src/main/agent/mcp-http/session-send.ts
    title: the hold rate window
  - resource: src/main/automations/turn-end/agent-message-delivery.ts
    title: the paste that carries held messages after a turn
---
# Held messages

A message for a task whose agent is not running is held against the task and goes to the next
agent that starts or resumes there (GitHub #452). It works for every agent, and nothing in the app
shows the hold.

## What holds a message

`holdTaskMessage` in `src/main/held-messages/held-messages.ts` is the one way in. These producers
call it.

- **`kangentic_send_session_message`** to a task with no running agent: paused, exited, still
  queued for a concurrency slot, or never started. It used to refuse ("not accepting input"). It
  now holds the message and tells the sending agent so
  ([Session tools](../../integrations/mcp-server/session-tools.md#kangentic_send_session_message)).
  The tool checks whether the target is writable in the same synchronous stretch as the send
  coordinator's own check, so the two cannot disagree. A send with `agent: "design"` never holds:
  the task's Design agent is started for it, and a brief held for the task's next agent would reach
  the agent that must not draw.
- **`kangentic_resume_task`** with a `message`: it holds the message through the same path first,
  then the resume claims it with every other message held for the task
  ([Session tools](../../integrations/mcp-server/session-tools.md#kangentic_resume_task)).
- **A Move to column message** (`deliverMessageAfterMove`), or `kangentic_move_task`'s `message`,
  for a column where no agent runs, whose agent exits before its turn ends, whose turn has not
  ended within the hour the delivery waits, or whose session ended under a delivery that failed.
  It used to be logged and dropped. The check is liveness, not `task.session_id`, which a paused
  agent's id can outlive. A move made meanwhile holds nothing: the message was for the column the
  task left. Every ending is logged, and a row's run detail says which one it was (#804).
- **A move message workflow recovery took and could not deliver.** Recovery sends a waiting move
  message in place of its nudge (`takeMoveFollowUpMessage`), and holds it when that delivery
  fails, unless a move stopped the attempt. Both holds go through `holdMoveMessage`, which never
  throws: a hold that fails is recorded on the run as not held.
- **The phone's chat to a paused task.** The mobile bridge's `send-user-message` names a session.
  When that session is not writable and belongs to a task (paused, queued or exited), it calls
  `holdTaskMessage` for the session's task with no caller ids, as a human sends, and answers the
  phone `delivered: true`. A refused hold answers with the refusal the phone got before, with the
  same error code and the hold's reason as its text. A Command Terminal or a workflow's own agent
  (transient) has no task, so it is refused as before. A send that carries `uploadIds` is never held,
  because files paste only into a live agent: a paused or exited session refuses it with
  `upload-needs-live-session`, and a queued one, whose terminal is on its way, with the plain
  not-accepting refusal. No rate window applies: that window stops
  an agent's send loop, and a person's sends are not one. A pause clears the task's `session_id`,
  so the phone names the paused session by its board row's `paused_session_id`, the registry id
  of the paused row. A restart re-registers that row under a new id, and the phone's next board
  snapshot carries it.
- **A person's message to an agent that is still starting.** A session's shell takes input seconds
  before the agent in it does, so `isWritable` alone let a phone's message be pasted into nothing
  and lost (Sentry DESKTOP-7P, GitHub #1267). `SessionManager.agentStartPending` is true until the
  agent makes a sign of its own. An event Kangentic made from the shell's output counts too, but only
  once the shell ran the typed line, because before that no agent is there. While it is true, the
  phone's chat, a saved prompt, a Changes comment, a pull request's problems, and the Artifacts
  view's notes and Edit are held for that session (`sentToSession`), and it gets them once its agent
  is up, after the first turn when the start had a prompt. The phone hears
  `delivered: true` at once, since it waits 10 s for an answer and a start can take longer. The last
  four ask `taskSendTarget` (`send-target.ts`) and answer `sent`, not `held`: the message is not
  waiting for another agent. An adapter with no start signal never reads as pending and is pasted
  into as before. A Command Terminal has no task to hold for, and files cannot be held, so the
  phone gets `session-starting` for both, and for an `upload-attachment` `paste`. The Browser pane's
  Send names files too, so it is refused before it writes any, and the pane keeps its notes. An
  Artifacts note keeps its images back (`imagesNotSent`), and one that is only images is refused.
  The check is in each sender rather than the paste engine,
  which knows no task: it could only wait past the phone's timeout, or throw and lose the message.
- **An exit message on a move that restarts the agent** (kangentic.com #145). A move that changes
  the model or effort, crosses the plan boundary, or finds its column full, suspends the live session and resumes the same
  conversation. The exit row's message is not typed into the session the suspend would cut off.
  The exit hook keeps it back, and once the session is suspended, `holdCarriedExitMessages`
  (`src/main/ipc/helpers/exit-message-carry.ts`) holds it, so the resume's `spawnAgent` claims it
  into its opening message. It is held only after the suspend, because a hold while the session
  is live would paste the message into it once its turn settles. The run reads "Held: ... the message goes in its resume
  prompt.", and a hold that fails rewrites that detail
  ([Command injection](../automations/command-injection.md#the-exit-path-is-rung-2-only-and-it-is-awaited)).
- **A note about another agent's edit to the task** (#1501). When an agent's
  `kangentic_update_task` changes another task's description or adds attachments, the task's agent
  is told (`deliverTaskEditNote`, `src/main/held-messages/task-edit-note-delivery.ts`), since a
  resume never sends the description again. A running agent gets it pasted after its turn, and a
  paste that never reached the agent is held. A paused, starting or queued agent gets it held for
  its next start, with no `sentToSession`. A task whose agent never started holds nothing: its first
  agent reads the description itself. A task in To Do, Done or archived gets no note at all, so the
  rule below that lets a To Do task hold does not apply to this producer
  ([Task tools](../../integrations/mcp-server/task-tools.md#kangentic_update_task)).

A task in Done (or archived) holds nothing and the hold is refused: the move into Done clears what
is held, and the move out of Done is a recovery move that sends the agent no messages, so a message
held there would arrive stale or never. A task in To Do holds, and its first agent gets the message.

## Where it is kept

In the sent-messages log, `session_messages_sent`. The row is the hold itself: `held`, keyed on
`task_id` with a NULL `session_id`, since the task may have no session and a To Do move deletes
its sessions. Its status moves on once, to `delivered_from_hold` (with the session that got it),
`cleared`, or `failed`. Every one of those writes is a compare-and-swap on `status = 'held'`. See
the [`session_messages_sent` table](../../database/session-tables.md#session_messages_sent-table)
and [migration 96](../../database/migrations.md).

A held saved prompt is the one row whose text changes on the way out. It is stored as written
with `template` set (migration 124), and `claimHeldMessages` fills in its task template variables
from the task as it is at the claim (`heldTexts`), so the live flush and an opening message both
get the same text. If that fails, the row goes as written and the failure is reported. Every other
held message has no flag and is never interpolated.

## How it is delivered

An agent running when the message is sent never sees a hold: the message keeps its own `now` or
`idle` delivery. An agent that starts or resumes gets every held message in its **opening
message**, after the column's own message:

- Oldest first, numbered, a blank line between each (`formatHeldMessages`). A single held message
  goes as written, with no number. No heading and no sender line: a message goes in verbatim,
  because an attribution prefix made the receiving agent read it as an injection and refuse it.
  Each note held from the Artifacts view carries the design guide, so several share one copy, the
  newest, where the first stood (`withOneGuide`, `src/main/artifacts/design-guide-block.ts`).
  One thing changes a held message that rides a resume command line under PowerShell or cmd.exe:
  each `"` in it becomes `'`, as in every prompt the command builders quote there. A typed delivery
  keeps every character.
- With no column message, the held messages are the whole opening message.
- When the column message is a slash command, text after it becomes the command's arguments in
  some CLIs, so the held messages go as their own message, pasted once the command's turn ends
  (`composeOpeningMessage`'s `heldAfterTurn`, `pasteHeldAfterTurn`).

Where the opening message rides the resume command line (`claude --resume <id> "..."`), the held
messages ride it with the column's message. Otherwise they are typed in once the agent is ready,
with the column's message, through the path a column message takes. Which it is comes from the
adapter's `resumePromptDelivery` and `resumePromptRidesCommandLine`
(`src/main/transition-engine/resume-prompt-delivery.ts`): a prompt rides only where the CLI takes
one on resume, a multi-line prompt keeps its lines (a `.cmd` shim under PowerShell or Git Bash, a
cmd.exe shell, or no known shell flattens one), it does not open with `-`, and it fits under
`RESUME_PROMPT_COMMAND_LINE_CAP`. Everything else is reported back in `SpawnOutcome.unsentPrompt`
and typed, as is a message whose built line a `.cmd` shim would refuse
([Resume](resume.md#how-the-resume-prompt-arrives)).

Two places build an opening message, and only they claim held messages, with the one exception
below for a replayed queued resume (pinned by `tests/unit/spawn-entry-point-parity.test.ts`):

- **`spawnAgent`** claims them in `startAgent`, or in the handoff branch before its engine call.
  With a prompt slot open (a resume, or a spawn with no first message) they go into the resume
  prompt after the lead: the row's message, the task's own command, or a plan continuation. On a
  fresh spawn that opens on the column's first message, an `immediate` row message that is not a
  slash command follows it in the opening. The held messages go after that message, so the
  opening reads first message, column message, held messages (#1138). A first message that is a
  slash command takes nothing after it. Behind any other row on such a
  spawn, or on a resume whose prompt could
  not ride, they join the first message typed at the agent, as one delivery. When nothing is typed,
  they go alone after the enter group. The handoff branch does the same with the destination's
  message: behind an `immediate` one that is not a slash command they ride the new agent's opening
  and commit once its session runs, or settle from the one delivery that types what the command
  line could not carry.
- **`resumeTaskSession`** (the Resume button, the phone's resume of a paused task, and an agent's
  `kangentic_resume_task` at the owner's request) claims them and
  composes them with the prompt the Resume carries, or makes them a plain Resume's whole opening
  message.
- **A plain idle resume** (opening a task the idle timeout paused, see
  [Resume on open](resume.md#resume-on-open)) claims none. They wait for the agent's own turn end
  (`deferHeldUntilTurnEnd`), since a flush would paste them into a turn the user did not start. An
  activity edge never clears the mark. A turn end held by background shells (`'turn-ended-held'`)
  clears it as `'turn-ended'` does, and that paste accepts the held turn (`acceptHeld`). The agent's
  Stop landed and it takes input. The drain can be hours away. Waiting for the drain once held
  a week-old Stop script note through a whole session and pasted it into the user's reply slot. The
  turn wait reads the hold again on every check, so a turn a finishing shell wakes moves the work
  serial and the paste waits for that turn's end. A message a person sends to such a session while
  it is queued or starting (`sentToSession`) is the exception: they asked for a turn, so it goes
  once the agent runs, and older held messages go with it in the same paste. That opens the session
  for the one hand-over. A message held later, that nobody sent to it, waits for the turn end.
  A `kangentic_resume_task` that finds a start already under way counts as sent to it as well.
  `handOverWhenStartSettles` (`src/main/ipc/handlers/session-resume-for-agent.ts`) checks every
  500 ms, for up to 10 minutes, and hands the message over once the agent takes input. If the start
  ends with no such agent, the message stays held for the next one.
- **A startup recovery that replays a queued resume's owed column message** (see
  [Resume](resume.md#a-queued-resume-owes-its-columns-message)) builds no opening of its own. It
  reuses the queued record's prompt, which already carries the held messages that rode the queued
  command, while their rows are still `held` because a quit forgets a ride. The project-open
  callback (`src/main/ipc/handlers/projects.ts`) calls `rideHeldCarriedByReplay` inside the task
  lock, right after the spawn: held messages whose text is in that prompt ride the new session and
  commit when it runs, so the flush below does not paste them again. A message held since the
  queued command was built is in no prompt, and stays held for the flush.

Every other start, and a message held while a start was already under way (except by a
resume call, above), gets them from
**`registerHeldMessageFlush`**: on a task session's first `running` status (a direct spawn, a
queued session's promotion, startup recovery, the legacy Start agent row) it waits a beat, then
pastes what is still held once the agent's turn has settled and the keystroke scheduler holds
nothing for the task. Like every automated paste, it also waits on the
[automated keys guard](../automations/command-injection.md), which holds it while an agent that
reports its start has not shown it started, while a permission prompt is open, and while a tool
call has no end. A paste never cancels the opening message's keystrokes; a second fresh
keystroke burst would. Every agent reaches `idle` for that wait, through its hooks or the PTY
silence timer of `ActivityDetection.pty`. The wait asks for 1.5 s of PTY quiet too, and gives that
up after `PAINT_GIVE_UP_MS` (120 s) of idle: a resumed Claude repaints its status line while its
own background agents run, and its held messages used to wait out the whole hour and fail (#804).

A paste of held messages alone logs as `held-message:<task>`, not `automation:<task>`, so the logs
do not show it as a column automation. That covers this flush, the paste after a slash command's
turn and a handoff's paste. A delivery that carries them inside an opening message, or beside a
handoff's history pointer, still logs as `automation:<task>`.

A start that opened on an expired conversation's recap delivers none of them: they wait for the
next start, as the column's messages do, unless a person sends one to that session before its agent
runs (`sentToSession`). A return recap holds nothing back (see
[Resume](resume.md#a-return-to-the-main-conversation-opens-on-a-recap)). Ahead of a plain-text
lead it rides the same opening message, before the lead and the held messages. Ahead of a slash
command it is the resume's whole prompt, so the command goes once the recap's turn ends and the
held messages are pasted once the command's own turn ends, as behind any slash command. A move of
the task, or the session leaving, before the recap's turn ends releases them with a flush: they
stay held, and go to the task's agent at once if one is live. An account continuation that
restarts the session during the recap carries the wait to the session replacing it instead, and
so does a settings change that restarts it idle. That replacement takes no recap turn, so the wait
ends at once.

## The claim

`claimHeldMessages` reserves the unclaimed held rows in memory, per task, and returns them as one
`HeldClaim`. A restart forgets the reservation and the rows, still `held`, go to the next start
rather than being lost. A claim settles exactly once:

- **commit** when the agent got them: a confirmed or unconfirmed typed delivery, or a command-line
  ride once its session first runs (`commitWhenSessionRuns`). A queued session bakes its opening
  message into a command that runs later, so a ride commits at the promotion, and a session removed
  before it runs puts the messages back. A running PTY is only a shell, so for an adapter that
  reports its start a ride waits for its agent to show it started (`agent-ran`, sent when
  `agentStartPending` turns false, the test the one retry also uses). A launch that ended
  with no such sign puts them back, since a failed resume replays no prompt, unless it is a fresh
  launch marked failed. That one replays its record's prompt, which holds them, so they commit and
  go once. An adapter with no start signal commits at the first run, as it cannot say more.
- **release** when nothing of them reached the agent. The delivery report says so with
  `textReachedAgent: false`: a superseded paste or keystroke burst, a session gone, a turn wait
  that ended `exited` or `timeout`, a CLI that never came alive, or a session that exited while the
  keys guard still held the paste before its first byte. Pausing a task during its first
  turn does not lose its held messages. A release from the start path flushes again if an agent is
  live by then; one from the late flush never does, so a paste that keeps failing cannot loop.
- **fail** when typing began and did not finish.

A column's message typed after the spawn, for a launch that never showed its agent ran, becomes a
held message of its own (`holdUndeliveredOpening`), so the retry's agent still gets it. It stays
out for a task that has left the column, since it was meant for that column.

The code that takes a claim releases it in a `finally` unless it handed the claim to a delivery or
a ride: an aborted or superseded move, a row skipped by Condition or Frequency, a failed spawn.

## What clears them

- A move to **Done**, or to **To Do** from a column that is not a To Do: `clearHeldMessages` in
  `handleTaskMove`'s commit block, in the
  tick that moves the task, before any await and before `supersedeMessageDeliveries`. A held
  message mid-delivery then finds its row already `cleared`, and the compare-and-swap keeps it so.
- An unarchive into To Do (`resetSessionForTodoRestore`). Archiving happens only through the Done
  move.
- A **delete**, a **Backlog demote**, a **move to another project** and a workflow rollback all go
  through `TaskRepository.delete`, which deletes the task's log rows; the
  `task_id` foreign key cascades too. A project delete removes the database.

## The resume prompt bug this fixed

Held messages ride the same opening-message path a column's message does, and that path had a
bug. The engine reported a resume prompt unsent only for a fresh spawn, so when Codex, Copilot,
Grok, OpenCode or Cursor resumed, their builders dropped the prompt while `spawnAgent` believed it
rode and skipped its typed fallback. The Resume button and the escalation restart discarded the
outcome entirely. Now every adapter declares `resumePromptDelivery`
(`tests/unit/resume-prompt-delivery-parity.test.ts` builds each real resume command and holds the
value to what it does), the engine names exactly what did not ride in `unsentPrompt` and asserts
idle for that resume, and every caller types it. Escalation, which restarts a session with the
command as its resume prompt, now needs an adapter whose resume carries one.
