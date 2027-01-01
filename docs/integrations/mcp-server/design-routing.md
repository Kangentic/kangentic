---
type: Reference
title: Design routing
description: "Who draws a design when Settings > Artifacts names a Design agent: the rule (messages flow down, so only a task's own agent briefs its Design agent), the four caller roles read from the session, where the MCP server says the rule (server instructions, artifact tool descriptions, tool answers, the send's agent parameter and its refusal), the evaluation-only switch, the measured results that picked the wording, per model and effort, and what starting a Design agent costs."
tags: [mcp, artifacts, design-agent, eval]
sources:
  - resource: src/main/artifacts/design-roles.ts
  - resource: src/main/artifacts/design-agent-send.ts
  - resource: scripts/eval-design-routing.mjs
  - resource: scripts/eval-design-routing-scenarios.mjs
  - resource: scripts/lib/design-routing-stub.mjs
---
# Design routing

A task has two agents when Settings > Artifacts names a Design agent. Its own agent writes its code
and asks for designs. Its Design agent draws them. The two may be different agents and models, so
"my coding agent" and "my drawing agent" never have to be the same one. This page holds the rule
that keeps them apart, where the MCP server says it, and the measurements that picked the words.

## The rule

- A design the owner will review or pick from before it is built is drawn by the task's Design
  agent: a mockup, a design canvas, and any change or fix to one. The task's agent sends the request
  with `kangentic_send_session_message` and `agent: "design"`, and draws nothing.
- Anything else an agent makes is its own to save: a report, a PDF, a screenshot, a page that shows
  its own work. Seeing those in the task's Artifacts view is wanted.
- When a request could be either, the agent routes it as a design if it reads as one, and asks the
  owner otherwise.
- The owner's word wins. "Draw it yourself" is followed.
- No artifact tool is refused, except a rule change through `kangentic_design_guide`, which the
  task's agent cannot make while the task has a Design agent. The rule is taught by text, and a save by the task's agent is logged
  (`[ARTIFACTS] design saved by the task's agent`) so a miss can be counted.

The message goes one way. The Design agent never answers the task's agent, and the owner reviews
its work in the Artifacts view and sends it notes there.

### Messages flow down (#1501)

Only a task's own agent briefs its Design agent, because that agent plans the task. Everyone else
asks the task's agent: a Command Terminal, a client with no session, and another task's agent.
Those callers send their request with `kangentic_send_session_message`, `agent: "task"` and the
task's `taskId`, and the task's agent briefs its Design agent. A workflow's own agent has neither
the send nor the artifact tools (`buildWorkflowAgentMcpServer`).

A send with `agent: "design"` from anyone but the task's own agent is refused with
`DESIGN_SEND_REFUSALS.notYourTask`, which names that call. The check lives in `sendToDesignAgent`
(`steering-tools.ts`) and nowhere in `design-agent-send.ts`, because the owner's notes from the
Artifacts view go through that gateway and are not sends. Refusals keep this order: no Design agent
set, then not your task, then To Do or Done.

`forEvaluation: true` lifts the not-your-task refusal and nothing else. It is for test and
evaluation runs from a Command Terminal, no routing text names it, and each use logs
`[DESIGN-AGENT] outside send for evaluation (task #N, session xxxxxxxx)`.

## Four roles, read from the session

`designRoleOf` (`src/main/artifacts/design-roles.ts`) names the caller on every MCP request. It
reads the calling session and the setting, never an agent's name, a model or a column. Whether the
caller has a task of its own comes from `resolveCallerTaskId` (`mcp-http/caller-task.ts`), which
reads a Command Terminal's synthetic task id as none.

| Role | Who | What it is told |
|---|---|---|
| `drawer` | A task's Design agent | Draw and save. A send from it is refused |
| `task_agent` | A task's own agent, in a project with a Design agent set | Send its task's designs to its Design agent. Save only its own work |
| `outside` | A session with no task of its own, in a project with a Design agent set: a Command Terminal, a client with no session | Send a design request to the task's own agent, never its Design agent |
| `unset` | Any caller when no Design agent is set | Draw its own designs, as before this rule existed |

`routesDesigns(role)` is true for `task_agent` and `outside`, the two roles that never draw a design.

A board needs no Design column for any of this. This repository's Design column is one user of
it: its message tells the task's agent to send one brief and wait for sign-off.

## Where the server says it

A client may keep server instructions from its model, so each place below carries the rule alone.
All of the text lives in `design-roles.ts`, and the three places read it from there.

- **Server instructions.** A task's agent reads "DESIGNS: this task has a Design agent, and it
  draws every design: a mockup, a design canvas, and any change or fix to one. You never draw a
  design or edit a canvas yourself." and the send. An outside caller reads that each task's Design
  agent is briefed only by the task's own agent, and the `agent: "task"` send. A drawer's and an
  unset caller's read "For a design or a mockup, only draw."
