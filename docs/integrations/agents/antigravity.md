---
type: Reference
title: Antigravity
description: Google's Antigravity CLI (agy), whose hook commands take unquoted .agents-relative paths, a copied agy-event-bridge.cjs, MCP as a workspace plugin, per-cwd trustedWorkspaces, a per-session status line through --settings, SessionStart and every-tool PreToolUse hooks measured on 1.5.13, and brain transcript.jsonl history.
tags: [agents, adapter, antigravity]
sources:
  - resource: src/main/agent/adapters/antigravity/antigravity-adapter.ts
  - resource: src/main/agent/adapters/antigravity/detector.ts
  - resource: src/main/agent/adapters/antigravity/command-builder.ts
  - resource: src/main/agent/adapters/antigravity/hook-manager.ts
  - resource: src/main/agent/adapters/antigravity/trust-manager.ts
  - resource: src/main/agent/adapters/antigravity/data-paths.ts
  - resource: src/main/agent/adapters/antigravity/transcript-parser.ts
  - resource: src/main/agent/adapters/antigravity/status-parser.ts
  - resource: src/main/agent/adapters/antigravity/capability-discovery.ts
  - resource: src/main/agent/adapters/antigravity/answer-stream.ts
  - resource: src/main/agent/adapters/antigravity/print-runner.ts
  - resource: src/main/agent/adapters/antigravity/startup-failure.ts
  - resource: src/main/agent/adapters/antigravity/store-evidence.ts
  - resource: src/main/agent/adapters/antigravity/login-evidence.ts
  - resource: src/main/agent/shared/git-exclude.ts
  - resource: src/main/agent/shared/kangentic-mcp-server.ts
---
# Antigravity

