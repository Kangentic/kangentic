---
type: Reference
title: Task tools
description: "Parameters and guards for creating, updating, moving, reordering, deleting and PR-linking board tasks over MCP: kangentic_create_task's call-time override validation, cross-project routing check, branch conflict guard and 500-task cap, update_task description edits, move_task slots and message hand-off, and the guard that refuses an agent's teardown of another task's running work, or asks the owner first when it only resets the task."
tags: [mcp, tasks, create, move]
sources:
  - resource: src/main/agent/mcp-http/task-tools.ts
  - resource: src/main/agent/mcp-http/spawn-override-validation.ts
  - resource: src/main/agent/mcp-http/project-mention.ts
  - resource: src/main/agent/mcp-http/handler-helpers.ts
  - resource: src/main/agent/commands/task-commands.ts
  - resource: src/main/agent/commands/task-edit-note.ts
  - resource: src/main/held-messages/task-edit-note-delivery.ts
  - resource: src/main/agent/commands/running-work-guard.ts
  - resource: src/main/running-work-approval/
  - resource: src/main/ipc/helpers/task-running-work.ts
  - resource: src/main/git/worktree-head.ts
  - resource: src/main/agent/mcp-project-context.ts
  - resource: src/main/agent/commands/types.ts
  - resource: src/main/agent/mcp-http/label-priority-schema.ts
  - resource: src/main/agent/commands/task-ordering.ts
  - resource: src/main/agent/commands/move-message-limit.ts
  - resource: src/main/pr/pr-readiness-note.ts
---
# Task tools

## kangentic_create_task

