---
type: Reference
title: Usage analytics
description: The analytics events Kangentic sends to its own Umami server and their properties (app_launch, settings_snapshot, app_error sources, utility_worker_crashed, gpu_process_gone), how the 32-character clientId and last-run uptime are derived, what is never collected, the KANGENTIC_TELEMETRY switches, and the local sink for checking events.
tags: [analytics, umami, privacy, events]
sources:
  - resource: src/main/analytics/analytics.ts
  - resource: src/main/analytics/build-origin.ts
    title: telemetryOnByDefault
  - resource: scripts/build.js
    title: isOfficialBuild
  - resource: src/main/analytics/umami.ts
  - resource: src/main/analytics/os-props.ts
  - resource: src/main/analytics/usage.ts
    title: ANALYTICS_FEATURES and ONBOARDING_MILESTONES
  - resource: src/main/update-install-record.ts
    title: UpdateTriggerWord
  - resource: src/main/analytics/run-uptime.ts
  - resource: src/main/analytics/client-id.ts
  - resource: src/main/analytics/settings-snapshot.ts
    title: SETTINGS_SNAPSHOT_ALLOWLIST
  - resource: scripts/umami-sink.mjs
  - resource: src/main/diagnostics/gpu-health.ts
  - resource: src/main/diagnostics/async-file-queue.ts
  - resource: src/main/browser/browser-pane-driver.ts
    title: browser_capture_unavailable
---
# Usage analytics

Kangentic collects usage statistics to understand adoption and improve the product.
Every product event below goes to Kangentic's own server, which runs [Umami](https://umami.is)
(see "Our Umami server" below). Earlier releases also sent them to Aptabase, whose
history was imported into the same server. Crash and error reports are a separate vendor and job, in
[Error reporting](error-reporting.md), and all of them share the same kill switch
(`KANGENTIC_TELEMETRY`, below).

## What We Collect

Twenty-one event types are tracked, all on critical-path actions only:

