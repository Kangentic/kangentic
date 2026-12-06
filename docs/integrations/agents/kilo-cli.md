---
type: Reference
title: Kilo CLI
description: The Kilo CLI, an OpenCode 1 fork under KILO_* names, with KILO_NO_DAEMON on every local spawn, the shared OpenCode activity plugin and MCP entry in KILO_CONFIG_CONTENT, an agent.plan allow rule for kangentic_* tools, --auto for Code (Auto-approve), plan approval read from Kilo's own follow-up question, resumes that state the column's agent, a locked Ask agent for read-only launches, session ids and transcripts from kilo.db, a three Ctrl+C exit, and remote mode that makes the session on the kilo serve server and attaches to it, all measured on 7.8.40.
tags: [agents, adapter, kilo]
sources:
  - resource: src/main/agent/adapters/kilo/kilo-adapter.ts
  - resource: src/main/agent/adapters/kilo/command-builder.ts
  - resource: src/main/agent/adapters/kilo/event-parser.ts
  - resource: src/main/agent/adapters/kilo/startup-failure.ts
  - resource: src/main/agent/adapters/kilo/remote-client.ts
  - resource: src/main/agent/adapters/kilo/detector.ts
  - resource: src/main/agent/adapters/kilo/paths.ts
  - resource: src/main/agent/adapters/kilo/version.ts
  - resource: src/main/agent/adapters/kilo/transcript-cleanup.ts
  - resource: src/main/agent/adapters/kilo/index.ts
  - resource: src/main/agent/adapters/kilo/session-id.ts
---
# Kilo CLI

The Kilo CLI is Kilo's terminal agent (`kilo`, npm `@kilocode/cli`, https://kilo.ai/docs/cli). It is a different product from the Kilo Code editor extension, which Kangentic does not wrap. Since its 1.0 the CLI is a fork of OpenCode; 7.8.40 is based on OpenCode 1.18.26. Kangentic shows it as "Kilo CLI", and as "Kilo" on a card.

The adapter is its own class, not a subclass of `OpenCodeAdapter`. It owns every Kilo-specific value (binary, env names, data folder, version gates, remote mode) and imports the OpenCode 1 helpers that are pure or take a database path. Kilo's version numbers do not line up with OpenCode's: OpenCode's `isOpenCodeV2` reads 7.8.40 as OpenCode 2. So a Kilo version never reaches an OpenCode helper that branches on OpenCode's major. Capability and model discovery are called with no version, and `--auto` has its own gate in `kilo/version.ts`.

Everything below was measured on Kilo CLI 7.8.40 on Windows 11 in a ConPTY, against a stub OpenAI-compatible model, with the CLI's data folders pointed at scratch copies. Two fixtures from those runs are committed: `tests/fixtures/kilo-plugin-events-7.8.40.json` and `tests/fixtures/kilo-models-verbose-7.8.40.txt`, replayed by `tests/unit/kilo-adapter.test.ts`.

## CLI Detection

`KiloDetector` wraps the shared `AgentDetector` with binary name `kilo` and the alias `kilocode`, which the npm package also installs. On macOS and Linux the fallbacks are `standardUnixFallbackPaths('kilo')` plus `~/.kilo/bin/kilo`, where the curl installer puts it. On Windows the npm shim on PATH is found by `which`. `kilo --version` prints the bare version; the parser also strips a leading `kilo` or `kilocode` and requires a number.

## Command Building

```
kilo [--auto] [--agent plan|code] [--model <provider/model>] [--prompt <text>]
kilo [--auto] --session <id> [--agent plan|code] [--model <provider/model>]
```

- The positional argument is a folder, as in OpenCode, so the prompt rides `--prompt`.
- A resume opens `--session <id>` with no prompt. The message is typed in once the TUI is up (`resumePromptDelivery: 'typed'`): a line typed 2.5 s after the alternate screen gave a `prompt` event then `idle`.
- A resume states the column's agent and model, as a fresh spawn does (see Permission Modes for why).
- `--model` takes the id whole. Gateway ids carry more than one slash (`kilo/aion-labs/aion-2.0`).
- Every local spawn sets `KILO_NO_DAEMON=1`. With a `kilo daemon` running, plain `kilo` joins the daemon instead of starting its own server, and the daemon never reads the spawn's `KILO_CONFIG_CONTENT`, so the activity plugin did not load (zero events). With the variable set, it did.
- `KILO_CONFIG_CONTENT` carries the activity plugin, the `kangentic` MCP entry, and the allow rule below. The plugin goes in only when the spawn has an events output path and the packaged plugin script exists. The MCP entry and the allow rule go in only when the MCP server is enabled with a URL and token. A read-only launch sets the allow rule either way.

