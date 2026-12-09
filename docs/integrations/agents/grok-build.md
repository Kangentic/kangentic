---
type: Reference
title: Grok Build
description: xAI's Grok Build, a Claude-compatible Rust TUI, with caller-owned -s and --resume ids, a per-cwd .grok/hooks/kangentic.json using an env events path, a config.toml MCP block of env references plus --allow MCPTool, trusted_folders.toml cascade and updates.jsonl telemetry.
tags: [agents, adapter, grok]
sources:
  - resource: src/main/agent/adapters/grok/grok-adapter.ts
  - resource: src/main/agent/adapters/grok/detector.ts
  - resource: src/main/agent/adapters/grok/command-builder.ts
  - resource: src/main/agent/adapters/grok/hook-manager.ts
  - resource: src/main/agent/adapters/grok/mcp-config.ts
  - resource: src/main/agent/adapters/grok/trust-manager.ts
  - resource: src/main/agent/adapters/grok/session-paths.ts
  - resource: src/main/agent/adapters/grok/accounts.ts
  - resource: src/main/agent/adapters/grok/session-history-parser.ts
  - resource: src/main/agent/adapters/grok/transcript-parser.ts
  - resource: src/main/agent/adapters/grok/stream-parser.ts
  - resource: src/main/agent/shared/tui-status-bar.ts
  - resource: src/main/agent/adapters/grok/command-injection-verifier.ts
---
# Grok Build

`src/main/agent/adapters/grok/`

