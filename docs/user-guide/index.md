# User guide

## Getting started

* [Product overview](overview.md) - What Kangentic is and is not, the problem it solves, each feature in a paragraph (multi-agent handoff, backlog import, search palette, worktrees, session persistence, themes), the six-step board workflow, the tech stack and the target audience.
* [Installation](installation.md) - Installing Kangentic with npx kangentic, Homebrew, winget or a native installer (NSIS, DMG, deb, rpm), prerequisites, the Intel Mac Knowledge Graph gap, SmartScreen, the Windows install-folder icacls grant for a launch that closes at once, macOS Gatekeeper, uninstalling, and --data-dir or KANGENTIC_DATA_DIR.
* [Board basics](board-basics.md) - First launch and the welcome screen, the seven default columns, the Quick Find search palette (Ctrl+Shift+F, #42 ticket search) and filter popover, kangentic.json team sharing, the app rail, the project sidebar with its groups and boards, announcements, the status bar and the npx kangentic CLI.

## Working with tasks

* [Tasks](tasks.md) - The task lifecycle: the New Task dialog (Column Settings or Agent Override, Board Profiles, model and effort pins, pasted images), what spawning, moving between active columns, Done and Return to To Do each do to the session and worktree, the card context menu, and the completed task view.
* [Task detail and terminal panel](task-detail.md) - The bottom terminal panel (session tabs and indicators, Activity tab, image paste, file drop), the task detail dialog's header pills, kebab menu and Close on Outside Click, the Changes panel (the Pull request section and Send to agent, staging, comments on lines, History graph, scopes, image diffs, per-file windows), the Browser pane, the Shell pane, the Artifacts view, and a completed task's Summary, Changes, Conversation and Usage tabs.
* [Artifacts](artifacts.md) - The Artifacts view from a first canvas to a published one: opening it, starting a canvas or bringing in a link or a file, looking around, leaving notes with Draw and Select, Edit, the Design agent and its design guide, versions and the Timeline, Copy image, Publish, the view in a window of its own, and what to do when a send, a copy or a publish fails.
* [Backlog](backlog.md) - The backlog staging view: creating and editing items, labels and the priority scale, filtering, bulk Move to Board, drag reorder, and Import, which pulls GitHub Issues, GitHub Projects, Azure DevOps, Asana, Jira, Linear, Trello and GitLab items, Bitbucket pull requests, Obsidian notes and checklist items, and a project script, with incremental sync and duplicate detection.

## Automating the board

* [Columns and automations](columns-and-automations.md) - Editing a column in the Column Manager (agent, model, effort and permission overrides, Plan approval, After Plan Mode, Isolated session) and its automations: the five types, the enter, turn end and exit triggers, Condition and Frequency, Run again, Pause automations per task, and the built-in Send first message row.
* [Workflows](workflows.md) - How linked tasks run on their own: the Workflows page on the app rail (Mod+Shift+L), its list of every project's workflows, the canvas and inspector, the workflow agent pane, planning and Start, blockers and per-task routes, Plan approval, how a task moves on, working one task by hand, card strips and links, why running workflow cards are locked, and what Pause and Resume do.

## Agents and sessions

* [Sessions and worktrees](sessions-and-worktrees.md) - Where an agent runs and how its session survives: per-task git worktrees versus the project folder, branch naming and base branch order, the FIFO session queue, resume after restart and user-paused sessions, and pausing idle agents after an idle timer.
* [Command Terminal](command-terminal.md) - The Command Terminal panel (Ctrl+Shift+P): opening, hiding versus stopping, up to four tiled terminals per project, expand and swap, resuming earlier conversations, its own window, the branch picker, each terminal's Browser and shell panes, why a terminal ends with its agent, phone-started terminals, and what survives a project switch.
* [Agent Monitor and usage stats](agent-monitor.md) - The Agent Monitor (Mod+Shift+M) that watches every agent across all projects, with card, table and list layouts, grouping, filters, live output peek and in-place task detail, plus the Usage Stats dashboard (Mod+Shift+U) with cost and token metrics, ranges and background calls.
* [Conversation memory and Knowledge Graph](knowledge-graph.md) - The on-device conversation index (keyword and semantic search, the conversation viewer with column tabs) and the Knowledge Graph map (Mod+Shift+A): flying the 3D map, colour modes, filters, asking questions, Index card sources, task summaries, and source code indexing.

## Settings and help

* [Settings](settings.md) - Every Settings tab in the unified panel: project tabs (General with Move project, Theme, Agent, Git worktree and PR settings, Browser, Shortcuts, Prompts) and shared tabs (Accounts, Board, Task, Changes, Terminal, Behavior, Performance, Hotkeys, Notifications, Language, Workflows, Dictation, Knowledge Graph, MCP Server, Browser automation, Artifacts, Mobile Devices, SSH, Privacy, Developer).
* [Keyboard shortcuts](keyboard-shortcuts.md) - Every default shortcut by area (general toggles, terminal and project cycling, task detail, description editor, window snapping and dragging, terminal copy and paste), which ones are rebindable in Settings > Hotkeys, and which are fixed.
* [Troubleshooting](troubleshooting.md) - The window vanishing with no crash dialog when the Chromium graphics process fails: Kangentic turns off Graphics acceleration, and gpu-process-gone crash records say what happened.
