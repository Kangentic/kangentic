---
type: Guide
title: Workflows
description: "How linked tasks run on their own: the Workflows page on the app rail (Mod+Shift+L), its list of every project's workflows, the canvas and inspector, the workflow agent pane, planning and Start, blockers and per-task routes, Plan approval, how a task moves on, working one task by hand, card strips and links, why running workflow cards are locked, and what Pause and Resume do."
tags: [workflows, canvas, planning, blockers]
sources:
  - resource: src/renderer/components/workflows/
---
# Workflows

A workflow is a set of linked tasks that runs through the board on its own. Each task follows a
route (the columns it visits, every column between To Do and Done unless it skips some) and starts
when every task it waits for has reached Done, as agent slots allow. Deleting a task it waits for,
or removing that task's project, takes the link away on the engine's next pass, and the task
stops waiting for it.

**The Workflows page.** Workflows is an item on the app rail, under Usage (Mod+Shift+L). It
opens on a list of every workflow on every project in four sections: Running, Paused, Draft and
Finished, each newest first. A section with no workflows is not shown. While the list is first read
the page shows only its header and a spinner, and a read that fails says so with a Retry button.
Each section's heading folds it, and the fold is remembered. Each row shows the workflow's name, its state, the projects its
tasks are on (its home first), its progress, its activity, when it was made, and how long it has
run. A row opens its workflow, and a project chip on it opens that project's board instead (in a
Workflows window of its own a chip is a plain tag, since that window has no board). When the list
is narrower than about 1140px, the projects and the run time are left out, and the date it was made
shows only past about 1550px.

The progress pill has one dot per task: green for done, blue and slowly breathing for an agent
working, amber for one waiting on you, and grey for a task with nothing running. Past 12 tasks the
done and the idle tasks become one bar each, and past 8 live agents every kind is one bar sized by
its share. Its tooltip counts each. **Activity** names the most urgent task of a running workflow,
in the Agent Monitor's words: a task waiting on you first, the one that has waited longest, with
an amber clock chip, then a working one. Its tooltip lists every task with an agent running. A
workflow with no agent running shows a faint dash. The toolbar narrows the list to some projects,
searches it by name (a match shows even inside a folded section), and holds New workflow. The rail
item's mark is green while a workflow runs (one whose every working task is paused reads Paused and
does not count) and amber when a running or paused one has a stalled
task. From anywhere else the rail item, or the shortcut, brings the page back where you left it;
on the page it goes back to the list.

**An open workflow.** A row opens its workflow across the page. The header starts with a
breadcrumb that reads where you came from, then Workflows, then the workflow's name, with its first
crumb where the list's title sits. Opened from a board card, the first crumb is that board's project,
and it takes you back to the board. Opened from a task window over the Agent Monitor, it is the Agent
Monitor, and it reopens it. Opened from the list or the rail, it is the open project when the
workflow has tasks on its board, otherwise the workflow's home project. The page forgets where you
came from once you step off the workflow. In a Workflows window of its own there is no project
crumb. Workflows goes to the list, and so does Escape. A single tap of the mouse back button goes
back to where you came from, or to the list when the page was opened from there. When the header runs
short of room, the project's word goes first and then the Workflows word, and each crumb keeps its
icon with its name in a tip. The name's chevron menu holds Rename and Delete workflow. Rename works in any
state, started or finished, and an agent renames one with `kangentic_rename_workflow`. Then come
the lifecycle button (Start, Running, which pauses it, or Resume), the progress, Find a task, which
narrows the canvas to the tasks whose title or number matches, and Open in new window. The canvas
in the middle draws each task as its card with the links between them, and the inspector on the
right shows the run order, or the selected task's route (with its Run and Wait columns, where a
plan column's Wait is its Plan approval), what it waits for, and what waits for it, with Open task
at the bottom.

