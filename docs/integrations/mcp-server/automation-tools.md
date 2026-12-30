---
type: Reference
title: Column automation tools
description: "Column automations over MCP: the five automation types and their fields, the condition (agent or text, with ! and one pattern per line) and maxRuns guards, which rows can never run and why, and the list_automations, set_automations, get_automation_runs and run_automation tools."
tags: [mcp, automations, columns]
sources:
  - resource: src/main/agent/mcp-http/automation-tools.ts
  - resource: src/main/agent/commands/automation-commands.ts
  - resource: src/main/agent/commands/running-work-guard.ts
  - resource: src/main/automations/sent-message-runs.ts
    title: an enter message's Sent row revised from its delivery's outcome
  - resource: src/shared/automations/automation-manifest.ts
    title: AUTOMATION_MANIFEST
---
# Column automation tools

## Column automations

What a column does when a task enters it, each time its agent finishes a turn there, and when it
leaves. Each column owns one ordered list, split into three groups (`on`: `enter`, `turn_end`,
`exit`), and each row has its own switch. Five types ship:

| Type | What it does | Fields |
|------|--------------|--------|
| `send_message` | Types a message at the column's agent | `message`, `mode` (`immediate` / `deferred`) |
| `run_script` | Runs a script in the task's worktree, or the project checkout when it has none (always, on Done's enter), on the project's host for a project on an SSH host | `script`, `timeoutMinutes` (1 to 120, default 10, file only) |
| `webhook` | Calls a URL, retrying a transport error, 408, 429 or 5xx, for up to 3 attempts in total | `url`, `method`, `body`, `headers` |
| `notify` | Notifies the user on the desktop and every paired phone. Opening the notification opens the task | `title`, `body` |
| `move_to_column` | `turn_end` only. Moves the task, and hands the agent there a message; ends the group. On a workflow task, a `targetColumn` ahead of the task that its route does not visit, skipped or past its last column, moves it to the next column on its route instead. From the route's last column that is Done | `targetColumn` (omit for the next column), `message` |

Every row also takes guards, a Condition (its Task lines in `filter`, its text lines in
`condition`) and a Frequency. Every Condition line must hold:

