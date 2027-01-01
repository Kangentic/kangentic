---
type: Reference
title: Agent absence sweep
description: How the bg-shell watcher's process-tree sweep retires a session whose agent exited under a surviving shell, the start bound a launch with no sign its agent ran waits for (and the slow-shell measurement behind it), why a Command Terminal ends but a task stays resumable, the WSL exclusion, how a session on an SSH host is judged without a tree, and the measured Claude exit paths (console close, hangup, Esc sequence).
tags: [sessions, agent-exit, process-tree, command-terminal, claude]
sources:
  - resource: src/main/activity-engine/background-shell/watcher.ts
  - resource: src/main/activity-engine/background-shell/process-tree.ts
  - resource: src/main/pty/session-manager.ts
    title: isAgentAbsenceCandidate, retireAgentlessSession, launchStartBoundMs, armLaunchStartBound, armUnrunLineLook, checkPendingLaunchOutput, canTreeJudgeAgent, judgesByIdentifiedOutput, isHostLaunchFailureIdentified, isHostPromptBack, isOnSshHost, armUnjudgedLaunchCheck, noteLinkRestored, getLaunchOutput and noteAgentProcessBeforeEnd
  - resource: src/main/pty/session-registry.ts
    title: launchFailureIdentifiedAt, lineWaitOver, startSlow, agentCliPath and agentProcessAtEnd
  - resource: src/main/pty/agent-launch-report.ts
  - resource: src/main/pty/host/agent-process-presence.ts
  - resource: src/main/pty/lifecycle/agent-output-tracker.ts
    title: AGENT_START_CEILING_MS and UNRUN_LINE_CEILING_MS
  - resource: src/main/pty/launch-output-class.ts
    title: shellLineStateOf
  - resource: src/main/pty/buffer/pty-buffer-manager.ts
    title: ownOutputStartIndex
  - resource: src/main/ipc/helpers/resume-miss.ts
  - resource: src/main/agent/shared/user-setup-failure.ts
  - resource: src/main/pty/host/dead-root-orphans.ts
  - resource: src/main/pty/spawn/exited-console-input.ts
    title: writeToExitedConsole, releaseConsoleInput and guardConsoleInput
  - resource: scripts/probe-claude-exit-paths.js
  - resource: scripts/probe-claude-exit-paths-linux.py
  - resource: scripts/probe-conpty-exit-race.js
  - resource: scripts/probe-powershell-slow-shell-typed-line.js
---
# Agent absence sweep

Kangentic spawns a SHELL and writes the agent CLI command to its stdin, so the agent CLI is a
CHILD of the PTY root, never the root itself (`getSessionRootPid` returns `session.pty.pid`). When
the CLI exits on its own - a user typing `/exit`, a CLI crash, a launch that fails - the shell
survives, the PTY never fires `onExit`, and nothing marks the session finished. The record stays
`running` with `suspended_at` and `exited_at` NULL, the status bar counts a phantom agent, the card
reads active, and the bottom panel keeps a tab (its tab set is `status === 'running'`,
`derivePanelSessions`).

