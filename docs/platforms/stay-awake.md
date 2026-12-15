---
type: Reference
title: Stay awake
description: How Stay awake keeps the computer from idle-sleeping while any agent session runs - the rule (task, Command Terminal and workflow agents, local or SSH, battery or not), the per-OS mechanism (a system-required power request through koffi on Windows, Electron's powerSaveBlocker on macOS and Linux), what each OS lists, which Linux desktops honor it, what still sleeps the computer, and how it relates to macOS App Nap.
tags: [power, sleep, stay-awake, powersaveblocker, koffi, windows, macos, linux]
sources:
  - resource: src/main/platform/stay-awake-holder.ts
  - resource: src/main/platform/stay-awake-blocker.ts
  - resource: src/main/platform/stay-awake-main.ts
  - resource: src/main/config/apply-runtime-config.ts
  - resource: src/renderer/components/settings/tabs/PerformanceTab.tsx
  - resource: scripts/package-smoke.mjs
---
# Stay awake

A laptop that idle-sleeps stops every agent mid-run, while the board still shows them working.
Stay awake (Settings > Performance, `stayAwake`, on by default) keeps the computer from going to
sleep on its own while any agent session is running, and lets it sleep as usual once none is
(task #1241).

## The rule

The computer stays awake while any session's status is `running`: a board task's agent, a Command
Terminal's, or a workflow's own agent, local or on an SSH host, on battery or plugged in. A
`queued`, `suspended` (paused) or `exited` session does not hold. There is no tail after the last
one stops and no timer for a session stuck in a wrong state, because running is a fact about the
process, not a guess about activity.

Two consequences follow, and both are intended:

- A task agent left idle at its prompt holds until the When idle timer pauses it (Performance >
  Pausing agents, on by default at 30 minutes), which is why the two cards sit together. With
  that timer off, it holds until the agent stops.
- A Command Terminal is never paused (`.claude/rules/command-terminal.md`), so an open one holds
  until it is closed.

A shell pane never holds. It runs no agent and is never paused, so a hidden one left open beside
its task would keep the computer awake until the task reached Done.

`StayAwakeHolder` keeps the set of running session ids from the session manager's
`session-changed` events, and rebuilds it from `listSessions()` when it attaches, on every `exit`
and `session-removed`, and whenever the pty host is lost or restarted. An exit rebuilds rather than
dropping its id, because a late exit from a PTY a respawn superseded would otherwise end the hold
while an agent works. The switch reaches it through `applyRuntimeConfig`, so a change applies at
once. It logs `[STAY-AWAKE] hold started` once a hold is taken and `[STAY-AWAKE] hold released`,
and the packaged smoke reads the first.

## What still sleeps the computer

The hold stops idle sleep only. A closed lid, the Sleep command from the Start or Apple menu, and
critical battery still sleep the computer, and the screen still turns off. The switch's own line
does not say so; the settings search text and this page do.

## Per platform

### Windows

Electron's `powerSaveBlocker.start('prevent-app-suspension')` is not used here. Chromium maps it
to `PowerRequestExecutionRequired` only (`RequestType()` in
[`power_save_blocker_win.cc`](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/services/device/wake_lock/power_save_blocker/power_save_blocker_win.cc)),
and [Microsoft's `PowerSetRequest` documentation](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-powersetrequest)
says an execution request implies `PowerRequestSystemRequired` only on S3 systems. A Modern
Standby laptop (S0 low power idle, most current Windows laptops) would still idle-sleep.

So main makes the request itself, through koffi, which already ships unpacked for the pty host's
Windows reader. It calls `PowerCreateRequest` once per run with a simple-string `REASON_CONTEXT`,
then `PowerSetRequest(PowerRequestSystemRequired)` to hold and `PowerClearRequest` to release. A
failed set or clear closes the request handle, which ends the request, before the fallback takes
over.
`powercfg /requests` (an elevated prompt) lists it under `SYSTEM:` on `Kangentic.exe`, with the
reason `Kangentic: an agent is running`. koffi is imported lazily, on Windows only, at the first
hold. A failed load or call is reported once (`stay_awake` chokepoint) and the blocker falls back
to `powerSaveBlocker`, which still keeps an S3 machine awake.

On a Modern Standby machine on battery, Windows ends system requests five minutes after the sleep
timeout has passed (Microsoft's `PowerSetRequest` remarks). `powercfg /a` says whether a machine
is one.

### macOS

`powerSaveBlocker.start('prevent-app-suspension')`. Chromium creates a
`kIOPMAssertionTypeNoIdleSleep` assertion named by Electron's product name, so
`pmset -g assertions` and Activity Monitor's Preventing Sleep column show the Kangentic process
holding `NoIdleSleepAssertion named: "Electron"`. Electron's API takes no reason text.

App Nap is a separate mechanism with its own holder ([macOS](macos.md#app-nap-while-an-agent-works)):
main, the pty host and the retrieval worker each hold an `NSProcessInfo` activity that allows idle
sleep while a session is active, local or on an SSH host (the pty host's follows a remote agent through the SSH router). The App Nap and Stay awake modules do not import each other. Held together they are harmless, since the assertion
already makes the app ineligible for App Nap, and with Stay awake off the activity still keeps the
app out of App Nap.

### Linux

`powerSaveBlocker.start('prevent-app-suspension')`. Chromium tries the XDG portal
(`org.freedesktop.portal.Inhibit`, for a sandboxed build only), then
`org.gnome.SessionManager.Inhibit`, then `org.freedesktop.PowerManagement.Inhibit`. GNOME honors
the second; KDE Plasma and other desktops that implement the freedesktop PowerManagement service
honor the third. On a desktop that offers neither (a bare window manager, many tiling setups)
Chromium does nothing and logs nothing, and the computer sleeps on its own schedule.

## How it is checked

- `tests/unit/stay-awake-holder.test.ts` pins the rule against a fake blocker and session
  manager.
- `tests/unit/stay-awake-blocker.test.ts` pins that the Windows request is system-required, never
  execution-required, and the fallback. No CI runner is a Modern Standby machine, so this is the
  only guard on the request type.
- `scripts/package-smoke.mjs` runs the packaged app with a terminal open and requires the hold
  line, then `powercfg /requests` on Windows and `pmset -g assertions` on macOS. The Linux runner
  runs no desktop, so that leg checks the hold line only.
- `tests/ui/settings-stay-awake.spec.ts` pins the card and that its switch saves.
