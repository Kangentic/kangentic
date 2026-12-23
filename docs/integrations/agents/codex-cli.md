---
type: Reference
title: Codex CLI
description: Why Codex's MCP, hook and effort overrides go in as quote-free -c flags, how hook trust and the model list come from Codex's own app-server, how per-worktree trust entries are added to and removed from config.toml, how a launch Codex refuses is named, how permission modes map to sandbox and approval flags, what the rollout feeds the per-task stats, and which Claude parity gaps wait on a live probe.
tags: [agents, adapter, codex]
sources:
  - resource: src/main/agent/adapters/codex/codex-adapter.ts
  - resource: src/main/agent/adapters/codex/detector.ts
  - resource: src/main/agent/adapters/codex/command-builder.ts
  - resource: src/main/agent/adapters/codex/hook-manager.ts
  - resource: src/main/agent/adapters/codex/hook-trust.ts
  - resource: src/main/agent/adapters/codex/trust-manager.ts
  - resource: src/main/agent/adapters/codex/startup-failure.ts
  - resource: src/main/agent/adapters/codex/program-status-parser.ts
  - resource: src/main/agent/shared/program-status-parser.ts
  - resource: src/main/agent/shared/kangentic-made-folder.ts
  - resource: src/main/agent/adapters/codex/config-toml.ts
  - resource: src/main/agent/adapters/codex/session-history-parser.ts
  - resource: src/main/agent/shared/first-message-scan.ts
  - resource: src/main/agent/adapters/codex/rate-limits.ts
  - resource: src/main/agent/adapters/codex/accounts.ts
  - resource: src/main/agent/adapters/codex/model-catalog.ts
  - resource: src/main/agent/adapters/codex/model-command.ts
  - resource: src/main/agent/adapters/codex/app-server-rpc.ts
  - resource: src/main/agent/adapters/codex/capability-discovery.ts
  - resource: src/main/agent/adapters/codex/help-features.ts
  - resource: src/main/agent/adapters/codex/permissions.ts
  - resource: src/main/agent/shared/tool-call-cursor.ts
  - resource: src/main/agent/adapters/codex/transcript-usage.ts
  - resource: src/main/agent/adapters/codex/subagent-usage.ts
  - resource: src/main/agent/adapters/codex/transcript-parser.ts
---
# Codex CLI

## CLI Detection

`src/main/agent/adapters/codex/detector.ts`

Detection follows the same pattern as Claude: check `config.agent.cliPaths.codex`, fall back to `PATH` search via `which`, run `codex --version`.

## Command Building

`src/main/agent/adapters/codex/command-builder.ts`

### New Session

```
codex -C <cwd> <permission flags> [--model <m>] \
  [-c model_reasoning_effort=<level>] \
  -c mcp_servers.kangentic.url=<url> \
  -c mcp_servers.kangentic.env_http_headers.X-Kangentic-Token=KANGENTIC_MCP_TOKEN \
  [-c shell_environment_policy.set.KANGENTIC_TASK_ID=<taskId>] \
  -c check_for_update_on_startup=false \
  [-c hooks.<Event>=[...] for seven base events or ten extended, -c hooks.state={...}] \
  "prompt text"
```

### Resumed Session

```
codex resume <sessionId> -C <cwd> <permission flags> [--model <m>] \
  [-c <the same effort override>] \
  -c <the same two MCP overrides> \
  [-c <the same task tag override>] \
  -c check_for_update_on_startup=false \
  [-c <the same hook and trust overrides>] \
  ["prompt text"]
```

`codex resume --help` lists `[PROMPT]`, "Optional user prompt to start the session", so a resume's message (a column's message, a plan continuation, held messages) rides it as the positional argument, as on a new session (`resumePromptDelivery: 'command-line'`). The builder used to drop it, and a column's message never reached a resumed Codex session. See [How the resume prompt arrives](../../architecture/sessions/resume.md#how-the-resume-prompt-arrives).

