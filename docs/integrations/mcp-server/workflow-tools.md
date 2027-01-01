---
type: Reference
title: Workflow tools
description: "Workflows over MCP: routes, Waits and blockers, the task lock while a workflow runs, save, start, pause, resume, rename and delete, adding, linking and rerouting tasks, and request_project_access for a workflow's own agent."
tags: [mcp, workflows]
sources:
  - resource: src/main/agent/mcp-http/workflow-tools.ts
  - resource: src/main/agent/commands/workflow-commands.ts
  - resource: src/main/workflows/workflow-automation-agent-reply.ts
---
# Workflow tools

## Workflows

A workflow is a set of linked tasks that run through their boards on their own. Each task has a
**route**, the columns it visits (every column between To Do and Done unless it starts later, ends
earlier, or skips some), and starts when every task it waits for has reached Done. A step finishes
when the column's work is done: the Automation agent judges the agent's final message at each turn
end (or a plan is approved, or the task's own agent moves it with `kangentic_move_task`), and the
task moves to the next column on its route. A column with no agent, an agent that reports no turn
end, or no Automation agent set up is a human gate: a person drags the card on. So is a column whose
only Move to column rows send a task back: when the agent has finished what it can do alone, the
card stops and the owner gets a notice. A Move to column row that names a column ahead of the task
which the route does not visit (skipped, or past its last column) moves the task to the route's next
column instead. A row that sends the task back keeps the column it names.

A route is chosen from the columns' purposes, by one rule (`WORKFLOW_ROUTE_RULE`,
`src/shared/workflows/workflow-route-rule.ts`) that the in-app planner's first message and the `skip` field of
[kangentic_save_workflow](#kangentic_save_workflow) and
[kangentic_add_workflow_task](#kangentic_add_workflow_task) share: a column whose purpose names the
work it is for goes only on tasks doing that work, a column only a person moves a card out of goes
only on tasks that need the user's sign-off, and a column with no purpose stays unless the user says
otherwise. The field tells a caller to read the purposes with `kangentic_list_columns` (with
`project` for a task on another board) first. A task with no `routeStart` and no `skip` visits every
column, so the save, start and add replies end with the purpose of each column only a person moves a
card out of that such a route still reaches (see [kangentic_save_workflow](#kangentic_save_workflow)).

A task's route step can **Wait**: once that column's agent is done, the card stops for the user
instead of moving on. A column whose own rows make it a person's gate (the shape above) is a Board
Wait: it always waits, for every task, and `kangentic_list_columns` marks it with
`Only a person moves a card out of it.` Any other column waits only when it is in the task's
`wait` list, an Asked Wait. The `wait` field on [kangentic_save_workflow](#kangentic_save_workflow)'s
planned tasks, [kangentic_add_workflow_task](#kangentic_add_workflow_task) and
[kangentic_set_task_route](#kangentic_set_task_route) is a list of column names, described to the
agent as: set one only when the user asked to approve, review or move the card there, or the
project's instructions say a person moves cards out of it; never ask the user, never decide from a
column's name, and leave out the columns that always wait. At a Wait the column's own rows still
decide: a final line a forward row matches moves the card on, and one a send-back row matches
sends it back. A wait list is refused, naming the task, for:

- a column in both `skip` and `wait`: `Testing is in skip, so it cannot also be in wait. Take it out of one list.`
- To Do or Done: `Only a column between To Do and Done can be in wait.`
- a column off the task's route: `Testing is not on #414's route, which runs Planning to Code Review.`
- a name not on the board, with the columns it can use
- on a started task, a change at or before the column it has reached:
  `#414 has reached Code Review. Only the columns after it can change.`

A column that runs in plan mode is a plan step: its Wait is the task's plan approval. Naming it in
`wait` sets the task's `planApproval` to `manual` and is not stored as an Asked Wait, and leaving
it out changes nothing. A call that names a plan step and passes `planApproval: "automatic"` is
refused: `Planning runs in plan mode, so a Wait there is manual plan approval. Pass planApproval
"manual", or take Planning out of wait.`

A Board Wait listed in `wait` is accepted and not stored, and the reply says so:
`Code Review always waits: only a person moves a card out of it.` The save, start and add replies,
and the route reply, end with a clause that names every Wait and where it came from, by key before
Start and by number after: `Waits: [api] in Code Review (only a person moves a card out of it).
[api] in Testing (asked).` A task already in Done is left out. A workflow where nothing waits gets no
clause.

An agent that decides its task needs no change ends its final message with the line
`No changes needed: <why>`. Kangentic checks the branch (no commits ahead of its base, a clean
worktree) and moves the task straight to Done. A question for the owner stays `Needs owner:`.

While a workflow runs, a task in motion is locked. Only the workflow, its column automations, plan
exit and a task's OWN agent move it. Another agent is refused with "#414 is locked while Usage
budgets runs.", and a drag or the phone reads "Pause the workflow to move tasks." Once the task
stops, a person may move it to any column but To Do. A task in To Do stays locked until the
workflow starts it. A person may take a task out of Done to any column but To Do. The workflow
pauses around it and resumes once the task is back in Done. Paused, its cards move by hand to any
column, To Do included, and keep their links. No agent moves a workflow task into To Do except
through `kangentic_send_workflow_task_to_todo`, while the workflow is paused and once the owner
approves losing any running work.

A running or paused workflow's task cannot pause its automations: `kangentic_update_task` refuses
`automationsDisabled: true` and says what to use instead. To review its plan, set `planApproval` to
`manual`. To wait on something outside, end a turn on the `Needs owner:` line. If it must never
start on its own, leave it out of the workflow. To stop work, pause the workflow.

A workflow lives in the project it was made in (pass `project` to reach another). Its tasks can sit
on other registered projects' boards: name the project on the planned task, and the board when that
project has several ([Which board a tool acts on](board-tools.md#which-board-a-tool-acts-on)). Of these tools the
phone's board-tool path reaches only list, get, pause and resume; planning, Start and Delete stay
on the desktop (see [Capability verbs](../mobile-bridge/capability-verbs.md#board-tool-surface)).

## kangentic_list_workflows

The project's workflows with their state (not started, running, paused) and progress, newest first.
A running workflow whose every working task has an agent paused reads `running, every working task
paused (kangentic_resume_workflow wakes them)`, with `shownState: "paused"` in `data` beside the
stored `state`.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `includeFinished` | boolean | No | Include workflows whose tasks are all in Done. |
| `project` | string | No | Project name or UUID. Omit for the active project. |

## kangentic_get_workflow

One workflow: its state (a running one whose every working task is paused reads as the list does,
with `shownState` in `data`), its `revision`, and each task with its column, route and what it waits
for. A workflow not started lists its planned tasks by key, each with any run setting that is not
the default, in `kangentic_save_workflow`'s own names (`project "API", baseBranch "develop",
useWorktree false, profile "Heavy"`), so a plan read and sent back keeps them. A planned task
reads `In To Do (created at Start)`, or, when it takes in a board task with `existingTask`, names
that task and the column it is in: `In Code Review (#921, taken in at Start)`. A taken-in task whose
row is gone, or whose board cannot be read, reads `In an unknown column (taken in at Start)`, and
Start refuses a gone one.
The task's settings name it as `existingTask "<id>"`, so a plan read and sent back takes in the
same task rather than planning a new one, and a started task's route must include the column it
is in. A started task on
another project's board says which (`#7 ... In Review on board "API"`), and so does a blocker
there (`Waits for #7 on "API"`), since task numbers count per project. In a project with several
boards every task names its own: `board "Bugfix"` in a planned task's settings, `on the "Bugfix"
board` once started. A blocker whose project's
database will not open reads `a task on "API" that could not be read`, and still holds its task. A
link to a deleted task, to one in a removed project, or to one that has left the workflow is left
out: the engine drops it on its next pass. A task a running workflow is stalled on (its recovery
ran out, or it cannot start) ends its line with `Stalled: <why>`,
and so does its `stalled` field. `data`
carries every task's `runSettings` in the task row's shape.

A task with a Wait on its route says where, in route order, with where each came from:
`Waits for the user in: Planning (plan approval), Code Review (only a person moves a card out of it), Testing (asked).`
A plan step is listed when a person approves the task's plan there: the task is Manual, or the
step's agent cannot approve plans. Before Start, a planned task's Asked Waits are also one of its
settings (`wait ["Testing"]`), so a plan read and sent back keeps them. Each task in `data`
carries `wait` (its Asked Waits), `boardWait` (the Board Waits on its route) and `planWait` (its
plan steps where a person approves the plan), all as column names, and `defaultRouteGates`: for a
route with no start column and nothing skipped, each Board Wait on it that comes after
the task's column on its board (every one before the task is on a board, none once it is in Done)
whose board wrote a purpose, as `{ column, purpose }` (empty otherwise). The save, start, add and route
replies leave plan steps out of their Waits clause and say the plan approval in their own clause
instead: the counts on a save or start, the task's sentence on an add, and on a route change that
passes `wait`.

Plan approval is set per task, so an agent learns which way each task goes without reading any
board's columns. A summary line follows the header and brief (`Plan approval: set per task. 1 task
Manual, 2 Automatic; each task's line says why.`, or `Plan approval: set per task (planApproval on
each task). No task's route has a plan column.`), and each task's line ends with its own sentence:

- `Plan approval: Automatic, from kangentic's Planning column.` (left alone, it follows the plan
  columns on its route: Automatic only when every one is Automatic and runs an agent that can
  approve plans)
- `Plan approval: Manual, from kangentic's Planning column.` (left alone, and a plan column on its
  route holds it to Manual)
- `Plan approval: Manual, set for this task (its Planning column is Automatic).`
- `Plan approval: Automatic, set for this task (its Planning column is Manual), but Codex CLI's plans still wait for you.`
  (a route where only some plan columns run an agent Kangentic can approve plans for)
- `Plan approval: Manual, because Kangentic can't approve Codex CLI's plans (its Planning column is Automatic).`
- `Plan approval: none, no plan column on its route.`

A task that has passed its plan column adds ` It has passed Planning, so it can no longer change.`
Before Start, a task's own value is also one of its settings (`planApproval "manual"`), printed
even when its route has no plan column, so a plan read and sent back keeps it. `data` carries each
task's `ownPlanApproval` (what it carries) and `planApproval`: `set` (its own value, or null),
`value`, `columnValue`, `canApprove`, the deciding `column`, `agentName`, `waitingAgentName` and
`passed`, or null with no plan column on its route.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `workflow` | string | Yes | The workflow's id or exact title (case-insensitive). |
| `project` | string | No | Project name or UUID. Omit for the active project. |

## kangentic_save_workflow

Save the plan of a workflow that has not started, replacing what it held: its title, every planned
task, and the links. Omit `workflow` to create one. Nothing reaches a board until it starts.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `workflow` | string | No | The workflow to replace the plan of. Omit to create a new one. |
| `title` | string | No | Its name. |
| `brief` | string | No | A new workflow only: the text it was made from. |
| `tasks` | array | Yes | Every planned task (at most 100). See below. |
| `links` | array | No | `{ blocker, blocked }` by key: blocked waits for blocker to reach Done. |
| `revision` | number | No | The revision `kangentic_get_workflow` reported. A save over a newer one is refused, so the user's edits win. |
| `planApproval` | | No | Removed: plan approval is set per task. A value is refused with "planApproval is set per task now. Put planApproval on each task entry."; `null` is accepted and ignored, since older `kangentic_get_workflow` output told agents to send it back. |
| `project` | string | No | Project name or UUID. Omit for the active project. |

Each planned task takes `key` (unique in the plan), `title`, `description` (max 27500 chars: it
rides the agent's command line), and optionally
`project` (another project, by name), `board` (the board of that project it goes on, by name or id;
its route's columns are that board's, and with several boards and none named the save is refused with
their names), `existingTask` (a task on that board to take in instead of
creating one, by number or id: in To Do or already started, not in Done, archived or another
workflow; it joins where it is, so a plan can wait on work already in flight by linking to its key.
A started one can also be a link's `blocked` end: Start resets it to To Do first, with the owner's
approval. Its route then starts over, so it need not hold the column the task is in),
`routeStart`, `routeLast`, `skip` (column names; the `skip` field carries the routing rule in
[Workflows](#workflows), and a task with neither `routeStart` nor `skip` visits every column), `wait` (column names where the card stops for
the user, see [Workflows](#workflows); a column that runs in plan mode here means `planApproval`
`manual`; omit for none), `labels` (plain names or `{ name, color }`, as
[kangentic_create_task](task-tools.md#kangentic_create_task) takes them) and `priority` (an index
into the project's priority scale; a task on this board is checked against it). A Move to column
automation that names a column past `routeLast` moves the task to the next column on its route
instead, which is Done from `routeLast` itself.

It also takes `planApproval`: `automatic` has Kangentic approve the task's plan, so it moves on by
itself (a question the agent asks the user still waits), and `manual` waits for the user. Omitted or
`null`, the task follows the plan columns on its route. The column's own value is stored as nothing,
the same as leaving it unset. It is not a run setting, so a task taken in with `existingTask` may
carry it, and Start copies it onto the task. A value that is neither is refused, naming the task
(`Budgets API: planApproval must be "automatic", "manual", or null.`). After Start, the Workflows
inspector, task detail's Workflow panel and [`kangentic_update_task`](task-tools.md#kangentic_update_task)
change it.

It also takes the run settings a task on the board has, which Start copies onto the task it creates:

| Field | Type | Description |
|-------|------|-------------|
| `baseBranch` | string | The branch its worktree is cut from. Omitted is the board's base branch. |
| `useWorktree` | boolean | `true` for its own worktree, `false` for the project folder. Omitted is the project's setting. |
| `runMode` | string | `column_settings` (the default) or `agent_override`. A pin below implies `agent_override`. |
| `profile` | string | A Board Profile on the task's own board, by name or id. Column Settings only. |
| `agentOverride` | string | A registered agent, pinned for the whole task. |
| `modelOverride` | string | A model, checked against what that agent's CLI offers. |
| `effortOverride` | string | An effort level, checked against that agent's levels. |
| `permissionMode` | string | A permission mode, pinned for the whole task. |

The handler checks each of these itself, since a command can be reached without the tool's
schema. An unknown agent, model, effort or profile is refused with the valid ones, and so is a
profile together with a pin, or `runMode: "column_settings"` with a pin. A task taken in with
`existingTask` keeps its own settings, so it takes none. Every problem is reported before anything
is written: a duplicate key, a column a route cannot use, a link to an unknown key, a loop. That
holds for a new workflow too: a save without `workflow` creates the workflow only with a plan that
passed, in the same write, so a refused one leaves nothing behind. The answer reads "Saved: 9
tasks, 13 links." When a task's route has a plan column, it goes on with the plan approval counts
and names, by key, each task whose plan will wait for a person: `Plan approval: set per task. 1 task
Manual, 4 Automatic. Waits for you after its plan: [desktop] (Planning). kangentic_get_workflow says
why.` A task counted Automatic is named too when a plan column on its route runs an agent
Kangentic cannot approve plans for, with that agent in place of the column: `[bridge] (Codex CLI's
plans)`. When no task's plan waits, the clause is the counts alone: `Plan approval: set per task. 0
tasks Manual, 3 Automatic.` The agent that saves is usually the one that tells the user before they start, so the
reply says it without another read.

A task saved with no `routeStart` and no `skip` has its route left at the default, every column
between To Do and Done. When such a route reaches a column only a person moves a card out of, and
that column's board wrote a purpose for it, the reply adds the purpose, grouped by column and
board, and how to take the column off: `Routes left at their default stop for the user in a column
only a person moves a card out of: [api] and [ui] in Design. Its purpose: For work whose result a
visitor looks at. If a task is not that work, put the column in its skip and save again before
Start.` The purpose is printed unquoted, as `{{columns}}` prints it, with a period added when it
has no closing punctuation of its own. A task on another board names it: `[site] in Design on "kangentic.com"`. A route that sets
`routeStart` or `skip` gets no such clause, and neither does a gate with no purpose, which the Waits
clause already names. The reply quotes the board's own words and judges nothing: the caller decides
whether the task is that work.

When no Automation agent can judge a step, the reply then says so and names the setting: `No
Automation agent is ready to judge steps, so cards may wait for the user to drag them on. Set one up
in Settings > Workflows > Automation agent.` That covers no agent chosen, no model chosen, an agent
that cannot answer checks, and a CLI that is not found for one of the projects the tasks are in. It
runs the setup checks the step's own check starts with (`automationAgentGap`), so the two agree. The
save goes through either way, and with an Automation agent ready the reply says nothing about it. Nor
does it when the setup failed for another reason, such as a probe that timed out, since the step's
own check tries that again.

## kangentic_start_workflow

Start a planned workflow: its tasks appear in To Do on their boards and each starts on its own when
nothing it waits for is left, up to the free agent slots, in To Do order. A start fetches the base
first, so a task is cut from its blockers' merged code. The task the workflow was made from moves
to Done, unless the plan took it in.

A board task the plan takes in that reached Done (or the archive) since the save no longer fails
Start. It joins in Done as finished, a link where it waits is dropped, and a link where it blocks
holds nothing. Start still refuses a take-in that was deleted or finished in another workflow, and a
plan whose every task is a finished take-in.

A started task the plan takes in that waits for one not finished has to start over, since only a task
in To Do waits. Start resets each one to To Do before anything joins, and the owner
[approves that first](task-tools.md#approving-a-reset): the first call changes nothing and returns the
question. If one reset fails, Start stops and names the tasks already reset.

The answer gives the task count and the links written. It names each take-in counted as
finished: `Already in Done, counted as finished: #1310.` When a task's route has a plan column, it
adds the same plan approval clause as the save: the counts, then each task whose plan waits
for a person, named by number, plus the board for a task on another board. A task counted Automatic is named too
when a plan column on its route runs an agent Kangentic cannot approve plans for, with that agent
in place of the column. For example: `Plan approval: set per task. 1 task Manual, 4 Automatic. Wait
for you after their plans: #12 (Planning) and "kangentic-mobile" #3 (Planning).
kangentic_get_workflow says why.` Start is when a Manual plan column becomes a card that stops in
its terminal, so this is the reply that has to say so. A workflow with no plan column on any route
gets no clause. A take-in counted as finished is in the counts and is never named as waiting.

The save's `Waits:` clause comes next, naming tasks by number.

It then adds the save's clause for routes left at their default, naming tasks by number and
leaving out a gate a task has already reached, with
`kangentic_set_task_route` as the way to take a column off: `If a task is not that work, skip the
column with kangentic_set_task_route, which changes any column the task has not reached.`

Last comes the save's sentence about the Automation agent, when none can judge a step of a task not
yet in Done. Start works without one, and a card may then wait for a person to drag it on.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `workflow` | string | Yes | The workflow's id or exact title. |
| `project` | string | No | Project name or UUID. Omit for the active project. |

## kangentic_pause_workflow

Pause every agent in a running workflow at once, a task with paused automations included (a
mid-board suspend: nothing is reaped). The workflow then starts, judges and moves nothing until it
is resumed. A person may still work a card meanwhile (resume its agent by hand, drag it), and an
agent resumed by hand may move its own card. A paused agent stays paused through any move: the
destination's On task enter rows that need no agent run, if the task's automations are on, and
the rows that need the agent are recorded as skipped with "The agent is paused. This row runs if
the agent is resumed in this column." The reply counts the agents paused and names each task
whose agent could not be paused; the phone gets the same counts as the result's `paused`,
`notLive` and `failed`.

When a member's own agent makes the call, its own session pauses only after the turn that made the
call ends, and the reply says "Your own session pauses when this turn ends." Every other member
pauses at once. The call and its reply then stay in the agent's conversation, so a later resume of
it does not pause the workflow again. See
[A call that ends the caller's own session](../../architecture/sessions/suspend-and-cleanup.md#a-call-that-ends-the-callers-own-session).

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `workflow` | string | Yes | The workflow's id or exact title. |
| `project` | string | No | Project name or UUID. Omit for the active project. |

## kangentic_resume_workflow

Resume a paused workflow. It also takes a running workflow whose every working task has an agent a
person or the idle timeout paused, which the list and `kangentic_get_workflow` show as `running,
every working task paused`, with `shownState: "paused"` in `data`. That Resume wakes those agents
and writes no state, since the workflow never stopped. A running workflow with a working task is
refused as before. Each paused agent resumes in the column its task is in now, in any
working column. A task waiting in a column that starts no agent keeps waiting, unless a pause
stopped its agent. When the task entered that column after its agent was paused, the resume does what
that entry would have done: a column that always starts new starts a fresh conversation, one that
resumes brings the conversation back with the column's settings, and then the column's On task
enter rows that need the agent run (not the others, which ran at the entry). A task that has not
changed column since the pause continues the same conversation with no column message. A task in an
agent column with no agent gets one started, with the column's message, unless its automations are
paused. An agent already running is left alone. Waiting tasks
start as their blockers reach Done. The reply counts the agents resumed, started and already
running, and names any that failed; the phone gets them as `resumed`, `started`, `alreadyRunning`
and `failed`.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `workflow` | string | Yes | The workflow's id or exact title. |
| `project` | string | No | Project name or UUID. Omit for the active project. |

## kangentic_rename_workflow

Rename a workflow in any state: not started, running, paused or finished. It is the Workflows
view's Rename (`renameWorkflow`), so the view, every board holding its tasks and a paired phone
redraw with the new name. The reply names both titles: `Renamed "Release 0.74.0" to "Release
0.73.1".` A rename bumps the workflow's revision, so for one that has not started the reply adds the
new revision to pass to `kangentic_save_workflow`. Other workflow tools then find it by its new
title or its id. A blank name is refused, and so is a name another workflow in the project already
has, in any case, since a title shared by two workflows selects neither. A refusal writes nothing.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `workflow` | string | Yes | The workflow's id or exact title. |
| `title` | string | Yes | The new name (max 200 chars), trimmed. |
| `project` | string | No | Project name or UUID. Omit for the active project. |

## kangentic_add_workflow_task

Add a task to a started workflow. It lands in To Do and starts once nothing it waits for is left.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `workflow` | string | Yes | The workflow's id or exact title. |
| `title` | string | Yes | The task's title. |
| `description` | string | No | What its agent should do (max 27500 chars: it rides the agent's command line). |
| `taskProject` | string | No | Another project to put it in. |
| `board` | string | No | The board of that project, by name or id. Needed when the project has several. |
| `routeStart` / `routeLast` | string | No | First and last columns it visits. Without `routeStart` it starts in the first column after To Do, which keeps every column on its route unless `skip` or `routeLast` leaves it out. |
| `skip` | string[] | No | Columns inside its route it skips, chosen from the columns' purposes by the routing rule in [Workflows](#workflows). |
| `wait` | string[] | No | Columns where its card stops for the user once that column's agent is done (see [Workflows](#workflows)). A column that runs in plan mode here means `planApproval` `manual`. Omit for none. |
| `waitsFor` | array | No | Tasks it waits for, each a string (a number in the workflow's own project, or an id in any project) or `{ task, project }` (a number or id in that project). Numbers count per project. A task not in the workflow joins it where it is, started or not; one in Done, archived or in another workflow is refused, and nothing is written. A task of the workflow already in Done is left out, since waiting for it changes nothing. |
| `baseBranch`, `useWorktree`, `runMode`, `profile`, `agentOverride`, `modelOverride`, `effortOverride`, `permissionMode` | | No | Its run settings, as [`kangentic_save_workflow`](#kangentic_save_workflow)'s planned tasks take them. The task is created with them. |
| `planApproval` | string \| null | No | Its own plan approval, as a planned task takes it. Omitted or `null` follows the plan columns on its route. |
| `project` | string | No | Project name or UUID. Omit for the active project. |

The run settings go through the same checks and refusals as a save's: the wrong type, an unknown
agent, model, effort or profile (the profile is looked up on the task's own board), a profile
together with a pin, or `runMode: "column_settings"` with a pin. Each refusal names the task by its
title, and nothing is written.

The added task starts on its own, so when its route has a plan column the reply ends with the task's
plan approval sentence, the one [kangentic_get_workflow](#kangentic_get_workflow) prints for it
(`Plan approval: Manual, from kangentic's Planning column.`). A route with no plan column adds
nothing. Then come its Waits clause and, for a task added with no `routeStart` and no `skip`, the
start reply's clause for routes left at their default.

## kangentic_link_workflow_tasks

Make a task in a started workflow wait for another to reach Done. Only a task still in To Do can
wait, only for one not yet done, and a link that closes a loop is refused.

Either end may be a task not in the workflow, on any board: the link takes it in where it is, as a
full workflow task. It is locked while the workflow moves it, gets the step check at each turn end,
pauses and resumes with the workflow, and counts toward its completion. Its automations pause is
lifted, as joining any workflow does. A task in Done, archived, or in another workflow is refused
(`#1208 is done. Only a task not yet in Done can join a workflow.`, `#1208 is already in a
workflow.`). Every check runs before anything is written. The reply names what joined: `Linked: 1210
now waits for 1208 to reach Done. #1208 joined "Release 0.63.1" where it is.` A number alone names a
task on the workflow's own board; pass `blockerProject` for another board, or use the task's id.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `workflow` | string | Yes | The workflow's id or exact title. |
| `blocker` / `blocked` | string | Yes | Task numbers or ids: blocked waits for blocker. |
| `blockerProject` / `blockedProject` | string | No | The project each is on, when not the workflow's. |
| `project` | string | No | Project name or UUID. Omit for the active project. |

## kangentic_unlink_workflow_tasks

Remove a link. A task in To Do whose last blocker this was starts as soon as a slot is free. Same
parameters as `kangentic_link_workflow_tasks`.

## kangentic_set_task_route

Change which columns a task in a started workflow visits, and where it waits for the user. A task
in To Do can take any route; one that has started can change only the columns after the one it is
in. A route change keeps only the Asked Waits still on the route, so skipping a column drops its
Wait. The reply gives the new route and ends with the Wait clause, and, when the call passes `wait`
and the route has a plan column, the task's plan approval sentence.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `workflow` | string | Yes | The workflow's id or exact title. |
| `task` | string | Yes | Task number or id. |
| `taskProject` | string | No | The project it is on, when not the workflow's. |
| `routeStart` / `routeLast` | string \| null | No | Pass only what changes; null resets to the open end. |
| `skip` | string[] | No | The complete list of columns to skip, chosen from the columns' purposes. |
| `wait` | string[] | No | The complete list of columns where its card waits for the user. An empty list clears every wait set; omitted keeps them. Only columns the task has not reached can change. A column that runs in plan mode here sets the task's plan approval to Manual; leaving it out changes nothing. |
| `project` | string | No | Project name or UUID. Omit for the active project. |

## kangentic_remove_from_workflow

Take a task out of its workflow. It stays where it is as an ordinary task, and its links are
removed. A task in Done stays with its workflow.

The links go with it, so the reply names the To Do tasks that waited on it: the ones that no
longer wait on anything, and each one that still waits for another blocker. To send a task back to
To Do and keep its links, use `kangentic_send_workflow_task_to_todo` instead.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `workflow` | string | Yes | The workflow's id or exact title. |
| `task` | string | Yes | Task number or id. |
| `taskProject` | string | No | The project it is on, when not the workflow's. |
| `project` | string | No | Project name or UUID. Omit for the active project. |

## kangentic_send_workflow_task_to_todo

Send a started task of a paused workflow back to To Do and keep its links. The move is an
ordinary move to To Do: the task's session ends and its worktree is removed. For another task with
running work, the owner [approves it first](task-tools.md#approving-a-reset). The task then waits
for its blockers again and starts once they are all in Done and the workflow runs. The reply
names the blockers not yet in Done.

The tool refuses while the workflow runs, and says to pause it first with
`kangentic_pause_workflow`. It also refuses a task in Done, since its dependents may already run on
its result, and a task already in To Do, which has nothing to send back. The move checks again under the task's lock that the workflow is still
paused and the task still in it, so a Resume that lands first refuses the move. A paired phone
does not get this tool. A person on the phone drags the card to To Do instead.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `workflow` | string | Yes | The workflow's id or exact title. |
| `task` | string | Yes | Task number or id. |
| `taskProject` | string | No | The project it is on, when not the workflow's. |
| `project` | string | No | Project name or UUID. Omit for the active project. |

## kangentic_request_project_access

For a workflow's own agent: read another registered project's code while planning. It is granted
at once, with no approval, and kept on the workflow (`agent_read_project_ids`), so every later
start and resume reads it too. A running agent picks it up at its next idle: Kangentic resumes it
on the same conversation with that checkout added (Claude's `--add-dir`, Gemini's `--include-directories`) and tells it where the
checkout is. The agent already reads every project its workflow's tasks are on, and a checkout
missing from disk is left out. An agent whose CLI cannot widen its reads
(`supportsReadableDirectories`) keeps reading its own project only.

The workflow agent's server instructions name this tool, since Claude Code defers MCP tools when
there are many and the agent then sees only a tool's name until it searches. An agent that does
not find it searches the disk instead, and hits Claude's own permission prompt for a read outside
its directories. They tell the agent to do what the tool's reply says rather than promise a
restart, because any agent can be a workflow's agent and only one whose CLI can widen its reads is
restarted with the checkout readable; the reply says which case applies.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `workflow` | string | Yes | The workflow's id or exact title. The workflow's own agent leaves it out. |
| `readProject` | string | Yes | The project to read, by name or id. |
| `project` | string | No | Project name or UUID. Omit for the active project. |

## kangentic_delete_workflow

Delete a workflow. One not started loses its plan and nothing else changes. A started one's
unfinished tasks stay where they are as ordinary tasks, and its tasks in Done stay in Done. Those
Done tasks stay in Done as ordinary tasks once it is deleted.

With `deleteNeverStarted`, the unfinished tasks that never started go too: a task still in To Do
that never had a session, has no worktree, and was never in another column. A move back to To Do
wipes a task's sessions and worktree, so its moves are what keep a task that ran. The workflow is
deleted first, then each such task through the board's own task delete, checked again inside the
task's lock, so a task a drag started meanwhile stays. The reply names the tasks kept and deleted
(`#12 stays where it is, as an ordinary task. Deleted #14 and "API" #3, which never started.`),
and a task whose delete failed, which stays in To Do. A task on another board is named with its
board before its number, so in a list the board names that one task. `data` carries `kept`,
`deleted` and `failed`.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `workflow` | string | Yes | The workflow's id or exact title. |
| `deleteNeverStarted` | boolean | No | Also delete its tasks that never started. Off by default. |
| `project` | string | No | Project name or UUID. Omit for the active project. |
