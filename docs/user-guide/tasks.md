---
type: Guide
title: Tasks
description: "The task lifecycle: the New Task dialog (Column Settings or Agent Override, Board Profiles, model and effort pins, pasted images), what spawning, moving between active columns, Done and Return to To Do each do to the session and worktree, the card context menu, and the completed task view."
tags: [tasks, lifecycle, profiles, done]
sources:
  - resource: src/renderer/components/dialogs/NewTaskDialog.tsx
  - resource: src/renderer/components/board/TaskContextMenu.tsx
  - resource: src/renderer/components/dialogs/task-detail/completed/
---
# Tasks

## Create a Task

Click the **+** button on any column header, or **New Task** in the backlog toolbar. Enter a title and optional description. A **Name from prompt** button beside the title suggests one from the description, and a task still carrying a placeholder title such as `fix` is renamed for you the first time its agent stops for you after its first 30 seconds, with a Task renamed toast. Both work only when an Automation agent is set up in Settings > Workflows. You can set a priority level (the Priority list shows each level's meter beside its name), add labels, and attach files (images, documents, or any file type) by pasting from the clipboard or dragging files onto the dialog. Attachments are included in the agent's prompt.

Pasted screenshots are capped at a 2000px long edge, which bounds a multi-monitor grab without costing the detail an agent needs to read small text. Oversized pastes are re-encoded as WebP, stepping quality down until each image lands under a ~1.5MB target, so a large grab is not rejected by the API. Small pastes (under 500KB), GIFs, SVGs, and PNGs already inside the cap are attached as-is.

In the description field, type `@` to trigger file autocomplete. A dropdown lists files and directories from the project root, which you can navigate with arrow keys and select with Enter to insert the path.

### How this task runs: Column Settings or Agent Override

At the bottom of the New Task dialog (and the task detail edit form for an existing task) is a
single either/or choice. The two options are mutually exclusive - picking one clears the other -
because one varies settings per column while the other pins them for the task's whole life.

| Option | Behavior |
|--------|----------|
| **Column Settings** | Each column applies its own settings as the task moves. A **Profile** dropdown picks *which* set: **Default** (the board as configured) or a named Board Profile. |
| **Agent Override** | Pinned for the whole task, ignoring column settings. |

**Board Profiles** are the answer to "I want Opus xhigh for Planning but Sonnet high for Merge."
A profile is a named alternate set of per-column settings, so a heavy task and a light task can
ride the same board at different tiers without either user changing the shared column config.
Profiles are created and edited in the **Column Manager**, where selecting one
switches the column editors to that profile's values; column structure (which columns exist, their
names and order) is shared across all profiles and is locked while a profile is selected. So are
automations: a column's list is the same under every profile, and the list is read-only while one
is selected. Profiles are saved to `kangentic.json`, so they reach teammates through git.

The pencil button beside the Profile dropdown opens the Column Manager, which is the only place profiles
are authored - so creating your first one and retuning an existing one are the same trip. Until a
board has any, the dropdown shows **Default**, disabled: the concept stays visible without adding a
second creation path to keep in sync.

Choosing **Agent Override** reveals the per-task pins:

| Field | Description |
|-------|-------------|
| **Agent** | Pick a specific agent CLI (Claude, Codex, etc.) for this task. Defaults to the destination column's agent override, then the project default. Locked (shown disabled, on the one agent it has) when only one agent is detected on the machine. The pencil beside it opens Settings > Agent, where all four of these fields get their project defaults. |
| **Model** | Adapter-specific model identifier (e.g. `opus`, `sonnet`, `claude-opus-4-8`). When the agent offers floating aliases, the dropdown leads with a **Latest** group (Opus, Fable, Sonnet, Haiku for Claude), each with the version it runs today beside it. Pick one and the task follows each new release. The versions those aliases run, older generations, and dated pins sit in one collapsed **Specific versions** section, grouped by model with the newest first and a dated pin right after its generation. A current version with no alias stays in the main list. Without aliases, only older generations and dated pins are collapsed, under **Older versions**. For Claude, the list comes from scanning past session transcripts and from the CLI's own model list, read through its `initialize` handshake (or, when that fails, a hidden `/model` picker probe), so newly shipped models surface without first being used in a session. |
| **Effort** | Adapter-specific reasoning tier (Claude: `low`, `medium`, `high`, `xhigh`, `max`). Only shown when the agent reports effort levels. |
| **Permission** | Permission mode for this task. A column that forces Plan mode still wins while the task is in that column - that is a safety guarantee, not an ordinary default. |