Create a task on a board or in the backlog. This is the only task-creation tool. Pass `column: "Backlog"` (case-insensitive) to create a backlog item instead of a board task. With no `column`, the task lands in the board's To Do column, never the backlog. A project with several boards needs `board`, unless a task's own agent creates it on the board its task is on ([which board a tool acts on](board-tools.md#which-board-a-tool-acts-on)).

The done-role column is refused. A task created there would be archived off the board the moment it existed, so the error says that and points at [kangentic_move_task](#kangentic_move_task), rather than reporting the column as missing. [kangentic_promote_backlog](backlog-tools.md#kangentic_promote_backlog) and [kangentic_move_task_to_project](project-tools.md#kangentic_move_task_to_project) refuse it the same way, for the same reason.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `title` | string | Yes | Task title (max 200 chars) |
| `description` | string | No | Task description, supports markdown (max 27500 chars for a board task; a backlog item is capped at 10000 and an over-cap backlog description is rejected) |
| `column` | string | No | Target column name (case-insensitive). Defaults to To Do. Pass `"Backlog"` to route to the backlog staging area instead of the board. |
| `board` | string | No | Name or id of the board, when the project has several ([which board a tool acts on](board-tools.md#which-board-a-tool-acts-on)). |
| `priority` | number | No | Priority, default 0: an index into the project's priority scale, which a person can rename, reorder and extend in the Priorities popover, up to 7 levels. 0 is the bottom entry and shows nothing on a card. A number past the end of the scale is refused with the scale listed. Applies to both board tasks and backlog items. |
| `labels` | array | No | Labels for categorization. Each entry is a string or `{ name, color }` object. The tool description names the label palette (the colors the Labels editor offers, from `src/shared/board/label-palette.ts`); a plain string leaves a new label uncolored and keeps an existing label's color. Applies to both board tasks and backlog items. Call [kangentic_board_summary](task-read-tools.md#kangentic_board_summary) first to see the board's existing label vocabulary. Subject to the large-description drop; see the Labels with a long description note below. |
| `branchName` | string | No | Custom git branch name. Board tasks only - ignored when routed to the backlog. Recorded on the task and checked out when its worktree is created. Rejected if the branch is already checked out anywhere; see the Branch conflict guard note below. |
| `baseBranch` | string | No | What the task's branch is cut from: a branch, a tag or a commit SHA (see [Base Branch Resolution](../../architecture/worktrees/worktree-lifecycle.md#a-base-is-a-branch-a-tag-or-a-commit)). A tag or commit needs a worktree or a `branchName` to start from. Board tasks only. |
| `useWorktree` | boolean | No | Whether to use a git worktree. Omit to get one whenever the project allows worktrees. `false` means nothing is checked out at all - see the Working in the project directory note below. Ignored while the project has worktrees turned off (Settings > Git). Board tasks only. |
| `attachments` | array | No | File attachments: `[{ filePath: string, filename?: string }]`. Files are read from where the agent runs (on a project on an SSH host, from the host, beneath the user's home folder) and stored in the project's `.kangentic/` directory. A file that cannot be attached is named in the message, and the task is still created. |
| `agentOverride` | string | No | Pin a specific agent for this task's entire lifetime (e.g. `"claude"`, `"codex"`). Locks against column moves. Rejected if it is not a registered agent. Omit to resolve column override -> project default -> app default. |
| `modelOverride` | string | No | Model to spawn this task with (e.g. `"opus"`, `"claude-opus-4-8"`, or the friendly `"Opus 4.8"` / `"Opus"`). A friendly name that contains a space is converted to the CLI's spelling (`"Opus 4.8"` -> `claude-opus-4-8`, `"Sonnet (1M)"` -> `sonnet[1m]`) and then validated; a single word (`"Opus"`) is stored as written, and the Claude adapter turns it into the floating alias `opus` at spawn only when Claude's model list listed that family (the `initialize` handshake, or the `/model` picker when the handshake fails); see the Call-time override validation note below. Omit to resolve column override -> project default -> agent default. |
| `effortOverride` | string | No | Effort/reasoning level to spawn this task with (e.g. `"xhigh"`). Valid values are agent-specific and validated at call time; see the Call-time override validation note below. Omit to resolve column override -> project default -> agent default. |
| `permissionMode` | string | No | Permission mode to spawn this task with: `"default"`, `"plan"`, `"acceptEdits"`, `"dontAsk"`, `"bypassPermissions"`, or `"auto"`. Omit to resolve column override -> project default -> app default. |
| `autoCommand` | string | No | Message to send once the agent spawns for this task (e.g. `"/code-review"`, `"/release"`). Sent in place of the destination column's first Send message row for this task only. If no Send message row sends it, it goes out once after the enter group. Not sent when the task's main session starts over on a recap of a deleted conversation, or on a move out of Done. An isolated column's fresh pass after an expired conversation still sends it. MCP-only - not surfaced in the New Task dialog. |
| `profile` | string | No | Board Profile this task rides (name or id) - an alternate set of per-column agent/model/effort settings, applied as the task moves. Omit for "Default" (every column uses its own settings). See [kangentic_list_board_profiles](profile-tools.md#kangentic_list_board_profiles). |
| `runMode` | string | No | How the task gets its agent settings: `"column_settings"` (the default - follow each column as the task moves) or `"agent_override"` (pin agent/model/effort/permission for the task's whole life). Any of the four `*Override` params implies `"agent_override"`, so pass this only to choose override mode without pinning anything - fields left unset then resolve dynamically until the task first spawns or leaves To Do, whichever comes first, which locks all four. Passing a pin together with `"column_settings"` is rejected as a contradiction. |
| `prUrl` | string | No | Pull request URL this task is about (e.g. `https://github.com/owner/repo/pull/123`). Board tasks only. |
| `prNumber` | number | No | Pull request number this task is about. This is the field the linker actually anchors on (Tier 1); it is derived from `prUrl` when omitted, so passing the URL alone is enough for a standard `/pull/<n>` URL. Board tasks only. |
| `artifacts` | array | No | Links the task starts with as [artifacts](../artifacts.md): `[{ url: string, name?: string }]`, at most 50. Any http or https link is accepted; one that is not a link is refused and no task is created. Recorded as added by an agent. A recognised link in `description` is added too. Board tasks only. |
| `automationsDisabled` | boolean | No | Create the task with its column automations paused: no On task enter, On agent turn end or On task exit automation runs for it, in any column, and Kangentic approves none of its plans, until resumed with `kangentic_update_task`. See [Disabling automations for one task](../../architecture/automations/triggers.md#disabling-automations-for-one-task). The response says so and `data.automationsDisabled` reports it. Board tasks only. |

**Filing a review task:** `prUrl` / `prNumber` are how a task names the PR it is about, and they are what links it. Writing the URL into `description` instead does **not** link it - the linker's anchors are git state and the stored `pr_number` only, never authored prose (see [PR linking](../pull-requests/pr-linking.md#the-confidence-ladder)). Both are applied as a follow-up update immediately after the row is created, so `pr_state` starts null; a forced resolve fires right after the write and fills in the live PR state, so the card shows its PR pill without waiting for the background sweep.

`profile` is **mutually exclusive** with `agentOverride` / `modelOverride` / `effortOverride` / `permissionMode` / `runMode: "agent_override"`: a profile changes settings per column, those pin one value for the task's whole life. Passing both is rejected and nothing is created, rather than silently discarding one side (the repository enforces the same exclusivity on write). An unknown profile name is an error too - a typo must not quietly produce a task that looks tiered and runs on the plain board settings.

The mirror case is rejected for the same reason: any of the four pins alongside `runMode: "column_settings"`. Setting a pin already *is* asking for override mode, so pairing it with the opposite mode is a contradiction the repository would resolve silently in the pin's favour, discarding the mode the caller named. `runMode: "column_settings"` with no pins, or alongside `profile`, is fine - those agree.

If the target column has `auto_spawn` enabled, creating a task there will also spawn an agent session for it. Backlog items never auto-spawn.

**Branch conflict guard:** git allows a branch to be checked out in only one working tree at a time. When `branchName` names a branch that some worktree already holds - including the user's own main checkout - the tool refuses and creates nothing, rather than filing a task whose worktree can never be built. Without this guard the failure was invisible: the tool response is sent before auto-spawn runs, so the card appeared healthy while `git worktree add` failed a second later with `is already used by worktree at <path>`, leaving a null session and null worktree. The refusal names the branch and the path holding it, states that nothing was created, and says what to do - free the branch and re-run, or stop and tell the user, since the holder is often a checkout the calling agent cannot touch. The check is skipped for backlog items (which ignore `branchName`) and fails open if git cannot be probed. It is otherwise unconditional: it does not depend on the destination column's `auto_spawn` (a task filed into a quiet column today can be dragged into a spawning one tomorrow, and the conflict bites then), nor on `useWorktree` (passing `useWorktree: false` is rejected too, since that only moves the same collision to the branch-checkout step instead of avoiding it).

**Working in the project directory (`useWorktree: false`):** nothing is checked out. `ensureWorktree` reports `disabled` before it resolves a base branch or runs `git worktree add`, so no worktree is created, the user's working tree is untouched, and the agent runs with its cwd set to the project directory on whatever branch the repo currently has out. The reason is recorded on the task (`worktree_skip_reason`), and the task detail's folder button opens the project folder. `branchName` is still recorded on the task (and still subject to the branch conflict guard above, since the task can be moved into a worktree-creating column later), but it is not checked out. Omitting `useWorktree` follows the project's `worktreesEnabled` setting instead.

**Call-time override validation:** `agentOverride`, `modelOverride`, and `effortOverride` are validated when the task is created, not when it spawns. An unknown value is rejected immediately with the valid values listed, and no task is created. Previously a typo produced a task that looked correct on the board and failed hours later, when someone moved it into an executing column - far from the call that caused it.

The valid values come from the resolved agent's adapter-discovered `AgentCapabilities` (`models`, `effortLevels`, `supportsModelOverride`), unioned for models with the learned `discoveredModelsByAgent` cache the in-app model picker also uses. "Resolved agent" follows the normal ladder: `agentOverride` on the call -> the destination column's override -> the project default -> the app default. On [kangentic_update_task](#kangentic_update_task) there is one more rung between the call and the column, the task's own stored `agent_override`, which most tasks that have ever spawned carry; so an update is validated against the agent the task actually runs under, not the column's. The rejection names the resolved agent and where it came from, since the caller usually did not pass one, and that `resolved from` clause is the authoritative statement of which rung won.

Validation is deliberately permissive where it cannot know, in three ways:

- An agent that enumerates nothing accepts the value as given, and its CLI stays the final validator. This covers all three shapes of "nothing": the adapter does no capability discovery, the CLI is not installed (so discovery never runs), or the probe succeeded and found nothing - several agents have no effort flag at all, so their `effortLevels` is legitimately empty. Validation reads only that agent-wide list. Droid keeps its levels per model (`effortLevelsByModel`) for its headless runs and leaves `effortLevels` empty, so an `effortOverride` for a Droid task is accepted as given and never reaches its interactive spawn, which takes no effort flag.
- A **floating model alias** (`"opus"`, `"sonnet"`) is always accepted. A discovered model list is built from concrete ids - Claude's comes from `message.model` in transcript history and from the CLI's own `/model` picker, both of which report full ids like `claude-opus-4-8` - so an alias is by construction absent from it even though `--model opus` is valid. Membership is therefore only enforced for a value carrying a trailing numeric version, which is exactly the shape the list enumerates. A mistyped or superseded concrete id (`claude-opus-4-9`) is still caught. The friendly family name the app displays for an alias (`"Sonnet"`) is stored as written, because a single word may be another agent's own model name; the Claude adapter turns it into `sonnet` at spawn when Claude's model list lists that family (the `initialize` handshake, or the `/model` picker when the handshake fails). It used to become `claude-sonnet`, which is not a valid id and passed here only to fail at spawn.
- **Spelling is normalized before the membership test.** One model is spawnable under several forms - `claude-opus-4-8`, the context-window variant `claude-opus-4-8[1m]`, and the dated pin `claude-opus-4-8-20260101` - and discovery records whichever form the transcript used, deliberately preserving a date rather than collapsing a pin to "latest". Both sides are therefore compared on the base id, with the `[1m]` suffix and any trailing date stripped, so a valid model is never rejected merely because the caller and the discovered list spell it differently.
- The capability probe is bounded; if it does not settle in time the value is accepted.

Only the fields present on the call are checked, so a later labels-only update never re-validates a task's stored pins.

**Labels with a long description:** when a call carries both a description of roughly 1KB or more and `labels`, the labels can be dropped before they reach the server. The drop happens upstream, in the MCP client's tool-call emission - Kangentic logs the raw request body before normalizing, and `labels` never arrives - so no handler or transport change can recover it. The workaround is a separate labels-only [kangentic_update_task](#kangentic_update_task) right after. The server detects the signature (no `labels` key in the received arguments alongside a large description) and appends a `[Labels not received]` line to the tool response naming the task to follow up on, so a caller learns about it without having to remember the limitation. On a backlog create the line names [kangentic_update_backlog_item](backlog-tools.md#kangentic_update_backlog_item) instead, since a backlog id does not resolve in `kangentic_update_task`. It is advisory, not an error: the task itself was created correctly. A caller that means no labels passes `labels: []` and never sees the line, because the check is on the argument being *absent*, not empty. The tool descriptions and the server instructions tell agents to do that, and the line itself says so. An empty array reaches the server intact: a 6 KB backlog create from Claude Code 2.1.331 with `labels: []` drew no line.

**Cross-project routing check:** when `project` is omitted (so the task defaults to the active project) but the title or description names a *different* registered project, the task is still created and the response gets one more line. For a create into To Do, the line names the project and the [kangentic_move_task_to_project](project-tools.md#kangentic_move_task_to_project) call that relocates the task, so a wrong guess costs one small call instead of a resend of the whole create. Only a weak hit reaches the line for the other two destinations, since a strong one is refused (below). A weak hit on a backlog create names `kangentic_delete_backlog_item` and a re-create with `project` set. On another board column it says to move the task to To Do with `kangentic_move_task`, then call the relocation. A hit inside a targeting phrase ("on X's board", "X's backlog", "the X to do", "in the X board", "add it to X", "create a task in X") is strong and reads `[Routing check]`. So is any title hit of an identifier-like name ("orbit-api"), and a title hit of an ordinary-word name ("Garden") inside a targeting phrase or the bare "in X". A bare mention ("ported from X", "see X PR 12", or "Garden party invites" as a title) names a source or is plain prose, and reads `[Routing note]`. A placing verb ("add", "put", "move", "create") counts only within its own sentence, and "in X" after one counts only when the verb places a task, card, item, ticket, bug or issue: "add the helper in X" names where code lives. One case still refuses. A strong hit on a create headed for the Backlog or a board column other than To Do creates nothing. No tool moves a backlog item across projects, and such a column may start an agent, whose task then needs the user's yes to move. That refusal consumes no rate-limit slot. Re-run with `project: "<that project>"` to file it there, or with `project: "<active project>"` to confirm the active project. Both the refusal and the flag give the `project` or `targetProject` argument as the project's full registered name, quoted and escaped, so it can be pasted back as is. An explicit `project` skips the check.

A name counts only where a person would read it as the project. Fenced code, inline code spans, URLs and tokens holding a `/` or `\` are skipped. The name must be a standalone token, so it does not match inside a hyphenated, dotted, slashed or `@`-prefixed identifier: a project named "Garden" does not match `no-garden-rules.md`, `docs/Garden/notes` or `garden.json`, while a sentence-final "Garden." and "Garden's board" do. A name made only of capitalized ordinary words ("Garden", "Field Notes", accented letters included) matches in its own case only, since the lowercase word is everyday prose. Any other name (a lowercase slug, camelCase, ALLCAPS, or one with a digit, hyphen or dot) matches in any case. A letter on either side, accented or not, makes the hit part of a longer word. Names shorter than three characters are never matched. The rules live in `src/main/agent/mcp-http/project-mention.ts`.

Runaway-loop safeguard: a single Kangentic launch can create at most 500 tasks via this tool (a high internal circuit breaker against a misbehaving agent, shared across board and backlog, not a user-tunable setting). Hitting it returns a clear error and creates nothing; the accumulated count resets when Kangentic restarts.

## kangentic_update_task

Update a task's title, description (full replace, in-place find/replace edits, or append), PR info, agent assignment, model/effort/permission overrides, priority, labels, base branch, worktree toggle, the column automations switch, a workflow task's own plan approval, attachments, or artifacts. To move a task between columns, use `kangentic_move_task` instead.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `taskId` | string | Yes | Task ID (numeric display ID or full UUID) |
| `title` | string | No | New title (max 200 chars) |
| `description` | string | No | New description, replaces the entire description (max 27500 chars, unless the task is already longer and this does not grow it). Mutually exclusive with `descriptionEdits` and `appendDescription`; for an incremental change to a long description, prefer those instead - they cost far fewer tokens and cannot silently drop untouched sections. |
| `descriptionEdits` | array | No | Ordered exact-string replacements applied to the current description, like the file `Edit` tool: `[{ find: string, replace: string }]` (1-100 edits; each `find`/`replace` up to 27500 chars). Each `find` must be present and unique in the text as it stands after prior edits in the list, or the whole call fails and nothing is written. The result follows the `description` limit, so a task already past it can be edited but not grown. Mutually exclusive with `description`; may combine with `appendDescription` (edits apply first). |
| `appendDescription` | string | No | Text appended to the end of the current description, exactly as given (no separator inserted, max 27500 chars). Mutually exclusive with `description`; may combine with `descriptionEdits` (edits apply first, then this append). |
| `prUrl` | string | No | Pull request URL (e.g. `https://github.com/owner/repo/pull/123`). This is what links the task to a PR; a URL written into `description` does not. |
| `prNumber` | number | No | Pull request number. The field the linker anchors on (Tier 1); derived from `prUrl` when omitted, so a URL-only write can never strand the previous PR's number. A number-only write leaves `pr_url` pointing at the previous PR until the immediate link-time resolve re-points it, which is harmless: the resolve follows the number you gave. |
| `agent` | string | No | Agent name to assign (e.g. `"claude"`, `"codex"`). Rejected if it is not a registered agent. Empty string clears. |
| `priority` | number | No | Task priority: an index into the project's priority scale, checked against it |
| `labels` | array | No | Replace the task's label list, as plain names or `{ name, color }` objects, the same shape [kangentic_create_task](#kangentic_create_task) takes. Pass `[]` to clear. Call [kangentic_board_summary](task-read-tools.md#kangentic_board_summary) to see the board's existing label vocabulary. Subject to the same large-description drop as [kangentic_create_task](#kangentic_create_task), and the response carries the same `[Labels not received]` advisory when it happens. With a long `description`, pass `[]` when the task should have no labels (it also clears any it has) to suppress the advisory, or resend the current labels to keep them. |
| `baseBranch` | string | No | What the task's worktree branches from: a branch (e.g. `"main"`), a tag or a commit SHA |
| `useWorktree` | boolean | No | Whether the task uses an isolated git worktree. `false` means nothing is checked out - the agent runs in the project directory on whatever branch the repo currently has out. `true` is ignored while the project has worktrees turned off (Settings > Git). |
| `model` | string | No | Model override for this task (e.g. `"opus"`, `"claude-opus-4-8"`, or the friendly `"Opus 4.8"` / `"Opus"`). The same friendly-name handling (a name with a space converts, `"Opus"` is stored as written), then the same call-time validation [kangentic_create_task](#kangentic_create_task) applies. Pass empty string to clear. |
| `effort` | string | No | Effort/reasoning level override for this task (e.g. `"xhigh"`). Validated at call time against the resolved agent. Pass empty string to clear. |
| `permissionMode` | string | No | Permission mode override for this task: `"default"`, `"plan"`, `"acceptEdits"`, `"dontAsk"`, `"bypassPermissions"`, or `"auto"`. Pass empty string to clear. |
| `profile` | string | No | Board Profile this task rides (name or id) - an alternate set of per-column agent/model/effort settings, applied as the task moves. Pass empty string to clear it back to "Default". See [Board Profiles](profile-tools.md#board-profiles). |
| `runMode` | string | No | How the task gets its agent settings: `"column_settings"` (follow each column, clearing the model/effort/permissionMode pins) or `"agent_override"` (pin them for the task's whole life, clearing the profile). Setting any pin implies `"agent_override"`, so pass this only to switch modes without pinning anything; setting a pin alongside `"column_settings"` is rejected as a contradiction (pass the pin as an empty string to clear it instead). Omit to leave the task's current mode alone. |
| `attachments` | array | No | File attachments to ADD to the task: `[{ filePath: string, filename?: string }]`. Additive - existing attachments are kept, not replaced. Files are read from where the agent runs, as on `kangentic_create_task`, and one that cannot be attached is named in the message. Use `kangentic_remove_task_attachment` to remove one. |
| `addArtifacts` | array | No | Links to ADD to the task's [artifacts](../artifacts.md): `[{ url: string, name?: string }]`. Additive: the rest stay. A link the task already has is not added twice and keeps its name: a `name` sent with it only fills an empty one. The result names each link the task already held and what it is called, and a call whose adds were all already held under a name writes nothing and says "Nothing to update". |
| `removeArtifacts` | array | No | Links to take off the task's artifacts, each as `kangentic_find_task` prints it (`www.` and a trailing slash do not matter). Refused, with the task's artifacts listed, when a link is not on the task. A removed link is never detected back onto it. |
| `renameArtifacts` | array | No | New names for links already on the task: `[{ url: string, name: string \| null }]`. `null` or `""` clears a name. Refused, with the task's artifacts listed, when a link is not on the task. A name set here outlives the next publish of the same page. A call that only gives links the names they already have writes nothing and says "Nothing to update". |
| `automationsDisabled` | boolean | No | `true` pauses the task's column automations, `false` resumes them. While paused no column automation runs for it on any trigger and Kangentic approves none of its plans (an Automatic Plan approval waits for the user), so the board stops advancing it; manual moves, the column's agent settings and Run again still work. A running or paused workflow's task refuses `true`, and the refusal says what to use instead. Never restarts the session; resuming replays nothing that was skipped. Adding the task to a workflow resumes automations. Moving it out of Done or unarchiving it keeps them paused. See [Disabling automations for one task](../../architecture/automations/triggers.md#disabling-automations-for-one-task). Board tasks only. |
| `planApproval` | string \| null | No | A workflow task's own plan approval: `"automatic"` or `"manual"` overrides its plan column for that task, and `null` follows the plan columns on its route again. The column's own value is stored as nothing. On a route with no plan column the value is kept as given and decides nothing until the route gains one. It goes through the same setter as the Workflows inspector's plan step Wait checkbox, so the same refusals hold, each ending "The task was not updated.": a task in no workflow ("#88 is not in a workflow. Its column's Plan approval decides; change that with kangentic_update_column."), one that has passed its plan column ("#912 has passed Planning. Its plan approval can no longer change."), one in Done, and a workflow not started (set it on the planned task with [`kangentic_save_workflow`](workflow-tools.md#kangentic_save_workflow)). Written before any other field, so a refusal leaves the task as it was. A value that is none of the three is refused too. |

At least one updatable field is required.

**An edit by another agent reaches the task's agent (#1501).** A task's agent planned from the
description it read when it started, and a resume never sends the description again
(`resolveSpawnIntent` passes a resume only its resume prompt). So when an agent's call changes
another task's description (`description`, `descriptionEdits` or `appendDescription`) or adds
attachments to it, Kangentic sends that task's agent a note: who made the change, the text it wrote
(cut to fit the 20,000-character hold cap, and with any `<appended>` or `<edited_to>` tag inside it
escaped, so the quoted text cannot close its own quote and pass for Kangentic's words), and to
re-read the task with `kangentic_get_current_task`. The note has no sender line. How it goes depends on the agent
(`src/main/held-messages/task-edit-note-delivery.ts`):

- **Running:** pasted once its turn ends, in order with the column's own messages. A paste that
  never reached the agent is held instead.
- **Paused, starting or queued:** held for its next start, like any held message.
- **No agent yet, or a task in To Do, Done or archived:** nothing, since a first agent reads the
  description anyway.

The update's answer ends on one line that names the column and the agent's state and tells the
caller not to send a note of its own, for example "The task is in Design with its agent running, so
that agent gets a note about this change when its turn ends. Do not send it one yourself." When the
note could not be sent, the answer ends on a line that says so and tells the caller to send one
itself, and the update still succeeds, since the edit is already written. The task's
own agent editing its own task sends nothing, and neither does a title, label or setting change. Only
an agent's MCP call sends a note: an edit from the phone or the desktop edit dialog is the owner's
own, and the owner can tell the agent. Removing an attachment (`kangentic_remove_task_attachment`)
sends no note either, since it gives the agent nothing new to read.

`agent`, `model`, and `effort` get the same call-time validation as their `create_task`
counterparts (see [Call-time override validation](#kangentic_create_task)). Only the fields present
on the call are checked - a task's stored pins are never re-validated, so a labels-only follow-up
still succeeds on a task carrying a since-deprecated model.

A write that changes `model`, `effort`, `profile`, or `runMode` on a task with a running session
is applied to that session the way a ContextBar pick is: when the session runs at something other
than the new settings, it restarts with them as launch flags, in the background after the call
returns. A session already on the new settings is left alone, and so is one whose stored settings
the write did not change, such as a run mode sent again at its current value. The restart ends the session's
current turn, which is the caller's own turn when an agent updates its own task, and the reply says
so. See [Command Injection](../../architecture/automations/command-injection.md).

A queued session is not restarted. Its waiting start command is rebuilt with the new settings, so it
keeps its prompt and its place in line and starts with them. A session queued during startup recovery
has no rebuild, so it starts as queued and a write applies from its next spawn.

Setting `prUrl` or `prNumber` also clears the task's stored PR state and merge readiness, so the four PR columns never disagree; a forced resolve fires immediately after the write and fills both back in from the PR itself, so the card shows its PR pill without waiting for the background sweep. The exception is a write that re-points nothing (the same `prUrl` and `prNumber` the task already holds, on a row whose `pr_state` is non-null): that is treated as a no-op, and both the clear and the resolve are skipped so the card's PR pill does not blank and come back. See [PR linking](../pull-requests/pr-linking.md#where-pr-state-is-persisted).

`profile` is **mutually exclusive** with `model` / `effort` / `permissionMode` / `runMode:
"agent_override"` (and the task's `agent_override`): setting a profile clears the pins and forces
`runMode: "column_settings"`, and setting any pin clears the profile, so passing both in one call is
rejected rather than silently discarding one side. An unknown profile name is an error, not a fall
back to Default.

The mirror case is rejected too: a pin alongside `runMode: "column_settings"`, since a pin already
implies `"agent_override"`. The check is on truthiness, not presence, so the empty-string CLEAR
sentinel still pairs legally with `"column_settings"` - clearing a pin and following the columns
agree, and that is the natural way to write "stop pinning this and go back to the columns".

## kangentic_link_pr

Authoritatively resolve and link the pull request for a task through the repository's PR host (GitHub via `gh`, Azure DevOps via `az`, GitLab and Bitbucket through the sign-in saved in Backlog > Import Tasks), walking the confidence ladder in `docs/integrations/pull-requests/pr-linking.md`: PR number, worktree branch, commit, stored branch, pushed branch, remote tip. Unlike the terminal-scraping auto-linker, this finds PRs opened by a human, the web UI, `git push`, scripts, or the host API, and works even when the task has no live session. Re-running refreshes the linked PR's state (`open`/`draft`/`merged`/`closed`) and merge readiness (`ready`/`failing`/`blocked`/`conflicting`/`queued`/`running`/`unknown`, see [PR connector model](../pull-requests/connector-model.md#merge-readiness)). Use after opening a PR, or to backfill a task whose PR was never linked.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `taskId` | string | Yes | Task ID (numeric display ID or full UUID) |
| `branch` | string | No | The remote branch the work was pushed to (the PR source branch). Recorded as the task's `pushed_branch` before resolving. A task with no worktree has nothing to search by until a push is recorded, so pass this when the auto-capture from the agent's own `git push` did not fire |
| `prUrl` | string | No | A pull request to make the task's own, in this repository or another. Recorded as `pr_url` and `pr_number` before resolving. A URL that is not a GitHub, GitLab, Azure DevOps or Bitbucket pull request is refused |
| `project` | string | No | Project selector to target a different project |

A `prUrl` in a repository none of the project's remotes name is pinned: every later resolve reads it by its URL alone and never replaces or clears it (see [PR linking](../pull-requests/pr-linking.md#a-pull-request-in-another-repository)). When the resolver finds nothing for an explicit `prUrl`, the link is kept and the reply is a refusal naming the URL. An issue link to that same pull request is removed, so the card shows it once. Any other pull request the task relates to is a link, through `kangentic_link_issue`.

Returns the linked PR (number, url, state, merge readiness) on success. The reply's `, merge <readiness>` note is left off for a merged or closed PR (`prReadinessNote`, `src/main/pr/pr-readiness-note.ts`, shared with the linker's log line), since only an open or draft PR has a merge to be ready for. A merged PR used to read "merged, merge unknown", which an agent took as a merge still in doubt. "Searched and found nothing" is a normal result naming the anchors it searched by. "Nothing to search by" (no PR number, worktree, branch, commit, or pushed branch on the task) is a refusal with `isError: true` that names the two remedies: pass `branch`, or set `prUrl` / `prNumber` with `kangentic_update_task`. A resolver that is unavailable or errored transiently is a refusal too.

## kangentic_link_issue

Links a tracker issue to a task, or takes one off. The card and task detail show each linked issue, and `/pull-request` writes `Fixes #n` for the task's GitHub issues in its repository. `issue` is an issue URL (GitHub, GitLab, Azure DevOps, Jira, Linear or Trello) or `#123`, which resolves against the project's GitHub or Azure DevOps remote: a GitHub issue, or an Azure DevOps work item. The title is read with the agent user's own `gh` or `az` sign-in, or the site's saved Backlog sign-in for Jira, Linear, GitLab and Bitbucket. A title that cannot be read leaves the link saved without one, and a pass each time the project opens fills it in. An issue the tracker says does not exist is refused. An Azure DevOps work item links once, whether its URL carries the project's name or its GUID. A pull request that is not the task's own (one it sent to another repository, or one it depends on) links like an issue: a GitHub or Bitbucket PR shows as `#n`, a GitLab merge request or an Azure DevOps PR as `!n`, the card draws the tracker's logo and the title, and `/pull-request` never writes `Fixes` for it. A GitLab issue or merge request links on gitlab.com and on a self-managed server connected in Backlog > Import, path prefix included. One on a server with no saved sign-in is refused as not an issue link. Until the boot read of the saved sign-ins finishes, a self-managed server's merge request reads as an issue for that moment. A Bitbucket Data Center PR is not read as a link, since the link parser knows bitbucket.org only. A Bitbucket issue is refused: bitbucket.org has none. A Bitbucket PR the saved sign-in cannot see answers 404 and is refused as not found, as a GitLab one is. The task's own pull request is refused, since the card shows it already. Nothing is written to the tracker.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `taskId` | string | Yes | Task ID (numeric display ID or full UUID) |
| `issue` | string | Yes | An issue URL, a pull request URL that is not the task's own, or `#123`. With `remove`, the linked issue's URL or its shown id (`#123`, `ENG-12`) |
| `remove` | boolean | No | Take the issue off the task instead of linking it. A bare id the task holds in two repositories (`#12` in each) is refused with both URLs listed; pass the URL of the one to remove |
| `project` | string | No | Project selector to target a different project |

`kangentic_get_current_task` and `kangentic_find_task` print a task's links in an `Issues:` section. A pull request or merge request linked as an issue is marked `[pull request]`.

## kangentic_move_task

Move a task to a different column, optionally placing it at a chosen slot in that column. Triggers the same lifecycle as a UI drag: spawning/suspending agents, creating/cleaning up worktrees, and running the columns' automations. Moving to the Done column auto-archives the task, and moving OUT of Done un-archives it again so it returns to the board. Moving to To Do kills the session, removes its records and session folders, removes the worktree, and drops the PR link of a task that did its own work.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `taskId` | string | Yes | Task ID (numeric display ID or full UUID) |
| `column` | string | Unless `board` names another board | Target column name (case-insensitive, e.g. `"Review"`, `"Done"`), or `"next"` for the column after the task's current one. A column literally named "next" wins. |
| `position` | number | No | Zero-based ordinal slot among the column's tasks (not a raw stored position); the tasks at and below it shift down. Clamped to the column, so a value past the end lands last. Repositioning within the task's current column counts slots among the other tasks there, so 0 is the top. Omit to append to the end of the column, which is the default. It does nothing useful on a move into Done, which archives the task. |
| `message` | string | No | A message for the agent in the destination column (up to 20,000 characters, line breaks kept). It is delivered once that agent's turn ends, after the column's own On task enter automations, so the move and its hand-off are one call: a separate `kangentic_send_session_message` cannot reach a session the move itself is suspending or starting. When no agent runs where the task lands (a column that starts none, a paused agent), the message is held for the task's next agent ([Held messages](../../architecture/sessions/held-messages.md)); a move into Done holds nothing and drops it. When the move resumes the task's main conversation after isolated column sessions, a message leaves those sessions' final messages out of the return recap, since it usually repeats the last one ([Resume](../../architecture/sessions/resume.md)). Refused on a move that stays in the task's column, except from the task's own agent (see below). |
| `board` | string | No | Name or id of another board of the project to move the task to. Its id, number, worktree and conversation stay. Without `column` it lands in the column of the same name there, or else of the same role (To Do or Done). With neither, the move is refused and the reply lists that board's columns. |
| `project` | string | No | Project selector to target a different project |

Naming the task's **current** column together with `position` repositions it in place. That path
does not change the task's column, session, worktree, or `session_id`, and it
deliberately does not run the move lifecycle at all - so it cannot disturb a drag the user has in
flight for the same card. Repositioning counts slots among the *other* tasks in the column, so
`position: 0` is the top and the highest legal slot is one less than the column's length; moving
*into* a different column counts slots among that column's existing tasks, where the column's length
is the appending slot.

In a column with an [agent limit](column-tools.md#kangentic_update_column) the order is the column's
line, and `position` is a slot as the board draws it: running agents on top, then tasks in line, then
paused tasks and tasks with no agent. A slot above the running agents lands first in line, and one
among the paused tasks lands last in line. The reply's `position` is the slot it landed in.

`position` has no useful effect when moving into Done, which archives the task and takes it off the
board.

A move from a Command Terminal, or from a client outside Kangentic (its MCP URL names no session),
counts as the owner's for a row's Frequency. From a task's session, a move made in a turn the owner
started (they typed into the calling session) counts as the owner's, and one made in a turn the
board started does not. Kangentic decides it from the calling session and its transcript, so the
call takes no parameter for it ([Automation tools](automation-tools.md)).

Naming the task's current column with no `position` moves nothing and answers `Task "<title>" is
already in <column>.` That is a success, not an error, so an agent that repeats a move it already
made gets a harmless answer. A `message` on that call is refused for any caller but the task's own
agent, which gets the same answer plus "Nothing moved, so the message was not sent."

`column: "next"` resolves from where the task is now. For the task's own agent it is first checked
against the column the agent's current turn began in: the turn's start, from its spawn or from new
input (`SessionManager.workTurnStartedAt`), and the column the task's last recorded move before that
instant took it to (`TaskMoveRepository.columnAt`). A plan approval does not move that start. When
the task has since left that column, "next" is refused, because the agent judged the earlier
column's work done and "next" from the new one would skip a column. That happened to #919: its
plan approval moved it from Planning to Executing while the same turn carried on, and the turn's
"next" landed it in Code Review. The refusal names both columns:

- In a column that carries the session on (main, resumes its conversation): `#919 already moved
  from Planning to Executing, so this turn is doing Executing's step now. When that work is done,
  move it with column "Code Review".` A workflow task is also told it can end its turn and let the
  workflow move it.
- In a column that ends the session (Done, To Do, no agent, isolated or always fresh), such as a
  repeated "next" after the agent's own move: `#919 already moved from Executing to Code Review.
  Your session ends when this turn does.`

Another task's agent, a caller with no session, a session with no turn yet, and a task with no
recorded move by the turn's start resolve "next" as before. A column named outright is never
refused this way. Any move under a live turn counts, a person's drag or an automation's included,
even when the destination's column message reaches the agent inside that same turn: the turn
began in the earlier column, and the refusal names the column to move to.

When the task's own agent moves it and the move ends that agent's session (Done, a column with no
agent, an isolated or always-fresh column, an agent or model change), the session ends only after
the turn that made the call, up to 30 seconds. The call and its result then stay in the agent's own
conversation, so a later resume of that conversation does not make the move again. The reply tells
the agent: "Your session ends when this turn does." for Done or a column with no agent, and "If
<column> starts a session of its own, yours ends when this turn does." otherwise. See
[A call that ends the caller's own session](../../architecture/sessions/suspend-and-cleanup.md#a-call-that-ends-the-callers-own-session).

An agent's move of another task into To Do or Done answers to the [running-work guard](#running-work-guard).

To re-sequence several tasks at once, use [kangentic_reorder_tasks](#kangentic_reorder_tasks).

## kangentic_reorder_tasks

Set the order of tasks within one column, top to bottom, in a single atomic call. This is the tool
for sequencing a column by priority or execution order ("order To Do so the auth work comes first").

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `column` | string | Yes | Column name whose tasks are being reordered (case-insensitive) |
| `taskIds` | string[] | Yes | Task IDs (numeric display IDs or full UUIDs), in the order they should appear from the top, at least one. Every ID must already be in that column. |
| `board` | string | No | Name or id of the board, when the project has several ([which board a tool acts on](board-tools.md#which-board-a-tool-acts-on)). |
| `project` | string | No | Project selector to target a different project |

**Prefix semantics.** The listed tasks take the top slots in the order given; any task in the column
you do not list keeps its relative order below them. So passing every ID sets the column's full
order, and passing three IDs pins those three to the top. Being a prefix rather than a strict
full-list contract is what makes the call safe against a live board: a task created between your
read and your write simply sinks below the ones you named instead of failing the call.

Read the current order first with [kangentic_list_tasks](task-read-tools.md#kangentic_list_tasks) or
[kangentic_get_column_detail](column-tools.md#kangentic_get_column_detail).

Reordering never changes a task's column and never suspends or otherwise touches a session or
worktree - use [kangentic_move_task](#kangentic_move_task) to change a task's column. In a column
with an [agent limit](column-tools.md#kangentic_update_column) the order decides which waiting task
starts next. Running tasks stay on top whatever the order says, and a paused task keeps the place it
was given for when it resumes. An ID that names a task in another column (or an archived one) is rejected rather
than silently moved. Duplicate IDs are rejected too.

Returns the column's resulting order, as the board draws it, as `{ id, displayId, position }`
entries; the rendered message echoes the first 25 display IDs.

## kangentic_delete_task

Permanently delete a task from the board. Removes the task, its attachments, its session records, and the session folders they name. The associated worktree and branch may also be cleaned up. This cannot be undone.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `taskId` | string | Yes | Task ID (numeric display ID like `"42"` or full UUID). |

Find task IDs with `kangentic_find_task` or `kangentic_search_tasks`.

An agent's delete of another task answers to the [running-work guard](#running-work-guard).

### Running-work guard

An agent cannot end another task's running work on its own. An agent deleted four tasks it had filed, after folding their work into its own commit, and one of them had a live agent and its own branch. Nothing refused, and both went.

Running work is any of these, read at the call from the session registry and git, never from `task.session_id`, which outlives a natural exit:

- A live agent: a running or queued session, or a spawn still in flight.
- Commits in its worktree not on its base branch (`resolved_base_branch`, else the task's base, else the project default). `origin/<base>` is tried before `<base>`. A rebase-merged commit does not count. A squash-merged one does, which errs toward asking.
- Uncommitted files in its worktree.
- A worktree git cannot read, or commits nothing could count: a base that resolves on neither ref form, or a folder that is gone while the row still names it and its branch. The guard fails closed, because a delete cannot be undone.

| Call | Refused for |
|------|-------------|
| `kangentic_delete_task` | All four |
| `kangentic_move_task` to the To Do role column, renamed or not, except from another board's To Do, which resets nothing | All four, until [the owner approves it](#approving-a-reset) |
| [kangentic_send_workflow_task_to_todo](workflow-tools.md#kangentic_send_workflow_task_to_todo) | The same as a move to To Do |
| [kangentic_start_workflow](workflow-tools.md#kangentic_start_workflow), when a started task in it waits for another | Any such task, until the owner approves it |
| `kangentic_move_task` to Done | A live agent, uncommitted files, a worktree git cannot read. Not commits, counted or not: Done keeps the branch and the conversation, and moving the task back resumes it. |
| [kangentic_run_automation](automation-tools.md#kangentic_run_automation) on a Move to column row aimed at To Do or Done | The same as the move |

The error is a recoverable `isError` result that names what would be lost, says nothing changed, and tells the agent to ask the user:

```
Refused: #12 "Fix the importer" has running work: a live agent and 3 commits on task/importer not on main. Deleting it would end that work, so nothing was changed. Ask the user what to do. Only they can delete it, from the board. Do not retry this or work around it.
```

No parameter overrides it, since an agent could set one on its own. A person's own delete or drag is the confirmation. Those never reach this guard, and neither does the phone: `CommandContext.callerKind` is `'agent'` only where an MCP tool builds the handler's context, never from a parameter. A caller with no task, such as a Command Terminal or an outside MCP client, is still an agent. A context that cannot read a task's running work refuses the call too, and so does a read that throws. That refusal says the task's running work could not be read, whatever the task holds.

Allowed: a task with nothing above, and a task's own agent acting on its own task, in its main session or an isolated column's. A task with no `worktree_path` has no commits to lose here, because this guard reaches the branch only through that field. A phone's To Do move counts such a task's kept branch itself (`probeKeptBranch`), since the next launch deletes it. A row that names a folder now gone, with a branch, is refused for a delete or a To Do move. Its commits were never counted, and the teardown deletes that branch next. A Done move goes ahead, since Done keeps the branch.

Other paths to the same teardown do not reach another task's work. There is no agent move to the Backlog, since `BACKLOG_DEMOTE` is renderer IPC and "Backlog" is not a column. [kangentic_move_task_to_project](project-tools.md#kangentic_move_task_to_project) asks the owner before it moves a task that has a session, a worktree on disk or an earlier conversation outside To Do. [kangentic_delete_workflow](workflow-tools.md#kangentic_delete_workflow)'s `deleteNeverStarted` deletes only a task with no session, worktree or session record. A Move to column row at a turn end acts on the task whose own turn ended, as the column's author configured it. It is not guarded: a turn-end row aimed at To Do or Done tears down that task's worktree whatever it holds.

#### Approving a reset

A call that only resets tasks to To Do can go ahead once the owner says yes in the conversation it came from (`src/main/running-work-approval/`, #1431). The first call changes nothing and returns the question for the agent to put to its owner:

```
This resets 2 running tasks. Any progress will be lost.
- Task #212
- Task #214
Do you want to proceed?
```

The agent asks, with its question tool when it has one, and makes the same call again. Kangentic reads the answer from the agent's transcript. It is never a tool parameter.

Two callers may ask: a Command Terminal, and a task's agent in a turn its owner started. Kangentic must also be able to read the agent's messages back (`canReadTurnUserMessages`, Claude today). Every other caller gets the refusal above, and so does a task's delete, a move to Done or `kangentic_run_automation`.

The same reading of the owner's yes guards deleting a [board](board-tools.md#kangentic_delete_board), a [group](group-tools.md#kangentic_delete_group) or a [project](project-tools.md#kangentic_delete_project), and [moving a started task to another project](project-tools.md#kangentic_move_task_to_project). Each of those is a question of its own, which has to state that act.

- **Where it reads.** The reply carries a random marker. Kangentic finds the tool result that holds it, in the last 4 MB of the transcript, and reads only what came after. Text Kangentic or another agent typed into the session never counts. The phone's and dictation's does.
- **What counts as yes.** The owner's last reply decides. It has to be a plain yes, such as "yes, go ahead", and what the agent showed just before it has to name every task as `#212` and say "reset". In a box of several questions, only the question's own text counts. An answer to some other question box is skipped. A condition ("yes, but leave #214 running"), a question or a change of mind ("yes... no, cancel that") is not a yes, and the agent asks again.
- **Anything else.** A reply that starts with "no" ends the question. Any other reply, or an Esc, changes nothing and the agent is told to ask again. With no answer yet after 3 seconds, it is told so and the question stays open. When the conversation cannot be read, it asks again under a new marker.
- **One question for one request.** Calls made within 2 minutes of each other join one question, whose last reply lists every task. Each task uses the yes once.

Open questions live in memory. A restart, `/clear`, or the end of the session drops them, and the agent asks again.

#### What the guard does not see

The guard stops a tool call. An agent with a shell can still run git. It reads once, at the call. A drag that lands after the read and before the move takes the task lock is not seen. The own-task exemption trusts the caller segment of the MCP URL, as the send guards do. A process that holds the per-launch token and names a session of the target task in its URL is treated as that task's own agent and skips this check. See [How the MCP server works](how-it-works.md#security).

## kangentic_remove_task_attachment

Remove one attachment by its attachment ID, from a board task or a backlog item - the ID alone determines which surface owns it. This cannot be undone.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `attachmentId` | string | Yes | Attachment UUID (board `task_attachments.id` or backlog `backlog_attachments.id`) |

Find attachment IDs with `kangentic_query_db`, e.g. `SELECT id, filename, task_id FROM task_attachments` for board tasks, or `SELECT id, filename, backlog_task_id FROM backlog_attachments` for backlog items.
