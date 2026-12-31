---
type: Reference
title: How the MCP server works
description: How the in-process MCP HTTP server authenticates (per-launch X-Kangentic-Token, loopback bind, DNS rebinding allowlist, caller URL segment), how each agent CLI receives its config, how tool annotations drive plan-mode approval, and the enable switch, permissions and 401/404 troubleshooting.
tags: [mcp, server, security, discovery, config]
sources:
  - resource: src/main/agent/mcp-http-server.ts
  - resource: src/main/agent/mcp-http/annotations.ts
  - resource: src/main/agent/mcp-http/caller-url.ts
  - resource: src/main/agent/mcp-http/caller-task.ts
  - resource: src/main/agent/mcp-http/workflow-agent-scope.ts
  - resource: src/main/agent/mcp-http/answer-search-trace.ts
  - resource: src/main/agent/mcp-http/tool-call-logging.ts
  - resource: src/main/agent/mcp-http/tool-result.ts
  - resource: src/main/pty/readers/wsl-mcp-relay.ts
  - resource: src/main/agent/shared/kangentic-mcp-server.ts
  - resource: src/main/agent/commands/column-resolver.ts
  - resource: src/main/agent/commands/column-enums.ts
  - resource: src/main/agent/commands/task-ordering.ts
  - resource: src/main/agent/commands/running-work-guard.ts
  - resource: src/main/agent/commands/task-resolver.ts
  - resource: src/main/agent/commands/bounded-tail-read.ts
  - resource: src/main/agent/commands/attachment-input.ts
  - resource: src/main/ipc/helpers/task-running-work.ts
  - resource: src/main/agent/shared/git-exclude.ts
  - resource: src/main/ipc/handlers/sessions.ts
  - resource: src/main/agent/adapters/claude/trust-manager.ts
  - resource: src/main/agent/adapters/claude/repository-root.ts
  - resource: src/main/agent/adapters/codex/trust-manager.ts
  - resource: src/main/agent/adapters/gemini/trust-manager.ts
  - resource: src/main/agent/adapters/qwen-code/trust-manager.ts
  - resource: src/main/agent/adapters/grok/trust-manager.ts
  - resource: src/main/agent/adapters/antigravity/trust-manager.ts
  - resource: src/renderer/components/settings/mcp-tool-manifest.ts
    title: MCP_TOOL_MANIFEST
---
# How the MCP server works

## Overview

