---
type: Reference
title: Workflow agent
description: "The transient session that plans a workflow: which agents qualify (per-session MCP, resumable ids), its read-only MCP scope, why there is no fallback to the project agent, start-over from the saved plan, how its first message, model and effort are read on every start, and the {{columns}} Wait clause and the prompt's Wait rule."
tags: [workflows, agent, planning, mcp]
sources:
  - resource: src/main/workflows/workflow-agent.ts
  - resource: src/main/workflows/workflow-agent-prompt.ts
  - resource: src/shared/workflows/workflow-agent-prompt.ts
    title: DEFAULT_WORKFLOW_AGENT_PROMPT
  - resource: src/main/workflows/workflow-agent-record.ts
  - resource: src/main/workflows/workflow-agent-effort.ts
  - resource: src/shared/workflows/workflow-agent-choice.ts
    title: workflowAgentSetupGap
  - resource: src/shared/workflows/workflow-agent-first-open.ts
    title: awaitsFirstAgent
---
# Workflow agent

Every workflow has its own agent, a transient session that plans the workflow's tasks and links and
changes them when asked. It is chosen in Settings and started from the workflow's view.

## Settings > Workflows

Settings > Workflows, first in the Advanced tier. Global-only: it applies to every project and works
with no project open. Its first card is the **Workflow agent**, which every workflow's own agent
runs on, then that agent's first message, then the **Automation agent**, which answers every
Agent evaluation (and judges when a workflow step is done) and names tasks and Command
Terminals. With no Automation agent, naming is off. The two agents are separate choices. A judge
that answers yes or no, or writes a four-word title, runs well on a small model that a planner
should not.

