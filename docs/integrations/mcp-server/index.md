# MCP server

## Server

* [How the MCP server works](how-it-works.md) - How the in-process MCP HTTP server authenticates (per-launch X-Kangentic-Token, loopback bind, DNS rebinding allowlist, caller URL segment), how each agent CLI receives its config, how tool annotations drive plan-mode approval, and the enable switch, permissions and 401/404 troubleshooting.

## Tasks and board

* [Task tools](task-tools.md) - Parameters and guards for creating, updating, moving, reordering, deleting and PR-linking board tasks over MCP: kangentic_create_task's call-time override validation, cross-project routing check, branch conflict guard and 500-task cap, update_task description edits, move_task slots and message hand-off, and the guard that refuses an agent's teardown of another task's running work, or asks the owner first when it only resets the task.
* [Task read tools](task-read-tools.md) - Read-only MCP tools for tasks and board totals: list_tasks ordinal positions, find_task by display ID, branch or PR number with Knowledge Graph lines, get_task_report's route, commits and per-file changes, get_current_task from a worktree, board_summary label vocabulary, palette and priority scale, and get_task_stats and get_usage_stats cost, token and subagent fan-out figures.
* [Search tools](search-tools.md) - kangentic_search's unified keyword and semantic search over tasks, backlog, session events, conversations, commits and projects, with groupBy task and relatedToTask rankings, the Ask caller's four-search budget, and the board-scoped kangentic_search_tasks.
* [Column tools](column-tools.md) - Reading and editing board columns over MCP: list_columns and get_column_detail output, update_column and create_column parameters (autoSpawn, session track, planApproval, the first message and its Condition, model and effort overrides), the cross-project no-reconcile rule, and what delete_column refuses.
* [Backlog tools](backlog-tools.md) - MCP tools for the backlog staging area: list_backlog filters, promote_backlog into a board column with attachment copying, the replace-versus-additive rules for labels and attachments in update_backlog_item, and delete_backlog_item.
* [Board profile tools](profile-tools.md) - Board Profiles over MCP: named per-column agent, model and effort presets stored in kangentic.json and keyed by column name, the omit, null and value three-state rule, merge versus replaceColumns, and the live-session effects of editing or deleting a profile.
* [Prompt tools](prompt-tools.md) - Saved prompts over MCP: list, create, update and delete the Prompts menu's entries, addressed by name or id, with a team or personal scope, built-in starters that save only what changed and hide on delete, unique names, Lucide icon names with closest-name refusals, and 1-based menu positions.
* [Artifact tools](artifact-tools.md) - MCP tools for local artifacts: kangentic_artifact_save writes an HTML page, any single file, or a canvas.json canvas as a version (one per agent turn) under the project's .kangentic/artifacts folder (on the host for an SSH project), kangentic_artifact_original saves the app's page from the agent's browser as the Original a design starts from, kangentic_artifact_kit keeps that page's stylesheet and markup in the project's design kit for the agent to draw from, kangentic_artifact_list and kangentic_artifact_read name its versions and the folder they are in, kangentic_artifact_picture writes a PNG of a board or a part of one, or runs steps to check a prototype's motion, kangentic_artifact_rename and kangentic_artifact_delete change or remove one, kangentic_artifact_open switches the task window's Artifacts view to it, kangentic_artifact_notes relays the owner's pick or notes on a version to the task's Design agent, and kangentic_design_guide keeps the owner's words about how designs are presented as a rule in the design guide.
* [Design routing](design-routing.md) - Who draws a design when Settings > Artifacts names a Design agent: the rule (messages flow down, so only a task's own agent briefs its Design agent), the four caller roles read from the session, where the MCP server says the rule (server instructions, artifact tool descriptions, tool answers, the send's agent parameter and its refusal), the evaluation-only switch, the measured results that picked the wording, per model and effort, and what starting a Design agent costs.
* [Project tools](project-tools.md) - How the optional project parameter routes any MCP tool call to another registered project, the response prefix that confirms where a call landed and its exceptions, kangentic_list_projects, kangentic_register_project (an existing git folder, local or on the caller's SSH host, its kangentic.json applied at registration, the base branch it picks), and kangentic_move_task_to_project (To Do tasks only, rolled back if an attachment fails to copy).

## Automation and workflows

* [Column automation tools](automation-tools.md) - Column automations over MCP: the five automation types and their fields, the condition (agent or text, with ! and one pattern per line) and maxRuns guards, which rows can never run and why, and the list_automations, set_automations, get_automation_runs and run_automation tools.
* [Workflow tools](workflow-tools.md) - Workflows over MCP: routes, Waits and blockers, the task lock while a workflow runs, save, start, pause, resume, rename and delete, adding, linking and rerouting tasks, and request_project_access for a workflow's own agent.

## Sessions and diagnostics

* [Session tools](session-tools.md) - MCP tools for inspecting and steering agent sessions: list_sessions, get_transcript formats and views, session files, events and activity intervals, send_session_message delivery modes, resume_task, wait_for_turn, held messages and loop guards, mark_background_service, get_shell_output, switch_account, and reserve_dev_ports and check_dev_ports.
* [Diagnostics tools](diagnostics-tools.md) - Read-only MCP tools for debugging Kangentic itself: query_db under query_only, tail_logs, get_recent_crashes, get_process_metrics, get_ipc_log (needs developer.recordIpcTraffic) and list_worktrees with ahead and behind counts.

## Browser

* [Browser panes](browser-panes.md) - How agents open, list, close, pop out and resize the embedded Browser pane over MCP: the policy that makes it the only browser an agent drives, surface handles and surface-gone, the one-surface-per-task rule with its offscreen lane fallback and hand-off, Command Terminal panes, a Design agent's hidden page, Browser automation gating, passkeys going to a virtual authenticator while an agent drives, set_viewport's zoom-to-fit emulation, and throttle's network, CPU and per-URL slowdowns.
* [Browser actions](browser-actions.md) - The kangentic_browser_* tools that act on the loaded page: navigate, screenshot, DOM queries, console, network, click, type, keypress, drag, scroll, file drop, dialogs and eval, with their parameters, capability tiers and error kinds.

## Development

* [Dev-only inspection tools](devtools.md) - The dev-only kangentic_devtools_* MCP tools for inspecting a running preview instance: store and engine state, DOM and React queries, event-loop lag, scroll latency, terminal forensics and PTY input, and the gates that keep them out of production builds.