`assessResumeConversation` (see [Resume](resume.md#a-resume-the-cli-cannot-serve-starts-fresh-instead)) removed the two common triggers. The general case is closed by an
**agent-absence sweep**, a third tier of the bg-shell watcher
(`src/main/activity-engine/background-shell/watcher.ts`). The watcher is already registered for
every spawned session, already holds each session's root PID, and already takes one shared process
snapshot per cycle, so the sweep adds no new subsystem.

## Deciding the agent is gone

**No descendant process means no agent.** That is agent-agnostic, so it needs no adapter
capability and no agent-name branching. Two things make it correct rather than merely plausible:

- **The predicate is any-descendant, not shell-like.** `hasNoNonConsoleDescendants`
  (`process-tree.ts`) deliberately does NOT reuse `filterTopmostShellLikeDescendants`, which exists
  to HIDE the `cmd.exe` shim an agent CLI is often launched through - the opposite of what this
  question needs. Measured live: a real session tree is `pwsh -> cmd.exe -> node`, and the
  shell-like filter would treat that `cmd.exe` as a helper.
- **Console hosts are filtered as defense in depth.** Measured across three live instances, all
  nine ConPTY session shells had their `conhost.exe` parented to the ELECTRON caller (a sibling,
  not a descendant), so a bare shell's descendant set really was empty and a plain emptiness check
  would have sufficed. The filter is kept because console-host parenting is an unspecified Windows
  detail that varies by console host and launch path, and the failure is asymmetric: one stray
  console host would silently disable the sweep for that session forever, while filtering costs
  ~0.3us per cycle for a whole fleet.
- **A false positive is worse than the phantom**, so five guards must all hold: the PTY root itself
  alive (otherwise this is ordinary root death); a HEALTHY probe, reusing the watcher's existing
  discriminator that the snapshot must contain the verified-alive root (an empty or partial
  snapshot means the probe failed, not that nothing is running); two consecutive confirmations;
  past a 30s spawn grace; and the session being a `SessionManager`-approved candidate.

`SessionManager.isAgentAbsenceCandidate` owns every session-shaped arm, so the watcher needs no
session knowledge. It requires a `running` session with a live PTY, an agent adapter, a non-WSL
shell (`parseWslShellSpec`, the same detector the spawn uses), a session not on an SSH host (that
session has its own arm, [below](#a-session-on-an-ssh-host)), an elapsed spawn grace, and, for a
launch that never showed its agent ran, the start bound (below). A slow-STARTING agent is not
excluded by the grace and does not need to be - its process exists, it just has not drawn yet,
which is exactly why the process tree is a safer signal than a first-output timeout. A
slow-starting SHELL is another matter: its agent has no process yet either.

## A board launch's start bound

A shell still in its profile, or still taking in the typed line, shows the same empty tree as an
agent that exited. Through 0.56.0 only a Command Terminal waited for that; a task was judged at the
30s grace. On one install (Sentry DESKTOP-2E and DESKTOP-2G) a Windows PowerShell 5.1 held every
board launch past the grace: each was judged `never_started` about 32s after its spawn (the grace
plus two 2s cycles, since another session's background shell kept the watcher enumerating),
paused, and retried, and the retry got the same 30s. The task stayed paused with its prompt
undelivered. A later retry on the same install ran its agent 14s after spawn.

So every launch now waits the same way. Past the grace, a session is a candidate when its agent
made a sign of its own (`hasAgentOwnRunEvidence`: its SessionStart, its first alt-screen entry, a
hook line or an event of its own, an id it reported), or its start bound has passed (`AGENT_START_CEILING_MS`, 2 minutes, declared in
`agent-output-tracker.ts`, or later for a line that ran late or has not run yet, both below), or its output already names a
cause (`launchFailureIdentifiedAt`). A launch that failed in words the classifier knows is still
judged at the grace: a conversation the CLI could not find, a line the shell refused as too long, a missing
command path. `checkPendingLaunchOutput` reads the launch's own output once at the grace (a timer
armed at spawn) and again on new output after it, one read at a time. After each read it waits 2s,
or half the time the launch has spent past the grace if that is longer, so an agent with no hooks
that streams output for the whole bound costs about ten reads. The wait stops growing at 45s. "Own" is `getLaunchOutput`: the raw
ring without the bytes a retry or resume carried over from the session it replaced, whose boundary
the pty host's buffer manager moves with every trim (`ownOutputStartIndex`), so the last launch's
failure line never judges this one. The launch report reads the same. It classifies the output
with `classifiedOutputOf` (the launch report's own classifier), and on an identified class stamps
the session and calls `requestAgentAbsenceCheck`, so the sweep looks within seconds instead of at
its 60s cadence. That also judges a failure such as DESKTOP-2H's `no_such_file`, which sat until
the person paused it at 47s. At the start bound the same timer asks the sweep to look once more. The
read reports nothing; the sweep reports once, when it judges. A retry gets the same bound. Each read
keeps the class it found on the session (`launchOutputSeen`, with the tags that class adds from
the same read: who wrote it for `other`, the screen for `startup_screen`),
because a quit cannot read the host's ring and `abandonedLaunchTags` records that class in its place
(Sentry DESKTOP-2N, whose quit events all said `not_read`).

**A stand-in is not a sign.** For an agent read from its terminal output, the PTY tracker makes two
events of its own: a Prompt when output starts, and an idle after 3s of silence
(`isSyntheticSessionEvent`). A shell's own output makes both. Through 0.75.0 the sweep counted them
as the agent running, so on a slow Windows PowerShell an Antigravity launch printed at 5s, read as
an agent that ran at 8s, and was ended at 33s with its line still waiting (Sentry DESKTOP-4Z). A
stand-in does not count once the shell runs the line (`agentOutputAt`) either. It was made before
the line, the shell's "command not found" sets that stamp too, and a `.ps1` shim leaves the tree
empty for a while after it. Claude gets neither event, because the pty host sends none for an agent
read from its hooks alone.

`hasAgentLeft`, asked before a paste, still counts a stand-in. For a launch inside its start bound
with no sign of its own, it looks for a missing process for 5s before it says the agent is gone. For
any other it looks once. A slow shell can take longer than 5s, so the callers that act on that
answer ask `isLaunchLinePending` first. They ask before the look, because the line can run during it. A
Design agent's start whose line was pending waits for it up to the same bound (`awaitLateLaunchLine`),
then waits for the input box again before it calls the agent exited. A message to a task's agent is
refused as still starting rather than as just exited. A message to a Design agent already handed over
is refused the same way, and its session is kept rather than started again.

That wait does not reach two cases, by decision. On an SSH host and under WSL no process tree can say
the agent is missing, and a shell that has printed nothing gives `hasAgentLeft` no evidence to judge.
Both answer false, so a Design agent's start hands the session over with its line still pending, as it
did before. Waiting whenever a line is pending would hold every healthy start to the bound on a shell
whose clear is not recognized, since that shell never shows its line.

The cost is an adapter that shows nothing of its own (no hooks, no alt screen): its agent exiting
inside the first two minutes is counted until the start bound, as a Command Terminal's always was. On
a shell whose clear is not recognized and whose prompt is not either, that is 4 minutes. A
launch that failed with no words the classifier knows waits for that bound before its retry. At the
bound, an adapter that does not report its start exits with no pause, even when its line never ran.
An unset `agentOutputAt` is not proof there, because a shell whose clear is not recognized never sets
it, and a pause could restart a conversation its user had ended.

**A line the shell ran late gets a grace of its own.** On 0.74.0 a Windows PowerShell under a CPU
limit of 50 to 74% ran the typed line 100s after the spawn (Sentry DESKTOP-2E). The launch was
judged at 124s with nothing shown yet, because the ceiling counted from the spawn alone, and was
paused and started again. The retry's line ran at 72s and its agent showed 9s later. Whether the
first launch's Claude was still starting is not known: PowerShell runs a `.ps1` shim in its own
process, so the tree is empty until the shim starts something. So the bound is now the later of the
ceiling and `LATE_LINE_START_GRACE_MS` (60s) after the shell ran the line (`agentOutputAt`).
`launchStartBoundMs` in `session-manager.ts` is the one place that works it out. The candidate test,
the output read, the look at the ceiling and the timer below all ask it. The bound can move after a
timer was armed, so each timer asks again as it fires, and every 5s from there until the bound is up.

The grace is 60s and not the 30s spawn grace for two reasons. The launch above had already been
silent for 24s, so 30s would have given it 6s more, where 60s is over 6 times what its retry took.
And the wait between output reads reaches 45s by the ceiling, so a shorter grace could end before
a read owed at the ceiling was made. A line that ran in the first minute is judged at the ceiling as
before. The cost is a late launch that failed in words nobody classified: its bare shell stays up to
60s longer.

**A line that has not run yet is waited on for 4 minutes.** On 0.77.0 a Windows PowerShell on a
throttled CPU had echoed the typed line and not run it at about 124s (Sentry DESKTOP-2E, DESKTOP-99
and DESKTOP-9A, GitHub #1424). The launch was stopped there, and the one retry started an equally
slow shell from zero and went the same way. So while the line has not run, the bound is
`UNRUN_LINE_CEILING_MS` (4 minutes from the spawn). A line that runs inside it gets the 60s grace
above, so the longest wait is 5 minutes, which is where the session-id ceiling sits
(`SESSION_ID_CAPTURE_CEILING_MS`). No report says when the incident's line would have run, so the 4
minutes is a judgment. `AgentOutputTracker` looks for the line for the same 4 minutes.

A shell that has stopped will never run the line, and it is still judged at 2 minutes.
`shellLineStateOf` (`launch-output-class.ts`) reads the launch's output and answers `stopped` for a
bare prompt, a question, or a line the shell refused. PowerShell quotes only the part of a refused
line around the error, so that piece is compared with what was typed. Everything else is `waiting`: nothing printed,
a banner, or the echoed line with no handoff after it. Once the handoff clear is there the line ran,
so an agent's own question is never read as the shell's. An echoed line that wraps is matched
against the line that was typed (`typedLineEcho`, kept in main and never sent), because a wrapped
row can end on the prompt's own question mark.

`armUnrunLineLook` asks from 110s, then every 5s, sooner when the bound or the end of the quiet
time comes first. It takes `stopped` only from output that has been quiet for 60s
(`SHELL_STOPPED_QUIET_MS`). PowerShell draws its prompt before it reads the line
waiting for it, 2.7s and 3.4s before in the measurement below, on a fast computer. A shell that
stopped in its first minute has been quiet that long by 2 minutes, so an ordinary failure is
reported no later than before. One that stops later is judged once its 60s are up. The answer sticks
(`lineWaitOver`), so a launch already judged is not taken back. A read that fails ends nothing. The
cost is a launch that failed under a prompt the classifier does not recognize: it is reported after 4
minutes, not 2.

Past 2 minutes the card says "Starting agent..." while the wait goes on (`Session.startSlow`, pushed
on `session-changed`). On a resume the board card says "Resuming agent..." and the Agent Monitor's
card keeps "Starting agent...", as each does before 2 minutes. A column that sets a model names it at
the spawn, so without the flag the card showed that model at 0%. The flag clears when the line runs,
the agent shows a sign, or the wait ends. It is not set while the agent's own program runs under the
shell, which is an agent that started behind a clear the output scan did not recognize. A paired
phone gets no such flag and still shows the named model at 0%.

The stale-thinking watchdog, due after 3 minutes of silence, is held until the line runs or the
wait ends (`isActivityHeld`), or the task would read idle before its agent started. An
automated message waits in the [automated keys guard](../automations/command-injection.md) until
the shell has started the agent, so it is never typed into the waiting shell.

A launch that waits out the whole 4 minutes is not retried, because the same shell would cost
another 4. `mayRetryLaunch` says no, and the card shows the failed start with Resume. Every other
failed launch keeps its one retry. A retry never runs beside the first launch: the sweep ends the
first shell before it is decided. A shell that exits while it is waited on is reported as
`shell_exit`, as at any other time.

**Measured: the line is late, never lost.** `scripts/probe-powershell-slow-shell-typed-line.js`
spawns `powershell.exe -NoLogo` through a real ConPTY with the app's console-list patch, types a
line built by the app's own `buildTypedLaunch` (Clear-Host prelude, `& `, PowerShell quoting) at
+100 ms, and waits for a stub agent to record when it started and the prompt it got. The prompt is
prose from these docs, cut to length. A slow profile is approximated, never edited:
`-NoProfile -NoExit -Command "Start-Sleep -Seconds N"` keeps the shell busy before its interactive
loop and PSReadLine start. Windows PowerShell 5.1, Windows 11 build 26200, node-pty 1.1.0:

| Shell held | Line bytes | Agent started | Prompt | Typed-line detector (15 s scan, before this fix) |
|---|---|---|---|---|
| this machine's profile | 7,649 | 3.1 s | whole | 2.5 s |
| 0 s | 7,649 | 3.2 s | whole | 2.5 s |
| 20 s | 7,649 | 23.4 s | whole | never (15 s scan) |
| 40 s | 7,649 | 43.5 s | whole | never (15 s scan) |
| 0 s | 1,552 | 2.3 s | whole | 2.3 s |
| 0 s | 15,769 | 4.3 s | whole | 2.9 s |

The line runs once the shell reaches it, about 3s after the profile ends for 7,649 bytes, so the
bound was the fix and typing only at the prompt was not needed. "Whole" counts the content `"` that
the quoting writes as `'` on purpose (`escapeForDoubleQuotedShell`). The last column is the second
finding: `AgentOutputTracker` stopped scanning 15s after the first chunk (the overlay's
`AGENT_READY_CEILING_MS`), so a line that ran later never set `agentOutputAt`. The launch then
logged no `typed_line_ran` and read `shell_printed=before_launch`, which is what install A's
retry that worked showed. The tracker now scans to `UNRUN_LINE_CEILING_MS`.

The probe also reads the output through `shellLineStateOf` every 10s, as the start bound does.
Windows PowerShell 5.1 with a 7,649-byte line, both prompts whole:

| Shell held | Prompt drawn | First key of the line echoed | Typed-line detector | Agent started | Line state during the hold |
|---|---|---|---|---|---|
| 20 s | 22.4 s | 25.2 s | 26.1 s | 27.2 s | `waiting` |
| 150 s | 150.7 s | 154.1 s | 155.2 s | 157.1 s | `waiting` |

Between the prompt and the first key the state reads `stopped`, which is what the 60s of quiet is
for. The held shell echoed nothing, where the incident's had its line on the screen. A sleeping
profile is not a throttled CPU, so that half was not reproduced here, and the unit tests cover it
with the echoed line.

## Command Terminals

**Command Terminals are judged too, and ended rather than kept.** A Command Terminal runs the
project's agent CLI in a shell at the project root, the same shape as a task session, so the tree
signal reads it the same way. Its row used to be excluded, which left a bare shell at the project
root after `/exit` for anyone holding the session's input, a paired phone included. Now
`retireAgentlessSession` emits `agent-absent` for it and then calls
`SessionManager.endCommandTerminal(id, { immediate: true })`: the PTY is killed, the row is removed
(a `session-removed` push, which closes the desktop window), and the session directory is deleted
after the exit. `remove()` would delete it at once through `SessionFileManager.detachAndDelete`, so
`endCommandTerminal` detaches the files first (`detachPreservingFiles`) and leaves its own
post-exit delete as the only one. A terminal has no task to resume into, so there is nothing to
keep.

Because a terminal is ended rather than kept, being judged too early costs it everything. The
start bound above is what protects it: with no evidence its agent ran (its first SessionStart,
`agentStartObservedAt`, sticky across `/clear`, or its first alt-screen entry, which no shell
emits) and no cause named, the sweep judges a tree-judged terminal only once
its start bound (`launchStartBoundMs`) has passed. The first-output latch is not evidence, because a pwsh preamble trips it. The bound began as
the Command Terminal's alone and now covers every launch, a task's and a workflow's own agent
included. A workflow agent's retirement keeps an exited row, which the Workflows pane reads to
start it over.

The sweep's cadence alone would leave the shell for 1 to 2.5 minutes, so a Command Terminal has a
fast path. The agent's SessionEnd hook (`onEvent` in `session-manager.ts`) stamps
`agentEndSignaledAt` on the row and calls `requestAgentAbsenceCheck`, which makes the watcher
enumerate for that session on its next base-cadence cycles regardless of the sweep interval, and
the stamp waives the 30s spawn grace. The process tree still decides and the two-observation
confirm still holds, so the end lands about 4s after `/exit`. `/clear` fires SessionEnd too, but its
process stays alive, and the SessionStart that follows clears the stamp and withdraws the request
(`cancelAgentAbsenceCheck`), so the terminal is kept and the remaining fast looks are not spent. An
agent with no SessionEnd hook falls back to the plain sweep.

Where the tree cannot judge, the SessionEnd is the only signal. That is a WSL shell, a session on
an SSH host ([below](#a-session-on-an-ssh-host)), and any shell while the bg-shell watcher is off
(`SessionTelemetry.hasAgentAbsenceSweep`). There the SessionEnd
arms `COMMAND_TERMINAL_AGENT_END_SETTLE_MS` (5s) instead of asking the sweep. A SessionStart inside
it cancels the end; otherwise the terminal emits `agent-absent` and is ended through
`endCommandTerminal` without `immediate`, since nothing saw the agent's process gone, so `kill()`
still gives a young session that is typed into its exit sequence and grace, and closes a session whose console close is graceful at once. This path has no tree backstop: a SessionStart that landed after the
settle would end a live agent. Measured with `scripts/probe-claude-exit-paths.js --mode clear` on
Claude Code 2.1.294, `/clear` ran SessionEnd (reason `clear`) at 574 ms and SessionStart (source
`clear`) at 722 ms, 148 ms apart, with Claude still running. In a preview on 2.1.296 under
`wsl -d Ubuntu`, main received the two events 240 ms apart and kept the terminal, and a later
`/exit` ended it through the settle. `--mode resume` on 2.1.294 measured the other live pair: a
`/resume` picker left open for 8 s ran no hook, and choosing a session ran SessionEnd (reason
`resume`) and SessionStart (source `resume`) 116 ms apart. Gemini CLI's hooks reference documents
a SessionEnd and a SessionStart for `/clear` as well, with no stated gap.

An agent with no SessionEnd hook, under WSL, on an SSH host or with the watcher off, still
outlives its agent until its PTY exits.

A Command Terminal whose PTY exits on its own (a crash, or the shell killed) also ends: after the
`exit` emit, the spawn flow's `onPtyExited` hook removes the row and deletes the directory, so a
Command Terminal's registry row exists exactly while its PTY runs. A workflow's own agent keeps its
row through the same exit, suspended after a Pause or exited, as a task's agent does
(`isCommandTerminalSession` decides which). That removal is skipped while
SessionManager is shutting down, which keeps it out of the bounded quit drain.

## A shell that exits while its agent runs

The inverse case, a shell that exits while its agent keeps running, is the pty host's to clean up,
for task sessions and Command Terminals alike. On Windows node-pty never closes the pseudoconsole
after a natural exit (microsoft/node-pty#965), so nothing ended the agent: measured in a preview, a
killed shell's `claude.exe` was still running a minute later.

### How Claude Code ends on Windows, measured

How Claude Code itself takes each way of ending it, measured on 2.1.294 (Windows 11 build 26200,
node-pty 1.1.0, a mature idle session, a SessionEnd hook recording when it ran; reproduce with
`scripts/probe-claude-exit-paths.js`):

- `/exit` written while the shell lives: hook at 191 ms (`prompt_input_exit`), exit at 622 ms,
  three exit records added to the transcript, every line whole.
- The console closed (`kill()` on a mature session): hook at 131 ms (`other`), exit at 585 ms,
  transcript whole.
- `suspend()` (the exit sequence, then the close at 1500 ms): hook at 169 ms
  (`prompt_input_exit`), Claude gone before the close.
- Shell dead, `/exit` written to the dead shell's console input: hook ran (`prompt_input_exit`),
  exit about 600 ms after the write, three exit records, transcript whole.
- Shell dead, then TerminateProcess: no hook and no exit records; the transcript up to the last
  finished message intact.
- Shell dead, then `IPty.write()`, `kill()`, or terminating the console host: Claude kept running.

Remeasured on 2.1.302 (task #854) across the states a session can be in when it is ended, young
(its boot record still pending) and mature, with the probe's matrix (`--matrix`, or `--deciders` for the cells the exit decision rests on). A cell passes
when Claude exits by itself, runs SessionEnd, withdraws a young boot record, sends no new turn and
runs no tool:

| Way of ending | idle | thinking | draft typed | permission prompt |
|---|---|---|---|---|
| `\x03` + `/exit\r` (the old sequence) | pass | second turn, no exit | pass | tool approved, no exit |
| Console close | pass | pass | pass | pass |
| `\x03`, 300 ms, `\x03` | pass | no exit | young: 4.5 s | no exit |
| `\x04`, 300 ms, `\x04` | pass | pass | no exit | no exit |
| Esc, 400 ms, `\x03`, `/exit\r` | pass | pass | pass | pass |

"Thinking" is a turn ended 250 ms after its prompt, before any answer: Ctrl+C there puts the
prompt back in the input box, so the old sequence appended `/exit` to it and submitted the pair.
The console close exited Claude 0.3 to 0.9 s after it, tens of milliseconds after its shell, and
withdrew a young boot record within 170 ms; the Esc sequence took 0.9 to 1.3 s. With an answer
streaming every way took about 1.9 s, the close included (the shell about 1 s, SessionEnd about
1.65 s). Young streaming could not be reached: haiku's first answer to a launch prompt began about
15 s after the first frame, past the boot window.

The close held under the conditions the incident had. With a sibling holding
`~/.claude.json.lock` for 600 ms at the moment of the close (`--lock-hold-ms`), all twelve young
runs withdrew the record within 1.15 s and exited within 2.6 s; with three Claudes booting at once
(`--siblings 2`) the record went within 125 ms. On 2.1.303 with a copy of a real session's merged
settings and MCP config (`--app-settings`, `--mcp-config`), so Kangentic's own hooks and MCP
server ran in the exit, every state passed again, exiting 0.4 to 2 s after the close and once
4 s: that worst case is what `AGENT_EXIT_WAIT_MS` (8 s) is sized from. The Esc sequence,
measured under the same lock contention, overran a 1.5 s grace in ten of twelve runs.

The quit path, which the probe cannot reach, was checked in a `/preview` on 2.1.304 with
fullscreen turned on through `tui` (so the record is armed): quitting with a young task session
and a young Command Terminal open, both withdrew their records about 1.5 s after the quit, before
their 10 s timers could, and both exited. So the quit closes such a session at once too; nothing
is parked for it.

Through a dead shell's console input (`--channel orphan`) the Esc sequence ended Claude idle,
busy and with a permission prompt open, young and mature, 0.9 to 1.2 s after the write. The old
sequence approved the open prompt's tool there too.

No probe run on 2.1.302 or 2.1.303 wrote an `/exit` record into a transcript that already held an
exchange, though an app suspend on 2.1.303 did (`<command-name>/exit`, then "See ya!", two
seconds after its last turn). On Windows and Linux nothing types `/exit` into a live console any
more; a dead Windows shell's agent still gets it, and so does macOS, on purpose: of the typed
ways, the Esc sequence is the one that ended every state, and the Ctrl+C-only ways that leave no
record failed the thinking state.

### How Claude Code ends on Linux, measured

On Linux the kill is node-pty's `UnixTerminal.kill()`: a SIGHUP to the shell pid, with the
terminal's master left open while the host keeps reading it. Bash passes the hangup on to its
foreground job, Claude. `scripts/probe-claude-exit-paths-linux.py` measured it on 2.1.304 in WSL2
(Ubuntu, a Python pty under `bash --login`, the command typed into the live shell as the host
does). WSL's own Claude login had expired, so the probe ran against a local stand-in for the
Messages API (`--fake-api`, through `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN`). It answers
the idle prompt at once, stays silent 1.5 s and then streams the busy prompt's numbers, and asks
for a Bash tool for the dialog prompt, so every state is Claude's own TUI with no account:

| Way of ending (Linux) | idle | thinking | streaming | draft typed | permission prompt |
|---|---|---|---|---|---|
| Hangup (`kill()`) | pass | pass | pass | pass | pass |
| Hangup, master closed as the shell exits (the quit) | pass | pass | pass | pass | pass |
| Shell killed outright (only the kernel's hangup) | pass | pass | not run | not run | pass |
| Esc, 400 ms, `\x03`, `/exit\r` | pass | pass | pass | pass | pass |
| `\x03` + `/exit\r` (the old sequence) | pass | pass | pass | pass | tool approved, no exit |

Each state ran young and mature, thinking and streaming at least twice each. The hangup ran
SessionEnd (`other`) 33 to 162 ms after it, exited Claude 0.33 to 0.71 s after it, and withdrew
every young boot record; the Esc sequence took 1.06 to 1.31 s. A `CLAUDE_CODE_NO_FLICKER=1` session entered the alt
screen and never wrote a record. The stand-in reproduced the dialog failure of the old sequence
but not its thinking failure, which needs a real model's turn, so the old sequence's thinking pass
is not evidence for it. The hangup is a signal, not keys, so that limit does not reach it.

The probe launches Claude under bash only. The shell-killed row is why that does not narrow the
result: there bash passes nothing on, and the kernel's hangup of the terminal's foreground job
alone ended Claude gracefully, which is what any shell running Claude in the foreground (zsh,
fish, nushell) leaves it with when the shell dies.

So Claude on Linux is hung up, never typed into (`consoleCloseIsGraceful`). macOS has not been
measured. The Linux probe reads processes with `ps` where `/proc` is missing (`--use-ps` forces
it, and two Linux cells passed that way), so one run on a Mac answers it. That run would still
launch Claude under bash, where a Mac user's shell is usually zsh; the shell-killed cells cover
the difference the same way.

### The fullscreen renderer

`CLAUDE_CODE_NO_FLICKER=1` (`--renderer no-flicker`) brought the fullscreen renderer up and never
wrote a boot record, in two runs on 2.1.302 and one on 2.1.303, and a young close left nothing
behind. That is the documented behavior: Claude's settings reference names the variable the
per-session override of `tui`, and its fullscreen page says a session started with it "renders
fullscreen even after a failed start, and doesn't count it". Kangentic turns fullscreen on that
way now (`rendererEnvironment` in the Claude command builder), so a Kangentic session no longer
arms the canary at all; the close and the grace above still give Claude its SessionEnd hooks and
its transcript.

The documented precedence held on 2.1.303 (`--env`, `--tui`): `CLAUDE_CODE_NO_FLICKER=1` drew
fullscreen over `tui: "default"`; `CLAUDE_CODE_NO_FLICKER=0` drew classic over `tui: "fullscreen"`;
`CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1` drew classic over `CLAUDE_CODE_NO_FLICKER=1`. So Kangentic
sets the variable only when the project's and the user's settings name no renderer or name
fullscreen, and a user's own exported `CLAUDE_CODE_NO_FLICKER` or
`CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN` is passed on instead of it (the spawn environment would
otherwise strip it with every inherited `CLAUDE_CODE_*` key). Inherited values are ignored when
Kangentic itself runs inside a Claude session (`CLAUDECODE` set): they are that session's. Either
variable in the `env` block of Claude's settings beats what the spawn sets, and
[The renderer](../../integrations/agents/claude-code.md#the-renderer) has the whole order.

So Claude on Windows is closed, never typed into (`consoleCloseIsGraceful`, see [SessionManager.kill()
and the young-session grace](suspend-and-cleanup.md#sessionmanagerkill-and-the-young-session-grace)), and the Esc sequence is its exit sequence where a console cannot
be closed (below) and on macOS, which neither probe has measured.

### Asking the orphaned agent to exit

So the host asks first (`src/main/pty/host/dead-root-orphans.ts`): it writes the session's exit
sequence into the dead shell's console, waits up to 10 s for the processes it found to exit, and
terminates only what is left, each through a handle whose creation time is re-checked (see
`.claude/rules/pty-teardown-grace.md` and `.claude/rules/task-process-tag.md`). It finds them by
the shell's own lifetime: the host holds a handle on every Windows PTY root from the moment
node-pty sets its pid until it handles the exit (`pinRoot`), reads the exact creation and exit
times off it, and runs no cleanup without both, so a child of an earlier or later owner of the
shell's pid is never taken for the shell's (see
[Process reaping](../worktrees/process-reaping.md#parent-pids-windows-reuses)). What outlives the
grace, a dev server the agent started included, is terminated, as a crashed pty host's tree stop
does. On POSIX the kernel hangs up the terminal's foreground process group when the shell exits.
On Linux that ends Claude gracefully: with its shell killed outright (`shell-killed` in the Linux
probe), 2.1.304 ran SessionEnd about 50 ms later and exited 0.4 to 0.6 s after the kill, idle,
thinking and with a permission prompt open, young and mature.

The dead shell's `conhost.exe` stays until the pty host exits, one per PTY that exits on its own
(about 1.5 MB private each). That is the same node-pty bug: its native exit path drops its record
of the pseudoconsole without closing it, so a later `kill()` finds nothing to close. It needs the
upstream fix, microsoft/node-pty#990. With that fix the console's close also sends a still-attached
agent `CTRL_CLOSE_EVENT`, which Claude Code 2.1.294 handles gracefully (the console-close row
above), so the host's ask and the close then work together rather than against each other.
Measured with `scripts/probe-conpty-exit-race.js --mode churn`, 1,500 of them in one process
caused no failure, so the host leaves them; restarting it to close them would end every terminal
it holds.

The PTY's conout worker thread was a second, larger leftover. node-pty ends it only in `kill()`,
and the host never killed a PTY that had exited, so each natural exit kept one: the probe's
worker process grew from 36 MB to 688 MB over 100 exits on node-pty 1.1.0, and to 690 MB on
1.2.0-beta.15. The host now kills such a PTY once nothing writes to it (`releaseExitedPty` in
`pty-host-core.ts`): after the orphan cleanup, or at the exit when none runs, and only on
Windows. With that kill the same 100 exits ended at 62 MB. The kill frees the worker and nothing
else, since node-pty's native side forgot the PTY at the exit and the console-list shortcut
returns no pid once the exit code is set.

The console's input pipe was a third leftover, and the one that runs out. node-pty opens it with
`fs.openSync`, which takes a C runtime descriptor, and on its default ConPTY path destroys the
socket over it neither in `kill()` nor after the exit (microsoft/node-pty#947). So every PTY,
killed or exited, kept one descriptor in the process that spawned it, out of the 8192 the C
runtime allows. Measured on node-pty 1.2.0-beta.18: 20 PTYs moved the lowest free descriptor from
3 to 23. With the input destroyed after each kill, it stayed at 3. In a preview whose pty host had
fallen back into main, main's table grew by about one per agent launch, and running out of it is
Sentry DESKTOP-59's EMFILE. The host now closes the input (`releaseConsoleInput`, from
`spawn/exited-console-input.ts`): in `releaseExitedPty` after its kill, and at the exit of a PTY
main killed (`releaseKilledPty`). Never before the orphan cleanup is done, since that cleanup asks
the agent to leave through this same pipe.

node-pty also attaches no `'error'` listener to that pipe (microsoft/node-pty#942). A write the
console can no longer take fails later as an `'error'` event there, EAGAIN after a kill
(microsoft/node-pty#976). Unheard, Node throws it as an uncaught exception, and on 0.71.0 one
ended the pty host and every terminal it held (Sentry DESKTOP-77). So the host attaches a listener
to every PTY's input at the spawn (`guardConsoleInput`), a retried attempt's and a raw PTY's
included. After a kill or an exit, or on an attempt a retry replaced, it drops the error, which
keeps the orphan cleanup's ask best effort. On a live PTY input was lost, so the host relays
`console_input_write` once per run.

## WSL

The **WSL exclusion covers a different failure than the others**: there the tree signal is
UNREADABLE, not empty. A WSL session's PTY root is `wsl.exe`, and the agent is not a Win32
descendant of it either way - a distro-native CLI is a Linux process in another PID namespace, and
the interop path Kangentic actually uses ([WSL runs the Windows binary (interop)](../../platforms/shells-and-paths.md#wsl-runs-the-windows-binary-interop))
launches the Windows binary through WSL's binfmt host rather than under this `wsl.exe`. Since the
Windows probe enumerates `Win32_Process`, a perfectly HEALTHY WSL agent presents an empty descendant
set and passes every other arm, so the sweep would force-kill live work. Refusing to judge it fails
safe to the pre-existing phantom instead. Note this arm is a DENYLIST and closes only the known
case; an allowlist (require that the tree showed a non-console descendant at least once before
absence can be concluded) would close the whole class of structurally invisible subtrees.

## A session on an SSH host

A session on an SSH host (#913) has no tree here at all. Its PTY handle carries no pid on this
machine (`PtyHandle.pid` is null), so `getSessionRootPid` answers null and the watcher keeps the
session only to read its transcript and time limits. The sweep never looks at it, and a
`requestAgentAbsenceCheck` for that id goes nowhere. Before the
fix for DESKTOP-4Y, `canTreeJudgeAgent` still said yes for it, so the start bound asked the sweep to look and
nothing ever did. A host resume whose conversation never took a turn printed Claude's "No
conversation found", Claude exited, and the task kept a bare remote shell until a person or the idle
timeout paused it. The same gap kept a host Command Terminal open after its agent's `/exit`.

`canTreeJudgeAgent` now answers no for a session on a host (`hostId` set, or a live PTY with no
pid). That gives a host Command Terminal the end settle above, and a host launch with no evidence
the unjudged-launch timer below, which also skips its report while the host's link is down (its
hooks are held on the host, so a healthy agent looks evidence-less).

A host launch of an adapter that reports its start is also judged on its output alone, from the
grace on and up to its start bound, at the first read that finds a cause. The start bound still
reads its output (`judgesByIdentifiedOutput`), and when that output
names a cause (`launchFailureIdentifiedAt`), `checkPendingLaunchOutput` calls
`retireAgentlessSession` itself instead of asking the sweep. The sweep's own path runs from there:
the `never_started` report, the `agent-never-started` pause, `markResumeMiss`, and the retry
decision. The report keeps `judge: sweep` though no sweep ran, since the path is the sweep's
retirement. It carries no `agent_process` tag, which only a launch ended by a pause or kill reads,
and its `typed_line_bytes` is the size of the line typed into the host's shell. The candidate
arm for a host (`isHostLaunchFailureIdentified`) needs the session running, past the grace, with
its link up, an adapter that reports its start and no evidence its agent ran, and that stamp. An
adapter with no start signal is never judged this way: a line the classifier names can be its live
agent's own output, and no tree would catch the mistake. Silence never makes a host session a
candidate, and neither does the ceiling. This is the direction the rest of this page calls severe,
since no process check backs it, so it is limited to a line the classifier names, and to one more
shape below.

**The prompt back.** An agent can exit at start in words no class matches. Sentry DESKTOP-2E was a
Claude on a host that exited in under a second (`other_from=agent_exited`), and the task kept a bare
remote shell for two minutes until the timer below reported it, with nothing on its card. So a read
whose class is `other` is judged too when, after the typed line, the shell's own prompt is the newest
line again, bare (`otherFromOf` answers `agent_exited` and `shellAtBarePrompt` holds,
`isHostPromptBack`). The prompt coming back is the shell's word that the command ended, which is as
close to a process check as a host offers. It needs the same adapter, link and evidence guards, and
it stamps `launchFailureIdentifiedAt` and retires through the same path. Its report says
`judge: prompt_back`, from `launchFailureIdentifiedBy`, set with the stamp. A newest line that is
not the prompt (`agent_running`), one that only starts with it, as a live agent's own line can, and
a ring with nothing to compare (`unknown`) keep waiting. The cause is
not identified, so the launch keeps its one retry, and the "The agent never reported that it started."
notice comes only when the retry exits the same way.

A link that drops while that output is read leaves the stamp in place and the retirement refused,
and the stamp stops any further read. `noteLinkRestored` retires such a session when its link
returns, through the same candidate check. A launch already reported (`launchFailureNoted`) was
retired before the drop, and the `agent-never-started` listener owns its pause, so a restore
leaves it alone rather than kill the agent under that pause.

**Known gaps.** A host launch from an adapter that reports its start, whose output names no cause
and whose prompt never came back, is reported at its start bound and left running. An adapter with no start signal is neither judged nor
reported there. A host agent that exits after it ran keeps a `running` row, since only the sweep notices
that. The host's own pty core can list its processes (`listProcesses`, `ps`), but nothing routes
that request to a host (`REQUEST_ROUTES.listProcesses` is `core`), the handle drops the host's pid
at spawn, and the watcher keys every session on a local root pid. A per-host listing with the
link-down hold is what would let the two-observation rule judge a host session.

A host resume that found no conversation is not marked: only the host shows whether the
conversation had turns. `markResumeMiss` answers `host_retry` and the record keeps its one retry,
because that retry's resume check asks the host (`proveConversationGoneOnHost`,
[Resume](resume.md)) and starts fresh when the host proves the conversation gone. A lineage that
never reported a transcript path gives the host no folder to search, so its retry runs the same
`--resume` once more and then shows the notice.

## Cadence and what a retirement does

**Cadence.** The sweep runs on its own 60s clock (`AGENT_ABSENCE_SWEEP_INTERVAL_MS`), decoupled from
the watcher's 2s/4s/6s poll backoff, and evaluates for free on any cycle that already enumerated for
bg-shell work. `listAllProcesses` is a pty host round trip that lists every process (a Toolhelp
snapshot on Windows, about 8 ms, which replaced a ~200ms PowerShell CIM query), and the watcher
deliberately skips it on idle cycles, so a per-session-per-cycle check would defeat that
optimization exactly when the machine is saturated. A sweep-only cycle neither increments nor resets
the bg-shell backoff counter. The counter counts consecutive OBSERVATIONS, not poll cycles: a
skipped cycle is neutral, because resetting on skips would mean the count could never reach two.

**What it does.** `SessionManager.retireAgentlessSession` re-checks the guard (the watcher decides
asynchronously) and routes through `kill()`, so the entire existing exit path runs: record marked
exited, queue slot freed, hooks stripped, transcript flushed, and `intentionalExit` suppressing the
renderer's false "Session crashed" toast. Once the tab is gone the leftover shell is unreachable,
so leaving it alive would only leak a process.

**It first emits `agent-absent`, so a failure the CLI named is not lost with it.** The kill's
`intentionalExit` also silences the exit listener's startup-failure read, and a CLI that ended at
boot with its own account of why (Claude's "No conversation found with session ID" on a `--resume`
whose transcript was cleaned up or whose project folder moved) reached the user as a card that
went quiet: exit code 0, no toast, a dead row (#682 follow-up). The retirement therefore announces
the absence before the kill, while the ring still holds the CLI's last words; `handlers/sessions.ts`
asks the session's adapter to read them (`AgentAdapter.describeStartupFailure`, implemented by Kilo CLI,
Claude, Codex and OpenCode) and raises `notifySpawnBlocked`'s "Agent didn't start" notice when they name a failure. The
rare direct PTY exit (the CLI was the root, or its shell ended with it) takes the same read from the
exit listener when the exit is not intentional. Most resumes of a deleted conversation never get
here: `assessResumeConversation` ([Resume](resume.md#a-resume-the-cli-cannot-serve-starts-fresh-instead)) starts them fresh before the spawn. This notice covers what
that check cannot prove (a conversation whose evidence is gone, a WSL path), and it stays a notice
rather than a restart.

**It reports a launch that never started.** Nothing throws when a typed command never runs, so
the sweep sees what nothing else does. `retireAgentlessSession` checks `launchShowedNoAgent`
(`src/main/pty/agent-launch-report.ts`): an adapter that declares `reportsAgentStart`, on a session
with none of the evidence in `hasAgentOwnRunEvidence`. That is a SessionStart, an alt-screen entry, a
SessionEnd signal, any other hook line or event of the agent's own, or a session id the agent gave itself (from a hook, its
status line, its output or a file it wrote; an id a caller assigned at spawn proves nothing). The
report is `stage: never_started`, one of the stages in
[Error reporting](../../telemetry/error-reporting.md). Every session stamps
`agentStartObservedAt` at its first SessionStart for this, and the start bound reads the same
evidence for every launch.

**It also reports a run that started and ended with nothing to resume.** An agent that ran, ended on
its own under a minute later, took no prompt, left no store that holds its session and never gave
a session id reaches the launch report as `stage:
agent_exited` with cause `no_conversation`, from the session-id outcome rather than from this
sweep (`exitedWithNoConversation`). The retirement's kill is not a deliberate stop to that check:
it carries `overrideExitCode` 0, the CLI's own end seen late, while any other `kill()` that keeps
the row does not count. Seen late is the catch: a launch with no sign it ran is judged only at its
start bound, 2 minutes or more in, so the minute is counted to the shell's last output (`lastOutputAt`, its prompt
as the agent ended), not to the kill. A last output from before the agent ran tells nothing about
its end, so the exit time stands then. Codex 0.171.0 dead 6 s in under PowerShell was killed 116 s
after it ran (task #1182). The minute can still miss one: the sweep retires a shell only after two
looks a minute apart, and a shell's repaints keep its last output moving, so a Codex dead seconds in
measured past it (Sentry DESKTOP-36). So the output is read for every never-captured session that
settled at the ceiling with its PTY exited on its own and no prompt seen, whatever the clock says.
Output that names a failure (`isIdentifiedFailureClass`), with no store `present`, goes to the same
`no_conversation` report. Output that names nothing keeps the minute. A removed row skips the
ceiling, but its window read can still show the shell's prompt back after the typed line, and that
untouched, store-less exit goes to the same report (Sentry DESKTOP-36 on 0.69.0). So does one someone
typed into, or one up for minutes, when its own records prove it had no conversation: no store, no
file found, no prompt seen, an opening prompt it was given, and status records that prove no turn ran
(`neverHadConversation`, DESKTOP-36 on 0.74.0). A session whose records did read `working` keeps its capture report on every
route. A session whose launch
already reported a failure sends no capture report when its outcome is "never" and no id store
holds an id. See
[Error reporting](../../telemetry/error-reporting.md).

**Which agents can report this.** Only Claude and Droid declare `reportsAgentStart`. The flag is
static and read at spawn, so it has to hold for every way an adapter launches, print and resume
included, and a wrong `true` pauses a healthy task. Audited over all 16 adapters:

| Adapters | Why not |
|---|---|
| `aider`, `warp`, `ollama` | No start signal at all |
| `kimi` | No hook, and its alt screen is assumed, never measured |
| `gemini`, `goose`, `cursor` | The hook is the only signal, and it is unmeasured or conditional |
| `antigravity`, `codex`, `copilot`, `grok`, `qwen-code` | A print launch has no TUI, and its hooks are unmeasured, or skipped in an untrusted folder |
| `opencode` | Closest: always a TUI locally. A remote attach and a resumed launch are unmeasured |
| `kilo` | Same TUI and plugin as `opencode`, with the same unmeasured remote attach and resume |

Droid's SessionStart at launch is measured in the TUI on Windows (1.30.0). Its session file gives it a
second signal: the id the poll finds counts as evidence, so a run whose hook stayed silent reads as a
run.

**Any agent reports what is positive evidence of a failure.** Two things need no start signal, and
neither pauses anything or retries. A shell that exits on its own before the host's `agentOutput`
reports `shell_exit`: the typed line never ran, and the CLI always runs under a shell that outlives
it (`typed-launch.ts`), so this is a failed launch for any agent. And at the sweep, a session of an
adapter with no start signal reports `never_started` when its last output is a shell's own failure
(`classifyLaunchOutput`). **Known gap.** A silent session of an adapter with no start signal is
not reported. Its silence still proves nothing.

**What the user's own setup causes takes the same path and stops at the filter.** An adapter that
names a login or configuration failure from its CLI's words (`identifyUserSetupFailure`) makes the
class `login_required` or `bad_configuration`. That report ends at `reportHandledError` and counts
in usage analytics ([Error reporting](../../telemetry/error-reporting.md)). A task whose launch failed this
way still pauses, so it keeps its Resume for after the user signs in.

**A shell the sweep cannot judge gets a timer.** Where `canTreeJudgeAgent` is false (a WSL shell, a
session on an SSH host, or the watcher off), a timer at the same start bound (2 minutes, or later
for a line that ran late or has not run) reports `never_started` with `judge: timer` for a launch with no evidence, from an adapter that reports its
start. It only reports. Nothing here saw
the agent gone, so it pauses nothing. It reports nothing for a host session whose link is down.

**A launch that ended early reports from the PTY's exit.** The spawn flow's exit listener is the one
place every ending but a quit reaches, so `noteLaunchEnded` runs there, ahead of the synthetic
SessionEnd. A shell that exited on its own is `shell_exit`, with its code and signal (the host's
`exit` event carries the signal, since node-pty reports a signal death as code 0). Kangentic's own
end is `abandoned`, for an adapter that reports its start, past `LAUNCH_ABANDON_MS`: the launch
overlay's 15 s ceiling. A cold Claude reaches its alt screen in about 3 s, so a Stop sooner than
that is a quick Stop and no failure. `ended_by` reads `pause` for a suspend (a Stop, a move to Done)
and `kill` for a kill (a move to To Do, a delete), since neither call knows which gesture asked.
`paused_by` adds who the pause's record names (`user`, `auto`, `system`, `low_memory`, or `none`
for a move, a workflow and every kill). The 15 s is not every shell's time to run a line: a zsh
whose instant prompt draws at once can run it 19 s after the spawn while its profile loads (Sentry
DESKTOP-2J). So a pause or kill before the typed line ran, sooner than the slowest time an
earlier launch of the same shell (its path, place and host) took to run its line in this run, is
counted and not reported (`stoppedBeforeShellsUsualLine`). A line that ran at or past the 120 s
start ceiling is not kept, so one launch held up for hours cannot silence a shell for the run. A
launch nobody stops still reaches `never_started`. A
host loss, a hidden agent and a quit are left out here; a quit goes on disk with what began it
(`quit_by`: an update's install, an OS shutdown, or the user,
[Error reporting](../../telemetry/error-reporting.md)).

**An abandoned report says whether an agent process was there.** Silence alone made the report: a
resume can take far longer than 15 s to show anything (an install on 0.55.0 logged `agent_ran` 89 s
after its line ran), so `abandoned` mixed a slow CLI with a command that had already ended. The
report now carries `agent_process`. It cannot be read at the exit, because by then the close or
hangup has ended a live agent, so `kill()` and `suspend()` post a read of the host's process table
for the shell's pid the moment they decide to end such a launch (`noteAgentProcessBeforeEnd`, gated
by `mayReportAbandoned`, the test `noteLaunchEnded` and the quit's list share), and the exit's report
waits for the answer. Neither waits for it. On POSIX the host already holds a task's kill until its
pre-kill listing answers (`KILL_SNAPSHOT_CAP_MS`), and a `listProcesses` still out when the kill lands
is that listing, so the read sees the shell's children before the hangup re-parents them. On Windows
nothing holds the kill, and it reaches the host right behind the request. Toolhelp runs on a pool
thread and takes 8 to 15 ms, so the shell is already gone from the listing: measured through the real
host core on Windows 11, none of 16 listings held the shell and all 16 held the agent, still closing.
A Windows child keeps its dead parent's pid, so main sends the shell's pid with the request and the
host marks that shell's direct children that were created no earlier than it (`markShellsChildren`),
which tells them from a process whose parent reused the pid. A marked child that is not a console
host reads `present`: 24 of 24 runs after the change, with the kill still returning in under 1 ms. A
listing that holds neither the shell nor a marked child reads `unknown`, never `absent`, since an
agent that closed as fast as its shell leaves nothing to find. Changing the 15 s bound for a resume
waits on what these numbers show.

The same decision posts the read of what the launch printed (`launchOutputAtEnd`), and the exit's
report uses it. Read at the exit, the row could already be gone (a kill, then a remove, then the
exit), and every DESKTOP-2N event said `not_read`, one of them with `shell_printed=after_launch`.
A launch that printed nothing posts no read.

**A task whose launch never started is paused, not retired.** An exited row has no way forward: its
surface is the terminal, its PTY is gone so no key lands, and `sessionToggleOffer` offers nothing
for an ended session, which left a reporter on a dead pane with the card in its agent column. So
for a task, `retireAgentlessSession` emits `agent-never-started` instead of killing, and
`handlers/sessions.ts` calls `pauseTaskSession` with `suspendedBy: 'system'`, re-checked under the
task lock against this session. Once the pause lands the task has the Resume every paused task has,
and raises the "Agent didn't start" notice, with the CLI's own account when it gave one. For a cause
an adapter identified as the user's own setup, that is the CLI's own line word for word
(`identifyUserSetupFailure`), read only when the report found it in this launch, because a resume's
ring starts with the last session's output. The notice is the raw error on an error card, which has
Copy, with no diagnosis and no advice. `'system'`
holds nothing, so a restart resumes it too. A fresh launch with no transcript goes through
`assessResumeConversation`, which starts it fresh. The watcher unregisters a session once it reports
it absent, so no later sweep judges the row. A pause that does not land (declined for a newer
session, no live session, a throw, no project) therefore has the listener call
`retireAgentlessSession` again, which retires the row as usual, and `launchFailureNoted` keeps it to
one report. A Command Terminal still ends, and a workflow's own agent keeps the exited row its pane
restarts from. A session hidden until adopted retires too, since no listener may learn of it.

**A shell that dies before its typed line ran takes the same path.** The sweep never sees it,
because its PTY exits: PowerShell refused to start with STATUS_DLL_INIT_FAILED under a second,
having printed nothing (Sentry DESKTOP-3X), and the task was left with an exited row. When a task's
shell exits on its own with no output and no sign its typed line ran, `noteLaunchEnded` marks the
session `shellDiedBeforeLaunch` and still reports `shell_exit`. The `exit` listener in
`handlers/sessions.ts` then parks the row under the task lock instead of pausing it, since there is
no PTY left to suspend. The record goes from `exited` to `suspended` with `system`, a fresh launch
is marked failed, and `SessionManager.parkFailedLaunch` turns the row `suspended` under its own id.
From there it is the never-started path: one retry, then the notice and `startBlockedReason`. The
shell's own exit proves the agent never ran, so `mayRetryLaunch` allows that retry whatever the
adapter reports. An intentional exit, a host loss, a quit and a session hidden until adopted are
not parked.

**A failed launch gets one retry.** Once the pause lands and the task lock is free, the listener asks
`mayRetryLaunch`, and with no evidence the agent ran and no cause identified as the user's it calls
`resumeTaskSession` with `startPath: 'retry'` on a fresh PTY. A second launch cannot sign anyone in,
so that cause skips straight to the notice. Neither can it shorten a line, so `line_too_long`, a
shell's refusal of the typed line, skips it too, and the notice shows the shell's own sentence. A
resume the CLI said found no conversation, which `markResumeMiss` left unmarked, skips it as well
(see "A failed resume is not marked" below), except on an SSH host (`host_retry`). A cause nobody identified retries, since it may be ours.
The answer waits for the report's read of the output (`launchOutputRead`). The evidence is read
after the pause, because a late hook can land while the session goes down, so no prompt runs twice
and no second paid turn starts. That test is wider than the sweep's: once the typed line ran, a
stand-in counts as a sign too (`launchOwesAgentSign`), so a Droid with nothing but a stand-in pauses
and is not retried. With no sign the line ran it retries, because no agent should have had the
prompt. A shell whose clear is not recognized gives no such sign either, so a Droid that ran there
with its start hook, its alt screen and its id all missing could get its prompt twice. The notice
waits for that outcome. A retry is never retried, so a second failure stays paused and raises it.
The first failure reports at once with `attempt: 1`, a second with `attempt: 2`, and a recovery
sends one event of its own. So does the decision: every way out of `recoverFailedLaunch` sends one
word for what became of the retry, as a `warning` (`LaunchRetryOutcome`,
[Error reporting](../../telemetry/error-reporting.md)).

**A person's gesture beats the retry.** The decision needs the output read and the retry takes the
task lock itself, so it cannot be made under the lock. The listener holds a resume controller from
before the pause instead, so a Pause, a Resume, a reset or a relocation in that gap aborts it. An
aborted window starts no retry and raises the notice, unless another start is in flight, a phone's
Start included. That start owns the task, so there is no failure to show. A move to To Do or Done
aborts nothing: `resumeTaskSession` refuses the task, and `onFailed`, which a refusal never reaches,
is what raises the notice for a retry that really failed.

**A failed fresh launch keeps its prompt.** Claude's `--session-id` is written to the record at spawn
and the CLI writes its conversation on the first turn, so a Resume of a launch that never ran would
spawn `--resume` on nothing, and the task's prompt would be lost. So the pause marks a fresh launch
`sessions.launch_failed_at`, under the task lock and before the PTY goes down. A fresh launch refused at
promotion (`agent-start-refused` in `handlers/sessions.ts`) is marked the same way, so its Resume starts it
with its prompt.
`assessResumeConversation` reads a marked record with no turns as `never-started`, and
`resumeTaskSession` replays that record's own `prompt` with no template over it. That string is what
the launch would have run, a column's message and held messages included, so a person's Resume
and the retry do the same thing, no enter row runs twice, and nothing held is lost. Startup recovery
folds the same prompt in, since a `'system'` pause resumes on a restart.

**A failed resume is not marked `launch_failed_at`, unless the CLI said the conversation does not
exist and it never had a turn.** A resume's conversation is normally still there, and it resumes with no prompt. But
0.54.0 paused launches that never ran with no mark, because `launch_failed_at` came in 0.55.0, so a
restart read them as `unknown` and ran `--resume` on an id the CLI never wrote. Measured on Claude
Code 2.1.319 under cmd in a ConPTY, that prints "No conversation found with session ID", exits,
enters no alt screen and fires no SessionStart hook. That is what this sweep reports as
`never_started`, and the retry ran the same line, so those tasks stayed paused with their prompts
undelivered (Sentry DESKTOP-2E).

So `classifyLaunchOutput` reads the CLI's own words for a resuming launch
(`AgentParser.namesMissingConversation`, class `conversation_missing`), and `markResumeMiss`
(`src/main/ipc/helpers/resume-miss.ts`) marks that record once the pause lands. It needs no mark on
any earlier record, which is what makes it work for rows 0.54.0 paused. The rest is the path above:
`assessResumeConversation` answers `never-started` and the retry starts fresh. The prompt is on the
oldest record of the lineage, the fresh launch, so `owedPromptOf` reads it from there. A newer
record's own prompt stays out, because a failed resume's held messages went back on hold at its
pause, and the next start claims them again.

Startup recovery usually reaches that verdict before the launch now. A quit deletes the session
folder, so a restored never-turned session has no agent report left, only the path its row kept. When
that path fails with ENOENT and the adapter proves the conversation gone, the check answers
`never-started` with `promptOwed`, and the prompt is replayed with no dead launch first (Sentry
DESKTOP-2M, [Resume](resume.md)). The Resume button reaches the same end through the engine. A row
with no path still goes through the launch and this heal. The row keeps the path from the status
line or, for a session that line never reached, from the SessionStart hook, so that is now a
session whose agent reported neither.

Three things keep this safe:

- **The no-turns check gates the write, not only the verdict.** A moved project prints the same
  line, and that mark on a conversation that ran would replay a finished prompt into it. A lineage
  with turns gets a mark of its own, `conversation_missing_at`, and only when every transcript path
  it recorded fails with ENOENT. The retry then reads `expired` and starts fresh with a recap (Sentry
  DESKTOP-7D). With a transcript on disk, or no path recorded, the record stays unmarked, and the
  next Resume still runs `--resume` as before. This one gets no automatic retry: the retry would run
  the same `--resume` and get the same answer, so `markResumeMiss` answers `left_unmarked` and the
  listener goes straight to the notice (Sentry DESKTOP-2M). Doubt answers the same way: no adapter, no project path, or no
  agent session id on the record. A record on an SSH host is doubt too, but it answers `host_retry`
  and keeps its retry, because that retry's check asks the host.
- **It runs after the pause,** because the report's read of the output is still pending when the
  pause is accepted. It awaits that read itself, since `mayRetryLaunch` returns ahead of it on a
  session that is already a retry, and it takes the task lock.
- **A newer record judges itself.** A person's start in that gap makes one, and the mark is skipped.

`tests/e2e/resume-miss-heal.spec.ts` runs the whole chain, from a real process tree to the fresh
start. It takes over two minutes because the sweep cannot be hurried: a CLI that signalled its end
would have shown it ran.

**It must also emit `session-changed`, and that emit is load-bearing.** Measured in a live preview:
with `kill()` alone, main and the DB were both correct (`exited`, code 0) while the board kept
counting the agent and the bottom panel kept its tab - the exact two symptoms the sweep exists to
remove. The renderer's `SESSION_EXIT` handler deliberately returns early on an INTENTIONAL exit
(`App.tsx`), because it cannot tell a suspend from a hard end without racing the suspended status
push, so it never runs its own `updateSessionStatus`; and both `derivePanelSessions` and the agent
count read the renderer store, not the DB. `session-changed` (broadcast as `SESSION_STATUS`) carries
a resolved status and has no such ambiguity, so the retirement announces itself there. Pinned by
`tests/unit/session-manager-agent-absence.test.ts`.

The reported exit code is forced to **0** via `ManagedSession.overrideExitCode`, which deliberately
MASKS the OS code. A force-kill reports abnormally on every platform, and `getInterruptedExited`
resumes exactly those on the next launch - so the real code would resurrect the very conversation
the user `/exit`-ed, contradicting that query's "clean exit 0 is excluded". This coupling is pinned
by `tests/unit/session-interrupted-exited-sql.test.ts`, which runs the real query over both designs.

The sweep inherits the watcher's kill switches (`disableBgShellWatcher`,
`KANGENTIC_BG_SHELL_WATCHER=0`, a missing `getSessionRootPid`); with the watcher off there is no
phantom detection, which is accepted since it is the same subsystem. Covered by the `agent-absence
sweep` block in `tests/unit/bg-shell-watcher.test.ts` and by
`tests/unit/session-manager-agent-absence.test.ts`.