The `workflows.*` and `automation.*` keys, with their types and defaults, are listed in
[App config keys](../../settings/app-config.md#workflows-and-automation).

**The two agent cards are registry entries, not config keys.** `automation.agentCard` is the Automation agent card, so Settings search finds it by "automation", "condition", "workflow step", "name", "title", "auto-name", "rename" or "command terminal" and lands on the whole card. Its three rows are the `automation.agent`, `automation.model` and `automation.effort` entries above. `workflows.agentCard` is the Workflow agent card, found by "workflow", "planner" or "plan", whose rows are `workflows.agent`, `workflows.model` and `workflows.effort`.

**The pane starts the agent on its own once the choice is made.** It waits for the setting to be complete and for Settings to be closed, then starts the agent with its first message. This applies to a new workflow with no tasks yet. A workflow with tasks and no agent recorded (another session saved its plan, or its tasks were added by hand while the agent could not start) starts nothing on that close; its pane waits for Ask for changes. Closing Settings is the trigger, so an Effort picked after the Model still makes the first run. While a complete setting waits on that close, the pane says the agent starts when Settings closes. It does not wait for the agent list: main checks the setting too. A start main refuses, for want of the setting or for a reason it gives (the CLI not found, the MCP server off), waits for the next Settings close and then tries once more. A Settings close never re-opens a pane that already opened, so an agent that exited is not resumed unasked.

## The planning session

**The workflow agent is a transient session carrying `workflowId`** (`src/shared/sessions/session-owner.ts`).
Transient keeps it out of everything a task session drives: `sessions.task_id` is a foreign key to
tasks, so its conversation is recorded on the workflow instead (`agent_name`, `agent_session_id`).
`isCommandTerminalSession` keeps it out of what a Command Terminal has: the toolbar count, the
slot cap and re-pairing, window reconciliation, the Monitor, the name from its first prompt, the
leftover reap, and the phone's terminal list, lifecycle feed and push. Main ends a Command
Terminal whose PTY exits or is suspended; the workflow agent keeps its row, as a task's agent
does, so its Pause leaves a paused pane and an exited row tells the pane to start it over. The
agent-absence sweep judges and retires it like a task's agent, and its processes carry its
workflow's id as their `KANGENTIC_TASK_ID`, which no task shares. While it runs it holds an agent
slot under Max Concurrent Sessions, as a Command Terminal does, and its Pause frees it. It runs in
the home project's checkout, which for a project on an SSH host is the folder on the host: it starts
through `resolveSpawnCli` and the host file sync as a task's agent does, and reads another project
only on the same host, by its path there. It has an MCP URL whose caller segment is `workflow-<id>`, for which the
server registers only the read-only tools and the planning tools, bound to that workflow
(`workflow-agent-scope.ts`). That scope is the guard for every agent. Any agent can be it whose
adapter delivers Kangentic's MCP per session (`kangenticMcp: 'per-session'`), whose first turn has
those tools (Antigravity's does not, `kangenticMcpMissesFirstTurn`), and whose
conversation can be resumed, by an id Kangentic chose, one the CLI creates before launch
(`createSessionId`, Cursor's `create-chat`), or one captured after launch. It must also take its
first prompt on the command line, so an adapter with `freshPromptDelivery: 'typed'` (Kimi Code),
whose fresh command carries none, is refused (`canBeWorkflowAgent`). The first message holds the
task the workflow was made from, so a long brief can pass the command line's limit, or the lower one
of a `.cmd` shim that cannot be read past. The start then
types it in (`pasteAgentMessageInBackground`) where the adapter's `firstPromptMayBeTyped` answers
true (a resume's message may always be typed), and leaves it on the command for the spawn to refuse
otherwise ([A prompt too long for its
command line](../sessions/spawn-flow.md#a-prompt-too-long-for-its-command-line)). Where the adapter declares `supportsReadOnlyLaunch` (Claude: `--tools
Read,Grep,Glob,ToolSearch`, `--strict-mcp-config`, `--no-chrome`; Kilo CLI: `--agent ask` with Ask's permissions locked in `KILO_CONFIG_CONTENT`) it also has no edit or shell
tools; any other runs in its default mode, and the first message asks it to leave files alone.
An id the agent reports after launch, or a Claude `/clear` fork's new one, is recorded on the
workflow by the `'agent-session-id'` listener. A start with no conversation to resume continues
from the saved plan when there is one (`buildWorkflowAgentContinueMessage`, whose reason says
where it came from): on a workflow whose agent already ran (`not-resumed`, and the pane says it
started over), or on a plan no agent of the workflow has seen (`saved-elsewhere`: another
session saved it over MCP, or the user planned by hand while the agent could not start). A plan
that could not be read is not "nothing saved": the message then tells the agent to read the plan
with `kangentic_get_workflow` before it saves anything, because a save replaces the whole plan.
A plan too long for the command line (`INLINE_PROMPT_BUDGET`) is left out the same way, and the
message tells the agent to read it first.
It is not resumed at boot; the view's pane opens it. An open on a workflow with tasks and no agent ever
recorded (`agent_name` null) starts nothing and answers `startsOnRequest`; the pane's Ask for
changes starts it through the Resume path, so arrival never holds the plan. The rule is
`awaitsFirstAgent` (`src/shared/workflows/workflow-agent-first-open.ts`), which the pane also reads from
the picker's summary to open folded to its strip on that workflow, without writing its own
collapse, and to keep its setup state from promising a start when Settings closes.

## Columns and the Wait rule

The first message's default is `DEFAULT_WORKFLOW_AGENT_PROMPT` (`src/shared/workflows/workflow-agent-prompt.ts`),
which a user can replace with `workflows.agentPrompt`. Its `{{columns}}` keyword
(`describeColumnsForPlanning`, `src/main/workflows/workflow-agent-prompt.ts`) prints one line per
column between To Do and Done. Each line ends with a Wait clause (#1333), read from the column's
enabled turn-end rows on the board's order, since no task has a route yet:

- `Wait: on.` for a person's gate (a Board Wait, `boardWaitColumnIds`). The same line also carries
  "Only a person moves a card out of it."
- `Wait: its plan approval. In wait, it means the user approves the plan, the same as
  planApproval "manual".` for a column that runs in plan mode (#1352), since a plan step's Wait is
  the task's plan approval and is never stored as an Asked Wait.
- `Wait: off unless the user asks.` for any other column, then what decides when a card leaves:
  `Its <row> automation decides when a card leaves.` naming the column's first forward move row,
  or `No automation moves a card out of it.`

A board whose rows could not be read gets no Wait clause at all, rather than a wrong one.

A task routes through its own board's columns, so `{{columns}}`
(`columnsText` in `buildWorkflowAgentFirstMessage`) lists the home board's lines first, then each other board
the workflow plans on (`workflowBoardProjectIds`, `workflow-tasks.ts`: every board a planned or
started task is on, and every project the agent was granted with `kangentic_request_project_access`)
under `Columns on "<project>", for tasks on that board:`. A board whose project is gone or hidden,
or whose database file is missing, is left out; the read never creates a database. The first message
rides the command line, so past `INLINE_PROMPT_BUDGET` each other board becomes one line that points
at `kangentic_list_columns` with its project. A new workflow has no other board yet when its first
message is built, so the prompt also tells the planner to read a board `<columns>` does not list
with `kangentic_list_columns` before it routes a task onto it. Without this, a task on another
project's board was routed with none of that board's purposes, and a task that drew nothing stopped
in a column for design work (#1375).

The routing rule itself is `WORKFLOW_ROUTE_RULE` (`src/shared/workflows/workflow-route-rule.ts`). The prompt
and the `skip` field of the MCP planning tools carry the same text, so a task's own agent planning
over MCP reads the rule the in-app planner reads.

The default prompt's Wait rule tells the planner what a Wait is: the card stops for the user once
that column's agent is done, and the column's own automations still move it when their condition
holds. A column marked "Wait: on" always waits, so the planner leaves it out of a task's `wait`
list. It puts a column in `wait` only when the user asked in the chat to approve, review or check
the work, or to move the card themselves, at, before or after a column, or when the project's
instructions or memory say a person moves cards out of it. It never asks the user whether a card
should wait, and never decides it from a column's name. "Before" a column means the step before it
on that task's route; "at" or "after" means that column. A request covers every task whose route
includes the column unless the user names tasks. On a running workflow it changes `wait` with
`kangentic_set_task_route`, which refuses a column the task has reached, and it tells the user
which tasks could not change. A request to stop waiting at a Board Wait gets the answer that the
column's own automations make it wait, and the user changes those in the column's settings. The
tool side is in [Workflow tools](../../integrations/mcp-server/workflow-tools.md).
