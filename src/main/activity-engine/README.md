# Activity Detection Subsystem

This directory implements Kangentic's activity-detection engine. The full architecture is documented at [`docs/architecture/activity/activity-engine.md`](../../../docs/architecture/activity/activity-engine.md). This README is a quick reference for code-readers.

## Files

| File | Purpose |
|------|---------|
| `engine/activity-engine.ts` | The state machine. Single predicate + counter tracking + 400ms stability window + 180s stale-thinking watchdog + the bg-shell escape hatch (5-min cap once a shell is named, 30s grace while all are anonymous). |
| `engine/event-handlers.ts` | Pure event-to-counter mutations (`updateCounters`, `updatePermissionFlag`), plus `releaseSubagentSlots`, which every depth-zeroing reset calls. |
| `engine/predicate.ts` | The predicate below, plus `idleHintEndsTurn` and the reason ladder. |
| `engine/watchdog.ts` | The five watchdog holds and their resets. |
| `engine/shapes.ts` | `SessionEngineState`, `ActivityStatsSnapshot`, and the tunable defaults. |
| `background-shell/watcher.ts` | Process-tree-based natural-exit detector. Polls every 2s while any session is registered, and lists the process tree only when a session needs it. Two tiers: PID-aware + count-based heuristic. It does not decide what a finished task left running; that is the `KANGENTIC_TASK_ID` tag reap in `src/main/pty/process-tag/`. |
| `background-shell/process-tree.ts` | Descendant walks over a process table, and the local probes (POSIX `ps`, Windows `Get-CimInstance Win32_Process`). In the app the pty host answers the table (`src/main/pty/host/host-process-table.ts`). |
| `session-telemetry.ts` | Per-session telemetry orchestrator. Wires engine + watcher + PTY tracker + accumulator + PR detector. Owns the per-session event cache, idle-timeout sweep, and agent-session-id capture. Routes parsed events from every telemetry source. |
| `usage-accumulator.ts` | Token / cost / per-tool stats. Pure transformations of parsed events. |
| `pr-command-detector.ts` | Detects `gh pr ...` Bash invocations so the orchestrator can scan scrollback for the printed PR URL on the matching ToolEnd. |
| `plan-mode-trail.ts` | Each session's reported plan-mode changes (`SessionEvent.planMode`), stamped at ingest, so the turn-end runner can ask whether a session had left plan mode by a past move. |
| `pty-activity-tracker.ts` | PTY-byte fallback for agents with no hooks (Aider, etc.) and for hook agents until their hooks flow (Codex keeps it for a session whose hooks Codex never confirmed). |
| `activity-interval-recorder.ts` | Listens for the engine's disposition transitions (`activity`/`exit` events, both active and idle - symmetric, not idle-only) and durably records them - the engine's own state is in-memory only. |
| `activity-interval-store.ts` | DB access for the `session_activity_intervals` table (open/close/query). |

## Predicate (load-bearing)

```
'thinking'   IFF turnActive
              OR subagentDepth > 0
              OR (activeBackgroundShellIds.size + anonymousBackgroundShellCount) > 0
'permission' IFF permissionPending
'idle'       otherwise
```

`pendingToolCount` is intentionally NOT in the predicate. An explicit `Idle` event must transition to idle even if a PostToolUse hook never arrived.

