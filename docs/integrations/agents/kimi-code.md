---
type: Reference
title: Kimi Code
description: Kimi Code CLI 2.x, built from its docs and source and partly checked against a real 2.9.1, with no starting prompt so Kangentic types the first prompt in, session ids captured from session_index.jsonl, protocol 1.5 wire.jsonl parsed into activity, usage and transcripts, Always Ask, Ask When Needed, Never Ask and Plan modes, Kangentic's MCP tools through a stdio relay in .kimi-code/mcp.json, background commands, models from config.toml, and WSL.
tags: [agents, adapter, kimi]
sources:
  - resource: src/main/agent/adapters/kimi/kimi-adapter.ts
  - resource: src/main/agent/adapters/kimi/command-builder.ts
  - resource: src/main/agent/adapters/kimi/session-history-parser.ts
  - resource: src/main/agent/shared/first-message-scan.ts
  - resource: src/main/agent/adapters/kimi/session-index.ts
  - resource: src/main/agent/adapters/kimi/kimi-home.ts
  - resource: src/main/agent/adapters/kimi/wire-parser.ts
  - resource: src/main/agent/adapters/kimi/transcript-parser.ts
  - resource: src/main/agent/adapters/kimi/transcript-usage.ts
  - resource: src/main/agent/adapters/kimi/subagent-transcripts.ts
  - resource: src/main/agent/adapters/kimi/config-toml.ts
  - resource: src/main/agent/adapters/kimi/login-evidence.ts
  - resource: src/main/agent/adapters/kimi/mcp-config.ts
  - resource: src/main/agent/shared/kangentic-mcp-server.ts
  - resource: src/main/agent/mcp-relay-bridge.js
  - resource: src/main/agent/adapters/kimi/cached-file.ts
---
# Kimi Code