## Permission Modes

| Kangentic mode | Label | Flag |
|---|---|---|
| `plan` | Plan | `--agent plan` |
| `default` | Default Agent | none (Kilo's default agent) |
| `acceptEdits` | Code | `--agent code` (the default mode) |
| `bypassPermissions` | Code (Auto-approve) | `--agent code --auto` |

Kilo's `code` agent is OpenCode's `build` renamed. `--auto` is added on 7.8.40 or later (`kiloSupportsAutoApprove`), on a resume too, and dropped for an unknown or older version. A shared column's Claude-shaped modes (`auto`, `dontAsk`) open Code.

On a resume, measured by reading each message's `agent` back from `kilo.db`:

- With no `--agent`, the next turn ran in the agent the session last used, so a Plan session stayed Plan. The adapter declares `restoresPermissionModeOnResume`: a resume in the column the session was paused in names no agent (`keepSessionPermissionMode`), so a Plan or Code the user switched to with Tab survives a pause once a message went to it. A Tab with no message after it is not in the session yet.
- With `--agent code` a Plan session's next turn ran as Code, and with `--agent plan` a Code session's ran as Plan. Kilo told the model "The active agent has changed". `--model` took effect the same way. The adapter declares `statedPermissionModeWinsOnResume`, and every other resume states the column's agent and model.
- Each prompt reports plan mode (`planMode`, the agent the message went to is `plan`), so a live session moved across the plan boundary restarts in the destination's agent, as Claude's does. Every mode but `default` names an agent, because a resume that names none would restore Plan and the next move would restart again.

## Activity Plugin

Kilo loads OpenCode 1 plugins, so the adapter names the same packaged `plugins/opencode/kangentic-activity.mjs` by its file URL in `KILO_CONFIG_CONTENT.plugin`. The plugin's load marker read major 1. It wrote `session_start` (with `{"sessionID":"ses_..."}` in `hookContext`), `prompt`, `tool_start` and `tool_end`, `idle`, and a permission wait as `idle` with `detail: permission` and `waitKind: approval`, plus `status.json` with the model and token totals. There is no new `EXTERNAL_SCRIPTS` entry. The plugin passes on two generic facts that Kilo's parser (`parseKiloEvent`) reads: the agent each prompt went to, and a keyed question's `questionKey` and chosen `answerKey` (see [OpenCode](opencode.md)).

On a large repository Kilo's first turn can stop on its own question, "Do you want to disable Snapshots for this repository?" (`questionKey: snapshot.slowRepo.question`). The card shows it as a question waiting on the user, like any other; Kangentic does not answer it. Seen in a preview whose project was a copy of this repository.

## Plan approval

Kilo's Plan agent ends a plan by calling its `plan_exit` tool, which saves the plan file and completes at once: it is not the approval. Kilo then asks "Ready to implement?" (`questionKey: plan.followup.question`, `kilocode/plan-followup.ts` at v7.8.40) with three options, and the answer is the approval. Measured on 7.8.40, answering each option in the TUI:

| Answer | What Kilo does | Kangentic |
|---|---|---|
| Continue here | Switches the session to Code and sends "Implement the plan above." in it | An approved plan: the plan exit (`AgentTool.ExitPlanMode` on a ToolEnd) moves the card to the column's plan exit target and stamps the turn's restart as `plan-approval` |
| Start new session | Opens a new Code session with the plan and moves the TUI there | The same approval, and the session's id follows the new session (below) |
| Keep refining | Stays in Plan | Nothing; the session still reports plan mode |

A typed answer stays in Plan and approves nothing too. The question waits as a plan approval (`waitKind: approval`), not a plain question. The plugin matches the answer by its option's `labelKey`, not its label, so a translated Kilo reads the same. Kangentic never answers the question itself: `supportsPlanAutoApproval` stays off and a column's Automatic plan approval is disabled for Kilo, since that would mean typing into the TUI's question, which was not measured. The injected "Implement the plan above." raises no `chat.message`, so the implementing turn has no `prompt` line; the approval's ToolEnd keeps it thinking until its idle.

## Kangentic MCP

`kangenticMcp` is `per-session`: each spawn names Kangentic's server in `KILO_CONFIG_CONTENT.mcp.kangentic` with its own URL and token. Kilo registers an MCP tool as `<server>_<tool>`, so Kangentic's tools are `kangentic_kangentic_*`.

Kilo adds an `ask` rule for every MCP server's tools in its `plan` and `ask` agents. In Plan a `kangentic_*` call stopped on an approval prompt; in Code it ran. A top-level `permission: {"kangentic_*": "allow"}` did not lift it, because Plan applies its MCP rule after the user's rules. `agent.plan.permission` and `agent.ask.permission` with `{"kangentic_*": "allow"}` did, since Kilo merges an agent's own permission last. The spawn sets both when it names Kangentic's MCP server. This is the Kilo version of the Claude adapter's `mcp__kangentic` allow rule: it lets Kangentic's own tools through and changes no other permission.

## Read-only launch

A workflow's own agent launches read-only (`supportsReadOnlyLaunch`, `CommandOptions.readOnly`) as Kilo's Ask agent, `--agent ask`, on a fresh start and on every resume, with no `--auto`. Ask is read-only by itself: Kilo gives it a catch-all deny, a read-only shell allowlist, `edit` denied, and its `guarded` tools (`bash`, `write`, `task` and four more) sealed against config (`kilocode/agent/index.ts` at v7.8.40). Kilo's own docs still let `agent.ask.permission` reopen them, and that key merges after the guard. Measured on 7.8.40 with a project `kilo.json`:

- Ask with no user config: `write` and `edit` were not offered, a forced `write` failed, and `touch` through `bash` failed with no prompt.
- A user's `agent.ask.permission` allowing `bash`, `edit` and `write`: Ask wrote the file.
- The same plus Kangentic's denies of those three: blocked. With the user's list ending in `"*": "allow"`, the in-place denies lost and Ask wrote the file again.

So a read-only spawn puts `KILO_READ_ONLY_ASK_PERMISSION` in `agent.ask.permission`: deny the catch-all and every sealed tool, then allow `read`, `grep`, `glob`, `list`, `question`, `webfetch`, `websearch` and `kangentic_*`. `KILO_CONFIG_CONTENT` merges over the user's object, so a key the user also named takes Kangentic's value, and a new one lands after the user's keys. Against the hostile config above, Ask was offered only `glob`, `grep`, `question`, `read` and `webfetch`, a forced `write` failed with nothing written, and a `kangentic_*` call ran with no prompt. With a second MCP server configured, only Kangentic's tool was offered, the same effect as Claude's `--strict-mcp-config`. What can still reopen Ask is a tool the user names by hand after their own `"*"` in `agent.ask.permission`. The workflow caller's MCP scope stays the guarantee for Kangentic's own tools.

## Session ID Capture

The id is `ses_` plus 26 characters, and Kilo generates it. Three sources, in order:

- The plugin's `session_start` hook (`runtime.sessionId.fromHook`).
- A poll of `kilo.db` for a session created in the spawn's folder after the spawn (`fromFilesystem`, the OpenCode 1 reader with Kilo's database path).
- No output scan: Kilo prints no labelled id at launch. On exit it prints `kilo -s ses_...`, which is not needed.

