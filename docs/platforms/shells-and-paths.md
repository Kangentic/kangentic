---
type: Reference
title: Shells and paths
description: Shell detection order per OS, how adaptCommandForShell and quoteArg quote for PowerShell, cmd, bash, fish, nushell and WSL, npm .cmd shim launching, Windows cwd fixups, WSL interop limits and agent CLIs installed in a WSL distro (paths, WSLENV, the hook transport, which agents run there), PTY environment stripping (CLAUDE_CODE_*, NO_COLOR, TERM), and config directory locations.
tags: [shells, paths, quoting, wsl, environment]
sources:
  - resource: src/main/pty/spawn/shell-resolver.ts
  - resource: src/main/shared/paths.ts
  - resource: src/shared/utils/shell-quote.ts
  - resource: src/shared/terminal/terminal-paste.ts
  - resource: src/main/pty/spawn/pty-spawn.ts
  - resource: src/main/pty/spawn/fish-start-args.ts
  - resource: src/main/agent/shared/shim-launch.ts
  - resource: src/main/agent/shared/shim-family-key.ts
  - resource: src/main/agent/shared/npm-shim-target.ts
  - resource: src/main/config/paths.ts
  - resource: src/main/agent/shared/exec-version.ts
  - resource: src/main/pty/lifecycle/session-spawn-flow.ts
    title: the adaptCommandForShell call site
  - resource: src/main/pty/spawn/typed-launch.ts
  - resource: src/main/pty/spawn/typed-launch-input.ts
  - resource: src/main/agent/shared/cli-target.ts
  - resource: src/main/agent/shared/wsl-distro.ts
  - resource: src/main/agent/shared/wsl-hook-transport.ts
  - resource: src/main/pty/readers/wsl-hook-inbox.ts
  - resource: src/main/agent/shared/agent-detector.ts
  - resource: src/main/agent/shared/agent-probe-store.ts
  - resource: src/main/agent/shared/cli-identity.ts
---
# Shells and paths

Kangentic runs on Windows, macOS, and Linux. How it picks and adapts each shell, builds paths, finds its config directory, runs under WSL, and strips its own environment from what a terminal inherits differs per platform; native modules and packaging are in [Packaging and security](packaging-and-security.md).

## Shell Resolution

Platform-specific detection order in `src/main/pty/spawn/shell-resolver.ts`:

### Windows

Detection order: pwsh (PowerShell 7) → powershell (PowerShell 5) → bash (Git Bash) → cmd → WSL distros

WSL detection: runs `wsl --list --quiet`, filters out Docker-internal distros. Each distro appears as "WSL: Ubuntu" etc.

### macOS

Detection order: zsh → bash → fish → nushell (nu) → sh

Default: `$SHELL` env var, or zsh as fallback.

### Linux

Detection order: bash → zsh → fish → dash → nushell (nu) → ksh → sh

Default: `$SHELL` env var, or bash as fallback. Final fallback: `/bin/sh`.

## Shell-Specific Adaptations

Adaptations applied during the spawn flow (`src/main/pty/lifecycle/session-spawn-flow.ts`) via `adaptCommandForShell()` (exported from `src/main/shared/paths.ts`):

| Shell | Args | Command Adaptation |
|-------|------|-------------------|
| PowerShell (pwsh/powershell) | `-NoLogo` | `& ` prefix for command execution, on every platform (pwsh can be the macOS or Linux login shell) |
| WSL (wsl -d ...) | Split into exe + args | Leading exe path converted to `/mnt/c/...` (runs the Windows binary via WSL interop) |
| bash/zsh | `--login` | Standard execution |
| fish | `--features=no-query-term` | No login flag; its terminal query is off (see below) |
| nushell (nu) | (none) | No login flag; a quoted command head gets a `^` prefix |
| cmd | (none) | Standard execution |
| Git Bash | `--login` | Leading exe path converted to `/c/...` |

fish 4.1 and later asks the terminal what it supports as it starts, and runs nothing until an answer
comes or 10 seconds pass. Only a terminal on screen answers in Kangentic, so an agent whose terminal
was not open started 10 seconds late (Sentry DESKTOP-2J). `FISH_START_ARGS`
(`src/main/pty/spawn/fish-start-args.ts`) turns the query off, here and on an SSH host. With nothing
answering, `scripts/probe-fish-startup-query.py` measured a typed line at 10.1 s without the flag and
0.04 s with it, on fish 4.6.0, 4.8.1 and 4.10.1. CI's Ubuntu 24.04 has fish 3.7.0, which has no such
query, so CI shows only that an older fish accepts the flag.

- **What it costs.** fish cannot read the background color, so `fish_terminal_color_theme` is
  `unknown` and a theme no longer picks its light or dark variant. Nothing else changed on fish 4.8.1
  with a headless xterm answering: Ctrl+L, history, and a ten-line suggestion on the screen's last row
  were the same with the flag as without. fish's docs also name moving the cursor with a mouse click,
  which never worked here, since fish turns on no mouse tracking in xterm. The user's own
  `fish_features` stay on, and a fish started inside the shell does not get the flag.
- **WSL needs no flag.** ConPTY answers the query itself. On Windows 11 build 26300, fish 4.10.1 in WSL
  started without the flag and with nothing answering on our side, and ran a typed line in 0.4 s.
- **The opt-out is temporary, by fish's own word.** A version that ignores the flag brings the wait
  back, with no error. Run the probe again on a new fish.

The leading-token conversion (`convertWindowsExePath` in `src/main/shared/paths.ts`) recognizes all
three quote forms a command builder can emit: a bare path, a double-quoted path, and the
single-quoted path `quoteArg` produces for unix-like shells. UNC exe paths (`\\server\share\...`)
are normalized the same way.