Kangentic exposes a [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server that gives spawned agents tools to interact with the Kanban board. Agents can create tasks, search the board, view session statistics, and more - all through structured tool calls during their work.

Most supported agents are wired automatically; the mechanism differs per CLI. See [Discovery](#discovery) for the per-adapter delivery table.

This enables a key workflow: while working on a task, an agent identifies follow-up work (bugs, refactoring opportunities, improvements) and creates Kangentic tasks for them directly, without the user manually entering each one.

## How It Works

### Architecture

```
A Kangentic-spawned agent calls an MCP tool (e.g. kangentic_create_task)
  -> HTTP POST http://127.0.0.1:<port>/mcp/<projectId>
     (X-Kangentic-Token header, JSON-RPC body)
  -> In-process MCP HTTP server in Electron main (mcp-http-server.ts)
  -> Per-request McpServer + Streamable HTTP transport
  -> Tool handler runs in the same HTTP request against project DB
  -> Response returned in same HTTP request (no SSE, no file polling)
  -> Board refreshes via IPC event + toast notification
```

### Components

| Component | File | Purpose |
|-----------|------|---------|
| MCP HTTP Server | `src/main/agent/mcp-http-server.ts` | In-process Node `http` server using `@modelcontextprotocol/sdk` Streamable HTTP transport. Binds 127.0.0.1 by default (configurable via `mcpServer.bindAddress`), random `:0` port, random per-launch token validated via `X-Kangentic-Token` or `Authorization: Bearer`. See [Network Access](#network-access). |
| Task Tools | `src/main/agent/mcp-http/task-tools.ts` | Board/task/column mutations + related reads (`kangentic_create_task`, `kangentic_move_task`, `kangentic_reorder_tasks`, `kangentic_update_task`, `kangentic_link_pr`, `kangentic_link_issue`, `kangentic_update_column`, `kangentic_create_column`, `kangentic_delete_column`, `kangentic_delete_task`, `kangentic_list_columns`, `kangentic_find_task`, `kangentic_get_current_task`, etc.). |
| Label and Priority Schema | `src/main/agent/mcp-http/label-priority-schema.ts` | The zod schemas and guide text for the `labels` and `priority` parameters, shared by the task, backlog and workflow tools. The label guide is built from the shared label palette, and a priority is an index into the project's own scale, so no tool hardcodes one. |
| Spawn Override Validation | `src/main/agent/mcp-http/spawn-override-validation.ts` | `validateSpawnOverrides`: checks a task's agent, model and effort pins at call time against `agentRegistry` and the discovered `AgentCapabilities`, so a typo is refused when the agent makes it instead of hours later at spawn. An agent that lists no values accepts any. See [Task tools](task-tools.md). |
| Profile Tools | `src/main/agent/mcp-http/profile-tools.ts` | Board Profile read + authoring (`kangentic_list_board_profiles`, `kangentic_create_board_profile`, `kangentic_update_board_profile`, `kangentic_delete_board_profile`). Entries are keyed by column NAME so a profile can be copied between projects; see [Board Profiles](profile-tools.md#board-profiles). |
| Automation Tools | `src/main/agent/mcp-http/automation-tools.ts` | Column automation read, write, run log, and re-run (`kangentic_list_automations`, `kangentic_set_automations`, `kangentic_get_automation_runs`, `kangentic_run_automation`). See [Column automations](automation-tools.md#column-automations). |
| Artifact Tools | `src/main/agent/mcp-http/artifact-tools.ts` | Registers the ten `kangentic_artifact_*` tools and `kangentic_design_guide`, with their input schemas, over the handlers in the next two rows. See [Artifact tools](artifact-tools.md). |
| Artifact Commands | `src/main/agent/commands/artifact-commands.ts` | The handlers behind the `kangentic_artifact_*` tools: save, original, kit, list, read, picture, rename, delete, open and notes. See [Artifact tools](artifact-tools.md). |
| Design Guide Commands | `src/main/agent/commands/design-guide-commands.ts` | The handler behind `kangentic_design_guide`: reads the guide, and changes one rule when the owner's words back it. See [Artifact tools](artifact-tools.md#kangentic_design_guide). |
| Prompt Tools | `src/main/agent/mcp-http/prompt-tools.ts` | Saved prompt read and authoring (`kangentic_list_prompts`, `kangentic_create_prompt`, `kangentic_update_prompt`, `kangentic_delete_prompt`). See [Prompt tools](prompt-tools.md). |
| Workflow Tools | `src/main/agent/mcp-http/workflow-tools.ts` | Plan, start and change a workflow of linked tasks (`kangentic_list_workflows`, `kangentic_get_workflow`, `kangentic_save_workflow`, `kangentic_start_workflow`, `kangentic_pause_workflow`, `kangentic_resume_workflow`, `kangentic_rename_workflow`, `kangentic_add_workflow_task`, `kangentic_link_workflow_tasks`, `kangentic_unlink_workflow_tasks`, `kangentic_set_task_route`, `kangentic_remove_from_workflow`, `kangentic_send_workflow_task_to_todo`, `kangentic_request_project_access`, `kangentic_delete_workflow`). See [Workflows](workflow-tools.md#workflows). |
| Session Tools | `src/main/agent/mcp-http/session-tools.ts` | Session inspection, backlog, read-only SQL (`kangentic_list_sessions`, `kangentic_get_transcript`, `kangentic_get_session_files`, `kangentic_get_session_events`, `kangentic_get_activity_intervals`, `kangentic_query_db`, `kangentic_list_backlog`, etc.). |
| Steering Tools | `src/main/agent/mcp-http/steering-tools.ts` | The write side of the session surface (`kangentic_send_session_message` and `kangentic_resume_task`) plus its debugging read (`kangentic_get_session_messages_sent`). Kept out of `session-tools.ts` because the send needs live main-process singletons (SessionManager, TerminalSubmit) that `CommandContext` does not carry. |
| Turn Wait Tools | `src/main/agent/mcp-http/turn-wait-tools.ts` | `kangentic_wait_for_turn`: waits until a task's agent or its Design agent ends a turn, over the pure wait in `turn-wait.ts`. Registered beside the steering tools because it reads the live activity engine and the send coordinator, which `CommandContext` does not carry. See [Session tools](session-tools.md#kangentic_wait_for_turn). |
| Background Shell Tools | `src/main/agent/mcp-http/background-shell-tools.ts` | `kangentic_mark_background_service`: the calling agent marks background shells it started as services, so they stop holding its session. Acts only on the session in the caller URL, through `SessionManager`, so it is registered beside the steering tools rather than in `session-tools.ts`. |
| Shell Pane Tools | `src/main/agent/mcp-http/shell-pane-tools.ts` | `kangentic_get_shell_output`: the calling agent reads the recent output of the plain shell pane beside its task window or Command Terminal. It reads only the caller's own shell, owned by the session in its MCP URL, and never types into it. See [Session tools](session-tools.md#kangentic_get_shell_output). |
| Session Send Coordinator | `src/main/agent/mcp-http/session-send.ts` | Delivery + guards behind the steering tools: per-target serialization, the sliding-window ceiling, the steer-chain depth backstop, deferred `deliverWhen: "idle"` delivery, and out-of-band provenance recording (the message itself carries no in-band prefix). |
| Project Tools | `src/main/agent/mcp-http/project-tools.ts` | Multi-project discovery (`kangentic_list_projects`), registration of an existing git folder as a project (`kangentic_register_project`), its name, group and place in the left panel (`kangentic_update_project`), and its delete (`kangentic_delete_project`, whose refusals are in `delete-project.ts`). See [Project tools](project-tools.md). |
| Board Tools | `src/main/agent/mcp-http/board-tools.ts` | Create, update and delete a project's boards, through the service the left panel uses (`src/main/project-boards/`). See [Board tools](board-tools.md). |
| Group Tools | `src/main/agent/mcp-http/group-tools.ts` | Create, update and delete the left panel's groups. `left-panel-order.ts` holds the group lookup and the place arithmetic that boards, groups and projects share. See [Group tools](group-tools.md). |
| Owner's Yes | `src/main/agent/mcp-http/owner-deed.ts` | `withOwnersYes`: a board, group or project delete, or a started task's move to another project, runs only once the user's yes is read from the conversation. See [Board tools](board-tools.md#kangentic_delete_board). |
| Register Project | `src/main/agent/mcp-http/register-project.ts` | The logic behind `kangentic_register_project`: its refusals, the base branch choice, applying `kangentic.json` at registration, the SSH host import and the sidebar notice. See [Project tools](project-tools.md). |
| Project Resolver | `src/main/agent/mcp-http/project-resolver.ts` | The per-request `RequestResolver`: the project the URL path names is the default, and a tool's optional `project` argument resolves by id first, then by case-insensitive name. An ambiguous or unknown name is an error that lists the candidates. See [Project tools](project-tools.md). |
| Project Mention | `src/main/agent/mcp-http/project-mention.ts` | Finds where a task's title and description name another registered project, each hit rated strong or weak, for `kangentic_create_task`'s routing check. Pure, with no Electron or database import. The PROJECT ROUTING RULE in the server instructions prints its list of targeting phrases. See [Task tools](task-tools.md). |
| Search Tools | `src/main/agent/mcp-http/search-tools.ts` | The single unified search (`kangentic_search`): tasks, backlog, session events, projects, past conversations (keyword or, with `mode:"hybrid"`, semantic) and commits, with `groupBy: "task"` and `relatedToTask`. The ranking runs in the retrieval worker. The board-scoped `kangentic_search_tasks` lives in `task-tools.ts`. |
| Caller URL | `src/main/agent/mcp-http/caller-url.ts` | Appends the calling session to the MCP URL as a path segment. An `answer-<chatId>` caller is a Knowledge Graph answer run, which the server gives `kangentic_search` alone. A `workflow-<workflowId>` caller is a workflow's own agent. |
| Caller Task | `src/main/agent/mcp-http/caller-task.ts` | The calling agent's own task, looked up once per request from the session in the URL. The browser tools scope their default pane to it, `kangentic_move_task`'s workflow lock lets a task's own agent move it, and the running-work guard exempts an agent's own task from its check. A Command Terminal's session (whose MCP URL names it too) resolves to its slot through `resolveMcpCaller`, never to its synthetic task id: every task-keyed consumer sees no task, and the browser tools key its own surface by its owner key (`callerBrowserOwner`). A task's Design agent keeps the task it designs for as its caller task, with `designAgentFor` set, and `callerBrowserOwner` gives it `design-agent::<taskId>`, so its browser calls reach a hidden page of its own and never the task's pane. |
| Workflow Agent Scope | `src/main/agent/mcp-http/workflow-agent-scope.ts` | For a `workflow-` caller, registers only the read-only tools and the planning tools (save, add task, link, unlink, set route, remove from workflow, request project access), never start, pause, resume, rename, delete or any browser or steering tool. The planning tools lose their `workflow` and `project` arguments and act on the caller's own workflow. `kangentic_get_workflow` reads the caller's own workflow when `workflow` is left out, and the one it names otherwise. |
| Answer Search Trace | `src/main/agent/mcp-http/answer-search-trace.ts` | For an `answer-` caller, enforces the per-question search budget and publishes each search's query and hits, which the Ask handler forwards to the map as a step line and rings. |
| Diagnostics Tools | `src/main/agent/mcp-http/diagnostics-tools.ts` | Read-only product tools backing crash records, persistent console logs, process metrics, IPC traffic recordings, and worktree state. |
| Tool Annotations | `src/main/agent/mcp-http/annotations.ts` | Shared `READ_ONLY_ANNOTATIONS` / `MUTATING_ANNOTATIONS` MCP tool-annotation constants. Every tool in every `*-tools.ts` file declares one of these (see [Tool annotations](#tool-annotations)). |
| Handler Helpers | `src/main/agent/mcp-http/handler-helpers.ts` | What the tool files share around a command handler: `runHandler` reports a handler's throw and returns it as `{ success: false }`, `callHandler` wraps that response as the MCP text result, `withProject` resolves the `project` argument first, and `PROJECT_SELECTOR_DESCRIPTION` is that argument's one description. See [Task tools](task-tools.md). |
| Tool Reporting | `src/main/agent/mcp-http/tool-reporting.ts` | The `mcp_tool`, `mcp_command` and `mcp_request` reporters. `withToolReporting` wraps `registerTool` on every server so a defect a tool callback throws is reported, then rethrown unchanged. See [Error reporting](../../telemetry/error-reporting.md). |
| Tool-Call Logging | `src/main/agent/mcp-http/tool-call-logging.ts` | Logs the arguments the server received for `kangentic_create_task` and `kangentic_update_task`, and records a call that arrived with no `labels` beside a description of `LARGE_DESCRIPTION_WARN_THRESHOLD` (1000) characters or more, so the tool can tell the agent its labels may have been dropped. |
| Server Instructions | `src/main/agent/mcp-http/server-instructions.ts` | Builds the `instructions` string agents read at initialize: the routing rule, that "the X board" can name a project or one of its boards, the long-description label note, which tools put board tasks in a workflow and start it (left out for a workflow's own planning agent, which cannot start one), the rule that a design or a mockup is drawn and never coded, and the BROWSER section (the Kangentic browser is the only browser, naming `mcp__playwright__*`, `mcp__claude-in-chrome__*`, chrome-devtools, puppeteer, computer use and hand-written scripts). The section is omitted while Browser automation is off. The result is kept under `MCP_INSTRUCTIONS_CHARACTER_CAP` (4096, where Claude Code cuts a server's instructions) by shortening the project list. See [Browser panes](browser-panes.md#the-only-browser-an-agent-drives). |
| Browser Tools | `src/main/agent/mcp-http/browser-tools.ts` | Shipped `kangentic_browser_*` MCP tool family driving the embedded Browser pane via in-process CDP (no HTTP bridge, no lockfile). Gated by the global `browserAutomation.*` policy. Its `saveToFile` option writes to the caller's capture folder (next row). |
| Browser Capture Files | `src/main/agent/mcp-http/browser-capture-file.ts` | Writes `saveToFile` captures to a gitignored `.kangentic/` folder inside the caller's working directory, copies them to the host for a remote project, and prunes only its own `screenshot-`, `element-`, `dom-` and `eval-` files. It also writes each screenshot's copy to a `copies/` subfolder of the same captures folder, with a prune of its own. See [Browser actions](browser-actions.md#kangentic_browser_screenshot). |
| Browser Tool Results | `src/main/agent/mcp-http/tool-result.ts` | Maps the browser driver's `{ ok, data }` or `{ ok: false, error }` result to MCP content blocks. A screenshot comes back as an `image` or `resource_link` block, so it does not spend the agent's text budget. A driver's `note` is added as one more text block, and as `pageControlNote` in `structuredContent` when there is any. |
| Usage Tools | `src/main/agent/mcp-http/usage-tools.ts` | Aggregated usage statistics (`kangentic_get_usage_stats`): tokens, cost, burn rate, and by-model / by-agent / by-effort / by-subagent-type breakdowns, per project or app-wide, over the shared time ranges. Reads the same usage-stats service as the in-app dashboard. |
| Command Handlers | `src/main/agent/commands/` | Per-domain handlers shared by the HTTP tools: task, column, profile (`profile-commands.ts`: the four `*_board_profile` commands plus the shared `resolveProfileSelector` used by create/update task), inventory, search, analytics, usage, backlog, handoff, inspect (`get_transcript`, `query_db`), session-files (`get_session_files`, `get_session_events`), activity-interval (`get_activity_intervals`), task-report (`task-report-commands.ts`: `get_task_report`, which reads the completed task view's report and git changes through `CommandContext` callbacks), automation (`automation-commands.ts`: `list_automations`, `set_automations`, `get_automation_runs`, `run_automation`), dev-port (`dev-port-commands.ts`: `reserve_dev_ports`, `check_dev_ports`), account (`account-commands.ts`: `switch_account`), prompt (`prompt-commands.ts`: the saved prompt tools), and workflow (`workflow-commands.ts`: the fifteen workflow tools, thin shells over `src/main/workflows/workflow-service.ts`) commands. |
| Column Resolver | `src/main/agent/commands/column-resolver.ts` | Shared case-insensitive column name to swimlane lookup used by multiple handlers, and the single place that decides how the done column is treated: `listActiveSwimlanes` (Done excluded; search, profiles, task stats, and the post-delete remaining-columns list), `listBoardColumns` / `isBoardColumn` (Done included; the board read tools), and `resolveColumn`'s `includeArchivedDone` and `refuseDone` options, which every by-name lookup of Done goes through. |
| Task Ordering | `src/main/agent/commands/task-ordering.ts` | Pure ordinal-slot arithmetic shared by `handleMoveTask`'s same-column reposition and `handleReorderTasks`: slot clamping, prefix-merge reordering, and ordinal-to-raw-position translation. |
| Column Task Order | `src/main/agent/commands/column-task-order.ts` | A column's tasks top to bottom as the board draws them (`columnTasksInOrder`): by position, or by run group first in a column with an agent limit. The groups arrive through `CommandContext.readRunGroups`. |
| Running-Work Guard | `src/main/agent/commands/running-work-guard.ts` | The refusal an agent's delete, its move into To Do or Done, or its run of a Move to column row aimed at To Do or Done gets when the target task holds running work: a live agent, commits not on its base branch, uncommitted files, or a worktree git cannot read. A move into To Do goes ahead once the owner says yes in the caller's conversation (`src/main/running-work-approval/`). Decision logic over the reads its caller supplies. The reads arrive through `CommandContext.readTaskRunningWork`, built from `src/main/ipc/helpers/task-running-work.ts`. See [Running-work guard](task-tools.md#running-work-guard). |
| Column Enums | `src/main/agent/commands/column-enums.ts` | The valid value sets for a column's enum fields (`COLUMN_ENUM_FIELDS`: `permissionMode`, `sessionTarget`, `sessionSpawnStrategy`, `autoCommandMode`) and the `parseEnumParam` helper that narrows them, shared by the column handlers and the profile handlers. This is the only narrowing on the mobile-bridge path, which routes into `commandHandlers` directly and validates just that `params` is an object, so none of the tool files' zod schemas are in front of it. |
| MCP Config Delivery | Per-adapter, under `src/main/agent/adapters/<agent>/` | Each adapter delivers the per-launch URL + token through its own CLI's mechanism. See the [Discovery](#discovery) table. |
| Trust Managers | `adapters/claude/trust-manager.ts`, `adapters/codex/trust-manager.ts`, `adapters/gemini/trust-manager.ts`, `adapters/qwen-code/trust-manager.ts`, `adapters/grok/trust-manager.ts`, `adapters/antigravity/trust-manager.ts` | Pre-approve the spawn directory so the session is not blocked at startup: Claude in `~/.claude.json` (the repository root too), Codex via `[projects.'<path>'] trust_level` in `~/.codex/config.toml`, Gemini and Qwen via `trustedFolders.json`, Grok via `[folders.'<path>']` in `~/.grok/trusted_folders.toml` (an untrusted folder disables every configured MCP server; Grok's trust cascades to subdirectories, so only worktrees under an undecided root get their own entry), Antigravity via `trustedWorkspaces` in `~/.gemini/antigravity-cli/settings.json` (exact-path entries only - agy does not inherit ancestor trust, and an untrusted workspace disables hook execution). All six leave an explicit user decision alone, in either direction. |
| Board Refresh | `src/main/ipc/handlers/sessions.ts` | Forwards task-created/updated/backlog-changed events to renderer via IPC. |
| Dev-only DevTools | `src/devtools/mcp/register.ts`, `src/devtools/mcp/preview-tools.ts` | Registers the `kangentic_devtools_*` tools when `__KANGENTIC_DEV__` is set. Excluded from production builds at compile time. |

### Discovery

Delivery is per-adapter, because no two of these CLIs accept MCP config the same way. What every path has in common: the URL and token are per-launch, the user's global config is never mutated, and the entry is additive so the user's own MCP servers keep working. An agent on an SSH host is the one exception to the per-launch rule: its messages go through a relay on this computer that posts to the running server with the current address and token, so a restart of the app does not strand it ([SSH hosts](../../platforms/ssh-remote.md)).

| Agent | Mechanism | Token lands in |
|-------|-----------|----------------|
| Claude Code | `--mcp-config <sessionDir>/mcp.json` | session file (gitignored) |
| Codex CLI | `-c mcp_servers.kangentic.*` per-invocation overrides | process env (`KANGENTIC_MCP_TOKEN`) |
| Kimi Code | `<cwd>/.kimi-code/mcp.json`, a stdio relay to this server (see [Bridge scripts](../agents/bridge-scripts.md#mcp-relay-bridgejs)), merged, git-excluded, removed with the folder's last session | process env, which the relay inherits with the URL. With no `node` on this computer the file holds the URL instead, and `bearerTokenEnvVar` names the token's variable ([Kimi Code](../agents/kimi-code.md#kangentic-mcp)) |
| GitHub Copilot CLI | `--additional-mcp-config @<path>` | session-adjacent file |
| Gemini CLI | `mcpServers` in `<cwd>/.gemini/settings.json` (`httpUrl`) | process env: the file holds only `${KANGENTIC_MCP_URL}` and `${KANGENTIC_MCP_TOKEN}` references, and the entry is stripped when the folder's last session exits |
| Qwen Code | `--mcp-config <sessionDir>/mcp.json` (0.16+); `mcpServers` in `<cwd>/.qwen/settings.json` (`httpUrl`) before 0.16 | session file (gitignored) on 0.16+; the project file before, stripped when the folder's last session exits |
| Droid | `<cwd>/.factory/mcp.json` with a stdio relay to this server (see [Bridge scripts](../agents/bridge-scripts.md#mcp-relay-bridgejs)) | process env, which the relay inherits with the URL. The entry is stripped when the folder's last session exits ([Droid](../agents/droid.md#mcp-setup)) |
| Grok Build | `[mcp_servers.kangentic]` sentinel block in `<cwd>/.grok/config.toml` with `${KANGENTIC_MCP_URL}` + `${KANGENTIC_MCP_TOKEN}`, plus `--allow "MCPTool(kangentic__*)"` pre-approval | process env (file holds only var names - the URL too, so the block is fully static) |
| OpenCode | `OPENCODE_CONFIG_CONTENT` env var | process env (local spawns only) |
| Kilo CLI | `KILO_CONFIG_CONTENT` env var, with an `agent.plan`/`agent.ask` allow rule for `kangentic_*` tools | process env (local spawns only) |
| Antigravity CLI | Workspace plugin `<cwd>/.agents/plugins/kangentic/`, whose `mcp_config.json` starts a stdio relay to this server (see [Bridge scripts](../agents/bridge-scripts.md#mcp-relay-bridgejs)); its tools appear from the session's second turn ([Antigravity](../agents/antigravity.md#mcp)) | process env, which the relay inherits with the URL. On a machine with no node, the project file (`serverUrl` + `X-Kangentic-Token` header). The plugin is removed when the folder's last session exits |
| Cursor CLI | `<cwd>/.cursor/mcp.json` entry with `${env:KANGENTIC_MCP_URL}` + `${env:KANGENTIC_MCP_TOKEN}`, plus `--approve-mcps` | process env (file holds only var references; stripped when the folder's last session exits) |
| Oz CLI | `--mcp <sessionDir>/mcp.json` (`url` + `X-Kangentic-Token` header; for a NAT-networked WSL distro, a stdio entry with `command`, `args` and the token in `env`, see [Oz CLI](../agents/oz-cli.md#wsl); built from Warp's docs, not yet run against a real `oz`) | session file (gitignored) |
| Goose CLI | `--with-extension "kangentic:node '<app>/mcp-relay-bridge.js'"`, a stdio relay to this server (see [Bridge scripts](../agents/bridge-scripts.md#mcp-relay-bridgejs)) | process env, which the relay inherits with the URL. Goose saves the flag's command with the session, so a resume passes it only when that list has no relay ([Goose CLI](../agents/goose-cli.md#kangentics-mcp-tools)) |
| Aider, Ollama | Not possible - neither CLI is an MCP client | n/a |

Each adapter declares its row as `kangenticMcp` (`'per-session'` or `'shared-folder'`), and
`tests/unit/kangentic-mcp-delivery.test.ts` drives every real builder to hold the declaration to
what it does. On a machine with no node, Kimi Code answers `'shared-folder'` and Droid and Antigravity keep a URL
their folder's other sessions share: it is written literally into a project file every session in that folder
shares, so the last session to start decides the URL the others read. Gemini's, Grok's and Cursor's files are
static and their URLs are per-process env references, Goose's, Droid's, Kimi's and Antigravity's relay reads its
URL from the session's environment, and Qwen's config is a per-session file, so they are `'per-session'`.
Antigravity cannot be a workflow's agent, since its first turn has no MCP tools
([Antigravity](../agents/antigravity.md#mcp)).

A session's environment is the only source of that URL and token. A Kangentic started from an agent's
terminal holds that agent's pair, and `buildSpawnEnv` drops both unless the spawn sets its own, so
no session or shell acts on the outer Kangentic's board.

A project-file row's entry is held per session (`SharedFolderHolds`, keyed by the session's own id
and recording the folder the build wrote), and the folder's last session to end strips it. A
session that ends while a later session of the same task runs releases only its own hold.

The project-file rows (Gemini, Qwen, Droid, Grok, Antigravity, Cursor) are additionally hidden from git while untracked: when Kangentic creates the file, the builder seeds it into the local `.git/info/exclude` so it never shows in `git status` and cannot ride a `git add -A` (shared mechanism in `src/main/agent/shared/git-exclude.ts`; a pre-existing user file keeps its git visibility).

Full per-adapter detail, including the Codex quoting contract and the Gemini folder-trust requirement, lives in each agent's concept, listed in the [agents index](../agents/index.md).

#### Claude Code

Claude Code supports a `--mcp-config` flag that accepts a path to a JSON file containing MCP server definitions. Kangentic uses this to deliver its MCP server config without modifying `.mcp.json` (which may be tracked in git). When Kangentic spawns a session:

1. `CommandBuilder.createMergedSettings()` writes the kangentic MCP server config to `.kangentic/sessions/<sessionId>/mcp.json`. The entry is an HTTP MCP server pointing at the per-launch URL `http://127.0.0.1:<port>/mcp/<projectId>` with the `X-Kangentic-Token` header containing the per-launch token. In the same gated block it also appends `mcp__kangentic` to the merged settings' `permissions.allow` (append-if-absent) so the spawned agent does not prompt for kangentic tools in default mode (see Permissions).
2. `CommandBuilder.buildClaudeCommand()` adds `--mcp-config <path>` to the CLI command
3. `ClaudeAdapter.ensureTrust()` (`ensureClaudeSpawnConfig()`) adds "kangentic" to `enabledMcpjsonServers` in Claude's state file (`~/.claude.json`, or the `.claude.json` inside `CLAUDE_CONFIG_DIR` when that is set), in the same write that trusts the working directory and the repository root it belongs to
4. Claude Code starts, reads both `.mcp.json` (user servers) and the `--mcp-config` file (kangentic), and connects to the in-process HTTP MCP server over loopback. No child process is spawned for kangentic itself.
5. Claude Code calls `tools/list` and discovers all kangentic tools

This approach keeps `.mcp.json` completely untouched - no injection, no cleanup, no git noise. The `--mcp-config` flag is additive (not `--strict-mcp-config`), so user-configured servers like context7 continue to work normally. The token is rotated on every Kangentic launch, so a stale `mcp.json` from a previous run cannot be reused.


## Tool list and annotations

Each tool family has its own concept, listed in the [MCP server index](index.md). The
**Settings -> MCP Server** panel lists every tool in one collapsible group per
category. Every visit opens with each group open except Diagnostics, which starts closed. Each
tool's cell deep-links to that tool's entry on the live docs page
(`https://kangentic.com/mcp-server/`, anchored by the tool name), opening it in the default
browser, and its tooltip says what the tool does. A Documentation row above the groups opens
the page itself.

### What the tool list costs an agent

Measured on 2026-12-04 for #1069, against a packaged build. The full list was 94 tools and about
211 KB of names, descriptions and input schemas. It is 110 tools in 0.73.1, which the figures below
predate. A dev build (`npm start`) also registers the
`kangentic_devtools_*` tools, so it costs more. What an agent pays depends on whether its CLI
defers MCP schemas:

- **Gemini CLI sends every schema.** On Gemini CLI 0.67.0 with `gemini-3.8-flash`, a one-line
  first prompt read 69,179 prompt tokens with the server and 10,408 without it. That is about
  58.8k tokens for Kangentic, at about 3.6 characters per token. The Gemini API is stateless, so
  the CLI sends the declarations again with each request. A second turn was not measured.
- **Every other wired CLI defers by default** (Claude Code, Codex, Qwen Code, OpenCode, Droid,
  Copilot, Kimi Code, Grok, Warp, Antigravity). It pays for the tool names and the server
  instructions: about 2.5 KB of names and 2.1 to 3.4 KB of instructions, which matches the 1.4k
  tokens measured on Grok in discussion #1072. Codex, Copilot and OpenCode send everything only on
  a model or setting without tool search. Cursor CLI is unmeasured.

After measuring, #1069 cut text that repeated across tools: the `project` selector's description (on 62
tools), the browser tools' `sessionId` and `taskId` descriptions (on 22 each), and
`kangentic_create_task`'s description. That took the list from 211 KB to 196 KB, about 4.1k
tokens less where every schema loads.

Per category after that cut, derived from each category's schema bytes at the measured ratio
(only the total was measured on Gemini):

| Category | Tools | Schema bytes | Tokens where every schema loads |
|---|---|---|---|
| Tasks | 15 | 44,445 | about 12.3k |
| Board | 21 | 50,964 | about 14.2k |
| Workflows | 13 | 23,724 | about 6.6k |
| Sessions | 13 | 22,770 | about 6.3k |
| Browser | 26 | 45,507 | about 12.6k |
| Diagnostics | 6 | 8,814 | about 2.4k |

The table is the snapshot from that cut. The browser family has grown since: on 2026-12-17, after
`kangentic_browser_throttle` landed, its 27 tools measured 52,720 schema bytes, about 14.6k tokens
at the same ratio. Turning off Browser automation saves that much. A few tools carry much of the
rest:
`kangentic_create_task` (12.1 KB) and `kangentic_update_task` (11.8 KB) together cost about 6.6k
tokens, more than the whole diagnostics group twice over.

### Tool annotations

Every registered tool declares MCP `annotations` from the shared constants
in `src/main/agent/mcp-http/annotations.ts`: read-only tools carry
`readOnlyHint: true, idempotentHint: true`; mutating tools carry
`readOnlyHint: false, idempotentHint: false`. Mutating covers both the board/backlog writers
(`create` / `update` / `delete` / `move` / `promote` / `link`) and the `kangentic_browser_*` tools
that change the loaded page (navigate, click, type, keypress, drag, eval). This is load-bearing for
plan mode: Claude Code auto-approves read-only-annotated tools without a permission prompt while
planning, so the plan-mode auto-approval surface for Kangentic's own tools is exactly the read-only
set. Its mutating tools still prompt in plan mode by design (allow rules do not punch through the
plan-mode gate, and the plan tool approval hook, which answers other servers' allowed tools under
automatic plan approval, never covers `mcp__kangentic__*`). The
`tests/unit/mcp-tool-list-parity.test.ts` guard fails the build if a tool is registered without one
of the two shared annotation constants, and separately checks the board/backlog verb prefixes and
the browser capability tiers are annotated mutating.

## Configuration

### Project Setting

The MCP server is enabled by default. To disable it for a specific project:

**Settings > Agent > MCP Server** - toggle off "Allow agents to create tasks via MCP"

When disabled:
- No `--mcp-config` flag is added to the CLI command
- No session `mcp.json` is created
- No CommandBridge is created for sessions

Config key: `mcpServer.enabled` (boolean, default `true`)

### Network Access

Two advanced config keys, both read once at app startup (changing either requires a restart), are not exposed in the Settings UI - set them by hand-editing the global `config.json`: `mcpServer.bindAddress` (string, default `'127.0.0.1'`) is the interface the HTTP server listens on - widening this beyond loopback (`0.0.0.0` for every interface) is what actually exposes the server to other machines; `mcpServer.callbackHost` (string, optional, default unset) is allowlisted alongside `bindAddress` for the DNS-rebinding-protection check (see Security below), so a real client naming that host in its request is not rejected.

Both default to today's exact loopback-only behavior. `urlForProject` (used by every local consumer - `.kangentic/mcp-config.json`, per-session `mcp.json`) always stays on `127.0.0.1` regardless of `bindAddress`.

That keeps locally-spawned agents working for the default and for a **wildcard** bind, since `0.0.0.0` (and `::`) bind loopback along with every other interface. Known limitation: it does **not** hold for a bind to one specific non-loopback interface (e.g. `bindAddress: '10.0.0.5'`). That leaves loopback unbound, so every local agent gets a `127.0.0.1` URL the server is not listening on and its MCP calls fail with a connection error. Prefer a wildcard `bindAddress` plus a `callbackHost` naming the reachable address.

Widening `bindAddress` alone is not enough for an external client to actually connect: `bindAddress: '0.0.0.0'` binds every interface, but a real client's request carries a `Host` header naming the machine's actual LAN/VPN address (e.g. `10.0.0.5`), not `0.0.0.0` - so `mcpServer.callbackHost` also needs to be set to that same reachable address, or the request is rejected by DNS-rebinding protection even though the socket accepted the connection.

To point an external MCP client (a manually-run remote OpenCode server's own `opencode.json`, a second machine's Claude Desktop, etc.) at Kangentic: read the URL and token Kangentic already writes to `.kangentic/mcp-config.json` for that project (see Discovery above) and substitute the reachable `callbackHost` for that file's `127.0.0.1`. There is no separate delivery mechanism - Kangentic does not push this config anywhere itself, and the port and token both rotate on every Kangentic restart, so this is not a durable setup.

**An agent CLI installed in a WSL distro** reaches the server without either key. On WSL's default NAT network the distro's `127.0.0.1` is its own, so the session's MCP entry is a stdio server instead of the URL: `sh <session>/wsl-hooks/wsl-hook.sh mcp <url>`, the hook transport's script (`wsl-hook-transport.ts`). It writes each JSON-RPC line into the session's `wsl-hooks/requests/` folder with the token from its environment (`KANGENTIC_MCP_TOKEN`; Claude sets it in the server's `env`, Codex forwards it by name through `env_vars`, so it never travels in argv). Kangentic's `WslHookInbox` posts each one to this server over loopback exactly as an HTTP client would (`relayMcpMessage`, `src/main/pty/readers/wsl-mcp-relay.ts`), so the token check and the DNS-rebinding allowlist decide as for any client, and the relay posts nowhere but `/mcp/` paths on `127.0.0.1`. Messages are relayed concurrently, so a long tool call never holds up a hook's answer, and every request and answer file is deleted as soon as it is read. Measured from Ubuntu on Windows 11: 30 to 70 ms a message once the bridge is up. A listener on the WSL adapter was the alternative, rejected because Windows classes that adapter as a Public network, blocks inbound traffic there by default, and asks the user to allow the app (an administrator, on Public) the first time it listens; a dismissed prompt blocks it for good. A distro on mirrored networking shares this machine's loopback and gets the URL as a local agent does. One helper makes that choice for every adapter (`kangenticMcpServer`, `src/main/agent/shared/kangentic-mcp-server.ts`) and prepares the transport folder whether or not the CLI has hooks; each adapter only writes the result in its CLI's config format. A CLI whose MCP entry is the same for every session in a folder (Goose, Kimi Code, Antigravity) runs the folder's copy of the script with no URL, and the script reads `KANGENTIC_MCP_URL`; with neither it connects and lists no tools. A session's relay starts with the session. A headless run, such as a Knowledge Graph answer that may search, has no session, so it starts its own relay on its run folder for as long as the run lasts (`startRunMcpRelay`). `tests/unit/wsl-adapter-parity.test.ts` builds every WSL-capable adapter's command for a NAT distro and fails on a share path, a drive path or the token in argv, or a missing transport folder.

**Whether agents can reach it** is the MCP connection row's question, first in Settings > MCP Server (`checkMcpConnection`, `src/main/agent/mcp-connection-check.ts`). It posts an authenticated `initialize` to the open project's loopback URL, which also catches a server that never started (startup only logs that; the row shows its error), then checks from each WSL distro the project's CLI paths point into: through the stdio bridge on NAT networking, a connect to the loopback port on mirrored. The row reads Connected, or Failed with the error the check hit, and nothing more. Opening the tab skips a stopped distro, since reaching it would start it; Test connection checks it anyway. The same check runs at an agent session's first output (`McpConnectionWatch`), each place once until it answers, and the first failure in a run raises one persistent toast, "Couldn't reach the MCP server", with the same error and an Open settings button.

**Remote OpenCode sessions are not automatically wired**, and widening these settings does not change that: `opencode attach <url>` (which Kangentic spawns in OpenCode's remote-execution mode) is a stateless HTTP client to a server that was started, and had its config fixed, independently and earlier. It has no config-push mechanism (`opencode attach --help` lists only `--dir`, `--continue`, `--session`, `--fork`, `--username`, `--password`), so env vars Kangentic sets on the attach process are never read by the already-running server. This holds even when the target server is on the same machine.

### Permissions

Claude Code sessions Kangentic spawns never see a permission prompt for Kangentic's own tools, and Grok Build's do not either (`--allow "MCPTool(kangentic__*)"`). Every other agent applies its own approval rules to Kangentic's tools as to any MCP server, so it may ask before a call in its terminal. For Claude, three layers cover the axes (which mode, which project):

1. **Auto-allow injection (all projects, default / acceptEdits mode).** Whenever the MCP server is attached, `CommandBuilder.createMergedSettings()` appends `mcp__kangentic` to `permissions.allow` in the per-session merged `settings.json` (`.kangentic/sessions/<sessionId>/settings.json`). This is gated on the same condition as the session `mcp.json` write and is append-if-absent, so a committed project rule or a Claude "always allow" grant is not duplicated. It lives only in the regenerated per-session settings, never written back to the user's own settings files, and an explicit user `deny` of `mcp__kangentic` still wins (deny outranks allow). So the no-prompt behavior holds for every project, not just ones that committed a rule.
2. **Read-only annotations (all projects, plan mode).** Allow rules do not punch through plan mode. Plan-mode auto-approval comes from the tools' `readOnlyHint` annotations (see [Tool annotations](#tool-annotations)): read-only tools run without a prompt while planning; mutating tools still prompt, by design. While a plan is approved automatically, the plan approval hook answers a planning prompt for ANOTHER server's tool the allow rules in the project's or the user's Claude settings name, so an unattended Planning session does not stall on it ([Bridge scripts](../agents/bridge-scripts.md#plan-approval-bridgejs)). It always leaves Kangentic's own tools out, so this layer is unchanged.
3. **Auto-mode classifier allow rule (all projects, auto mode).** `--permission-mode auto` runs its OWN natural-language classifier that does not honor `permissions.allow`, so the same `createMergedSettings()` also appends a plain-language rule (`KANGENTIC_AUTO_MODE_ALLOW_RULE`) to `autoMode.allow`, seeding the array with `$defaults` when absent so the classifier's built-in rules are preserved. Without it a headless, board-driven auto-mode session (e.g. a Code Review column) could soft-deny Kangentic's own board/session tools even though they are allowed by default. Append-if-absent, per-session only, and the built-in `$defaults` stay in effect.

The committed `.claude/settings.json` `mcp__kangentic` entry remains for humans running `claude` outside Kangentic; inside Kangentic the injection makes it redundant but harmless (deduped).

## Tools on a remote host

The server runs in Kangentic's main process on this computer. An agent in a remote project (an SSH host) runs on the host, so a tool answers from the layer its fact belongs to. A fact about where the agent works (a worktree or project path, a session `cwd`, a git or process fact, a port its server listens on) is the host's value. A fact about this computer (the Browser pane, a forwarded local port, the app's logs, Kangentic's own process metrics) is returned as it is and labeled `location: 'local'`. A path the agent passes in is a host path. The rule and the full mapping are in [Remote hosts](../../platforms/ssh-remote.md#what-an-agents-tools-report); a new or changed tool follows `.claude/rules/mcp-tool-host-values.md`.

## Security

- **Loopback bind by default** - the HTTP server binds to `127.0.0.1:0` (random port) unless a user opts into a wider `mcpServer.bindAddress` (see Network Access above). Loopback is not reachable from other machines and does not trigger a Windows Defender Firewall prompt. Not `localhost` (which can resolve to `::1` on IPv6-preferring systems) and not `0.0.0.0` unless explicitly configured.
- **Per-launch token** - every Kangentic launch generates a fresh 32-byte random `X-Kangentic-Token`. A client that can only send a bearer token from its environment (Kimi Code) sends the same token as `Authorization: Bearer`. Clients without the token get `401`. Comparison is constant-time (`timingSafeEqual`) so a local timing oracle cannot byte-by-byte recover the token. This becomes the primary defense once a user widens `bindAddress`.
- **DNS rebinding protection** - the Streamable HTTP transport enforces a host allowlist (`127.0.0.1`, `localhost`, `[::1]`, plus the configured `bindAddress`/`callbackHost` when set) on top of the bind.
- **Project routing via URL path** - the URL embeds the project ID (`/mcp/<projectId>`). A stale `mcp.json` for a different project cannot be reused against the current launch.
- **Caller identity via URL path** - a spawned TASK session's URL carries a third segment, `/mcp/<projectId>/<callerSessionId>`, stamped into that session's own `mcp.json` at spawn by the two task-spawn chokepoints (`prepare-spawn.ts` and `transition-engine.ts`). A Command Terminal's spawn (`transient-sessions.ts`) stamps its session the same way, so its agent can drive its own Browser pane; it resolves to its slot, never to a task. The agent never chooses it through a tool parameter, so `kangentic_send_session_message` can refuse self-sends, track a steer chain, and attribute a sent message truthfully without trusting a caller-supplied field. This is honesty-by-default, not cryptographic attribution: the bearer token is one shared per-launch secret every spawned agent holds, and the segment is not validated against a real or connected session, so a process with the token (an agent has both it and shell access) can dial any caller id via a raw HTTP request. The guards it feeds are circuit breakers against a looping or careless agent, not a defense against a deliberately lying one. The segment is optional: a human-driven client and the per-project `.kangentic/mcp-config.json` dial the two-segment URL and are treated as unattributed callers, and the send guards never refuse them. The running-work guard does refuse an agent's delete, or its move into To Do or Done, of another task's running work from them, because it keys on the call being an agent's, not on a task ([Running-work guard](task-tools.md#running-work-guard)). An unattributed caller records `caller_session_id: null` and resets the steer-chain depth. A Command Terminal records its session id and `caller_task_id: null`, and since it names a session it is also offered `kangentic_mark_background_service` for the dev servers it starts.
- **Runaway-loop safeguard** - task creations are capped at a fixed 500 per app launch, enforced atomically by the shared `TaskCounter`. This is an internal circuit breaker against a looping agent, not a user-tunable knob; the count resets on restart.
- **Input validation** - Zod schemas enforce title (200 chars) and description (27500 chars for tasks, what a Windows command line can carry; 10000 chars for backlog item descriptions) limits at the protocol level, and the command handlers validate again. `kangentic_update_task` leaves the description to its handler, because a task already past the limit may keep or lose length. A backlog item created via `kangentic_create_task` shares the task 27500-char Zod schema, so `handleCreateTask` enforces the 10000 backlog cap itself and rejects an over-cap backlog description rather than truncating it.
- **Column safety** - `kangentic_create_task` defaults to the To Do column; creating in an auto_spawn column intentionally triggers agent spawn. `kangentic_move_task_to_project` follows the same rule on the destination board: landing in an auto_spawn `column` there spawns an agent.
- **Destructive operations are explicit** - `kangentic_delete_task`, `kangentic_delete_backlog_item`, `kangentic_delete_column`, `kangentic_remove_task_attachment`, `kangentic_move_task`, and `kangentic_move_task_to_project` mutate the board. Agents must invoke them by name; there is no implicit fallback. An agent's delete of another task, its move of another task into To Do or Done, and its `kangentic_run_automation` of a Move to column row aimed at To Do or Done are also refused while that task holds running work, though the owner can approve a move into To Do in the conversation ([Running-work guard](task-tools.md#running-work-guard)).
- **Column deletion never touches a task** - `kangentic_delete_column` refuses a column that still holds tasks, and refuses a role column (To Do / Done). Emptying a column is the caller's explicit, separate step; there is no `force` or bulk-move escape hatch.
- **Cross-project relocation of a started task needs the user's yes** - a session and a worktree cannot leave the source project's repo, so `kangentic_move_task_to_project` ends them. It asks first, naming what would be lost. A Done task is refused.
- **Honest mutating annotations** - mutating tools carry `readOnlyHint: false`, so the plan-mode auto-approval surface for Kangentic's own tools is exactly the read-only set. Deletes, moves, and creates always prompt while planning, even though the auto-allow injection pre-approves them in default mode, and even under automatic plan approval: the plan tool approval hook excludes `mcp__kangentic__*`.

## Build

The MCP server runs in-process inside the Electron main bundle - there is no separate `mcp-server.js` and no child process spawned for Kangentic itself.

- **Dev mode** (`npm start`): `mcp-http-server.ts` and the per-domain tool registrations under `mcp-http/` are part of the main esbuild bundle in `scripts/dev.js`.
- **Production** (`npm run build`): same modules included in the main bundle by `scripts/build.js`.
- **Dev-only devtools tools** (`src/devtools/mcp/`): excluded from production via `__KANGENTIC_DEV__` esbuild dead-code elimination.

Dependencies (`@modelcontextprotocol/sdk`, `zod`) are bundled into the main process JS - not shipped in `node_modules`.

## Troubleshooting

### MCP tools not showing up

1. Check the session's MCP config: `.kangentic/sessions/<sessionId>/mcp.json` should contain a `kangentic` entry under `mcpServers` with a `type: "http"`, a `url` pointing at `http://127.0.0.1:<port>/mcp/<projectId>`, and an `X-Kangentic-Token` header.
2. Check the CLI command includes `--mcp-config` pointing to the session's `mcp.json`.
3. Check `~/.claude.json` (or the `.claude.json` inside `CLAUDE_CONFIG_DIR` when you set that): the project path should have `"kangentic"` in `enabledMcpjsonServers`.
4. Verify the in-process server is listening: look for `[mcp-http] Listening on http://127.0.0.1:<port>/mcp` in the Electron main console at launch.
5. The token rotates on every launch - if you started Kangentic after the agent was spawned, the agent's `mcp.json` still references the old token. Restart the session.

### Agent uses TodoWrite instead of kangentic_create_task

The agent may not know about the MCP tools. Ask explicitly: "Use the kangentic_create_task tool to create a task called X". Claude Code discovers the tools but may default to its built-in task system without prompting.

### Tool call returns 401

The agent is sending the wrong token. The token is regenerated per launch; close and respawn the session so its `mcp.json` is rewritten with the current token.

### Tool call returns 404

Either the URL path doesn't match `/mcp/<projectId>` (probably a malformed `mcp.json`), or the project ID is no longer registered (deleted while the agent was running). Check `kangentic_list_projects`.