A resume emits no `session_start` until its first prompt; the id is already known from the command. `kilo.db` stores the folder with forward slashes on Windows, and `normalizeCwdForCompare` folds both forms.

The plugin writes a `session_start` for every root session the TUI creates. A later one is the TUI moving to a new session: the plan follow-up's "Start new session", or the user's own `/new`. The adapter declares `statusFile.parseSessionStart` (`parseKiloSessionStart`, every such line a move) and `sessionId.followsSessionStartMoves`, so the session's id follows it and a resume reopens the session the user was in. In a resumed session the plugin's first status write (which names no id) closes the one-shot hook capture, so the move is measured against the id the session was spawned with. A switch to an existing session from Kilo's session list creates none, so it is not followed. A `task` subagent's child session is no move: measured on 7.8.40, a Plan turn that ran one wrote a single `session_start`, and the child wrote `subagent_start` and `subagent_stop`.

## Session store and transcripts

Kilo's data folder is `<data>/kilo`, where `<data>` is `XDG_DATA_HOME` or `~/.local/share`. Kilo honours `XDG_DATA_HOME` on Windows too. The SQLite database is `kilo.db` there, or `KILO_DB` (absolute, or relative to the data folder). It keeps OpenCode 1's `session`, `message` and `part` tables, so the transcript, usage, tool counts, subagents and paged reads use OpenCode 1's `*AtPath` readers with `kiloDbPath()`. The schema canary checks `kilo.db` separately from `opencode.db` and names Kilo in its warning.