**Task windows on the page.** Open task, or a double-click on a started card, opens the task's
window over the canvas, whichever project's board it is on, and the open project stays as it was.
These windows belong to the page: the board never shows them, and going back to the list, or
leaving the page, closes them. A click on empty canvas closes the page's task windows as your
[Close on Outside Click](settings.md#behavior-settings) setting says, and clears the inspector's
task in the same click. Dragging the canvas to pan it closes nothing. A task is open in one place
only, so opening it on the page closes its window on the board, and Open on board (in a card's menu
and the inspector) leaves the page and opens it on its board. With the page in its own window,
opening a workflow from a card, a toast or a task's Workflow panel raises that window on the
workflow, and the page stays out of the main window.

**On the canvas.** Drag a card by its body to place it, and drag empty space or scroll to pan
(Ctrl or Cmd with the wheel zooms). Fit view and Auto layout, which puts moved cards back in the
automatic layout, sit at the bottom left, and Add task at the bottom right. Right-click a started task's card for
the board's own menu, with Open on board in its top group, below Edit and Show changes, and Pause or Resume session and Pause or Resume automations below Show changes. The selected card wears the accent border, and
its links stand out: what it waits for flows into it (green once that task is done, grey while it
is not), what waits for it flows out in the accent, and every other link fades back. With
Animations off (Settings > Performance), the links hold still. A system reduced-motion setting does
not hold them in the desktop app.

**Planning one.** Click New workflow and pick the project whose folder the workflow agent starts
in (its tasks can still go on any project's board), or right-click a To Do card on the board and
pick New workflow (its title and description become the brief). A workflow with no tasks yet shows the
three steps on its canvas: tell the workflow agent what to build, review its plan, and press Start.
When the first cards land, the first task in the run order is selected. Add tasks with Add task on
the canvas, or ask an agent: "plan the usage budgets work as a workflow", which saves the plan with
`kangentic_save_workflow`. Nothing reaches the board until you press Start. Until then a card has
no #id, and double-clicking one opens it in the task form: the board's own New Task form, led
by the project the task goes on, with Base branch, Worktree or Project, and Column Settings or
Agent Override, as a task on the board has them. Each of those reads the chosen project: its
branches and default base branch, its Worktrees setting, its default agent, and its Board
Profiles. When that project has several boards, the form also asks which one. Choosing another project
or board resets the task's route to every column of that board, and another project also resets its
base branch and profile. Start creates the tasks, with those settings, in To Do
(the ones with nothing to wait for start at once) and moves the To Do task the workflow was made
from, if any, to Done. When the plan makes a task wait that has already started, the confirm lists
it instead, and Start resets it to To Do, which loses its progress. A task can go on another project's board; the inspector then names each
task's board. Delete removes a workflow that has not started, with its planned tasks; once
started, its unfinished tasks stay where they are as ordinary tasks. When some of them never
started (still in To Do, with no session ever, no worktree, and never in another column), the
confirm offers "Also delete its N tasks that never started", off by default. Ticked, those go
through the board's own task delete, and a task that has run stays. A task that cannot be deleted
stays in To Do as an ordinary task, and a toast names it. Its tasks in Done stay in Done,
and once the workflow is gone they are ordinary tasks, so Backlog, Move to and New workflow work on
them as on any task. Deleting a project does to its workflows what deleting each of its tasks would.
A workflow it was home to goes, and its tasks on other boards become ordinary tasks. A task
elsewhere that waited only on its tasks starts. A running or paused workflow left with no task is
deleted; a finished one stays. A plan with a task on that board refuses to start until you save it
again without that task. A workflow deleted somewhere else (its agent, an MCP call, the other
window) takes the page back to the list.

**Tasks already on the board.** Ask an agent to link tasks you already have: "put #41 and #42 in a
workflow, #42 waits for #41". Then say "start it", or press Start on the Workflows page. Cards move
on by themselves once an Automation agent is set (Settings > Workflows).

**The workflow agent.** The pane on the left is the workflow's own agent. It reads the code and the
board and changes only this workflow's plan, through Kangentic's workflow tools. It runs on the
agent, model and effort chosen in Settings > Workflows > Workflow agent, not on the project's
default agent; the Agent menu lists every installed agent that can reach Kangentic's MCP server
with a server address of its own. Where the agent's CLI can be launched read-only, it has no tools
that edit a file or run a command. Any other agent runs in its own default
mode in your checkout, and its first message tells it to plan only and leave files alone; it is
asked, not prevented, and an agent that asks before an edit asks in the pane. A conversation kept
from an earlier agent runs at that CLI's own defaults. Until that is chosen the pane says so in place of the terminal, with an Open
Settings button, and, for a new workflow, starts the agent on its own once you choose and close
Settings. A new workflow's agent starts with the first message (Settings > Workflows > Workflow agent prompt,
which you can edit), reads the brief, plans the tasks, and saves them;
made from nothing, it first asks what you want to build. A workflow another session made, such as
a Command Terminal or an outside CLI saving a plan with `kangentic_save_workflow`, starts no agent
when you open it or close Settings, and Start and every edit are yours at once. A workflow whose
agent could not start, and whose tasks you added by hand, opens the same way. Its pane opens folded
to its strip for the plan's room, until an agent has run on it; expanded, it says "The workflow
agent has not seen this plan", and Ask for changes starts the agent on the saved plan, which it
builds on rather than planning again. Talk to it in its terminal to reshape the plan. While it
works, the canvas says so and the controls that would change its plan (Start, Add task, links,
routes, Remove) wait until its turn ends; moving cards does not. The toggle in its
header pauses and resumes it, and the conversation is kept across a restart. An agent that picks
its own conversation id reports it once it has one; paused before that, or when its CLI cannot find
the conversation, it starts a new one from the saved plan, and the pane says it started over. It
also reads the other projects its workflow's tasks are on, and when it needs another of your
projects to plan, it asks for it and gets it without a prompt. An agent whose CLI can be told to
read outside its folder restarts on the same conversation with that project readable and carries
on; any other is told the grant takes effect for an agent that can. The speech-bubble
button in its header opens its conversation in the
transcript viewer, paused or not, and its spend counts in Stats. Drag the pane's right
edge to widen it; the width is kept. Opening Workflows folds the project sidebar for room, and
leaving restores it as you had it, both at once with no slide. It keeps running when you leave the
view, and ends when its workflow is deleted or finishes.

**Shaping it.** Drag from a card's right-hand dot onto the card that should wait; the card under
the pointer says what a release would do, or why it cannot. In the inspector, the route list
starts at To Do and ends at Done, both locked on, and its switches turn each column between them on
or off for that task; the X on a link row removes the link, and Add blocker makes the task wait for
another. Its menu lists the workflow's tasks first, then, under a divider, the tasks on the same
board that are in no workflow and not in Done or the archive, and Find narrows both by title or
number. When both lists are empty, the menu says "No task it can wait for." Picking one
of those takes it into the workflow where it is, in To Do or already started, so a task can wait on
work already in flight; from then on the workflow drives it like any of its tasks. An agent can do
the same for a task on any board over MCP. A control that would break a rule stays in place,
disabled, and its tooltip says why (a task that has started cannot get a new blocker; a step it has
reached cannot change). Before Start, a planned task that takes in a started board task cannot wait
either: Add blocker and a drawn link stay open on it and refuse with that reason. An agent's plan
can make it wait, and Start then resets it. Remove takes a
task out of the workflow.

**Moving on.** When a task's agent finishes a turn, the Automation agent (Settings > Workflows)
judges whether that column's work is done and the agent is not waiting on you. Done moves the task
to the next column on its route, and the last one to Done; not done leaves it where it is. A column
with a Move to column automation that moves the task forward on the agent's last line (a Text match
such as "Verdict: Ready") has said what finishes it. There a task moves on only when that last line
matches a forward one. A reply that matches none of them, or matches only one that sends the task
back, does not move the task on, whatever the Automation agent made of it. Nor does a line whose
only forward automation has an Agent evaluation that answered no: the task stays and its agent is
asked to go on. In a column whose
only rows send the task back, the card stops once the agent has finished what it can do alone (see
Columns only you move a card out of). A task
that finishes a plan moves on when its plan is approved, and its agent's first prompt says so. The
agent may also move its task on itself with `kangentic_move_task` and "next", except in a plan
column, where its prompt says the approval does it, and not from a column its task already left
during that turn: after an approval moved the task on, the agent is told it is now doing the next
column's step instead. Who approves is the task's own **Plan
approval**, which is the **Wait** checkbox on its plan column's route row, in the inspector and in
task detail's Workflow panel. Ticked, you approve the plan ("You approve the plan. Approving moves
the card on."). Cleared, Kangentic approves it ("Kangentic approves the plan, and the card moves
on."). Left alone, a task follows the plan columns on its own route: Automatic only when every one
is set to Automatic and runs an agent Kangentic can approve plans for, Manual otherwise. A click
overrides it for that task only, and clicking back to the columns' value goes back to following
them. A task has one plan approval. The first plan column on its route sets it, and a later one
shows the same value, locked ("Follows Planning. A task has one plan approval."). Skip the first,
and the next one takes over. A plan column whose agent Kangentic cannot approve plans for shows
ticked and locked, and so does one only you move a card out of. A task's own Automatic stays
stored there, and applies again once the column runs an agent Kangentic can approve plans for. On
a route where only some plan columns run an agent Kangentic can approve plans for, Automatic
approves only in those. While a plan is approved automatically, an MCP tool your Claude
allow rules name, in the project's settings or your own, runs without a prompt during planning,
even one Claude's plan mode would ask about. So does Claude's own Artifact tool when it only
reads, lists or publishes, with no allow rule; deleting an artifact still asks, and a deny or ask
rule naming `Artifact` keeps it asking. A question the agent asks, and any tool you have not
allowed, still wait. Turning Run off on the plan column clears and locks its Wait, and nothing
else on the panel moves. Once the task has passed its plan column, or is in Done, the Wait is
locked ("It has passed Planning, so it can no longer change."). An agent can set it too:
`planApproval` on a task in `kangentic_save_workflow` or `kangentic_add_workflow_task`, a plan
column in a task's `wait` list (which means Manual), and `kangentic_update_task` for a started
workflow task that has not passed its plan column. Without an Automation agent, or in a
column with no agent, you drag the card on yourself.