Antigravity CLI (`agy`, https://antigravity.google/docs/cli/getting-started) is Google's terminal TUI coding agent, Gemini-family models by default with optional Claude and open-source backends. It shares the `~/.gemini` home directory with the Gemini CLI but keeps everything of its own under the `~/.gemini/antigravity-cli/` subtree, with its own trust store, hook schema, and MCP config format - hence a sibling adapter rather than a Gemini variant.

The adapter was first verified against a real agy 1.1.13 install (2026-08-16). A later pass (2026-11-03) built more of it from agy's own documentation and the 1.4.12 `--help`, without a signed-in agy to run it against. Those parts are listed in [Built from documentation](#built-from-documentation), each with its source. The hooks were run again on agy 1.5.13 (2026-11-20, Sentry DESKTOP-4J): see [Hooks on 1.5.13](#hooks-on-1513). The MCP tools, background work and subagents were run on 1.5.28 (2026-12-10): see [Tools and turn ends on 1.5.28](#tools-and-turn-ends-on-1528). The startup screens, the login check and the conversation store were recorded on 1.6.3 (2026-12-23): see [Startup, login and storage on 1.6.3](#startup-login-and-storage-on-163).

## CLI Detection

Detection uses the shared `AgentDetector` (via composition) with binary name `agy`. The official installer places the binary at `%LOCALAPPDATA%\agy\bin\agy.exe` on Windows (a fallback path derived from the `LOCALAPPDATA` env var) and `~/.local/bin/agy` on macOS/Linux (covered by `standardUnixFallbackPaths`). `agy --version` prints a bare version number; `parseVersion` requires a leading digit so a foreign tool answering on the same name is rejected.

Capability discovery (`capability-discovery.ts`) reads `agy --help` once per CLI path, from both stdout and stderr, since 1.5.19 prints it to stderr (`readAgyHelpText`, see [Hooks on 1.5.19](#hooks-on-1519)):
- `--model` turns on the model override, and `agy models` lists the models (`slug<TAB>Display Name`, a network fetch, cached per CLI path).
- `--effort`'s parenthesized list is the effort levels: `low|medium|high|xhigh|max` on 1.4.12. A line with no list falls back to the `low`, `medium` and `high` the headless flag table documents.
- `--settings` and the `--mode` values are kept for the command builder (`antigravityHelpFeatures`), which passes either one only when this CLI's help lists it. A CLI path discovery has not read yet counts as an older CLI.

## Command Building

`src/main/agent/adapters/antigravity/command-builder.ts`

```
agy [--mode plan|accept-edits|auto] [--dangerously-skip-permissions] [--settings <file>] [--conversation <id>] [--model <slug>] [--effort <level>] [-i|-p "<prompt>"]
```

- The interactive prompt is delivered via `-i` (`--prompt-interactive`), which runs the prompt and keeps the TUI session; agy has no bare positional prompt form. Non-interactive spawns (`nonInteractive` transition actions) use `-p` instead.
- Resume passes `--conversation <id>` with the captured conversation UUID; it works cross-directory, so a relocated worktree still reaches its conversation. Fresh spawns pass nothing - agy allocates the conversation id lazily at the first turn (`supportsCallerSessionId` is false).
- Model (`--model <slug>`) and effort (`--effort <level>`) overrides pass straight through when set.
- `--settings <file>` names the session's `antigravity-settings.json`, which carries the status line (see [Live telemetry](#live-telemetry)).
- As spawn side effects the builder merges the Kangentic named hook into `<cwd>/.agents/hooks.json`, writes the MCP workspace plugin (below), and writes the `--settings` file into the session directory.

## Permission Modes

Mapped onto agy's native modes (https://antigravity.google/docs/cli/modes). With no flag, agy runs in the mode its own settings save: `auto` where the terminal sandbox and the account allow it, `default` (review before each write and command) otherwise.

| Mode | Label | agy flag |
|------|-------|----------|
| `plan` | Plan (Read-Only Research) | `--mode plan` |
| `default` | Default (Saved Agent Mode) | (none) |
| `acceptEdits` | Accept Edits (Auto-Approve Edits) | `--mode accept-edits` |
| `auto` | Auto (Sandbox + Review) | `--mode auto` when `--help` lists it, else `--mode accept-edits` |
| `bypassPermissions` | Skip Permissions (Auto-Approve All) | `--dangerously-skip-permissions` |
| `dontAsk` | (not offered) | `--mode plan` |

- `auto` approves workspace edits and safe, reversible commands, runs commands in the terminal sandbox, and still prompts for irreversible ones. It exists from 1.3.5 on macOS and Linux and 1.4.4 on Windows. Where the sandbox is missing or the account is a business one, the modes doc says agy starts in `default` instead.
- `dontAsk` reaches agy only from a column set up for another agent. agy has no deny-unless-allowed mode, so it maps to read-only plan mode, as Gemini, Qwen, Droid and Copilot map it. It used to map to `--dangerously-skip-permissions`, which approved everything.

`defaultPermission` is `acceptEdits`.

## Hooks and Activity Detection

agy has a lifecycle hook system (https://antigravity.google/docs/hooks): six events in a `hooks.json` in a customization root. The adapter writes `<cwd>/.agents/hooks.json` with one named hook, `kangentic-events`:

| agy event | Kangentic event | Notes |
|-----------|-----------------|-------|
| `SessionStart` | `session_start` (log-only) | Fires once when a NEW conversation starts, before the first model call. The bridge captures its payload as `hookContext`, so the conversation id is known before the first turn. |
| `PreInvocation` | `prompt` | The turn-initiating signal, fired before every model call. Captures `conversationId` alone (`captureHookContextFields`), since a `--conversation` resume fires no SessionStart (measured on 1.5.13). The whole payload would put the user's prompt (`lastUserInput`) in the events file on every turn. |
| `PreToolUse` (matcher `*`) | `tool_start` | Every tool, with its name at `toolCall.name` and its primary argument from `toolCall.args` (`TargetFile`, `CommandLine`, `DirectoryPath`, `AbsolutePath`, `Path`, `Query`, `ToolName`, `ServerName`, the first present). agy calls every MCP tool through `call_mcp_tool`, so `ToolName` is what names the tool on the card. The call's id comes from `toolCall.id`. For `ask_question` alone it also appends a question wait. Replies `{"decision":"allow"}`. Not wired for an agy in a WSL distro. |
| `PostToolUse` (matcher `*`) | `tool_end` | Same name, detail and id directives as PreToolUse, so an end closes its own start. |
| `Stop` | `idle` | When the execution loop terminates; the payload carries `fullyIdle` and `terminationReason`. `fullyIdle: false` also holds the task as working, through `appendBackgroundHold` (the paragraph under this table, and [Background commands](background-commands.md#an-agent-that-reports-one-boolean)). |
| `PostInvocation` | (not wired) | Fires with PreInvocation's cadence and carries nothing Stop and Prompt do not. |

**The PreToolUse reply.** The hooks reference makes `decision` required, and agy treats a response without one as a DENY (observed on 1.1.13: a `{}` response put the model in a tool-denied retry loop). So the entry carries `replyJson({ decision: 'allow' })`, the one directive that makes the event bridge write to stdout (see [Bridge scripts](bridge-scripts.md#event-bridgejs)). `allow` "proceed[s], deferring to the next hook or default policy". A probe on agy 1.3.4 in a `/preview` showed it: a PreToolUse hook answering `allow` for every tool left both the question dialog ("Question 1/1: Which color?") and the command dialog ("Run this command?") on screen. Its payload names the tool at `toolCall.name` with the questions in `toolCall.args.questions` (`tests/fixtures/antigravity-hooks/`). Kangentic's question entry was then run live: the card showed the bubble while the dialog stayed up, and the answer fired `PostToolUse` for `ask_question` and a `PreInvocation`, which cleared it.

The every-tool entry carries two costs the question-only one did not. A handler that fails before it answers denies whatever tool it fired for, where before only a question could be lost; the bridge writes the reply before it touches the events file, which keeps that window small. With no `node` every handler would fail that way and the agent could run no tool, so `buildHooks` leaves the entry out unless the node lookup the MCP relay uses (`mcpRelayState`) found one, and logs it. A lookup that has not answered counts as none, since a wrong yes denies every tool. The session then runs with no tool starts or question waits. And every tool call now starts a node process that agy waits on before the tool runs, beside the one PostToolUse already started. The entry stays every-tool because the approval wait below names the newest tool in flight, which only a start for every tool can supply.

**Background work at a turn end.** `fullyIdle: false` on Stop means a command agy started, or a subagent, is still running. The Stop still ends the turn, and `appendBackgroundHold` writes one `background_shell_start` ahead of it under a fixed id (`BACKGROUND_HOLD_ID`), so the task stays working and On agent turn end automations wait. A later Stop that reads `true` writes the end. The turn itself is never kept open: agy redraws `? for shortcuts` while the command runs, and `idlePromptEndsOpenTurn` would end it as interrupted 3 s later. A missed end cannot hold for good. Two ends reach no Stop: a command killed from agy's `/tasks`, and a subagent marked completed just after the turn its report woke. So `parseStatusEvents` writes the end when an `idle` status payload stops showing running work (`task_count`, or a `running` entry in `subagents`). Five minutes in which the process watcher cannot find a command running frees the task too, and so does an interrupt, and the hold's own limit of 30 minutes after the last `fullyIdle: false` closes the record of it that a workflow's step check reads ([Background commands](background-commands.md#an-agent-that-reports-one-boolean)).

**A subagent's hooks.** SessionStart, PreInvocation and Stop fire for a subagent's own loop too, with a `conversationId` that differs from `rootConversationId`. Those three entries carry `dropWhenFieldsDiffer`, so a subagent's Stop does not end the task's turn and its id is never taken for the session's. An older agy sends no `rootConversationId`, and nothing is dropped.

Approvals come from the status line, not a hook. PreToolUse fires for every tool, and agy's own policy decides whether a dialog follows, so the hook cannot tell a tool that asks from one that just runs. The status payload's `tool_confirmation_pending` can: see [Live telemetry](#live-telemetry). A distro's agy (WSL) gets no PreToolUse entry at all: its hook transport carries no stdout reply, and an entry without one would deny every tool. It keeps SessionStart, PreInvocation, PostToolUse and Stop.

Two agy quirks shape the wiring. First, agy before 1.5.8 tokenizes hook commands on whitespace with quote characters kept literal, so no command token may be quoted or contain a space. From 1.5.8 agy on Windows hands the command to `cmd.exe` as written (CHANGELOG 1.5.8), and the same unquoted tokens still run there (measured on 1.5.13), so the rule holds for every version: the bridge path is emitted `.agents`-relative (hooks run with cwd = the directory containing hooks.json), the events file is named `env:KANGENTIC_EVENTS_PATH` so one entry serves every session in the folder (see [Hooks on 1.5.19](#hooks-on-1519)), and the event-bridge is copied to `<cwd>/.kangentic/agy-event-bridge.cjs` on each spawn whose copy differs from the app's bridge (`.cjs` so a `"type": "module"` in the user's package.json cannot make node parse the CommonJS bridge as ESM). Second, hooks do NOT fire in `-p` print mode, so activity is `hooks_and_pty`: hook events are primary, and the PTY silence timer plus a `detectIdle` match on the idle footer (`? for shortcuts`; the running footer shows `esc to cancel` instead) cover print-mode spawns and any workspace where hook wiring was skipped.

Session ids are captured three ways: `fromHook` reads `conversationId` (present in every hook payload, camelCase protojson) from SessionStart or PreInvocation, `fromOutput` matches the graceful-shutdown summary (`agy --conversation=<uuid>`) plus print-mode JSON (`"conversation_id"`), and the status line's `conversation_id` gives the first id only (`status_first`, see [Live telemetry](#live-telemetry)). There is no `fromFilesystem` capture: `cache/last_conversations.json` holds one id per folder, so two sessions in a folder could take each other's. agy 1.1.13 also wrote it only at its exit, after the spawn-time polling window had closed. 1.6.3 writes it at the first prompt.

### Hooks on 1.5.13

Run on 2026-11-20 from a board start in a `/preview`, with an opening prompt of about 2,400 characters on the command line, after Sentry DESKTOP-4J reported a 1.5.13 conversation id captured minutes late. A second named hook beside `kangentic-events` dumped each payload whole; the scrubbed copies are `tests/fixtures/antigravity-hooks/agy-1.5.13-*.json`.

- **All six events fire:** SessionStart (within a second of the spawn), PreInvocation, PreToolUse and PostToolUse for each tool, PostInvocation, and Stop at the turn's end.
- **An interrupted turn fires no turn end.** An Esc during a tool fired neither PostToolUse nor Stop, and the engine held the turn, the tool pending, until the next prompt. The `? for shortcuts` footer painted at once, and an approval dialog keeps `esc to cancel`, so the adapter declares `idlePromptEndsOpenTurn`: the footer arms the interrupt settle window, and a turn the hooks still hold 3 s later ends as interrupted.
- **A resume fires no SessionStart.** The same task, suspended and moved back, started `agy --conversation <id>` with both hook entries wired. No SessionStart came, and its first hook was the next turn's PreInvocation. The hooks reference says SessionStart fires when a new conversation starts, and says nothing of a resume.
- **Every payload names the conversation second.** `artifactDirectoryPath`, then `conversationId`, then `cwd` and `hookEventName` (CHANGELOG 1.5.4), then `lastUserInput`, the whole latest prompt (CHANGELOG 1.4.7). The keys are in alphabetical order.
- **The id survives the bridge's cut.** The bridge keeps the first 2048 characters of a SessionStart payload, and a long prompt pushes the end past that, so the captured JSON no longer parses. `conversationId` sits about 150 characters in, and `fromHook`'s fallback scan reads it. The id was on the session's row from SessionStart. PreInvocation now captures the id alone, so its events carry no prompt text.
- **`read_file` names its file `Path`**, which the tool-start detail now reads.
- **The every-tool PreToolUse ran.** Its `allow` reply let `read_file` run with no dialog, and `run_command` still waited for approval in accept-edits mode.
- **A missing program fails silently.** A named hook whose command named a program that does not exist showed nothing in the TUI, and Kangentic's hooks beside it still ran and gave the id.

So on a machine where the hooks run, this version gives the id at once. A capture minutes late means no hook reached Kangentic, and the id came only from the shutdown summary when the session was suspended. One way to get there: every hook command starts a bare `node`, so a machine with no node on PATH runs none of them, and agy says nothing. The session-id report says which path delivered a late id (`captured_by`), whether a hook line arrived by the time the outcome was known (`hook_seen`) and whether main found `node` on PATH (`node_on_path`, see [Error reporting](../../telemetry/error-reporting.md)).

### Hooks on 1.5.19

Sentry DESKTOP-4J came back on 0.65.0 from agy 1.5.19 (Windows, PowerShell, a board start, the prompt on the command line): no hook line for the whole run, `node_on_path=yes`, and the id from the shutdown summary one to five minutes in. The same install's Codex reported `hook_seen=yes`, so node ran Kangentic's bridge there. The CHANGELOG for 1.5.14 to 1.5.16 (the newest it lists) names no change to workspace hooks; the one hook fix, a stopped hook ending its whole process group, is for Linux and macOS.

Run on 2026-11-28 from a board start in a `/preview` on 1.5.19 (updated with `agy update`), PowerShell, an opening prompt of about 2,400 characters on the command line:

- **Every event fired.** SessionStart, PreInvocation (twice), PreToolUse and PostToolUse for `read_file`, and Stop, each through the `.agents/hooks.json` Kangentic wrote. The SessionStart payload kept 1.5.13's keys (`tests/fixtures/antigravity-hooks/agy-1.5.19-session-start.json`). So 1.5.19 runs workspace hooks as 1.5.13 did, and the silent run is not a version change.
- **Its `--help` goes to stderr.** `agy --help` printed 3,506 bytes to stderr and nothing to stdout, exit 0, as Go's `flag` package does by default. Discovery read stdout alone, so it found no `--settings`, `--mode` list or `--model`: every session ran with no status line (no model, context, cost or approval waits on the card), `auto` mapped to `accept-edits`, and the model list was empty. Discovery now reads both streams, and a help run that exits non-zero is still read from its error (`readAgyHelpText`). The run after the fix passed `--settings` and the status line wrote.
- **agy re-reads `.agents/hooks.json` on every event, and its hooks inherit the session's environment.** A probe hook added to a running session's file fired on its next prompt, and saw that session's own `KANGENTIC_EVENTS_PATH` and task tag. Every spawn used to write the folder's one Kangentic entry with its own events path, so a second agy in the same folder took over the first one's hooks mid-run, and the first heard nothing more: one way to get DESKTOP-4J's silent run. An events path with no space-free token (a cross-drive session folder) wired no hooks at all, which is another. So the entry now names the events file as `env:KANGENTIC_EVENTS_PATH`, which the bridge reads from the hook's own environment: every session's entry is byte for byte the same, and each agy's hooks go to its own file. A live run on 1.5.19 sent SessionStart, the prompt and the tool start and end that way. An agy in a WSL distro or on an SSH host keeps its transport script, named by a relative token.
- **What the report says now.** `hook_load` (`readAgyHookLoadEvidence`) reads `none` for a folder with no Kangentic entry, `setup` for an entry that reaches this session's file and no line, and `replaced` for an entry an earlier build wrote that names another session's file by path.

### A Command Terminal on 1.5.20

Run on 2026-11-30 in a `/preview` on 1.5.20, Windows PowerShell, a Command Terminal with no opening prompt, after Sentry DESKTOP-56 reported an untouched agy terminal that never gave an id. The 1.5.13 and 1.5.19 runs above were board starts with a prompt on the command line.

- **No conversation until the first prompt.** Untouched for 116 s, agy fired no hook, so the events file stayed empty, and its status line wrote `conversation_id: ""`.
- **The first prompt makes it.** SessionStart, with `conversationId`, and PreInvocation reached the session's events file within a second of the Enter, then Stop at the turn's end. The status line carried the same id at once. So a Command Terminal's hooks go through the same `.agents/hooks.json` entry a board start's do.
- **What follows.** The adapter declares `sessionId.conversationStartsAtFirstPrompt`, so the session-id report sends nothing for a terminal nobody typed into (see [Error reporting](../../telemetry/error-reporting.md)). A terminal someone typed into still reports.

### Tools and turn ends on 1.5.28

Run on 2026-12-10 on Windows, outside the app, in a scratch folder with a stand-in MCP server that logged each call. The scrubbed payloads are `tests/fixtures/antigravity-hooks/agy-1.5.28-*.json`.

- **A first turn has no MCP tools.** agy connects to the plugin's server before the first model call and still gives the model none of its tools until the second turn. A `--conversation` resume starts over: its first turn has none either. A schema cache already holding the server's tools, `eager` on the server, `antigravity/alwaysLoad` on its tools, and a prompt sent late changed nothing. So the adapter declares `kangenticMcpMissesFirstTurn`: agy is not offered as a workflow's agent, whose first turn saves the plan, and a handoff's opening prompt does not name a tool it cannot see. It can still work a workflow's task.
- **Two sessions in one folder reached their own servers**, from one `mcp_config.json`, each through a relay that read its own environment. agy expands no `${...}` in the entry's `args`.
- **The server's name is `kangentic_kangentic`**, the plugin's then the server's. A `permissions.allow` rule of `mcp(kangentic_kangentic/*)` in the `--settings` file runs its tools with no dialog, and a deny rule of the user's still wins.
- **A background command** gave a Stop with `fullyIdle: false`. When it ended agy woke itself, answered, and fired a Stop with `fullyIdle: true`.
- **A dev server does not hold.** The model starts one with `IsDaemon: true`, and that turn's Stop reads `true`.
- **`toolCall.id`** is the same on PreToolUse and PostToolUse.
- **The two conversation ids are equal** for the main agent, on a resume and after `/fork` too, and differ for a subagent.
- **A main agent's Stop while its subagent runs** reads `fullyIdle: false`. The subagent's report then wakes the main agent. In six runs that turn's Stop read `true` four times and `false` twice, half a second before the status payload showed the subagent `completed`, and no Stop followed.
- **A command killed from `/tasks`** fires no hook. `task_count` goes from the status payload at once.
- **A command the model starts as a daemon never holds**, whatever it is: asked to leave a ping running after its turn, the model set `IsDaemon` on one run in four.

### Startup, login and storage on 1.6.3

Run on 2026-12-23 after Sentry DESKTOP-56, whose report could not say what an untouched agy 1.6.2 was doing. The signed-in runs were on Windows in scratch folders, outside the app. The signed-out ones were in a Linux container that never had a login.

- **A conversation reaches disk at the first prompt.** With a prompt on the command line, `conversations/<uuid>.db` appeared 1.3 to 1.8 s after the spawn, and `last_conversations.json` named the folder's conversation within 0.3 s of it. 1.1.13 wrote that map only at its exit. The map holds one id per folder, so of two sessions in one folder it names one. An agy nobody typed into made no conversation in 30 s. It did write a file under `implicit/`, which is no conversation. `storeEvidence` reads the first two (`store-evidence.ts`). It answers `present` when the map ties a new, unclaimed conversation to the session's folder. It answers `absent` when there is no new one, or the map ties each to another folder. It answers `unknown` for an SSH project, a store it could not read, or a new conversation the map does not name.
- **An older conversation can be written to by another agy.** A second launch touched the first one's files as it started. So the check goes by when a file was made, not when it was written, counting from 1 s before the spawn, or 30 s for an agy in a WSL distro, whose clock can trail this computer's.
- **`agy login --status` answers without a prompt.** It exits 0 signed in and prints the account's email. Signed out it exits 1 with `Error: not signed in; run 'antigravity login' to sign in`. On a Gemini API key (`modelProvider: "gemini"` in agy's settings) it exits 0. In every case it agreed with the TUI. The command came with 1.5.28, so `loginEvidence` runs it only when `--help` lists `login`, and it never logs or sends what agy printed (`login-evidence.ts`). An agy in a WSL distro or on an SSH host is not asked, and its answer is `unknown`.
- **The sign-in screen** is "Select login method:" over two choices. It comes before folder trust, with or without a prompt on the command line. The line above it, "You are currently not signed in.", names nothing: a signed-in agy draws it for a moment while its saved login loads.
- **The folder trust screen** asks "Do you trust the contents of this project?" and holds a prompt given on the command line. Nothing fires a hook behind it.
- **Two sessions in one folder each reached their own events file.** They ran together from one `.agents/hooks.json`, and SessionStart, PreInvocation and Stop of each went to its own.

The screens are pinned in `tests/fixtures/antigravity-1.6.3-*.txt`. One more is matched and was never recorded: what an agy told to use Google's Application Default Credentials shows when it finds none, whose words were read out of the 1.6.3 binary. The `--help` text of 1.6.3 is `tests/fixtures/antigravity-help-1.6.3.txt`.

## Live telemetry

agy's custom status line (https://antigravity.google/docs/cli/statusline) pipes a JSON state payload to a command on stdin whenever the agent state changes, at most every 300 ms. The payload carries the model (`id`, `display_name`, `effort`), the context window (`used_percentage`, `context_window_size`, the input and output totals, `current_usage`), `cost.total_usd`, `conversation_id` and `quota`.

Its documented home is the user's global `~/.gemini/antigravity-cli/settings.json`, which every agy session shares, Kangentic's and the user's own alike. So the adapter never writes it there. agy 1.4.12's `--help` lists `--settings`: "Settings for this session only, never saved: a JSON object of settings.json keys, inline or as a file path". The command builder writes the session's `antigravity-settings.json` beside its status file and passes its path:

```json
{ "statusLine": { "type": "command", "command": "node <status-bridge.js> <status.json>", "stack_with_default": true } }
```

- `status-bridge.js` writes the payload to the session's status file whole and prints nothing. `parseStatus` (`status-parser.ts`) maps it to the context bar's model, context, tokens and cost.
- `stack_with_default: true` keeps agy's built-in status line, with the `? for shortcuts` hint `detectIdle` reads.
- On Windows agy runs the command with `cmd /c`, and whether it escapes the command line is not documented, so every token stays bare. A bridge or status path with a space gets no status line rather than a broken one.
- An agy in a WSL distro runs the WSL hook transport's `status` mode (`wslStatusLineCommand`), since the distro may have no node. The `--settings` path is the one the distro sees.
- `quota` buckets with a `remaining_fraction` become rate-limit windows (`reportsRateLimits`), id `antigravity-quota-<bucket>`, used share `1 - remaining_fraction`, reset from `reset_time`. A disabled bucket and one that reports only `remaining_amount` are skipped. The doc gives no bucket's length, so the pill draws no time marker. Main stamps each window with the agent that reported it, so the pill shows agy's quota only on agy sessions and Claude's limits only on Claude's. The pill's "Updated" time is still the shared snapshot's, so an agy report refreshes it on a Claude pill too.
- `parseStatusEvents` raises an approval wait (`idle` / `permission` / `approval`) on the write where `tool_confirmation_pending` turns true, "True while a tool confirmation dialog shows". Only the edge: agy rewrites the file on every state change while the dialog stays up. The engine ends the wait on the tool's own end, the next prompt (a denial lets the model go on), or the turn's end, so nothing is raised when the dialog closes. The payload names no tool, so the wait awaits the newest call in flight. The status file and the events file are read on separate watchers, so a status read that lands after the tool's own end raises a wait with no tool to await; the next tool, prompt or turn end clears it. A read that catches the bridge mid-write is not a state: `parseStatusEvents` answers null and the reader keeps comparing against the last whole write.
- The same reader reports plan mode. `cycle_mode` is `accept-edits`, `auto` or `plan`, omitted in default mode. A write that changes whether it is `plan` raises a log-only `config_change` ("Config changed" in the activity log) carrying `planMode`, which the engine's plan-mode trail records, so a turn-end automation can tell a turn that began after the plan was left. A session launched in plan mode reports it on its first write. The hook payloads carry no mode.

The status line's `conversation_id` is not reported as the session id: main adopts every change of a reported id and the next resume follows it, agy has no SessionStart guard for that, and the doc defines the field as the active conversation, which may follow a subagent view or a `/btw` side question. It is reported as the first capture only (`SessionUsage.firstCaptureSessionId`, capture source `status_first`): main takes it while the session holds no agent session id from any channel or from its spawn, and never as a change to one it holds. That is safe because a first id comes before anything could move the active view: a subagent view or a `/btw` question needs a turn of the session's own conversation first, so until the session holds an id the active conversation is the one it launched. A resumed session starts with its id, so its status line is never read for one. On 1.5.19 the first write's `conversation_id` was the SessionStart hook's `conversationId` (`tests/fixtures/antigravity-statusline-1.5.19.json`), and a session whose hooks are silent no longer waits for its shutdown summary (Sentry DESKTOP-4J). The payload also carries a `session_id` with the same value, which nothing reads.

**Merge or replace.** The help says `--settings` takes "a JSON object of settings.json keys", not that it is merged over the saved file, and the settings doc does not mention the flag. Had agy replaced the saved settings with a status-line-only file, the session would lose the user's `trustedWorkspaces` (and stop at the folder trust prompt) and their permission rules. So the file also repeats the saved values of `trustedWorkspaces`, `permissions`, `toolPermission`, `enableTerminalSandbox` and `agentMode` (`AGY_SESSION_GUARD_KEYS`), and the session sees them either way. Every spawn path awaits `ensureTrust` before it builds the command, so the copied trust list already names the folder. Nothing else is copied: the file sits in the project's `.kangentic/`, and settings.json can hold a custom model provider's credentials. Replaced, the session would still lose the user's other preferences (theme, model default, notifications), which is cosmetic. A signed-in run should still confirm which it is. Kangentic changes the copied values in one place: with MCP wired, `permissions.allow` also lists Kangentic's own tools (see [MCP](#mcp)). They are the user's own settings, not a mode Kangentic chooses: the permission modes above still map only onto agy's documented launch flags. A user's own `statusLine` is not among the copied keys, so inside a Kangentic session agy runs Kangentic's status line (stacked under its built-in one) in place of the user's script, as Claude's per-session settings replace a user's status line. Their saved setting is untouched for every session outside Kangentic. A read-only probe for this, `agy -p "/config"` on 1.4.12, ran a billed model turn, despite the changelog's claim that print-mode slash commands answer without one.

Discovery reads `--help` for the agy a spawn detected. `ensureTrust` starts it once per CLI path and waits up to 8 s for it (`DiscoveryWarmup`), since the agent list no longer reads an agy nothing has started. An agy whose `--help` has not answered by then is treated as an older CLI for that session: no status line, and `auto` maps to `--mode accept-edits`. The command builder logs this once per CLI path.

An agy whose `--help` lists no `--settings` gets no status line and has no telemetry channel at all: neither the interactive transcript nor the hook payloads carry usage (verified on 1.1.13). `liveTelemetryUnsupported` ("Telemetry: TUI only") stays as the fallback. The renderer shows it only while no model name is known, so a status-line report hides it. The board model pill is also seeded from a `--model` override via `configuredModelFromCommand`.

## MCP

The Kangentic MCP server is registered as a WORKSPACE PLUGIN at `<cwd>/.agents/plugins/kangentic/` (`plugin.json` marker + `mcp_config.json`). A bare workspace `mcp_config.json` (no plugin wrapper) does not load (upstream google-antigravity/antigravity-cli#60). `--settings` cannot carry it per session: it takes settings.json keys, and MCP servers live in `mcp_config.json`.

Every session in the folder shares that file, so its entry names none of them. It starts the stdio relay (`kangenticMcpRelay`, [`mcp-relay-bridge.js`](bridge-scripts.md#mcp-relay-bridgejs)), which agy runs with the session's environment, and `buildEnv` puts that session's `KANGENTIC_MCP_URL` and `KANGENTIC_MCP_TOKEN` there. So `kangenticMcp` is `'per-session'`, and the file holds no URL or token. An agy in a WSL distro or on a host gets the folder's copy of the hook transport's script in its `mcp` mode, with no node needed (see [WSL](#wsl)).

**With no node on this machine** the entry falls back to the form agy had before: `serverUrl` and a `headers['X-Kangentic-Token']` entry, which agy dials with streamable HTTP. That one holds the last session's URL and plaintext token for the whole folder, which is better than no tools at all. `ensureTrust` waits for the node lookup before the command is built, and only a node it found gets the relay.

**The first turn has none of these tools** ([measured](#tools-and-turn-ends-on-1528)). Nothing tried changes that, `_meta: {"antigravity/alwaysLoad": true}` on each tool included, so Kangentic does not send it.

**No dialog for Kangentic's own tools.** With MCP wired, the session's `--settings` file adds `mcp(kangentic_kangentic/*)` to the user's saved `permissions.allow`. Every saved rule stays, and a saved value of another shape is left as it is. An agy whose help lists no `--settings` asks before each one.

`removeHooks()` deletes the plugin dir once the folder's last session exits or suspends. A spawn with MCP wiring holds the folder even without an events pipeline, so a neighbour's exit never deletes the plugin under it.

The runtime files are also hidden from git for the session's lifetime: the command builder seeds `.git/info/exclude` (the local, never-committed ignore file, resolved through the worktree's `commondir` so one seeding covers every worktree of the repo) with `.agents/plugins/kangentic/`, `.kangentic/`, and - only when Kangentic created the file itself - `.agents/hooks.json`. Ignore rules affect untracked files only, so a user's own tracked `.agents` customizations keep normal git visibility, while the plugin, which holds a token on a machine with no node, can never ride into a commit on a `git add -A`. The marker comment in the exclude file says the lines are safe to remove. This mechanism originated here and now lives in `src/main/agent/shared/git-exclude.ts` (generic `# kangentic:` marker; the legacy antigravity-branded marker is recognized by prefix so already-seeded repos never gain a second marker block), shared by the Gemini, Qwen, Droid, and Grok builders and OpenCode's plugin install - each with its own pattern list and created-by-us carve-outs.

## Trust

agy stores workspace trust as `trustedWorkspaces: string[]` (exact absolute paths) in `~/.gemini/antigravity-cli/settings.json` - NOT Gemini's `trustedFolders.json`, and with no per-entry trust level. Trust is exact-path, not inherited: agy prompts for a task worktree even when the repository root above it is already trusted (observed live), so `ensureTrust` writes one entry per spawn cwd rather than relying on ancestor coverage, and the TUI's workspace trust confirmation never blocks an automated spawn. `onWorktreeRemoved` drops the exact-path entry so the list does not grow one dead entry per task, and `onProjectRelocated` re-keys both the trust entry and the `last_conversations.json` mapping.

## Session History and Transcript

Each conversation writes a parseable JSONL transcript at `~/.gemini/antigravity-cli/brain/<conversationId>/.system_generated/logs/transcript.jsonl` (steps: `USER_INPUT` with the prompt wrapped in `<USER_REQUEST>`, `PLANNER_RESPONSE` with `thinking` / `content` / `tool_calls`, `ERROR_MESSAGE`, `CHECKPOINT`). `parseTranscript` maps the newest part of it into `TranscriptEntry[]`, `readTranscriptPage` pages the rest for the Conversation viewer, and `transcriptToolCounts` counts its tool calls. The conversation store itself (`conversations/<uuid>.db`) is SQLite with opaque protobuf step payloads and is not read.

There is no `parseTranscriptWindow`, so the conversation index covers the newest `MAX_PARSE_SOURCE_BYTES` of a long conversation. The indexer resumes a windowed walk from a stored byte offset and chunks each window's entries, which assumes an append-only file. agy writes steps out of order and more than once (last write wins) and rewrites the transcript on compaction (CHANGELOG 1.1.13), so a walk would index a re-emitted step twice and resume into a rewritten file.

`fileChangeTools` names `write_to_file`, `replace_file_content` and `multi_replace_file_content` by `TargetFile`, so the memory index's change corpus finds an agy session's edits. The names are the hooks reference's tool list; `TargetFile` is the argument `write_to_file` carries in the transcript (measured on 1.1.13).

The transcript flushes ON SUBMIT (measured: 84ms worst append latency across short and long turns), which is what qualifies the command-injection verifier - see [command-injection.md](../../architecture/automations/command-injection.md).

## Command Terminal live swap

`getInjectionSequence` sends `/model <slug>` and then `/effort <level>` for the fields that changed, model first so the level lands on a model that has it. `/model <name>` switches by "name, slug or label" (CHANGELOG 1.1.22); `/effort <level>` sets the level directly (https://antigravity.google/docs/cli/commands/effort, CHANGELOG 1.1.5). Both also save the choice as agy's default for later sessions, which a `--model` or `--effort` flag does not. A level the model lacks is refused in the TUI with the levels it supports. Unmeasured: agy shows an argument dropdown while `/model` is typed (CHANGELOG 1.2.4), and whether the submitting Enter takes the typed slug or the highlighted suggestion is not documented.

## Headless runs

- **Auto-name (`summarize`)** runs `agy -p ... --output-format json` through a hidden PTY (`print-runner.ts`), since `agy -p` hangs when stdio is not a TTY (upstream #318). See [Auto-name](auto-name.md).
- **Knowledge Graph answer (`answerFromContext`)** sends the prompt on stdin as one stream-json user message, read-only under `--mode plan`, and streams `text_delta` (`answer-stream.ts`, measured on 1.2.11). No search: the headless run soft-denies any tool that needs a permission it cannot prompt for.
- **Warm answer session (`openAnswerSession`)** keeps that same run open for a chat. The headless doc (https://antigravity.google/docs/cli/headless) says one `--input-format stream-json` process runs a full turn per stdin message, ends each turn with its own `result` event, and keeps one `conversation_id`. Both paths build their flags from `antigravityAnswerArgs`, so they cannot drift. The session's conversation is removed once its process is gone, as the one-shot run's is. Its id is read off every stdout line through the shared session's `onLine`, the `init` event that arrives before any turn included, so a prewarmed session nobody asks leaves nothing behind either.

## WSL

An agy installed in a WSL distro runs there (`supportsWslCli`) when its CLI path names it (`\\wsl.localhost\<distro>\...`). The session starts agy's Linux path in a `wsl -d <distro>` shell. Its hooks call the WSL hook transport's script in place of the node bridge, since a distro may have no node: `sh <token> event <type> <directives>` (`wslAgentsHookCommand`). The token is the folder's copy of the script, `.kangentic/agy-wsl-hook.sh` (`AGY_WSL_HOOK_COPY_NAME`), named relative to `.agents/` and space-free, by the same rule the bridge token follows, because agy splits a command on whitespace and keeps quotes literal. The script finds the session's own folder through `KANGENTIC_WSL_HOOK_DIR`, and agy passes the payload on stdin, which its `event` mode reads. So the folder's one `hooks.json` names no session, as the node bridge's entry does not, and Gemini, Qwen and Grok name a copy per folder the same way. Its status line runs the session's own copy in `status` mode, and its `--settings` file is named by its `/mnt` path. The MCP plugin runs the folder's copy too, on NAT and mirrored networking alike: `{"command": "sh", "args": [<script>, "mcp"]}`, with the URL and token in the session's environment.

The data root, the trust store, the transcripts and an answer's conversation cleanup are the distro's `~/.gemini/antigravity-cli`. Trust entries are the `/mnt` path, compared with Linux case, and a removed worktree's entry goes from the distro's settings while the distro runs. The title run's hidden PTY starts `wsl.exe` in place of the CLI, with its scratch folder trusted in the distro. `--help`, `agy models` and a Knowledge Graph answer run through `wsl.exe` too. A warm answer session for a distro path whose facts detection has not read yet refuses, and the answer takes a fresh run. Not yet run against an agy installed in a distro, and agy's stdio MCP entry shape comes from its config, not from a run.

## Built from documentation

Built on 2026-11-03 from agy's documentation and its 1.4.12 `--help`. None of these has run against a real agy yet:

| Behavior | Source |
|----------|--------|
| Quota buckets as rate-limit windows, the approval wait from `tool_confirmation_pending`, and plan mode from `cycle_mode` | statusline doc |
| `parseStatus`'s usage fields. The per-session status line itself has run, on 1.5.28 | statusline doc; `agy --help` (1.4.12) for `--settings`, which no changelog entry dates. Whether the file merges over the saved settings is undocumented (see [Live telemetry](#live-telemetry)) |
| `--mode auto`, and `dontAsk` -> `--mode plan` | modes doc; CHANGELOG 1.3.5 and 1.4.4; `agy --help` (1.4.12) |
| Effort levels from the `--effort` help line (`xhigh`, `max`) | `agy --help` (1.4.12); `/effort` doc |
| `getInjectionSequence` (`/model`, `/effort`) | `/effort` doc; CHANGELOG 1.1.5 and 1.1.22 |
| `openAnswerSession` | headless doc |
| `fileChangeTools` tool names | hooks reference |

## SSH

An agy on a remote host over SSH (#913) runs as `agy`, found by the host's login `PATH` (`remoteCliName`), so it must be installed there and signed in beforehand. Sign-in is a browser OAuth that Kangentic cannot complete for a host, so run `agy` once on the host first. It is checked only against a fake host in `tests/unit/antigravity-ssh-remote.test.ts`, never against a real agy or host.

- **Synced files.** `remoteFiles()` declares the host's `~/.gemini/antigravity-cli/settings.json` (the workspace trust entry for the working folder's host path is merged into the user's file), and the project's `.agents/hooks.json` (Kangentic's named hook merged beside the user's), `.kangentic/agy-wsl-hook.sh`, `.agents/plugins/kangentic/plugin.json` and `.agents/plugins/kangentic/mcp_config.json`. The per-session status-line settings file that `--settings` names (`antigravity-settings.json`) sits in the session's folder, so the relay sends it to the same place on the host (`remoteSessionFiles()`). The `mcp_config.json` is written owner-only (0600): it holds no token now, but the host can still have one from an earlier build. All of them are put back as the user had them when the session releases, and a file Kangentic created is added to the host's `.git/info/exclude`.
- **Hooks and MCP** run through the WSL hook transport's script, as for a distro, so the host needs no node. The hook token is the folder's copy of the script named relative to `.agents/`, the same on the host as here because the shell folder mirrors the project's folder. The MCP plugin runs that copy by its path on the host, and no file names a session.
- **Transcript.** `remoteTranscriptFiles()` names `~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl`, in this computer's mirror of the host's home ([SSH remote hosts](../../platforms/ssh-remote.md#transcripts)). A resume has the id at spawn. A new conversation's id arrives at its first turn (the hook), and the relay asks the adapter again then, so the copy starts as soon as the id is known. The transcript, its tool counts and the viewer read what has arrived and never wait (`locateSessionHistoryFile` looks once). The SQLite file beside it is not copied.
- **A trust entry for a removed worktree** is not dropped from the host's settings.

## Limitations

- **No MCP tools on the first turn**, so agy cannot be a workflow's own agent ([measured on 1.5.28](#tools-and-turn-ends-on-1528)).
- **A background command is seen only at a turn end.** agy names no command, so the board shows that something is running and not what. Its status line shows everything having ended, never which.
- **No subagent tracking.** `invoke_subagent` starts a subagent that runs in the background (https://antigravity.google/docs/subagents). Its own hooks fire, and Kangentic drops its turn events rather than counting it. The main agent's turn end still holds the task while one runs.
- **No compaction or session-end hook.** The hooks reference lists neither.
- **No plan exit or plan auto-approval.** agy documents no plan approval tool or hook.
- **No transcript usage.** Neither `transcript.jsonl` nor the hook payloads carry token counts; per-run usage reaches the board only through the status line.
- **Effort levels are the CLI's, not the model's.** The picker offers every level `--effort` lists, `xhigh` and `max` included, and only some models have those. What `--effort max` does at launch on a model without it is not documented.
- No `probeAuth` / `loginCommand`: sign-in is keyring + Google Sign-In completed inside the TUI (works through the PTY). agy has had `agy login` and `agy login --status` since 1.5.28. Only the session-id report uses the second (`loginEvidence`, above). To change the signed-in account, use the TUI's `/logout` (since 1.1.26) and then `/login` (named in the 1.2.4 changelog); `agy changelog` prints both entries. With `GEMINI_API_KEY` set, `/logout` only explains that the key comes from the environment. The keyring holds one login per machine, so agy has no card in Settings > Accounts yet (`docs/integrations/accounts.md`).
- Slash auto_commands are `verify: 'none'`: the TUI rejects an unregistered `/command` client-side ("Unknown command") and records nothing (`canVerifySlashSubmission` is false).
- Handoff transcript cleanup captures the last turn only (no response marker glyph; same limitation as Gemini).
- **Pasted images are unprobed since 1.4.9.** A 2026-09-18 probe on 1.1.13 inserted a pasted path as text. CHANGELOG 1.4.9 says a dragged image file now attaches, so `pastedImageNativeExtensions` waits on a new probe.