`probeAuth` reads `auth.json` in the same folder: a provider key is signed in. A missing or empty file is unknown (`null`), not signed out, because Kilo's gateway lists and runs free models with no sign-in (413 models listed signed out).

## Model picker

`kilo models --verbose` prints OpenCode 1's format, and `parseOpenCodeModels` reads it unchanged. Discovery runs it against the `kilo` binary with no OpenCode version passed, and caches the inventory per CLI path.

## Exit

`['\x03', 800 ms, '\x03', 300 ms, '\x03']`. Measured in three states (idle, a busy turn, an open permission prompt):

- One Ctrl+C at idle only arms "ctrl+c again to exit".
- Two exit at idle and mid-turn, but not with a permission prompt open: the first rejects the prompt (the tool never runs), the second only arms.
- Three exit in all three states with code 0.
- Esc and `/exit` exit in no state.

With a prompt open the exit sometimes lands after the 1500 ms teardown grace (1.23 to 2.29 s from the first key), so the session is force-closed inside its own exit. The cost is nil: the first Ctrl+C already rejected the prompt, and force-closed sessions kept every message in `kilo.db`. `consoleCloseIsGraceful` stays unset, as for OpenCode, since the console close was not measured as Kilo's graceful exit in every state.

First output is the cursor hide (`\x1b[?25l`); the alternate screen arrives 1.0 to 2.5 s after launch.

## Startup failures

`kilo --session <id>` for a session `kilo.db` has no row for prints `Error: Session not found: <id>` and exits 1 about 3 s in, before the alternate screen (`tests/fixtures/kilo-7.8.40-resume-missing.txt`). `startup-failure.ts` reads that whole line: `namesMissingConversation` makes the launch `conversation_missing`, so a lineage with no turns starts fresh, and `describeStartupFailure` gives the card's notice. A lineage with turns is caught before the launch instead. Kilo reports no transcript path, so the adapter sets `provesConversationGoneWithoutReportedPath` and the resume guard asks `proveConversationGone` with none. It answers true only when `kilo.db` opened read-only and its session table holds other sessions but no row for the id (`openCodeSessionRowPresence`). An empty table proves nothing: it may be a default `kilo.db` an answer run made while the TUI keeps its sessions under another `KILO_DB` or `XDG_DATA_HOME`. The verdict is `expired`, and the spawn starts fresh from a recap with the conversation-expired notice. A missing or unreadable database, a WSL or SSH place, and a folder that runs on a `kilo serve` server prove nothing, so those resume as before and fall to the startup-failure reading above.

There is no `identifyUserSetupFailure`. Kilo ships as a compiled binary whose strings cannot be read out (even the sentence above does not grep), and no sign-in failure was measured. Its gateway runs free models with no sign-in, so a launch rarely fails for want of one. An unknown failure is reported, which is the safe side.

## Answer runs

`kilo run --agent plan --format json --pure [--model <m>] "<prompt>"` with `KILO_NO_DAEMON=1`, then `kilo session delete <id>` (`kiloAnswerEnv`). When the run has a search server, `KILO_CONFIG_CONTENT` adds an inline MCP entry and `KILO_KANGENTIC_TOOL_ALLOW`, the `kangentic_*` allow rule for both the `plan` and `ask` agents. `--pure` still loads an MCP server named in `KILO_CONFIG_CONTENT`.