**A row keeps to the route.** A column's Move to column row that names a column the task's route
skips, or one past the route's last column, moves the task to the next column on its route instead,
which can be Done. A row that sends a task back still goes where it says.

**When no change is needed.** An agent that decides the task needs no change ends its reply with a
`No changes needed: <why>` line. Kangentic checks the branch: no commits ahead of its base and a
clean worktree. If it agrees, the card goes straight to Done, past the rest of its route, and the
reason goes in the run log. This works in any column and needs no Automation agent. A task with no
worktree has nothing to compare, so the agent's word stands. If the branch has changes, or cannot be
read, nothing moves and the agent is told why. The line also skips what lies ahead on the route,
Manual plan approval included: a task in Planning has an empty branch, so there the check proves
nothing and the agent's word decides.

**Columns only you move a card out of.** When a column's only Move to column rows send a task back
(a Testing column with "Checks failing" and "Changes requested", say), the workflow never moves a
card out of it, because the way on is yours to give. Once the agent has finished what it can do
alone, the card stops and you get one notice. Drag it on when it is ready. A real stall there still
gets its nudges, and so does a turn that ends with no final message. To let a run go on by itself, give the column a row that moves the task forward.
A row that moves the task forward on **Your message** keeps the column yours too: the card moves
when you type the words it matches (the Design column's "signed off"), never on the agent's.
The workflow's planning agent is told which columns these are ("Only a person moves a card out of
it"), so it puts one on a route only for a task that needs your sign-off there. It picks the rest of
each route from the columns' descriptions, so a column described as for one kind of work (a design
column for work someone looks at) stays off the routes of tasks that are not that work.

