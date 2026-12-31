---
type: Reference
title: Claude Code
description: Claude Code detection that skips dead npm shims, the merged --settings file with 18 event-bridge hooks and mcp__kangentic allow rules, how every CLI's hook command paths are quoted per shell, the locked single write to ~/.claude.json for trust and diffSidebarOpen, the removal of a deleted worktree's entry from it, the bypass warning and trust prompt a launch can stop at, the refusal of both bypass flags as root, and the one retry of a headless run on the stored login when Claude refuses an inherited API key.
tags: [agents, adapter, claude]
sources:
  - resource: src/main/agent/adapters/claude/claude-adapter.ts
  - resource: src/main/agent/adapters/claude/startup-failure.ts
  - resource: src/main/agent/adapters/claude/detector.ts
  - resource: src/main/agent/adapters/claude/command-builder.ts
  - resource: src/main/agent/adapters/claude/hook-manager.ts
  - resource: src/main/agent/adapters/claude/trust-manager.ts
  - resource: src/main/agent/adapters/claude/physical-path.ts
  - resource: src/main/agent/adapters/claude/repository-root.ts
  - resource: src/main/shared/path-containment.ts
  - resource: src/main/agent/adapters/claude/remote-trust.ts
  - resource: src/main/agent/adapters/claude/claude-json-lock.ts
  - resource: src/main/agent/adapters/claude/diff-panel.ts
  - resource: src/main/agent/adapters/claude/model-picker-probe.ts
  - resource: src/main/agent/adapters/claude/model-list-handshake.ts
  - resource: src/main/agent/adapters/claude/subscription-fallback.ts
  - resource: src/main/agent/adapters/claude/history-view.ts
  - resource: src/main/pty/history-view-report.ts
  - resource: src/main/agent/shared/hook-utils.ts
  - resource: src/main/agent/shared/npm-shim-target.ts
---
# Claude Code

## CLI Detection

`src/main/agent/adapters/claude/detector.ts`

On first use, `ClaudeDetector` locates the Claude CLI:

1. If `config.agent.cliPaths.claude` is set, probe that path and use it. A probe failure is
   reported as configured-but-broken rather than falling through, so an explicit override never
   silently resolves to a different binary
2. Otherwise, search `PATH` using the `which` package. Every match is walked in `which` order (on
   Windows the working directory first, then each `PATH` entry by `PATHEXT`), spending at most
   four version probes per name. An npm `.cmd` / `.bat` / `.ps1` shim whose target script is
   missing is skipped without a probe (`src/main/agent/shared/npm-shim-target.ts`) and does not
   spend the budget, so a stale shim in a project root cannot hide the real install
3. If no `PATH` match answered, probe the well-known fallback paths (`~/.claude/local/claude`,
   then the standard Unix install locations). This is the macOS Finder/Dock launch case, where
   Electron did not inherit the shell `PATH`
4. Cache the result for the app lifetime (`invalidateCache()` resets), and drop it when the file at
   that path changes on disk. Before each answer from the cache, detection checks the file against
   the one it found (`src/main/agent/shared/cli-identity.ts`). On Windows a start waits up to 15 s
   for a Claude an update is replacing ([Shells and paths](../../platforms/shells-and-paths.md)). A changed file is detected again
   live, and Claude drops the `--help` capabilities it kept for the path, because the native
   installer replaces itself in the background at the same path. A NOT FOUND that rests on a
   probe failure saying nothing about the install is returned but not kept, so the next detection
   probes again, and so is a NOT FOUND that a changed-file re-detection reaches. Two failures
   count: a `--version` that exits 0 having printed nothing, and a pty host that never answered
   the exec. A NOT FOUND from another tool's output, a missing file, or a non-zero exit is still
   cached

At a launch, the agent list and the account cards take an agent nothing has started from what its
file answered on an earlier launch, with no probe, as long as the file is unchanged. A first
launch, a replaced file and every spawn probe, and the lists show a spawn's answer from then on.
See
[Shells and paths](../../platforms/shells-and-paths.md).

Every probe runs `claude --version` with a 5s timeout, and a probe that times out is tried once
more with 15s. A candidate whose output does not parse as
this agent's version format is passed over and the search continues, so another vendor's binary
publishing the same name cannot be reported as Claude.

Returns `{ found: boolean, path: string | null, version: string | null }`.

## Command Building

`src/main/agent/adapters/claude/command-builder.ts`

### New Session

```
claude --settings <mergedSettingsPath> --session-id <uuid> -- "prompt text"
```