`exemptBackgroundShellIds` is NOT in the predicate either, by construction. It holds the background shells the agent said are services, not work it waits on, so it never appears in the sum above. There are two ways in (`src/shared/activity-engine/background-shell-hold.ts`): `NO_ACTIVITY_HOLD_FLAG` in the launching command, read on a `background_shell_start` or a `tool_start` (`/preview`'s exit watcher carries it), and `markBackgroundShellsAsServices`, which the `kangentic_mark_background_service` MCP tool calls once the shell is running and which Claude's PostToolUse hint names beside every unflagged background launch. Without one, a dev server or watcher pins its task ACTIVE for as long as it lives, and the column's turn-end automations never run. Exempt shells stay fully tracked everywhere else: `session-telemetry.ts` sums BOTH sets for the process-tree watcher, so PID capture, liveness confirmation, and the `expected = preExistingHelpers + tracked` deficit math are unaffected and the shell drains normally on exit.

Because a separate set is invisible to the sum, exempting a shell also RE-ARMS the three watchdog holds that gate on `(size + anonymous) === 0` (stuck-pending-tools, stale-thinking, stuck-subagent). That is intended: an exempt shell must behave exactly as if it did not exist.

## Hierarchy of natural-exit detection

For background shells (the highest-stakes case), the engine has THREE mechanisms in priority order:

1. **Tier A: PID-aware exit (seconds)** - `BgShellWatcher` captures each named shell's real OS PID, either by adopting a PID memoized while its foreground tool ran (the auto-background path) or by an unambiguous 1:1 process-tree diff over the next few cycles, which ignores a shell's own children and never files a shell awaiting its PID as a helper. A new process is filed as a helper only when a second cycle with no foreground tool still finds it unexplained, since a poll can see a shell before its start hook is read. Once a shell has a PID, its disappearance from the tree is an attributable exit, and the watcher fires `background_shell_end` for that specific id. An agent that reports its shells' ends (Claude) is the exception. A PID the watcher captured for it is a guess, so its exit ends nothing and the shell's notice does. For such an agent a helper first seen in the last 30 s is also taken back when a command is announced, because a busy computer can read the start hook seconds late.
2. **Tier B: process-tree count (seconds)** - `BgShellWatcher` polls every 2s. When the count of "shell-like" descendants stays below `preExistingHelpers + tracked` for two cycles, the watcher synthesizes a `background_shell_end`.
3. **Tier C: escape hatch** - final fallback. If the watcher couldn't run (probe failure) or the heuristic missed (e.g. a non-shell-like process spawned by the bg shell), the engine force-clears the counters: 5 minutes once any shell is named, 30 seconds while all are anonymous. Anchored to `bgShellHoldSince` and refreshed only by watcher-CONFIRMED liveness, so a signal-only keep-alive cannot defer it forever.

A fourth, agent-specific path complements these: the Claude adapter reads terminated background shells straight out of the durable session transcript (`background-shell-transcript.ts`), which catches exits the process tree could not attribute. For a session on an SSH host, whose processes are not on this computer, that read and a holder's own time limit are the only checks the watcher runs, and Tier C is the fallback.

Empirical data: Tier B catches 95%+ of cases in production sessions.

## Cross-platform

The watcher reads one process table per cycle, answered by the pty host (`HostProcessTreeProbe` in `src/main/pty/host/host-process-tree-probe.ts`, over the listing in `host-process-table.ts`):
- Windows: a Toolhelp snapshot through koffi, about 8 ms for 410 processes. It replaced a persistent PowerShell child running `Get-CimInstance Win32_Process` (140 ms warm), which the host still starts, for good, the first time the Toolhelp listing fails.
- POSIX: `ps -A -o pid=,ppid=,comm=`, with a 1.5s timeout.

An empty table skips the cycle. Repeated failure degrades to the 5-min escape hatch.

## Kill switch

`KANGENTIC_BG_SHELL_WATCHER=0` disables the watcher entirely. Use only if process enumeration is causing problems (lockdown environments, sandboxed Windows installs, etc.).

## Tests

| Test file | Coverage |
|-----------|----------|
| `tests/unit/activity-engine.test.ts` | Engine state machine, transitions, predicate, counters, stability window, watchdog, escape hatch, force paths, permission state, currentTool stickiness, getStatsSnapshot, dispose() |
| `tests/unit/activity-engine-property.test.ts` | fast-check property tests: counters never negative, activity matches reason, dispose idempotent, multi-session isolation, repeated events deterministic |
| `tests/unit/activity-engine-replay.test.ts` | Replay sanitized production `events.jsonl` captures from `tests/fixtures/replay/`, assert expected end-state |
| `tests/unit/activity-engine-trace-replay.test.ts` | Replay directory-shaped captures (events + PTY chunks + status deltas) for timing-sensitive cases |
| `tests/unit/activity-stats-snapshot-parity.test.ts` | `ActivityStatsSnapshot`'s two copies (engine + IPC) must not drift |
| `tests/unit/no-activity-hold-sentinel-parity.test.ts` | The no-activity-hold flag's three hand-duplicated copies must not drift |
| `tests/unit/event-activity-derivation.test.ts` | Integration tests through real fs.watch + JSONL pipeline |
| `tests/unit/process-tree.test.ts` | Real-OS smoke tests (`isAlive`, `listDescendants`); `isShellLike` allowlist coverage |
| `tests/unit/bg-shell-watcher.test.ts` | Watcher with mock probe: Tier A/B, multi-session, lazy polling, dispose, root-died handling, and the agent-absence sweep |
| `tests/e2e/background-shell-idle.spec.ts` | Full Electron + mock Claude CLI + real bg processes |

## When to read the full doc

Read [`docs/architecture/activity/index.md`](../../../docs/architecture/activity/index.md) before:
- Adding a new event type that affects activity (extend the engine's `TURN_INITIATING_EVENTS` / `LOG_ONLY_EVENTS` sets)
- Touching the watcher's polling cadence or the escape hatch latency
- Adding a new ActivityReason kind
- Debugging "stuck thinking" or "missed idle" reports (start with the Activity Engine Debug Overlay in Developer settings)