**Wait.** Any route step can wait for you. In the inspector, each route row has a **Run** switch
and a **Wait** checkbox. Tick Wait, and once that column's agent is done the card stops there for
you instead of moving on, with one notice, the same as a column only you move a card out of. The
column's own automations still decide what they match: a last line a forward row matches still
moves the card, and one a send-back row matches still sends it back. An agent that ends on
`No changes needed:` with nothing on its branch still sends the card to Done, past any Wait on its
route. A column only you move a card out of shows Wait ticked and locked, for every task, because its own rows make it wait; change its
rows in the column's settings to change that. A skipped step has nothing to wait in, so its
checkbox is off until you turn Run back on, and turning Run off clears the step's Wait. Once the
task has reached a step, that step's Wait is locked. To Do and Done have no checkbox. On a plan
column the Wait is the task's Plan approval (above), and approving the plan moves the card on. The planning
agent sets Wait only when you ask it in the chat to approve, review or move the card at a column,
or when the project's instructions say a person moves cards out of one. It never asks you whether
a card should wait.

**When a step does not finish.** Nothing an agent writes stops a running workflow's task unless it
says that only you can settle it: a change from the plan, something you must weigh in on, or a
decision between options. The one other stop is a Wait (a column with only send-back rows, or a
step you ticked), where the card stops once the agent has finished what it can do alone. The agent says so by ending its reply with a `Needs owner: <the question>` line, which
every workflow task is told about. When a turn ends with the step not done:

- **It ends on the Needs owner line.** You get a notice with the question, at once, and nothing is
  typed for you. This needs no Automation agent.
- **Work it started is still running**: a background command, or a subagent still going past the
  turn. Kangentic reads this from the agent's own tool events, not from what its reply says. The
  reply is still judged when the agent stops, so a command that never exits does not hide a finished
  step or a Needs owner line. If the step is done while a background command still runs, the card
  waits: Kangentic tells the agent at once which command holds it, and the card moves at the
  agent's next turn end with none running. Otherwise the task is left alone for up to an hour from
  the oldest open work. When that work wakes the agent, the turn it ends is judged as usual; if the
  work ends without waking it, the task gets the nudges below. A watch started with Claude Code's Monitor tool counts as
  running work only until its own timeout.
- **Anything else.** Kangentic types one line into its terminal telling it to carry on, at 5, 15,
  30 and 60 minutes, up to four times, and only while you are not there: no text typed, nothing you
  typed into it in the last 5 minutes, the agent idle and not at a permission prompt. The line
  answers what the reply says it is stuck on: memory is back so run it again, the base branch
  fails the same tests so check that on a separate checkout of the base, note those and fix the
  rest, a sibling task
  merged into the base branch (said as a fact, not an order to merge), or Kangentic restarted so
  start its background commands again. A nudge whose turn fails,
  as in an outage, does not count. The line shows in the conversation like any message.

Nudges go one at a time, at most one a minute, and none while memory is low, so several agents do
not start their gates at once. After Kangentic restarts (a quit, a crash), a task that was mid-step
is nudged at once, since its background commands stopped with the old process. An idle agent with a
tool call that has had no end for 10 minutes is most likely at a permission prompt nobody answered,
so Kangentic types nothing into it and tells you: "it may be waiting on a permission prompt for
<tool>".

With Claude Code, a turn that hangs (shown working while Claude writes nothing for 20 minutes) is
interrupted with Claude's own Esc, then nudged the same way. If the interrupt does not reach it,
you get the stall notice instead. Other agents are not checked for this yet. If you have raised
Claude Code's limit on a foreground command past 20 minutes, a long command can be interrupted.