A per-task pin **stays with the task across column moves** - column settings are ignored once a task
carries its own override. Changing the Agent resets Model + Effort because the previous picks were
valid for the previous agent's capability matrix.

You can also choose Agent Override and pick nothing at all. Each field then shows, in the muted
placeholder weight, the value it resolves to today, and keeps resolving live while the task sits in
To Do. The moment it leaves To Do for a spawn column - or spawns for the first time ever, whichever
comes first - all four lock to the values the dialog was showing. That is the point of the branch:
"whatever this task would run right now, pin exactly that." Because it stores no pins, the choice
itself is what is saved, so the branch is still selected when you reopen the task. Moving a pinned
task back to To Do does not erase the pins it already carries, but it does re-arm the lock: clear a
field there and the next move out pins it again to whatever the dialog was showing at that point.

Agents can read and edit Board Profiles too, including across projects, which is the practical way
to keep them in sync as models change ("update every profile's Opus 4.8 to Opus 5", "copy this
board's Heavy profile into project X"). See
[Board Profiles](../integrations/mcp-server/profile-tools.md#board-profiles).

Before the first spawn, the task detail dialog also shows a slim **pre-spawn context bar** with the same Model and Effort pills. Set them there to avoid the spawn -> cancel -> restart loop: the picker writes the override to the DB, and `prepare-spawn` picks it up on the next agent launch.

The Model popover on both bars leads with the same **Latest** group when the agent offers aliases, then a collapsed **Specific versions** section.

When an agent is already running, the same Model / Effort pills appear in the live context bar below the terminal. Picking a value there restarts the session: Kangentic suspends it and resumes it with the new `--model` or `--effort` launch flag, so the change interrupts the turn in progress. The Command Terminal's context bar is the exception and switches live. For Ollama a model change there clears the chat's history, because `/load` starts the new model with no messages (see [Ollama](../integrations/agents/ollama.md#command-terminal-live-swap)).

## Spawn an Agent

Drag a task from To Do to any active column (Planning, Executing, etc.). Kangentic will:

1. Create a git worktree for the task (if worktrees are enabled). Otherwise the agent runs in the project folder, and the task detail says so - see [Worktrees](sessions-and-worktrees.md#worktrees)
2. Spawn an agent CLI session that opens on the column's first message, by default the task title and description
3. The task card shows a spinner while the agent is thinking

A move out of To Do is the only kind of move that sends the column's first message. So does
creating or promoting a task straight into the column. It is the built-in **Send first message**
row at the top of the column's On task enter automations (see
[Columns and automations](columns-and-automations.md#the-first-message)). By default it sends the
task itself: the title, description, and any attachment paths become the opening prompt
(`{{task_xml}}{{workflow_xml}}{{attachments}}`, where `{{workflow_xml}}` is empty outside a
workflow). Reword it and the reworded text opens the agent instead, such as
`/opsx-apply {{title}}`. Give it a Condition and a task it does not match opens on the column's
own first matching message instead. A move between two active columns resumes the same conversation - the
first message is not sent again, and the destination column's **Send message to agent**
automation, if it has one, is the only new instruction the agent receives. Moving a task back to
To Do kills its session, so moving it out again starts a fresh conversation and sends the first
message once more.

## Monitor Progress

- **Terminal panel** at the bottom shows the active session's terminal output
- **Activity tab** shows structured events (tool calls, idle state) instead of raw terminal output
- **Context bar** below the terminal shows session metadata (shell, model, cost, tokens, context usage). Each element is configurable.
- **Priority** is a bare level meter in the card's title row, after `#N` and before the browser globe (one bar per level above None, all the same height, lit up to the task's level; hover for its name). The bottom entry of the priority scale ("None" unless renamed) shows nothing. Hover the title to read it whole when the card cuts it short
- **Labels** sit on their own row under the preview, wrapping to a second line when they do not fit. Settings > Task > Priority and Labels hide either one on cards
- The Done list, a Workflows card and an Agent Monitor card draw both the same way. The task detail keeps both on one row under the description, priority first, and the backlog table keeps the meter inside a tinted pill
- **Task card status** - each card shows a contextual status bar at the bottom:
  - A spinning indicator and model name with context percentage when the agent is actively working
  - An amber mark when the agent is waiting on you, shaped by why: an envelope when it finished its turn, a pennant when it finished and the board has stopped until you act (a stalled workflow task wears it with no agent running, too), a speech bubble when it asked you a question (or did not say what it waits for), and a quartered shield when it wants a tool or a plan approved. Hover it for how long ("Asking you a question for 2m"); the pennant has no tip, so open the task to read why. The sidebar keeps one amber count for all four
  - "Starting agent..." or "Resuming agent..." during session startup
  - An agent whose CLI streams no live telemetry shows its adapter's own label in place of that spinner (for example "Telemetry: TUI only"; see `liveTelemetryUnsupported` in [Optional adapter properties](../integrations/agents/optional-properties.md))
  - "Next in line..." or "2 tasks ahead..." with a clock when waiting for a slot. The tip says what it waits for: its column's [one agent at a time](columns-and-automations.md#running-one-agent-at-a-time), or a free agent slot under Max concurrent sessions
  - "Paused" for a pause that waits for Resume, and "Paused while idle" when the idle timeout paused it. Opening an idle-paused task usually resumes it, and so does moving it into a column that starts agents. When opening does not (a restart restored its window, or the resume was skipped), a line under the task window's Resume session button says a held pause stays paused until resumed, or that the idle timeout paused it
  - "Didn't start" when an agent never reported that it started, its terminal could not start, or an SSH host refused the start because a terminal of the task is still running there (Kangentic waits for that terminal to end and tries once more), in a warning color, with the reason in the hover tip. Kangentic retries a launch that never started once on its own. If the retry fails too, or the agent says it is signed out or misconfigured, the task stays paused and raises an "Agent didn't start" notice with the error, and Resume tries the launch again
  - "Worktree missing" or "Folder missing" when the folder the agent starts in is gone. Nothing starts anywhere else. Resume makes a worktree again from its branch
  - "Worktree taken" on a project reached over SSH, when the folder on that host is not this task's, most often because another Kangentic installation's task uses it. No agent starts there. Resume says what to do. Moving the task to To Do gives it a new folder at its next start, and ends its conversation
  - A pull request pill once the task has a linked PR: a glyph, its number, then a state icon and a one-word state when the word fits, in the state's tint (green ready or open, sky with a still clock while checks are queued or running, amber blocked by a review, red with the same X for a failed check or a conflict, grey draft or closed, purple merged). Its tooltip names the state in full. The Changes panel draws no pill: its Pull request section opens the PR and says the state in a tooltip. See [PR connector model](../integrations/pull-requests/connector-model.md#merge-readiness) for what each value promises and which settings change it
- **Shimmer overlay** - when a session is starting or resuming (e.g., after a column move that runs the destination's automations), a shimmer loading overlay appears over the terminal. It shows a context-aware label such as the running automation's name, "Resuming agent...", or "Starting agent...". Terminal output is suppressed behind the overlay until the session is ready.

## Artifacts

A task keeps links to what it is built from and what it produces: a Figma file, a requirements
document, a diagram, a page an agent published. They show as a chip on the card, in the Artifacts
view that the task window's header button opens, and as a count on a completed task's strip. On the
card the chip comes after the issue and before the PR. Two pills split the row in halves, and with
all three the PR takes a second row. A name that fits is centered, and a longer one is cut at the
right edge.

Pages and canvases an agent saves with `kangentic_artifact_save` are not links. They are local
artifacts, kept in the project and counted on the same chip. [Artifacts](artifacts.md) is the guide
to viewing, marking up and publishing them.

The chip shows the first artifact's name, with a chevron when there are more. A link on the card
always opens in your default browser, whatever **Click opens links in** says. With one page or
canvas, a click opens the task's window on the [Artifacts view](artifacts.md).
With more, a click opens a menu of them, newest first, each with its latest version and age, and a
share icon on one you published. A link row opens the link, a page or canvas row opens it in the
view, and **Edit artifacts** opens the view.
In the view, a click on a link shows
a copy of its page, and Ctrl click (Cmd on macOS) opens it in your default browser.

Links get onto a task three ways:

- **You add them.** Open the task's edit form, click **Add artifact** under the Branch and Pull
  request row, and paste a link. Each artifact is a row there: its name over its link, a pencil that
  renames it in place and a remove button. When a task's links were published from two agent
  accounts, this form also names each link's account and when it was published, and the newer copy
  of a page comes first.
- **An agent adds them**, with the `kangentic_update_task` tool, when you ask it to or when it has
  one to share.
- **Kangentic finds them.** A recognised link in the task's description, a page the agent
  publishes, and a design or diagram link in the agent's messages are added for you. Documents the
  agent only mentions are left out, so the list does not fill with every doc it cites. A link you
  remove is not found again.

Every agent that works the task receives its artifacts in its opening message. The platforms
Kangentic recognises, and what is detected from where, are listed in
[Artifacts](../integrations/artifacts.md). Any other link still works: it shows a link icon and its
site.

## Move Between Active Columns

Dragging between active columns (e.g., Executing to Code Review) keeps the session alive. If the target column has a **Send message to agent** automation (e.g., `/code-review`), it is typed straight into the running agent as keystrokes - no suspend, no restart. A suspend and respawn happens only when the move needs one for its own reasons (the destination changes the model or effort); in that case the message rides along as the resume prompt instead. An agent whose resume takes no prompt gets it typed in once it is back. The source column's exit automations run first, while its session is still attached, and the destination's remaining enter automations run after the move lands.

While you drag a card into another column, the cards there part at the slot it would take, and a dimmed copy of the card holds that slot. Releasing the card places it at that slot. A card dragged out of Done onto a column is restored to the same slot. A column that runs [one agent at a time](columns-and-automations.md#running-one-agent-at-a-time) keeps its running card on top and its paused cards at the bottom, so the gap opens between them.

The agent keeps its conversation across these moves; the message is the only new input it sees. A new project has no messages configured, so by default these moves simply carry the session along.

Each column chooses WHEN its message arrives via **Message timing**: `immediate` sends it on arrival (the agent queues it if mid-turn), while `deferred` holds it until the current turn genuinely finishes.

A message for a column that runs no agent is held until the task's next agent starts, and it is dropped if the task moves to Done. A move to To Do clears what is held.

**From the keyboard.** Tab to a card, press Space to pick it up, move it with the arrow keys, and press Space again to drop it; Escape puts it back. The pickup only arms from a Tab-placed focus: a card you clicked or dragged with the mouse stays put on Space and Enter, and a picked-up card is released the moment you click anywhere or focus lands in a terminal. The same keys reorder columns (from the grip in the column header), backlog rows, Column Manager rows, priorities, and shortcuts.

## Complete a Task

Drag to Done. The worktree directory is moved aside at once and its files are deleted in the background to reclaim disk, never while another task's setup script runs. The session is suspended (not destroyed), the task is archived, and the conversation ID is preserved. The branch is kept. A clean move happens silently; a confirmation dialog appears when the worktree has uncommitted files, which are lost, or, with **git.autoCleanup** on (the default), when the branch has commits on no remote, which stay on it. A branch whose changes are already in its base, such as a squash-merged one, has no such commits. If you later unarchive the task and drag it to an active column, Kangentic recreates the worktree and the agent resumes with full conversation context. The task's local artifacts stay with it, unless [Settings > Artifacts](settings.md#artifacts) > When moved to Done is Delete, which removes them on the move.

Anything the task's agent left running in its folder, such as a dev server it started in the background, is stopped before the worktree is removed. When that happens a toast gives the counts, and a click on it lists each process with a **Stop** button for any that kept running: a window the agent opened, a tmux server, or a tool other work also uses (another task, or a command running in one of your terminals). A process that exits on its own after that reads **Ended** in the list, and the toast closes once nothing it named is still running. The same happens when a task returns to To Do or is deleted. Turn it off with [Stop Leftover Processes](settings.md#behavior-settings); the toast then lists what kept running and stops nothing.

Clicking a completed task opens the [completed task view](task-detail.md#completed-task-view): its timing, active and waiting time, changes and cost, and its Summary, Changes, Conversation, Usage and Description tabs.

## Task Card Context Menu

Right-click any task card on the board to open a context menu with:
- **Copy Task ID** - copies the display ID (e.g., `#42`) to clipboard
- **Edit** - opens the task detail dialog in edit mode
- **Show changes** - the task's diff, when it has a worktree
- **Pause session** / **Resume session** - on any task with a running, queued, or paused session
  outside To Do. It does what the task window's header toggle does, with no window to open. A
  paused task in Done or an archived one keeps a disabled Resume row, with the reason as its
  tooltip; the header shows no toggle for it
- **Pause automations** / **Resume automations** - on any task, whatever its column or state (an
  archived task's menu does not offer it): holds the task out of every column's automations (see
  [Automations](columns-and-automations.md#automations)). A running or paused workflow's task does
  not offer it: to stop work there, pause the workflow (see [Workflows](workflows.md#workflows))
- **Open workflow** - on a task in a workflow (see [Workflows](workflows.md#workflows))
- **New workflow** - on a To Do task in no workflow: a new workflow with this task as its brief
- **Move to** - submenu listing the board's other columns as move targets. When the project has several boards, each other one is listed below with its own columns
- **Backlog** - send the task back to the backlog (cleans up session and worktree, and removes its local artifacts)
- **Archive** - move the task to Done and archive it
- **Delete** - permanently delete the task, session, worktree and local artifacts

The last group holds only the actions that take a task off the active board. Everything else that
acts on the task sits above the bottom divider, and Move to has its own section between the two
groups. On a task in a running workflow that is working or waiting in To Do, Move to, Backlog and
Archive stay in the menu, disabled, with the reason as their tooltip. A task in Done keeps Move to: it reopens the task and pauses the workflow.

An archived card, in the Done column or the Completed Tasks list, has a shorter menu: its task
ID, Open, View conversation, Show changes, Restore to (each column it can go back to), and
Delete, which asks first. View conversation and Show changes open the task's window on its
Conversation or Changes tab, on every archived task, since both read the task's record and git
rather than its worktree.

## Return to To Do

Drag to To Do to reset the task to "not started": the session is killed and its history wiped, what its agent left running is stopped (see [Complete a Task](#complete-a-task)), and the worktree is removed (the branch too, when **git.autoCleanup** is on). A task that did its own work also drops its PR link, so the next run links its own PR. A PR link you typed onto a task that never started stays. When the reset would destroy pending changes, a confirmation dialog warns that the worktree and session history will be lost before anything happens. Its local artifacts stay. If you drag back to an active column, a fresh session starts in a fresh worktree.