xAI's terminal coding agent (repo: `xai-org/grok-build`, binary `grok`, a Rust alt-screen
TUI). Grok deliberately clones Claude Code's surface - Claude-compatible hooks, the same
`--session-id` / `--resume` split, the same `--permission-mode` vocabulary - which is what
makes this the second full-harness adapter after Claude. Every empirical claim below was
verified against grok 1.0.0 (3cd0d0cbce) on Windows and is re-checkable with
`node scripts/probe-grok.js` (headless checks spend a few tiny free-tier turns; add
`--skip-pty` to skip the interactive leg). There are two exceptions. The 2.x claims (the
agent-host layout, the status bar) were measured on grok 2.0.15 on a live SSH host. The behaviors
in [Built from documentation](#built-from-documentation) come from Grok's own docs and have not
been run against the CLI.

**Sessions (caller-owned ids).** `-s/--session-id <uuid>` names a NEW session only (reusing
an existing uuid errors with "Session ID ... is already in use"); `--resume <uuid>` resumes.
The 1.x store lives at `~/.grok/sessions/<encodeURIComponent(cwd)>/<sessionId>/` (the raw
absolute cwd, backslashes intact on Windows, URL-encoded byte-for-byte) with
`updates.jsonl` (append-only ACP `session/update` JSON-RPC log, the authoritative record),
`chat_history.jsonl` (raw model messages), and `summary.json` (metadata). Grok 2.x unified
(Cursor agent-host, measured on grok 2.0.15) keeps the conversation at
`~/.grok/agent-host/projects/<slug>/agent-transcripts/<id>/<id>.jsonl` in Cursor's
`{ role, message }` JSONL, and session totals in
`~/.grok/agent-host/sessions/<id>/usage.json` (rewritten in place). The slug is Cursor's:
non-alphanumeric to `-`, runs collapse, end dashes drop. Readers prefer the 2.x file when
it is on disk, else 1.x `chat_history.jsonl`. `GROK_HOME` overrides `~/.grok`. Because the
id is caller-owned, `locate` is a deterministic path build plus an existence poll, with a
sessions-root scan fallback keyed on the uuid for encoding mismatches on 1.x
`updates.jsonl`. The command builder deliberately emits NO `--cwd`: grok keys the store by
process cwd, and a normalized `--cwd` value could key it under a different encoding than
`session-paths.ts` computes.

**Hooks (the activity pipeline).** Grok fires the full Claude-compatible hook set -
including in headless mode - with camelCase payloads (`toolName`, `toolUseId`, `toolInput`,
`toolResult`, `reason`, `stopHookActive`). `Stop` fires only for the main agent (subagents
fire `SubagentStop` in the subagent), so Claude's subagent-depth gating is unnecessary. That
was measured on 1.0.0. The docs-built entries below still skip a payload that carries
`subagentType`, because 10-hooks.md says a subagent's payload carries it.
Grok has no per-session settings flag, so the hook file is per-cwd:
`<cwd>/.grok/hooks/kangentic.json`, a wholly-Kangentic-owned file (grok merges every
`*.json` in that directory, so user hook files are never read, merged, or swept). The
per-session events path rides the spawn environment instead of the file: hook commands name
`env:KANGENTIC_EVENTS_PATH`, which `event-bridge.js` resolves from its own process env at
run time - hook processes inherit the grok process env (probe-verified). One static file is
therefore correct for concurrent sessions in one cwd, and a session without the variable
(the user's own manual `grok` run there) makes the bridge a silent no-op. Hooks load from
the project root grok discovers by walking up to the first `.git`; every Kangentic spawn cwd
is a git root, so writing at cwd is writing at the root. On Windows grok runs each hook with
`pwsh -NoProfile -NonInteractive -Command`, and it replaces `$NAME` in the command first, so the
bridge path is quoted for that (see [Paths in hook commands](claude-code.md#paths-in-hook-commands)). Runtime is
`ActivityDetection.hooksAndPty()`: untrusted folders skip project hooks silently
(fail-open), and the PTY silence timer carries activity until trust lands. No `detectIdle`
regex - grok's `❯` prompt stays visible during active work, the same always-visible-prompt
trap as Codex's `›`.

**Telemetry (`updates.jsonl` tail, no statusline).** Grok has no statusline, so
`parseStatus` is null. On 1.x, usage comes from `runtime.sessionHistory` tailing
`updates.jsonl`. On 2.x unified, and on an SSH host where that reader stays off,
occupancy and the live model come from the agent-host TUI through
`streamOutput` / `usageFromOutput`. The header paints `17k / 256k`. The
footer paints `Grok 4.6 (high) · always-approve`. Cursor's `Grok 4.6 · 7.8%`
is a fallback. The model name is read with the walk Cursor's bar uses
(`readTuiModelName` in `agent/shared/tui-status-bar.ts`), with the effort word
dropped. The parser runs on 1.x sessions as well, which paint no such bar, so a
model name counts only when it is a Grok model (a name that starts with `Grok`,
or one the models cache lists), and a bare percent counts only beside one: a
`Coverage · 85%` line in the agent's answer sets nothing. A fraction needs no
name, since a window under 32k is read as conversation text. That parser emits
no events (hooks own those). `streamOutput.suppressesPtyFallback` is false so a
TUI paint does not turn off the PTY tracker Grok needs when project hooks have
not loaded.
Three measured semantics are load-bearing: `params._meta.totalTokens` on streaming/tool
updates is the RUNNING context total (the ContextBar occupancy number);
`turn_completed.usage` is CUMULATIVE across the session (observed `numTurns: 8`,
`inputTokens: 541k` - using it for occupancy is the Codex `total_token_usage` trap; it feeds
`transcriptUsage` instead); and `costUsdTicks` is 1e-10 USD (pinned by a headless json run
reporting `total_cost_usd` and `total_cost_usd_ticks` side by side, re-checked by the
probe). Context window sizes and model display names come from `~/.grok/models_cache.json`.
The parser emits NO tool events - hooks own those, and a second emitter would double-count
ToolStart/ToolEnd pairs - only usage plus idempotent activity hints (`turn_completed` ->
Idle, chunks -> Thinking, non-terminal `retry_state` -> Thinking) as a hook backstop.

**Questions and approvals (GitHub #452).** Grok's hooks have no permission event. The waits
come from three hook entries built from Grok's docs (see
[Built from documentation](#built-from-documentation)): a `Notification` whose
`notificationType` is `permission_prompt` is an approval wait, and the starts of
`ask_user_question` and `exit_plan_mode` are a question wait and an approval wait. Grok's own
`events.jsonl` beside `updates.jsonl` is not used. In the stub-API probes on 1.0.0, Grok wrote
`permission_requested` there for every permission check, automatic allows included, each
resolved in the same millisecond with `decision: "allow"` and `wait_ms: 0`, so the line cannot
tell a prompt on screen from an automatic allow until it resolves. The docs say
`permission_prompt` "fires only when a permission UI is actually waiting". xAI's API refuses
1.0.0 with `426` ("update to version 1.0.13 or later"), so no turn has reached a prompt in a
capture.

**Kangentic MCP.** Project-scoped `<cwd>/.grok/config.toml` carries a sentinel-delimited
`[mcp_servers.kangentic]` block whose every value is an env reference
(`url = "${KANGENTIC_MCP_URL}"`, token header `${KANGENTIC_MCP_TOKEN}`); grok's documented
`${VAR}` expansion resolves them at load time. The block is fully static - the per-session
URL (which carries the caller-session id) and per-launch token ride `buildEnv` - so
concurrent sessions in one cwd each expand their own environment, no secret ever reaches
disk or argv, and removal (held per session, shared with the hooks file) is a surgical strip of
the sentinel block that never reserializes the user's TOML. The builder also passes
`--allow "MCPTool(kangentic__*)"` (grok's native permission-rules mechanism,
session-scoped, deny still wins) so a board-driven session never stalls on the interactive
approval prompt for Kangentic's own tools - verified live without it,
`kangentic__kangentic_get_current_task` sat on the approval dialog with nobody there to
answer. This is Claude's `mcp__kangentic` allow-rule injection, in grok's dialect.

Both runtime files are hidden from git for the untracked case: the builder seeds
`.grok/hooks/kangentic.json` (unconditionally - the filename is wholly Kangentic-owned),
`.grok/config.toml` (only when Kangentic creates the file; a pre-existing user config keeps
its git visibility), and `.kangentic/` into `.git/info/exclude` via the shared
`git-exclude.ts` mechanism (see [Antigravity](antigravity.md)). Neither file carries a secret, so
this is purely untracked-noise control for the Changes pane and `git add -A`.

**Trust.** Folder trust (`~/.grok/trusted_folders.toml`, entries
`[folders.'<path>'] / trusted = true / decided_at = <unix>`) gates project hooks and
project MCP together, and CASCADES to subdirectories - verified live: a Kangentic worktree
under a trusted project root reports `projectTrusted: true` with only the root in the store.
`ensureTrust` therefore pre-approves ONLY a Kangentic worktree with no covering decision
(one entry per task, dropped by `onWorktreeRemoved` - the Codex dead-entries lesson), never
overrules an explicit ancestor deny, and never auto-trusts a plain project root: an
undecided root runs untrusted (PTY fallback carries activity) until the user's own first
interactive grok session decides it once, which then cascades to every future worktree.

**Verification tier: confirm-only.** `chat_history.jsonl` flushes the typed user turn on
SUBMIT (measured 313ms and 32ms across two runs, against a ~2s turn), so a
`command-injection` verifier is wired against it (genuine turns have no `synthetic_reason`
and wrap the text in `<user_query>` tags, which the extractor strips). On 2.x it reads the
agent-host JSONL instead, unwrapping the `<timestamp>` and `<user_query>` tags with Cursor's
rules. The flush timing above is measured on 1.x only. Neither format has a JSON timestamp field to bound the match window, and the resolver
has never been proven in-app, so
`canEscalateOnVerificationFailure` is false. `canVerifySlashSubmission` is false (slash
input runs in the TUI palette and never becomes a chat_history turn - the Codex verdict). That
flag governs a task's auto_commands only. A task session that changes model or effort
restarts with `--model` / `--reasoning-effort`, and the Command Terminal's live swap types
Grok's own `/model` and `/effort` unverified (see
[Built from documentation](#built-from-documentation)).

**Other capabilities.** `parseTranscript`, `parseTranscriptWindow` and `readTranscriptPage` read
the file `locateSessionHistoryFile` names: the 2.x agent-host JSONL when it is on disk, else
`chat_history.jsonl`. So the index, the archive and the message trail walk the whole
conversation and offset the right file. A window counts the lines before it, so its uuids
match the tail's. The 1.x file holds `system`/`user`/`assistant`/`reasoning`/`tool_result`
records (assistant tool calls in `tool_calls[]` with JSON-string `arguments`; no timestamps,
so entries get a parse-time stamp and synthesized uuids). A 2.x line is parsed with Cursor's
helpers: a user turn takes its `<timestamp>` clock at minute precision and the assistant
lines after it carry that clock, and a window or page that opens mid-turn reads the clock from
before its first line, as Cursor's does. `transcriptUsage` reads `updates.jsonl`, or 2.x
`usage.json` when the 1.x ledger is missing, names no finished turn or was read only in part; `transcriptToolCounts` reads `updates.jsonl` only
(Claude-parity lifetime rollup). `summarize` runs the plain-output print mode
(`--output-format plain -p`) with the answer run's deny rules (see the [Auto-Name](auto-name.md) table). It names
its session with `-s <uuid>` and removes that session's folder from `~/.grok/sessions`
afterwards (built from documentation). `probeAuth` runs `grok models` and checks for "not
authenticated" - note grok currently serves a free tier without login, so false means "not
signed in", not "unusable"; a subscription-less account that hits a limit gets an explicit
403 rendered as a failed turn in the TUI, not a hang. Auth is browser OAuth through the PTY
(`grok login`, device-code fallback `--device-auth`, `XAI_API_KEY` env for CI).

**Detector.** `binaryName: 'grok'` with NO `agent` alias - grok's installer also publishes
a generic `agent` shim that collides with Cursor's (see the collision guard in [Cursor CLI](cursor-cli.md#cli-detection)), and
`parseVersion` requires the `grok ` banner prefix so a foreign binary answering on a shared
name is rejected. `tests/unit/cursor-grok-binary-collision.test.ts` pins both directions.

## Built from documentation

The CLI here is 1.0.0, which xAI's API refuses, so these behaviors were built from Grok's docs
and have not been run against a Grok. Two doc sources: the user guide each install ships in
`~/.grok/docs/user-guide/` (1.0.0 here), and the same guide on `main` of
[xai-org/grok-build](https://github.com/xai-org/grok-build/tree/main/crates/codegen/xai-grok-pager/docs/user-guide),
a mirror with no tags whose newest changelog entry is 1.0.45 (2026-09-29). The hook fixtures
for these behaviors are named `tests/fixtures/grok-hooks/grok-docs-1.0.45-*`, apart from the
`grok-1.0.0-*` captures.

| Behavior | Hook or member | Source |
|---|---|---|
| A turn that ends without completing (an interrupt, a declined prompt, `--max-turns`) is an `interrupted` event. A subagent's cancel carries `subagentType` and is logged instead. | `StopCancelled` | 10-hooks.md on main; the hook arrived in 1.0.4. An older CLI ignores the key: "Grok skips unrecognized event names" (10-hooks.md, 1.0.0). |
| A permission UI on screen is an approval wait. | `Notification`, `notificationType: "permission_prompt"` | 10-hooks.md on main: "fires only when a permission UI is actually waiting" |
| A settled session sends an idle hint. | `Notification`, `notificationType: "idle_prompt"` | 10-hooks.md on main: fires after any turn end, about a minute after the session settles |
| A question is a question wait, ended by the tool's own end. | `PreToolUse` on `ask_user_question` | 19-plan-mode.md, 1.0.0 |
| The plan approval view is an approval wait. | `PreToolUse` on `exit_plan_mode` | 19-plan-mode.md, 1.0.0 |
| Plan mode at each prompt and turn end (`SessionEvent.planMode`). A subagent's payload is skipped. | `UserPromptSubmit` and `Stop`, from `permissionMode` | 10-hooks.md, 1.0.0: every payload carries `permissionMode` (`default`, `auto`, `plan` or `bypassPermissions`) |
| The Command Terminal's live swap types `/model <id>` then `/effort <level>`. `/model` gets the id alone, since the arguments after it changed by 1.0.45, and a value is typed only when it is one plain token, so a space or line break can never become extra arguments or a second command. | `getInjectionSequence` | 04-slash-commands.md, 1.0.0 |
| A title run names its session and removes its folder afterwards. | `summarize` (`-s <uuid>`) | 17-sessions.md, 1.0.0: headless `-s` creates a new session with that UUID |
| The subagent tool is `spawn_subagent`. | `subagentSpawnToolName` | 01-getting-started.md and 16-subagents.md, 1.0.0 |

`modelDisplayName` names a learned model id from `~/.grok/models_cache.json`, the cache
discovery already reads, and answers null for an id the cache does not name. A model name read off
the 2.x status bar is stored as that cache's id, or as the painted name when the cache lists no
match (`grokModelIdFromDisplayName`).

Still needs a run against a current Grok:

- **Plan exit.** `exit_plan_mode` is not reported as the plan exit that moves a card to its
  After Plan Mode column. The docs leave its result for an approved, a revised and a quit plan
  unstated, and quitting also turns plan mode off. 22-permissions-and-safety.md says
  `--permission-mode plan` is "Accepted for compatibility". Whether it starts plan mode needs
  the same probe.
- **Background command hint.** Measured negative on 1.0.0. The changelog adds PostToolUse
  `additionalContext` in 1.0.13 and 1.0.14.
- **Resume failure text.** "Session does not exist" appears only in Grok's source, and
  `describeStartupFailure` needs wording seen on a real card.
- **Read-only launch.** `--sandbox read-only` with the answer run's deny rules.
- **Other members.** `hungTurn`, `consoleCloseIsGraceful`, escalation of the command-injection
  verifier, subagent ids on SubagentStart and SubagentStop (`subagentId`, in source only), the
  file-changing tools (`search_replace` in the docs, `edit_file` in captures), and subagent
  usage (`subagents/meta.json`, undocumented).

Not supported by the CLI, so not built:

- **The status line (1.0.6).** It reports a session id, transcript path, effort and context,
  but only the user's own config can set it, never a repo's `.grok/config.toml`. Writing it
  would replace the user's own status line.
- **Rate limits.** No quota telemetry is documented.
- **Plan and tool approval from a hook.** An `allow` "does not auto-approve a call the user
  would otherwise be asked about", and there is no PermissionRequest hook.
- **Readable directories.** There is no `--add-dir`.
- **Image paste from a path.** Since 1.0.42, a bracketed paste does not attach images.
- **A warm answer session.** Headless mode reads no stdin turns. The warm mode is ACP JSON-RPC
  (`grok agent stdio`).
- **Transcript time scoping.** `chat_history.jsonl` (1.x) has no timestamps. 2.x keeps its clock
  in the user line's `<timestamp>` text, which the parser reads, but it has no field a time-scoped
  page read can probe.

Considered and not built:

- **Proving a conversation gone (`proveConversationGone`).** A missing local session is no
  proof: Grok's `--resume` also restores remote sessions (`--restore-code` in `grok --help`, and
  "not found locally, restoring conversation from remote" in its source), so a fresh start from
  a recap could replace a conversation Grok would have restored. The alternative was to read
  the hook payload's camelCase `transcriptPath` in the resume guard and prove the local folder
  gone.
- **Following `/new` mid-session.** The SessionStart `source` a `/new` reports is undocumented,
  and `/fork` starts a peer session from the same process, so a SessionStart with a new id does
  not prove the terminal's conversation moved. The alternative was a hook-driven id switch in
  `SessionTelemetry` for adapters with no status-file id.
- **A warm answer session over ACP.** Grok's only warm mode is ACP JSON-RPC
  (`grok agent stdio`, 15-agent-mode.md), and a client for it could not be run here. The
  alternative was an ACP transport beside `stdin-json-session.ts`.

## Command Building

`src/main/agent/adapters/grok/command-builder.ts`

```
grok [-s <uuid> | --resume <uuid>] --permission-mode <mode> [--allow "MCPTool(kangentic__*)"]
     [--model <slug>] [--reasoning-effort <effort>]
     [-- "<prompt>" | -p "<prompt>" --output-format plain]
```

- `-s <uuid>` names a NEW session and `--resume <uuid>` resumes an existing one; the builder emits exactly one of the two, never both.
- `--permission-mode` is always emitted (see below).
- `--allow "MCPTool(kangentic__*)"` rides along only when the Kangentic MCP server is attached, so a board-driven session never stalls on grok's interactive approval prompt for Kangentic's own tools. An explicit user deny still wins.
- Model and effort overrides pass straight through as `--model <slug>` and `--reasoning-effort <effort>` when set.
- The interactive prompt is delivered after `--` (end-of-options), so prompt text starting with a dash can never be parsed as a CLI option regardless of shell quoting. Non-interactive spawns (`nonInteractive` transition actions) use `-p "<prompt>" --output-format plain` instead, which prints one turn and exits. A resume passes no prompt. `grok [PROMPT]` is "Initial prompt for the interactive session", but neither `grok --help` nor its docs say it runs on a `--resume`, so the adapter declares `resumePromptDelivery: 'typed'` and Kangentic types a resume's message in once Grok is ready (see [How the resume prompt arrives](../../architecture/sessions/resume.md#how-the-resume-prompt-arrives)).

## Accounts

**Built, not enabled.** Grok has no card in Settings > Accounts yet. Its account support was measured as far as the installed 1.0.0 allows, which xAI's API refuses turns from, so no session was run and the adapter does not declare it. What follows describes it as built ([accounts](../accounts.md), Per agent).

A Grok account is a login file (task #1057, [accounts](../accounts.md), `accounts.ts`). `GROK_AUTH_PATH` names the `auth.json` a run reads and writes, and `GROK_HOME` does not move, so sessions, config, trust and caches stay in the user's home and nothing is linked. The account folder holds only `auth.json`, its lock, and a `.corrupt` copy if Grok sets one aside. Add account runs `grok login` with the variable set. Who is signed in is read from the file's `email` field. Never copy an `auth.json` between accounts: its refresh token is single use.

An account's sessions run standalone (`--no-leader`, a top-level flag the TUI takes). A leader process is one per home and reloads that home's `auth.json`, which would put every account on the user's own login. Leader mode is off unless the user's `[cli] use_leader` or xAI's remote setting turns it on.

Measured on 1.0.0 with `grok models`: with `GROK_AUTH_PATH` at a missing file and the real home, Grok was not authenticated and the real login did not change; with an empty `GROK_HOME` and the variable at the real login, it was logged in. From xAI's source at 1.0.45, one resolver feeds the TUI, headless runs, `grok login`, `grok logout` and the token refresh. The variable is undocumented: its one public mention is the 1.0.19 changelog. Not run: `grok login` writing the file, and two accounts at once.

Shared by the home whatever the account: `models_cache.json` (the account that wrote last decides it, and before 1.0.25 it is not scoped to an account at all), and a team's managed configuration, which applies to every session in the home. With `XAI_API_KEY` set, an account whose login is gone runs on the key. Usage with no session comes from Grok's billing answer (`_x.ai/billing` over `grok agent --no-leader stdio`, about half a second on 1.0.0, no turn and no session folder): `config.creditUsagePercent` and the period's `end`. xAI leaves a zero out, so a missing percent reads 0, which is what the one account measured answered. A Grok session whose turn fails with a limit on an account that then reads full continues on the next account. The percent on a used account and a resume under another account have not been seen; both are reported to error reporting when they go wrong.

## WSL

A Grok installed in a WSL distro runs there (`supportsWslCli`) when its CLI path names it (`\\wsl.localhost\<distro>\...`). The session starts Grok's Linux path in a `wsl -d <distro>` shell, and the PTY's cwd reaches it as its `/mnt` path, which is what keys its session store. Both per-folder files stay static. `.grok/hooks/kangentic.json` calls the folder's copy of the WSL hook transport's script, `<cwd>/.kangentic/grok-wsl-hook.sh`, with the same events and directives, since a distro may have no node. The copy finds the session's own folder through `KANGENTIC_WSL_HOOK_DIR`, which Grok's hooks inherit as they inherit `KANGENTIC_EVENTS_PATH`, and the session no longer passes that Windows events path. On mirrored networking the `.grok/config.toml` block is the URL one. On NAT networking it is the transport's stdio bridge: `command = "sh"`, `args` naming `${KANGENTIC_MCP_BRIDGE_SCRIPT}`, `mcp` and `${KANGENTIC_MCP_URL}`, and the token in `env` as `${KANGENTIC_MCP_TOKEN}`. Grok's MCP docs say it expands those references in `command`, `args` and `env` as in `url`.

The session store, the trust store and the models cache are the distro's (its own `GROK_HOME`, else the distro's `~/.grok`). The store is keyed by `encodeURIComponent` of the `/mnt` cwd, and trust by the `/mnt` path with Linux case, nothing resolved. A removed worktree's trust entry goes from the distro's store while the distro runs. The trust check a workflow agent makes before it starts (`kangenticMcpBlockedReason`) reads the same store. The sign-in probe runs `grok models` in the distro. A Knowledge Graph answer starts in `<home>-wsl-<distro>` beside the shared answer home (`answerHomeForPlace`), trusted once in the distro's store, so its block never overwrites the one a Grok on this machine reads. `--help` and a title summary run through `wsl.exe`. Not yet run against a Grok installed in a distro.

## SSH

A Grok on a remote host over SSH (#913) runs as `grok`, found by the host's login `PATH` (`remoteCliName`; the detector's `~/.grok/bin/grok` fallback is for this computer), so it must be installed and signed in there. The 2.x transcript layout and status bar were measured on a live host. The rest of this section is checked only against a fake host in `tests/unit/grok-ssh-remote.test.ts`.

- **Synced files.** `remoteFiles()` declares the host's `~/.grok/trusted_folders.toml` (home) and the project's `.grok/config.toml`, `.grok/hooks/kangentic.json` and `.kangentic/grok-wsl-hook.sh` (project). The user's `config.toml` is edited surgically: the managed block is the stdio bridge, with `${KANGENTIC_MCP_BRIDGE_SCRIPT}`, `${KANGENTIC_MCP_URL}` and `${KANGENTIC_MCP_TOKEN}` filled from the session's environment (the script as its path on the host), so no token is in any file. The hooks file calls the script copy by its host path, and the session passes no events path of this computer. When the session releases, the block and the hooks file are removed on the host too, and a `config.toml` Kangentic created is deleted. The script copy stays. Files Kangentic creates are added to the host's `.git/info/exclude`.
- **Trust** follows the local policy: a task worktree gets its own entry in the host's `trusted_folders.toml`, a decided ancestor needs none, and a project folder is never trusted by Kangentic. A remote project has no task worktrees (every task works in the one project folder), so Kangentic adds no entry on a host and the folder is trusted only when the user answers Grok's prompt in the terminal or has run `grok` there. Grok skips project hooks and MCP in a folder the user has not trusted on the host, so a project folder you have not run `grok` in there once runs on the activity timer without Kangentic's tools. `GROK_HOME` is not honored on a host.
- **Transcript.** The id is caller-owned, so every file is named at spawn. `remoteTranscriptFiles()` names the 2.x `~/.grok/agent-host/projects/<slug>/agent-transcripts/<id>/<id>.jsonl` first, then 1.x `chat_history.jsonl` (the Conversation viewer, the index and the archive) and `updates.jsonl` (the token ledger) under `~/.grok/sessions/<cwd key>/<id>/`, in this computer's mirror of the host's home, keyed by the folder on the host ([SSH remote hosts](../../platforms/ssh-remote.md#transcripts)). `usage.json` is rewritten in place and is not copied. The live usage reader stays off for a host, and its locator answers at once instead of polling for a file that has not landed. Occupancy and the live model come from the 2.x status bar instead (`usageFromOutput`).
- **Unavailable over SSH.** `kangenticMcpBlockedReason` answers nothing for a host, since this computer's mirror of the trust file cannot prove a folder untrusted. A removed worktree's trust entry is not dropped from the host. A title summary and a Knowledge Graph answer do not run on a host.

## Permission Modes

`--permission-mode` accepts Kangentic's `PermissionMode` names verbatim (verified in
`grok --help`), so all six pass through 1:1. Internally grok normalizes `acceptEdits` and
`dontAsk` onto its own ladder (`default | auto | plan | bypassPermissions`), with `auto` as the
nearest neighbor, so the behavior these names select is grok's, not Claude's.

| Mode | CLI Flag |
|------|----------|
| `plan` | `--permission-mode plan` |
| `default` | `--permission-mode default` |
| `acceptEdits` | `--permission-mode acceptEdits` |
| `auto` | `--permission-mode auto` |
| `dontAsk` | `--permission-mode dontAsk` |
| `bypassPermissions` | `--permission-mode bypassPermissions` |

`defaultPermission` is `acceptEdits`.