When the nudges run out, or a check cannot run for a whole schedule, you get one notice, "Workflow
stalled", on your desktop and your paired phone. The task's card wears the amber pennant until the
task moves on, also while its agent is paused or if it never started. A working agent or an open
prompt shows its own mark instead. Through an outage Kangentic keeps checking every hour, so when the
service comes back the task moves on by itself. If you answer a stalled task and it stops again
later, recovery starts over for it, with its own notice. A start that keeps failing for 30
minutes and a hung turn the interrupt does not end get the notice too. Pausing the workflow
cancels all of it, and a task in a running workflow raises no plain Agent idle notice or toast. A
permission prompt still does. The
**Workflow stalled** switch is in Settings > Notifications.

**On the board.** A workflow task's card carries a strip with its workflow's name and a step
track, and a card in To Do says what it waits for ("Blocked by #413..."). The track is the
task's whole journey, one mark per stop: To Do, each column on its route, then Done, so it keeps
one length for the task's whole life. The stops it has passed are grey, where it is now is wider
and in its column's color, and the stops ahead are bars in their columns' colors, so even a task
that has not started says which columns it will visit. On the Workflows canvas the strip names no
column: where the task is shows as that column's icon on a tint of its color (a dot when the column
has no icon), and hovering it names the column. The strip's left side names the task's project, and
its board when the project has several.

**A card's links.** Rest the pointer on a workflow card for a moment and lines fade in from what
it waits for and to what waits for it, drawn as the Workflows canvas draws a selected card's; move
off the card and they fade out. Dragging the card keeps them through the whole drag, and after you
let go while the pointer stays on the card. A refused move shows them too, and keeps them until
Escape or a click on empty board space. Open workflow in the card's right-click menu shows every
link on the Workflows canvas. Task detail has a Workflow panel (the linked-cards button
in its header, or in the form a To Do task opens in) with the same route, links and guards as the
inspector. If the task's workflow was deleted, the panel says "The workflow this task was in no
longer exists." instead, even when it had the workflow loaded. If the workflow's database could not be read
(locked or damaged) and the panel has nothing to show yet, it says "The workflow this task is in could not be loaded." A
panel already showing the workflow keeps it through a failed read. The next read that succeeds
clears either message.

**In motion, locked; stopped, yours.** While a card is in motion, a drag stays in its own column,
where you can still reorder it. In motion means its agent is working or sits at a prompt, a message
is on its way to it, Kangentic is acting on its last reply, or it is starting. Once it stops, you
can drag it to any column but To Do, and its route carries on from where it lands. That includes a
card that ended on a Needs owner line, and a card with no agent. The new column's automations run
as on any move. A card still in To Do stays locked, because only the workflow starts it. A refused
move leaves the card where it is and shows the card's links. A toast titled "Workflow running"
says "Pause the workflow to move tasks." and opens the workflow when clicked. The menu keeps Move to, Backlog and Archive,
disabled with the same reason. Backlog and Archive stay off for a stopped card too, since both take
the task out of its workflow. A phone offers a stopped card the next column on its route. Pause the
workflow (the Running button) to stop every agent in it and move its cards by hand, and Resume it
after.

**A workflow task's automations cannot be paused.** A workflow is built, started and left to run, so
no one card can quietly stop it. To stop work, pause the workflow. To review a task's plan, set its
Plan approval to Manual. To wait on something outside, the agent ends on a Needs owner line. If a
task must never start on its own, leave it out of the workflow.
When every task is in Done, a Workflow complete notification says so (Settings > Notifications).

**A task on a removed SSH host.** Removing a host pauses every workflow with a task on its projects, because those tasks can no longer run. The workflow picker names the project, and Resume is refused until the host is added again. Add the host, then press Resume yourself.