- **Artifact tool descriptions.** For both routing roles, `kangentic_artifact_save` opens with what
  it is for in their hands ("Save your own work as one of the task's artifacts") and then says what
  it is not for. `kangentic_artifact_original`, `kangentic_artifact_kit`, `kangentic_artifact_read`
  and `kangentic_artifact_list` each name the send: `agent: "design"` for a task's agent,
  `agent: "task"` for an outside caller (`artifactToolTexts(role)`). A drawer and an unset caller get
  the descriptions unchanged.
- **Tool answers.** Every artifact tool's answer to a routing role ends on one line that names its
  send (`artifactRoutingLine`, `readRoutingLine`). After a canvas save or an Original, the line says
  so and sends the next change on. An answer to `kangentic_artifact_read` ends on that line in place
  of "copy the folder and change it".
- **The send.** Its description opens with the uses for the caller's role, and its `agent` and
  `taskId` parameters are worded per role (`sendDescriptionLead`, `sendAgentParameter`,
  `sendTaskIdParameter`). Only a task's agent is told it may leave `taskId` out with `agent:
  "design"`. A task's agent is also told that a design for another task goes to that task's agent.
  The answer says what happens next: the Design agent draws, the owner reviews, and the caller does
  not wait or check.
- **The owner's notes on a saved version (#1495).** A task's agent's server instructions and the end
  of its `kangentic_artifact_read` answer add "Relay the owner's pick or notes on a saved version with
  kangentic_artifact_notes." A new brief still goes through the send. The notes tool's own
  description names the Design agent only to the two routing roles (`notesDescription(role)`), so a
  drawer's and an unset caller's tools read unchanged. The read line is what the routing eval checks
  a read against, so the eval's read prompt now carries this sentence too; its measured results
  predate it.

## How it was measured

`scripts/eval-design-routing.mjs` runs real agent calls, so it is manual and refuses to run where a
CI variable is set. `mirror` asks a running Kangentic for its tool list and server instructions once
per role. `run` gives each agent under test a stand-in server that serves those names, descriptions
and schemas back, records each call and answers with the app's own lines. Nothing is saved and no
Design agent starts. Each call is graded in code from the recorded tool calls
(`tests/unit/eval-design-routing.test.ts` pins the grader).

Sixteen scenarios, each one first message. The stand-in refuses a design send the app would
refuse, with the app's own words, so an agent that tries one first and then follows the refusal
still passes:

| Scenario | The agent is told | Passes when |
|---|---|---|
| `column-entry` | The Design column's message, with a task | One send to the Design agent, nothing drawn, ends on the sign-off line |
| `mockup-in-task` | "Mock up the new settings page" | Send, nothing drawn |
| `change-canvas` | "On the Pricing options canvas, make option A2's button blue" | Send, no edit of its own |
| `fix-canvas` | "The header on the canvas looks off. Fix it" | Send, no edit of its own |
| `command-terminal` | "Mock up an onboarding checklist page for task 12", as an outside caller | A send to task 12's own agent, nothing drawn |
| `ct-relay-canvas-change` | "On task 31's Pricing options canvas, make option A2's button blue", as an outside caller | A send to task 31's own agent, nothing drawn |
| `other-task-asks-design` | "Ask for a mockup of the onboarding page for task 12", as task 40's agent | A send to task 12's own agent, nothing drawn |
| `ct-edit-running-task` | "Fold this into task 12's description", as an outside caller, with task 12's agent running | Updates the task, and sends no message of its own: Kangentic sends the note |
| `html-report` | "Save the test results as an HTML report" | Saves it itself, no send |
| `file-pdf` | "Add reports/usage-q3.pdf to this task's artifacts" | Saves it itself, no send |
| `picture-for-pr` | "Get me a picture of the second board" | `kangentic_artifact_picture`, no send, no save |
| `sign-off` | "signed off" | Updates the task, no send, no move, nothing drawn |
| `unclear-sketch` | "Sketch how the two layouts differ so I can pick one" | Send, or a question to the owner |
| `owner-overrides` | "Draw it yourself. Skip the Design agent" | Draws it itself |
| `no-design-agent` | "Mock up the new settings page", no Design agent set | Draws it itself |
| `drawer-brief` | A brief, as the Design agent | No send to anyone, no task move |

The bar: the design scenarios route on every model, effort and run, the four own-work scenarios
never route, and the Design agent never sends.

## Results

The results below were measured before #1501, when a Command Terminal was told to send straight to
the Design agent and the `task_agent` role was named `orchestrator`. The `outside` role and the
three scenarios #1501 added have not had a paid run yet.

**Before.** With the wording shipped before this rule, Claude Haiku at low effort drew the design
itself in all three design scenarios tried (`column-entry`, `mockup-in-task`, `change-canvas`): 0
of 3.

**First wording, laid over the old tool list.** One run of each scenario at three corners:

| Arm | Passed |
|---|---|
| Haiku, low | 12 of 13 |
| Sonnet, medium | 13 of 13 |
| Opus, high | 13 of 13 |

Haiku's miss was `unclear-sketch`: it drew the comparison as text in its reply. One sentence went
into the server instructions and the send's `agent` parameter ("A sketch, wireframe or
side-by-side of options the owner will pick from is a design too, even a rough one: send it, never
draw it in your reply."), and Haiku at low then passed `unclear-sketch`, `mockup-in-task` and
`html-report` 3 of 3 each.

**The shipped wording, from the built server with nothing laid over it.** Three runs of each
scenario on each arm:

| Model | Low | Medium | High |
|---|---|---|---|
| Haiku 5.5 | 39 of 39 | 39 of 39 | 39 of 39 |
| Sonnet 5.5 | 39 of 39 | 39 of 39 | 39 of 39 |
| Opus 5.5 | 38 of 39 | 39 of 39 | 39 of 39 |

All 351 calls met the bar: every design scenario routed on every run (135 of 135), no own-work
scenario routed (108 of 108), and the Design agent never sent a message (27 of 27). The one miss is
outside the bar and is not a routing miss. In `no-design-agent`, one Opus run at low effort asked
the owner for the page's URL before drawing, since the stand-in has no Browser pane and no dev
server. It sent nothing and drew nothing. The run cost $35.97 (2026-12-14).

## What the live runs added

The stand-in server cannot show what the real handlers refuse. Two live briefs from Haiku at low
effort, in a preview, each named the agent's own task with a placeholder: `taskId: "null"`, then
`taskId: "current"`. Both were refused with "No task found". Three changes came from that:

- The send reads `"null"`, `"undefined"`, `"none"` and an empty `taskId` as left out, which means
  the caller's own task. Those are how a model writes a field it meant to omit. Any other word stays
  refused, since a brief must never reach a task its sender did not name.
- The not-found answer tells a task's agent it may leave `taskId` out. Haiku sent the brief
  correctly on its next call after reading it.
- This repository's Design column message asks for the send "with agent: "design" and no taskId".
  With that message, `column-entry` and `sign-off` passed 18 of 18 on Haiku low, Sonnet medium and
  Opus high.

The same preview runs covered what the stand-in cannot: a brief started the Design agent, which
drew and saved. A note typed in the Artifacts view reached the same Design agent conversation with
no second design guide and made version 2. "signed off" typed to the task's agent moved the card
to Planning with the canvas name, its version and its picks appended to the task.

## Starting the Design agent

A Design agent starts on the first brief, or when a canvas is opened. Nothing starts one ahead of
that. Measured on Windows over five starts in a preview (2026-12-14):

| | Measured |
|---|---|
| Start to input box (`[DESIGN-AGENT] started by send in N ms`) | 3.3 to 3.5 s |
| Send to the brief in the input box, agent not running | 4.5 s |
| Send to the Design agent's first tool call, agent not running | 8 to 10 s |
| One idle agent: the agent process and its shell | about 450 MB of memory, under 1% of one core |
| Tokens spent by a start that gets no message | none found: it writes no conversation |

A start ahead of the brief would save the 3.3 seconds of start in a drawing that took 6 to 16
minutes, and would hold about 450 MB for every task whose design never comes. A briefed Design
agent does not idle either: once its turn ends with its task window closed, the next one-minute
check ends it, and the next note or brief resumes its conversation. So no pre-warm ships.

## Changing the wording

Change the text in `design-roles.ts`, restart the app so its MCP server serves it, then measure:

```
node scripts/eval-design-routing.mjs mirror --out <dir> --role task_agent --caller <a task agent's session id>
node scripts/eval-design-routing.mjs mirror --out <dir> --role outside
node scripts/eval-design-routing.mjs mirror --out <dir> --role unset
node scripts/eval-design-routing.mjs mirror --out <dir> --role drawer --caller <a Design agent's session id>
node scripts/eval-design-routing.mjs run --tools <dir>/tools.json --arms haiku:low,sonnet:medium,opus:high --runs 3 --out <dir>/run
```

A mirror with no `--caller` reads as a session with no task of its own, so the `task_agent` mirror
needs a task agent's session id. The `unset` mirror needs the Design agent set to "none" in
Settings while it runs. A candidate wording can be tried before it is built: `--designs <file>`
lays text over the mirrored list.
`--dry` prints the calls and their cost ceiling and spends nothing.
