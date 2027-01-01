---
type: Reference
title: Agent adapter interface
description: The AgentAdapter methods and required properties, the sixteen-agent matrix of resume flags and MCP delivery, which agents may take their first prompt typed, agent resolution order, per-agent first-output and exit key sequences, session history file locations, the launch overlay lift, and the task_xml prompt template.
tags: [agents, adapters]
sources:
  - resource: src/main/agent/agent-adapter.ts
    title: AgentAdapter required members
  - resource: src/main/agent/agent-registry.ts
  - resource: src/main/transition-engine/agent-resolver.ts
  - resource: src/main/pty/lifecycle/agent-output-tracker.ts
    title: UNRUN_LINE_CEILING_MS
  - resource: src/main/agent/shared/prompt-xml.ts
    title: task_xml envelope
---
# Agent adapter interface

Kangentic supports sixteen AI coding agents: Claude Code, Codex CLI, Gemini CLI, Antigravity CLI, Qwen Code, Cursor CLI, GitHub Copilot CLI, OpenCode, Kilo CLI, Aider, Oz CLI (Warp), Kimi Code, Droid, Ollama, Grok Build, and Goose CLI. Each agent is wrapped behind a common `AgentAdapter` interface that handles CLI detection, command building, permission mapping, session lifecycle hooks, and cross-agent handoff. This concept covers the shared contract. Each agent's own details are in its concept in this folder, listed in the [index](index.md).

## Agent Adapter Interface

`src/main/agent/agent-adapter.ts`