**A workflow with nothing working reads Paused.** When every task in a working column has an agent
you paused, or one the idle timeout paused, nothing in the workflow works, so the list and the header
show it as Paused. The header's Resume says what is paused ("#16 paused while idle in Design. Resume
wakes it.") and wakes those agents. A pause the app made itself, on a quit or a move, does not count.
Its run time stops when the last working agent paused.

**Pausing.** The Running button pauses the workflow, and so do the phone and
`kangentic_pause_workflow`. Pause stops every one of its agents at once and frees what they hold. If an agent cannot be stopped, a toast names its
task. When an agent pauses its own workflow, that agent stops once its turn ends, so its reply
stays in its conversation. While paused, the workflow does nothing by itself: it starts no task, judges no turn, nudges
nothing and moves no card. You still can. Resume one card's agent to look into it, drag cards, or
approve a plan. A card you work this way is an ordinary card. Its column's automations run, and its
agent's own `kangentic_move_task` moves it, so it can run on through its board. A card whose agent
the Pause stopped stays paused when you drag it, until you resume it. Its new column's automations
that need no agent (a script, a webhook, a notification) still run, and the ones that need the
agent, such as a column message, wait for its Resume. The automation log says so on each one.

While paused, you can also drag a started card back to To Do. It keeps its links, so it waits for
its blockers again and starts once they are in Done and the workflow runs. The move ends its session
and removes its worktree like any move to To Do, and the Reset confirm shows only when that would
lose work. An agent does the same with `kangentic_send_workflow_task_to_todo`, which asks you first
when it would lose work. Removing a task from
the workflow instead drops its links, and the tasks that waited only on it stop waiting.

**Reopening a done task.** You can drag a card out of Done even while its workflow runs, to work on
it some more with its agent. A blocker that leaves Done is no longer finished, so the workflow
pauses at once: every other agent in it pauses, and the reopened card's agent comes back and works.
A toast says "Workflow paused" and "It resumes automatically when Task #15 is moved to Done." While
it is paused you can move any card anywhere, so a task that started too early can go back to To Do.
When the reopened card is back in Done, whoever moved it there, the workflow resumes by itself and
a toast says "Workflow resumed". With several cards reopened, it resumes when the last one is back.
Only a pause a reopen made resumes by itself: a workflow you paused by hand stays paused until you
press Resume, and a Resume you press first just runs. A move that fails, or that a newer move of the
card replaces, leaves the card in Done, and the workflow takes its pause back. A phone's drag counts
as yours. An agent still cannot move a card out of Done.

Resume brings back every agent the Pause stopped, each in the column its task is in now, and starts
one, with the column's message, for a task in an agent column that has none. A card waiting for you
in a column that starts no agent keeps waiting, unless a pause stopped its agent. An agent already
running is left running, and its last reply is judged, so a card you worked to the end of its
column moves on. The workflow then carries on from the board as it is: a task you finished while it was
paused lets what waits for it start. A paused agent you dragged to a new column comes back the way
that move would have started it: a fresh conversation in a column that always starts new (an
isolated Code Review, even one the card left and came back to), its conversation with the column's
settings in one that resumes, and then the column's message. A card you did not move comes back in
the same conversation, with no message. In a column that starts no agent, the paused conversation
comes back as it was. An agent that comes back with no message has its last reply from the column
it left, so the workflow does not judge it there: about five minutes later it tells the agent to
carry on with the new column's step. The same holds for Resume on the card itself.

With **Automatically switch accounts at the usage limit** on and other accounts in your list, an
agent that reaches its account's usage limit continues on the next one with room. With none free it
waits, and the workflow neither checks nor nudges it until an account has room.

The idle timeout can pause an agent while its workflow runs, and the card then reads Paused. Opening
the task brings it back, and so does Resume on its card. Pausing and resuming the whole workflow does
too, but that interrupts every agent in the middle of its turn. While the workflow is paused, opening
the task leaves it paused.