- **`filter`**: which tasks the row runs for (#872), checked in code before anything else:
  `{ "priorities": ["High", "Urgent"], "labels": ["openspec"] }`. `priorities` are this project's
  priority level names, any case; `labels` are task labels. Each list matches any of its values,
  either may be left out, and both must match when both are given. A kind may instead be
  `{ "with": [...], "without": [...] }` (#1303): `with` matches a task that has one of its values,
  `without` a task that has none of them (`{ "labels": { "without": ["bug"] } }` runs for every
  task not labeled `bug`). A kind with no `without` list reads back as the bare list. A task that does not match
  leaves no run behind. Omit or `null` for every task. A level name the project does not have, or
  any other shape, is refused, naming the levels.
- **`condition`**: when the row runs: a Text match, an Agent evaluation, or both in one object
  (`{ "text": ..., "agent": ... }`), the Text match checked first so a miss costs no agent call.
  Omit or `null` to always run. A no or a miss is not a run, so the next trigger checks it again.
  - `{ "agent": "the review found work the implementer can do" }`: an Agent evaluation, a sentence
    answered yes or no by the Automation agent (Settings > Workflows) before the row runs. A row
    with one is skipped until an Automation agent is set up. A plain string is still read as this
    kind. The sentence is at most 2000 characters.
  - `{ "text": "Verdict: Ready" }` or `{ "text": ["Ready for *", "!Ready for review"] }`: a Text
    match, checked in code with no agent call against the last line the agent writes when its turn
    ends, ignoring case, punctuation (markdown marks included) and extra spaces. `*` matches any
    text, and without one a pattern must cover the whole line. A leading `!` means not. The row
    runs when the line matches any plain pattern and no `!` pattern, in any order; with only `!`
    patterns, on any line but those. `turn_end` rows only, up to 20 patterns of 500 characters.
    A turn with no message runs none, `!` included.
  - `{ "text": { "from": "user", "patterns": ["signed off*", "!*not signed off*"] } }`: the same
    Text match against the user's messages in the turn instead (#1078), queued messages
    included and text Kangentic typed left out. Start the plain pattern with the phrase, because
    `*signed off*` also matches a question that mentions it. Each message is judged on its own, and the newest
    one that matches any pattern decides. It fails closed: a turn it cannot read exactly runs
    no such row. A forward row of this kind makes the column a person's gate for a workflow.
    `"from": "agent"` is the short form, and a row reads back in the short form for it. An unknown
    `from` or an extra key is refused, naming the long form.
- **`finalLine`**: the old key for `condition: { "text": ... }`, still accepted: one pattern, its
  leading `!` taken off as it meant nothing then. A row gives this or a `condition` holding a
  Text match, not both. A
  blank sentence or an empty `{ "text": [] }` is no condition, so either may sit beside it.
- **`maxRuns`**: Frequency, the most times the row may run on one task across every visit (a review
  loop's round-trip limit). The count starts over when a person moves the task to another column (a
  drag on the board, a move from the phone) and when the task leaves Done. A `kangentic_move_task`
  call from a Command Terminal, or from a client outside Kangentic whose MCP URL names no session,
  counts as the person's. From a task's session, a call counts as the person's when the turn that
  made it holds a message the owner typed into the calling session: Kangentic reads the turn's user
  messages from the transcript, leaving out every text it typed itself. A call in a turn the board
  started keeps the count, so an agent cannot reset its own limit after a column message. The call
  takes no parameter for this. Moves by an automation or a workflow keep it too, in either
  direction. Omit or `null` for no limit.

A `turn_end` row runs when the column's agent finishes a turn on its own (not an interrupt or a
failed turn), at most once per visit, top to bottom. `{{agentReply}}` resolves to that agent's final
message of the turn, whole, which is how a review's findings reach the next column.

Two names are accepted but not offered:

- **`send_command`** is an alias for `send_message`, and its `command` field an alias for
  `message`. That was the type's id before its field was renamed, and an older skill still spells
  it that way, so a write naming it is stored as `send_message`.
- **`spawn_agent`** (field `promptTemplate`) is the one legacy type. It cannot be created, it is
  not in the table above, and it exists only so a row that predates the automations model still
  runs. Starting an agent is the column's own "Start an agent here" setting, not an automation.

Every text field takes the template variables listed in
[transition-engine.md](../../architecture/automations/transition-engine.md), substituted literally: an unknown name is sent as
written rather than dropped. A script also receives each one as a `KANGENTIC_*` environment
variable, which is the quoting-safe way to read one.

These rules decide whether a row actually runs, and they are reported by
`kangentic_list_automations` rather than left to be discovered:

- A row whose switch is off is skipped.
- A `send_message` row on a column whose `autoSpawn` is off can never run: no agent starts there.
- On enter, To Do runs only `notify` and `webhook` rows, and Done runs those and `run_script`. A
  Done script runs in the project checkout after the worktree is removed, with an empty
  `KANGENTIC_WORKTREE_PATH`. Any other type there can never run, and its reason names the column:
  "No agent runs in Done." for `send_message`, "A task in To Do has no worktree to run in." for
  `run_script` on To Do.
- A `turn_end` row can never run on To Do or Done, on a column whose `autoSpawn` is off, or where
  the column's agent can't report when it finishes a turn. The reasons read "Nothing runs at a turn
  end in To Do." (or "in Done."), "Start an agent here is off, so no agent ends a turn here.", and
  "This column's agent can't report when it finishes a turn."
- A row To Do or Done can never run (the two rules above) is refused by
  `kangentic_set_automations`, which saves nothing and names where the row goes instead:
  `"Run script" can't go on To Do's On task enter: a task in To Do has no worktree to run in. Put
  it on the next column's On task enter.` A reason a setting can lift ("Start an agent here is
  off.") only warns, because turning the setting on makes the row run.
- A type written under a trigger it does not run on (`move_to_column` on `enter` or `exit`) is
  refused by `kangentic_set_automations`, with the reason ("Move to column runs only at a turn
  end.").

Every execution writes a row to the run log, whatever happens, which is what
`kangentic_get_automation_runs` reads. A row left `running` was in flight when Kangentic quit; the
shutdown path is synchronous by rule, so it could not be drained, and nothing is retried
automatically (a fired webhook and a half-run script are not safe to repeat blind).

## kangentic_list_automations

Read a column's automations, or the whole board's. This is the right first call for "what does this
board do": a board-wide read answers it once instead of one call per column.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `column` | string | No | Column name (case-insensitive). Omit to read every column. |
| `board` | string | No | Name or id of the board, when the project has several ([which board a tool acts on](board-tools.md#which-board-a-tool-acts-on)). |
| `project` | string | No | Project name or UUID. Omit for the active project. |

Each row reports its `id`, `name`, `type`, `on`, `position`, `enabled`, `condition`, `filter`, `maxRuns`,
and the type's own fields. `condition` is in the shape `kangentic_set_automations` takes
(`{ "text": ... }` or `{ "agent": ... }`), so a row read back can be sent back as it is.
`condition`, `filter` and `maxRuns` are null when the row has none. `filter` names priority levels
by name, as `kangentic_set_automations` takes them. A row that cannot run as things stand is
flagged with the reason.

The text lists each row on one line: its position, its name, its type and its `id`, then the
sentence the Column Manager shows (the verb and the one required value), as in
`1. Review (send_message, id 623a36ef-...) Sends "/code-review"`. The id is in the text because an
agent reads only the text, and `kangentic_set_automations` keeps a row's identity by it. After the
sentence comes every option the panel shows as a mark, in words, in parentheses. The action's own
options come first, then the Condition and the Frequency:

```
Moves the task to Executing (with a message; only if the review is clean; at most 3 times until you move the task)
Moves the task to Testing (only if the last line reads "Verdict: Ready")
Sends "Apply your findings." (only if the last line reads neither "Design: waiting on you" nor "Design: shelved")
```

A Text match is worded as its rule: `reads "A" or "B"`, `does not read "A"`, `reads neither "A"
nor "B"`, `reads none of "A", "B", and "C"`, and `reads "A", but not "B"` when it has both kinds.
`kangentic_get_column_detail` words it the same way.

A waiting Send message reads "waits for the current turn to end", on enter and exit only: at a turn
end the turn is already over, so it sends at once. A Move to column row's message text is in the
row's data, not the line.

## kangentic_set_automations

Replace one column's automations wholesale. The array becomes that column's entire list, in order,
so read the current rows with `kangentic_list_automations` first and send them back with your
change applied. Pass `[]` to remove them all.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `column` | string | Yes | Column whose automations to replace (case-insensitive) |
| `automations` | array | Yes | The column's complete new list, in run order. Max 50. |
| `board` | string | No | Name or id of the board, when the project has several ([which board a tool acts on](board-tools.md#which-board-a-tool-acts-on)). |
| `project` | string | No | Project name or UUID. Omit for the active project. |

Each entry takes `name` (required, unique within the column ignoring case), `type`, an optional
`on` (`enter` by default, or `turn_end` or `exit`), an optional `enabled` (true by default), an
optional `condition` (or the old `finalLine`), an optional `filter` and an optional `maxRuns` (all off by default), an optional
`id`, and the type's own fields flat on the object. The `on` key belongs to this tool's input
only: `kangentic.json` stores the same rows in one array per trigger and has no `on` key (see
[Configuration cascade](../../settings/cascade.md#column-automations)). When the new list reached
the board but `kangentic.json` was not rewritten, the reply ends with the reason, as the column
tools' replies do ([column tools](column-tools.md#kangentic_update_column)).

```json
{
  "column": "Code Review",
  "automations": [
    { "id": "623a36ef-...", "name": "Review", "type": "send_message", "message": "/code-review {{baseBranch}}" },
    {
      "name": "Back for revisions",
      "type": "move_to_column",
      "on": "turn_end",
      "targetColumn": "Executing",
      "message": "Back from {{column}}. What the review found:\n{{agentReply}}",
      "condition": { "text": "Verdict: Blocked" },
      "maxRuns": 3
    },
    { "name": "Clean", "type": "move_to_column", "on": "turn_end", "condition": { "agent": "The review is clean" } },
    { "name": "Archive the log", "type": "run_script", "on": "exit", "enabled": false, "script": "scripts/archive.sh" }
  ]
}
```

Whole-column rather than per-row because a reorder, a delete and an insert arrive together, and
applying them separately would make the unique name index reject an intermediate state the final
state does not have. Array order is each row's position within its trigger group, so the three
groups number independently.

Carry each existing row's `id` through, read from its line in `kangentic_list_automations`, so it
keeps its identity and its run history. Frequency counts runs per row, so a row that comes back
with a new identity can run again on every task as if it never had. A row with no `id`, with an id
another column owns, or with one an earlier row in the same list already used, keeps the identity of
this column's row with the same name ignoring case, type and `on`, the rule the `kangentic.json`
apply on every project open uses too. Any other row is created fresh. So carry the `id` when you rename a row or change its type or `on`. The reply says
how many rows kept their identity and how many were created (`kept` and `created` in its data).

A row the column cannot run as things stand is stored and warned about, not refused: building a
list before switching the column's agent on is a legitimate order of operations. Two things ARE
refused, with the reason, so nothing is stored that could never be what the caller meant: an
unknown `on`, and a type written under a trigger it does not run on (`move_to_column` runs on
`turn_end` only). A `maxRuns` that is not a whole number of at least 1 is refused too, and so is
each `condition` it cannot read. Every refusal names the field and the fix, and ends "Nothing was
saved.":

- A `condition` that is neither a string nor an object, or an object with no kind or another key
  ("condition must hold "text", "agent", or both, and no other key.").
- A `condition.agent` that is not a string, or a `condition.text` that is not a pattern or a list
  of them.
- A sentence, plain or under `condition.agent`, longer than 2000 characters.
- A Text match on an `enter` or `exit` row ("condition.text runs on turn_end rows only, not enter;
  use condition.agent or set on: "turn_end".").
- A pattern with no letter, number or `*`, which can never match a line, named as written.
- More than 20 patterns, or one longer than 500 characters.
- A `finalLine` that is not a string, or one beside a `condition` that holds one ("give a
  condition or a finalLine, not both").

A blank sentence, an empty `condition.text` and a blank `finalLine` each read as none.

## kangentic_get_automation_runs

Read the run log. Ask by task (everything that ran for one card) or by column (every run of the
automations that column holds now). Newest first.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `task` | string | No | Task ID (numeric display ID or UUID). One of `task` or `column` is required. |
| `column` | string | No | Column name (case-insensitive). One of `task` or `column` is required. |
| `limit` | number | No | Maximum runs to return, 1 to 50. Defaults to 50. |
| `board` | string | No | Name or id of the board, when the project has several ([which board a tool acts on](board-tools.md#which-board-a-tool-acts-on)). |
| `project` | string | No | Project name or UUID. Omit for the active project. |

Each run carries its status (`running`, `succeeded`, `failed`, `skipped`, `interrupted`), the
`detail` (the failure reason, the skip reason, or a one-line success such as `HTTP 204` or
`exit 0`), the attempt count, and its timestamps. An On task enter message is recorded `Sent` when
it is handed off. When a later move cancels it before it is sent, its row turns `interrupted` with
"The move was superseded before the message was sent.", and when its delivery fails, `failed` with
the reason. A run whose row has a Condition also shows whether
the Automation agent found it met or not met, and the agent's one-line reason. A run whose row has a
Text match shows `[text match met: ...]` or `[text match not met: ...]` with the line it read
(`The final line reads "Verdict: Blocked".`), and no check line, since no agent was asked. For a
Text match on the user's message the reason says whether it matched and never quotes the message:
`Your message matched.`, `Your message matched a ! pattern.`, `Your message matched no pattern.`,
`No message from you in this turn.`, or the unreadable reason. With several messages it names the
one that decided by its place: `Your message 1 of 2 in this turn matched.`,
`Your message 2 of 2 in this turn matched a ! pattern.`, or
`None of your 2 messages in this turn matched a pattern.` When a restart cut the owner's turn off
before its Stop, the next turn end can read from that turn, and the reason says so:
`Your message in the turn a restart cut off matched.`,
`Your message in the turn a restart cut off matched a ! pattern.`,
`Your message in the turn a restart cut off matched no pattern.`, or
`No message from you in this turn or the one a restart cut off.` With several messages:
`Your message 1 of 2 since the turn a restart cut off matched.`,
`Your message 2 of 2 since the turn a restart cut off matched a ! pattern.`, or
`None of your 2 messages since the turn a restart cut off matched a pattern.` The log denormalizes the automation's
name and type and takes no foreign key to the automation, so renaming or deleting one does not
empty its history.

The log also holds rows the app writes for itself, listed with their type and no Condition line:
a workflow's step, recovery, stall and wait rows (`workflow_step`, `workflow_recovery`,
`workflow_stalled`, `workflow_waiting`), and a stopped card's (`column_stopped`, with why the board
stopped it, and `column_stop_cleared` when a later turn took it back). A stopped card has no tooltip
on the board, so this is where an agent reads the reason. Both are `skipped`, never counted by a
Frequency limit.

A run a check answered (or a check that ran without answering, such as a timeout) gets one more line
naming that call, from `background_calls`: the agent and model (what the CLI reported, else what was
asked for), the effort, the four token counts and cost as the CLI reported them, how long it took,
and how many rows the one call answered. In `data`, the same facts are `run.check`.

```
  checked by Claude Code (claude-haiku-5-5, low): 2,104 fresh input + 45 output, 120 cache write, 1,012 cache read, $0.0026, 1.9s, one call for 2 rows
  checked by Codex CLI (default model): usage not reported, 4.6s
```

## kangentic_run_automation

Run one automation now, against the named task's current state. Use it to retry a failed automation
or to test one you just wrote. A Move to column row aimed at To Do or Done, run on another task, answers
to the same [running-work guard](task-tools.md#running-work-guard) as `kangentic_move_task`.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `column` | string | Yes | Column the automation belongs to (case-insensitive) |
| `automation` | string | Yes | Automation name on that column (case-insensitive) |
| `task` | string | Yes | Task ID (numeric display ID or UUID) to run it against |
| `board` | string | No | Name or id of the board, when the project has several ([which board a tool acts on](board-tools.md#which-board-a-tool-acts-on)). |
| `project` | string | No | Project name or UUID. Omit for the active project. |

Current state, not the state of the move that first ran it. A task can have moved twice since a
failure, so `{{toColumn}}` resolves against where it is now, while `{{fromColumn}}` and
`{{trigger}}` resolve empty because there is no move. It writes a fresh run row either way. A
`turn_end` row whose Text match, Condition or `{{agentReply}}` reads the final message is judged
against the newest one the task's session wrote, read before the run. A row that reads no message
skips the read, and a message from a session a move has since replaced counts as none. A Text match
on the user's message (`from: "user"`) is never read here: a re-run has no turn to read the
user's messages from, so such a row skips with "Kangentic couldn't read your messages for this turn,
so the row did not run."

An `exit` row whose type needs the agent (today `send_message`) is refused with a reason and
nothing is sent. That message was for the agent the task had when it left the column, and by now the task's
session belongs to the column it moved to. Nothing records which session the failed run targeted,
so the refusal is unconditional. An `exit` script, webhook or notify row runs as usual.

It will not start an agent: a `send_message` automation against a task with no live session is
recorded skipped rather than spawning one. It takes the task lock and is capped at five minutes, so
a hung row cannot wedge that task's next move.

A `move_to_column` automation moves the task the way a turn end would, so an agent can recover a
turn end whose rows never ran. It moves the task only from that automation's own column, and is
refused once the task has left it. It runs outside the task lock, since the move takes that lock
itself.