The hook overrides appear only when Codex confirmed their trust for this binary (see [Hook Integration](#hook-integration)). A launch registers the set the trust read confirmed, passed as `codexHookSet` (from `hookSetFor`, or `hookSetForHost` over SSH): the base seven until Codex confirms the ten of the extended set, which adds SubagentStart, SubagentStop and SessionEnd. The command builder treats a missing value as the base set.

`check_for_update_on_startup=false` keeps Codex's "Update available" prompt out of a Kangentic session. It is a modal at TUI startup whose first option is "Update now", so an `auto_command` typed into a session showing it, or any Enter meant for the agent, updates Codex and ends the session (a probe's Enter did exactly that, 0.154.0 to 0.163.0, in task #859). The key is Codex's own (`config_toml.rs`), it applies to that process only, and the user's own terminal still offers updates.

The task tag override is added for every session, a Command Terminal included (it carries its own made-up task id, so its leftovers are reaped when it ends). Codex passes its environment to tool shells through `shell_environment_policy`, which a user can narrow (`inherit = "core"`), and that strips `KANGENTIC_TASK_ID`, the tag a terminal transition finds a task's leftover processes by (see [Process reaping](../../architecture/worktrees/process-reaping.md)). A `set` entry always wins over the inherit and filter steps, and it adds to the user's own `set` table rather than replacing it (measured on codex-cli 0.154.0).

The permission flags are in [Permission Modes](#permission-modes).

Resume is a subcommand in Codex (not a flag like Claude). Both forms emit the same flags: `codex resume` accepts `-c`, `-s/--sandbox`, `-a/--ask-for-approval`, `-m/--model`, `-C/--cd`, and `--disable`. The resume branch used to return early after `-C`, so a resumed session silently lost its permission mode, model override, and MCP wiring.

### Non-interactive session

A legacy Start agent row with `nonInteractive` set runs `codex exec`, "Run Codex non-interactively" in `codex --help` (codex-cli 0.163.0). The builder used to pass `-q --json`, which came from the retired TypeScript CLI; 0.163.0's `codex --help` lists neither.

```
codex exec -C <cwd> --sandbox <level> [--model <m>] [-c ...the same overrides] ["prompt text"]
codex exec resume <sessionId> -c sandbox_mode=<level> [--model <m>] [-c ...the same overrides] ["prompt text"]
```

`codex exec --help` lists no `-a/--ask-for-approval` (`exec` never asks), so the permission mode becomes the sandbox alone: `read-only` for `plan` and `dontAsk`, `workspace-write` otherwise, and the bypass flag for `bypassPermissions`. `codex exec resume --help` lists neither `-C` nor `-s`, so a resume takes its sandbox as `-c sandbox_mode=<level>` (the key `--sandbox` sets, per https://learn.chatgpt.com/docs/config-file/config-reference) and its working folder from the PTY's. Built from the help text; not yet run against a signed-in Codex.

`auto` is `codex exec --approve-for-me ...` where `codex exec --help` lists the flag, with no sandbox named, since the flag conflicts with `--sandbox`. It goes before the subcommand, where a resume takes it too: `codex exec --approve-for-me resume <id>` parses on 0.171.0, 0.174.0 and 0.176.0-alpha.30, and `codex exec resume --approve-for-me` is refused on all three.

### The `-c` list

Codex 0.176 takes only a fixed list of keys through `-c`. Its help calls the flag "Deprecated. Override a legacy configuration key", and a key off the list stops the program: `Error: unknown configuration field ... for -c/--config. Use a dedicated flag or set the key in config.toml.` (`legacy_keys` in `codex-rs/utils/cli/src/config_override.rs`). 0.174.0 and older load, and `codex app-server` on every version only warns ("Codex is ignoring 1 unrecognized configuration setting").

`scripts/probe-codex-config-overrides.mjs` asks a binary whether it still takes every override Kangentic passes. It bundles the real command builder, takes the overrides of three forms from it (a session with the HTTP MCP server and the reviewer key, a session in a WSL distro with the stdio bridge, and an exec resume), adds the hooks and the trust state the way the adapter reads them, and runs each through the command line (`codex <overrides> mcp list`, and `codex exec resume <id> <overrides>` with an id no session has) and through `codex app-server`'s `hooks/list`. It then repeats each with a key no Codex has. No model is called. It needs a scratch `CODEX_HOME` outside the system temp folder, and refuses the user's own `~/.codex`.

Run on 2026-12-07:

| Version | Kangentic's overrides | An unknown key |
|---------|-----------------------|----------------|
| 0.171.0 | all taken, 10 of 10 hooks listed as passed | ignored |
| 0.174.0 | all taken, 10 of 10 hooks listed as passed | ignored |
| 0.176.0-alpha.30 | all taken, 10 of 10 hooks listed as passed | refused on the command line, ignored by `app-server` |

The alpha's `hooks/list` answer is `tests/fixtures/codex-hooks/codex-0.176.0-alpha.30-hooks-list.json`, with the same ten hashes as 0.171.0's. Run the probe against a new Codex before adding a key to the builder.

Checked again on 2026-12-11 for Sentry DESKTOP-4C, which stopped at Codex 0.175.0's "Hooks need review" screen: 0.174.0, 0.175.0 and 0.177.1 each list the same ten keys and hashes in `hooks/list`, and the 0.175.0 and 0.177.1 TUIs open straight to the composer with Kangentic's hooks and `hooks.state`, while 0.175.0 without the `hooks.state` override shows the review for 10 hooks. The screen lists every hook for the folder, the user's own and a plugin's included (0.175.0 started reading hooks a plugin declares in its `plugin.json`, f85a6e05eb), so a review screen on a Kangentic start can be someone else's hooks. Every Codex launch report now says whether its spawn passed hooks Codex confirmed (`hook_trust`, [error reporting](../../telemetry/error-reporting.md)).

### The shared app-server daemon

Since 0.157 an interactive `codex` runs its thread inside a shared app-server daemon by default (`daemon_auto_start`, stable and on in `codex features list`; release notes for 0.154.0, 0.156.0 and 0.157.0). That daemon keeps the environment it started with ("per-client environment isolation is not provided", `codex-rs/app-server-daemon/README.md`), which would put every session's hooks on the first session's `KANGENTIC_EVENTS_PATH`, its tool shells on the first task's `KANGENTIC_TASK_ID`, and its MCP calls on the first session's token. Kangentic never reaches it: any `-c` override other than a feature boolean makes the TUI run its own embedded app-server ("Running without the shared background server: ... requires embedded mode", `config_exclusion` in `codex-rs/tui/src/daemon_startup.rs` at rust-v0.163.0), and every form above carries `-c check_for_update_on_startup=false`. `codex-adapter.test.ts` pins that every form keeps one, so do not drop it as tidying. Passing `--no-daemon` instead was not chosen: the flag arrived in 0.156.0, and an older Codex exits on it.

## MCP Wiring

Codex reads MCP servers from the `mcp_servers.<name>` table in `~/.codex/config.toml`. Kangentic applies the same keys with `-c` for that invocation only, so the user's config file is never written. `env_http_headers` maps a header name to the NAME of an environment variable that Codex resolves at MCP-connect time, so the token travels via `CodexAdapter.buildEnv` as `KANGENTIC_MCP_TOKEN` and never appears in argv (argv is echoed into terminal scrollback the user can read).

**The `-c` payloads deliberately contain no quotes, braces, or whitespace.** `quoteArg` cannot deliver an embedded double quote on Windows: it writes one as `'` (see `escapeForDoubleQuotedShell` in [Shells and paths](../../platforms/shells-and-paths.md#path-handling)), so the natural TOML inline-table form cannot arrive as written. A `\"` escape breaks it under PowerShell with `error: unexpected argument 'http://...\' found`. Two properties make the quote-free form work: a bare URL fails TOML parsing and is taken as a literal string, and TOML bare keys permit `-`, so the header name works as a dotted key segment. Verified against codex-cli 0.141.0 on PowerShell, cmd, and Git Bash. Do not "tidy" these into quoted TOML.

## Directory Trust

Codex asks whether to trust a folder ("Trust this folder?" on 0.177.4, "Do you trust the contents of this directory?" on 0.141.0) before it will load project-local config, hooks, or exec policies. Kangentic pre-approves the spawn directory in `~/.codex/config.toml` (`src/main/agent/adapters/codex/trust-manager.ts`):

```toml
[projects.'C:\Users\dev\proj\.kangentic\worktrees\7']
trust_level = "trusted"
```

The entry is written ahead of every launch because the screen holds the task's prompt until someone answers it. What an answer covers depends on the Codex version:

- **0.141.0:** accepting recorded only that one worktree, so the next task asked again.
- **0.177.4:** accepting saves the main checkout, by its real path (`[projects."/disk/home/dev/app"]` for a project opened as `/home/dev/app` under a linked `/home`), and the project's other worktrees are not asked about. Quitting the screen saves nothing.

So on a current Codex a missing entry stops one task per project, not every task. The per-invocation `-c` override does not help on either, because trust is resolved before config overrides are applied.

**A project under a linked folder needs no second entry.** Sentry DESKTOP-4C, a Linux start stopped at this screen, raised the theory that Codex looks up only the real path there. Measured on 0.177.4 on Linux on 2026-12-15, in a scratch `CODEX_HOME` with a stand-in model, it does not ask when the entry names the folder as it was opened:

| Link | Folder launched | Entry | Asked |
|------|-----------------|-------|-------|
| At the top level (`/work`) | main checkout | as opened | no |
| At the top level | main checkout | real path | no |
| At the top level | worktree | the worktree, as opened | no |
| At the top level | worktree | main checkout, real path | no |
| At the top level | worktree | main checkout, as opened | yes |
| One level down (`/srv/link`) | main checkout | as opened | no |
| `/home` itself, typed into zsh | main checkout, and a worktree | as opened | no |

Wherever a rollout was written, `session_meta.cwd` held the folder as opened, so the conversation scan matches it. git writes the real path into a worktree's `.git` file, which is why an entry for the main checkout counts for a worktree only by its real path. What stopped the DESKTOP-4C start is still unknown. Every Codex launch report sends `folder_trust`, what came of the write ([error reporting](../../telemetry/error-reporting.md)).

The pre-approval never overrules the user. An explicit `trust_level` already recorded for the directory is left as-is (so a deliberate `"untrusted"` survives), and a project root marked `"untrusted"` suppresses approval for the worktrees beneath it.

Path comparison is shared with the relocation migration (`config-toml.ts`), because Codex stores these keys in several interchangeable spellings (single vs double quotes, forward vs back slashes, and an optional `\\?\` long-path prefix) and a missed match would append a duplicate table, which makes `config.toml` unparsable for Codex itself.

The entry is also **removed** when Kangentic deletes the worktree, via the adapter contract's `onWorktreeRemoved` hook (`removeWorktreeTrust`). Without that, the file gains one dead table per task forever: one developer machine had reached 473 entries before this landed. Only the table Kangentic writes is dropped, a sole `trust_level = "trusted"`, so a deliberate `"untrusted"` and anything the user or a future Codex added to the table survive. `$CODEX_HOME` is honored on both the write and the removal, so Kangentic always targets the file Codex will actually read. For a project whose Codex runs from a WSL distro, the removal also drops the table in the distro's `config.toml`, keyed by the `/mnt` path, while the distro runs.

A removal that never ran (the app was closed, a preview was stopped, a crash) left its table behind, so `sweepRemovedFolderTrust` drops those once per launch, 60 s after startup so it never competes with a launch (`src/main/index.ts`). It reads `config.toml`, takes the headers of Kangentic-made folders (`isKangenticMadeFolder` in `src/main/agent/shared/kangentic-made-folder.ts`: a `.kangentic/worktrees/<name>` or a dev preview's project folder), and drops one only when that folder is gone and the project folder that holds it still exists. The second condition is a drive that is not mounted: Windows reports its folders as not found too, so without it a removable drive would lose every worktree's trust. Only a sole `trust_level = "trusted"` table goes, as in the removal. The gone folders are checked once more under the `config.toml` lock a spawn's trust write takes, so a worktree recreated at a gone folder's path meanwhile keeps its table. Claude runs the same sweep over `~/.claude.json` ([Claude Code](claude-code.md#removed-worktree-entries)).

## Startup failures

Codex runs under a shell that outlives it, so one that exits at launch is found by the agent-absence sweep, which reads its last words through the adapter (`startup-failure.ts`: `describeStartupFailure`, `identifyUserSetupFailure`, `namesMissingConversation`). It names four things. The first three are in the wording 0.171.0 printed:

- A repository `.codex/config.toml` it cannot parse (`Error: Error parsing project config file <path>: TOML parse error at line N, column M`). That is the user's file, so it is `bad_configuration`: the card gets the "Agent didn't start" notice and Sentry gets nothing. The match is on the start of the sentence, because the path makes the line long and ConPTY wraps it and puts a cursor escape inside it.
- `codex resume <id>` of a conversation it has no record of (`ERROR: No saved session found with ID <id>.`), so a lineage with no turns starts fresh.
- A login it can no longer refresh (the two refresh-token sentences from the 0.163.0 binary).
- `codex resume <id>` of a rollout it found and could not read, new in 0.174.0 (`Error: thread/read failed: ...`). The card says so, and the conversation is not treated as missing, since the rollout may hold turns. The resume failures note under "Measured again on 0.174.0" has the capture.

It does not name the home `config.toml` (Kangentic writes trust tables into it and passes `-c` overrides, so a refusal of those may be ours), a bare `Not logged in` (a working session prints it), or a `401` on a request (the first request after a fresh API key login answered one and the next worked). The fixtures are the PTY bytes of the first two runs.

A session whose launch already reported a failure, and that never got an id, sends no missed-session-id report however late the sweep ended its shell, unless an id store holds a conversation. For a shell the sweep retired, the agent's end is the shell's last output (`ManagedSession.lastOutputAt`), not the sweep's kill, which for a launch with no sign it ran comes at its start bound, 120 s or up to a minute later. See [Agent absence sweep](../../architecture/sessions/agent-absence-sweep.md).

Codex can also stop at one of three screens before its first turn. Each holds a prompt given on the command line, so a session stopped there draws output and runs no SessionStart hook. The adapter names the screen through `namesStartupScreen` (`STARTUP_SCREENS` in `startup-failure.ts`, read from the `rust-v0.172.0` source, not a capture), and the launch report sends it as `startup_screen`:

- `trust_prompt`: folder trust, for a folder with no `trust_level = "trusted"` entry. `trust-manager.ts` writes that entry ahead of every launch, so the screen shows only when the write was skipped, failed, or was undone by another program before Codex read it. One skip is the user's own: 0.177.4 stops on a folder marked `"untrusted"` too, with "Open restricted" in place of "Trust and continue" (read from `codex-rs/tui/src/onboarding/` at `rust-v0.177.4`, not run). The report's `folder_trust` tells a skip from a failure.
- `hooks_review`: hooks review, when a hook for the folder is new or changed since it was trusted. `hook-trust.ts` covers Kangentic's own hooks only.
- `model_migration`: the "Codex just got an upgrade" notice, raised when OpenAI's model list offers an upgrade for the configured model. Nothing Kangentic passes stops it.

From 0.171.0 Codex also writes a status record for the first two while the dialog is open, `state=blocked:app=codex:kind=permission:id=startup/trust` or `id=startup/hooks`, and `state=clear:id=<the same>` when it closes (see Program status below). `codexOpenStartupDialog` reads the output for the newest dialog record still open, and `namesStartupScreen` takes that answer before the words. The words stay for an older Codex and for the model migration notice, which writes no record. The record is the sturdier reading: in the 0.174.0 capture of the hooks review on Windows (`tests/fixtures/codex-0.174.0-status-hooks-review.txt`) the heading reached the PTY as "Hooks eed review", one letter skipped by a cursor move, so the words alone name nothing there. The update dialog's record (`startup/update`) is not read: every session passes `check_for_update_on_startup=false`. The Windows "Set up the Codex agent sandbox" dialog writes no record and has no name here.

`startupScreenWaitsOnUser` answers true for `model_migration`, and for `hooks_review` when the session's hook trust is `confirmed`, so a late or missed session id behind either, with no prompt at the window, is the user's wait: it is counted and sends no report. Codex counts the hooks under review with the spawn's `-c` overrides applied, so once it confirmed it trusts Kangentic's hook set, a review that still shows lists the user's or the project's own hooks (Sentry DESKTOP-4C on 0.73.1). Hooks review under any other hook trust, and folder trust always, still report, since each means a write of Kangentic's did not take (see [Error reporting](../../telemetry/error-reporting.md)).

## Launch Options

Codex declares one `AgentLaunchOptionInfo` (see [Agent Adapter Interface - Optional Properties](optional-properties.md)): `disableApps`, off by default. When enabled, `--disable apps` is appended to both the new-session and `resume` command forms, skipping Codex's optional cloud ChatGPT Apps MCP connector (`apps` feature, stable and on by default per `codex features list`), which can hang the whole session at `Booting MCP server: codex_apps` (openai/codex#20167, #19284, #16550). The flag is per-invocation only - it never touches the user's `~/.codex/config.toml`. Configured via the Agent settings tab's Launch Options row, stored at `agent.launchOptions.codex.disableApps`.

## Models and reasoning effort

Codex has no effort flag. `model_reasoning_effort` is a config key ("Reasoning effort advertised by the selected model, such as `low`, `medium`, `high`, `xhigh`, `max`, or `ultra`", https://learn.chatgpt.com/docs/config-file/config-reference), and `-c` sets it for one process on `codex`, `codex resume` and `codex exec` (each one's `--help`, codex-cli 0.163.0). A column's effort goes in as `-c model_reasoning_effort=<level>` on both session forms, and the title and Knowledge Graph answer runs pass their effort the same way (`answerCapabilities.effort`, `low` by default). The schema takes any non-empty string (`ReasoningEffort` in `codex-rs/core/config.schema.json`), so Codex judges the level against the model. A level that is not one bare token is dropped, under the same quoting contract as the MCP overrides.

A session spawn passes the level only when Codex's own `model/list` (below) advertises it for the chosen model, or for any listed model's levels when none is chosen or the chosen model (typed in by hand) is not in the list, and passes none without that list. Codex ignored the effort before, and nothing upstream checks a spawn's effort (`resolveSpawnOverrides`): a column whose agent changed to Codex keeps the effort set for Claude, and an MCP override is accepted unchecked for an agent that listed no levels. Without the gate such a value would start failing every turn. `ensureTrust` waits for the list read beside the hook trust read, both bounded at 8 s, so the first spawn after detection sees it. The title and answer runs need no gate, because their callers pass only a level discovery reported.

The levels and the model list come from Codex itself (`model-catalog.ts`). The adapter runs `codex app-server` and asks `model/list` (`initialize`, `initialized`, then `model/list { includeHidden: false }`, following `nextCursor`), per `ModelListParams` and `Model` in `codex-rs/app-server-protocol/src/protocol/v2/model.rs` at rust-v0.163.0:

- `models` are the listed `model` ids in Codex's order, then any other model a rollout's `turn_context` names.
- `modelDisplayNames` are each entry's `displayName`, which also name the card's model before the rollout does (`configuredModelFromCommand`, read from the flag region before `check_for_update_on_startup=false`, so a prompt holding `--model` is never misread) and a model learned from telemetry (`modelDisplayName`).
- `effortLevels` are every `supportedReasoningEfforts[].reasoningEffort`, deduplicated in first-seen order.

The list "depends on the client and account" (https://learn.chatgpt.com/docs/app-server), so this read runs on the user's real `CODEX_HOME`, unlike the hook trust read's scratch home, and it may reach the network. A live `detect` starts it, beside the trust read. A remembered detection, which only lists the CLI, starts neither. It is bounded at 20 s, cached per binary for 12 h (a failed read is tried again after 5 minutes, and keeps the last good list), and a forced refresh (a model dropdown opening) reads again once the last read is a minute old. Discovery waits at most 8 s for it, so a cold app-server never holds the agent list, and without an answer it reports today's result: the rollout models and no effort levels, which hides the Effort row. The whole discovery answer is kept per binary, since the answer and condition runs ask on every run: for 12 h when it was built from a list and the CLI's help, and for 5 minutes when the list read settled with none (a Codex whose app-server fails or has no `model/list`) or the help could not be read (which leaves out the model override and "Approve for me"). An answer built while a read was still running is not kept, even when that read lands before discovery returns. A forced refresh or a detection reset asks again. The hook trust read and this one share one JSON-RPC framing (`app-server-rpc.ts`). A Codex in a WSL distro is asked in the distro, on the distro's own home. The E2E mock Codex exits at once on `app-server`, so both reads fail fast there.

### A live change in a Command Terminal

A task session restarts for a model or effort change. A Command Terminal has no session to restart into, so it types Codex's own `/model [<model>] [--reasoning=<level>]` (`model-command.ts`, from `codex-rs/tui/src/chatwidget/model_command.rs`, first shipped in rust-v0.164.0; before that `/model` only opened a picker). `getInjectionSequence` returns one line:

| Change | Typed |
|--------|-------|
| Model, and the new model lists the session's effort | `/model <id> --reasoning=<effort>` |
| Model, otherwise | `/model <id>` |
| Effort only | `/model --reasoning=<level>` |

A model with no `--reasoning` takes that model's default effort, which is why the session's effort rides along. No model keeps the current one. Codex applies the change "for this session only", and a cleared model types nothing, since `/model` has no argument for the default.

The line is typed only when all of these hold, and otherwise the terminal is left as it is:

- The last live detection's version is 0.164.0 or later. An unknown version types nothing: an older `/model` opens a picker, and the line's Enter would answer it.
- That Codex's `model/list` has been read, the model is one it lists and the level is one that model lists. Codex answers anything else with one error line (`Model 'x' is unavailable. Use /model to see available models.`, `Reasoning level 'x' is unavailable for <model>. Available: ...`) and changes nothing, so the check only keeps that line off the screen.
- Each argument is one plain token.

Measured on 0.174.0 and 0.176.0-alpha.30 with `scripts/capture-codex-pty.js`: typed as one burst, then Esc, then Enter, which is how the scheduler types a slash command, the line printed "Model changed to gpt-6-luna low for this session only" and the next request named that model and effort. `/model --reasoning=high` then changed the effort and kept the model. The Esc only closes the command popup. In a preview running 0.174.0, a Command Terminal's change through `session:injectSettings` did the same, once at an untouched composer and once after a turn, and the context bar followed. Before the thread exists Codex prints "Session is still starting; try /model again in a moment.", which an idle composer never showed. A terminal on an SSH host is judged by this computer's Codex, since a host's Codex is never detected here. Slash input never reaches the rollout, so the line is typed unverified (`canVerifySlashSubmission` stays false).

## Permission Modes

Two modes depend on whether this Codex's `codex --help` lists `--approve-for-me` (0.171.0 does). The first table is a Codex that lists it.

| Mode | Label | Flags |
|------|-------|-------|
| `plan` | Read Only | `--sandbox read-only --ask-for-approval on-request -c approvals_reviewer=user` |
| `dontAsk` | Read Only, Never Ask | `--sandbox read-only --ask-for-approval never` |
| `default` | Ask for approval | `--sandbox workspace-write --ask-for-approval on-request -c approvals_reviewer=user` |
| `auto` | Approve for me | `--approve-for-me` |
| `acceptEdits` | Workspace Write, Never Ask | `--sandbox workspace-write --ask-for-approval never` |
| `bypassPermissions` | Full Access | `--dangerously-bypass-approvals-and-sandbox` |

An older Codex, or one whose help nothing has read yet, gets no `auto` entry and no reviewer key:

| Mode | Flags |
|------|-------|
| `plan` | `--sandbox read-only --ask-for-approval on-request` |
| `default`, `auto` | `--sandbox workspace-write --ask-for-approval on-request` |

The labels are Codex's own where it has one ("Read Only", "Ask for approval", "Approve for me" and "Full Access" in `tui/src/chatwidget/permissions_menu.rs`), and `acceptEdits` stays the default. `auto` still maps to flags on an older Codex, because a column or an MCP override can set the mode without the dropdown, and it reads there by the general label (`getPermissionLabel`). Codex 0.154.0 accepts only `on-request` and `never` for `--ask-for-approval` and exits on `untrusted`, which `default` passed before.

**Why `default` names the reviewer.** From 0.176 a session that leaves `approvals_reviewer` unset on OpenAI's provider, in the workspace-write sandbox with on-request approval, goes to Codex's automatic reviewer (openai/codex#65236). That is Kangentic's `default` exactly, so a column that says the user is asked would stop asking. Codex has no flag for "ask the user", so the key goes in as `-c`, as `sandbox_mode` does for an exec resume. `plan` gets it too: a read-only column asks the user, not a reviewer. `--approve-for-me` sets the sandbox and the approval policy itself and conflicts with `--sandbox`.

**How the help is read.** `help-features.ts` runs `codex --help` and `codex exec --help` once per binary (per shim family), started at a live `detect` and awaited by `ensureTrust` for up to 8 s beside the trust and model reads. The match is clap's own line shape, an option line indented at most eight columns, so a flag named only in another flag's description does not count. A failed read keeps nothing and is tried again. `discoverCapabilities` shares the read: it answers the model flag, and adds `permissions` (the six entries) when the flag is listed. On an SSH host the two helps are read on the host, once per host and version. A host's entry in the agent list carries no capabilities, so its dropdown shows five entries while its launch still follows the host's help.

**Measured on 0.174.0 and 0.176.0-alpha.30** with `scripts/capture-codex-pty.js` against its stand-in model, a shell command that needs approval:

| Launch | The user is asked | `PermissionRequest` hook | OSC 7501 |
|--------|-------------------|--------------------------|----------|
| `default` flags with `-c approvals_reviewer=user` | yes | fires | `blocked:kind=permission`, then `working` at the answer |
| `default` flags without the key, on a provider that is not OpenAI's (alpha) | yes | fires | the same |
| `--approve-for-me` | no: "Reviewing approval request" | fires, with the same payload | none: `working` throughout |

So the hook cannot tell a prompt from a review. Codex runs it before its reviewer decides (`request_approval_with_user_prompt` in `core/src/tools/approvals.rs`), and a hook's allow or deny answers ahead of both. An `auto` session started with `--approve-for-me` therefore registers every hook but PermissionRequest (`buildCodexHookOverrides`' `approvalWait: false`), or every review would put the card on an approval wait nobody can answer. The trust state still names that hook, which changed nothing at startup. The stand-in cannot review, so its reviewer denied the command after three tries. A denied command fires no PostToolUse.

## Hook Integration

Kangentic registers its hooks as `-c hooks.<Event>=[...]` overrides in Codex's session-flags layer (task #859, measured on codex-cli 0.154.0, 0.163.0 and 0.171.0). Nothing is written to `~/.codex` or the repo beyond the bridge's workspace copy, and the user's own hooks load beside these. Seven events: SessionStart (its whole payload rides the event, for `fromHook`'s `session_id`), UserPromptSubmit and Stop (each keeps only its `session_id`, through `captureHookContextFields`), PreToolUse, PostToolUse, PermissionRequest (a permission idle; its payload has no `tool_use_id`, so the engine awaits the tool PreToolUse opened) and PreCompact. That is the base set. The extended set adds SubagentStart and SubagentStop (each naming the child by `agent_id` and its role by `agent_type`) and SessionEnd (at a 3 s timeout), and a session registers it only when the trust read confirmed it. The `session_id` on UserPromptSubmit and Stop is there for a SessionStart that never lands: its hook runs under the same 10 s timeout as the rest, and Sentry DESKTOP-36 on 0.171.0 showed a session with hooks and a prompt seen, a rollout on disk, and no id. The prompt's text never rides the event. Each command is `node .kangentic/codex-event-bridge.cjs env:KANGENTIC_EVENTS_PATH <type> <directives>`, bare tokens inside a TOML literal string: the hook runs in the session's working directory and inherits `KANGENTIC_EVENTS_PATH`, and the relative copy is the one path that never needs quotes. The overrides hold no `"` at all, the same quoting contract as the MCP overrides above, and `codex-hook-overrides.test.ts` types them at PowerShell 5.1 and 7, cmd and Git Bash and reads back what arrived.

**An npm `.cmd` shim under PowerShell or Git Bash never sees the overrides (Sentry DESKTOP-4Z).** The `hooks.state` trust keys Codex reports on Windows are spelled `C:\<session-flags>\config.toml:...`, and `codexHookStateOverride` joins its entries with no space. PowerShell quotes a native argument again only when it holds whitespace, so the value reached the shim's cmd bare, and cmd read `<session-flags...` as an input redirect: "The system cannot find the file specified." and no Codex, on every start where Windows PowerShell's execution policy skipped the `.ps1` sibling. The fix is the shell layer's, not the builder's (`command-builder.ts` keeps shell knowledge out of builders): such a line starts node and Codex's script directly ([Shells and paths](../../platforms/shells-and-paths.md)), and the same test now types the real command with a real npm shim at its head through `buildTypedLaunch`, the line the spawn types. A space added inside `hooks.state` was rejected: it leans on PowerShell's quoting rules, and Codex 0.171.0's keys hold the same `<`, so an upgrade does not help.

**The session id without a hook (Sentry DESKTOP-36, GitHub #1181).** A session's id comes three ways: the SessionStart hook, the startup banner, and a scan of the rollout folders (`captureSessionIdFromFilesystem`). Codex writes the rollout at the first turn, not at launch, so a Command Terminal has none until the user types. The scan used to stop after about 10 s, and on 0.70.0 a hook-less Command Terminal typed into later got no id: no Earlier row and no resume. The scan now runs at Kimi's pace (`nextFirstMessageScanDelayMs`, `shared/first-message-scan.ts`): once a second for 90 s, then every 5 s, with its last read just inside the 5-minute session-id ceiling, and it stops as soon as the manager has an id from another source (`shouldContinue`). It passes over a rollout whose id another session already holds (`claimedSessionIds`), and it judges each file once per scan: a parsed `session_meta` line never changes. It reads only that first line, in chunks up to 4 MiB, because the line carries the base instructions and can be long (22,511 bytes on 0.162.1). It looks in three folders, UTC yesterday's, today's and tomorrow's (`codexRecentSessionsDirs`), because Codex names the folder by the local date (`now_local()` in `rollout/src/recorder.rs` at `rust-v0.177.4`), which can be a day either side of the UTC one. It read UTC today and yesterday only, so east of UTC a rollout written between local and UTC midnight was never found, and the live history attach, which looked in yesterday's folder once, missed one written west of UTC in the evening. The match still needs `session_meta.timestamp` from 1 s before the spawn to 30 s after the launch. That holds for a late first message because the timestamp is the launch, not the first turn: on 0.162.1 (Windows, under a PTY, `--no-daemon`, a first message typed 41 s in) the timestamp was 374 ms after the spawn and the file appeared at 41 s, as on 0.171.0. The launch is when the shell ran the typed line (the session's `agentOutputAt`, passed to the scan as `typedLineRanAt` and read on each pass), or the spawn while that is not known. It was the spawn alone until GitHub #1261: on 0.72.0 a zsh on macOS ran Codex 0.177.3's line 30 to 60 s after the spawn (`typed_line_s: 30-60`), the stamp fell past the window, and the report read `fs_scan: empty` beside `id_store: present` (Sentry DESKTOP-36). A rollout stamped past the current bound is held and tested again on each pass without a second read, since the line's time can arrive after the file. So the scan cannot take a session launched more than 30 s after its own, and the strategy says so (`filesystemMatchWithinSpawnWindow`), which keeps a still-scanning Codex from dropping a later sibling's folder match in `SessionIdManager`. That check compares launches too: a sibling whose launch lies within a minute of this session's span from spawn to launch, or whose line has not run yet and could still launch in it, makes the match ambiguous. An ambiguous match used to be dropped for good, so five Codex sessions started in one folder in 69 s all ended with no id (Sentry DESKTOP-36 on 0.72.0, GitHub #1291). The scan now asks `SessionIdManager` about each rollout before it takes it (`mayBeAnotherSessions`), and holds one that may be a sibling's, asking again on each pass. An ambiguous sibling is ruled out by any of three facts: the rollout's stamp is from before the sibling's spawn, or from after a removed sibling's terminal exited, the sibling has another id, or nobody has prompted the sibling, since Codex writes no rollout before its first prompt. "Nobody has prompted it" counts only from the second pass that sees the file, because input reaches main as an event that can land just after the read. A session nobody prompted takes no rollout, and one that was there before its first prompt is never its own. A sibling closed with no id still counts, as it was at its close, so a prompted one keeps its rollout from the others whether or not they had seen the file yet. Two prompted sessions launched together still get no id this way. No limit is set on how late a stamp may come, because no limit is safe. Measured on 0.177.4 (Windows, PowerShell 5.1, `scripts/probe-codex-stamp-lag.mjs`), the stamp came 131 to 248 ms after Codex entered the alt screen for one launch at a time, 125 to 205 ms for five at once, 183 to 287 ms with 20 of 32 threads busy, and 5.9 to 58 s with every thread busy, where half of the 20 launches wrote no rollout within a minute. Linux was not measured. A Codex in a WSL distro is asked no such question, because its clock can drift from Windows', and keeps the final drop. Why the event's session had no hook is not known. On 0.162.1 the trust read confirmed both sets (the extended ten in 303 ms, the base seven in 247 ms). A TUI started with the resulting overrides and trust state (`codex.exe` run directly in a PTY, no shell, a first message typed 40 s in) showed no review dialog, stayed off the shared daemon, and its bridge wrote `session_start` and `prompt` at that message. So that version runs the hooks when it gets them. The launch line this build types for 0.162.1's npm shim (`CodexCommandBuilder` through `buildTypedLaunch`, route `shim_direct`) did the same typed into Windows PowerShell 5.1, PowerShell 7 and Git Bash: no review dialog, and `session_start` and `prompt` at a message typed 40 s in. cmd was not run, because it exited before the line could be typed in that rig. A read that had not settled inside `ensureTrust`'s 8 s, or a shim whose cache entry predates an update, would each leave a session without hooks, and the event cannot tell which. The session-id report's `hook_load` was no help there, because Codex declared no `hookLoadEvidence` and it always read `unknown`. It now says whether the events file holds a line and whether the bridge copy is in the folder (`readCodexHookLoadEvidence`), and a session whose hooks are trusted and wrote nothing by the outcome is sent with `hook_finding` `trusted_never_spoke`. Whether any hook was really silent in a reported session is not known.

**Questions and approvals (GitHub #452).** Every PermissionRequest is an approval wait (`setWaitKind('approval')`). Codex raises none for its question tool, `request_user_input` (on in Plan mode by default): the question shows once the tool starts and is answered when it ends. So the single PreToolUse entry carries `appendPermissionWaitForTool({ toolPath: ['tool_name'], tool: 'request_user_input', waitKind: 'question' })`, and one bridge process writes the `tool_start` and then the question wait. Codex runs one event's hook entries concurrently, so a second entry for the wait could land before the start, whose depth-0 clear would end it at once. The engine records `request_user_input` as the awaited tool, and its PostToolUse ends the wait. Captured on 0.174.0 and 0.176.0-alpha.30 in Plan mode, against the capture script's stand-in model: a question answered fires PreToolUse, PostToolUse and Stop, and a question dismissed with Esc fires neither PostToolUse nor Stop, so the hooks alone would leave that wait up. The status record ends it (Program status below). Adding the directive changed the PreToolUse and PermissionRequest commands, so the `hooks/list` fixture was captured again from codex-cli 0.163.0 for the new commands, with no warnings; the five unchanged hooks kept their hashes. Adding the `session_id` capture to UserPromptSubmit and Stop changed those two, and `tests/fixtures/codex-hooks/codex-0.171.0-hooks-list.json` is codex-cli 0.171.0's own answer for the current commands, again with no warnings; the other five hashes were the same as on 0.163.0.

**Trust comes from Codex itself.** Codex runs a session-flags hook only when `hooks.state` holds the hash it computes for it, and its TUI opens a blocking "Hooks need review" dialog for any hook without one (exec mode skips the hook silently). Kangentic does not compute that hash. `CodexHookTrustCheck` (`codex/hook-trust.ts`) runs the binary's own `codex app-server` once, with a scratch `CODEX_HOME`, asks `hooks/list` for the key and `currentHash` of the exact overrides, and passes them as one `-c hooks.state={...}` override, which Codex merges with the user's own `[hooks.state]` (their trusted hooks stay trusted, measured). The read starts at a live `detect`, never at a remembered one, gives up after 20 s (`TRUST_READ_TIMEOUT_MS`), and keeps the app-server's stdin open until its stdout holds the complete `hooks/list` reply. `ensureTrust` waits for it for up to 8 s. A stopped app-server gets up to 10 s to exit before its scratch folder is removed anyway. On an SSH host the read runs there, keyed by the host's `codex --version` (`startOnHost`). The answer is cached per binary file (path, size and modification time), so an in-place update reads again. The read asks for the extended set first and falls back to the base seven, because a Codex older than the subagent hooks does not confirm them, and the session registers the set Codex confirmed (`hookSetFor`, or `hookSetForHost` for a host over SSH). A base set confirmed after the extended read failed to run is kept, and a later live detect asks for the extended set again once 5 minutes have passed (`FAILED_READ_RETRY_MS`), so one slow cold start does not leave a run without the subagent and end hooks. A read without a complete verified listing wires no hooks: the session runs on the PTY tracker as before. One read covers every session, because the overrides do not vary by session. An npm `.cmd` shim is the gap: an update replaces the package behind it, not the shim, so the cache key does not change.

**A patch run through the shell tool.** A model can run `apply_patch` as a shell command, and Codex takes the patch out of the command and applies it itself. Captured with `scripts/capture-codex-pty.js` against its stand-in model, one such patch the user approved:

| Version | Hooks, in order |
|---------|-----------------|
| 0.174.0 | PreToolUse (`Bash`), PermissionRequest (`apply_patch`), Stop |
| 0.176.0-alpha.30 | PreToolUse (`Bash`), PreToolUse (`apply_patch`), PermissionRequest (`apply_patch`), PostToolUse (`apply_patch`), Stop |

The alpha nests the patch's own pair, with its own `tool_use_id` and a `parent_tool_use_id` naming the shell call. The engine awaits the patch the approval names and ends the wait at its PostToolUse. On neither version does the shell call that carried the patch get a PostToolUse, and the turn's end clears it. On 0.174.0 nothing ends for the patch at all, so the approval wait awaits the shell call and holds until the turn ends. `codex-hook-payload-replay.test.ts` runs both captured sequences through the real bridge and the real activity engine. No bridge change was needed.

**The `Interrupt` hook.** Codex's config schema lists it from 0.171.0. On 0.174.0 and 0.176.0-alpha.30 an Esc in the middle of a turn fired `Interrupt` (the common fields and nothing else: no tool, no reason), no Stop and no PostToolUse for the running command, and the status record went from `working` to `idle` with no `done`. Kangentic does not register it: the rollout's `turn_aborted` already reports the interrupt.

**Program status (OSC 7501).** From 0.171.0 Codex's TUI writes a status record to the terminal at each change of state (`codex-rs/tui/src/terminal_program_status.rs`):

```
ESC ] 7501 ; state=<state>:app=codex[:kind=permission|question|auth][:id=<dialog>] ESC \
ESC ] 7501 ; state=clear[:id=<dialog>] ESC \
```

`state` is `idle`, `working`, `blocked`, `done` or `error`, and `kind` rides only on `blocked`. A record with no `id` is the session's own. A record with one belongs to a startup dialog (above). A direct iTerm2 session also gets an OSC 21337 before it. The records Codex 0.174.0 wrote on Windows through ConPTY, each ended by `ESC \` and whole, with the hooks that fired beside them (`tests/fixtures/codex-0.174.0-status-*.txt`; 0.176.0-alpha.30 wrote the same for the question):

| Run | Records, in order | Hooks that end it |
|-----|-------------------|-------------------|
| A command approved | `idle`, `working`, `blocked:kind=permission`, `working`, `done`, `idle`, `clear` | PostToolUse at the command's end, then Stop |
| A command denied (Esc or the "No" choice) | `idle`, `working`, `blocked:kind=permission`, `working`, `idle`, `clear` | none: "Conversation interrupted", no Stop |
| A question answered | `idle`, `working`, `blocked:kind=question`, `working`, `done`, `idle`, `clear` | PostToolUse, then Stop |
| A question dismissed (Esc) | `idle`, `working`, `blocked:kind=question`, `working`, `idle`, `clear` | none |
| An Esc in the middle of a turn | `idle`, `working`, `idle`, `clear` | none Kangentic registers (`Interrupt` fires) |

Leaving Codex 0.180.0 from its composer with no turn wrote `idle`, `clear` and never `working` (`tests/fixtures/codex-0.180.0-status-exit-without-turn.txt`), and each run given a prompt on the command line wrote `working`, with keys typed before Codex had loaded or not. So the parser keeps two facts for the session-id report (`statusFacts`): whether a record ever read `working`, and the newest screen one named, a startup dialog's `id` included. The pty host keeps them because the scrollback can be trimmed, and sends main a `programStatus` event when one changes. An exit whose records never read `working`, with no rollout and no prompt, had no conversation to capture (Sentry DESKTOP-36 on 0.74.0, see [Error reporting](../../telemetry/error-reporting.md)). A Codex 0.179.0 quit at its first paint, before it had loaded, writes no record at all, prints no id, runs no hook and saves no rollout. A turn on 0.171.0, 0.179.0 and 0.180.0 each wrote `working`, so from 0.171.0 no record means no turn (`streamOutput.recordsEveryTurn`, `codexRecordsEveryTurn`). Codex writes no record under a VTE terminal too old for the escape either, so the report also needs the missing rollout.

That exit also printed `Session ID: <uuid>`, on 0.179.0 and 0.180.0 from the board and in the 0.174.0 capture. Codex prints it in place of "To continue this session, run" when the session has no saved rollout, so the id cannot be resumed. The adapter used to take it as the session's id, and the next Resume ran `codex resume` on it and ended on "No saved session found with ID". `fromOutput` now reads only the startup banner's lower-case `session id:` and the resume command, so that task has no id and its next start is a new conversation.

`runtime.streamOutput` runs `CodexProgramStatusParser` (`codex/program-status-parser.ts`) over the PTY output. It is the parser Goose uses (`shared/program-status-parser.ts`, see [Goose CLI](goose-cli.md)) with Codex's kinds and with dialog records skipped, since a dialog's `kind=permission` would otherwise read as a command waiting for approval. It reports the waits only:

- `blocked` is the permission wait: `permission` an approval, `question` a question, `auth` with no kind.
- `working` during a wait is the resume event the PTY tracker writes, which ends the wait.
- `idle`, `done`, `error` or `clear` during a wait is an `interrupted`. No capture reached this: every wait went back to `working` at its answer. It is there for a Codex that exits or fails with the prompt open.
- Anything else writes nothing, so a turn's end stays with the Stop hook and an interrupt with the rollout.

What this adds is the wait ending at the answer. The hooks end an approval's wait only when the command finishes, so a long command the user had already approved kept the card on "waiting", and they never end a denied command's or a dismissed question's. The hook waits stay: they name the tool, and they cover a Codex that writes no record. The record's `blocked` sets the same wait a second time, which changes nothing. `streamOutput.suppressesPtyFallback: false` keeps the resume event from turning the PTY tracker off, for the reason the rollout's reads do not. `codex-program-status-parser.test.ts` runs the captured rings through the parser and the records beside the hook events through the real activity engine.

What no hook reports comes from the rollout (`codex/session-history-parser.ts`): a command still running at its yield (`Process running with session ID N`, which fires PreToolUse but no PostToolUse) is a background start keyed by its call id, a `write_stdin` poll that finds it exited ends it, `turn_aborted` (an Esc interrupt, no hook) is an Interrupted event, and a `task_complete` that carries an `error` (a failed model request, no Stop) is a TurnFailed event. The rollout no longer forces activity or reports tool starts, and `sessionHistory.suppressesPtyFallback: false` keeps its reads from turning the PTY tracker off, so a session whose hooks Codex did not confirm keeps that tracker.

The rollout also carries the live usage. `turn_context` names the model and the turn's `effort`, reported as the agent's own (`reportedByAgent`). Codex 0.163 writes a `token_usage_record` per model response (`codex-rs/history/src/rollout_payload.rs`), whose `usage` is that response's request size, read as the context in use the same way an older rollout's `token_count.last_token_usage` is; a record whose `thread_id` is not its `session_id` belongs to another thread and is skipped. A `token_count` record also carries the plan's `rate_limits` snapshot, read by `rate-limits.ts` into `codex-primary` and `codex-secondary` windows (`used_percent`, `window_minutes`, and `resets_at` or the older `resets_in_seconds`). Main stamps them with the session's agent and account, so the context bar shows them only on Codex sessions (`reportsRateLimits`). A session on an API key writes a null snapshot and shows none.

The legacy project-local `.codex/hooks.json` from builds before Codex 0.128 is still swept of Kangentic-owned entries by `buildHooks`.

## Per-task stats and the transcript

The rollout feeds the per-task stats as Claude's transcript does (`transcript-usage.ts`, read whole and streamed in the retrieval worker, the rollout found by id with `findCodexTranscriptFile`):

- `transcriptUsage` sums each `token_usage_record.usage` once per `response_id`, for the rollout's own thread (its `session_meta.payload.id`). A rollout with no such records takes the last `token_count.info.total_token_usage`: local 0.141.0 rollouts hold none, and 0.154.0 rollouts do. A rollout an older Codex started and a newer one resumed has both, so the sum starts from the last total written before its first record, which holds none of the summed responses because a response's record comes before its `token_count`. Codex's `input_tokens` already includes cached input, the same total Claude's reader sums from its three input buckets.
- `transcriptToolCounts` counts distinct `call_id`s over `function_call`, `custom_tool_call` and `local_shell_call` lines. Each is named as Codex's hooks name it, so a rollout count and the live count land on one row: `exec_command` and the local shell are `Bash` (`HookToolName::bash()` in `codex-rs/core/src/tools/handlers/unified_exec.rs`), `apply_patch` and `spawn_agent` keep their names (`hook_names.rs`), and an MCP call is `mcp__<namespace>__<name>` (`ensure_mcp_prefix(join_tool_name(..))` in `handlers/mcp.rs`). `write_stdin` polls are left out, because no hook reports them.
- `transcriptToolResultTokens` estimates each output's text at chars/4 under its call's name, from a per-path cursor that reads only the bytes appended since the last call. It reads in 4 MB chunks through the line reader Claude's and Qwen's cursors use (`forEachCompleteLine` in `shared/tool-call-cursor.ts`), one read per path at a time, so two overlapping popover refetches never count an output twice. An output's image items are not estimated.
- `scopesTranscriptReadsByTime` is true: a resume appends to the same rollout (`open_rollout_for_append` in `codex-rs/rollout/src/recorder.rs`), and every line carries a `timestamp` (`RolloutLine` in `codex-rs/history/src/lib.rs`), so both reads keep to one run's `[sinceMs, untilMs)`.

The transcript parser (`get_transcript`, the Conversation viewer) maps `custom_tool_call` to a `tool_use` and `custom_tool_call_output` to a `tool_result`. An `apply_patch` input that names a file becomes `{ file_path, patch }` (see `fileChangeTools` below); a patch that names none, and any other freeform input, keeps its raw text. Every `apply_patch` is one ("This is a FREEFORM tool, so do not wrap the patch in JSON", `codex-rs/core/src/tools/handlers/apply_patch_spec.rs`), so before this every edit Codex made was missing from the viewer. `local_shell_call` and `web_search_call` become `tool_use` entries carrying their `action`, and an output given as content items reads as its text items joined by newlines.

The parser also puts the session's own turns in the turn ledger (`conversation_turn_usage`), which the usage dashboard's Tokens tile, its by-model bars and the per-project table read. Before this a Codex session had no rows there and counted as no tokens. Codex writes a response's items and then its `token_usage_record`, and the record names no item, so `attributeTurnUsage` puts each record's usage on the newest assistant entry no earlier record claimed. That entry's uuid is the row's key, and a depth-1 `spawn_agent` link now points at a row. The rules are the sub-agent reader's: the session's own thread only, once per `response_id`, fresh input as `input_tokens` less the cached and written input (`codexTurnUsage` in `transcript-usage.ts`), and no row for a response with no tokens. The row's model is the `turn_context` model, as on every other entry, not the record's own `model` field. A response that left no entry (reasoning with an empty summary and nothing else) is added to the next one that does. Three bounds:

- A rollout over the read cap is read from its tail. A record at the start of that tail, before any assistant entry, belongs to items outside the read. An earlier read gave it its row, so it is skipped, never added to the next response.
- A history page (`readTranscriptPage`) carries no usage, for the same reason it carries no earlier model: a record's items can be on the other side of the page's edge.
- A rollout with no `token_usage_record` lines gets no rows (0.141.0 rollouts hold none, 0.154.0 rollouts do). `transcriptUsage` still totals it from `token_count`, which is cumulative and cannot be split into turns.

### Sub-agents

A Codex model starts a sub-agent with `spawn_agent`, and each sub-agent is a thread with a rollout of its own. Codex keeps no folder per session: the sub-agent's rollout goes in the date folder of the day it started, beside every other session's. `subagent-usage.ts` reads those rollouts into the turn ledger (`conversation_turn_usage`), so the usage dashboard's sub-agent totals count a Codex session that fanned out.

- **Finding them.** The reader locates the session's own rollout, then reads the first line of each plain rollout that started after it, in the date folders from the session's first day through the day after its last write. A rollout is the session's when its `session_meta` names a sub-agent (`source.subagent`) and either its `session_id` is the session's id, which holds at any depth on 0.174.0, or its `parent_thread_id` is the session or a sub-agent already found. The second test is for a Codex that writes no `session_id` there. A first line never changes, so each is read once per process, up to 1 MB (0.174.0's is about 22 KB, most of it the model's base instructions).
- **The signature.** `statSubagentTranscripts` answers the count, total size and newest write of those rollouts only. Signing the date folder would mark the session stale on any other session's write.
- **The turns.** `parseSubagentUsage` writes one row per `token_usage_record` of the sub-agent's own thread, once per `response_id`, keyed `<sub-agent thread id>:<response id>`. Codex's `input_tokens` includes cached and cache-written input (measured on a signed-in run, below), so a row's fresh input is `input_tokens` less `cached_input_tokens` and `cache_write_input_tokens`. The model is the rollout's `turn_context` model, the depth is `source.subagent.thread_spawn.depth` (1 for one the session spawned), and the type is `agent_role` when the spawn gave one.
- **The parent call.** A `spawn_agent` call's output names the sub-agent, so the spawning thread's rollout names each sub-agent's call. Codex has two sets of these tools and offers a model one of them. The `multi_agent_v1` call answers `{"agent_id":"<thread id>","nickname":"..."}`, matched by thread id. The `collaboration` call answers `{"task_name":"/root/<task name>"}`, matched to the sub-agent whose first line has that `agent_path` and that spawning thread as its parent. A task path can be given again once its agent is done, so two calls with one path go to the sub-agents in the order they started. The reader takes a depth-1 sub-agent's `parentToolUseId` from the session's own rollout and a deeper one's from its parent's. `subagentSpawnToolName` is `spawn_agent`, and a sub-agent's own spawn call is linked to the response that made it: a response's items are written before its usage record, so the call belongs to the next record.

One limit. Over SSH only the session's own rollout is copied here, so a host session's sub-agents are not read and it reports none. Its own turns are in the ledger, since they come from the copied rollout.

Codex's rollout, transcript and model-history readers resolve Codex's home through `codexHomeDir` (`config-toml.ts`), so `$CODEX_HOME` is honored there too; with `~/.codex` hard-coded, a user with `CODEX_HOME` set got no rollout telemetry at all.

## Accounts

**Built, not enabled.** Codex has no card in Settings > Accounts yet. Its account support was written from Codex's source with no ChatGPT login to run it on, so the adapter does not declare it. What follows describes it as built ([accounts](../accounts.md), Per agent).

Each extra Codex account is a folder `CODEX_HOME` points at (task #1057, [accounts](../accounts.md), `accounts.ts`). It keeps its own login (`auth.json`) and its own SQLite files. `sessions`, `archived_sessions`, `generated_images`, `attachments` and `thread-writer-locks` are links into the user's `~/.codex`, `history.jsonl` and `session_index.jsonl` are hard links, and `config.toml` is a copy made after Kangentic's trust write. Add account runs `codex login`. Who is signed in is read from the id token's claims in `auth.json` (email and plan), or from `codex login status` when the login is kept in the keyring (exit 0 signed in, 1 signed out). A run that times out, cannot start, exits with another code, or is killed by a signal gives no answer, and the account keeps its status (`IdentityReadError`, which says how the run ended).

The databases stay per account on purpose. Codex finds a conversation by its id in the rollout file's name when its index has no row, and a shared index was measured to break a resume once an account folder was gone. So an account spawn sets `CODEX_SQLITE_HOME` to its folder and the config copy drops a top-level `sqlite_home`.

A Codex conversation resumes on the account that started it, and Switch to moves no running Codex session: rollouts hold encrypted reasoning that OpenAI's backend has refused across logins. Usage comes from the rollout while a session runs. There is no read with no session running, and no continuation on another account at a limit.

Measured on 0.163.0 with no login: a second home whose `sessions` was a link read, listed and resumed the first home's conversations, and the resume grew the first home's files. Not run: a ChatGPT sign-in, a resume under a second account, and a real plan limit. A new account folder's first start is slower: Codex indexes every rollout in the shared `sessions`, clones its plugin catalog (about 25 MB), and on Windows sets up its sandbox for the new home.

## WSL

A Codex installed in a WSL distro runs there (`supportsWslCli`) when its CLI path names it (`\\wsl.localhost\<distro>\...`). The session starts Codex's Linux path in a `wsl -d <distro>` shell, and `-C` names the working directory as the distro sees it (`/mnt/c/...`). The hooks run a workspace copy of the WSL hook transport's script, `sh .kangentic/codex-wsl-hook.sh event <type> <directives>` (`copyWslHookScriptInto`), for the same events with the same directives, base or extended as the distro's read confirmed, since a distro may have no node. The copy finds the session's own folder through `KANGENTIC_WSL_HOOK_DIR`, so the command is the same for every session and one trust read still covers them. That read runs `codex app-server` in the distro with a scratch `CODEX_HOME` and folder named by their `/mnt` paths. It is keyed by the detected version, because the binary cannot be stat'ed through the share. Codex's hooks only report events, so the transport's `reply` and `status` modes go unused.

On mirrored networking the MCP overrides are the URL ones above. On NAT networking the distro cannot reach this machine's loopback, so they are the transport's stdio bridge, three `-c` values in TOML literal strings: `mcp_servers.kangentic.command='sh'`, `mcp_servers.kangentic.args=['<script>','mcp','<url>']` and `mcp_servers.kangentic.env_vars=['KANGENTIC_MCP_TOKEN']`. The script is the session folder's own `wsl-hooks/wsl-hook.sh`. `env_vars` forwards the token from the session environment, which reaches the distro through `WSLENV`, so it stays out of argv. A script path or URL holding a quote, `%`, a backtick or `$` gets no bridge, and the session runs without Kangentic's tools.

Codex's home for a distro is the `CODEX_HOME` its interactive shell sets, mapped through the share (`hostPathForTarget`), else the distro home's `.codex` (`codexHomeDir`). This machine's `CODEX_HOME` does not apply. Trust goes into that home's `config.toml`, keyed by the `/mnt` path, and a project root's `"untrusted"` is looked up by its `/mnt` path too. The key comparison folds case, as every comparison does on Windows (`normalizeForCompare`). When Kangentic deletes the worktree, `removeWorktreeTrust(path, place)` drops that table while the distro runs (see [Directory Trust](#directory-trust)).

The session id comes from the SessionStart hook, the startup banner, or a scan of the distro's `sessions/<YYYY>/<MM>/<DD>/` folders around today (UTC yesterday, today and tomorrow, see [Hook Integration](#hook-integration)), which matches a rollout's `session_meta.cwd` against the `/mnt` form of the cwd. The rollout is found by id in the same folders and tailed over the share. The transcript, the auto_command check and the model scan read the same home. `--help`, a title summary and a Knowledge Graph answer run through `wsl.exe`. Not yet run against a Codex installed in a distro.

## SSH

A Codex on a remote host over SSH (#913) runs as `codex`, found by the host's login `PATH` (`remoteCliName`), so it must be installed and signed in there. Its command and files are checked against a fake host in `tests/unit/codex-ssh-remote.test.ts`, and `codex exec` 0.167.0's real rollout crossed the real helper and relay in a Linux container, a resume included (`tests/unit/remote-transcript-real-cli.test.ts`). It has not been started by the app on a real host.

- **Synced files.** `remoteFiles()` declares the host's `~/.codex/config.toml` (home) and the project's `.kangentic/codex-wsl-hook.sh` (project). `ensureTrust` appends the folder's trust table to the pulled `config.toml`, the sync pushes it back (mode 0600), and the user's other tables are untouched. `$CODEX_HOME` is not honored on a host, and paths in the file compare as Linux paths, case included. The trust table and the script copy stay after the session, as they do locally, since every session in the folder shares them. The legacy `.codex/hooks.json` is not synced.
- **Hooks.** The hooks are the transport script's, as in a distro, with `-C`, the MCP bridge and the task tag as `-c` overrides naming host paths. A host's Codex is never detected here, so `ensureTrust` runs `codex --version` on the host and, once per host and version, the `app-server` read through the helper: `sh` makes a scratch folder under the host's temporary folder, `codex app-server` runs there with a scratch `CODEX_HOME`, and the folder is removed again. The helper writes the handshake and `hooks/list` as one input and keeps stdin open until Codex replies to the listing. Codex CLI 0.172.0 can exit before replying if stdin closes earlier. The helper stops the process group at the existing 20-second bound. A complete listing can still verify the hooks if the process later times out or exits nonzero. When the extended set fails verification, Kangentic tries the base set. If neither set verifies, the session runs without hooks on the activity timer. Older helpers close stdin immediately until the normal helper update.
- **The rollout is copied.** The session id comes from the startup banner or the SessionStart hook, and the host then searches `~/.codex/sessions` for the rollout (`remoteTranscriptFiles()`, a search of the whole tree, since a resume stays in the folder of the day the session began and Codex writes a new file only at its first persist). The copy lands as `sessions/0000/00/00/rollout-copy-<id>.jsonl` in this computer's mirror, where the Conversation viewer, the search index and the ledger's walk find it. A cold rollout Codex compressed to `.jsonl.zst` does not match, and a resume writes the plain file back before it appends.
- **Unavailable over SSH.** The live reader of the rollout and the model scan stay off, so they show nothing and do not wait. A command Kangentic types into the session is taken as delivered (the copy lags the host, so it cannot confirm it), so it is never retried or escalated into a restart. A removed worktree's trust table is not dropped from the host's `config.toml`. A title summary and a Knowledge Graph answer do not run on a host.

## Claude Code parity

Each gap against the Claude adapter was checked against Codex's own documentation and source for codex-cli 0.163.0 (tag `rust-v0.163.0`). Task #1182 then ran the app's paths against a signed-in codex-cli 0.171.0 (an API key login) in a preview.

**Run live on 0.171.0 (task #1182):**

- A board task with a prompt: the id by the filesystem scan (3.6 s) and by SessionStart (4.7 s), activity idle at the turn end, no launch report. A failed first request (a model the key could not use) still left the rollout and the SessionStart, so it costs no id.
- A Command Terminal: no rollout and no SessionStart until the first prompt, the untouched one settling at its ceiling with nothing reported, the typed one captured by hook. A hook that fails (the bridge missing) still reports the miss.
- An id that takes over 30 s (`SESSION_ID_CAPTURE_WINDOW_MS`) counts as late, and a session with none at 5 minutes as never captured. Sessions started together in one folder are told apart by each rollout's own stamp. [Error reporting](../../telemetry/error-reporting.md) has the windows and why each is that long.
- A signed-out launch: Codex opens on its sign-in screen, writes no rollout and fires no SessionStart, and the ceiling reads the login as signed out and reports nothing. A login file copied into its home while it sits there is not picked up. Signing in on that screen does work mid-run (ChatGPT, a free account): after one Enter on the onboarding screen Codex ran the command-line prompt, the hook delivered the id 157 s after launch, and the late outcome reported nothing, as Sentry DESKTOP-4C's signed-out shape should.
- The model and effort override on both session forms (`--model`, `-c model_reasoning_effort=`), the card's model name, a resume after a Done move and after an in-app restart, the Done move's worktree and trust removal, and the hook trust read for a project root and a fresh worktree.
- `token_usage_record` on a successful turn (its `session_id` equals its `thread_id`), with a new `cache_write_input_tokens` field that `input_tokens` already counts.
- A repository `.codex/config.toml` Codex cannot parse: it prints `Error: Error parsing project config file <path>: TOML parse error at line N, column M` and exits a few seconds in, under a shell that stays. The sweep retires the shell at the 120 s start ceiling, the card gets the "Agent didn't start" notice (`describeStartupFailure`), and the launch report classifies it `bad_configuration`, the user's own setup, so Sentry gets nothing. The session-id ceiling then sends no capture report for a launch that already reported (`already_reported=yes`). Before, the card went quiet and the run reached Sentry as a missed id: the sweep's kill landed 116 s after the agent ran, past the minute the death-at-start report allows. The ring is `tests/fixtures/codex-0.171.0-project-config-refused.txt`.
- `codex resume <id>` of a conversation it has no record of, in a PTY: `ERROR: No saved session found with ID <id>. Run \`codex resume\` without an ID to choose from existing sessions.`, exit 1 after 1.9 s (`tests/fixtures/codex-0.171.0-resume-missing.txt`). `namesMissingConversation` reads it, so a lineage with no turns starts fresh, and the card names it.
- Ending an idle Codex in a PTY. One Ctrl+C on an empty composer exits it with code 0 about 1.2 s later, printing `codex resume <id>` to reconnect (not the "press again" hint the source suggests). With a draft, the first Ctrl+C clears the composer and the second exits. The exit sequence is therefore Ctrl+C, 400 ms, Ctrl+C, which holds no Enter. The whole sequence on an empty composer exited with code 0 in 7 of 7 runs; with a 150 ms pause, the second Ctrl+C reached a console Codex had already handed back and killed it with `STATUS_CONTROL_C_EXIT` in 1 of 2. With a draft it exits about 1.6 s after the first key, so a young session's 1.5 s kill grace can end it that much short. A console close kills Codex with `STATUS_CONTROL_C_EXIT` and no `Session ID`, so `consoleCloseIsGraceful` stays off. That probe ran with no `-c` override, so its Codex was on the shared daemon: the `codex resume <id>` an untouched session printed, under "Disconnected from this task. Any running work continues.", is the daemon's exit text, and a Kangentic session prints neither. A busy turn and an open approval are measured in [Measured again on 0.174.0](#measured-again-on-01740).
- `SessionEnd` fires as Codex exits, twice per exit, and lists with no warning at a 3 s timeout (Codex clamps a longer one and warns, which would turn every hook off). It joins the extended set, so a Command Terminal whose Codex exited ends within a few of the agent-absence sweep's 2 s looks rather than at its 60 s one. `PostCompact` is not wired: `PreCompact` already marks a compaction, and Kangentic has no event for its end.
- A bracketed paste of a png, jpg, jpeg, gif or webp path, bare, double-quoted (a space in it included) or single-quoted, becomes `[Image #1]` in the composer, and a `.txt` path stays text: `pastedImageNativeExtensions`. A dropped bmp now goes in as a PNG copy.
- `codex exec --json` for an answer: `thread.started`, `turn.started`, the whole answer as one `item.completed` `agent_message`, `turn.completed`, with no text deltas, in 2.5 s. Reading that stream would show nothing sooner, so the answer run's `streaming` stays off, and its flags (`--skip-git-repo-check --sandbox read-only --ephemeral`) answered signed in.

### Measured again on 0.174.0

Run on 2026-12-07 on Windows with `scripts/capture-codex-pty.js`: the real TUI in a PTY, a scratch `CODEX_HOME`, and the tool's stand-in model, so no run cost anything. Every run carried `-c check_for_update_on_startup=false`, as a Kangentic session does. That matters: without a `-c` override the TUI goes through the shared daemon ([above](#the-shared-app-server-daemon)), whose exit and Ctrl+C handling differ and whose `codex app-server` stays running afterwards.

**The exit sequence** (Ctrl+C, 400 ms, Ctrl+C), timed from the first key:

| State | What happens | Runs |
|-------|--------------|------|
| Empty composer | exit 0 at about 1.2 s | 5 of 5 |
| A draft | the first Ctrl+C clears it, the second exits: exit 0 at about 1.6 s | 5 of 5 |
| An approval prompt open | the first cancels the request and interrupts the turn, the second exits: exit 0 at about 1.6 s. The command never runs | 3 of 3 |
| A turn with a command running | the first interrupts the turn, the second ends the TUI (summary printed, SessionEnd fired). The process stays until that command ends: 22 s for a 25 s command | 5 of 5, and once each on 0.171.0 and 0.176.0-alpha.30 |

So no state takes the sequence as an approval or a submit. A draft and an open approval overrun a young session's 1.5 s grace by about 0.1 s, and a turn with a running command is ended by the kill, with its command left to the reap. One more reason not to register the `Interrupt` hook: with a hook on it the turn's end ran past the 400 ms pause, the second Ctrl+C was lost, and Codex stayed up (4 of 4).

**The exit summary** is four lines, the command on a line of its own, with no color codes in the PTY bytes:

```
Token usage: total=1,290 input=1,234 output=56
To continue this session, run:
  codex resume <uuid>
Or run codex resume and select <the first prompt>.
```

`tests/fixtures/codex-0.174.0-exit-summary.txt` is that run's ring. The transcript cleanup matched the lead-in and the command as one line and `fromOutput` matched only the old `thr_` ids, so neither read it; both do now, and `fromOutput` needs the lead-in so a `codex resume <id>` typed at the shell is never taken for the session's own. A session that never got a prompt prints no summary, because it has no thread yet. The TUI's banner has no `session id:` line on 0.174.0, so the summary is the only place the output names the id.

The cleanup's other half does not hold on that ring: 0.174.0 draws the answer with cursor moves, so once the escapes are stripped the answer shares one line with the status bar and the composer, and the cleaner's last-response search finds no `•` line and keeps the banner only. Nothing a user sees depends on it. `cleanTranscriptForHandoff` has no caller outside its tests ([the transcript pipeline audit](../../audits/transcript-pipeline-audit.md)), and a handoff points the next agent at the rollout instead. Recovering the answer from a ring would take a terminal emulator, so the cleaner is left as it is.

**OSC 7501 reaches the PTY through ConPTY whole**, ended by `ESC \`: `state=idle:app=codex` at startup, `working` at a prompt, `done` then `idle` at a normal turn end, `blocked:app=codex:kind=permission` at an approval prompt and `working` again at its answer, `working` then `idle` with no `done` at an interrupt, and `state=clear` at exit. What Kangentic reads from it is under Hook Integration, "Program status".

**Typed commands and pastes.** Kangentic types a command as one burst, waits for the output to go quiet for 150 ms, then presses Enter. 0.174.0 takes an Enter that soon after a burst as a pasted newline (openai/codex#63785):

| Enter after the burst | 0.171.0 | 0.174.0 |
|-----------------------|---------|---------|
| 10 ms, 40 ms | not submitted | not submitted |
| 80 ms, 120 ms | submitted | not submitted |
| 135 ms and later | submitted | submitted |

The echo lands about 100 ms after the burst, so Kangentic's Enter arrives near 250 ms, about 110 ms clear of the window. An Enter inside it only adds a line, and the retry Enter 450 ms later submitted the text unchanged, so a miss costs one retry. A bracketed paste of three lines, one indented, followed by Enter after the paste engine's 1 s floor arrived as one prompt with its indentation, on 0.174.0 and the alpha. A pasted image path, bare or double-quoted with a space, still becomes `[Image #1]` on both; 0.174.0 copies the file when it is pasted (openai/codex#62687), so a later removal of the original no longer loses the attachment.

**A long paste on Windows.** Codex reads a bracketed paste as keys there, about 0.5 ms a character, and draws nothing until it has them all: on 0.171.0, 800 characters took 0.48 s, 4,000 took 2.0 s and 7,833 took 3.8 s. An Enter sent after the paste engine's 1 s floor fell inside a longer paste and the message sat unsent. So the adapter names what Codex draws for a paste over 1,000 characters (`longPasteShownAs`, `[Pasted Content N chars]`), and the paste engine presses Enter once it is on screen.

**In a preview on 0.174.0**, with the same stand-in model: a task moved into a column on Default (`-c approvals_reviewer=user`) stopped at "Would you like to run the following command?" and its card showed the approval wait, and a column message typed into that session afterwards was confirmed from the rollout with no retry warning.

**Resume failures.** `codex resume <id>` of a conversation with no record prints the sentence 0.171.0 printed and exits 1 after 1.4 s, on 0.174.0 and the alpha (`tests/fixtures/codex-0.174.0-resume-missing.txt`). A rollout that is there and cannot be read is new (openai/codex#64014): an emptied rollout prints `Error: thread/read failed: failed to read thread: ...: rollout at <path> is empty (code -32603)` and exits 1 after 1.5 s, where 0.171.0 printed the resume miss (`tests/fixtures/codex-0.174.0-resume-unreadable.txt`). `namesMissingConversation` does not match it, since the rollout may hold turns, so the lineage is kept. The card says "Codex could not read this conversation's saved history" with the same remedy, and the launch report's class is `other`.

**Sub-agents.** One session whose model called `spawn_agent`, and whose sub-agent called it again, wrote three rollouts into one date folder (`tests/fixtures/codex-0.174.0-subagents/`, ids replaced and long texts cut). The stand-in model answered a prompt holding a level marker with the call, which is a separate scratch stand-in from the capture script's. What the rollouts show:

- The call is a `function_call` named `spawn_agent` with `namespace: "multi_agent_v1"`, the namespace that also holds `close_agent`, `resume_agent`, `send_input` and `wait_agent`. Its output names the new thread.
- A sub-agent's `session_meta` has its own thread id as `id`, the session's id as `session_id` (at depth 2 as well), its spawner as `parent_thread_id`, `thread_source: "subagent"`, and `source.subagent.thread_spawn` with `depth`, `agent_nickname` and `agent_role` (null here).
- A sub-agent's `token_usage_record` lines are in its own rollout only, with its thread id and the session's `session_id`. The session's rollout holds none of them.
- The spawner got each sub-agent's result as a `<subagent_notification>` user message.
- One request with no tools, a title or summary run, was answered and its usage is in no rollout.

The depth-2 spawn ran with `[agents] max_depth = 3` in the scratch `config.toml`. Three more runs, in scratch homes:

- **0.171.0, same stand-in.** The three rollouts have the same shape, a depth-2 sub-agent's `session_id` included. Its `token_usage_record` has no `model` field, which the readers never used.
- **0.174.0 with no `max_depth`.** The default is 1. The session's spawn worked, and the sub-agent's own `spawn_agent` call was answered `unsupported call: multi_agent_v1spawn_agent`, so a default install nests no deeper than depth 1.
- **0.174.0 signed in, on gpt-6-luna at low effort** (`tests/fixtures/codex-0.174.0-subagents-collaboration/`, one prompt that asked for one sub-agent; ids and encrypted payloads replaced, long texts cut, only the line types the readers use kept). `model/list` gives each model a `multiAgentVersion`, and this one's rollouts say `multi_agent_version: "v2"`. Its `spawn_agent` is in the `collaboration` namespace (with `wait_agent`, `send_message`, `followup_task`, `interrupt_agent` and `list_agents`), takes a `task_name`, and answers `{"task_name":"/root/reply_ok"}` with no thread id. The sub-agent's `session_meta` carries that path as `agent_path`, at the top level and in `thread_spawn`. The reader matched thread ids only, so this sub-agent's rows had no parent call until the path match was added. The spawner got the result as an `agent_message` item (`author`, `recipient`, a `FINAL_ANSWER` payload), not a `<subagent_notification>` user message. `cache_write_input_tokens` was non-zero and counted inside `input_tokens`: the first response reported 14,169 input, 0 cached and 14,166 written. The run cost about 57,000 input tokens.

**Built from documentation, not yet run against a signed-in Codex:**

- The effort override on the title and answer runs.
- Live effort and `reportedByAgent` in the live usage.
- `transcriptUsage`, `transcriptToolCounts`, `transcriptToolResultTokens` and `scopesTranscriptReadsByTime`.
- The `custom_tool_call`, `local_shell_call` and `web_search_call` entries in the transcript.
- `fileChangeTools` for `apply_patch`.

`tests/fixtures/codex-0.163.0-rollout-shape.jsonl` is replayed through the usage, tool count, transcript and live readers. Every value in it is invented, so it pins the record shape, not what a real turn writes. Its keys come from local rollouts: `session_meta`, `turn_context`, `token_usage_record`, `function_call` and `token_count` from codex-cli 0.163.0. No local 0.163.0 rollout holds a `custom_tool_call` or a `web_search_call`, so those keys come from 0.141.0 rollouts, and `models.rs` at rust-v0.163.0 still lists the fields the readers use. `local_shell_call` is not in the fixture: none of the local rollouts holds one, so it stays shaped from `models.rs` alone. A capture from a signed-in turn can replace the fixture.

**Supported by the docs, waiting on a live probe:**

- **`proveConversationGone`.** The resume miss is read after the fact (above), so a deleted rollout could also start fresh from a recap before the spawn, as Claude's does. But Codex documents no retention sweep, and the part the 0.158+ SQLite thread index (`thread_history_1.sqlite`) plays in a resume is not settled.
- **A sub-agent's conversation in the viewer.** Its usage is read ([Sub-agents](#sub-agents)). Its rollout is not shown in the Conversation viewer, and the id capture skips it.
- **The answer run's search and usage** (`turn.completed`, `exec_events.rs`), and a warm `openAnswerSession` over app-server.
- **`hungTurn` and a paste verifier.** Codex documents neither.
- **Checks on the builds above:**
  - that `codex exec resume` honors `sandbox_mode`, and takes the PTY's folder as its working folder under WSL;
  - that a resumed session's `token_usage_record` lines carry a `session_id` equal to their `thread_id`, as a fresh session's do on 0.171.0. If not, the live filter skips every record and the context bar stops moving.

**Not supported by the CLI:**

- **A plan-mode launch, plan exit and plan auto-approval.** No flag or config key starts Plan mode; only `/plan` does (`config.schema.json` has `plan_mode_reasoning_effort` and no mode key). The `plan` permission mode stays a read-only sandbox.
- **Cost telemetry.** The rollout has no USD figure.

**Supported, not built, by decision:**

- **`supportsReadOnlyLaunch` and `supportsReadableDirectories`.** The contract asks for an agent with no tool that runs a shell command, and `--sandbox read-only` still runs shell commands, only without writes (it reads the whole disk, `has_full_disk_read_access`). A workflow's Codex agent therefore launches in its own mode and is asked by the prompt to leave files alone.

- **`parseTranscriptWindow`.** The format supports it, but the measured rollouts are at most 0.3 MB against the 16 MB tail cap, so the tail already indexes whole conversations.

`fileChangeTools` is built inside the adapter, with no contract change. `apply_patch` input is patch text with no path field, so the transcript parser records each call's input as `{ file_path, patch }`. Its `file_path` is the first file the patch's `*** Add File:`, `*** Update File:`, `*** Delete File:` or `*** Move to:` headers name (`codex-rs/core/assets/tools/apply_patch.lark` at rust-v0.163.0). It leads the JSON, because the chunker cuts each tool input at 200 characters. A patch touching several files is recorded under its first, and the Conversation viewer shows the patch inside that object.

## Limitations

- No cost data: the rollout carries tokens, not dollars.
- A session on an SSH host reports no sub-agent usage: only its own rollout is copied here.
- No merged settings file mechanism.
- A live model or effort change needs codex-cli 0.164.0 or later, and only a Command Terminal makes one. A task session restarts.
- No reader for a compressed rollout. Codex can compress a rollout 7 days cold to `.jsonl.zst` (`rollout/src/compression.rs` at rust-v0.163.0), and `rolloutFilePattern` matches `.jsonl` only, so such a conversation would read as absent here, in the viewer and in Earlier conversations. On 0.167.0 the feature (`local_thread_store_compression`) is under development and off. `scripts/probe-ssh-rig/transcript-clis.sh` prints it, so a rig run shows when it turns on.
