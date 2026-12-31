---
type: Reference
title: Project tools
description: How the optional project parameter routes any MCP tool call to another registered project, the response prefix that confirms where a call landed and its exceptions, kangentic_list_projects, kangentic_register_project (an existing git folder, local or on the caller's SSH host, its kangentic.json applied at registration, the base branch it picks), kangentic_update_project (name, group and place in the left panel), kangentic_delete_project (after the user's yes, and what refuses it), and kangentic_move_task_to_project (a started task needs the user's yes, rolled back if an attachment fails to copy).
tags: [mcp, projects, routing]
sources:
  - resource: src/main/agent/mcp-http/project-tools.ts
  - resource: src/main/agent/mcp-http/project-resolver.ts
  - resource: src/main/agent/mcp-http/delete-project.ts
  - resource: src/main/agent/mcp-http/register-project.ts
  - resource: src/main/agent/mcp-http/left-panel-order.ts
  - resource: src/main/agent/mcp-http/task-tools.ts
    title: kangentic_move_task_to_project registration
---
# Project tools

## Cross-Project Calls

Every Kangentic MCP tool accepts an optional `project` parameter, with two deliberate exceptions: `kangentic_get_current_task` (it resolves the project from the caller's own worktree) and the whole `kangentic_browser_*` family (see [Browser automation tool surface](browser-panes.md#browser-automation-tool-surface-kangentic_browser_): no argument names another project, and driving is confined to the connection's own, with `kangentic_browser_close_pane`'s `includeOtherProjects` the one opt-in that reaches beyond it). Use it to route a tool call at a *different* Kangentic project than the one the MCP client is bound to - no need to switch projects in the UI or reconfigure MCP.

| Parameter | Type | Description |
|-----------|------|-------------|
| `project` | string | Project name (case-insensitive exact) or project UUID. Omit to target the active project. |

When `project` is set the tool response is prefixed with `[Project: <name> (<shortId>)]` so the caller can confirm where the action landed. `kangentic_create_task` always emits this prefix, including when it falls back to the active project, so a misrouted create is visible up front. Column resolution, `baseBranch` / `branchName` / `useWorktree`, auto-spawn side effects, and session lookups all apply against the *target* project.

`kangentic_get_current_task` is intentionally excluded: it resolves the agent's own CWD/branch, so cross-project lookup makes no sense there.

`kangentic_move_task_to_project` is also excluded from the `[Project: ...]` prefix: it resolves two projects at once (source via `project`, destination via `targetProject`) rather than routing a single call through one target, so its response message already states the source and destination context directly (e.g. "was #7 ... now #12 in the To Do column").

A project can hold several boards, so "the X board" may name a project or a board. A selector that names a board is refused with the `project` and `board` to pass, and one that names a group is refused with the group's projects. [Board tools](board-tools.md) says how a tool picks the board.

Use `kangentic_list_projects` (below) to discover valid selectors, and `kangentic_register_project` to add a folder as a new project.

### kangentic_list_projects

List every Kangentic project registered on this machine. Use the returned name or id as the `project` argument on any other `kangentic_*` tool.

No parameters. Returns each project's `name`, `id`, `path`, `lastOpened` timestamp, and an `isActive` flag marking the project the MCP client is bound to. It also names the group a project is in, its boards when it has several, and every group in the left panel's order. A project on an SSH host shows its path on that host and the host's id, and `structuredContent` adds `location` and `shellFolder`, this computer's folder for it.

### kangentic_register_project

Register an existing git repository folder as a new project, so an agent that just set up a repository can move tasks onto its board without asking the user to add it. The tool runs at once, with no confirmation. It never opens the project or changes the board the user is on. The project appears in the sidebar, and the user removes it there if it was not wanted.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `path` | string | Yes | Absolute path of the repository folder. For a project on an SSH host, a path on that host (`/` or `~/`). |
| `name` | string | No | Project name. Defaults to the folder's name. |
| `baseBranch` | string | No | The branch new task worktrees start from. |
| `host` | string | No | SSH host id or name. Omit it and the folder is looked for where the calling agent works. |
| `group` | string | No | Name or id of the left panel group to put it in. An unknown group is refused before anything is registered. |

**Where the folder is.** An agent in a local project registers a folder on this computer. An agent in a project on an SSH host registers a folder on that host, as a remote project on the same host: Kangentic copies no code between this computer and a host, so a repository the agent made there stays there. `host` sends the path to the host it names from any project.

**What it refuses.** Each refusal names the fix, so the agent can call again.

- An empty `name`, and a `baseBranch` that is not a plain branch name (empty, a leading dash, `..`,
  whitespace or ref syntax).
- A relative path, a path that does not exist, and a file. On Windows, a path with no drive letter
  (`/home/dev/repo`, Git Bash's `/c/repo`), which Windows would read as a folder on the current drive.
- A folder with no name to use as the project name (a drive root), when `name` is not passed.
- A folder that is not a git repository. The tool never runs `git init`.
- A Kangentic task worktree.
- A folder already registered. Paths are compared case-insensitively on Windows. The refusal names the existing project's name and id, which work as `project` right away.
- A name another project has, ignoring case, because a project selector would then match two projects. Hidden projects count, since their host may come back. Pass `name`.
- On this computer, a folder that will not take `.kangentic/`, and the stand-in folder of a hidden remote project, as the Add project flow refuses them.
- On a host, an unknown or removed host, a path outside the host's home, and a host that cannot answer.

**The board.** When the folder has a `kangentic.json`, it is applied to the new board at registration, not at the first open. Its columns keep the file's ids, its automations apply, and the seeded default columns are removed. Applying it at the first open instead would hide, as ghost columns, the seeded columns that tasks moved in before then. The file is not rewritten. Without the file the board gets the default columns. The reply says which. A file that cannot be read is a warning, and the project is still registered.

For a project on a host, the host's `kangentic.json` is read once and applied the same way. After that the board keeps that file in step on the host, like a local project's file in its folder ([SSH remote projects](../../platforms/ssh-remote.md)). `kangentic.local.json` is not read from the host: personal overrides stay in the shell folder on this computer.

A `kangentic.json` copied from another project brings that project's column ids. Column ids are rows in each project's own database, and a task moved between the two projects is placed by the target project's database, so two projects holding the same ids do not collide. The file's `_modifiedBy` is informational. Kangentic does not compare it when it decides whether the file changed, and registration never writes `kangentic.json`, so `_modifiedBy` changes at the first board edit. The one file registration may write there is `kangentic.local.json`, for a base branch override (below).

**The base branch.** The tool picks, in this order: `baseBranch`, the `defaultBaseBranch` in `kangentic.json`, the checked-out branch, then `main`. It saves the choice to the project's settings, replacing the base branch a new project otherwise copies from the last project opened. When `baseBranch` differs from the one in `kangentic.json`, it is written to `kangentic.local.json`, which git ignores, because the team file outranks the project's settings. The committed file is left as it is. A project on a host writes that override in the shell folder here, not on the host. A branch the repository does not have yet, locally or on a remote, is a warning.

**The reply.** The text gives the project's name and id, says it is routable now as `project`, names the board's source and columns, and gives the base branch and where it came from, then any warnings. `structuredContent` carries the same facts, `board` (source, columns, warnings) and `baseBranch` among them, with `path` and its `location` (`local` or `host`), and for a project on a host its `shellFolder` and `hostId`. On this computer the tool also keeps `.kangentic/`, `kangentic.local.json` and `.claude/settings.local.json` out of git before anything is written there, through `.kangentic/.gitignore` and the clone's own `.git/info/exclude`, never the tracked `.gitignore`. Then it writes the MCP config for the folder.

The new project routes on the very next call, because every request reads the project list again. The "Registered projects" list in the server instructions is fixed for a client session, so it shows the project only after the MCP client reconnects. `kangentic_list_projects` shows it at once.

### kangentic_update_project

Rename a project, change its group, or move it in the left panel. The folder, the repository and the boards do not change. Every part is checked before the first write, so a refusal changes nothing. A call with no `name`, `group` or `position` is refused.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `project` | string | No | Project name or UUID. Omit to target the active project. |
| `name` | string | No | New name. Refused when another project has it, ignoring case and counting hidden projects. |
| `group` | string or null | No | Name or id of the group to put it in. `null` takes it out of its group. |
| `position` | number | No | Place among the projects of its group, or among the ungrouped ones, 1 for the first. |

### kangentic_delete_project

Delete a project from Kangentic, with its boards, tasks, backlog, attachments and worktrees. The repository and its branches stay, and so does a `kangentic.json` that git tracks. For a project on an SSH host nothing on the host is touched, so its worktrees stay there too.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `project` | string | Yes | Project name or UUID. It has no default. |

It needs the user's yes, read the same way as for [kangentic_delete_board](board-tools.md#kangentic_delete_board). The question gives the project's name and path, and how many boards, tasks, backlog items and worktrees it has. The path has to be in the question the user saw, since two projects can share a name.

**What it refuses.** Every check runs before the question and again after the yes, and a check that cannot be answered refuses. The user can still delete the project in the left panel, which has none of these checks.

- The project the calling agent works in, and the project open in Kangentic.
- A folder another Kangentic install owns.
- A project where an agent, a Command Terminal or a shell is running or starting.
- A project an unfinished workflow uses. The workflow can be the project's own, or one in another project that has a task here or, before it starts, plans one here.
- A worktree with uncommitted files, with commits on no branch, or that cannot be read. Worktrees no task names count too, such as one an agent made by hand and one the [orphan sweep](../../architecture/worktrees/worktree-lifecycle.md) set aside. When the project's folder is missing, its worktrees count as unread. Files git ignores do not count.

When another program holds a file in `.kangentic/`, the project is deleted and the reply names the folder that stayed.

### kangentic_move_task_to_project

Move a task to a different project. It becomes a new task there, with a new ID and number, and the old one is deleted. To move a task between boards or columns of one project, use [kangentic_move_task](task-tools.md#kangentic_move_task), which keeps the task, its worktree and its conversation. A same-project call is rejected with a pointer to it.

Title, description, labels, priority, creation time, attachments, links, and whether its column automations are disabled go with it. It lands in the target board's To Do column by default. Landing in an `auto_spawn`-enabled `column` spawns an agent there, the same as `kangentic_create_task`.

**A started task needs the user's yes.** An agent, a conversation and a worktree belong to the project they were made in, so they do not go along, as with a delete. For a task that has any of them, the first call changes nothing and returns the question to ask, naming the live agent, the commits not on the base branch and the uncommitted files. The answer is read as for [kangentic_delete_board](board-tools.md#kangentic_delete_board). When the task does more work before the yes is used, the agent has to ask again. A task that was never started moves at once.

**What it refuses.** A Done task, the task the calling agent works on, and a task still in a workflow, naming [kangentic_remove_from_workflow](workflow-tools.md#kangentic_remove_from_workflow) as the way out. A task whose workflow was deleted is not in one, so it moves. It also refuses a task that has local artifacts, because they stay in this project's folder under this task's ID.

The new task and its attachments are made first and the old one is deleted last. If any attachment fails to copy, the new task is removed again and the old one keeps its agent and worktree. Afterwards the old task's session records and their session folders are removed with it.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `taskId` | string | Yes | Task ID (numeric display ID or full UUID) in the source project |
| `targetProject` | string | Yes | Destination project name (case-insensitive) or UUID. Must differ from the source project. |
| `column` | string | No | Target column on the destination board (case-insensitive). Defaults to the destination board's To Do column. The destination's done-role column is refused, the same way [kangentic_create_task](task-tools.md#kangentic_create_task) refuses it. |
| `board` | string | No | Name or id of the destination board. Needed when the target project has several. |
| `project` | string | No | Source project name (case-insensitive) or UUID - not the destination. Omit to target the active project. |