Every agent implements the `AgentAdapter` interface. Each adapter lives in `src/main/agent/adapters/<name>/`. TUI agents also have a `transcript-cleanup.ts` file for handoff transcript processing (see [Per-Agent Transcript Cleanup](handoff.md#per-agent-transcript-cleanup)).

| Method | Purpose |
|--------|---------|
| `detect(overridePath?, options?)` | Locate the CLI binary and return path + version. With no options the answer comes from a live probe, kept in memory while the file is unchanged, which is what a spawn needs. On Windows it first waits for a CLI program that an update is replacing. `{ allowRemembered: true }` lets a probe be answered from what the same unchanged file said on an earlier launch, with no process started. The result is marked `remembered`, is for display only, and never fills the cache a command builder reads. See [Shells and paths](../../platforms/shells-and-paths.md) |
| `invalidateDetectionCache()` | Reset cached detection (e.g. after user changes CLI path) |
| `ensureTrust(workingDirectory, place?)` | Pre-approve a directory so the agent doesn't prompt for trust, plus any other pre-spawn global-config state the adapter needs (see [Global Config Writes](claude-code.md#global-config-writes-claudejson)). It is also the one step before a command build that can wait, so Gemini and Qwen ask git there whether the folder's settings file is tracked, for a session that is not on an SSH host (see [Gemini's Settings Merge](gemini-cli.md#settings-merge)), and Goose, Droid, Antigravity CLI and Kimi Code wait for the lookup of the `node` their MCP relay runs on. `place` is the spawn's WSL target when the CLI runs in a distro, whose config files are the distro's |
| `probeAuth?(cliPath)` | Optional. Check whether the agent is authenticated. Returns `true` (logged in), `false` (installed but not authenticated), or `null` (probe unavailable / I/O error). Only called by IPC after `detect()` reports `found: true`, with the path it found, which a project's own CLI path may name, so a probe that runs the CLI runs that one rather than the one on PATH. Must never throw. For a WSL path the probe reads or runs the distro's install, never this machine's. Currently implemented by Kimi (see [Kimi Code -> Authentication](kimi-code.md#authentication)), Grok (`grok models`, whose output says "not authenticated" from local state), and OpenCode (provider keys in `auth.json`, the distro's for a WSL path). |
| `buildCommand(options)` | Build the shell command string to spawn the agent. `options.agentPath` is what `detect()` returned, except that on Windows a `.cmd` / `.bat` head is swapped by the spawn chokepoint for the sibling shim the PTY shell can run before the builder sees it (`resolveShimLaunch`, see [npm .cmd shims under PowerShell and Git Bash](../../platforms/shells-and-paths.md#npm-cmd-shims-under-powershell-and-git-bash)); builders never inspect the extension |
| `interpolateTemplate(template, variables)` | Replace `{{key}}` placeholders in prompt templates |
| `runtime` (property) | `AdapterRuntimeStrategy` declaring activity detection + session ID capture (see [`AdapterRuntimeStrategy`](adapter-types.md#adapterruntimestrategy)) |
| `removeHooks(directory, sessionId?)` | Remove the per-directory config an adapter injected, on cleanup. `directory` is the cwd the session's command was built for (`ManagedSession.commandCwd`), not the PTY's start dir. `sessionId` is the session releasing its hold: adapters that write a file every session in a folder shares (Gemini, Qwen, Cursor, Droid, Antigravity, Grok, OpenCode's copy on a host over SSH, Codex) hold it per session in a `SharedFolderHolds` (`src/main/agent/shared/shared-folder-holds.ts`). OpenCode's local OpenCode 2 copy takes no hold and stays until project delete (OpenCode 2 unloads a plugin whose file is deleted under a running session); Goose holds its `.agents/plugins/kangentic-goose/` hook plugin the same way and strips it when the folder's last session releases, from the folder the hold was taken in. Keyed by session, never by task: a task's sessions overlap while a killed young session's PTY exits. No `sessionId` (project delete's sweep) strips the folder whoever holds it. The payload is not only hooks: Gemini also strips its `mcpServers.kangentic` entry (which carries the per-launch token), and Droid's hold guards `<cwd>/.factory/mcp.json` rather than a hooks file. |
| `detectFirstOutput(data)` | Detect the adapter's readiness escape, which times the boot geometry re-assert. A heuristic, not proof the agent is up, so it does not lift the launch overlay - see First-Output Detection below |
| `locateSessionHistoryFile(agentSessionId, cwd, place?, reportedPath?)` | Locate the agent's native session history file on disk, in the WSL distro's home when `place` names one. `reportedPath`, here and on every transcript method, is a path the agent itself reported for the conversation (a session row's `transcript_path`, a live session's usage `transcriptPath`). It may be stale or name another id, so an adapter that reads it checks both; adapters that find their files by id ignore it |

The optional members, methods included (`discoverCapabilities`, `getExitSequence`, `summarize`, `parseTranscript` and the rest), are tabulated with their signatures in [Optional adapter properties](optional-properties.md).

### Required Properties

| Property | Type | Purpose |
|----------|------|---------|
| `name` | `string` | Unique identifier (`'claude'`, `'codex'`, `'gemini'`, `'qwen'`, `'cursor'`, `'copilot'`, `'opencode'`, `'aider'`, `'warp'`, `'kimi'`, `'droid'`, `'ollama'`, `'grok'`, `'antigravity'`, `'goose'`, `'kilo'`) |
| `displayName` | `string` | Human-readable product name |
| `sessionType` | `SessionRecord['session_type']` | Value stored in the sessions DB table |
| `supportsCallerSessionId` | `boolean` | True when the CLI accepts a caller-supplied session ID via `--session-id` (Claude, Qwen, Copilot and Gemini, among others), or when the caller's id names the conversation some other way (Aider: the id names its chat history file, see [Aider](aider.md#chat-history-and-resume)). When false, Kangentic captures the agent's own ID via `runtime.sessionId` for `--resume`, or, for an adapter with `createSessionId` (Cursor's `create-chat`), asks the CLI for an ID before a fresh start. See `createSessionId` and `reportsLaunchSessionId` in [optional-properties.md](optional-properties.md). |
| `resumePromptDelivery` | `'command-line' \| 'typed' \| 'no-resume'` | How a message reaches the agent when it resumes a conversation: on the resume command, or typed in once the agent is ready. `no-resume` means the adapter never resumes, so every start is fresh and the message is its prompt or is typed after it. The Resume Prompt column below lists each agent's value (see [How the resume prompt arrives](../../architecture/sessions/resume.md#how-the-resume-prompt-arrives)) |
| `permissions` | `AgentPermissionEntry[]` | Supported permission modes with agent-specific labels |
| `defaultPermission` | `PermissionMode` | Recommended default permission mode |
| `runtime` | `AdapterRuntimeStrategy` | Activity detection + session ID capture (see [`AdapterRuntimeStrategy`](adapter-types.md#adapterruntimestrategy)) |

## Supported Agents

| Agent | Adapter | CLI Binary | Session Resume | Resume Prompt | Status/Events | Settings Merge | Kangentic MCP | Trust |
|-------|---------|-----------|----------------|---------------|---------------|----------------|---------------|-------|
| Claude Code | `claude-adapter.ts` | `claude` | `--resume <id>` | `command-line` | Yes (status.json + events.jsonl; transcript fallback for background sessions, see [Adapter Session History](session-history.md#claude)) | Yes (`--settings`) | `--mcp-config <sessionDir>/mcp.json` | Yes (`~/.claude.json`, or the one inside an inherited `CLAUDE_CONFIG_DIR`) |
| Codex CLI | `codex-adapter.ts` | `codex` | `resume <id>` | `command-line` | Yes (events.jsonl via `-c hooks.*` overrides, rollout for usage and background commands) | No | `-c mcp_servers.*` overrides + `buildEnv` token | Yes (`~/.codex/config.toml` `[projects]`) |
| Gemini CLI | `gemini-adapter.ts` | `gemini` | `--session-id <uuid>` (caller-owned, 0.41.0+) / `--resume <id>` | `command-line` | Yes (status.json + events.jsonl) | Yes (`.gemini/settings.json`) | `mcpServers` in `.gemini/settings.json` (`httpUrl`) with `${VAR}` env refs + `buildEnv` URL/token | Yes (`~/.gemini/trustedFolders.json`) |
| Qwen Code | `qwen-adapter.ts` | `qwen` | `--session-id <uuid>` (caller-owned) / `--resume <id>` | `command-line` | Yes (events.jsonl) | Yes (`.qwen/settings.json`) | `--mcp-config <sessionDir>/mcp.json` (`httpUrl`; `.qwen/settings.json` before 0.16) | Yes (`~/.qwen/trustedFolders.json`) |
| Cursor CLI | `cursor-adapter.ts` | `cursor-agent` (alias `agent`) | `--resume="<id>"` | `typed` | Partial (events.jsonl via `<cwd>/.cursor/hooks.json` on a session screen; stream-json on a print run; built from docs) | Yes (`.cursor/hooks.json` entries merged beside the user's) | `<cwd>/.cursor/mcp.json` with `${env:...}` url/token + `buildEnv` + `--approve-mcps` | No |
| GitHub Copilot CLI | `copilot-adapter.ts` | `copilot` | `--session-id <uuid>` (caller-owned; a resume brings `session-state/<id>` into its new config home) | `typed` | Partial (events.jsonl; the status line's input is undocumented, so its parser returns null) | Per-session `--config-dir` | `--additional-mcp-config @<path>` | No (no documented pre-trust; `--trust-folder` is prompt-mode only and conflicts with `--session-id`) |
| Aider | `aider-adapter.ts` | `aider` | `--chat-history-file <cwd>/.aider.chat.history.<id>.md --restore-chat-history` (caller-owned file name) | `command-line` | No (usage from the session's chat history markdown) | No | Not possible (CLI has no MCP client) | No |
| Oz CLI (Warp) | `warp-adapter.ts` | `oz` | No | `no-resume` | No | No | `--mcp <sessionDir>/mcp.json` | No |
| Kimi Code | `kimi-adapter.ts` | `kimi` | `--session <id>` (captured) | `typed` | Yes (`wire.jsonl`) | No | `<cwd>/.kimi-code/mcp.json` | No (`KIMI_CODE_TRUST_WORKSPACE=1` per process) |
| Droid | `droid-adapter.ts` | `droid` | `--resume <uuid>` | `command-line` | Yes (events.jsonl via a per-session `--settings` file) | Per-session `--settings` (hooks only) | `<cwd>/.factory/mcp.json` stdio relay + `buildEnv` URL/token | No |
| OpenCode | `opencode-adapter.ts` | `opencode` | Plugin/PTY-captured `ses_<id>` (auto-generated) | `typed` | Yes (plugin JSONL via `tool.execute.before/after`, `chat.message`, `experimental.session.compacting` and `event` `session.*` (child sessions as subagents), `question.asked` and `permission.asked`; the plugin also writes `status.json`) | No (`opencode.json` + `OPENCODE_CONFIG_CONTENT` env) | `OPENCODE_CONFIG_CONTENT` (local spawns only) | No (auth via `opencode auth login` -> `~/.local/share/opencode/auth.json`) |
| Kilo CLI | `kilo-adapter.ts` | `kilo` (alias `kilocode`) | `--session <ses_id>` (captured from the plugin or `kilo.db`; a remote one made on the server first) | `typed` | Yes (the OpenCode activity plugin, named in `KILO_CONFIG_CONTENT`) | No | `KILO_CONFIG_CONTENT` plus an `agent.plan`/`agent.ask` allow rule (local spawns with the MCP server enabled only) | No (auth via `kilo auth login` -> `<data>/kilo/auth.json`) |
| Ollama | `ollama-adapter.ts` | `ollama` | No | `no-resume` | No | No | Not possible (CLI has no MCP client) | No |
| Grok Build | `grok-adapter.ts` | `grok` | `--session-id <uuid>` (caller-owned) / `--resume <id>` | `typed` | Yes (events.jsonl via Claude-compatible hooks; usage from `updates.jsonl` tail on 1.x, occupancy and model from the TUI status bar on 2.x) | No (wholly-owned `.grok/hooks/kangentic.json` + `.grok/config.toml` sentinel block) | `[mcp_servers.kangentic]` block in `<cwd>/.grok/config.toml` with `${VAR}` env refs + `buildEnv` URL/token | Yes (`~/.grok/trusted_folders.toml`, cascades from project root) |
| Antigravity CLI | `antigravity-adapter.ts` | `agy` | `--conversation <id>` | `command-line` | Yes (events.jsonl via `.agents/hooks.json`, plus status.json from a per-session status line when `--help` lists `--settings`) | Yes (`.agents/hooks.json`, named-hook merge; a per-session `--settings` file that carries the status line and the saved trust and guard keys) | Workspace plugin `.agents/plugins/kangentic/` (stdio relay + `buildEnv` URL/token, or `serverUrl` + token header with no `node`) | Yes (`trustedWorkspaces` in `~/.gemini/antigravity-cli/settings.json`) |
| Goose CLI | `goose-adapter.ts` | `goose` | `-r -n <name>` (caller-owned name) | `command-line` | Yes (events.jsonl via the `.agents/plugins/kangentic-goose/` hook plugin; usage from `sessions.db`; built from Goose's docs) | No (wholly-owned plugin folder) | `--with-extension` stdio relay + `buildEnv` URL/token | No |

The Resume Prompt column is `resumePromptDelivery`. A `command-line` agent's resume command
carries the message (a column's message, a plan continuation, a handoff pointer, held messages).
A `typed` agent's CLI takes a prompt on a new session, but its help and docs never say the prompt
runs on a resumed one, so Kangentic keeps the message off the command and types it in once the
agent is ready. A `no-resume` agent has no session id to resume by, so every start is fresh.
`tests/unit/resume-prompt-delivery-parity.test.ts` builds each adapter's real resume command with a
marked prompt and holds the value to what the builder does. It checks the optional
`freshPromptDelivery` the same way: every agent takes a fresh prompt on its command line except
Kimi Code, whose prompt is always typed.

### First prompt typed (`firstPromptMayBeTyped`)

An optional method, asked per launch with the options the command is built from, lets a task's
agent start while its new worktree runs its Post-Worktree Script, with the first prompt typed in
once the script exits ([Worktree creation](../../architecture/worktrees/worktree-creation.md#the-agent-starts-while-the-script-runs)).
It answers true only for a CLI whose fresh launch with no prompt is the same interactive session,
so a prompt typed or pasted into its input box is the same first message the command line would
carry, and whose input box is drawn in the alternate screen with any screen before it (an update
offer, a sign-in, a folder trust or MCP server approval) drawn outside it. That second condition
needs a run to check. The spawn adopts the early agent only once its TUI has entered the alternate
screen, and launches it as before otherwise, because a typed prompt's Enter would answer such a
screen. A launch that will not draw in the alternate screen at all answers false and is not
started early: Claude's does on its classic renderer (a `tui` choice of `default`, or the user's
own renderer variable, exported or in a settings file's `env` block, see
[The renderer](claude-code.md#the-renderer)). An agent without the capability starts after the
script, as before, unless the project turns `git.holdPromptForInitScript` off, which needs no
typing.

The same answer decides what happens to a fresh prompt too long for its command line, or whose whole
line is too much for a `.cmd` shim that cannot be read past. An agent that declares it gets the
prompt typed in. On any other the start is refused on the card, for the same reason, unless the line
is past the shim's budget only in bytes and holds nothing cmd would act on, which runs ([A prompt too long for its command line](../../architecture/sessions/spawn-flow.md#a-prompt-too-long-for-its-command-line)).
A column message that follows the column's first message is the exception: on an agent that cannot
type its first prompt, a message that would push the opening past the line is not refused. The
opening starts on the first message alone and the message is handed back (`SpawnOutcome.unsentPrompt`).

The same answer marks the session (`SpawnSessionInput.inputInAlternateScreen`), so a background
paste (a held message, a Send message row, the setup-failure note) waits until the TUI has entered
the alternate screen, the agent has taken a prompt, or the agent reported its start 5 s ago and
still draws outside the alternate screen (`SessionManager.awaitInputReady`). An agent
left on a boot screen otherwise reads as idle once the stale-thinking reclaim fires, 3 minutes in,
and the paste would answer the screen. The answer reads the environment Kangentic runs with, and
on macOS and Linux that is the login shell's `PATH` plus each folder adapter's home variable
(`homeEnvVars`) that the shell exports, which `adoptShellHomeVariables` sets at boot. So a home
variable set only in a shell profile reaches Claude's answer, and any other renderer variable set
only in a profile reaches Claude but not the answer. Such a launch draws classic and never enters the
alternate screen, which is why a prompt the agent has taken and a start it reported also end the
wait. The start counts because Claude runs its SessionStart hook at none of its boot screens
([measured](claude-code.md#the-bypass-warning)). The 5 s is for a fullscreen start, which may enter
the alternate screen just after the hook. The screen is read first, so a prompt that opens after the
start (`promptHoldingKeys`) still holds the paste.

`rendererChoiceSource` says where that answer was read (`environment`, `settings` or `default`), and a
Design agent start that stalls sends it as `renderer_from`
([Error reporting](../../telemetry/error-reporting.md)).

The verdicts for the other agents were measured on 2026-10-31 by launching each installed CLI with
no prompt in a fresh git repository on Windows (120 by 32 cells), watching for 14 s; no turn ran.

| Verdict | Agents | Why |
|---|---|---|
| Declared | Claude | Seen in a preview on 2.1.316: the promptless launch enters the alternate screen at its input box and the pasted task prompt is the first message. An unapproved project MCP server's approval screen comes first and outside the alternate screen, so the spawn relaunches that agent as before |
| Not declared | Gemini, Droid | The promptless launch never entered the alternate screen, so the spawn could never adopt it. Gemini drew its folder trust and Droid its sign-in on the main screen |
| Not declared yet | Kimi | Its first prompt is typed on every launch (`freshPromptDelivery`), but no one has measured what a promptless Kimi Code 2.x draws before its input box |
| Not declared | Codex, OpenCode, Copilot, Grok, Antigravity, Qwen | Each entered the alternate screen within 2.3 s and drew its boot screens inside it: Codex's sign-in, OpenCode's update offer, a selection menu over Copilot's input box, Grok's data-sharing opt-in, Antigravity's sign-in and folder trust. Qwen showed none in the run, but draws nothing before the alternate screen, so its recorded update and MCP approval screens are inside it too. Being in the alternate screen does not mean the input box is up |
| Not declared | Kilo | Measured on 7.8.40: the alternate screen at 1.0 to 2.5 s. It is OpenCode 1's TUI, whose update offer draws inside it |
| Not declared yet | Goose | Opens `goose session` with no prompt; not installed where the others were measured |
| Not declared | Aider | `--message` sends one message and exits; without it Aider is an interactive chat, a different run |
| Not declared | Cursor | With a prompt, only its `default`, `acceptEdits` and `plan` modes are interactive, and every other mode is a `stream-json` print run. With none, every mode opens its session screen, so the mode it runs in changes with the prompt. That promptless launch has not been measured |
| Not declared | Ollama | A prompt is one turn that exits; without one `ollama run` opens a REPL |
| Not declared | Oz (Warp) | `oz agent run` is a one-shot runner with no input box |

`tests/unit/first-prompt-typed-parity.test.ts` holds every registered adapter to this table and
builds each declared adapter's fresh command with no prompt.

The Kangentic MCP column, by `kangenticMcp`: Claude, Codex, Copilot, OpenCode, Kilo, Grok, Cursor,
Qwen, Gemini, Goose, Droid, Kimi, Antigravity and Oz are `'per-session'`. With no `node` on this computer, Kimi's
getter answers `'shared-folder'` ([Kimi Code](kimi-code.md#kangentic-mcp)), a Droid session is given a URL its
folder's other sessions share ([Droid](droid.md#mcp-setup)), and so is an Antigravity session
([Antigravity](antigravity.md#mcp)). Gemini moved to a fixed
`settings.json` entry whose URL and token are `${KANGENTIC_MCP_URL}` and `${KANGENTIC_MCP_TOKEN}`
(Grok's and Cursor's pattern) in task #859, measured on 0.64.0: an MCP request arrived on the path
the session environment named, and the token is no longer written to disk. Its hook commands carry
the events path the same way (`env:KANGENTIC_EVENTS_PATH`). Qwen moved to `--mcp-config` because its workspace MCP approval gate stopped every session
on a dialog (see [Qwen's MCP approval gate](qwen-code.md#kangentic-mcp-server-and-the-approval-gate)); that move also made it eligible as a Workflow
agent, which has not been run live. Cursor's interactive and print sessions use the same static
`${env:...}` entry its answer path measured; the interactive path has not been run live yet.
Goose's `streamable_http` extensions take `headers` with `${VAR}` (its source), but its CLI flag
takes only a URL and a timeout (`parse_streamable_http_extension`) and its config file is global to
every Goose run. So it gets a stdio relay through `--with-extension`, which reads the URL and token
from the environment Goose passes on ([Goose CLI](goose-cli.md#kangentics-mcp-tools)). Droid reads
one project file per folder, so its entry there is the same relay ([Droid](droid.md#mcp-setup)). The relay
(`kangenticMcpRelay`, `src/main/agent/shared/kangentic-mcp-server.ts`) is for any CLI that cannot be
given a header or a per-session config. Antigravity runs it from the workspace plugin every session
in the folder shares, except on a machine with no node, where that file still holds the last
session's URL ([Antigravity](antigravity.md#mcp)). It is per-session and still no workflow agent,
because its first turn has no MCP tools (`kangenticMcpMissesFirstTurn`).
Grok reads its project block only in a folder the user trusted in Grok, which Kangentic never
decides for them.

## Agent Resolution

`src/main/transition-engine/agent-resolver.ts`

When a task moves to a column, `resolveTargetAgent()` determines which agent to spawn:

1. **Task agent_override** (`task.agent_override`, set at task creation via the New Task dialog's Advanced section) - highest priority. When set, the agent is locked for the task's entire lifetime; column moves cannot change it.
2. **Column agent_override** (per-column setting)
3. **Project default_agent** (per-project setting)
4. **Global fallback** (`DEFAULT_AGENT` constant, currently `'claude'`)

`task.agent` is intentionally NOT in the resolution chain. It records which agent last ran on the task (for resume and handoff detection), but column and project settings are the authority for which agent should run. Including `task.agent` caused bugs where tasks that previously ran Claude would always resolve to Claude even when moved to a Codex column.

**Handoff detection:** When `task.agent` is set and differs from the resolved agent, a cross-agent handoff is triggered. See [Cross-agent handoff](handoff.md) for the full context transfer flow.

## First-Output Detection

Each adapter implements `detectFirstOutput(data)` to spot its first output. A match times the
boot geometry re-assert (see [Output streaming](../../architecture/sessions/output-streaming.md#width-self-heal-and-geometry-re-assert)'s "Post-boot geometry
re-assert"). It does not lift the launch overlay for an agent session; see "The launch overlay"
below for what does.

| Agent | Detection Strategy | Rationale |
|-------|-------------------|-----------|
| Claude Code | `\x1b[?25l` (cursor hide) | The pwsh and Windows PowerShell startup frames carry the same escape, so it times the geometry re-assert only, not agent liveness (see The launch overlay) |
| Codex CLI | `\x1b[?25l` (cursor hide) | Same TUI pattern as Claude |
| Gemini CLI | `\x1b[?25l` (cursor hide) | Same TUI pattern as Claude |
| Qwen Code | `\x1b[?25l` (cursor hide) | Same TUI pattern as Claude (inherited from gemini-cli fork) |
| GitHub Copilot CLI | `\x1b[?25l` (cursor hide) | Same TUI pattern as Claude |
| Cursor CLI | `data.length > 0` | Streams output immediately (no alternate screen buffer) |
| Aider | `data.length > 0` | Aider writes output immediately (no TUI alternate screen) |
| Oz CLI (Warp) | `data.length > 0` | `oz agent run` streams output, no alternate screen |
| Kimi Code | `\x1b[?25l` (cursor hide) | Full-screen TUI hides the cursor when it starts drawing (assumed; not yet checked against a real 2.x run) |
| Droid | `\x1b[?25l` (cursor hide) | Ink-based TUI, same pattern as Claude (verified empirically) |
| OpenCode | `\x1b[?25l` (cursor hide) | Full-screen TUI initializes alternate screen buffer with cursor hide on first frame |
| Kilo CLI | `\x1b[?25l` (cursor hide) | OpenCode 1's TUI; first output at 70 to 140 ms, the alternate screen at 1.0 to 2.5 s (measured on 7.8.40) |
| Ollama | `data.length > 0` | Ollama streams output immediately (no alternate screen buffer) |
| Grok Build | `\x1b[?25l` (cursor hide) | Rust alt-screen TUI; the cursor-hide arrives in the very first output chunk, before the alt-screen switch (verified via node-pty against grok 1.0.0) |
| Antigravity CLI | `data.length > 0` | First paint (logo + welcome banner) arrives as one plain-text burst well under a second after spawn (verified against agy 1.1.13) |
| Goose CLI | `data.length > 0` | Streams output immediately (no alternate screen buffer) |

**A detector match is never proof the agent is running.** A shell can emit the same escape
during its own startup: the startup frame of pwsh 7.6 and of Windows PowerShell carries
`\x1b[?25l`, so on PowerShell the latch trips on SHELL bytes tens of ms after spawn, seconds
before the agent process exists, and a `data.length > 0` detector trips on the first byte of
any shell. Anything needing "the agent is demonstrably driving the terminal" must key on the
stream's first alt-screen entry (`PtyBufferManager`'s `onAltScreenEnter`) or on the evidence
below. Misreading this latch as agent liveness is what made the task #573 spawn-race fix miss
its target on PowerShell, and what showed the PowerShell prompt for about three seconds before
Claude's TUI in a Command Terminal.

### The launch overlay

A terminal's launch overlay lifts when `SessionManager.markAgentReady` says the session's agent
is on screen. That is the `session:firstOutput` push and the renderer's `sessionFirstOutput`
map. It fires once, on the first of:

- **The agent's first text after the shell ran the spawn command.** Every agent spawn types the
  shell's own clear in front of the agent command (`buildSpawnClearPrelude`). Under Windows
  PowerShell 5.1, pwsh 7.6 and cmd, ConPTY renders that clear as line erases plus `\x1b[3J`,
  with no `\x1b[2J`. Git Bash, WSL and Linux's ncurses `clear` send `\x1b[H\x1b[2J\x1b[3J`, and a
  terminfo without the E3 capability sends the `\x1b[2J` alone. Windows 10's inbox ConPTY sends
  neither escape: it draws the clear as a blank repaint, `\x1b[K\r\n` on each row and then
  `\x1b[K\x1b[H`, which counts as the same clear. ConPTY's own startup clear is a
  `\x1b[2J` with nothing printable ahead of it. So the first visible text after the shell's clear,
  when printable text came before that clear, is the agent's, or the shell's error when the
  agent could not start. `AgentOutputTracker` in the pty host reports it as `agentOutput`. It
  needs nothing from the adapter, which is why it covers inline agents (Aider, Cursor, Ollama,
  Goose, Warp, Antigravity) as well as TUIs.
- **The first alt-screen entry.** No shell enters the alt buffer. A fullscreen Claude Code
  enters it before it prints anything, so this is usually what fires for Claude.
- **The agent's SessionStart hook.** For an agent with hooks, measured about 0.4 s after
  Claude's alt-screen entry.
- **A 15 s ceiling** (`AGENT_READY_CEILING_MS`), the backstop for a stream none of the above
  fits. One known case: a terminfo whose clear is `\x1b[H\x1b[J` (TERM=screen, so a dev build
  launched from GNU screen) sends neither erase the handoff test matches. That pair is left out on
  purpose: it is plain cursor-home plus erase-below, and no shell's redraws before the typed
  command runs were measured free of it. The pty host keeps scanning past it, to
  `UNRUN_LINE_CEILING_MS` (4 minutes), because the same `agentOutput` is how the launch report
  knows the shell ran the typed line, and a slow Windows PowerShell profile runs it after 15 s
  ([Agent absence sweep](../../architecture/sessions/agent-absence-sweep.md#a-board-launchs-start-bound)).

A session with no agent keeps its raw first output: its shell is the output. Usage is not
evidence either way. The spawn seeds it with the model name from `--model`
(`configuredModelFromCommand`), seconds before the agent draws.

The terminal under the overlay mounts at once and drops PTY output until the lift, then replays
the scrollback. Mounting early is what sizes the PTY: a cold spawn starts at 120x30, and the
mount's fit resizes it to the window before the agent's first frame. Measured in a /preview, a
Command Terminal went from spawn to Claude's TUI in 3.0 to 3.1 s under Windows PowerShell with
the terminal hidden, the same as with it showing the prompt, so no boot query waits on a reply
from the hidden terminal.

An adapter whose agent always shows it started, by a SessionStart hook at launch or its first alt-screen entry, declares `reportsAgentStart`. Claude Code and Droid do. A session of such an agent that the sweep retires with no sign it ran reports a launch that never started, pauses, and gets one retry, unless it waited out the whole 4 minutes ([Agent absence sweep](../../architecture/sessions/agent-absence-sweep.md#cadence-and-what-a-retirement-does)). The flag is read at spawn, so it has to hold for every way the adapter launches, print and resume included. Leave it unset for an agent that may run without showing either, or a hook that waits for the first prompt: its silence proves nothing.

## Exit Sequences

Graceful exit sequences written to the PTY before a force-kill, for every agent that is typed into. `SessionManager.suspend()` writes one for each such session; `kill()` writes one for a young one (inside the agent's boot window, see the `kill()` grace in [Shutdown](../../architecture/sessions/shutdown.md)); the quit path's `killAll()` writes one best-effort for each such session; the pty host writes one to an agent whose shell died on its own. An agent whose console close is its graceful exit (see below) gets no sequence on kill, suspend or quit. A step may be a pause (`{ delayMs }`), so keys the TUI must read apart never share a burst.

An adapter whose `consoleCloseIsGraceful(platform)` answers true is never typed into on that platform: kill, suspend and quit close its console at once, and its sequence serves only the dead-shell ask. Claude Code answers true on Windows, measured on 2.1.302 in every state a session can be in, and on Linux, where the close is node-pty's hangup, measured on 2.1.304 in the same states ([Agent absence sweep](../../architecture/sessions/agent-absence-sweep.md#how-claude-code-ends-on-windows-measured), the 2.1.302 table and the Linux table after it).

| Agent | Sequence | Notes |
|-------|----------|-------|
| Claude Code | `Esc`, 400 ms, `Ctrl+C`, `/exit` | Windows and Linux: console close or hangup instead, except for a dead Windows shell. Typed on macOS. Esc stops a running turn or declines a permission prompt, so Ctrl+C clears the input rather than interrupting a turn, which would put the prompt back with `/exit` appended and send it as a new turn |
| Codex CLI | `Ctrl+C`, 400 ms pause, `Ctrl+C` | The first exits an empty composer and only clears a draft, so the second finishes it. Measured on 0.171.0; no Enter, so nothing can submit or approve |
| Gemini CLI | `Ctrl+C`, `/quit` | Triggers clean shutdown |
| Qwen Code | `Ctrl+C`, `/quit` | Same TUI shutdown as Gemini (fork) |
| Cursor CLI | `Ctrl+C` | No graceful exit needed |
| GitHub Copilot CLI | `Ctrl+C`, `/exit` | Same TUI exit pattern as Claude |
| Aider | `Ctrl+C`, `/exit` | `/exit` lets Aider flush its chat history file before termination |
| Oz CLI (Warp) | `Ctrl+C` | No session resume mechanism |
| Kimi Code | `Esc`, 400 ms, `/exit` | Esc stops a running turn, and the docs' `/exit` quits. It skips Ctrl+C, whose first press on an idle prompt only arms a status-bar exit that any other key cancels. Built from the docs, not probed |
| Droid | `Ctrl+C`, `/quit` | Triggers clean shutdown of the Ink TUI |
| OpenCode | `Ctrl+C` | Verified 2026-04-28: PTY exits in ~1s. `/exit` and `/quit` are not recognized slash commands. |
| Kilo CLI | `Ctrl+C`, 800 ms, `Ctrl+C`, 300 ms, `Ctrl+C` | Measured on 7.8.40: one Ctrl+C at idle only arms the exit, two exit at idle and mid-turn, and an open permission prompt takes the first as its rejection, so the third is what exits there. Esc and `/exit` exit in no state. See [Kilo CLI](kilo-cli.md#exit) |
| Ollama | `Ctrl+C`, `/bye` | `/bye` exits the interactive REPL; harmless after a one-shot run has already exited |
| Grok Build | `Ctrl+C`, `/quit` | `/quit` exits cleanly (probe-verified exit 0) and prints the conversation dump that transcript cleanup anchors on |
| Antigravity CLI | `Ctrl+C`, `Ctrl+C` | First Ctrl+C prints "press ctrl+c again to exit" (or cancels a running turn); the second exits gracefully, printing the `agy --conversation=<uuid>` resume summary (the fromOutput capture source) and flushing `cache/last_conversations.json`. Measured on 1.1.13. The CLI reference now lists `/exit` (alias `/quit`), unmeasured, so the pair stays |
| Goose CLI | `Ctrl+C`, `/exit` | Goose's Ctrl+C is contextual: it clears the line if text is entered, interrupts the request if one is processing, and exits only when the line is already empty. A kill usually lands mid-turn, where Ctrl+C alone only interrupts, so the explicit `/exit` is what ends the session before the teardown grace expires |

A sequence that ends in Enter can answer an open permission prompt: Claude's old `\x03` + `/exit\r` approved the pending tool, because the Enter landed on the highlighted Yes. `scripts/probe-agent-dialog-exit.js` checks the other agents for that, by typing each one's sequence into its own shell-command prompt. Measured 2026-10-19 on Windows:

- Gemini CLI 0.64.0 and Copilot CLI 1.0.98 are safe. Ctrl+C cancelled the request and the tool never ran. The slash command that followed did not take, so the CLI kept running until the force-kill.
- Qwen Code, Kimi Code and Droid were not measured (not logged in on the probing machine), nor Grok 1.0.0 (the service refused the outdated version) or Aider, Goose and Ollama (not installed). Rerun the probe for one of them before changing its sequence.
- Codex, Cursor, OpenCode, Oz (Warp) and Antigravity send Ctrl+C only, with no Enter that could answer a prompt.

## Session History File Location

During cross-agent handoff, each adapter's `locateSessionHistoryFile()` finds the source agent's native session file:

| Agent | File Pattern | Method |
|-------|-------------|--------|
| Claude Code | `~/.claude/projects/<slug>/<sessionId>.jsonl`, where the slug is the folder the conversation STARTED in | The reported path, then the cwd's slug, then each parent folder's slug, then every project folder by id (`claude/transcript-locator.ts`, see [Session history](session-history.md#where-a-claude-transcript-is)). A resume from another folder keeps writing the file it started in |
| Codex CLI | `~/.codex/sessions/<YYYY>/<MM>/<DD>/rollout-<ts>-<uuid>.jsonl` | The whole date tree, newest day first, with no wait (`findCodexTranscriptFile`). The attach-time `runtime.sessionHistory.locate` polls the folders around today (UTC yesterday, today and tomorrow) for a rollout the CLI is about to write |
| Gemini CLI | `~/.gemini/tmp/<projectDir>/chats/session-<timestamp>-<first 8 characters of the session id>.json` **or** `.jsonl`, or the exact `session-<id>.json(l)` | Directory scan with polling, 10 attempts at 500 ms. For an SSH place, the mirrored copy of the host's file once it has arrived. Both extensions are live (Gemini cut over on 2026-04-28); an anchored `\.json$` matches nothing on a current install. A transcript read takes the reported path first, when the file is there and named for the id, because Gemini picks `<projectDir>` and the cwd only predicts it |
| Qwen Code | `<runtime>/projects/<sanitized-cwd>/chats/<sessionId>.jsonl`, where `<runtime>` is `QWEN_RUNTIME_DIR`, then `advanced.runtimeOutputDir`, then `QWEN_HOME`, else `~/.qwen` | Direct path construction (the session id is caller-owned via `--session-id`), polled up to 10 times at 500 ms. For an SSH place, the mirrored copy of the host's file once it has arrived. Despite being a gemini-cli fork, Qwen does NOT inherit Gemini's `tmp/<basename>/chats/session-<timestamp><shortId>.json` scheme |
| Cursor CLI | `~/.cursor/projects/<cwd-slug>/agent-transcripts/<id>/<id>.jsonl` | Direct path. The slug replaces every non-alphanumeric character with `-`, collapses runs, drops dashes at either end, and keeps the working directory's case. Returned only when the file exists, with a path the agent reported as the fallback for a conversation that kept writing elsewhere. View conversation reads it: skill and `cursor_commands` wrappers come off, then the `<user_query>` wrapper, and the `<timestamp>` tag is stamped onto the turn so Route tabs can place it, and a window that starts mid-turn reads back up to 256 KB for the nearest earlier user clock. `transcriptHasTimestamps` stays false. The command-injection verifier stays unwired ([Cursor](../../architecture/automations/command-injection-support-matrix.md#cursor-located-not-yet-verified)) |
| GitHub Copilot CLI | `<config home>/session-state/<sessionId>/events.jsonl` | The reported path, then the newest log in the project's Kangentic config homes (`.kangentic/sessions/*/copilot-config/`), then the user's Copilot home (`session-state.ts`). From GitHub's config directory reference, not yet run against a real CLI. `locateResumeHistoryFile` answers null, so a renamed worktree's saved cwd is always rewritten |
| Aider | `<cwd>/.aider.chat.history.<agentSessionId>.md` | Direct path in the working directory, returned only when the file exists. The session's own file, named by the caller-owned id Kangentic hands Aider through `--chat-history-file`; a session with no id (a Command Terminal) keeps Aider's shared `<cwd>/.aider.chat.history.md` |
| Oz CLI (Warp) | N/A | Returns null (no CLI-accessible session history) |
| Kimi Code | `~/.kimi-code/sessions/<workspaceId>/<sessionId>/agents/main/wire.jsonl` (or under `$KIMI_CODE_HOME`) | `session_index.jsonl` names each session's folder, so the id finds it and no folder name is computed. A single existence check (`locateKimiWireFile`). The 20 polls at 500 ms belong to the live reader, `KimiSessionHistoryParser.locate` |
| OpenCode | `~/.local/share/opencode/opencode.db` (SQLite `session` table, or `session_v2` for OpenCode 2) | Read-only WAL handle; returns the database path when the session id has a row in `session` or `session_v2`. Null for a remote target or a WSL place, whose database this process does not read. For an SSH place it returns the copy of the host's export, `<mirror>/.kangentic/transcripts/opencode/<id>.json`, once that has arrived |
| Kilo CLI | `<data>/kilo/kilo.db`, or `KILO_DB` (SQLite, OpenCode 1's `session` table) | The OpenCode 1 reader with Kilo's database path: the path when the session id has a row. Null for a remote target |
| Droid | `~/.factory/sessions/<cwd-slug>/<sessionId>.jsonl` | Direct path construction, polled up to 10 times at 500 ms because Droid creates the file after the spawn returns. For an SSH place, the mirrored copy of the host's file once it has arrived |
| Ollama | N/A | Returns null (no CLI-accessible session history) |
| Grok Build | `$GROK_HOME` (else `~/.grok`) `/agent-host/projects/<slug>/agent-transcripts/<sessionId>/<sessionId>.jsonl` when that 2.x file exists, else `/sessions/<encodeURIComponent(cwd)>/<sessionId>/chat_history.jsonl` | Deterministic path construction (session id is caller-owned via `-s`) plus a strict existence check, scoped to the given cwd (the `resume-cwd-migration` reachability gate depends on a cross-cwd match NOT counting). 2.x wins when both generations are on disk. It names the transcript `parseTranscriptWindow` walks, so the index, archive and message trail offset the right file. The attach-time `runtime.sessionHistory.locate` tails `updates.jsonl` for 1.x telemetry instead, and additionally polls ~60s and falls back to a sessions-root scan for encoding mismatches. Off for an SSH host. |
| Antigravity CLI | `~/.gemini/antigravity-cli/brain/<conversationId>/.system_generated/logs/transcript.jsonl` | Direct path computation from the conversation id, with a short existence poll (the transcript appears when the first turn starts). For an SSH place, the mirrored copy of the host's file once it has arrived |
| Goose CLI | `<data dir>/sessions/sessions.db` (SQLite, shared by every session) | Returns null for a local session: no file is this session's own. For an SSH place it returns `<mirror>/.kangentic/transcripts/goose/<id>.json` once the host's export has arrived. The transcript methods read the database by the caller-supplied `--name` instead, and resume rides on that name |

## Prompt Templates

A legacy `spawn_agent` automation row can carry a `promptTemplate` with `{{placeholder}}` variables. Every variable is documented once, in the transition engine's [Template Variables](../../architecture/automations/transition-engine.md#template-variables) section. The two families worth calling out for prompt authoring:

- `{{task_xml}}` is the preferred default: a `<task><title>...</title><description>...</description></task>` envelope (escaped).
- `{{title}}` / `{{description}}` remain for backward compatibility with custom prose templates.

Default template: `{{task_xml}}{{workflow_xml}}{{attachments}}` (`{{workflow_xml}}` is empty, and dropped, for a task outside a workflow)

The `<task>` envelope follows Anthropic + OpenAI guidance: wrap user-authored input in XML tags so the model has a clear data/instruction boundary. Non-XML-aware agents (Aider, Codex) treat the markup as harmless prose. Attachment `@-mention` paths stay outside the envelope so Claude Code / Gemini bare-token parsers reliably auto-inject them.

A typical prompt:

```
<task>
  <title>Fix auth bug</title>
  <description>Users can't login after password reset</description>
</task>
/path/to/screenshot.png
```

Shortcut commands use a separate set of template variables. See [Board config files](../../settings/board-config.md#shortcuts) for the full list.

## CWD Strategy

All agent CLIs are invoked with `cwd` set to:
- **Worktree path** if the task has a worktree
- **Project directory** otherwise

This ensures agents load project-level configuration (`.claude/`, `.gemini/`, `CLAUDE.md`, etc.) from the correct location.

## See Also

- [Cross-agent handoff](handoff.md) - Cross-agent context transfer: extraction, packaging, delivery
- [Activity Detection](../../architecture/activity/index.md) - Event processing, state derivation, subagent-aware transitions
- [Sessions](../../architecture/sessions/index.md) - Spawn flow, resume, crash recovery
- [Worktrees](../../architecture/worktrees/index.md) - Worktree creation, sparse-checkout, hook delivery
- [Settings](../../settings/index.md) - Permission modes