| Event | When | Properties |
|-------|------|------------|
| `app_launch` | App starts (when analytics is enabled) | platform, arch, clientId, osName and osVersion, the values Aptabase reported so the imported history matches (`Windows` and the kernel release; `macOS` and the product version; on Linux the os-release `NAME` and `VERSION_ID`, or `Linux` and empty); from the second launch on, the previous run's lastRunUptimeSeconds, lastRunUptime (`<1m` / `1-5m` / `5-30m` / `30m-2h` / `2-8h` / `8h+`), lastRunExit (`clean` / `failsafe` / `abrupt`); on a Linux package that can update in the home folder, installPlace (`package` / `home`), where this version runs from |
| `settings_snapshot` | Once per app run, right after `app_launch` | one key per global setting that differs from its default (see below), plus deviations (`0` / `1` / `2` / `3-5` / `6+`) |
| `app_heartbeat` | Every 55 minutes while at least one agent session is active; skipped when idle. Also fires once right before system sleep if a session is active | activeSessions, suspendedSessions, queuedSessions, totalSessions |
| `app_error` | Uncaught exception, unhandled rejection, renderer crash, React ErrorBoundary, updater failure, PTY spawn failure, a worktree removal a kept process blocked, a Done move's removal that failed `EBUSY` on the folder or a folder's `rmdir` inside it with no holder seen, a launch stopped while its shell was still loading, or an account read that timed out while the OS did not run the pty host | source, message (sanitized); see per-source extras below |
| `project_create` | User creates a project, through the New Project dialog or by adding a folder | (none) |
| `project_relocate` | User re-points a project at another folder, either through the Locate Folder dialog (`repoint`) or the one-step Move in Project Settings > General (`move`) | mode (`repoint` / `move`) |
| `task_complete` | Task moves to Done | agent, model, permissionMode, durationSeconds, costUsd, inputTokens, outputTokens, toolCalls |
| `session_spawn` | Agent session reaches running state (board or transient; a Command Terminal session is `isTransient: true`) | agent, isTransient, permissionMode, worktree |
| `session_exit` | Agent session finishes | exitCode, durationSeconds, agent, model, costUsd, toolCalls, intentional |
| `onboarding_milestone` | Once per install per funnel step | step (`first_project`, `first_task`, `first_spawn`, `first_task_complete`), clientId |
| `feature_first_use` | Once per install per curated feature | feature, clientId |
| `feature_used` | Once per curated feature per UTC day | feature |
| `board_snapshot` | Once per project per app run, the first time the user views it (the boot auto-open or a sidebar switch); background activation of other projects does not count, and neither does the open that creates a project, whose board is still the default | columns, customColumns, taskBucket (`0` / `1-9` / `10-49` / `50-199` / `200+`), profiles |
| `update_outcome` | Next launch after the app version changed | result (`applied` / `rolled_back`), fromVersion, toVersion, trigger (`quit`: a normal quit installed it; `restart`: Restart to update, or a restart to change Graphics acceleration; `launch`: Windows installed it as the app opened; `unknown`: Kangentic never started an install of this version, or the older version did not record it. The word names the last install Kangentic started for the version, so a manual install after a failed one keeps it) |
| `first_launch` | An install's first run ever, once per install (see below). With analytics off on that run it is never sent later | (none) |
| `spawn_failed` | An agent spawn failed (born-into-column create, MCP auto-spawn, any board-driven resume including a drag move, startup recovery) | agent, reason. A failed spawn reports one of `create_spawn`, `auto_spawn`, `resume`, `unknown_agent`, `cli_not_found`. Some starts fail before they have a PTY and stay out of Sentry: a prompt too long for its shell, a refusal from an SSH host's link, the user's own configuration. Those report the step they failed at: `agent_start`, `queued_start`, `command_terminal`, `workflow_agent`, `recovery_first_agent`, `recovery_discovery`, `recovery_prepare`, `recovery_spawn`, `checkout`, `batch_shim_unresolved`, or a worktree failure cause (`worktree_*`, `stale_directory`, or `project_folder_missing` for a project folder that was moved, deleted or is on a drive that is not connected, listed in [Error reporting](error-reporting.md)). An agent that stopped on the user's own setup also stays out of Sentry and reports `login_required` or `bad_configuration` |
| `utility_worker_crashed` | A Kangentic utility process failed unexpectedly (it exited, failed to fork, never said ready, or stopped answering; not an idle recycle, a quit, or a line-count worker stopped because its last waiting request timed out, after which main counts the files itself): at most twice per service per app run, on the first crash and when the restart cap latches | service (`kangentic-embeddings`, `kangentic-line-count`, `kangentic-worktree-copy`, `kangentic-dictation`, `kangentic-retrieval`, `kangentic-pty-host`), exitCode (see below), cause (`exit` / `fork_failed` / `ready_timeout` / `request_timeout`), phase (`first` / `latched`) |
| `gpu_process_gone` | The GPU process failed (a fault death: not a kill, an OOM, a Windows session-teardown exit, or a death after the quit began): at most twice per app run, on the first fault and when the escalation threshold latches | reason (Electron's `child-process-gone` reason), exitCode, phase (`first` / `latched`) |
| `leftover_processes` | Once per leftover-process report, the one a toast shows: a terminal transition (Done, To Do, delete) or a burst of them found something a task's agent left running in its folder, or the startup sweep stopped or failed to stop something. Never sent when a task left nothing | stopped, kept, failed (counts of processes stopped, left running on purpose or with stopping off, and still running after the force kill), stoppingEnabled |
| `browser_capture_unavailable` | An agent's Browser pane screenshot got no frame for a reason the computer or the page caused, sent in place of an error report: at most once per shape and surface per app run | shape (`cpu_limited`: the window was visible, or the capture was a lane, while the OS held the CPU below half speed; `not_scheduled`: on macOS the capture hold armed, or the capture was a lane, with the app in the background holding its App Nap activity, or the pty host's watchdog says the OS did not run Kangentic during the capture; `page_loading`: neither of those, and the page had not finished loading, unless the window was hidden outright, the page did not answer, or Kangentic's own window never answered the capture hold, which are sent as error reports), surface (`pane`, `hidden`, `parked`, `popout`, `lane`) |
| `mobile_bridge_forced_redial` | The mobile bridge abandoned a relay socket that still read connected but carried nothing (a socket the relay reaped while the network was away; see `docs/integrations/mobile-bridge/relay-transport.md`): at most once per reason per app run | reason (`paired-silent` / `parked-stale` / `parked-ping-silent`) |

There is no close event. Every quit path exits before a network send can complete, so
`app_close` fired on every quit and landed on none of them; the run's duration is instead
checkpointed to `<configDir>/analytics-run.json` once a minute and reported by the NEXT launch as
`lastRunUptimeSeconds` (Umami aggregates numeric event data, which is what gives a run duration)
and the `lastRunUptime` bucket. `lastRunExit` says how that run
ended: `clean` (the quit path ran: window close, Cmd+Q, Ctrl+C, SIGTERM, a closed hosting terminal
(SIGHUP), an OS shutdown or log-off that reached the app, an update install, a restart to change
Graphics acceleration), `failsafe` (the quit path ran but Electron's teardown
hung and the hard failsafe force-killed the process), or `abrupt` (nothing was recorded: a crash, a
kill, a power loss). Uptime is wall-clock and includes time asleep. A session duration read off
the event stream is coarse by comparison, since heartbeats are the only events a long agent run
emits.

A dev build also writes the previous run's ending to the local log, once per launch, after the boot
opens its project: `[startup] previous run: exit=abrupt uptime=4h12m lastAliveAt=<iso>` (or
`none`; `lastAliveAt=unknown` for a record written before `at` existed). It lands in that
project's `.kangentic/logs/<date>.log`, beside the previous run's `[SHUTDOWN]` lines, or in
`<configDir>/logs/` when no project opened. Like the `[SHUTDOWN]` lines it is a `log`-level line,
so it is persisted while `developer.persistConsoleLogs` is on, which is the dev default. A
production build has neither the line nor the exit drain below.

In a dev build the signal routes (Ctrl+C, a closed hosting terminal, and SIGTERM on macOS and
Linux) write the log lines still queued before `process.exit`, through `drainQueuedAppendsSync` in
`src/main/diagnostics/async-file-queue.ts`, and so do a `process.on('exit')` listener and the hard
failsafe's callback. Without it every line the shutdown logged was lost, and a closed terminal left
the same log as a crash. The drain also writes the batch a flush had already taken off the queue.
If that flush's write was already running, the batch can appear twice in the log.

Each write also stamps `at`, the wall-clock moment of that write, so the last record on disk says
when the run was last known alive. For a `clean` or `failsafe` exit that is the exit itself; for an
`abrupt` one it is the final checkpoint, which is the only clock an abrupt ending leaves behind.
It is read locally rather than reported: `previousRunLastAliveAt()` feeds the GPU report gate,
which needs to tell "the GPU crash-looped as this run ended" from "the GPU crash-looped forty
minutes before something unrelated killed it".

`utility_worker_crashed`'s `exitCode` is the raw value Electron's `utilityProcess` `exit` event
reports, so it is NOT comparable across platforms (POSIX derives it from `waitpid`, Windows from
`GetExitCodeProcess`). Group by `service` and platform before reading it. The value `-1` is a
sentinel meaning "there is no exit code", which a real exit code cannot collide with. The matching
Sentry tag spells that same case `unknown` rather than `-1`. `cause` says why there is none: an
`exit` normally carries a real code and sends `-1` only if Electron reported none, while
`fork_failed` (the fork threw, so no process started), `ready_timeout` (the worker never said
ready) and `request_timeout` (the client killed a worker that stopped answering) always send `-1`.
Before `cause` was sent, a retrieval worker that hung read as a fork failure. `phase` says which of the two per-run events it is: `first` counts the
installs that hit a crash at all, `latched` counts the installs whose subsystem gave up (the same
moment the Sentry issue is filed). The event used to tick on every crash, which with three crashes
per five-minute decay window read as "71 crashes a day" when it was a handful of installs looping,
and could not tell those apart. The per-run cap is held per service across policy instances, since
the embed client rebuilds its policy on every model change and project switch.

`gpu_process_gone` follows the same shape for the GPU process (`src/main/diagnostics/gpu-health.ts`),
mirroring Chromium's own judgment of GPU health: three deaths inside five minutes is also the point
at which Chromium falls back to software compositing on its own
(`GpuProcessHost::RecordProcessCrash`). `first` fires on the first fault death, `latched` on the third,
counting FAULT deaths only (`isGpuFaultDeath`, see [Counted, not reported](error-reporting.md#counted-not-reported)): a kill, a Windows
session-teardown exit or a death after the quit began is written to the record but never ticks, or every shutdown with the app open
would read as a GPU death on the dashboard. Neither fires again for the rest of the RUN, even across a later decay reset and a fresh escalation -
the phase gate is per-run, not per-window, which is what keeps this at exactly two analytics events no
matter how many separate incidents one launch has. `exitCode`'s `-1` sentinel does NOT carry the same
meaning it does for `utility_worker_crashed` above: there `cause` says why no code exists, but here it
means Electron's `child-process-gone` event reported no exit code, a routine and more common case.
The latch governs this analytics tick ONLY. The durable escalation record is written on every death
from the first (see [Counted, not reported](error-reporting.md#counted-not-reported)), because the death that actually kills the app is one
JS never hears about: Chromium calls `RecordProcessCrash`, and the `LOG(FATAL)` under it, from the
delegate rather than from the observer notification Electron emits `child-process-gone` from. Live
reporting is impossible here for the same reason - the browser process is gone before an async
Sentry POST queued at that moment could transmit. A GPU fallback that the tracker records from
`gpu-info-update` ticks no analytics event, because it is not a death. Through Electron 41 a
launch-failure ladder produced no `child-process-gone` at all and left this count at zero. On
Electron 44 the launch failures Chromium survives arrive as `child-process-gone` with reason
`launch-failed`, count as fault deaths, and tick `first` and then `latched`. The launch failure
that ends in the fatal still never reaches JS.

The curated `feature` vocabulary is `ANALYTICS_FEATURES` in `src/main/analytics/usage.ts`:
`command_terminal`, `worktree_session`, `board_profile`, `popout_window`, `browser_pane`,
`mcp_server`, `mobile_bridge`, `usage_dashboard`, `quick_find`, `settings`, `agent_monitor`,
`semantic_memory`, `dictation`, `backlog`, `changes_panel`, `conversation_viewer`,
`board_integration`, `pull_request`, `workflow`. Each feature adds at most one `feature_used` event per user
per day, so the list is a budget decision, not a free enum. `dictation` counts a dictation that
inserted text, including a stop that timed out and committed the live partial. Renderer-reported features cross one
IPC channel (`analytics:trackFeatureUsed`) and are re-validated against this list in the main
process. Onboarding milestones and feature first-use flags persist in
`<configDir>/analytics-usage.json`, alongside the last-run version that powers `update_outcome` and
the artifact domains already reported ([Error reporting](error-reporting.md)). `update_outcome`'s
`trigger` comes from `<configDir>/update-install.json`, saved just before each install starts;
the run-duration checkpoint lives beside it in `analytics-run.json`, in its own file because it is
rewritten once a minute and a torn write must never blank the lifetime flags. `semantic_memory`
counts only a search whose query actually embedded (a lexical fallback is not a use),
`board_integration` counts an import fetch or execute through any provider, `pull_request`
counts a PR actually linked to a task, never the automatic sweeps that find nothing, and `workflow`
counts a workflow that started, from the Workflows page or an agent, never one only saved.

`first_launch` marks a new install: each install sends it at most once. The analytics dashboard does
not count new users by it. It counts installs whose first event ever falls in the range, because `first_launch`
starts with 0.71.0 and a first run that is offline never sends it. A launch is an
install's first when nothing an earlier run writes was on disk: no `analytics-usage.json` and no
global `index.db`. The flags file alone is not enough, because it and its `lastRunVersion` only
exist since 2026-08-29, while every release has opened `index.db` on every boot. A flags file that
is there but corrupt also counts as an earlier run. The first run spends the once by writing
`lastRunVersion`, whether analytics is on or off, as the lifetime milestones do. The once is spent
before the event leaves, and nothing retries it: a first run that quits before the client sends its
queue, or whose request fails, never counts. Two things it misses on purpose: an install whose
config folder was deleted reads as new and sends it again, and installs that ran before the release
that added it never send it, so the count starts there.

`agent` is the adapter id from a fixed allowlist (`claude`, `codex`, `gemini`, `qwen`, `opencode`, `aider`, `cursor`, `warp`, `copilot`, `kimi`, `droid`, `ollama`, `grok`, `antigravity`, `goose`). `model` is the CLI-level model identifier the agent itself reports through its status output (e.g. `claude-opus-4-7`, `gpt-5-codex`, `gemini-2.5-pro`).

`model` is only present on events fired *after* the agent has emitted at least one status update, which means it is omitted on `session_spawn` (model is unknown at spawn time) and may also be omitted on `session_exit` / `task_complete` for very short sessions that exited before the agent reported a model.

For Claude sessions, `model` is normalized to its base id via `parseModelId` (`src/shared/agent/model-id.ts`) before being attached, so the 1M-context opt-in suffix and a dated pin no longer fragment the model breakdown: `claude-opus-4-8[1m]` -> `claude-opus-4-8`, `claude-haiku-4-5-20251001` -> `claude-haiku-4-5`. This is a display-layer grouping only - the exact spawnable id is unaffected.

`permissionMode` on `session_spawn` / `task_complete` is the RESOLVED mode the session record
actually spawned under (from `resolveEffectivePermissionMode`), not the task's raw override
(which is null for most tasks, meaning "inherit"). `session_spawn` fires inside the spawn,
before the session's record is inserted, so it reads the mode the spawn carried onto the session
(`SpawnSessionInput.permissionMode`, `SessionManager.getSessionPermissionMode`); a Command
Terminal carries none. `worktree` says whether the session ran in a
git worktree. `intentional` on `session_exit` distinguishes a deliberate kill/suspend (tagged by
the session manager) from a genuine agent-side exit, closing the crash-versus-intentional blind
spot.

`costUsd`, `inputTokens`, `outputTokens`, and `toolCalls` are cumulative session metrics, omitted when not yet available (e.g. a session that exited before any usage was recorded). `session_exit` carries `costUsd`/`toolCalls` only, since its token counts would otherwise be a point-in-time context-window snapshot rather than a cumulative total; `task_complete` is the source for cumulative token counts.

Every event carries `clientId`, a pseudonymous id Kangentic generates (see "Unique Installs" below), as Umami's distinct id rather than a property (see "Our Umami server" below). `app_launch` and the lifetime-once events `feature_first_use` and `onboarding_milestone` still pass it as a `clientId` property, as they did when that was how installs were counted; the Umami client takes it out of the event data, so it is stored once. `first_launch`, the newest lifetime-once event, has no properties at all.

`board_snapshot` sends counts only: the number of columns, whether the board deviates from the
seeded default (compared against `DEFAULT_SWIMLANES` in `src/main/db/migrations/default-data.ts`
by count and name-set), a bucketed task count (never the exact figure), and the number of Board
Profiles. Column names and task content never leave the machine.

`settings_snapshot` answers "what are people actually running with", the question that changes a
default; a stream of setting-changed events would only say what was touched. It carries only the
settings that differ from their default, from a fixed allowlist of seventeen global settings
(`SETTINGS_SNAPSHOT_ALLOWLIST` in `src/main/analytics/settings-snapshot.ts`): `knowledgeGraph.indexingEnabled`,
`knowledgeGraph.enabled`, `knowledgeGraph.localModel`, `knowledgeGraph.acceleration`,
`agent.maxConcurrentSessionsEnabled`, `agent.maxConcurrentSessions` (bucketed `1-3` / `4-7` / `8` / `9-12` / `13-16` / `17+`),
`agent.autoResumeSessionsOnRestart`, `agent.idleTimeoutEnabled`, `agent.idleTimeoutMinutes`
(bucketed `0` / `1-15` / `16-29` / `30` / `31-60` / `61+`), `browserAutomation.enabled`, `browserAutomation.allowEval`,
`browserAutomation.restrictNavigationToLocalhost` (sent as `browserAutomation.localhostOnly`,
since property keys stay at or under 40 characters, the cap the imported Aptabase history was held to), `mobileBridge.relayMode`,
`dictation.language`, `windowLightDismiss`, `animationsEnabled`, and `autoUpdate`. Property keys are the
settings-registry ids, except that one renamed key. Every listed setting is global-scoped, so there is always a value to read
with no project open; `agent.executionMode` is project-scoped and deliberately absent. The
allowlist is a security control before it is a budget one: the global config also holds server
URLs and auth, relay URLs, CLI paths, init scripts, and shortcuts, none of which can be read by
the snapshot, and a listed key can only leave through a closed shape (a boolean, an enum drawn
from a fixed set, a bucketed number, or a short pattern-checked string). A stored value outside
that shape is sent as the literal `other`, never verbatim. Cosmetic settings and settings already
carried by other events (permission mode, worktrees, and the default agent and model on
`session_spawn`) stay out. An all-defaults run still sends the event with `deviations: 0`, which is
itself the signal that the defaults are right.

### app_error sources

`source` discriminates the failure path: `uncaughtException`, `unhandledRejection`,
`render-process-gone` (extras: `reason`, `exitCode`), `error_boundary` (extras: `boundary`,
`panel`), `updater`, `pty_spawn` (extras: `shell`, a name from a fixed list and never a path,
`cwdExists`, `shellExists`, `errno`, `platform`, `arch`; for a spawn on an SSH host `shell` is
`host_login` and `cwdExists` and `shellExists` are `unknown`, since this computer's disk says
nothing about the host; a spawn an SSH host's link refused sends
the fixed message `A remote host link refused the spawn`, because its text names the host), `pty_spawn_cwd_missing` (extra: `platform`),
`worktree_removal` (a worktree the task's leftover reap had left a process in could not be removed,
or a Done move's removal, one of its scheduled retries but the last, or the cold open's retry
failed on Windows with `EBUSY` on the folder itself, or on the `rmdir` of a folder inside it,
with no holder any probe
could see, which is counted here and never sent to Sentry; extras: `reason` (`reap_left_running` or `no_holder_seen`), `caller`, `profile`, `errno`,
`platform`, each a fixed word, never a path),
`agent_launch` (a pause or kill before the typed line ran, sooner than an earlier launch of the
same shell took to run its line, counted in place of an `abandoned` report; extras: `reason`
(`stopped_before_shells_usual_line`), `agent`, `shell` (a name from a fixed list), `ended_by`
(`pause`, `kill`), `platform`; and a Design agent start that stopped at a startup screen its user
answers, counted once per agent and screen per run in place of a `start_stalled` report; extras:
`reason` (`start_stalled_on_user_screen`), `agent`, `startup_screen` (an `AgentStartupScreen`
word), `platform`),
`agent_accounts` (an account problem counted in place of a report: a usage or sign-in read whose
every failed CLI run in a row timed out while the pty host's watchdog said the OS did not run it,
once per streak; a stale usage read streak whose plan check marked the account refused, once per
streak; a usage read skipped because the CLI is too old for the flags it needs, once per streak; or,
for an agent that keeps each home's login apart, its own home that took a listed login
while no Kangentic window held the focus and no Kangentic sign-in ran, once per agent per run;
extras: `reason`
(`run_timed_out_host_not_scheduled`, `cache_stale_plan_refused`, `cli_too_old`,
`outside_sign_in_while_away`),
`account_problem` (`usage-read-empty`, `identity-read-failed`, `identity-changed`), `agent`,
`platform`),
`agent_session_id` (an agent's session id that came after the capture window while the pty host's
watchdog said the OS did not run it between the spawn and the capture, counted once per agent per
run in place of an `AgentSessionIdCapturedLateError` report; extras: `reason`
(`late_id_host_not_scheduled`), `agent`, `platform`; and a late or missing id that waited behind a
startup screen its user answers, counted once per agent and screen per run in place of its report;
extras: `reason` (`id_behind_user_screen`), `agent`, `startup_screen` (an `AgentStartupScreen`
word), `platform`; and a late id that landed with its session's first prompt, so the agent's start
was slow and the capture was not, counted once per agent per run in place of its report; extras:
`reason` (`id_with_first_prompt`), `agent`, `opening_prompt` (`command_line`, `typed`, `none`,
`unknown`), `typed_line_s` and `captured_after_s` (seconds buckets), `platform`),
`task_reap` (a task leftover reap or a leftover-list Stop that ran out of time while the pty host's
watchdog said the OS did not run it, counted once per stage and code per run in place of a
`task_reap` report; a reap that failed in pass `first` is run once more first, and counted only when
that run fails the same way; extras: `reason`
(`reap_tool_timeout_host_not_scheduled`), `stage` (`reap`, `stop`), `code` (`window_list`,
`host_timeout`, or another step code that names a timeout), `platform`; and a failure a Command
Terminal's later reap settled, counted once per stage, code and outcome per run in place of its
report: `reason` `reap_failed_later_reap_done` when the later reap finished, or
`reap_failed_later_reap_skipped` when a terminal ran under the tag again, with `stage`, `code`,
`platform` and `caller` (`command_terminal`, `lost_command_terminal`)),
`secondInstanceNoWindow`, `duplicateCreateWindow`, `createWindowBeforeMcpSettled`,
`globalDbUnreadable`, and `startupFailure`.

The last four are all startup-path faults in `src/main/index.ts`.
`duplicateCreateWindow` fires when `createWindow` is called while a live main window already
exists, and `createWindowBeforeMcpSettled` when it runs before `startMcpHttpServer` settled;
both report an ordering bug rather than a user-visible failure.
`globalDbUnreadable` carries the sanitized open error when the global database cannot be read,
or the mkdir error when its data folder cannot be created,
and `startupFailure` the sanitized error from any other throw in the startup body.

`secondInstanceNoWindow` is the window-lifecycle fault: a second launch hit the single-instance
lock and found the running process alive with no main window, which off macOS means a browser
lane survived the teardown sweep and held the window count above zero, so `window-all-closed`
never fired. The handler rebuilds the window either way; the event is what keeps the underlying
leak visible instead of being absorbed by the recovery. It is not sent on macOS, where an app
outliving its window is the ordinary lifecycle rather than a fault.

Renderer errors (`source: error_boundary`) carry two extra properties that say *where* the error
happened, since a message alone is rarely enough to locate one. `boundary` is `root`, `panel`, or
`unhandled_rejection` and identifies which of the three reporters caught it; `panel` is the
failing panel's static label. Both read directly, because a string literal and a prop survive
minification. The React component stack never crosses IPC: a production stack frame embeds a
`file://` URL containing the user's home directory, and a trail of component names reduced from it
arrived mangled anyway (React takes frame names from `fn.name` and the packaged renderer bundle is
minified), so that property was dropped. Sentry receives the real, symbolicated stack instead, with
paths normalized (see [Initialization and scrubbing](error-reporting.md#initialization-and-scrubbing)); `boundary` is the field to reach for first on the
usage analytics side.

`message` and `panel` are capped at 180 characters locally (`MAX_ANALYTICS_STRING_LENGTH`). That
was Aptabase's server-side cap, and it stays so a message reads the same in the imported history
and in the live data.

`boundary` classifies only `source: error_boundary` events. The other `app_error` sources
(all raised in the main process)
never carry it, and they are separate from the local crash-log system under
`.kangentic/logs/crashes/`, which records its own JSON files and never reaches usage analytics.

Every event also carries the app version and the app language, and Umami derives the OS from the
request's user agent and a country and region from the IP address, which it does not store
(see "Our Umami server" below).

### Unique Installs

Kangentic generates its own pseudonymous `clientId` and sends it with every event as Umami's distinct id (see "Our Umami server" below). Our server counts one user per install: `SESSION_FROM_DISTINCT_ID`, a setting of our fork since its release 2.0.0 (6 Dec 2026), derives the session id from the app, a fixed salt and the distinct id alone. Stock Umami 3.5.1 also hashes the IP address and the User-Agent, so an install that changed network, or whose User-Agent carried a new Chrome version after an update, started another session. Measured on 6 Dec 2026, before the switch, live 0.70.0 traffic ran 43 sessions for 31 installs over the week, and sessions recorded before it stay split. The IP address and the User-Agent still go into the hash that makes a visit id. The analytics dashboard counts new installs by distinct id, from each one's first event (see `first_launch` above).

The id is 32 characters everywhere: what Umami receives, what Settings > Privacy shows and copies, the Sentry user, and every event property. `resolveClientId` cuts it to `CLIENT_ID_LENGTH` (32), cached and fresh values alike, so a cache written by an older release with the full 64-character digest reads back as its first 32. An older release's random fallback id was a UUID with dashes, and it reads back as its first 32 characters, dashes included, because those are the 32 the deletion script and the history import key on for that install. Umami keeps only the first 50 characters of an id, so a 64-character id a user quoted for deletion matched nothing on the server; the analytics repository's `delete-install.sh` and the import of the Aptabase history both key on the first 32.

- **Derivation:** `clientId` is the first 32 characters of an HMAC-SHA256 digest of the OS machine id (SHA-256-hashed first, in `src/main/analytics/machine-id.ts`) and a hash of the OS home directory, keyed with a fixed Kangentic salt. It is a one-way, non-reversible digest containing no raw machine identifiers, paths, or usernames.
- **Stability:** stable across app updates and a clean uninstall/reinstall, because it is derived from the OS install itself rather than data Kangentic's own uninstaller would remove. It is unique per OS user, so two accounts on a shared machine get distinct ids.
- **Fallback:** if the OS machine-id source is unavailable (e.g. a hardened or containerized environment), or the read does not answer within 3 seconds, Kangentic falls back to a random id (a UUID without its dashes, 32 hex characters) persisted locally; that id does not survive a reinstall.
- **Control:** `clientId` is sent wherever analytics is on (by default only in an official build) and shares the same `KANGENTIC_TELEMETRY` control as every other event below - there is no separate opt-out.

## What We Don't Collect

- Task titles, descriptions, or any user-generated content
- File paths, project names, or code (stack-frame paths are normalized to the app root, and in
  Sentry event text every registered project root is rewritten to `[project]` and the machine's
  home directory to `~`, before they leave the machine)
- Console output in Sentry breadcrumbs, except lines under a short list of diagnostic tags, which
  are rebuilt without error text and with paths redacted. Click breadcrumbs lose their title and
  label text, and request breadcrumbs lose any URL that is not Kangentic's own (see [Tags, sessions
  and breadcrumbs](error-reporting.md#tags-sessions-and-breadcrumbs))
- Usernames, emails, or account names
- Task creation, task start, or mid-board task moves (only done-entry is tracked)
- Per-feature content: `feature_used` says a feature was touched that day, never what it was
  used for

## Why

- Understand how many people use Kangentic and on which platforms
- Measure product effectiveness (task completion rates, agent success rates)
- Prioritize development based on actual usage patterns
- See where new installs stall (the onboarding funnel) and which features earn their keep
- Diagnose crashes with actionable, grouped, symbolicated reports instead of truncated strings

## How It Works

Kangentic sends usage analytics to its own server, which runs [Umami](https://umami.is), an
open-source analytics platform:

- No cookies
- IP addresses give a country and region and go into the hash that makes a visit id, and are never
  stored
- No name, email or account is collected or stored

The distinct id is Kangentic's own pseudonymous, non-reversible `clientId` (see "Unique Installs"
above), which Settings > Privacy calls the Analytics ID. It carries no name, email or account. It is
stable, so the GDPR treats it as personal data rather than anonymous, and kangentic.com/privacy
says so.

### Our Umami server

Every event `trackEvent` sends goes to `https://analytics.kangentic.com`, which runs our fork of
Umami and is deployed from the [Kangentic/analytics](https://github.com/Kangentic/analytics)
repository. `src/main/analytics/umami.ts` is the client.

- **Shape.** Each event is a `POST /api/send` with Umami's web payload: the fixed Desktop website
  id, hostname `desktop.kangentic.com`, the app version as the path (`/0.70.0`) and as the bare
  page title (`0.70.0`), the app's locale, the event name and its properties as `data`.
- **The install is the distinct id.** Every payload carries `clientId` as Umami's distinct `id`,
  on every event rather than only `app_launch`. It is taken out of `data`, so it is stored once and
  the server's 13-month id replacement leaves no copy behind. Events tracked before the id
  resolves at startup wait in a queue of at most 50; an event without an id would count a made-up
  visitor. The server counts one user per id (see "Unique Installs" above).
- **One page view per clock hour.** Umami counts a day's users from that day's page views only,
  so before the first event of each UTC hour the client sends a page view at `/<version>`. An
  install that only sends events on a day still counts, and Views reads as hours of use.
- **The OS comes from the User-Agent.** The client sends a Chrome-shaped User-Agent naming this
  machine's platform, which Umami reads as Windows 10, Mac OS or Linux. Electron's own carries
  `Electron/`, which Umami would read as a bot. The OS version and Linux distro travel on
  `app_launch` instead (above).
- **IP addresses.** Umami records a country and region from the IP address and stores no IP. Since
  release 8.0.0 of the analytics repository (23 Dec 2026) the server records no city. It still
  stores the cities it recorded before that release.
- **No crash on a dropped response.** `postToUmami` listens for `error` on the request and on the
  response. A response that fails after its headers throws from `IncomingMessage.destroy`, and
  with no listener it reads as a fatal: an earlier analytics SDK that left the response bare did
  exactly that (DESKTOP-26).

Settings > Privacy shows this id as Analytics ID, with a Copy button (`analytics:getClientId`), so a
user can quote it to ask for their data to be deleted. The mobile app uses the same name.

All telemetry egress happens in the main process. Renderer errors reach it over IPC (the
`analytics:trackRendererError` funnel for usage analytics, the Sentry SDK's internal IPC transport for
error reports); the renderer never opens a network path of its own.

Nothing is sent from the quit path. The `before-quit` handler is synchronous by rule
(`.claude/rules/synchronous-shutdown.md`), the client issues one HTTP request per event with no
flush hook, and every shutdown route exits before that request can complete, so any event fired
there is lost. That is why run duration is reported by the next launch (above) rather than by a
close event.

### Local verification

To see the event stream directly, point the client at a local sink instead of the production
server. `KANGENTIC_UMAMI_URL` replaces the server address, so no source edit is needed.

```
node scripts/umami-sink.mjs
```

Then start Kangentic with `KANGENTIC_TELEMETRY=1`, `KANGENTIC_UMAMI_URL=http://localhost:3000`,
and `KANGENTIC_ERROR_REPORTING=0` in its environment (the last one because error reporting
inherits the telemetry switch, and a dev build should not start sending real errors to Sentry just
to watch analytics). For a worktree preview, pass them through the launcher, which merges them
into the dev server's environment:

```
node scripts/worktree-preview.js --env KANGENTIC_TELEMETRY=1 --env KANGENTIC_UMAMI_URL=http://localhost:3000 --env KANGENTIC_ERROR_REPORTING=0
```

Each `/api/send` prints as `[umami] <event name, or pageview> <url> id=<first 8 of the analytics ID>
(<id length> chars) <data>`, so the 32-character id shows on every line. A local Umami works the
same way, with its own address in the variable.

Each event prints at the sink as it is posted, with its properties, and nothing reaches the
production server. This is the acceptance test for anything near the quit path
(quit each way and confirm the next launch's `app_launch` reports `lastRunExit: clean`; kill the
process and confirm `abrupt`), for the once-per-run events (`settings_snapshot`, one per launch;
`board_snapshot`, once per project viewed, and not on the open that creates one), and for
confirming a removed event stays gone.

## Environment Variables

`KANGENTIC_TELEMETRY` is the superset kill switch (it predates error reporting and its
documented promise - "disables analytics entirely" - is honored: `0` disables usage analytics
AND Sentry). `KANGENTIC_ERROR_REPORTING` controls Sentry alone:

| Variable | Value | Behavior |
|----------|-------|----------|
| `KANGENTIC_TELEMETRY` | `0` or `false` | ALL telemetry disabled: analytics and error reporting (opt-out) |
| `KANGENTIC_TELEMETRY` | `1` or `true` | Telemetry enabled in any build, dev and self-packaged ones included (for local debugging) |
| `KANGENTIC_TELEMETRY` | *(unset)* | Enabled only in official builds (default) |
| `KANGENTIC_ERROR_REPORTING` | `0` or `false` | Error reporting disabled; analytics unaffected |
| `KANGENTIC_ERROR_REPORTING` | `1` or `true` | Error reporting enabled in any build (unless `KANGENTIC_TELEMETRY=0`) |
| `KANGENTIC_ERROR_REPORTING` | *(unset)* | Inherits the `KANGENTIC_TELEMETRY` behavior |
| `KANGENTIC_UMAMI_URL` | a server URL | Replaces `https://analytics.kangentic.com` as the Umami server, for the local sink or a local Umami (see "Local verification") |

An official build is a packaged app that our release workflow made. `release.yml` sets
`KANGENTIC_OFFICIAL_BUILD=1` on its build step, and `isOfficialBuild` in `scripts/build.js` turns
that into a constant in the bundle when the run is in `Kangentic/kangentic`. A dev run
(`npm start`) and a copy you package yourself with `npm run package` or `npm run make` are not
official, so they send nothing unless a switch turns them on. Usage events and error reports read
the same function, `telemetryOnByDefault` (`src/main/analytics/build-origin.ts`). Every launch prints
one `[telemetry]` line to the console with the build's origin and whether each of the two is on. The
log file has it only when Persist console logs is on (`developer.persistConsoleLogs`).

This is a default, not a security control. Anyone can set `KANGENTIC_OFFICIAL_BUILD` and
`GITHUB_REPOSITORY` on their own build. A self-packaged copy of 0.75.1 or earlier sends both by default, because those versions had no such check.

### Opt-out examples

**Windows (PowerShell):**
```
$env:KANGENTIC_TELEMETRY = "0"
```

**Windows (System):**
Add `KANGENTIC_TELEMETRY` with value `0` in System Properties > Environment Variables.

**macOS / Linux:**
```
export KANGENTIC_TELEMETRY=0
```

Add the export to your shell profile (`~/.bashrc`, `~/.zshrc`, etc.) to make it permanent.

## Data Retention

Usage analytics events are kept on our own Umami server, and the server replaces an analytics ID
that is more than 13 months old, so it no longer links to the install.
Error reports follow the Sentry organization's plan retention (30 days on the current plan).