Bridge paths in hook and status-line commands follow a separate rule: see
[Paths in hook commands](../integrations/agents/claude-code.md#paths-in-hook-commands).

Every spawn that types a command (a task's agent, a Command Terminal, a workflow's agent) additionally prefixes the typed line with the
shell's own clear via `buildSpawnClearPrelude()` (same module): `Clear-Host; ` for the
PowerShell family, `cls & ` for cmd, and `clear; ` for every other shell (bash, zsh, fish, nu,
dash, ksh, sh, WSL, Git Bash - the default arm, not a closed list). On a POSIX shell, a spawn that
has an account's home variables also sets them again after the clear, `export NAME=value; `
(bash, zsh, sh, dash, ksh) or `set -gx NAME value; ` (fish), through `buildEnvReassertPrelude` in
the same module, because a shell's startup file can export another value over the one the PTY was
given (see [Agent accounts](../integrations/accounts.md)). Windows and any other shell get no such
line. The shell then erases its
startup preamble and command echo the instant the command
executes - a real clear in the real byte stream that every consumer (live terminal, scrollback
ring, headless parser, replays, phone) honors natively. This is the source-level guard against
shell/ConPTY updates reshaping their startup bytes (pwsh 7.6 started emitting `\x1b[?25l` and
`\x1b[2J` inside its escape-only startup preamble, which broke every heuristic that keyed on
those markers); see [Output streaming](../architecture/sessions/output-streaming.md#buffering-and-the-scrollback-ring) for the detection layer it pairs
with.

### A command too long to type

A spawn types its command 100 ms after the shell starts, and it does not wait for a prompt: shell
startup has no time bound, and detecting a prompt is the output heuristic the clear prelude exists
to avoid. A shell in its startup files has not reached its line editor, so the tty is in canonical
mode, where the kernel keeps one line up to its limit and drops the rest, the Enter included. The
limit is 1024 bytes on macOS (`MAX_CANON`, see [macOS](macos.md#typed-lines-and-the-1024-byte-limit)) and
about 4 KB on Linux, and a WSL shell runs a Linux tty. So a long command fails only when the shell
is slow: the same 5,848-byte line never reached a stub agent when typed during a slow bash startup
in WSL, and ran when typed after the prompt.

`buildTypedLaunch` (`src/main/pty/spawn/typed-launch.ts`) keeps the typed line under
`TYPED_LINE_BYTE_BUDGET` (900 bytes, Enter and prelude included) wherever the shell reads a POSIX
tty: on macOS and Linux, and in WSL. cmd on Windows has its own budget, and PowerShell and Git Bash
on Windows type the whole line (both below). Past that budget, `performSpawn` writes
the output of `adaptCommandForShell` to a launcher file in the session's
`.kangentic/sessions/<id>/` folder, owner-only since it holds the prompt, and types the prelude
(the clear, then any home re-export) plus a statement that runs the file. The file runs in the same shell the typed line
would have, so a shell's own functions, aliases and environment apply as before.

| Shell | Typed after the prelude | File |
|-------|------------------------|------|
| bash, zsh, sh, dash, ksh, WSL | `eval "$(cat <path>)"` | `launch.sh` |
| fish | `source <path>` | `launch.fish` |
| nushell | `source <path>`, a literal, because `source` is a parser keyword that reads the file while the line parses | `launch.nu` |
| pwsh on macOS or Linux | `. <path>` | `launch.ps1` |
| cmd on Windows | `call <path>`, or the bare path for a folder holding `^` | `launch.cmd` |

A POSIX shell evaluates the file's text instead of sourcing it, for a measured reason. On bash, a
SIGHUP to the shell leaves an agent started from a sourced file running, where it ends an agent
typed at the prompt, and a suspend ends a Linux Claude by exactly that hangup
([Agent absence sweep](../architecture/sessions/agent-absence-sweep.md#how-claude-code-ends-on-linux-measured)).
An agent that outlived its suspend would keep editing its worktree. `eval "$(cat <path>)"` keeps
the agent a job of the interactive shell, so the hangup reaches it as before, and `cat` rather than
`$(< file)` because dash and sh lack that. fish, nushell and PowerShell still source. The round trip
hangs bash, zsh, fish and nushell up and requires a launched agent to end whenever the same agent
typed whole does: with `source`, fish and nushell passed it, so only the POSIX family needed
`eval`. pwsh on macOS or Linux is unmeasured. Its first run never started even the typed-whole
control, so its `. <path>.ps1` form has had no hangup or round-trip check.

A WSL shell gets the path through `toWslPath`, except a session folder on a Windows share or in
another distro. WSL cannot read those, so that shell types the whole command: a sourced path that
does not resolve fails every launch, where a typed line fails only while the shell is slow.
PowerShell and Git Bash on Windows type the whole command: a console has no canonical mode, each
carried 15,769 bytes whole, and a sourced `.ps1` would meet the execution policy. The one exception
is a `.cmd` shim head that cmd would read wrong: past `CMD_TYPED_LINE_BYTE_BUDGET`, or with an
argument holding something cmd acts on at any length (both below). A session with no
output paths (a raw `SESSION_SPAWN`) has no folder to use and types the whole command, as does a
spawn whose launcher write failed, which still works once the shell has reached its prompt.

**cmd has a limit of its own.** Measured through a real ConPTY on cmd 10.0.26200, 8,190 typed
characters ran, and 8,191 printed "The input line is too long." and ran nothing, a `cls` ahead of
it included (Sentry DESKTOP-2D). So cmd keeps typing up to `CMD_TYPED_LINE_BYTE_BUDGET` (7,000
bytes), which leaves most launches unchanged and leaves room for a shim's own text, and past it the
launch moves to `launch.cmd`. The limit counts UTF-16 characters and the budget UTF-8 bytes, which
is never fewer, so it errs safe. An agent's command reaches `launch.cmd` only when its UTF-8 length is past that budget and
its length in characters is at most 8,191, because `performSpawn` refuses an agent's command past
8,191 characters through cmd (later in this section) and a long prompt is typed in after the agent
starts. The
launcher itself was measured to 30,000 characters, and a raw command (`SESSION_SPAWN`), which that
refusal does not cover, gets all of it. `launch.cmd` is not the shape of the other launchers, because
a batch file does not read a line the way a prompt does:

- `adaptCommandForShell`'s output cannot go in as it is, for two reasons.
  - `quoteArg` writes each `%` as `"^%"`, which works only on a typed line. In a batch file percent
    expansion runs first, and `100% and %NOTSET% and %PATH%` arrived as `100NOTSETPATH`.
  - Past 8,191 characters cmd's parser goes on reading the line but no longer knows it is inside a
    quote. A filler of one repeated letter ran 15,769 characters clean, which hid this. A real
    prompt's `<` past that point stopped the launch with "`<` was unexpected at this time", and a
    `&` ended the command and ran the rest of the prompt as a second one. A prompt can come from an
    imported issue, so that is an injection.

  So the launcher undoes the `%` escape, doubles every `%`, and puts a caret on every `"` and
  metacharacter of the arguments, which leaves cmd never inside a quote and with no state to lose.
  cmd removes the carets, so the agent's C runtime reads the quotes as before. Measured to 30,000
  characters, exact, with metacharacters on both sides of the limit and an escape across it in every
  alignment. A `for /f` variable also keeps text from the parser, but it does not work here: past
  8,191 characters once expanded, nothing runs and nothing is printed.
- The file is UTF-8 with no BOM, and starts with `@chcp 65001 >nul`. Without it a batch file is read
  in the console's code page, and `café` arrives as `caf├⌐`. The code page outlives the file (437
  before, 65001 after), and that is accepted. A restore has to read the old page from `chcp`'s
  output, which is worded per locale, and would run after the agent exits, when nothing reads that
  console. The console is the session's alone and ends with it.
- It never runs a `.cmd` or `.bat`. A shim's `%*` line has cmd's limit with the shim's own text
  added, and past it the shim fails with no error at all: through an npm-style shim, 8,000 characters
  ran and 8,388 never did. `resolveShimLaunch` keeps the shim on a cmd host, so `directLaunchOfBatchShim`
  (`src/main/agent/shared/npm-shim-target.ts`) reads the target out of it and the file starts that:
  the `node.exe` beside the shim or `node`, as the shim does, or a binary target directly. A
  pnpm shim sets `NODE_PATH` whenever its install has node paths to add, and pnpm calls a target
  with no shebang directly, so an `.exe` target (Claude Code's npm bin is `bin/claude.exe`) runs
  as an npm shim's does: a native program never reads `NODE_PATH`, where a Node script may, and a
  `.ps1` may start one. A target that is itself a `.cmd` or
  `.bat` shim is read through in turn, up to `MAX_SHIM_HOPS` shims, and the launch starts what the
  last one starts, with `node.exe` looked for beside that one (Sentry DESKTOP-3Y). A `.ps1` target
  starts the PowerShell the shim hands it to, with the shim's own flags, when the shim's text names
  one such start (below).

  **A target with no extension** starts node when the shim's own line hands it to node, read the same
  way (`interpreterLaunchOf`), with any plain flags the shim passes node, which the generator copies
  from the script's first line. The file's name decides nothing: npm, pnpm and Yarn all take the
  program from that line, and the sh script cmd-shim hands to `sh` keeps `target_extensionless`. The
  DESKTOP-3Y recurrence on 0.75.0 was Kilo, whose npm bin is `bin/kilo`, a node script. Read from the published packages, Droid
  (`bin/droid`), Grok (`bin/grok`) and OpenCode up to 1.15.0 (`bin/opencode`, an `.exe` from 1.15.1)
  have the same shape and were refused the same way. The limits of a `.js` target hold, so a pnpm
  shim that sets `NODE_PATH` still gives up.

  **A wrapper that quotes its target in full** (`absolute_path`: scoop's, or a hand-written
  `"C:\tools\claude\claude.exe" %*`) has no target under its own folder, so it is read from its
  program line instead (`wrapperOutcome`). The DESKTOP-3Y recurrence on 0.65.0 was a
  Claude wrapper of this shape, refused on every long prompt. One that quotes its target under a
  variable (`env_var_path`: `"%LOCALAPPDATA%\Programs\codex\codex.exe" %*`) is read the same way once
  the variable is expanded (below). The launch starts:
  - an `.exe` that is the line's program, with nothing else on the line;
  - a `.js`, `.mjs` or `.cjs` behind a bare `node`, or behind a `node.exe` the wrapper quotes in
    full, under a variable or beside the shim, which has to be on disk, and a script with no extension
    on such a line;
  - a `.ps1` through the PowerShell the wrapper hands it to, by the rules below;
  - what a `.cmd` or `.bat` quoted under a variable starts, when it is the only word before `%*`. It
    is read in turn as the next shim of the chain. One that is called, given a flag or written out in
    full keeps `calls_batch`, and one handed to `cmd /c` gives up `target_batch`.

  It is read past only where the wrapper says exactly what it starts. A runner or a flag in front of
  the program, a flag between node and its script, anything after `%*`, two different starts and a
  `%NAME%` that cannot be expanded each give up.

  **A `%NAME%` in the target** is replaced as cmd would replace it (`expandedWrapperPath`). The
  DESKTOP-3Y recurrence on 0.77.0 was a Codex launcher of this shape, refused for a prompt holding a
  cmd operator. A name is matched without case and reads the shim's own `SET` first, then the
  environment the agent is spawned with. That environment is read before the shell starts, so a value
  the shell's own startup file (a PowerShell profile, a `.bashrc`) changes is not seen. cmd expands a
  whole line before it runs any of it, so a `SET` earlier on the start line itself does not count.
  `cmd-launcher-round-trip.test.ts` runs such a launcher through a real cmd and directly, and both
  reach the same script. The path is never guessed. A name with no value, `%NAME:~0,3%`,
  `%NAME:a=b%`, a `!` or `^` anywhere in the written path, a value that holds a `%` (cmd does not
  expand a value twice) or a `"`, and a result that names no drive or share each refuse the start.

  A variable the wrapper sets, its own `PATHEXT` or `_prog` included, and one a shim before it sets
  other than the ones npm's and pnpm's shims set for themselves, is carried into the start when it
  can be (below), and gives up `own_setup` when it cannot. So does any other command beside its
  start: a `call`, a `cd`, an `if`, another program, a pipe or `||` into the program, or
  a `setlocal` with delayed expansion, which would eat a `!` in the arguments (`own_setup`). Its
  other lines may only be `echo`, comments, labels, `title`, `set` and a plain `setlocal` before the
  start, and `echo`, comments, labels, `endlocal`, `exit` or `goto :eof` after it, and a line is
  read command by command, so `@echo off & cd /d C:\work` counts as a `cd`. Unlike an npm shim, a
  wrapper gives up for a variable it cannot carry whatever it starts.

  A shim it cannot read past is not run past the budget, except for an agent's line past it only in
  bytes (below). Such a shim is one it cannot
  read or parse, a target that is gone, a target that is not a program, a Node script or a `.ps1`,
  a target with no extension that the shim's line does not plainly hand to node,
  a `.ps1` the shim does not hand to one PowerShell this can start, a chain past the bound, a
  Node script or `.ps1` whose chain sets `NODE_PATH`, or a wrapper refused above. An agent's start is refused before its PTY (`launchRefusal`, `AgentBatchShimUnresolvedError`) with the card reason a command too
  long for its shell gets, and the report names why the shim gave up (`batch_shim`, for one
  that did not parse `batch_shim_shape`, what its program line looked like, for one with no
  program line `batch_shim_arguments`, `batch_shim_starts` and `batch_shim_lines`, for a `.ps1`
  target `batch_shim_ps1`, which refusal it was, for a wrapper whose target is known `shim_target` and
  `shim_target_kind`, whether its target is on disk and what kind of file it is, and for a `SET`
  it could not carry `batch_shim_variable` and `batch_shim_variable_name`). Sentry
  DESKTOP-3Q and DESKTOP-3R were such starts, which used to type the refusal below and show a
  working agent for 30 to 60 s. A raw command still types `echo The command line is too long.`,
  which reports like cmd's own refusal.
  The launcher does not use a `.ps1` sibling, because `call` keeps the tree as cmd then agent, the
  shape the absence sweep and `exited-root-wait` were measured on. When the file starts a shim's
  program and that program is named bare (`node`, `pwsh`), it takes `.JS` off `PATHEXT` as npm's
  and pnpm's shims do, and that line outlives it as the code page does. A hand-written shim with no
  such line gets it too, so a `pwsh.js` in the task's folder cannot run in the program's place. A
  launch whose head is not a shim gets no such line.

  **A shim whose own target is a `.ps1`** is a different case from that sibling. The DESKTOP-3Y
  recurrence on 0.60.0 was a `claude.cmd` that runs a `.ps1`, and every launch past the budget was
  refused with `batch_shim=target_ps1`, again on each restart. The report carries that word and
  never the shim's text, so which of the shapes below the install had is not known. It came back
  on 0.64.0 as `target_ps1` alone, so a refusal now also sends `batch_shim_ps1`, one fixed word per
  refusal below (`BatchShimPs1Refusal`).
  `powerShellLaunchOf` now reads the shim's own invocation line and the launch starts that: the
  program the shim names (`pwsh` or `powershell`), every flag the shim writes between it and the
  script, then the script and the agent's arguments. Nothing is added, so an execution policy is
  passed only where the shim passes one. The tree is cmd, PowerShell, agent, which is what the shim
  itself makes for a short launch, and `exited-root-wait` looks through both PowerShells. Two
  generators write such a shim, and both name `pwsh` and add only the flags a shebang line holds:
  pnpm's `@zkochan/cmd-shim` for any `.ps1` bin, and npm's `cmd-shim` for a `.ps1` whose first line
  is a `pwsh` shebang. Each runs the `pwsh.exe` beside the shim under `IF EXIST` and a bare `pwsh`
  otherwise, which is the rule here, as it is for `node.exe`. The test fixtures for both are byte
  for byte what pnpm 10.5.0 and npm's bundled cmd-shim 8.0.0 wrote. The pnpm shims captured for
  that carried the `NODE_PATH` block, and a shim that does still gives up: as `node_path` once its
  PowerShell is read, and as `target_ps1` when it cannot be, which is checked first. The third
  shape is a hand-written trampoline such as
  `powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0claude.ps1" %*`. A trampoline may
  also name its PowerShell by a full path, literal or through a variable
  (`"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"`), and the file has to be on disk.
  Each `%NAME%` is read by the same rules as one in a wrapper's target (`pathInFull`, above), the
  chain's own `SET`s first. A program that is one variable (`"%PS%"`) is the value that variable holds
  when the start line begins, never expanded a second time (`programsNamedBy`). A shim this cannot
  repeat exactly keeps `target_ps1`:
  - one that calls the script with no program, as npm's does for a `.ps1` with no shebang (cmd
    hands that to the `.ps1` file association, which is not a PowerShell this can name),
  - one that hands it to another program, or whose lines name two starts (Scoop's picks `pwsh` or
    `powershell` when it runs, so it gives up as `two_starts`, with the shape `absolute_path`),
  - a flag that would need quoting or that holds a `/` (Git Bash rewrites a word that starts with
    one, such as `/NoProfile`, into a path), an argument or a second command of the shim's own
    after the script, a script inside a longer quoted string (`-Command "& ... %*"`), or a program
    path that is relative, names no drive, is not on disk, or holds a name that cannot be expanded,
  - a shim that sets a variable of its own that cannot be carried (below), or one reached through a
    shim that does. Its `batch_shim_ps1` is `own_variable`.

  **A variable a shim sets for what it starts is carried into the direct start.** A wrapper's `set`
  (an endpoint, a config folder, a `PATH` prepend) is meant for what it starts, and a direct start
  would run without it. The DESKTOP-3Y recurrence on 0.66.0 was a Claude `.cmd` that sets one before
  its `.ps1`, refused `own_variable` on every long prompt. `chainVariablesAfter` reads each shim of
  the chain in order, up to the command that starts its program (a `SET` after it runs once the
  program has exited), and skips the names its generator sets for itself first, since npm's and
  pnpm's own sit in `IF` blocks. A `SET NAME=value` or `SET "NAME=value"` is carried when:
  - it sits at the top level: not in a parenthesized block, not in an `IF`, `FOR` or `ELSE` (its own
    command or one before it on the line), not after `&&` or `||`, and not after a `GOTO`, a
    `CALL :label`, a label or an `EXIT`, which may jump past it (`conditional`). npm's shim jumps
    (`GOTO start`) before its own `SET`s, so a `SET` a user added to one refuses. A text scan cannot
    follow the jump. For the same reason, a jump before the start refuses any `SET` written after
    the start, since a `CALL :label` to a subroutine below the start runs it first;
  - it has no `/A` or `/P` (`switch`), and is on neither side of a pipe, which runs it in a cmd of
    its own (`pipe`);
  - its name holds no space, `%`, `!`, `^` or `"` (`odd_name`), checked before its value;
  - its value has no `!` (`delayed_expansion`), no `^` or inner `"`, which cmd would rewrite
    (`caret_or_quote`), and in a bare value no `<` or `>`, which cmd reads as a redirection
    (`redirect`), and no end at a block's parenthesis (`paren_cut`);
  - every `%` reference in its value is known (`unresolved_reference` otherwise): `%~dp0` and
    `%dp0%` are the shim's folder with its separator, `%%` is `%`, and a plain `%NAME%` is an
    earlier `SET` of the chain or the environment the shim inherits, matched without case. A
    reference on one line reads the value the line began with, as cmd expands a whole line at once.
    `%1`, `%~f0`, `%NAME:a=b%`, a variable the generator sets for itself and one the chain unset
    are never known.

  **An empty value is carried as an unset.** `SET NAME=` (or `SET "NAME="`) at the top level removes
  the variable for what the shim starts. The DESKTOP-3Y recurrence on 0.72.0 read `other` for one
  and refused every long prompt. The name goes in `BatchShimLaunch.unset`, a later `SET` of it
  replaces the unset, and an `ENDLOCAL` takes it back. `performSpawn` removes each unset name from
  the PTY's environment in any case, after `buildSpawnEnv`, so main's inherited copy does not come
  back, and drops an adapter variable of that name. `KANGENTIC_TASK_ID` and `KANGENTIC_EVENTS_PATH`
  are never removed. An unset reaches further in a direct start than through the shim: the shell
  the start runs in loses it too, where the shim took it only from its child. So an unset of `PATH`,
  `SystemRoot`, `ComSpec` or `windir` refuses (`empty_value`). pnpm 12's shim, when its text is not
  ASCII, writes `@SET "_PNPM_CODEPAGE="` and `@SET "ERRORLEVEL="` around the start to save and
  restore the console's code page. `_PNPM_CODEPAGE` and `_PNPM_EXIT_CODE` are its own variables and
  are skipped, and the `ERRORLEVEL` unset is carried.

  A `SET` another command runs (`CALL SET`) refuses as `embedded_set`, or as `conditional` when a
  block, an `IF`, a `FOR` or a jump may skip it. A `dp0` set to anything but `%~dp0` refuses as
  `dp0_reassigned`. `other` is kept for a shape none of these names, and no check sends it today.
  An `ENDLOCAL` before the start drops what was set since its `SETLOCAL`, as cmd does. The values go
  in the launch (`BatchShimLaunch.environment`), and `performSpawn` puts them on the PTY's
  environment after the adapter's, as the shim's `SET` would land, and before the task tag and
  `buildSpawnEnv`, so they pass through `childProcessEnv` (`src/main/shared/child-env.ts`) like
  every other child environment. `buildSpawnEnv` keeps a `CLAUDE_CODE_*` or `NO_COLOR` they name
  (`shimSetKeys`): its strip is for leaks from main's own environment, and a wrapper's
  `CLAUDE_CODE_USE_BEDROCK=1` is the user's setting. A name takes the spelling the inherited
  environment gives it (`Path`), so it replaces that variable rather than add a second one, and it
  replaces an adapter variable of the same name in any case. `KANGENTIC_TASK_ID` and
  `KANGENTIC_EVENTS_PATH` are Kangentic's: a shim's `SET` of either, in any case, is left off the PTY,
  so the child never holds a second spelling beside the real one. The environment a reference expands
  against is the spawn's own (`batchShimEnvironmentOf`, main's with the adapter's on top), for the
  launch, the refusal's detail and the launch report alike. A launch typed through the shim carries nothing,
  since the shim sets them itself. The shell keeps the values for the session, as it keeps
  `launch.cmd`'s `PATHEXT` line, and a launcher that cannot be written is typed through the shim,
  which sets them again. For a `.ps1` target a variable that cannot be carried still gives up, and
  the report names its shape (`batch_shim_variable`) and whether it sets `PATH`
  (`batch_shim_variable_name`), never its name or value.

  `own_variable` was checked before the shim's PowerShell was read, so it hid any refusal behind
  it. With the variable carried, the 0.66.0 install may still be refused for another reason
  (`no_program`, `two_starts`), which `batch_shim_ps1` names on its next event. A recurrence with
  another `batch_shim_ps1` word is the next shape to support, not this one failing.

  **Known gap, by decision.** For an npm-shaped shim, a Node script or binary target behind a chain
  that sets a variable that cannot be carried still starts without the chain's variables. Only a
  `.ps1` target, and a wrapper that quotes its target in full or under a variable, gives up for one. Refusing it too was
  weighed and declined: a refusal would block every long prompt on such an install to keep one
  variable it may not need. A script with no extension follows the same rule. npm's shim for a first
  line that sets a variable writes its `@SET` after a `GOTO`, so it cannot be carried, and the
  shim's own `endLocal` drops it before node starts. A refusal would block that shim for nothing.
  Any other command an npm-shaped shim runs beside its start, such as a `cd`, is skipped too, for a
  `.ps1` target as well. The generators' own shims jump, call a label and test for a file, so the
  check a wrapper gets would refuse them all.
- `call` parses its line twice and doubles each caret, so it cannot find a folder holding `^`.
  That one path is typed bare, which runs the same file in the same cmd.

**Known gap.** A child that a Ctrl+C kills while `launch.cmd` runs leaves cmd asking "Terminate batch
job (Y/N)?", and `/exit` typed after it does not clear the question, though a second Ctrl+C does.
An npm shim install has always had this, and past the budget a native install has it too. A child
that reads stdin in raw mode, as a TUI does, takes Ctrl+C as a key and exits with no question, and
Claude is never typed into on Windows. All measured with Node children. Only an agent that is not in
raw mode when its exit sequence arrives can leave the question up, and a kill closes the console
either way.

**Known gap.** A bare `cliPath` override such as `claude` has no extension to read, and cmd resolves
it through PATHEXT, so a shim found that way still runs its `%*` line and fails past the limit. The
launch ends as any other that never started, and a full path avoids it.

**Known gap.** The launch report reads a refusal in English only, as it does every shell failure.
cmd words its own in the system's language, so on another one the launch classifies as `other` and
gets its retry and the generic notice. The sentence a spawn types for itself is always English.

**An npm shim that stayed under PowerShell or Git Bash has the same limit.** It stays when there is
no sibling shim or the execution policy blocks one, and those shells then hand the line to cmd.
Measured with a shell metacharacter in the prompt's tail, up to 8,000 characters ran exact, about
8,050 ran nothing and printed nothing, and from 8,100 cmd printed "The command line is too long."
So past `CMD_TYPED_LINE_BYTE_BUDGET` the spawn types what the shim would have started, read by
`directLaunchOfBatchShim`: node and a script, a binary, or the PowerShell a shim hands its `.ps1`
to, with that shim's flags. Those shells can start it directly, so there is no launcher file. A shim
it cannot read past gets the same refusal as under cmd, from the same budget: before the PTY for an
agent whose prompt cannot be typed in instead, typed for a raw command. Its text is unknown, so a line of 7,000 to 8,000 characters that
might have run is refused rather than left to fail with no error.

The budget is in bytes and cmd's limit in characters. Measured under both shells through an npm shim,
a `.cmd` that starts a `.ps1`, and one whose `.ps1` runs an npm shim, the longest prompt to arrive
was 8,013 to 8,046 characters in ASCII and in Swedish alike, and 8,003 characters of mostly Japanese
text (20,003 bytes) arrived whole. So an agent's line past the budget only in bytes goes through a
shim that cannot be read past, under cmd.exe as under these two
(`TypedLaunch.throughUnreadShim`), unless cmd would act on what PowerShell or Git Bash hands it. Where the prompt can be typed in, it is, and the line never
gets that far (`unreadShimStartOf`). A raw command keeps the refusal.
`cmd-launcher-round-trip.test.ts` types 6,400 characters of Swedish and Japanese through such a shim
at all three shells.

**Such a shim also reads its arguments with cmd's own operators, at any length.** PowerShell
removes its quotes and quotes a native argument again only when it holds whitespace, so an argument
with no space reaches the shim's cmd bare, and cmd acts on any `< > & | ^ %` in it. One with a space
reaches it in double quotes, where cmd acts only on a `%`. Codex's
`hooks.state` trust keys are spelled `C:\<session-flags>\config.toml:...` on Windows, and cmd read
`<session-flags...` as an input redirect: "The system cannot find the file specified." and no agent
(Sentry DESKTOP-4Z, a 6,629-byte line under the budget). Measured with an npm-style shim that prints
its argv, under Windows PowerShell 5.1, pwsh 7 and Git Bash: such a value failed every time, and
arrived intact with a space in it, without its `<` and `>`, or with node at the head. So
`typedPastBatchShim` now takes every line with a `.cmd` head under these shells, before the
900-byte tty budget, which is a POSIX limit. `cmdWouldActOn` reads each argument's value back out of
the text `quoteArg` wrote for the shell (`shellArgumentValues`). A value with no whitespace reaches
cmd bare, so any `< > & | ^ %` in it counts. A value with a space or a tab reaches cmd in double
quotes, where only a `%` counts, since cmd expands `%NAME%` inside quotes too. Every prompt holds a
`<` (`{{task_xml}}` wraps it in `<task>`), and with its spaces it arrives whole: measured through the
same shim at Windows PowerShell 5.1, pwsh 7 and Git Bash, `Fix the <task> & ship` printed exactly.
That stops holding once a value holds a `"`. Git Bash keeps a prompt's `"` and passes it as `\"`,
which cmd does not read as an escape, so every `"` flips its quote state and the text after it is
bare: through the same shim, `Fix "a <b> & c" now` printed "& was unexpected at this time." and ran
nothing. So a `"` in any value makes every value count as bare. Text the reader cannot split counts
as acted on. When cmd would act on something, the line starts
what the shim would have started, as past the budget, so a `%NAME%` in a prompt is no longer
expanded on this route either. A shim it cannot read past, where the prompt cannot be typed in instead, is refused before the PTY with its own card reason, `shim-unreadable` ("Its launcher could not be read, so it could not start safely from
this shell."), and the report says `batch_shim_refused_for: cmd_operator`. Any other line still goes
through the shim, and so does a raw command under the budget, whose operators are the user's.
`codex-hook-overrides.test.ts` types the real Codex command, built with an npm shim at its head, at
both PowerShell hosts and Git Bash and reads the hook values back byte for byte, and types the
quoted prompt above through the shim the same way.

A Windows console has no line limit, but the process the line starts does: 32,766 characters, and
8,191 through cmd.exe. `commandLineLimit` holds both. Linux limits one argument to 131,072 bytes,
in a WSL distro too. `commandFitsShell` measures a built command against these, and `performSpawn`
refuses an agent's command that does not fit
([A prompt too long for its command line](../architecture/sessions/spawn-flow.md#a-prompt-too-long-for-its-command-line)).
It asks `launchRefusal`, which also refuses a launch past the typed budget whose `.cmd` shim cannot
be read past, with the exception above for an agent's line past it only in bytes (`AgentBatchShimUnresolvedError`, with the `batch_shim` tag, `batch_shim_shape` for
one that did not parse or a wrapper that quotes its target in full or under a variable, `batch_shim_arguments`,
`batch_shim_starts` and `batch_shim_lines` for one that never passes `%*` on, `batch_shim_ps1` for a
`.ps1` target, `shim_target` and `shim_target_kind` for that wrapper, and `batch_shim_variable` and
`batch_shim_variable_name` for a `SET` it could not carry), under any Windows shell.
A raw command has no such refusal and types the named one instead. A launch within the budget
reads no shim, so one whose `.cmd` head printed cmd's "cannot find the path" reads it when its
`agent_exited` or `never_started` report is made, with the same tags
([Error reporting](../telemetry/error-reporting.md)).

`tests/unit/typed-launch-round-trip.test.ts` runs both lines through real shells with a controlled
startup delay and asserts what a stub agent received, never the scrollback, since a shell's echo of
a command is not the agent getting it. `tests/unit/cmd-launcher-round-trip.test.ts` does the same for
`launch.cmd` through a real ConPTY in `shell-quoting-windows.yml`, with the real Claude builder's
output, to an `.exe`, past an npm shim and past a shim that runs a `.ps1` through Windows
PowerShell, from folders holding `%`, `^`, a run of spaces and non-ASCII text.

**Git Bash loses part of a long line typed into an idle prompt.** Measured on Git for Windows on
a busy machine while this test was extended: a 9,000 character line typed into a bash already
waiting at its prompt arrived 1,088 characters short in 4 of 15 tries, always that count, with
nothing printed. The same line typed 100 ms after the shell started, which is when a spawn types
and before bash reads anything, arrived whole in 18 of 18, and so did one typed as the prompt
appeared. Windows PowerShell lost nothing at any delay. A spawn types its one line 100 ms after
its PTY starts, while a `--login` bash is still in its startup files, so no launch is known to
lose text this way. The test used to type 1,500 ms after start, which could land in a prompt
already waiting, and now types as the prompt appears, the shape that arrived whole, or after 5 s
for a prompt it does not recognize.
Anything that later types a long line into a Git Bash sitting at its prompt would meet this, and
nothing does today: the launch line is the only command typed into a shell, and a project script
runs as the shell's argument (`resolveScriptInvocation`).

### npm `.cmd` shims under PowerShell and Git Bash

`quoteArg(..., { multiline: true })` keeps a multi-line prompt on one physical input line. For the
PowerShell family it rewrites each newline as a backtick-n escape inside `"..."`, which PowerShell
expands back into real newlines before the agent sees the argument; for POSIX shells and fish the
newlines stay literal inside `'...'`, and nushell gets `\n` escapes inside `"..."`. These hold
only while the shell launches the agent binary itself. An npm-installed CLI resolves on PATH to its `.cmd` shim (`which` walks PATHEXT, which
lists neither `.ps1` nor an empty extension), and running a `.cmd` routes through cmd.exe, whose
command line ends at the first newline: the agent received `<task>` and nothing else (#353).
Measured on Windows PowerShell 5.1, pwsh 7.6, and Git Bash; no encoding survives cmd.exe.

Detection reads the same shims. `which` checks that a shim file exists, never that its target
does, and on Windows it searches the working directory before `PATH`, so a `gemini.cmd` left in a
project root by an uninstalled local package used to shadow the real `%APPDATA%\npm\gemini.cmd`
and report the agent missing. `AgentDetector` now enumerates every match and probes them in
order, spending at most four version probes per name. A `.cmd` / `.bat` / `.ps1` shim whose
`node_modules/...` target no longer exists is skipped without a spawn
(`src/main/agent/shared/npm-shim-target.ts`) and costs nothing against that budget, so a run of
dead shims cannot push the real install out of it. npm's third shim file is extensionless and is
what `which` returns on macOS and Linux, so there the skip does not apply and a dead shim costs
one probe before the search moves on.

A detection result is cached until a re-detect, or until the file it found changes on disk
(below), except a NOT FOUND that rests on a probe failure
that says nothing about the install. Two failures count: a `--version` that exits 0 having printed
nothing, and a pty host that never answered the exec. Both turned up at a preview's boot, with
every agent probed at once. Claude, Qwen, Grok, Agy and Oz came back empty in the same
millisecond, and the same Grok and Agy binaries printed their versions 4.6 s later. Kept, that
NOT FOUND failed the next spawn with "Claude Code not found on PATH". Now the next detection, the
one a spawn runs, probes again. The renderer's agent list is not pushed a correction, so the
status bar and Settings show the miss until the list next loads. A NOT FOUND from another tool's
output, a missing file, or a failed exit is still cached.

A cached CLI is also dropped once its file changed on disk. Before it answers from the cache,
`detect` asks `compareCliIdentity` (`src/main/agent/shared/cli-identity.ts`) whether the path
still resolves to the file that answer was found as: the same real path, device, inode, size and
modified time. Each detector keeps that identity per answer, so a second cache key or a second
detector that found the same path is still dropped after the first one detects again. On `changed` that one entry is detected again live, and the adapter is told
(`onCliReplaced`), so Claude drops the `--help` capabilities it kept for the path. Claude Code's
native installer replaces itself in the background, and after 8 hours up a start typed the path
boot detection had found, which was gone, and so did its retry (Sentry DESKTOP-3Q). A NOT FOUND
that this re-detection reaches is not kept, because an update caught mid-swap leaves nothing on
`PATH` for a moment. A path with no record (a WSL path, a file that could not be read) answers from
the cache as before. The check costs one realpath and one stat per call.

On Windows a start that finds the CLI's program being replaced waits for it. Before it answers,
`detect` asks `isWindowsCliProgramWhole` (`src/main/agent/shared/npm-shim-target.ts`) whether the
path, and the program its npm shim starts, is on disk and, for an `.exe`, begins as a Windows program
does. An npm-installed Claude Code updating itself from 2.1.347 to 2.1.349 took about 4 s, measured
on Windows 11 with npm 11: `claude.exe` was renamed aside for 0.75 s with the shim and the folder still
there, then the folder was gone for 0.14 s, then a 1 KB placeholder that is not a program stood in
for 3.2 s until the package's install script replaced it. A start in any of those three typed a
command that could not run, and no Claude showed as running (#1021). Now `detect` looks for another
install when the found path itself is gone, and otherwise checks again every 100 ms
(`PROGRAM_POLL_MS`) for up to 15 s (`PROGRAM_WAIT_MS`), one wait shared by every start that asks
meanwhile. In the same run, the starts that fell inside the update answered once it ended, with the
new version.

An update cut short never ends. Stopped while `claude.exe` is renamed aside, the updater leaves
only `claude.exe.old.<time>` behind, and closing the terminal it runs in is enough. After 15 s such
an install is NOT FOUND, which is not kept, so the start is refused with "Claude Code not found on PATH"
rather than typed at a shell, and the next start looks again. Kangentic does not repair it:
reinstalling Claude Code does. A list that takes a remembered answer (below) never waits: while a
start is waiting, it shows the answer from before the update. A Refresh does not end the wait of a
start already in it. macOS and Linux never wait.

A launch does not probe to draw its lists. Each probe's answer is kept across launches in
`agent-probe-cache.json` in the config folder (`src/main/agent/shared/agent-probe-store.ts`),
filed under the detector, its version command and the path, with the identity of every file
that decides it: the path itself (resolved through links), an npm shim's target script, and the
program a `versionLaunch` starts. Two answers are kept, a version and "not this agent". A
transient failure never is. `detect(path, { allowRemembered: true })` walks `PATH`, the dead
shim check and the fallback paths as always, and answers a probe from the file only while every
one of those identities is unchanged, so a new install earlier on `PATH`, a removed binary and a
replaced file are all seen at once. A path inside a WSL distro is remembered by path alone,
because a stat over its UNC path starts the distro.

A remembered detection is for display. It is marked `remembered`, kept apart from the live
cache, and `getCachedVersion` never reads it, because a version manager's shim (volta, asdf,
mise) keeps its identity across an upgrade and OpenCode and Qwen build their command line from
the version. Two callers ask for one: the agent inventory and the account cards. Every spawn
path calls `detect` with no options and probes. The first live detection of a CLI that had only
been remembered tells the inventory (`setFirstLiveDetectionListener`), which then reads that
agent's entry from its CLI. See
[Agent inventory cache](../integrations/agents/adapter-types.md#which-agents-a-build-starts-a-cli-for)
for which agents a list starts a CLI for, and the measurements behind it.

Oz's empty output had a second cause that no retry fixes. Warp's `oz.cmd` sets `WARP_CLI_MODE=1`
and runs `warp.exe`, a GUI-subsystem program, and through cmd its output never reaches the pipe:
measured on Warp v0.2026.04.08.08.36.stable_02, `oz.cmd` and `warp.exe` run through cmd both
returned nothing, every time. A detector can name a program to start directly for its probe
(`AgentDetectorConfig.versionLaunch`, run by `execVersion` with no shell), and Oz's detector reads the
`warp.exe` path and the variables out of `oz.cmd` (see [Oz CLI](../integrations/agents/oz-cli.md#cli-detection)).

`resolveShimLaunch` (`src/main/agent/shared/shim-launch.ts`) runs at every spawn chokepoint after
`ensureTrust` and before `buildCommand` (see `.claude/rules/spawn-entry-point-parity.md`). On
Windows with a `.cmd` or `.bat` head it launches the sibling shim native to the host shell
instead, and npm writes both beside every `.cmd`:

| Host shell | Sibling | Gate |
|------------|---------|------|
| PowerShell (pwsh/powershell) | `<name>.ps1` (`& node.exe <bin.js> $args`; a `$args` splat preserves multi-line arguments on 5.1 and 7) | The host's effective execution policy allows scripts: `Get-ExecutionPolicy` is `RemoteSigned`, `Unrestricted`, or `Bypass`, probed once per shell per app run through that same executable with a 5 s timeout; a failed probe counts as blocked. The probe runs without the app's `PSModulePath`: inherited from a pwsh 7 ancestor it makes 5.1 fail to autoload the module that owns `Get-ExecutionPolicy`. Windows PowerShell 5.1 defaults to `Restricted` on client editions, pwsh 7 to `RemoteSigned`, and the two keep separate policies. |
| Git Bash | `<name>` (the extensionless `#!/bin/sh` shim, `exec node <bin.js> "$@"`) | The file exists and starts with `#!`. |
| cmd | none | `quoteArg` already flattens for a cmd host. |
| WSL | none | WSL cannot launch a `.cmd` at all (see [WSL interop](#wsl-runs-the-windows-binary-interop)), and the sh shim would run a Windows bundle under a Linux node. |

With no usable sibling, or under `Restricted` / `AllSigned`, it keeps the `.cmd` head and flattens
the prompt with `sanitizeForPty`, so the whole title and description still arrive on one line
(the reporter's own workaround), and it logs the cause once per shell and path; for the policy
case the fix is `Set-ExecutionPolicy RemoteSigned -Scope CurrentUser` in that host, then an app
restart. Other platforms are untouched, the session row keeps the original prompt, and no adapter
knows any of this: a `.cmd` shim is a Windows packaging fact.

An adapter that caches something per CLI path keys it with `shimFamilyKey`
(`src/main/agent/shared/shim-family-key.ts`): the path without a `.cmd`, `.bat` or `.ps1`
extension, lowercased on Windows. The swap means `buildCommand` can receive the sibling while
discovery ran with the `.cmd`, and both spellings share the key. Codex's hook trust read and
Ollama's reported `--think` levels use it.

Two consequences. The Windows process tree becomes `pwsh -> node` rather than
`pwsh -> cmd.exe -> node` (the background-shell watcher's immediate-parent rule counts both
shapes). And PowerShell's parameter binder consumes a bare `--` before a `.ps1` sees `$args`, so
`quoteArg('--', shell)` emits `"--"` for PowerShell hosts; the quoted form reaches native
commands and cmd.exe as a plain `--` on every route, which is why the Claude, Grok, Ollama, and
Warp builders route their end-of-options marker through `quoteArg`.

### Spawn-time cwd fixups (Windows)

`resolveSpawnCwd()` (`src/main/pty/spawn/pty-spawn.ts`) passes the working directory to node-pty via its `cwd` option, but two Windows shells mishandle certain valid directories at startup. In those cases it returns a `cwdFixupCommand` that the spawn flow writes into the PTY (raw, before the agent command) so the session lands in the real project directory:

| Shell + cwd | Fixup written first | effectiveCwd |
|-------------|--------------------|--------------|
| cmd.exe + UNC path (`\\server\share\...`) | `pushd "<unc>"` (maps the UNC path to a temporary drive letter; cmd refuses UNC cwds), with each `%` escaped by `escapePercentForCmd` | Replaced with home |
| PowerShell/pwsh + bracketed path (`D:\[foo]\bar`) | `Set-Location -LiteralPath '<cwd>'`, escaped by `escapeForPowerShellSingleQuoted` | Left unchanged |

The PowerShell case fixes a Windows PowerShell 5.1 quirk: it treats `[` / `]` in its startup path as wildcard characters, fails to resolve the location, and silently falls back to `$PSHOME` (`C:\Windows\System32\WindowsPowerShell\v1.0`). node-pty's `cwd` is still a valid Win32 directory, so only PowerShell's provider location needs correcting. Applied to the whole PowerShell family (the extra `Set-Location` is harmless in pwsh 7).

## Path Handling

- `toForwardSlash()` - normalizes backslashes to forward slashes for cross-platform CLI commands
- `quoteArg(arg, shell?, { multiline? })` - shell-aware quoting: single quotes for POSIX shells (bash, zsh, sh, WSL), double quotes for PowerShell and cmd, each escaped by its own rules (see `escapeForDoubleQuotedShell` below), and a form of their own for fish and nushell (see `quoteForFish` and `quoteForNushell` below). The shell parameter is explicitly passed in all spawn calls so quoting always matches the target shell. Falls back to platform detection when shell is omitted. `{ multiline: true }` keeps newlines in prompt-style content (literal inside `'...'` for POSIX shells and fish, `\n` escapes for nushell, backtick-n escapes for PowerShell, flattened for cmd); a bare `--` is emitted as `"--"` for PowerShell hosts. See [npm `.cmd` shims under PowerShell and Git Bash](#npm-cmd-shims-under-powershell-and-git-bash) for the one place that contract does not reach on its own.
- `escapeForDoubleQuotedShell(text, isCmd)` (`src/shared/utils/shell-quote.ts`) - what `quoteArg` puts inside `"..."`, and the reason cmd and PowerShell are not one branch. They disagree about the backslash. cmd hands the raw command line to the target's C runtime, which reads `\` as an escape in a run immediately before a quote, so that run is doubled or a trailing backslash swallows the closing quote; backtick and `$` are literal there and must NOT be escaped, or the agent receives them doubled. PowerShell is the reverse: backtick is the escape character and `$` starts an expansion, while `\` is not special and escaping it would deliver a doubled path separator. PowerShell also ends a double-quoted string at the curly double quotes (U+201C, U+201D, U+201E), so each is doubled. Left bare at a pwsh 7.6 prompt, a task description holding one reached the agent split in two, and a `;` after it ran as a second PowerShell command. A backtick escape was rejected: Windows PowerShell 5.1 at a ConPTY prompt drops these characters from typed input, which left the backtick to turn the next `t` or `n` into a tab or newline. Both branches write an ASCII `"` in the content as `'`, because no escaped quote is safe on all three shells. A model or effort override is free text that a committed `kangentic.json`, a board profile or an MCP call can set, and a `\"` in one lets a `;` or `&` run a second command. So a literal `"` never reaches an agent through a Windows double-quoted argument, the same trade the prompt builders make. The doc comment carries the measured round-trip tables (pwsh 7.6.6, Windows PowerShell 5.1.26100, cmd.exe), including each rejected quote escape and the trailing-backslash case with no answer that is right on both PowerShell hosts.
- `quoteForNushell(text)` and `quoteForFish(text)` (`src/shared/utils/shell-quote.ts`) - the two unix-like shells that do not quote like POSIX sh, picked by `isNushellShell` and `isFishShell`, which match the program's basename (a substring match on `nu` also caught a bash under `/opt/menu/`, which then lost `--login`). nushell's single-quoted strings have no escapes, so the POSIX `'\''` for an apostrophe was a parse error ("Unclosed delimiter", measured on nushell 0.116.0) and every prompt holding one failed to start. `quoteForNushell` writes a double-quoted string instead, escaping only `\` and `"` (a plain `"..."` does not interpolate, and nushell rejects an unknown escape), with newlines and tabs as `\n` and `\t`. nushell also runs a quoted command head only behind `^`, so `adaptCommandForShell` adds one there. fish reads `\\` and `\'` inside single quotes, so the POSIX form lost one of two backslashes and left the quote open after a trailing one; `quoteForFish` backslash-escapes every `\` and `'`. The renderer's `quoteForShell` uses both for a dropped path.
- `escapeForPowerShellSingleQuoted(text)` (`src/shared/utils/shell-quote.ts`) - doubles `'` and the four curly single quotes (U+2018 to U+201B, which PowerShell also ends a single-quoted string at). The `Set-Location` cwd fixup uses it. Doubling only `'` left a path holding a curly apostrophe as a parse error on both hosts.
- `escapePercentForCmd(text)` (`src/shared/utils/shell-quote.ts`) - the cmd-only step `quoteArg` runs after `escapeForDoubleQuotedShell`, and that `quoteForCmdShell` (`src/main/agent/shared/cli-print.ts`) runs for a headless `.cmd` shim launched through `shell: true`. cmd expands `%NAME%` even inside double quotes. Doubling to `%%` does not help, because that escape belongs to batch files, and both routes type a command line instead (the interactive prompt, and `cmd /d /s /c`). There `%%PATH%%` arrives as `%<value>%`. Each `%` is written as `"^%"` instead, and the backslash run before it is doubled so the inserted quote is not read as an escaped one. Any `%name%` pair cmd then forms names a variable that starts with a quote, which none does, and cmd strips the caret because it sits outside the quotes. The renderer's `quoteForShell` does not use it, because a dropped or pasted path usually lands in an agent's input box, where `"^%"` would be literal text. The doc comment carries the measured table (piped stdin, a ConPTY prompt, `shell: true`, and an npm-style `.cmd` shim, which parses the arguments a second time).
- `quoteCmdExecutable(path)` (`src/shared/utils/shell-quote.ts`) - quotes an executable as the head of a command line cmd.exe parses, with the `%` escape. `spawnCli` and every Windows `exec` of a detected agent CLI (`execVersion`'s shell path and the adapters' capability probes) use it, because cmd expands a `%NAME%` in the head too and then cannot find the path. The one exception is a detector's `versionLaunch` program, which `execVersion` starts directly with `execFile` and no shell, so cmd never parses that path. `tests/unit/shell-quote.test.ts` scans `src/main` and fails on an `execAsync` command head that is quoted by hand instead.
- `isBareShellToken(text)` (`src/shared/utils/shell-quote.ts`) - true when every supported shell reads the text as one literal word without quotes (letters, digits and `._/:-`). `quoteArg` and the renderer's `quoteForShell` leave such text unquoted. The Aider adapter uses it for the paths inside its `--notifications-command`, which Aider runs through its own shell (cmd.exe on Windows, `/bin/sh` elsewhere). A bare path needs no inner quote. Any other path gets `"` under a unix-like shell and `'` under pwsh off Windows. On Windows, under PowerShell or cmd, a path that is not bare drops the `--notifications` and `--notifications-command` pair, since the `"` cmd needs cannot cross a Windows double-quoted argument. So does a path holding `"`, `$` or a backtick under a unix-like shell. Aider still starts, and its prompt regex stays the idle signal.
- The live round trips behind these escapes run in `tests/unit/command-builder.test.ts` (`quoteArg` typed at a cmd prompt and at each PowerShell host), `tests/unit/aider-adapter.test.ts` (the Aider notifications command at each host) and `tests/unit/auto-name-clean.test.ts` (`spawnCli` and `quoteForCmdShell` through a `.cmd` shim), on the rig in `tests/unit/helpers/shell-argv-probe.ts`. They need a real cmd.exe and PowerShell, so the Linux unit tier skips them and `.github/workflows/shell-quoting-windows.yml` runs them on Windows when the escapes, `cli-print.ts`, the Claude, Aider or Qwen command builder, or their tests change. The same workflow runs the hook and status-line round trips, which hand each CLI's bridge commands to the shell that CLI runs them in, whenever `hook-utils.ts`, `workspace-bridge-copy.ts`, a bridge, a hook manager or their tests change (see [Paths in hook commands](../integrations/agents/claude-code.md#paths-in-hook-commands)). The nushell and fish round trip in `tests/unit/command-builder.test.ts` types the Claude builder's output, with the agent at a quoted path, into each shell (`typeAtPosixShell`); `.github/workflows/shell-quoting-posix.yml` installs fish and a pinned nushell on Linux and requires both. nushell's parser is the same on Windows, so a Windows machine with `nu` on PATH runs the nushell half too, with node and the argv printer as the quoted head; fish has no native Windows build. The cwd fixups above have string pins only, in `tests/unit/pty-spawn.test.ts`. Their round trips were measured by hand, and `pushd` is a cmd builtin with no C runtime parse, so it lands in the folder only because Windows collapses the doubled backslash the `%` escape writes before a `%`.
- `src/shared/utils/shell-quote.ts` also owns the shell predicates and `sanitizeForPty`, which `src/main/shared/paths.ts` re-exports. The split exists so the renderer can share the real escaping (`quoteForShell` in `src/shared/terminal/terminal-paste.ts`, used by drag-drop, image paste and main's paste of a phone's uploads): `paths.ts` imports `node:path` and cannot enter that bundle. `quoteForShell` shares the escaping but not `quoteArg` itself, since `sanitizeForPty` would collapse consecutive spaces in a real path.
- `isPowerShellShell(shell)` - the PowerShell-family predicate (`powershell` / `pwsh` substring after nushell and fish are ruled out by program name, so a `nu` under a `pwsh-tools` directory is not PowerShell; the negation `isUnixLikeShell` applies) shared by `adaptCommandForShell`, `buildSpawnClearPrelude`, `resolveShellArgs`, `resolveSpawnCwd`, `quoteArg`, and `resolveShimLaunch`.
- Git Bash: paths like `C:\Users\...` become `/c/Users/...`
- WSL: paths like `C:\Users\...` become `/mnt/c/Users/...`
- `adaptCommandForShell()` - adds the `& ` prefix for PowerShell commands on every platform (without it pwsh reads a quoted head followed by flags as a parse error), the `^` prefix for a quoted head under nushell, and on Windows for unix-like shells (Git Bash, WSL) converts the leading Windows exe path to POSIX form via `convertWindowsExePath()`, which handles bare, double-quoted, and single-quoted leading tokens (a quoted token stays quoted with the same quote character even without spaces, so shell-active path characters like `&` remain inert in the target shell)

## Config Directory Locations

| Platform | Default Path |
|----------|-------------|
| Windows | `%APPDATA%/kangentic/` |
| macOS | `~/Library/Application Support/kangentic/` |
| Linux | `$XDG_CONFIG_HOME/kangentic/` (defaults to `~/.config/kangentic/`) |

Overridable via `KANGENTIC_DATA_DIR` environment variable.

## WSL Support

- Detection: `wsl --list --quiet` with 5s timeout
- Docker filtering: distros starting with `docker-` are excluded
- Shell spec: stored as `wsl -d Ubuntu` etc., split into exe (`wsl.exe`) + args (`-d Ubuntu`) at spawn time. The `.exe` extension is appended deliberately: node-pty's ConPTY executable search cannot resolve the extension-less bare name (the session exits -1 with no output)
- Path conversion: the leading exe path of the agent command is converted to `/mnt/c/...`; the agent command itself is written into the PTY after the shell starts, never passed in argv

A WSL shell can run an agent two ways. With a Windows CLI path, the shell runs the Windows binary through interop (next subsection). With a CLI path into the distro itself, the CLI runs there as a Linux process (the subsection after it).

### WSL runs the Windows binary (interop)

Converting the CLI path to `/mnt/c/...` launches the **Windows** agent binary through WSL's
binfmt interop, which can only execute PE `.exe` files. npm-installed `.cmd` / `.bat` shims
cannot be launched from inside WSL (Git Bash can run them; WSL interop cannot), so users on WSL
need the agent's native `.exe` install. Every path argument stays a Windows path, which is right
for a Windows binary. CLI detection resolves on the Windows host, identically for every shell, so
a CLI installed inside the distro is used only when its CLI path names it.

### A CLI installed in the distro

A CLI path of the form `\\wsl$\<distro>\...` or `\\wsl.localhost\<distro>\...` in the agent's CLI Path row
(per project, see [Settings panel](../settings/settings-panel.md)) names a CLI installed inside that
distro, and the CLI runs there (#286). Only on Windows (`parseWslCliPath`), and only for an
adapter that declares `supportsWslCli`; for any other the row shows "No WSL support"
(`unsupportedTarget`). Which agents declare it is in the table below.

- **Detection** never stats the share. The version probe runs `wsl.exe -d <distro> -e env PATH=<interactive PATH> <linux path> --version`, and a failure shows its own error under the row (`detectionError`).
- **Distro facts** (`wsl-distro.ts`) are read once per distro and kept until Re-detect. The user's own shell runs interactively and prints its environment between two markers, so rc output around it is ignored and a version-managed node is on its PATH (Ubuntu's `.bashrc` returns early for a non-interactive shell, and nvm appends below that guard). Only PATH, HOME and `WSL_ENV_KEYS` (agent home overrides such as `CODEX_HOME`, and the XDG base directories) are parsed, and the rest of the capture is never logged or stored: a distro's environment can carry the user's forwarded secrets. A second call prints the home and the root as Windows paths and the networking mode (`wslinfo`). A failed read is not kept, so a distro still booting answers next time.
- **The target** is resolved once per spawn at each build site (`resolveCliTarget`) and carried on `CommandOptions.cliTarget`. The session's shell is `wsl -d <distro>` whatever shell is configured (`shellForTarget`). The session row keeps it as `cli_target`: the distro's homes, its agent home overrides and the CLI's own path, so a reader after the session finds the CLI's files with no call into the distro (`placeOfRecord`, see the [`sessions` table](../database/session-tables.md#sessions-table)). A null target is this machine, and every helper then returns what the code did before targets existed.
- **Paths:** every path handed to the CLI goes through `cliPathForTarget` (`/mnt/c/...`), and every file Kangentic reads or writes in the distro through the home's share path or `hostPathForTarget`. Reading a stopped distro's share starts it, so a reader nobody asked for skips a stopped distro (`mayReadPlaceUnattended`) and reads it on a later pass.
- **Environment:** a distro sees a Windows variable only when `WSLENV` names it. `performSpawn` lists every variable the adapter's `buildEnv` set (`/u`), and `KANGENTIC_EVENTS_PATH` and `KANGENTIC_WSL_HOOK_DIR` with `/up`, so those two arrive as distro paths. A run outside a terminal (`--help`, a model list, a title summary, a Knowledge Graph answer) starts `wsl.exe -d <distro> -e env PATH=<interactive PATH> <linux cli> <args>` (`cliInvocationForTarget`, `execCliForTarget`), with its variables in `WSLENV` and never in argv, so a token never shows in the distro's process list. A variable the run unsets is passed as `env -u <name>` instead, because `WSLENV` cannot carry an absence and a `WSLENV` the user already exports still forwards the Windows value (a Claude run on the stored login unsets `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN`, see [Claude Code](../integrations/agents/claude-code.md#headless-runs-on-the-stored-login)).
- **Hooks:** a distro may have no node, and Kangentic's bridges are node scripts, so a distro CLI's hooks run one POSIX `sh` script that only publishes files (the WSL hook transport, `wsl-hook-transport.ts`), written into the session's `wsl-hooks/` folder at spawn. Its `event` mode writes one file per call into `inbox/` under a temporary name and renames it; `reply` publishes a request and prints the answer (plan approval, the background shell hint, the browser policy, a Design agent's file edits, and `session-start-context`, the fixed reply that tells a moved Claude its account), or nothing when none comes in time, so the CLI asks the user (a Design agent's file edit is refused instead, with exit 2), and then removes its request so Kangentic never answers it late; `status` renames the status line's JSON over `status.json`; `mcp` is the stdio bridge to the MCP server, whose URL is its argument or `KANGENTIC_MCP_URL` (with neither, it lists no tools). Kangentic ingests the files with the bridges' own logic (`WslHookInbox`) and is the only writer of `events.jsonl` for a CLI whose hooks go through the transport (OpenCode's plugin appends its own). Measured over the Windows drive from Ubuntu: sixteen parallel hooks appending to one shared file kept 158 of 640 records whole, where a file per call kept 640 of 640 at about 13 ms a hook. The script is a constant, not a shipped file: a CRLF checkout would break `sh`, and the distro cannot read into the asar. A CLI whose hook command every session in a folder shares names a per-folder copy (`copyWslHookScriptInto`), which finds its session through `KANGENTIC_WSL_HOOK_DIR`.
- **MCP:** on mirrored networking a distro reaches the server's loopback URL. On WSL's default NAT network it cannot, so the session gets the script's `mcp` bridge, which Kangentic relays to the loopback server. See [How the MCP server works](../integrations/mcp-server/how-it-works.md).
- **Leftover processes:** the in-distro reap runs in each distro a task's CLI ran in, read from `cli_target` (see [Process reaping](../architecture/worktrees/process-reaping.md)).
- **Not covered:** a project stored inside the distro. Kangentic's git, worktrees and session files run on Windows against the project path, and Windows change notifications over the share are unreliable, so projects stay on a Windows drive. Where the share cannot be watched at all, the Changes panel re-reads every 10 s instead. Git for Windows refuses such a folder as another user's until it is listed in `safe.directory`, and the base branch picker shows git's refusal with the command to run. Kangentic never adds it.

| Agent | Runs from a distro | Run against a real distro install |
|-------|--------------------|-----------------------------------|
| [Claude Code](../integrations/agents/claude-code.md) | Yes | Yes |
| [Codex CLI](../integrations/agents/codex-cli.md) | Yes | No |
| [Aider](../integrations/agents/aider.md) | Yes | No |
| [Antigravity CLI](../integrations/agents/antigravity.md) | Yes | No |
| [Cursor CLI](../integrations/agents/cursor-cli.md) | Yes | No |
| [Droid](../integrations/agents/droid.md) | Yes | No |
| [Gemini CLI](../integrations/agents/gemini-cli.md) | Yes | No |
| [GitHub Copilot CLI](../integrations/agents/copilot-cli.md) | Yes | No |
| [Goose CLI](../integrations/agents/goose-cli.md) | Yes | No |
| [Grok Build](../integrations/agents/grok-build.md) | Yes | No |
| [Ollama](../integrations/agents/ollama.md) | Yes | No |
| [OpenCode](../integrations/agents/opencode.md) | Yes | No |
| [Oz CLI](../integrations/agents/oz-cli.md) | Yes | No |
| [Qwen Code](../integrations/agents/qwen-code.md) | Yes | No |
| [Kimi Code](../integrations/agents/kimi-code.md) | Yes | No |
| [Kilo CLI](../integrations/agents/kilo-cli.md) | No (not supported) | n/a |

Each "No" in the last column is an adapter built from its CLI's own docs and pinned by unit tests: `tests/unit/wsl-adapter-parity.test.ts` builds every distro-capable adapter's command for a NAT distro and fails on a drive or share path, the token in argv, or a missing transport folder, and `tests/unit/wsl-adapter-headless-runs.test.ts` fails a headless run that starts anything but `wsl.exe` for a distro path. Each agent's doc has a WSL section with what was taken from docs.

## Environment Stripping and Defaults

When spawning PTY sessions, `buildSpawnEnv` (`src/main/pty/spawn/pty-spawn.ts`) strips `CLAUDECODE`
and every `CLAUDE_CODE_*` identity marker from the merged environment. Kangentic is often launched
from inside a Claude Code session, and those markers would otherwise re-parent the spawned agent to
the launching session, so a later `--resume` finds nothing. A Kangentic-spawned agent must always be
a clean top-level session. `ANTHROPIC_*` keys (BYOK / API auth) are deliberately left untouched.

One exception covers both strips. A `CLAUDE_CODE_*` variable or a `NO_COLOR` that a `.cmd` shim sets
for what it starts is kept when the launch starts that target directly (`shimSetKeys`, see
[A command too long to type](#a-command-too-long-to-type)). The shim's `SET` is the user's setting,
not a leak from main's environment.

Five keys are keeplisted, none an identity marker, so none can re-parent a session.
`CLAUDE_CODE_ALT_SCREEN_FULL_REPAINT` and `CLAUDE_CODE_SCROLL_SPEED` are always kept. Three are kept
only for a spawn that passes one, and a WSL shell lists them in `WSLENV`: `CLAUDE_CODE_NO_FLICKER` and
`CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN` (the renderer variables from `rendererEnvironment`, a user's
own opt-out included; one in Claude's settings beats either), and `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG` (`accountDialogEnvironment`, see
[Claude's account prompt](../integrations/accounts.md#claudes-account-prompt)). An explicit value
already present in the environment always wins for each, and non-Claude agents ignore them.

`FORCE_HYPERLINK=1` is not a `CLAUDE_CODE_*` key, so nothing strips it. The Claude adapter sets it
(`hyperlinkEnvironment`), and a WSL shell lists it in `WSLENV` too. A user's own value wins, `0`
included. A Claude installed in a WSL distro takes no value from this machine, so a value for it goes
in the distro's shell profile, which runs after `WSLENV` sets it. Claude's tool shells inherit it. `supports-hyperlinks` reads it ahead of its TTY check, so a
tool built on that package prints OSC 8 into a pipe or a redirected file there, and Claude hands
those bytes to the model unstripped (measured on 2.1.319). See
[Terminal links](../architecture/sessions/terminal-ownership.md#terminal-links).

Kangentic sets neither `CLAUDE_CODE_ALT_SCREEN_FULL_REPAINT` nor `CLAUDE_CODE_SCROLL_SPEED`. Both
stay the CLI's own, and the keeplist is there so a value the user exports still reaches the agent.
Until 2026-12-01 Kangentic set `CLAUDE_CODE_ALT_SCREEN_FULL_REPAINT=1` on Windows, against a
fullscreen renderer that dropped rows on a fast or deep wheel scroll (anthropics/claude-code#83714).
Claude Code 2.1.334 no longer does, measured with full repaint on and off, so the default came out
with the other workarounds ([Output streaming](../architecture/sessions/output-streaming.md)). A
`CLAUDE_CODE_SCROLL_SPEED` default of `3` was shipped and reverted the same day in 2026-08, and the
owner chose to leave scroll speed to the user.

`NO_COLOR` is stripped too, but only when the merged environment also carries `CLAUDECODE`. Claude
Code exports `NO_COLOR=1` into its tool shells alongside `CLAUDECODE`, so a dev/preview Kangentic
launched from inside a Claude Code session would otherwise force-dim every color-capable CLI in
every agent PTY. A `NO_COLOR` present without `CLAUDECODE` is a deliberate user preference and
passes through untouched, as does an explicit per-spawn `NO_COLOR` supplied by a caller.

`KANGENTIC_MCP_URL` and `KANGENTIC_MCP_TOKEN` are stripped when they come from main's own environment
and the spawn does not set them. A Kangentic started from an agent's terminal inherits that
session's server, and passed on it would give every session and shell here that connection, one with
the MCP server turned off included. An adapter that wires the relay sets both in the spawn's own
environment (`MCP_RELAY_KEYS`), and those pass.

`buildSpawnEnv` also defaults `TERM=xterm-256color` when the merged environment has no TERM (an
empty TERM counts as absent). node-pty turns the `name` spawn option into the child's TERM only on
POSIX; its Windows path never writes TERM, so a child of a PowerShell-launched Kangentic would see
no TERM at all and capability-detecting TUIs (Antigravity's agy) render monochrome. The default
gives Windows children the same environment POSIX children already get; an explicit TERM in the
environment always wins.

The Claude `/model` picker fallback (`model-picker-probe.ts`) does not use `buildSpawnEnv` and sets
`TERM=xterm-256color` unconditionally instead of defaulting it. Its PTY's terminal is Kangentic's
own `VirtualScreen` grid, so a user's TERM describes a terminal it is not. TERM matters to it for
the glyph, not for color: Claude Code draws its prompt and select-row markers with the `figures`
pointer, `❯` only when its Unicode check passes, and on Windows that check reads only the
environment (`WT_SESSION`, `TERM_PROGRAM=vscode`, `TERM=xterm-256color`, and a few others). A
packaged app started from the Start menu has none of them, so the CLI drew `>`, the probe's wait
for `❯` timed out, and the pickers lost their Latest group. `npm start` from Windows Terminal
inherited `WT_SESSION`, which is why the dev build never showed it.

`COLORTERM` and `TERM_PROGRAM` are deliberately not defaulted, even though VS Code's integrated
terminal exports both unconditionally. Claude Code already selects truecolor from
`TERM=xterm-256color` alone (measured 2026-08-28 at claude 2.1.250: 222 truecolor SGR sequences,
zero indexed, with COLORTERM absent), so a `COLORTERM` default would change nothing. `TERM_PROGRAM`
is host identity that the CLI's DECSTBM capability gate enumerates among its inputs, so a fake
host name could reopen the gate that `scrollRegionSuffix()` in `headless-frame.ts` guards against.

## See Also

- [Shell Resolution](../architecture/system-overview.md#shell-resolution) -- overview in architecture doc
- [Developer Guide](../contributing/developer-guide.md#packaging) -- build and package commands