- `--session-id <uuid>` creates a new conversation with a known ID (enables resume later)
- `--` separates options from the prompt (prevents prompt content like `--flag` from being parsed as CLI options)
- Prompt has double quotes replaced with single quotes to avoid PowerShell quoting issues
- A column or task effort passes `--effort <level>`
- A read-only launch (a workflow's own agent) adds `--tools <read-only list>`, `--strict-mcp-config` and `--no-chrome`, so Kangentic's server is the only MCP server it reaches. Any other session leaves `--strict-mcp-config` off, which would block the user's own servers
- While Browser automation is on (`CommandOptions.browserAutomationEnabled`, which every `buildCommand` site sets), the builder adds `--append-system-prompt <BROWSER_POLICY_PROMPT>` and `--no-chrome` (task #977). The prompt says the Kangentic browser is the only browser for any page and any purpose, and `--no-chrome` turns off Claude in Chrome and its own system prompt section telling the agent to use it. Not `--append-system-prompt-file`: that flag is missing from `claude --help` with no recorded first version, and Claude exits on an unknown option (`error: unknown option`), so a CLI that predates it would fail every spawn. The text is one line with no double quote, backtick, `$`, `%` or `!`, so it crosses every host shell and an npm `.cmd` shim intact, quoted like the prompt (a PowerShell round trip in `command-builder.test.ts` pins it). Measured on 2.1.317 (`scripts/probe-claude-browser-deny.js`, in `-p` and the interactive TUI): the appended text reached the main agent's requests and not a subagent's, and Claude records the system prompt on a conversation's first request, so a resumed conversation keeps the prompt it started with until it compacts. The PreToolUse deny hook ([`browser-policy-bridge.js`](bridge-scripts.md#browser-policy-bridgejs)) covers both

### Resumed Session

```
claude --settings <mergedSettingsPath> --resume <uuid> [-- "prompt text"]
```

- `--resume <uuid>` continues an existing conversation
- A resume that carries a message (a column's message, a plan continuation, held messages) passes it after `--`, and Claude runs it as the next turn of the resumed conversation (`resumePromptDelivery: 'command-line'`). A plain resume passes no prompt and Claude comes back idle on its saved context
- A message with lines that a `.cmd` shim launch would flatten, or one over 6,000 characters, is typed in once Claude is ready instead (see [How the resume prompt arrives](../../architecture/sessions/resume.md#how-the-resume-prompt-arrives))

## Accounts

Each extra Claude account in Settings > Accounts is a folder `CLAUDE_CONFIG_DIR` points at ([accounts](../accounts.md), `accounts.ts`). It holds only that account's login. Its conversation folders are links into `~/.claude`, so every transcript stays in one place and any account resumes any conversation. Add account runs `claude auth login`, and `claude auth status` says who signed in. Usage comes from the status line while a session runs and from `claude -p /usage` when none does. At a usage limit a task's session continues on the next account. Run with three real accounts on 2.1.319.

## WSL

A Claude installed in a WSL distro runs there (`supportsWslCli`) when its CLI path names it (`\\wsl.localhost\<distro>\...`). Detection runs its `--version` inside the distro. The session starts Claude's Linux path in a `wsl -d <distro>` shell, and `--settings`, `--mcp-config` and each `--add-dir` name their files by the path the distro sees (`cliPathForTarget`, `/mnt/c/...`).

The merged settings are built as on Windows, but every command in them runs in the distro, which may have no node. So each one calls the session's own copy of the WSL hook transport's script, `wsl-hooks/wsl-hook.sh`, by its distro path quoted for `/bin/sh`. The status line is the transport's `status`, which renames Claude's status JSON over `status.json`. Every event hook is its `event`, with the same event types and directives (`eventCommand` in `buildHooks`). The plan approval hook, the plan tool approval entry, the background shell hint, the browser policy and a Design agent's file edits go through its `reply`, and Kangentic answers each with that bridge's own logic. The browser policy's servers come from the distro's `~/.claude.json` and the project's `.mcp.json`. The user's `~/.claude/settings.json` the builder reads is the distro home's. When the project's settings name no renderer, its `tui` decides whether the spawn sets `CLAUDE_CODE_NO_FLICKER=1` ([The renderer](#the-renderer)), and its allow rules join the project's in deciding the plan tool approval entry. This machine's own `CLAUDE_CODE_NO_FLICKER` and `CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN` are not passed on, and a value the distro's shell profile sets wins over the one that crosses in `WSLENV`. The spawn also sets `FORCE_HYPERLINK=1`, listed in `WSLENV` the same way, so Claude in the distro draws links, and `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1`, so a resume on another account does not stop at [a prompt](../accounts.md#claudes-account-prompt). On mirrored networking `mcp.json` holds the `http` entry. On NAT networking it holds the transport's stdio bridge, `{"type": "stdio", "command": "sh", "args": [<script>, "mcp", <url>], "env": {"KANGENTIC_MCP_TOKEN": <token>}}`.

`ensureTrust` makes its one pass over the distro's `~/.claude.json`, read and written through the share, with the trust entries (the working directory and its repository root) keyed by their `/mnt` paths. `withClaudeJsonLock` takes that file's `.claude.json.lock`. Claude in the distro locks it with `mkdir`, and a `mkdir` through the share is one in the distro, so the lock holds across the two. One in-process chain serializes Kangentic's writers to either file.

Readers rebuild the place from the session row's `cli_target` (`placeFromStored`). The transcript is `~/.claude/projects/<slug>/<id>.jsonl` under the distro home, with the slug built from the `/mnt` path the conversation started in (`locateClaudeTranscriptFile`). The readers find it through the transcript locator there as here: the reported path, the cwd's slug, each parent folder's, then every project folder of the distro's home (see [Where a Claude transcript is](session-history.md#where-a-claude-transcript-is)). A Linux transcript path Claude reports in its status line maps back through the share as it arrives (`hostPathForTarget`). Subagent transcripts, the proof that a conversation is gone and a background shell's output file (the path Claude reports, read through the share) follow the same place. Project relocation and the migrate-on-resume after a worktree rename move only this machine's files, so a resume whose distro history a rename orphaned reports "No conversation found".

Capability discovery reads `--help` through `wsl.exe` (`execCliForTarget`) for the effort levels and the `--model` flag. The model list scans the distro home's `~/.claude/projects` for models. The `initialize` handshake runs through `wsl.exe` with the rest of `spawnCli`'s runs. The `/model` picker fallback trusts its scratch directory in the distro's `~/.claude.json` and starts `--safe-mode` through `wsl.exe` (`cliInvocationForTarget`), with the classic renderer variable and `TERM` crossing in `WSLENV`. A title summary, a Knowledge Graph answer and the warm answer session run in the distro too, their settings and MCP files named by `/mnt` path. On NAT networking such a run starts its own relay for the bridge (`startRunMcpRelay`). Claude is the one adapter run end to end against a real distro install, in a `/preview` run.

## Permission Modes

| Mode | CLI Flag |
|------|----------|
| `plan` | `--permission-mode plan` |
| `dontAsk` | `--permission-mode dontAsk` |
| `default` | (no mode flag) |
| `acceptEdits` | `--permission-mode acceptEdits` |
| `auto` | `--permission-mode auto` |
| `bypassPermissions` | `--dangerously-skip-permissions` |

Every mode also passes `--settings <path>`, the merged settings file in the session directory, whenever the spawn has a status output path.

A `plan` spawn whose approved plan would continue in `bypassPermissions` (`planApprovalModeForSpawn`) also passes `--allow-dangerously-skip-permissions` (`CommandOptions.bypassAvailable`), so the approval can switch the session to bypass. The flag is a launch option, so bypass stays reachable from that session's own mode cycle for its whole life, even after its column is switched back to Manual. See [`plan-approval-bridge.js`](bridge-scripts.md#plan-approval-bridgejs).

### The bypass warning

Both bypass flags show Claude's "WARNING: Claude Code running in Bypass Permissions mode" screen
unless a user, local, flag or policy settings file holds `skipDangerousModePermissionPrompt: true`.
Accepting the screen writes that key to the user settings file, the `settings.json` in the
account's `CLAUDE_CONFIG_DIR`. 2.1.332 moves an older `.claude.json`
`bypassPermissionsModeAccepted` into that file at start, and drops it from `.claude.json`. The
screen draws on the normal screen before SessionStart, the status line and the alt screen, and its
focus starts on "No, exit", so a bare Enter ends Claude with exit code 1.

An account folder with no such key therefore stops every bypass launch at the screen, waiting,
with no sign Claude ran. A refresh used to copy the home's `settings.json` over the account's,
which dropped the key Claude had moved there. The launches of Sentry DESKTOP-2J (Fedora, 2.1.332)
fit that, and DESKTOP-65 reported such a copy 13 s before them. A refresh now keeps what the
account holds ([Agent accounts](../accounts.md)). An account that had already lost the key still
stops until the user accepts the screen there.

Kangentic does not answer the screen for the user on a board spawn, where the user picked the
mode. The launch report names it (`namesStartupScreen`, `startup_screen: bypass_warning`), and the
trust prompt the same way (`trust_prompt`). Measured with `scripts/probe-claude-startup-screens.js`
on 2.1.332 (Windows) and by the same cells under bash on 2.1.328 (Linux). By 2.1.358 the trust
prompt's title is "Trust this folder?", and both titles are named.

The approval of a new server in the project's `.mcp.json` is a third such screen (`mcp_approval`),
for one server or several, and it opens in bypass too. A bare Enter at a single server's approval
starts Claude without that server. No SessionStart hook ran on 2.1.358 (Windows) while any of the
three was open, on the classic renderer as on fullscreen, nor while Claude asked about an external
CLAUDE.md import, an unapproved `ANTHROPIC_API_KEY`, invalid project settings or its first run.

2.1.352 draws the footer in lower case ("enter to confirm · esc to cancel"), so the screen read
matches in any case. Before that, a case-exact read named neither screen, and the stalled Design
agent behind Sentry DESKTOP-2J on 0.73.1 reported `other`.

A Design agent is the one spawn whose bypass mode Kangentic picks
(`DESIGN_AGENT_DEFAULT_PERMISSION`), and nobody watches its terminal for the warning. So a Design
agent in bypass writes `skipDangerousModePermissionPrompt: true` into its own session `--settings`
file (`CommandOptions.skipBypassWarning`). The probe's `bypass-flag-skip` cell measured that on
2.1.352 (Windows): Claude started straight to its input box, with SessionStart and the status line,
where the same launch without the key stopped at the warning. macOS and Linux are unmeasured for
this cell. A board spawn still leaves the warning to the user's own settings.

### The renderer

Kangentic turns the fullscreen renderer on for a launch nobody chose one for
([why](../../architecture/sessions/agent-absence-sweep.md#the-fullscreen-renderer)), and has to know
which one Claude will draw with. A message pasted before the input box is up would answer a boot
screen, and only fullscreen marks its input box by entering the alternate screen.
`CommandBuilder.rendererDecision` answers it. It never writes a choice over the user's.

Claude applies the `env` block of its settings files over the environment it was started with. So
each renderer variable is looked up on its own, in the first of these that sets it:

1. What the session's `--settings` file carries (the project's settings with the main checkout's
   `settings.local.json` over them)
2. The working directory's `.claude/settings.local.json`
3. The working directory's `.claude/settings.json`
4. The user file of the home this launch uses: a `folder` account's own `settings.json`, else the one
   in Claude's home, or the distro's or host's
5. The environment the spawn sets

Screen reader mode (`CLAUDE_AX_SCREEN_READER` or `axScreenReader`) then means classic, and so does
`CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN`. After those `CLAUDE_CODE_NO_FLICKER` decides, then `tui`. An
empty value cancels the spawn's own variable. Measured on 2.1.358 (Windows) with the `renderer-*`
cells of `scripts/probe-claude-startup-screens.js`. Claude ignored the screen reader variable in a
project's own files, so it is read only from what `--settings` carries and the user file. Managed
settings, which an administrator sets, rank above all of these and are not read.

Two more cells cover how a file is written. Claude honored a `settings.json` that starts with a
byte order mark, so `CommandBuilder` drops one before it parses any of these files. On Windows
Claude also took `claude_code_no_flicker` in lower case, since Windows ignores the case of a
variable's name. So the names match in any case there, and exactly everywhere else, a WSL distro
and an SSH host included.

Before this the `env` block was not read, so a Design agent waited at every start for an alternate
screen its Claude never entered (Sentry DESKTOP-93). A variable set only in a shell profile still
cannot be read ahead. `SessionManager.awaitInputReady` handles that one. It takes a Claude whose
SessionStart ran 5 s ago, and that never entered the alternate screen, to be at a classic input box
once its screen, read each second, shows no prompt that waits for an answer.
A Claude that said it ended, or is gone from the process tree, is not one, since a message would
then run in the shell it left.

### Root refuses both bypass flags

Run as root, Claude Code refuses both bypass flags before the warning screen, before any request:
it prints "--dangerously-skip-permissions cannot be used with root/sudo privileges for security
reasons" and exits 1. Measured on 2.1.328 as uid 0 on Linux, under an 80-column pty
(`tests/fixtures/claude-root-bypass-refusal.json`). `--allow-dangerously-skip-permissions` prints
the same line. The line is one `console.error` write, so the raw output holds it unwrapped. A new
SSH host is often entered as root, which is the shape of Sentry DESKTOP-2E.

The adapter names it in both of its startup-failure readers. `identifyUserSetupFailure` returns
`bad_configuration` with Claude's line, anchored to the line's start so a typed prompt that quotes it
does not match. The account on the host is the user's setup, so the launch gets no retry and sends
no event. `describeStartupFailure` gives the card's notice: "Claude Code will not allow skipping
permission checks when it runs as root. Use a permission mode other than Bypass here, or connect to
the host as another user." A Plan column whose approved plan continues in Bypass gets the allow flag
and the same refusal, so the sentence names Bypass rather than the column's own mode. On a host the
grace read finds it and the launch pauses with that notice
([agent-absence sweep](../../architecture/sessions/agent-absence-sweep.md#a-session-on-an-ssh-host)).
Kangentic does not set `IS_SANDBOX` or anything else to get past the check: that turns off Claude's
own guard, and turning it off is the user's choice.

The check is not a hard stop. Claude's docs say it "is skipped automatically inside a recognized
sandbox" and do not say what one is. Measured on 2.1.328 as uid 0 with no account, so no request
went out:

| Set as | `--dangerously-skip-permissions` | `--allow-dangerously-skip-permissions` | `--permission-mode bypassPermissions` |
|---|---|---|---|
| Nothing | Refused | Refused | Refused |
| `CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS=1` | Refused | Refused | Refused |
| `IS_SANDBOX=1` in the environment | Starts | Starts | Starts |
| `{"env":{"IS_SANDBOX":"1"}}` in `~/.claude/settings.json` | Starts | Starts | Not run |

So a user who wants Bypass as root on a host they treat as disposable adds
`{"env":{"IS_SANDBOX":"1"}}` to `~/.claude/settings.json` on that host, in Claude's own
configuration. Kangentic then sees no refusal and the session runs. `IS_SANDBOX` appears in no
Anthropic doc, only in user reports on the Claude Code issue tracker, and may change in any release,
so the card's notice does not name it. The notice names the two documented ways out instead. Every
other permission mode starts as root, so only a Bypass column, or a Plan column whose plan approval
continues in Bypass, meets the check.

### Permission Mode Resolution (Priority Order)

See [Permission Mode Resolution](../../settings/cascade.md#permission-mode-resolution-priority-order).

## Non-Interactive Mode

When `nonInteractive` is set, `--print` is added. The agent runs, prints output, and exits without waiting for user input.

## Headless runs on the stored login

`src/main/agent/adapters/claude/subscription-fallback.ts`

A task title, a Command Terminal name, a task summary and a Condition check each run Claude in print mode (`summarize`, `answerFromContext`). In print mode Claude always uses `ANTHROPIC_API_KEY` when it is set. An interactive Claude session can decline the key and keep the user's `/login`, so a stale key in the environment Kangentic started from failed every one of these runs with "Invalid API key · Fix external API key" while interactive sessions kept working.

When a run fails with that refusal and inherited `ANTHROPIC_API_KEY`, it runs once more with `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` unset in its own environment (`runWithSubscriptionFallback`). Unsetting the variables falls back to the stored login. A key that works is used as before, a user with no login gets the second run's reason, and an answer that already streamed anything (text or a tool event) to the user is not run again. Claude's own notice of the refused call, a `<synthetic>` assistant turn with the same text, is never streamed (`createAnswerStreamReducer`), so it neither shows as the reply nor counts as streamed output. A refused `ANTHROPIC_AUTH_TOKEN` reads "Failed to authenticate. API Error: 401 Invalid bearer token" and is not retried. No retry runs while an `ANTHROPIC_BASE_URL` is inherited either: the second run would still go to that endpoint, now on the stored login, and the user pointed it there for the key. The refusal is recognized by its message text, so a changed wording in the CLI disables the retry; a unit test pins the current string. The retry is not remembered: while the key stays set, every call runs the refused attempt first, so one refusal never moves later runs off the user's key. In a WSL distro the variables are unset by `env -u` (`cliInvocationForTarget`), because `WSLENV` cannot carry an absence. The warm answer session Ask keeps open inherits the key and is not retried: a refusal that arrives as its turn's result fails the Ask answer, and only a session that exits before any text falls back to a fresh run.

## Settings Merge

For every session, a merged settings file is built at `.kangentic/sessions/<sessionId>/settings.json` (Kangentic's own session record id, not Claude's session id) and passed via `--settings`. Both project files are read from disk on every spawn, never cached, so a commit, a pull or an edit reaches the next session with no restart:

1. Read the session's `.claude/settings.json` (committed, shared). A worktree reads its own copy. A main-repo session, and a worktree with no such file, reads the project root's
   - Claude reads the file from the session's working directory, and `--settings` ranks above it while permission lists merge and deny wins, so the root's copy here would keep a rule the branch removed
   - A worktree file that does not parse gives no settings and does not fall back, since Claude skips it too and the root's rules are what the branch may have taken out
   - Keys are not filtered at this step. `autoMode`, which Claude reads only from user or managed settings, reaches a session this way on purpose, and a branch's hooks already run natively
   - `fullscreenByDefault` reads the same file for `tui`
   - For an SSH project, `ensureRemoteClaudeSpawnConfig` (`remote-trust.ts`) first copies the host's files here, a worktree's own `settings.json` and `settings.local.json` included, and removes a copy the host no longer has
2. Lay `.claude/settings.local.json` from project root (gitignored, personal) over it, the way Claude Code combines its own settings files ("lists merge instead of overriding" in Claude's settings docs)
   - Hooks: concatenated per event type (local hooks appended after project hooks)
   - A list key on both sides, at the top level (`enabledMcpjsonServers`) or under `permissions` (`allow`, `deny`, `ask`, `additionalDirectories`), keeps both lists' entries, deduplicated
   - Every other key takes the local value, and every `permissions` key is kept. Nested objects such as `env` are replaced, not merged
3. For worktrees: merge permissions from the worktree's `.claude/settings.local.json`
   - Only permissions are merged (captures "always allow" grants from user). Since 2.1.211 Claude keeps a worktree's grants at the main checkout's root, except on Windows, where they stay in the worktree. Steps 2 and 3 cover both
   - Hooks from this file are skipped (may be stale leftovers)
4. Drop `permissions.defaultMode` when it is `auto` or `bypassPermissions`, in a main-repo session and a worktree alike. Claude refuses those two from project and local settings, and `--settings` would let them through. Other `defaultMode` values stay. A column's permission mode reaches these two through launch flags (`--permission-mode auto`, `--dangerously-skip-permissions`), and a user's own default through `~/.claude/settings.json`
5. Inject `statusLine` config pointing to the status bridge script
6. Inject event-bridge hooks into all registered hook points, plus the plan approval hook (and its tool approval entry, matcher `mcp__.*|Artifact`, which answers an allowed MCP tool and a built-in Artifact read, list or publish that plan mode asks about, unless a deny or ask rule names the tool) and, for a task session whose MCP URL names it, the background shell hint hook (see [`plan-approval-bridge.js`](bridge-scripts.md#plan-approval-bridgejs) and [`background-shell-hint-bridge.js`](bridge-scripts.md#background-shell-hint-bridgejs))
7. When the MCP server is attached, append `mcp__kangentic` to `permissions.allow` (append-if-absent) so kangentic's own tools never prompt in default mode. `--permission-mode auto` runs a SEPARATE natural-language classifier that does not honor `permissions.allow`, so a plain-language allow rule (`KANGENTIC_AUTO_MODE_ALLOW_RULE`) is also appended to `autoMode.allow` (seeded with `$defaults` when the array is absent, preserving the classifier's built-in rules) so a board-driven auto-mode session does not soft-deny Kangentic's own board/session tools
8. For a session on a folder account, set `autoMemoryDirectory` to the default home's memory folder for the project, by its real path (`auto-memory-folder.ts`, see [Agent accounts](../accounts.md)). Skipped when the merged settings or the account's `settings.json` already name one, when the session runs on the agent's own home, for a linked worktree of a repository whose git directory sits apart, and for a WSL CLI
9. Write merged file to session directory
10. Pass `--settings <mergedSettingsPath>` to the CLI

All Kangentic artifacts stay in `.kangentic/` - nothing is written to `.claude/settings.local.json`.

## Hook Injection

Kangentic subscribes to 18 Claude Code hook points via the event bridge:

| Hook Event | Event Type | Purpose |
|------------|-----------|---------|
| `PreToolUse` (blank) | `tool_start` | Agent began using a tool. `agent_id`, when the tool ran in an agent of its own, goes to `subagentId`; see [Activity predicate](../../architecture/activity/predicate.md#internal-cli-agents-tools) |
| `PostToolUse` (blank) | `tool_end` | Tool execution completed (remaps to `background_shell_start` when the `tool_response` carries an id-shaped detail: a backgrounded or auto-backgrounded Bash's shell id, or a `Monitor` wait's `taskId`). On a `Monitor` wait, its `timeoutMs` goes to `expiresAfterMs` (the `extractHolderTimeout` directive), unless the response is `persistent`. A background command's `backgroundOutputPath` (Claude Code 2.1.334 and later) goes to `shellOutputPath` (`extractShellOutputPath`); see [Background shells](../../architecture/activity/background-shells.md). A successful `TaskStop` (`tool_input.task_id`) also writes a `background_shell_end` beside the `tool_end`, through the `appendBackgroundStop` directive; see [Background commands](background-commands.md). `agent_id` goes to `subagentId` as on `PreToolUse` |
| `PostToolUseFailure` (blank) | `tool_end` | Tool execution failed (remaps to `interrupted` when `is_interrupt` is true). `agent_id` goes to `subagentId` as on `PreToolUse` |
| `UserPromptSubmit` | `prompt` | User submitted a prompt. Carries `planMode`, whether the payload's `permission_mode` is `plan` (`extractPlanMode`), as `Stop` does; see [Activity event types](../../architecture/activity/event-types.md#turn-ends-onturnended). A Command Terminal's settings also copy the payload's `prompt` into `detail` (capped at the bridge's `FIELD_CAP`, 2000 characters, `capturePromptText`), which is what names the terminal; a task session's events carry no prompt text |
| `Stop` | `idle` | Agent stopped naturally. Carries `planMode`, as `UserPromptSubmit` does, except on a subagent's Stop, which arrives through the same hook with an `agent_id` (`unlessField`). The tool and subagent hooks carry none: a subagent can run in its own mode while the session plans |
| `StopFailure` | `turn_failed` or `turn_retrying` | Fires instead of `Stop` on a service/API error; carries the error type in `detail`. A TERMINAL error stays `turn_failed` (routed through the Interrupted bypass to reset stale counters and idle at once); a TRANSIENT, auto-retried error (overloaded/server_error/rate_limit/api_error) is reclassified to `turn_retrying`, which holds the session thinking through a live retry instead of force-idling it - see [Activity event types](../../architecture/activity/event-types.md#aborted-turn-recovery-service-errors) |
| `PermissionRequest` | `idle` | Agent waits on the user. The payload's `tool_name` goes to `tool`, which is how the plan approval gate tells the plan prompt, and a tool the plan approval hook may answer, from every other one (see [Activity event types](../../architecture/activity/event-types.md#plan-approval-gate)). It also names the wait's kind (`waitKind`): `AskUserQuestion` is a question, and the plan exit (`ExitPlanMode`) and every other tool are approvals, so the card draws the bubble or the shield ([The kind of a wait](../../architecture/activity/activity-engine.md#the-kind-of-a-wait)) |
| `SessionStart` | `session_start` | Session began. A session moved to another account carries `CommandOptions.sessionStartContext` here: a `replyJson` directive makes the bridge print it as `hookSpecificOutput.additionalContext`, which Claude adds to the conversation with no turn, a `--resume` included (probed headless, `-p --resume`, on 2.1.332). A WSL or SSH launch, whose event hook prints nothing, gets a second SessionStart entry: a transport reply request of kind `session-start-context`. See [Agent accounts](../accounts.md#a-moved-session-is-told-its-account) |
| `SessionEnd` | `session_end` | Session ended |
| `SubagentStart` | `subagent_start` | Main agent launched a subagent; `agent_type` goes to `detail` and `agent_id` to `subagentId`. A start for a `subagentId` that is still live takes no second slot - see [Activity predicate](../../architecture/activity/predicate.md#subagent-depth) |
| `SubagentStop` | `subagent_stop` | Subagent finished; same fields. A second stop for a `subagentId` that already stopped is a duplicate the engine ignores - see [Activity predicate](../../architecture/activity/predicate.md#subagent-depth) |
| `Notification` | `notification` | Informational notification |
| `PreCompact` | `compact` | Context compaction starting |
| `TeammateIdle` | `teammate_idle` | Teammate agent went idle |
| `TaskCompleted` | `task_completed` | Task marked complete |
| `ConfigChange` | `config_change` | Configuration changed |
| `WorktreeCreate` | `worktree_create` | Worktree created |
| `WorktreeRemove` | `worktree_remove` | Worktree removed |

All event-bridge hooks use blank matchers (fire for every invocation regardless of tool name). Five hooks carry a matcher: the design edit hook, a `PreToolUse` entry for `Edit|Write|MultiEdit|NotebookEdit` registered only for a Design agent (see [`design-edit-bridge.js`](bridge-scripts.md#design-edit-bridgejs)); the browser policy, a second `PreToolUse` entry whose matcher covers the browser-automation MCP servers (`browserPolicyMatcher`), registered on every spawn, which denies their tools while Browser automation is on (see [`browser-policy-bridge.js`](bridge-scripts.md#browser-policy-bridgejs)); the plan approval hook, a second `PermissionRequest` entry, matcher exactly `ExitPlanMode`, registered on every spawn; the same bridge again on `PermissionRequest`, matcher `mcp__.*`, registered only when the session's allow rules name another server's MCP tool (see [`plan-approval-bridge.js`](bridge-scripts.md#plan-approval-bridgejs)); and the background shell hint, a second `PostToolUse` entry, matcher `Bash|PowerShell`, registered for a session whose MCP URL names it (see [`background-shell-hint-bridge.js`](bridge-scripts.md#background-shell-hint-bridgejs)). See [Activity event types](../../architecture/activity/event-types.md) for the full event-to-state mapping and state derivation logic.

### Paths in hook commands

Every hook and status-line command Kangentic writes is `node <bridge> <path>...`, and the agent CLI
hands the whole string to a shell, except Antigravity, which tokenizes hook commands itself (see
[Antigravity](antigravity.md#antigravity)). A path the shell rewrites sends the bridge somewhere else: a
project under a folder named `$client` lost that segment, so the plan approval hook found no
decision file and every activity event went to the wrong file. Each adapter whose bridge command
goes through `quoteBridgePath` declares the shell its
CLI uses on Windows (`HookShell`, `src/main/agent/shared/hook-utils.ts`; Aider and Antigravity are
the exceptions, below), and `quoteBridgePath`
quotes each path for it, through `buildBridgeCommand`, `buildPlanApprovalCommand` and the Claude
and Copilot status-line builders. On macOS and Linux every CLI uses `sh -c` or `bash -c`.

The `node` at the head of each command is bare, so it resolves on the PATH the session inherited.
Claude runs its hooks in a Git Bash with no profile, so a node that only a bash profile adds is
missing there; Kangentic puts that node's folder on main's PATH at boot ([Windows: hooks that start
node](../../platforms/windows.md#windows-hooks-that-start-node)).

| CLI (version) | Windows hooks | Windows status line | macOS and Linux | Replaces `$NAME` itself | How it was found |
|---|---|---|---|---|---|
| Claude Code 2.1.303 | Git Bash, `bash.exe -c`, when Claude finds Git Bash; otherwise PowerShell, `-NoProfile -NonInteractive -ExecutionPolicy Bypass -Command` | The same as its hooks | `/bin/sh -c` | No | Git Bash probed; PowerShell from its hooks and status line docs and source |
| Copilot 1.0.98 | `pwsh.exe -nop -nol -c` (the `command` field is copied to `powershell`) | `cmd.exe /d /s /c "<command>"`, verbatim (Node's `shell: true`) | Hooks run the `bash` field; the status line runs `/bin/sh -c` | Not in hooks | Hooks probed; status line read from `cli-main.js` |
| Gemini 0.64.0 | `pwsh.exe -NoProfile -Command`, or powershell.exe with no pwsh | None | `bash -c` | Yes, every settings string (`resolveEnvVarsInString`) | Probed, and read from the bundle |
| grok 1.0.0 | `pwsh -NoProfile -NonInteractive -Command` | None | `sh -c` for a command with shell metacharacters | Yes | Windows probed; POSIX from its hooks guide |
| Qwen Code 0.21.7 | `%ComSpec% /d /s /c <command>`, with escaped arguments; Git Bash `-c` only when Qwen inherits an MSYS `MSYSTEM` | None written | `bash -c` | Yes | Probed on 0.21.7; the same spawn read in the 0.25.2 source |
| Codex 0.163.0 | A sh or PowerShell command line: quotes survive, `%NAME%` stays as written, `$HOME` is expanded | None | Not probed | No | Probed in `exec` and the TUI (task #859). The command is bare tokens anyway, because it sits in a TOML literal string passed through the user's shell |
| Goose 1.57.0 | `sh -c`, with no Windows branch (`Command::new("sh")`), so it needs `sh.exe` on PATH. The spawn appends Git for Windows' `bin` folder when none is there | None | `sh -c` | Only `${PLUGIN_ROOT}`, which Goose expands in the command itself | Read from `crates/goose/src/hooks/mod.rs`; not run against a real Goose |
| Droid 1.30.0 | cmd, with arguments that were not recorded | None written | Not probed | No | A hook in the TUI had `%OS%` filled in and `$HOME` left as written. The probe below was not run |

The probe was a hook that recorded its parent process's command line and the argv it received for a
path holding `$OS`, `${OS}`, `%OS%`, a backtick, `&`, `'`, a space and curly double quotes, quoted
each candidate way, in one real session per CLI.

The adapters declare three shells:

- `sh-or-powershell` (Claude's hooks, plan approval hook and status line; Copilot's hooks; Goose's hooks; Gemini;
  grok; every CLI on macOS and Linux). Each path is double-quoted, with each run of `$`, backtick,
  `\`, `"` and curly double quote in single quotes between the double-quoted runs:
  `C:"/work/"'$'"client/x.js"`. Characters side by side share one pair (`'$$'`), because PowerShell
  reads `''` inside single quotes as a quote and would hand the bridge `$'$` for `'$''$'`. That one
  form reaches the bridge intact in sh, bash, Git Bash,
  Windows PowerShell 5.1 and pwsh, which is why Claude needs no guess at which of its two shells it
  will get. No `$` is ever followed by a name, so a CLI that replaces `$NAME` first finds nothing.
  The backslash escape this replaced did not survive that: Gemini, Qwen and grok turned `\$OS` into
  `\Windows_NT` on every platform. On Windows the drive, or a UNC path's `//`, stays bare in front,
  because PowerShell ends an argument that opens with a quote at its closing quote. A path with
  none of those characters stays `"path"`.
- `cmd` (Copilot's Windows status line; Droid's Windows hooks). `%` becomes `"^%"`, as `quoteCmdExecutable` writes it, and
  `$` steps outside the quotes.
- `bare-tokens` (Qwen on Windows). Qwen spawns cmd without verbatim arguments, so each `"` reaches
  node as part of the path, and no quoted path survives, ordinary ones included. The command names
  a copy of the event bridge, `<cwd>/.kangentic/qwen-event-bridge.cjs`, by that relative path
  (Qwen runs hooks in the spawn cwd), and passes `env:KANGENTIC_EVENTS_PATH`, which the bridge
  resolves from the variable every session spawn sets. Bare tokens work in the Git Bash Qwen picks
  under MSYS as well. Before this, Qwen's Windows hooks only fired when Kangentic itself had
  inherited `MSYSTEM`, as it does when started from Git Bash.

Codex's hook commands do not go through `quoteBridgePath`. Each one sits inside a TOML literal
string in a `-c` value that reaches Codex through the user's shell, where `quoteArg` turns a content
`"` into `'` on Windows, so the command is bare tokens on every platform: the workspace copy
`.kangentic/codex-event-bridge.cjs`, `env:KANGENTIC_EVENTS_PATH`, the event type and the base64
directives (`codexHookCommand` refuses anything else).

Aider's notifications command quotes for its own shell (see [Aider](aider.md)), and Antigravity's
hook commands are unquoted by design, because its hook runner keeps quote characters literal.

`tests/unit/event-bridge.test.ts` runs each form through real shells: Git Bash, both PowerShells,
and cmd verbatim and with escaped arguments on Windows; `sh -c` and `bash -c` elsewhere. Each hook
manager's test runs its CLI's real commands, with the real bridges, through that CLI's shells and
checks the file the bridge wrote. Every built command is also checked against Gemini's `$NAME`
pattern (`CLI_ENVIRONMENT_REFERENCE`, `tests/unit/helpers/shell-argv-probe.ts`).
`.github/workflows/shell-quoting-windows.yml` runs the Windows half.

### Hook Identification

A command is a Kangentic hook (`isKangenticHookCommand`) when it names a known bridge (`activity-bridge`, `event-bridge`, `plan-approval-bridge`, `background-shell-hint-bridge`, `browser-policy-bridge` or `design-edit-bridge`) AND carries one of these markers:
- `.kangentic` or `/kangentic/` in a path (a session directory, a workspace bridge copy, a source checkout, a Windows install)
- the events path named through `env:KANGENTIC_EVENTS_PATH`
- for a `background-shell-hint-bridge` command, a base64 spec that names `kangentic_mark_background_service`; for a `browser-policy-bridge` command, one that names `kangentic_browser_open_pane`; for a `design-edit-bridge` command, one that names `kangentic_artifact_save`
- the exact path the running app ships that bridge at

The first three hold wherever the app is installed, so they also catch a hook an earlier install wrote from another path. Requiring a bridge name plus a marker prevents false positives on user-defined hooks with similar names. The `activity-bridge` check is for backwards compatibility with older session directories - the current bridge scripts are `event-bridge`, `plan-approval-bridge`, `background-shell-hint-bridge`, `browser-policy-bridge` and `design-edit-bridge`.

### Hook Cleanup

`stripKangenticHooks()` in `hook-manager.ts` removes all Kangentic hooks from `.claude/settings.local.json` on project close or delete. This is a backward-compatibility function - the unified `--settings` approach means Kangentic no longer writes hooks to `settings.local.json`, but older worktrees may still have them.

Safety guarantees:
- Backs up the original file before modification
- Validates JSON integrity before writing
- Restores from backup on any error
- Deletes empty settings files and `.claude/` directories

## Global Config Writes (`~/.claude.json`)

`~/.claude.json` below means the state file this machine's Claude reads. For a user who runs Claude with `CLAUDE_CONFIG_DIR`, that is the `.claude.json` inside that folder, and its lock is the `.claude.json.lock` beside it (`claudeHomeDir`, `claudeJsonPath` in `claude-json-lock.ts`). Every write in this section goes there. It used to go to `~/.claude.json` whatever the variable said.

`ClaudeAdapter.ensureTrust()` runs before every Claude spawn - both task chokepoints and the Command Terminal (`transient-sessions.ts`) - and makes one read-modify-write of the global `~/.claude.json` (see Trust Management below), serialized through one lock (`withClaudeJsonLock`, `src/main/agent/adapters/claude/claude-json-lock.ts`), which project relocation's key rewrite also takes. Two tests pin that, because one cannot cover both halves: `tests/unit/spawn-entry-point-parity.test.ts` scans every path that builds an agent command and proves the call appears first (line order, all paths), and `tests/unit/transient-session-spawn-ensure-trust.test.ts` drives the Command Terminal handler and proves the runtime contract there (awaited, called once, with the project root, resolving before `buildCommand`).

The lock has two layers. An in-process promise chain serializes Kangentic's own writers. Around it, every operation takes Claude's own `~/.claude.json.lock` (proper-lockfile semantics: a `mkdir` directory, stale after 10 s), because the CLI writes the same file from every running session and one of those writes withdraws the fullscreen boot canary (`fullscreenBootPending[pid]`) on a graceful exit; a Kangentic write that read before that withdrawal and wrote after it resurrects the record, and a dead pid found at the next launch is a strike against the fullscreen renderer. Each writer reads INSIDE the lock. A lock still held after the 12 s budget (which outlasts the stale window, so an abandoned lock is always broken first) makes the writer skip its write and warn, the CLI's own policy on a final `ELOCKED`. On Windows a `mkdir` of a lock directory another holder just removed fails with `EPERM` or `EACCES` while the removal is pending. proper-lockfile retries every acquire error, so Claude waits that out, and Kangentic does too: those two codes wait on the same ladder as a held lock, skip the stale check, and end as `ELOCKED` on the budget. Thrown as final, the error left a task paused after a restart (Sentry DESKTOP-73). The code cannot tell a pending delete from a real permission denial, so a denial on Windows also waits the budget out, and its `ELOCKED` message names the refused code. Any other code throws, and on macOS and Linux so do these. `tests/unit/claude-json-lock.test.ts` pins the acquire, the wait, the stale break, the Windows retry, and the skip; the rule is `.claude/rules/pty-teardown-grace.md`.

The model list adds two more Claude processes (`model-picker-probe.ts`). The `initialize` handshake (`model-list-handshake.ts`) is a `-p` run with no TUI, so it arms no canary. It ends stdin and lets the CLI exit, which took about 2 s signed in on 2.1.318, and stops it only after 5 s. The `/model` picker probe is its fallback. It runs on the classic renderer (`CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1`), which never arms that canary, and exits the CLI with `/exit`, waiting on the PTY's own exit before the fallback kill. A run that never got `/model` into the input box (a dialog showed, or it timed out) types nothing more, not even Esc, and is killed outright, and so is a run whose Enter opened a dialog instead of the picker; the classic renderer leaves no canary record to strand.

### Trust Management

`src/main/agent/adapters/claude/trust-manager.ts`

Before every spawn, `ClaudeAdapter.ensureTrust()` calls `ensureClaudeSpawnConfig()`, which makes ONE read-modify-write of `~/.claude.json` under the lock (it used to be three passes per spawn, each parsing and rewriting a file that runs to 1.5 MB):

1. Read `~/.claude.json` asynchronously (a missing file starts from an empty object; a file that exists but does not parse as a JSON object is left untouched, since it holds the user's auth and MCP state, and the session shows a trust prompt instead)
2. Trust the working directory: a `projects` entry with `hasTrustDialogAccepted: true`, copying `enabledMcpjsonServers` from the parent project entry for a worktree (MCP server inheritance). The key is the path Claude reads as its cwd. A local Claude on macOS or Linux keys trust by its real cwd and ignores an entry under a symlink (macOS's temp folder sits behind `/var` -> `/private/var`), so `physicalPath` resolves the key there. Windows and a WSL distro keep the path as given, since realpath would follow a junction or subst drive. Project relocation and the browser server lookup read `~/.claude.json` by the same physical path
3. Append `kangentic` to the entry's `enabledMcpjsonServers` (append-if-absent) so the Kangentic MCP server is enabled without a prompt
4. Set `diffSidebarOpen: false` (see Diff Panel below)
5. Only for a spawn inside a dev preview's throwaway project, and never for a Claude in a WSL distro (`previewProjectRoot`, a folder under a checkout's `.kangentic/data/preview-projects`): answer Claude's "Allow external CLAUDE.md file imports?" with no on that project's root entry (`hasClaudeMdExternalIncludesWarningShown: true`, leaving an approval the user gave). The preview answers it once at boot, but a preview started from an account session's terminal uses that account's folder as its Claude home, and the app that owns the folder drops the entry when it next refreshes the account. A user's own project is never answered for. The same refresh drops the boot's trust of that root, which step 6 writes again
6. Trust the repository the working directory belongs to (`claudeRepositoryRoot` in `repository-root.ts`). Claude Code 2.1.337 keys folder trust by repository: a worktree's own entry no longer skips the dialog, which reads "This folder is part of the repository at ...", and only the root's entry counts. The root is the folder holding `.git`, or for a linked worktree the main checkout its `.git` file points to through `gitdir` and `commondir`, read from those files with no git process. It is trusted even above the project folder, for a project that is a monorepo's subfolder. The root keeps every field the user gave it and gets no `kangentic` approval. Never trusted: a repository that is the home folder or holds it (for a WSL Claude, the distro's home too), compared with links resolved, a bare repository's worktree (Claude keys that as `worktrees:<root>`), a symlinked `.git`, a `.git` file whose git directory is not on this computer, and a folder that cannot be read. A submodule's root is its own folder. Nothing removes the root's entry, since Kangentic did not make that folder. An account folder gets it from the home at the refresh that runs before each spawn, and keeps it. A Claude on an SSH host gets the same edit in the patch `remoteClaudeSpawnPatch` (`remote-trust.ts`) sends, with the root taken to be the project folder that holds `.kangentic/worktrees/`, since reading the host's `.git` would cost more round trips. A project that is a subfolder of a larger repository on a host still meets the dialog, and the host's home and a folder that holds it are never trusted this way
7. Write once, asynchronously and atomically (temp file + rename), only when something changed

A rename still refused after its retries (the file held open, usually on Windows) falls back to an in-place write. When that write fails too and leaves the file short, the temp file is the one complete copy, so it is kept and named in the thrown error; when the file still parses, nothing is kept. The first whole write of a run removes copies an earlier failed write kept, and so does the first whole write after a failed write keeps one.

`ensureWorktreeTrust()` and `ensureMcpServerTrust()` remain for callers that need one change alone (the `/model` fallback probe trusts its scratch directory, and the `initialize` handshake needs no trust entry). They share the same reader and writer, so they also leave a file that does not parse untouched and write through a temp file.

### Removed worktree entries

A trusted folder's entry stayed in `~/.claude.json` after Kangentic deleted the folder. On the dogfooding machine the home file and both account files each held about 6,500 entries for task worktrees and dev preview projects that were gone, 2.6 MB per file, which Claude rewrites whole under its lock. Two passes now drop them, both only for a folder Kangentic made (`isKangenticMadeFolder` in `src/main/agent/shared/kangentic-made-folder.ts`):

- `onWorktreeRemoved` calls `removeWorktreeEntry` when a worktree is deleted. It drops the whole entry, keyed as `ensureClaudeSpawnConfig` filed it, in this machine's file and, for a WSL project, in the distro's. The transcripts under `~/.claude/projects` stay.
- `sweepRemovedFolderTrust` calls `sweepRemovedFolderEntries` once a launch, 60 s after startup. It drops the entries of Kangentic-made folders that are gone while the project folder holding them still exists. A drive that is not mounted reads as not found too, so its worktrees keep their entries, as Codex's do. It reads only this machine's home file. The folders are checked outside the file's lock, and the gone ones once more under it (`stillGone`), so a worktree a spawn recreated and trusted meanwhile keeps its entry.

Neither writes an account's file. An account's `.claude.json` follows at its next refresh, because the account derive drops a Kangentic-made folder the home no longer holds ([Agent accounts](../accounts.md)). That derive is what undid task #1182's sweep. It merged `projects` as `{ ...account, ...home }` before every spawn, so a sweep of one file was refilled from the other ten minutes later.

A running Claude does not put a dropped entry back. Claude Code 2.1.331 reads the file again under its lock before every save, applies its change to that read, and merges `projects` only with keys from what it read. It also re-reads the file within about a second of another process writing it. `scripts/probe-claude-json-removal.js` measured this on Windows against a local API stand-in. The file was seeded with 2,000 worktree entries, and the probe removed them the way Kangentic does while Claude ran. In two rounds Claude sat at its prompt, then rewrote the file three or four times through one turn and `/exit`: once with the turn 3 s after the removal, and once with the turn started the moment it landed. In the third round the removal landed while Claude's trust prompt was open, and accepting the prompt added that folder to `projects`. Claude wrote the file nine times in that round. No entry came back in any round. Only two save paths start from Claude's cached copy: one repairs a file it read torn, and one falls back after the lock fails. Kangentic's writes go through a temp file and a rename under the same lock, so neither path should fire. A remote host's file (`remote-trust.ts`) is not swept, as it is not for any other adapter.

### Diff Panel

`src/main/agent/adapters/claude/diff-panel.ts`

Claude Code 2.1.260 opens a diff panel beside the conversation in the fullscreen renderer whenever the terminal is wide enough: the gate is `columns >= 144` when the global `diffSidebarOpen` key is unset, `>= 110` when it is `true`, and never when it is `false`. The panel takes the right `min(floor(columns * 0.45), 90, columns - 70)` columns and shares physical rows with the transcript, so every line-oriented scrollback parse reads the two panes spliced together, and it duplicates the task window's Changes tab.

The key lives only in `~/.claude.json` (the same key list as `theme` and `diffTool`); it is not a settings.json key, so the per-session `--settings` file cannot carry it, and there is no CLI flag or env var. The spawn's one pass (`ensureClaudeSpawnConfig()`, applying `applyDiffPanelClosed()`) therefore writes `diffSidebarOpen: false` before every spawn:

- Idempotent: an already-`false` key costs one read and no write.
- Per spawn, not once: the key is remembered-last-state in one global slot, and any session that opens the panel (`/diff`) writes `true`, which would otherwise auto-open it in every later Kangentic session.
- Atomic (temp file + rename, no backup copy), and an unreadable file is left untouched rather than replaced, since the file holds the user's auth and MCP state.
- The CLI applies the value it read at startup: a session spawned with the key `false` stays closed even if another session flips the key to `true` later (verified with a completed turn at 210 columns), so the write covers the session's whole lifetime.
- `/diff` inside a session still opens the panel for that session (that path checks only the git cwd and `columns >= 110`), so it is the per-session opt-in. Turning fullscreen off (`tui: "default"`) would also remove the panel but reintroduces the scrollback duplication fullscreen exists to fix, so it is not used.

## Find bar history view

Fullscreen keeps the conversation on the alternate screen, so a terminal holds only what is on screen and the find bar would search nothing else. The adapter declares `runtime.historyView` (`history-view.ts`): Ctrl+O opens Claude's transcript mode, and `[` there writes the whole conversation since the last compaction into the terminal's normal buffer, which is Claude's own documented way to hand the conversation back to a terminal's search. The find bar does that for the user when it opens, and Ctrl+O puts Claude back when it closes ([output-streaming](../../architecture/sessions/output-streaming.md) has the host and renderer side).

The bar types Claude's own documented keys and adds no layer over them. Claude's transcript navigation (`/`, `n`, `{`) asks a user to learn a second set of keys, and the bar gives Claude sessions the same search and next and previous as every other terminal.

Measured on 2.1.319 on Windows through ConPTY: the keys worked idle, with a draft typed (the draft was kept), with a permission prompt open (the prompt was still there after), and mid-turn (the turn carried on). The footer in transcript mode reads "Showing detailed transcript" at 160 columns and at 60, and the prompt view's never does. `isShowing` reads only the screen's last row with text, since a conversation can quote the footer. Claude clears only its screen before a write-out, not the scrollback.

Measured on 2.1.328 on Linux (WSL2, tmux, 120 by 40, fullscreen renderer): idle, the footer row starts `Showing detailed transcript · ctrl+o to toggle`, as on Windows. With a turn streaming, and in the pause before a stream starts, the same row reads `working · Showing detailed transcript · ctrl+o to toggle`. With a permission prompt open it starts with the footer, as idle. A footer read only at the row's start passed a view opened mid-turn for an unrecognized one, so the host pressed Ctrl+O again and main filed Sentry DESKTOP-5K. `[` wrote the conversation out and Ctrl+O brought Claude back in all four. The footer check now accepts a short status and ` · ` ahead of the footer.

The footer is the one part Claude does not document, so it is the part an update can break. If Ctrl+O moves the screen and the footer never shows, the host presses Ctrl+O again so Claude is not left in a view nothing recognizes, answers `unrecognized-view`, and main reports it to Sentry once per agent per launch (`src/main/pty/history-view-report.ts`), with `agent_cli_version` and `place` (`local`, `wsl`, `ssh`). The bar then keeps the on-screen search. A Ctrl+O that moves nothing (a dialog that ignores it) is `did-not-open` and is not reported. A spinner or a status row repaints on its own, so the host takes a second look one poll before the toggle and leaves out the rows that changed between the two looks. At least 3 other rows must change for the screen to count as moved. Measured in a 40-row terminal, a one-turn conversation's view changed 8 rows and one opened mid-turn 37, while a spinner or status row is one or two. A screen whose height changed counts as moved.

Known limits:

- Measured on Windows and Linux. The keys and the footer are Claude's own on every platform, but macOS has not been run.
- The pane shows a snapshot while the bar is open. A permission prompt that opens meanwhile shows only as "dialog waiting" in Claude's footer; the card shows the waiting state as usual.
- A resize or a window change while the bar is open reloads the terminal from what the pty host kept (its 512 KB ring, or the parsed grid and 500 lines), so part of the written-out conversation can drop out until the bar is opened again. The no-matches line reports the real line count.
- The bar asks for the view when it opens over the alternate screen. One opened before the agent enters it (a shell that starts Claude while the bar is up) searches the screen until the bar is closed and opened again.
- The reach is Claude's: the conversation since its last compaction. Anything older is in the Conversation viewer.
- A paired phone streaming the session sees the written-out conversation while the bar is open, since its stream carries every byte.
- A page reload with the bar open sends no close, so the pane keeps the written-out conversation until Ctrl+O in the pane puts Claude back. A closed or crashed window does close it.