## Remote Execution

A project can run Kilo against a `kilo serve` server instead of on this computer.

- **Auth.** Basic auth, username `kilo` by default (the server answered 401 to `opencode`). A different username goes on the command line as `-u`. The password goes in `KILO_SERVER_PASSWORD`, never on the command line, so it stays out of the scrollback and the process list.
- **Fresh start.** The adapter's `createSessionId`, through `createKiloServerSession`, makes the session on the server before launch:
  1. `GET /file?path=.&directory=<folder>`: 200 means the folder exists. The server accepts a session in a folder that does not exist and fails only at the first tool call, so this check comes first.
  2. `POST /session?directory=<folder>`.
  3. With a prompt, `POST /session/<id>/prompt_async?directory=<folder>` with the column's agent and the prompt, and no model, so the server's own model runs.
  4. `kilo attach <url> --dir <folder> [-u <user>] --session <id>`.

  When a step fails, the spawn stops with the reason (folder not found, username or password refused, server unreachable) as a configuration error the user can fix.

  A spawn that stops after step 3 and before `attach` starts (a move aborted it, or a launch step threw) calls the adapter's `abandonFreshSession`, which through `abandonKiloServerSession` sends `POST /session/<id>/abort` and `DELETE /session/<id>`, so the first turn does not run on with no terminal attached. It never throws: a request that fails leaves the session on the server.
- **Resume.** `kilo attach ... --session <id>`, with the message typed. `attach` takes no `--agent`, so a remote session resumes in the agent it last used, and with no plugin it reports no plan mode, so a move across the plan boundary does not restart it. The plan follow-up still shows in the attached TUI, but with no plugin Kangentic does not see the answer, so the card does not move on its own.
- **Transcript.** `GET /session/<id>/message` through OpenCode's remote reader.
- **What the server owns.** Providers, models and MCP tools. No activity plugin and no Kangentic MCP reach it, so activity comes from PTY output.

Test connection asks `GET /global/health` and does not check the folder, since it has none to check. The spawn checks it.

Activity in remote mode is PTY output alone. Measured with a turn already running at attach, the TUI streamed through the turn and went quiet within 500 ms of its end, so it reads as thinking, then idle. One late repaint was seen: when the session title arrives, Kilo sets the window title and redraws its sidebar, which reads as 3 s of thinking after the first idle (about 20 s later on the stub model, whose title request was slow). Whether that second idle runs a column's On agent turn end automations again was not measured. OpenCode 1's attach draws the same TUI and has the same exposure.

The remote target is remembered per folder for the transcript reads. Like OpenCode's, that map is empty after a restart until the task is resumed.

## Not supported

What the Claude adapter has and this one does not, with the reason for each:

- No WSL distro and no SSH host: `supportsWslCli` is off and there is no `remoteCliName`, by the owner's scope for this adapter.
- No effort. The TUI has no `--variant` flag (`kilo --help` on 7.8.40), so a column's effort cannot reach a launch, and answer runs declare `effort: false`.
- No automatic plan approval (`supportsPlanAutoApproval`, `mayApprovePlanTool`). The approval is an answer to Kilo's question in the TUI (see Plan approval), and typing into it was not measured.
- No command-injection verifier: Kilo's flush-on-submit timing was not measured.
- No `consoleCloseIsGraceful`: see Exit.
- No `identifyUserSetupFailure` or `namesStartupScreen`: see Startup failures. No startup screen was seen.
- No `readableDirectories`. Ask allows reads outside the project only under Kilo's own `external_directory` rules, and widening them was not measured, so a workflow agent reads its own project.
- No dictation cursor keys (`promptEndKeys`) and no `pastedImageReferenceTemplate`: neither was measured on Kilo's prompt.
- No rate-limit windows (`reportsRateLimits`): neither the plugin nor `kilo.db` carries any.
- Nothing Claude-only: accounts, background sessions, `firstPromptMayBeTyped`, `hungTurn`, queued messages, folder trust and the warm answer session (`openAnswerSession`) each rest on a Claude Code file or flag Kilo has no counterpart for.
- No Kilo mark yet. The card shows the generic agent icon until kangentic.com publishes one.