The adapter drives Kimi Code CLI 2.x (npm `@moonshot-ai/kimi-code`, binary `kimi`, [MoonshotAI/kimi-code](https://github.com/MoonshotAI/kimi-code)), built against 2.4.1, the `latest` release of 2026-10-30.

**Built from documentation.** Every flag, path, record and result string below comes from the CLI's docs and source, read on 2026-11-03. On 2026-12-10 a real 2.9.1 on Windows ran in Kangentic against a local stand-in for the model API. That checked the [MCP relay](#kangentic-mcp), the typed first prompt, the session index, a turn end from the wire and [background commands](#background-commands). The specs drive `tests/fixtures/mock-kimi.js`, which behaves as we read the CLI, and the parser tests also replay the CLI's own sample sessions, copied byte for byte into `tests/fixtures/kimi-upstream-sample-*.jsonl` at tag 2.4.1. Those samples hold no tool call, turn end or interaction record. The 2.9.1 wire files in `tests/fixtures/kimi-background/` hold the first two, and an interaction rests on `wire-manifest.d.ts`. [What needs a live probe](#what-needs-a-live-probe) lists what a real run must check.

Sources, under `github.com/MoonshotAI/kimi-code/blob/main/`. The CLI's own docs are in that repository's `docs` folder, and the adapter's comments cite them relative to it (`en/reference/kimi-command.md`):

- `en/reference/kimi-command.md`, `tools.md` and `slash-commands.md`
- `en/configuration/config-files.md`, `data-locations.md` and `env-vars.md`
- `en/customization/mcp.md` and `hooks.md`, `en/guides/interaction.md`
- `apps/kimi-code/src/cli/commands.ts`, `apps/kimi-code/src/cli/v2/run-v2-print.ts`, `apps/kimi-code/src/tui/components/chrome/welcome.ts`
- `packages/agent-core-v2/docs/wire-manifest.d.ts`, and under `packages/agent-core-v2/src/`: `agent/contextMemory/loopEventFold.ts`, `features/plan/exitPlanModeReview.ts`, `agent/tools/os/bash/bashTool.ts`, `_base/utils/workdir-slug.ts`

## The 1.x CLI

The adapter used to drive the Python `kimi-cli` 1.x (`~/.kimi`, `-w`, `--prompt`, caller-owned `--session <uuid>`, wire protocol 1.9). That repository is archived, and its last release, 1.52.0, runs no agent: any argument prints a deprecation notice and exits 0, and a bare `kimi` downloads and runs the Kimi Code installer with no prompt. So never probe with a bare `kimi`. `--version` and `--help` are safe on either CLI.

Detection reads a 1.x install as not installed (`parseKimiVersion`), because `kimi, version 1.x` is not a CLI this adapter can drive. The output's shape decides that, not the number: Kimi Code's own releases run 0.1 to 0.43, then 2.0.0, with no 1.x on npm, and both print a bare version. So a 0.x install is detected, though the adapter was built against 2.4.1 and an old one may lack a flag it passes. A resume of a 1.x session cannot work either: Kimi Code reads `~/.kimi` only through `kimi migrate`. Run that once from your own shell. Kangentic's sessions turn its first-launch screen off, because that screen's default is "Migrate now" and the typed first prompt's Enter would pick it.

## CLI detection

`AgentDetector` probes `kimi --version`, which prints the bare version. Fallback paths are the install script's `~/.kimi-code/bin/kimi`, or `%USERPROFILE%\.kimi-code\bin\kimi.exe` on Windows. An npm global install is on PATH.

## Command building

```
kimi [--session <id>] [--plan | --yolo | --auto] [--model <alias>]
```

The working directory is the PTY's cwd, since the CLI has no `-w`. The command never carries a prompt. A positional argument fails with "unknown command", and `-p` runs one prompt and exits with no TUI. So `freshPromptDelivery` and `resumePromptDelivery` are both `'typed'`: the engine keeps the prompt off the command line and hands it back (`SpawnOutcome.typedOpening` on a fresh session, `unsentPrompt` on a resume), and the caller types it in once the agent is ready.

`buildEnv` sets, per process and with nothing persisted:

| Variable | Why |
|----------|-----|
| `KIMI_CODE_TRUST_WORKSPACE=1` | Answers the folder trust prompt, which every new worktree would raise and which exits the CLI when declined. It trusts every folder a session runs in, a fresh clone included, and loads that folder's project `mcp.json` |
| `KIMI_CODE_NO_AUTO_UPDATE=1` | Turns off the update preflight, whose prompt would take the typed first prompt as its answer |
| `KANGENTIC_MCP_URL`, `KANGENTIC_MCP_TOKEN` | This session's own URL on Kangentic's MCP server and its token, when the session has one. The relay in `.kimi-code/mcp.json` reads them, and the file holds neither ([Kangentic MCP](#kangentic-mcp)) |
| `KIMI_SHARE_DIR=.kangentic-no-kimi-cli-data` | Names a folder that does not exist, so the CLI finds no 1.x data and skips its migration screen. It overrides a value you exported. Only the migration code reads it (`migration/legacy-source.ts`) |
| `KIMI_MODEL_THINKING_EFFORT=<level>` | A column's effort. The CLI has no effort flag. The docs say this applies to the `kimi` provider only |

## Permission modes

| Mode | Label | Flag |
|------|-------|------|
| `plan` | Plan (Read-Only) | `--plan` |
| `default` | Always Ask | none (the CLI's `manual` default) |
| `auto` | Ask When Needed (YOLO) | `--yolo`. It still asks for sensitive files, dangerous commands and a plan exit |
| `bypassPermissions` | Never Ask (Auto) | `--auto`. Only a plan waits for review |

The CLI has no accept-edits or deny-unless-allowed mode, so neither is offered. A stored one passes no flag. A resume passes the mode again, which overrides the one stored in the session.

## Session id capture

Kangentic cannot choose an id: `--session` only resumes, and an unknown id fails with `Session "<id>" not found.`. A new session has no id and no folder until its first message, so the id is captured after the typed prompt lands:

1. **Session index**: `runtime.sessionId.fromFilesystem` reads `session_index.jsonl` for the newest live session whose `workDir` is this cwd, whose folder was made since the spawn (5 s of slack, 30 s for a WSL distro, whose clock can drift), and whose id no other session of this run holds (`claimedSessionIds`, read afresh on each poll). The CLI records `process.cwd()`, so a cwd reached through a symlink is compared in both spellings.
2. **Welcome box**: `Session:   <id>`, printed on a resume. A 2.9.1 fresh session prints it too, after its first message.
3. **Exit hint**: `To resume this session: kimi -r <id>`, printed on stderr when the session has content.

A Command Terminal has no opening prompt, so its first message, and its index line, come whenever its user types. The scan therefore runs until it finds the session, the session gets an id another way, its PTY exits, or the row goes away (`shouldContinue`), or 5 minutes pass since the spawn, the manager's `SESSION_ID_CAPTURE_CEILING_MS`. It reads once a second for the first 90 s and every 5 s after, with a last read one second inside the ceiling, so the report built there reads the scan as settled. An unchanged index is not read again: a poll costs a stat of the index, a pass over its cached lines, and a stat of the newest candidate's folder. Until Sentry DESKTOP-6Z on 0.69.0 the scan stopped at 90 s, so a first message sent later was never captured, and the session had no activity, usage, transcript or resume. Past the 5 minutes only the exit hint can still carry the id.

An index match can be another session's. The scan passes over an id a sibling claimed, and `SessionIdManager` drops one that a session in the folder already holds, or any match while another Kimi session with no id started there within 60 s, or is still scanning, or dropped its own match less than 5 minutes after its spawn. A scan that waits minutes for a first message can see a sibling's session however far apart the two started, so two Kimi terminals in one folder that both have no id take no id from the index while either still scans. Those sessions get their id from the exit hint, or stay with none. Per-task worktrees keep that rare.

For the never-captured report, `sessionId.storeEvidence` answers whether the index holds this session: `present` for a session of this cwd made since the spawn whose id no other session claimed, `absent` for a clean miss or no index at all, and `unknown` when the index cannot be opened or the session is on an SSH host. The adapter declares `conversationStartsAtFirstPrompt`, so a Command Terminal nobody typed into, or one where text was typed and never sent, reports nothing ([Error reporting](../../telemetry/error-reporting.md)). `sessionId.loginEvidence` says whether Kimi was signed in ([Authentication](#authentication)). A signed-out Kimi whose index holds no session reports nothing either.

## Session history

Data lives under `$KIMI_CODE_HOME`, else `~/.kimi-code`. Each session is `sessions/<workspaceId>/<id>/`, and its main agent writes `agents/main/wire.jsonl`. A session is located through `session_index.jsonl`, which names its folder, so no folder name is computed: `wd_<slug>_<sha256 prefix>` has a managed form (`wm_<uuid>`) and a case rule on Windows that a computed name would miss. The index and `config.toml` are parsed again only when their size or mtime changes (`cached-file.ts`), since the id capture polls one and every transcript window looks a session up in it.

Line 1 of the file is `{"type":"metadata","protocol_version":"1.5","created_at":...}`. Every other line is `{"type":"<record>", ...payload, "time":...}`, with `time` in milliseconds, as the CLI's own samples show. A `parseWireJsonl` chunk stands alone unless the session's parser passes its memory of open calls, and its `switch` over `KIMI_DISPATCH_TYPES` is exhaustive.

| Record | Activity | SessionEvent |
|--------|----------|--------------|
| `turn.prompt`, `turn.steer` | → Thinking | `Prompt` |
| `turn.ended` | (released) | `Idle` (completed, blocked), `Interrupted` (cancelled), `TurnFailed` (failed) |
| `turn.step.retrying` | (preserve) | `TurnRetrying` (`errorName`) |
| `turn.step.interrupted` | (preserve) | `Notification` |
| `context.append_loop_event` `step.begin` | → Thinking | none |
| `context.append_loop_event` `step.end` | (preserve) | none; the step's token usage |
| `context.append_loop_event` `tool.call` | (preserve) | `ToolStart` (`toolId`; detail = the command for `Bash`, else the tool name) |
| `context.append_loop_event` `tool.result` | (preserve) | `ToolEnd`, tagged `ExitPlanMode` for an approved plan |
| `interaction.request` | (released) | `Idle` (`IdleReason.Permission`, `waitKind` approval or question). `user_tool` waits on no person and is skipped |
| `interaction.resolved` | → Thinking | none |
| `subagent.spawned` | (preserve) | `SubagentStart` (`subagentId`; detail = its name) |
| `subagent.completed`, `.failed`, `.cancelled` | (preserve) | `SubagentStop` (`subagentId`) |
| `task.started`, `task.terminated` of a `process` | (preserve) | `BackgroundShellStart`, `BackgroundShellEnd` (detail = the task id), see [Background commands](#background-commands) |
| `full_compaction.begin` | → Thinking | `Compact` |
| `plan_mode.enter`, `.exit` | (preserve) | `Notification` |
| `token_counting.*`, `llm.request`, `usage.record` | (preserve) | none; context tokens and the live model |

"Released" means the event moves the engine and the chunk forces no activity, so a turn end reaches the On agent turn end automations. A plan review is a tool approval, so it is an `approval` wait. An approved plan's result output starts `Exited plan mode.`, and no rejected, revised or dismissed one does, which is how the parser names the plan exit from the result alone.

A `tool.result` names only its call id, so each session's parser (`sessionHistory.createParse`, called with the session's `reportsBackgroundCommands` stamp) remembers an open call's tool and tags its start and its end with it, and the live per-tool breakdown is right as it happens. Two cases stay `AgentTool.Bash`: an end whose start was never read, as after a watcher that began at the end of the file, and `ExitPlanMode`, whose name on an end means an approved plan.

The context window comes from the alias's `max_context_size` in the host's `config.toml`, never a guess. A WSL install's config is the distro's, so its context bar shows tokens with no percentage.

## Background commands

A command Kimi runs in the background holds the task `thinking` until it exits ([Background commands](background-commands.md)). The wire carries it: `task.started` with `info.kind: "process"` and a `taskId` such as `bash-a1tvt3bu`, then `task.terminated` with the same id. Both come for a `Bash` with `run_in_background`, for a foreground `Bash` that passes its timeout (Kimi moves it to the background), and for one the agent stops with `TaskStop`. A foreground `Bash` that returns writes neither. The command is in `info.command`, so `--kangentic-no-activity-hold` is read from the start record. The parser turns these records into a start and an end only for a session registered with `reportsBackgroundCommands`, the stamp the session got at spawn, so a session whose hold was never declared gets neither from the wire.

Kimi opens a turn of its own when the command exits, to tell the agent. That turn starts 1 ms after `task.terminated`, inside the engine's stability window, so the task never reads idle in between. Measured in Kangentic with a 40 second command: the turn ended at once, the task stayed working, and the column's On agent turn end script ran once, after the command exited.

The session is offered `kangentic_mark_background_service` only with an MCP URL of its own, so `backgroundCommands` is declared only when [`kangenticMcp`](#kangentic-mcp) is `'per-session'`. The agent gets no hint at a launch, since Kimi reads hooks only from the user's `config.toml`. `kangenticMcp` answers for a CLI on this computer, so a WSL session holds nothing on a computer with no `node`, though its relay gives it a URL of its own. In a WSL distro the process id is the distro's, so the hold ends on `task.terminated`, or at the 5-minute cap. On an SSH host the live wire is not read, so nothing holds.

## Transcripts and usage

- `parseTranscript`, `parseTranscriptWindow` and `readTranscriptPage` read `turn.prompt`, `content.part` runs, `tool.call`, `tool.result` and compaction records. Uuids are `<session>:<physical line>`, so all three mint the same ones.
- `transcriptUsage` sums every `step.end` usage in the main file. A partial read answers nothing rather than a smaller total.
- `transcriptToolCounts` counts distinct `toolCallId`s per tool and honours `sinceMs` and `untilMs`, since every resume appends to one file (`scopesTranscriptReadsByTime`).
- `statSubagentTranscripts` and `parseSubagentUsage` read each `agents/<subagentId>/wire.jsonl`, with the name and parent call from the main file's `subagent.spawned`.

## Kangentic MCP

The CLI has no MCP flag or environment variable for one session. It reads `$KIMI_CODE_HOME/mcp.json` and the working directory's `.kimi-code/mcp.json` (the docs say the repository root, and 2.9.1 reads the working directory), and the docs name no `${VAR}` expansion. So a URL in the file would be every session's in that folder. 2.9.1 reads the file again when it changes, so with two sessions on the old HTTP entry, the first one's calls moved to the second one's URL in the middle of a turn.

The entry is therefore the stdio relay `mcp-relay-bridge.js` ([Bridge scripts](bridge-scripts.md#mcp-relay-bridgejs)), the same for every session in the folder. A local stdio server inherits the CLI's environment (`mergeStdioEnv` in `mcpCore/client-stdio.ts`), where the relay finds that session's URL and token. Each session has its own URL, so `kangenticMcp` is `'per-session'`.

| Where the CLI runs | Entry | URL |
|--------------------|-------|-----|
| This computer, with `node` | `node <app>/mcp-relay-bridge.js` | Its own |
| This computer, with no `node`, or before the boot's lookup has answered | HTTP, `url` and `bearerTokenEnvVar` | The folder's |
| A WSL distro, on any networking | `sh <cwd>/.kangentic/kimi-wsl-hook.sh mcp` | Its own |
| An SSH host | the same, by its path on the host | Its own |

With no `node` the relay would leave the session with no tools, so the old entry stays for that case, and `kangenticMcp` answers `'shared-folder'`. `ensureTrust` waits for the lookup, which gives up after 12 seconds (the login shell's 10 plus 2), so a session started right at boot gets the answer. The token is never in the file. The HTTP entry names its variable, and the CLI sends `Authorization: Bearer <token>`, which our server accepts beside `X-Kangentic-Token`.

`.kimi-code/mcp.json` is merged with the user's servers. A file Kangentic creates is git-excluded, and the entry comes out when the folder's last session releases it (`SharedFolderHolds`). A file Kangentic cannot parse is left alone and is the `kangenticMcpBlockedReason`. A `kimi` you start yourself in the folder while a Kangentic session holds the file connects to the relay and sees no tools and no error.

The agent sees each tool as `mcp__kangentic__<tool>`. Always Ask and Plan ask before each call, and the other two modes do not. The permission rules that could change that are in the user's `config.toml`, which Kangentic does not edit.

**Known limit.** A Windows session and a WSL session in one folder need different entries, so the later one rewrites the file for both.

Kimi still cannot be a Workflow agent, because its fresh prompt is typed (`canBeWorkflowAgent`).

## Models and effort

`--model` takes an alias, a key in `config.toml`'s `[models]`. No command lists models, so `discoverCapabilities` reads the aliases from the user's config, with `display_name` and the `.overrides` table, after `--help` confirms the flag. Effort levels are the union of every model's `support_efforts`. Kangentic keeps no model list of its own.

A live model swap has nothing to type: `/model <alias>` opens the picker rather than switching.

## Authentication

`probeAuth` answers `true` for a `credentials/*.json` from `/login`, or a model configured in `config.toml`, and `false` for neither. It reads a WSL install in its distro's home. A row of its `AGENT_LIST` result drives the sign-in hint in the welcome grid and Settings > Agent. The welcome grid marks it with the attention color only when no other agent is ready; beside a ready agent it is a plain **Copy login** link.

A Kimi with no current model refuses a prompt with "LLM not set, send /login to login" and makes no session, so no id ever comes. The current model is `--model`, else `KIMI_MODEL_NAME`, else `default_model`. Kimi never picks one from `[models]`, so a list with no default is refused too unless `--model` names an entry (2.12.0 source, `hydrateLazyConfigDefaults` and `sendNormalUserInput` in `apps/kimi-code/src/tui/kimi-tui.ts`).

`loginEvidence` (`login-evidence.ts`) answers that for the missed session id report. It is stricter than `probeAuth`, because `signed_out` can drop the report:

| Answer | When |
|--------|------|
| `signed_in` | A `credentials/*.json` whatever the model, a `default_model`, or, for a CLI on this computer, `KIMI_MODEL_NAME` in Kangentic's own environment |
| `signed_out` | The home folder is there, and it holds none of them and no configured model |
| `unknown` | Models configured with no default, since a column's `--model` may name one and `loginEvidence` is not told it. A file that cannot be read. No home folder, or a file in its place, since Kimi makes one at every interactive launch, so its home is somewhere else. No CLI path, or a distro stored without its homes. A session on an SSH host |

Two working setups can still read `signed_out`: a `KIMI_MODEL_NAME` set in a distro or only in a shell profile, and a `KIMI_CODE_HOME` set only in a shell profile while an old `~/.kimi-code` is still there. An id that never came then reports only if the index holds the session, and a late id only once a prompt was seen. No prompt is ever seen without an id, because Kimi's prompt event comes from `wire.jsonl`, which is found by the id.

## Accounts

Kimi has no accounts in Settings > Accounts yet ([accounts](../accounts.md)). `KIMI_CODE_HOME` moves everything, and by Kimi Code's source an account folder could link `sessions` back to the user's home. It was not built because nothing could be measured (no Kimi Code 2.x on the dev machine) and three parts need care first: `config.toml` holds the login's own provider and model entries beside the user's settings, so it can be neither copied nor left out; `session_index.jsonl` stores absolute paths through whichever home wrote them, which Kangentic's own index reads; and the session locks and the local database have never been run through a folder link on Windows.

## Headless runs

- `summarize` runs `kimi [--model] --output-format stream-json -p <prompt>` in the answer home and reads the last `assistant` line. The prompt can only be an argument, which a title fits, and it goes on one line because an npm install runs through a `.cmd` shim. `-p` forces Never Ask, and rejects `--plan`, so the run stays out of the project, though a task's text, which can come from an imported issue, still reaches a run that asks for no approval. It saves a session in the answer home, and the CLI has no delete command.
- `answerFromContext` is not implemented. An answer prompt runs to about 50k characters, past a Windows command line, and `-p` reads no stdin and has no read-only mode.

## WSL

`supportsWslCli` is set: Kimi Code ships Linux glibc builds. The command head is the distro's path, the MCP entry is the folder's copy of the hook transport's script, which needs no node in the distro, and the home, index and credentials are read through the distro's share, for `loginEvidence` too. An index `workDir` is compared with the path the distro sees. Not yet run against a Kimi Code installed in a distro.

## SSH

A Kimi Code on a remote host over SSH (#913) runs as `kimi`, found by the host's login `PATH` (`remoteCliName`), so it must be installed and signed in there. A spawn is checked against a fake host in `tests/unit/kimi-ssh-remote.test.ts`, and its transcript against a real 2.5.1 in `tests/unit/remote-transcript-real-cli.test.ts`, which runs only in the rig: every night against Kimi Code's newest release (`.github/workflows/agent-clis.yml`), and by hand.

- **Synced files.** `remoteFiles()` declares the project's `.kimi-code/mcp.json` and `.kangentic/kimi-wsl-hook.sh`, the script its Kangentic entry runs. The entry is merged beside the user's servers, the URL and token stay in the session's environment, and both files are restored when the session releases. A file that is not JSON Kangentic can merge into is left as written.
- **Trust and the first prompt.** `KIMI_CODE_TRUST_WORKSPACE`, `KIMI_CODE_NO_AUTO_UPDATE` and `KIMI_SHARE_DIR` ride the spawn environment, as locally.
- **Transcript and id.** `remoteTranscriptIndex()` tails `session_index.jsonl` into the host's home mirror from the session's start, and `remoteTranscriptFiles()` names the wire once the index says where it is ([SSH remote hosts](../../platforms/ssh-remote.md#transcripts)). A fresh session's line appears on its first message, and a line past the index's size at spawn, in the session's folder, gives its id. That id is provisional, so the exit hint still lands and replaces it if the two differ. Two sessions waiting in one folder take no id from it and keep the exit hint. On a resume the id is in the command and the welcome box. The wire is named from the index and not `locateKimiWireFile`, which wants the file on disk. The viewer, the index and the ledger then read the wire as they read a local one. Subagent wires are not carried.
- **Unavailable over SSH.** The live model, the filesystem id scan, which would otherwise poll for up to 5 minutes, and the store and login evidence, which both read `unknown`. Activity is the terminal's.

## What needs a live probe

A real 2.5.1 on Linux confirmed the data root, the index line, an absolute `sessionDir`, the id's shape, the welcome box and exit hint wording, a wire that is append-only across a resume, and a real wire reading through the parsers (`docs/audits/ssh-transcript-exports-audit.md`). The session line and folder appear on the first message, not at launch.

Run these against a real install before trusting the adapter:

- **The typed first prompt**, past the startup screens. A plain 2.9.1 launch takes it. A model upgrade prompt (`tui/controllers/model-migration.ts`) opens over an idle, empty editor when the default model has an upgrade, the source shows no variable that turns it off, and a typed Enter would answer it, so check what a first prompt does on such a model. The migration screen, shown when `~/.kimi` holds 1.x data, is off through `KIMI_SHARE_DIR`, a behavior of the source that no doc lists, so check that on a machine with a real `~/.kimi`.
- Whether any session keeps its turns only as `context.append_message` records, as the CLI's compaction sample does. The transcript parsers read `turn.prompt` and loop events, not those.
- The exit sequence (Esc, a pause, `/exit`). It ends in Enter, which must not answer an open dialog. In the source Esc rejects an approval dialog (`tui/components/dialogs/approval-panel.ts`), so the Enter reaches the editor, but check with `scripts/probe-agent-dialog-exit.js`, including a second approval that opens inside the pause.
- `detectFirstOutput` and the PTY prompt regex. `transcript-cleanup.ts` has no real capture behind it.
- A Kimi with no login file and no model: that it refuses the typed prompt and writes no `session_index.jsonl` line. `loginEvidence` rests on the 2.12.0 source for it.
- A first message sent minutes after launch. DESKTOP-6Z was a 2.9.0 Command Terminal whose scan gave up empty. 2.9.1 still writes `session_index.jsonl` with `sessionId`, `sessionDir` and `workDir`, so a changed index format is unlikely.
- The MCP relay in a WSL distro and on an SSH host, which only tests with a fake place and a fake host have run.
- Whether a relocated project's sessions resume. The folder name hashes the path, a resume from another directory fails, and the workspace registry was not traced, so `onProjectRelocated` is not implemented.
- A `describeStartupFailure` recognizer for `Session "<id>" not found.`.
- Probe-gated members the docs may support: `getSubmissionVerifier` (declared, returns null until a run shows when the wire flushes a submitted prompt), `pastedImageNativeExtensions`, `consoleCloseIsGraceful`, `hungTurn`, `supportsPlanAutoApproval`, `supportsReadOnlyLaunch`. `canEscalateOnVerificationFailure` and `answerCapabilities` are left out because they need a verifier and `answerFromContext`, which Kimi does not have.

## Not supported by the CLI

- A prompt on an interactive launch, and a caller-chosen session id.
- Accept-edits and deny-unless-allowed modes.
- Per-invocation hooks. Hooks live in the user's `config.toml` or an installed plugin, which Kangentic does not edit, so `removeHooks` only strips the MCP entry. Activity comes from the wire instead.
- Per-invocation MCP. The relay makes up for it ([Kangentic MCP](#kangentic-mcp)).
- A live model or effort swap.
- Cost and rate limits. `/usage` shows quota on screen only.
- A session delete command, a run that saves no session, and a read-only headless run.

Startup recovery types nothing, so a session whose conversation was deleted opens idle there, with no recap.
