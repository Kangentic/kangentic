---
type: Reference
title: Background commands
description: How a background build or dev server holds its task thinking, the four conditions for declaring backgroundCommands, each agent's launch and stop signals, why Droid, Cursor and Antigravity do not declare it, and the BackgroundCommandSpec directives and hint hook that wire it.
tags: [agents, activity, background-shells]
sources:
  - resource: src/main/agent/shared/background-command-hooks.ts
  - resource: src/main/agent/shared/background-shell-hint-hook.ts
  - resource: src/shared/agent/background-command-spec.ts
  - resource: src/main/agent/agent-adapter.ts
    title: backgroundCommands
  - resource: src/main/activity-engine/background-shell/background-hold-id.ts
---
# Background commands

A background command the agent starts (a build, a test run, a dev server) holds its task `thinking` until the command exits, so a task never reads idle while its work runs. A command that is meant to stay up, a server or a watcher, is released by the agent with `kangentic_mark_background_service`, or kept out of the hold from the start by `--kangentic-no-activity-hold` in its command. Both end the hold without stopping the process. The engine side is in [Background shells](../../architecture/activity/background-shells.md#opting-a-background-shell-out-of-the-hold).

An agent takes part only when it declares `backgroundCommands`. A declaration is a measured claim with four conditions. `tests/unit/background-commands-declaration.test.ts` pins the list and checks the first two; the other two were measured against the real CLI:

- Activity is driven by hooks or a history file (`hooks_and_pty`), so the PTY tracker is off once that source flows and PTY silence stops ending turns. While a session still runs its PTY tracker (a Codex session whose hooks never flowed), PTY silence keeps every tracked shell: `handlePtyIdle` ends the turn through `forceIdle` with `keepBackgroundShells`, so the hold lasts until the command exits.
- `kangenticMcp` is `'per-session'`. A folder-shared URL can name another session, so a mark could land on the wrong one.
- The launch, foreground, stop and flagged payloads were captured from the real CLI and are pinned as fixtures (`tests/fixtures/<agent>-hooks/`, or `tests/fixtures/kimi-background/` for Kimi's history file).
- The process runs inside the PTY root's process tree, where the background-shell watcher can see it end. A process started outside it is never adopted, and the hold would be reclaimed after about 30 quiet cycles, which brings back "reads idle while a build runs".

An agent that does not declare emits no background start or end, gets no hint, and is not offered the MCP tool (`resolveBackgroundShells` in `mcp-http-server.ts` checks `SessionManager.reportsBackgroundCommands`). It never gains a hold it cannot release. Antigravity is the one exception, and its hold has a time limit: see [An agent that reports one boolean](#an-agent-that-reports-one-boolean).

| Agent | Starts and ends reported by | Launch hint | Decision |
|-------|-----------------------------|-------------|----------|
| Claude Code | PreToolUse and PostToolUse remaps of `Bash` and `PowerShell` with `run_in_background`, the shell id in `tool_response.backgroundTaskId`; `TaskStop` ends one (`tool_input.task_id`, on PostToolUse, so a refused stop ends nothing) | Yes | Declared. Payloads pinned by the replay fixtures |
| Qwen Code 0.25.3 | PostToolUse: `run_shell_command` with `tool_input.is_background`, id read from the text after `\nid: ` in `tool_response.llmContent` (observed as `bg_<hex>`); `task_stop` ends one (`tool_input.task_id`) | Yes, `hookSpecificOutput.additionalContext` | Declared. Hooks of one event run in parallel |
| Gemini CLI 0.64.0 | AfterTool: `run_shell_command` with `is_background`, the PID read from "Command moved to background (PID: N)". No stop tool, so the end is the process's exit | Yes, AfterTool `additionalContext` | Declared. Became per-session: the MCP URL and token are `${KANGENTIC_MCP_URL}` and `${KANGENTIC_MCP_TOKEN}` references Gemini expands from the session environment, so `.gemini/settings.json` holds neither, and Gemini can now be a workflow's agent |
| GitHub Copilot CLI 1.0.100 | postToolUse: `powershell` and `bash` started async, the `shellId` read from the result text (agent-chosen or assigned); `stop_powershell` and `stop_bash` end one when `resultType` is `success` | Yes, top-level `additionalContext` (`hookSpecificOutput` is ignored) | Declared. A `detach: true` launch is excluded: the agent declared that process independent of the session |
| Grok Build 1.0.0 | PostToolUse: `run_terminal_command` whose `toolResult.type` is `BackgroundTaskStarted`, id `toolResult.task_id`; `kill_command_or_subagent` whose result is `KillTask` ends one | No, its PostToolUse output never reaches the model | Declared. The agent learns of the tool from its description |
| Codex CLI 0.154.0 and 0.163.0 (fixtures captured on 0.154.0, the TUI and the trust read run on 0.163.0) | The rollout: a command still running at its yield (`Process running with session ID N`) starts one, keyed by the call id its PreToolUse carried; a `write_stdin` poll that finds it exited ends one. No hook fires at the yield, and `write_stdin` fires none | No, no hook fires at the launch | Declared. Codex runs Kangentic's hooks once its trust read confirms them (see [Codex Hook Integration](codex-cli.md#hook-integration)): activity is `hooks_and_pty`, and the Stop hook's Idle makes On agent turn end automations run for Codex. Only the exec status block before `Output:` is read, so a command that prints the phrase is never a launch |
| Droid 0.218.0 | Not reported | No | Not declared. `Execute` with `fireAndForget` starts the command through `Start-Process`, whose parent exits at once, so the process is outside the PTY root's tree and the watcher cannot see it end. Detached by design, like Copilot's `detach: true`. The `droid exec` payloads this was decided from are in `tests/fixtures/droid-hooks/`. Its hooks report turn ends, but nothing about a background command ([Droid](droid.md#turn-ends)) |
| Kimi Code 2.9.1 | The wire: `task.started` with `info.kind` `process` starts one, keyed by `info.taskId`, and `task.terminated` ends it, for a `run_in_background` command, one moved there at its timeout, and one the agent's `TaskStop` ended | No, Kimi reads hooks only from the user's own config | Declared while its MCP URL is per-session, which needs `node` on this computer ([Kimi Code](kimi-code.md#background-commands)). The process runs under `kimi` in the PTY's tree. The hold was measured in Kangentic: it lasted until the command exited |
| Cursor CLI | Not reported | No | Its hooks are wired from Cursor's docs (`.cursor/hooks.json`), but the hooks reference documents no background field on a Shell call's `tool_input`, and the CLI needs a signed-in account to run, so its background `shell_id` was never seen. Nothing to build a launch or stop signal from |
| Antigravity CLI 1.5.28 | The Stop hook's `fullyIdle`, one boolean for everything still running ([below](#an-agent-that-reports-one-boolean)) | No | Not declared. `run_command` backgrounds after `WaitMsBeforeAsync`, but the PostToolUse payload carries no tool output, so there is no id to key on, and a PostToolUse hook's reply must be `{}` |
| OpenCode 1.18.31 | Not reported | No | Its `bash` tool cannot run a command in the background |
| Goose CLI 1.55.0 | Not reported | No | No background commands: its `shell` tool takes only `command` and `timeout_secs`, returns when the command ends and kills it at the timeout (probed headless against a local stand-in for the model API) |
| Aider, Oz CLI (Warp), Ollama | Not reported | No | No background commands |

## An agent that reports one boolean

Antigravity names no background command, but its turn-end hook says whether anything is still running (`fullyIdle`). Its Stop entry carries `appendBackgroundHold({ path, expiresAfterMs })`: `false` opens the session's one hold, under the fixed id `BACKGROUND_HOLD_ID`, ahead of the turn's own `idle`, and `true` closes it. It ships without a declaration because both risks of an undeclared hold were measured on 1.5.28 ([Antigravity](antigravity.md#tools-and-turn-ends-on-1528)):

- **The end is reported.** agy wakes itself when the command ends and fires another Stop, which reads `true`, and its status line shows the ends no Stop does.
- **A dev server does not hold.** The model starts one as a daemon, and that Stop reads `true`. So the agent needs no `kangentic_mark_background_service`, which it is never offered.

No Stop reports a command the user kills from agy's own `/tasks`, or a subagent marked completed just after the turn it woke. The status line does, in its `task_count` and `subagents`, and the adapter reads the end from it. Where there is no status line, the hold has a 30-minute limit (`SessionEvent.expiresAfterMs`), counted from the last Stop that read `false`, on top of the engine's escape hatch, which frees the task after five minutes in which the watcher cannot find a command running. The watcher adopts a command's process to see it alive, but its exit does not end the hold: the hold stands for all of agy's work, and a subagent's first command exits long before the subagent reports. The watcher has no process tree for a remote project and cannot see into a WSL distro, so there a command holds its task for five minutes at most. The open-work ledger keeps the hold after that, and the 30-minute limit ends it there. The watcher closes the entry, and `SessionTelemetry.getOpenWork` leaves out one past its limit. A workflow's nudge about the hold does not mention the service tool to an agent that is not offered it. A `true` with no hold open is every ordinary turn end, so `SessionTelemetry` drops it rather than log an end per turn.

## Background commands on an SSH host

A session on an SSH host has no process tree on this computer, so an end only the tree shows is never seen. What is left is what the agent reports itself (#1387):

| Agent | Start | End by its stop tool | End by itself |
|-------|-------|----------------------|---------------|
| Claude Code | Yes, hook | Yes, hook | Yes, from the transcript copied from the host |
| Qwen Code, GitHub Copilot CLI, Grok Build | Yes, hook | Yes, hook | No |
| Gemini CLI | Yes, hook | It has no stop tool | No |
| Codex CLI, Kimi Code | No: both are read from a history file, and neither adapter locates one for a host | No | No, and nothing is held |
| Antigravity CLI | Yes, Stop hook | Yes, Stop hook or status line | Yes, Stop hook or status line, or its 30-minute limit |

For Qwen Code, Copilot, Grok Build and Gemini, the activity engine lets go of the task five minutes after a command is all that holds it. The five minutes start again when a dropped link returns. The open-work ledger keeps the command open until the agent's stop tool or the end of the session closes it. An account move and a host program update wait for the ledger. Kangentic does not close the ledger at five minutes, because that limit is a guess. The command may be a build that is still running.

## How a hook-driven declaration is wired

Each declaring adapter keeps one `BackgroundCommandSpec` (`src/shared/agent/background-command-spec.ts`) in its adapter folder: which tool calls are a launch (tool names, `when` and `unless` conditions on the payload, where the id sits, and the literal text that frames an id inside result text), which are a stop, and the hint's reply envelope. Shared builders in `src/main/agent/shared/background-command-hooks.ts` turn it into directives and the hint command, so the hold and the hint answer the same calls.

- The launch and the stop ride the adapter's existing post-tool `tool_end` entry as two more directives, `appendBackgroundLaunch` and `appendBackgroundStop`. The event bridge writes their `background_shell_start` and `background_shell_end` lines beside the tool's own event, in one append. A separate entry would cost a second hook process per tool call, and Copilot and Grok run one event's hooks one after another, measured at 0.6 to 0.9 s each.
- The start carries no `toolId`. A start with one closes that pending tool, and the tool's own `tool_end` would then decrement the count a second time. With no tool id for the memo, a launch whose command carries `--kangentic-no-activity-hold` reports it on the start itself (`noActivityHold`).
- A stop is read on the stop tool's post-tool success payload, never pre-tool, so a denied or failed stop never drains a live command.
- The hint is its own entry, matcher-scoped to the launch tools, running `background-shell-hint-bridge.js` with a v2 spec (`{ launch, reply }`) built from the same launch match. It is added only when the session's MCP URL names it as the caller (`offersMarkBackgroundService`).
- A CLI whose hooks take bare tokens (Qwen on Windows) runs a workspace copy of the hint bridge, `<cwd>/.kangentic/qwen-background-shell-hint-bridge.cjs`. `copyBridgeInto` refuses a copy name that does not contain the script's name, which is what lets `isKangenticHookCommand` recognize the copy during cleanup.
- The matching code is in both bridges between `// BEGIN background-call-match` and `// END background-call-match`, since a workspace copy is one file and cannot `require` a shared module. `tests/unit/background-call-match-parity.test.ts` keeps the two blocks byte-identical and pins the block's `SHELL_ID_PATTERN` literal to `SHELL_ID_PATTERN_SOURCE`, since a workspace copy cannot import the shared constant. The block finds an id in result text by plain string search, so it compiles no regex from its argv.

A history parser that reports a turn end as a forced idle (Grok 1.x's `updates.jsonl`) would clear every tracked shell through `forceIdle`. `SessionTelemetry.forceActivity` turns that hint into the plain Idle event a Stop hook sends while any shell is tracked, which ends the turn and keeps the shells. PTY silence is handled the same way for the same reason (`handlePtyIdle`, above).
