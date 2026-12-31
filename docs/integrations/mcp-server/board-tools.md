---
type: Reference
title: Board tools
description: "A project's boards over MCP: which board a tool acts on when a project has several, creating and duplicating a board (into another project too), renaming, reordering and deleting one, and the user's yes a delete needs."
tags: [mcp, boards, projects]
sources:
  - resource: src/main/agent/mcp-http/board-tools.ts
  - resource: src/main/agent/commands/board-resolver.ts
  - resource: src/main/project-boards/project-board-service.ts
  - resource: src/main/project-boards/project-board-delete.ts
  - resource: src/main/agent/mcp-http/owner-deed.ts
  - resource: src/main/running-work-approval/owner-approval.ts
---
# Board tools

A project holds one or more boards. Each has its own columns, column settings and automations. The
backlog, labels, prompts and Board Profile names belong to the project. Groups in the left panel
hold projects ([Group tools](group-tools.md)).

These tools call the same service as the left panel. An agent's change never moves the user to
another board. A paired phone cannot call them.

## Which board a tool acts on

The task, column, automation, promote and search tools take an optional `board`, a name in any
case or an id. In a project with one board it is never needed. With several:

- A task's own agent that names no `project` acts on the board its task is on.
- Any other create or column change without `board` is refused. The refusal changes nothing, lists
  the boards, and tells the agent to pass one or ask the user. The board on screen is never assumed.
- A read covers every board and names the board of each result. `board` narrows it.
- A call about an existing task finds the board from the task, so `next`, Done and column names mean
  that board's.
- A board found only in another project is refused with the `project` and `board` to pass.

## kangentic_create_board

Add a board. A new one has To Do and Done. With `sourceBoard` or `sourceProject` it is a copy: the columns,
their settings and automations, and no tasks.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `name` | string | Yes | Must differ from the project's other boards, ignoring case. |
| `sourceBoard` | string | No | Name or id of the board to duplicate. |
| `sourceProject` | string | No | The project that board is in. Omit for the same project. |
| `project` | string | No | The project that gets the board. Omit to target the active project. |

A project's only board has no name until it gets a second one. It is then called Default, and the
reply says so.

A copy into another project takes the team's values from `kangentic.json`. The reply lists what it
left out, such as columns and values kept only in `kangentic.local.json` and Board Profile settings,
and what to check there, such as a script an automation runs.

## kangentic_update_board

Rename a board, or move it among its project's boards.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `board` | string | Yes | Name or id of the board. |
| `name` | string | No | New name. |
| `position` | number | No | New place, 1 for the first. Pass `name`, `position` or both. |
| `project` | string | No | Omit to target the active project. |

## kangentic_delete_board

Delete a board with its columns and every task on it, Done ones included. The backlog stays.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `board` | string | Yes | Name or id of the board. |
| `project` | string | No | Omit to target the active project. |

Refused for the project's only board, while an agent works on one of its tasks, and while an
unfinished workflow has tasks on it or, before it starts, plans one there.

**The user's yes.** The first call changes nothing and returns the question to ask, with the
board, the project and the number of tasks. After the user answers, the agent makes the same call
again. Kangentic reads the answer from the conversation, never from a parameter:

- The question the user saw has to say it deletes this board, and show the quoted names whole. A yes
  about "Bugfix" does not delete "Bug", and a yes about a board does not delete its project.
- In a question box, the box's own text has to say it. Words above the box do not count.
- Only a plain yes counts, such as "yes, go ahead". A condition ("yes, but keep #12"), a question or
  a change of mind makes the agent ask again.
- It is never one question with another delete, or with a reset of running tasks.
- A yes covers the tasks that were on the board when it was asked. If they change, the agent has to
  ask again.
- A session whose conversation Kangentic cannot read, or an agent in a turn the user did not start,
  is refused and told the user can delete the board in the left panel.
