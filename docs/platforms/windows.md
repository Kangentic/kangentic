---
type: Reference
title: Windows
description: "Windows-only behavior: the AUMID that ties the taskbar icon to the installer shortcut, what Windows 10's ConPTY sends for a clear and the alt screen, the node a bash profile adds put on PATH for Git Bash hooks, the MSVC runtime shipped beside onnxruntime, core.longpaths for worktrees, why MAX_PATH rarely binds and where it does (ninja, CMake), and how CHROME_CRASHPAD_PIPE_NAME is kept from terminal children."
tags: [windows, aumid, conpty, msvc-runtime, long-paths, crashpad]
sources:
  - resource: src/main/git/windows-path-budget.ts
  - resource: src/main/pty/buffer/spawn-handoff.ts
  - resource: src/main/shared/child-env.ts
  - resource: src/main/agent/shared/hook-node.ts
  - resource: src/main/agent/shared/git-for-windows.ts
  - resource: src/main/window-utils.ts
  - resource: build/msvc-runtime.js
---
# Windows

## Windows Taskbar Identity (AUMID)

Windows resolves a taskbar icon by matching the running window's AppUserModelID (AUMID) to a `.lnk` shortcut with the same AUMID. A matching shortcut outranks `BrowserWindow.setIcon()`, and the button shows the shortcut's icon, or its target exe's when the shortcut has none. With no match, `setIcon()` paints the button. The NSIS installer creates shortcuts with the `appId` from `electron-builder.yml`.

`app.setAppUserModelId()` in `src/main/index.ts` must use `com.kangentic.app` in packaged builds to match the `appId` in `electron-builder.yml`. In dev mode the process AUMID is `com.kangentic.dev`.

The first time the notification presenter is created, Electron writes a Start Menu shortcut named after the exe (`Electron.lnk` in dev) with the process AUMID and no icon. Packaged builds go through the same steps and look right because electron-builder stamps the logo into `Kangentic.exe`. Dev cannot brand that file for good. Electron validates the shortcut's target, working directory, AUMID and CLSID, never its icon, and any mismatch rewrites the whole file with no icon.

So a dev window takes its own AUMID, `com.kangentic.dev.window`, from `applyDevTaskbarIdentity` (`src/main/window-utils.ts`) before its first show. `createWindow()` and the pop-out manager both call it, and any new window with its own taskbar button must too, or it falls back to the process AUMID and a separate button with the Electron logo. A Browser pane popup takes no call. Its `parent` makes its host window its owner, and Windows gives an owned window no button of its own. An offscreen browser lane is never shown. Toasts use the process AUMID, so dev toasts still show Electron. A packaged window never takes this ID, because it would no longer match the installer's shortcut or a user's pin.

## PTY children and Crashpad's handler

Once `@sentry/electron` starts Electron's `crashReporter`, Crashpad runs a crash handler for Kangentic, and Chromium tells Kangentic's own child processes how to reach it. On macOS and Windows that hand-off also reached every process an agent or a user started from a terminal, so their crashes landed in our crash database and reached Sentry as the foreign-crash warning (see [Error reporting](../telemetry/error-reporting.md)). The two platforms leak through different mechanisms, fixed in different places: the Windows one is below, and the macOS one is [mach exception ports](macos.md#macos-mach-exception-ports). Linux is not affected: Crashpad installs in-process there, and exec resets it.

### Windows: the handler's pipe name

Chromium's `components/crash/core/app/crashpad_win.cc` has the browser process put its handler's pipe in its own environment, as `CHROME_CRASHPAD_PIPE_NAME`, so the processes Chromium starts can connect to it. A non-initial Crashpad client that finds the variable registers with that handler. Every child that copied main's `process.env` passed the variable on, and an Electron program started from a terminal registered with our handler. VS Code's `code` CLI is Code.exe in Electron's node mode, and its crash reached Sentry DESKTOP-1S as `module: Code.exe` on 0.45.0. On a packaged build, main exports exactly this one Crashpad variable, and a task terminal inherited the same pipe name.

The variable stays in main's `process.env`. Kangentic's renderer, GPU and utility processes (the pty host, retrieval, embed, dictation, line count) find the handler through it, so deleting it there would silently lose their crash dumps. Instead, `src/main/shared/child-env.ts` builds every child env: `childProcessEnv(overrides)` copies main's environment without the variable, and `withoutOwnProcessVariables(env)` drops it from an env a caller built. Both also drop `CHROME_DEVEL_SANDBOX` when it names our own Linux sandbox helper, and keep a value the user set. The strip runs on every platform, and the pipe name exists only on Windows. It sits at these chokepoints:

- `buildSpawnEnv` (`src/main/pty/spawn/pty-spawn.ts`): every session and Command Terminal PTY.
- `spawnOffMainCli`, `spawnOffMain` and `execAsync` / `execFileAsync` (`src/main/utility-process/`): everything main ships to the pty host, which is every exec, every headless agent run, every git call, and every other child main starts with a stream or a stop. `spawnOffMain` strips on its local fallback as well.
- `spawnOffMainPty` (the model-picker probe, the Antigravity print runner, the account sign-in terminal) and `spawnWithAbort` (the post-worktree init script, and git with or without a host) strip before they choose a route, and `off-main-exec.ts` strips on its local fallback as well.
- The direct launches: `spawnCli`, `run_script` automations, `SHELL_EXEC` shortcuts, the non-interactive fetch env, the WSL reap, and the macOS process-tag reader's tool launches.
- The git calls outside a lifecycle. Three run repository hooks, filters or merge drivers: Pull from base's `merge --ff-only`, the carry of uncommitted changes into a new worktree (`apply --3way` and the reads before it), and the Command Terminal's cold-start checkout and `merge --ff-only`. The rest are reads and one config write: the branch summary, the commit graph, blame, file history, the diff watcher's git directory, the Done drop's pending-changes probe, and a task's branch-switch config write. All of them go through `gitAt` (`src/main/git/git-client.ts`, which runs on `execFileAsync`). The app no longer reads git through simple-git, which started every command on its caller's thread.

`tests/unit/child-env-parity.test.ts` fails on a `...process.env` spread or an `env: process.env` anywhere else in `src/main` (a deliberate exception carries `// crashpad-env-ok: <reason>`), and on a `delete process.env` of the variable.

What still inherits it, by decision:

- The utility processes Kangentic forks. They need it to report their own crashes.
- One fixed system tool main spawns directly, which starts nothing: the `taskkill` in `src/main/shared/child-tree-stop.ts`, for a run whose host died, a no-host fallback child, and every CLI run at quit. The pty host's own launches (taskkill, its process listing) inherit the host's env too.
- `shell.openPath`, `openExternal` and `showItemInFolder`, `app.relaunch`, and the updater. Electron gives them no env option. `openPath` can open a file in an Electron app that is its default, so this is the one real gap, and its only fix is the global delete ruled out above.

No git call inherits it. `git cat-file` (`git-object-reader.ts`) and the `ls-files` in the workspace file index (`project-entry-search.ts`) used to be started by main with its whole environment. They start through `spawnOffMain` now, which strips the pipe name like every other route. Every git call passes the rest of main's environment on, so a `GIT_DIR`, `GIT_CONFIG_GLOBAL` or `GIT_CONFIG_PARAMETERS` inherited from whatever launched Kangentic reaches it, as it always reached the lifecycle's git. That includes `GIT_CEILING_DIRECTORIES`, which a dev preview sets so git in a preview project cannot find the worktree above it.

What still leaks shows up as the Sentry warning "Foreign process crash reached Kangentic's crash database", split by its `module` tag and release (see [Error reporting](../telemetry/error-reporting.md)).

## Windows 10's ConPTY

Every agent launch types the shell's clear in front of the agent command, and that clear is how Kangentic tells the shell's output from the agent's (`findSpawnHandoffClear`, see [Output streaming](../architecture/sessions/output-streaming.md)). Windows 10's inbox ConPTY draws it differently from Windows 11's. `scripts/probe-conpty-handoff-shape.js` measured it on Windows 10 LTSC 2021 (10.0.19044) under KVM, with pwsh 7, Windows PowerShell 5.1 and cmd each typing the real prelude in front of a stub agent, on node-pty 1.2.0-beta.18:

- **The clear.** No `\x1b[2J` and no `\x1b[3J` reach the stream. Each shell's clear arrives as a blank repaint: cursor-home, `\x1b[K\r\n` on every row but the last, then `\x1b[K\x1b[H`. Kangentic looked for the escapes only, so on Windows 10 it never saw a launch's agent start. The overlay waited out its 15 s ceiling, and the launch report sent Sentry DESKTOP-2J and DESKTOP-4J. A run of at least three blank rows ending with the cursor home now counts as the clear. A shell's own redraw before the typed line runs never ends that way, because the cursor sits after the prompt.
- **The alt screen.** `\x1b[?1049h` and `\x1b[?1049l` never reach the stream. The host draws the alternate buffer as the same blank repaint followed by the agent's text. So on Windows 10 a fullscreen agent's alt-screen entry is not a start sign, and Kangentic's alt-screen state stays on the normal buffer.
- **The start.** The host sends `\x1b[2J\x1b[m\x1b[H` with no `\x1b[?9001h` in front of it, and the window title ends in BEL.

Windows 10 22H2 (10.0.19045) gave the same shapes for cmd and Windows PowerShell 5.1. Its pwsh 7 cells never ran the stub, so pwsh 7 there is unmeasured.

The same run with node-pty's bundled host (`useConptyDll: true`) sent `\x1b[H\x1b[2J\x1b[3J` and passed `\x1b[?1049h` through, as Windows 11 does. Kangentic does not switch Windows 10 to it. Under the bundled host node-pty reports a shell's exit only once every process attached to its console has left (measured on Windows 11 with a shell that exited while a child it started kept running: the inbox host reported the exit at 3.3 s, the bundled host only at 7.9 s, once the child was killed). The dead-shell cleanup in `.claude/rules/pty-teardown-grace.md` starts at that exit, and Claude's exit on a console close was measured only on the inbox host.

## Windows: hooks that start node

Every agent whose hooks Kangentic installs as command lines starts the event bridge as a bare `node` (`AgentAdapter.hooksRunNode`). Claude Code on Windows runs each hook and its status line in Git Bash as `bash -c`, which reads no profile, so `node` resolves only on the PATH the session inherited. A user whose node only a bash profile adds (an nvm or fnm line in `.bash_profile`) has node in a Git Bash terminal and nowhere else. Started from PowerShell, every one of that Claude's hooks fails, and on Windows 10, where the alt screen never reaches the stream (above), the hooks are the only start sign, so the launch never shows as running (Sentry DESKTOP-76, #1021).

`scripts/probe-claude-hook-node.js` measured it on 2026-12-09 with Claude Code 2.1.340 on Windows 11 build 26300, in a sandboxed home with the API pointed at a closed port, so nothing signs in or is billed. It types a Kangentic-shaped line into Windows PowerShell 5.1 with every folder holding `node.exe` taken off its PATH and Git's folders left on, and a SessionStart hook and status line that run `node <marker>`:

- `node-missing`: no node anywhere. Neither ran, and Claude printed `SessionStart:startup hook failed /usr/bin/bash: line 1: node: command not found`.
- `profile-only`: node's folder exported only by the home's `.bash_profile`. Neither ran, with the same line, so a login profile does not reach Claude's `bash -c`.
- `profile-only-resolved`: the same profile, with node's folder appended to the PATH PowerShell started with. Both ran.

So at boot `src/main/agent/shared/hook-node.ts` asks `which('node')` on main's PATH. When that finds nothing on Windows, it runs Git for Windows' own `bash.exe` (found through the same candidates as Goose's hook PATH, `src/main/agent/shared/git-for-windows.ts`, never a bare `bash`, which can be WSL's) as an interactive login shell, reads the path `type -P node` prints between markers, and appends that folder to main's PATH, after everything already there. Every local session's environment is built from main's at spawn (`buildSpawnEnv`), so each later session, and the Git Bash its hooks run in, finds node. A local spawn of a node-hook adapter waits up to 5 s for the lookup, which matters only for a spawn at startup. `KANGENTIC_SHELL_ENV=off` skips the shell. macOS and Linux need none of this: `restoreShellEnv` merges the login shell's PATH at boot. Every launch report of such an adapter says which way it went, as `node_on_path` ([Error reporting](../telemetry/error-reporting.md)).

`tests/unit/hook-node.test.ts` runs the chain on Windows with real shells: node only in a temp home's `.bash_profile`, then Windows PowerShell 5.1 starting `bash.exe -c "node ..."` with the session environment `buildSpawnEnv` builds. Without the lookup the hook fails with `node: command not found`; after it the hook runs. It runs in `.github/workflows/shell-quoting-windows.yml`.

## The MSVC runtime beside onnxruntime

The embed worker loads onnxruntime-node's `onnxruntime_binding.node`. On Windows the binding and the `onnxruntime.dll` beside it import the Microsoft C++ runtime: `MSVCP140.dll`, `MSVCP140_1.dll`, `MSVCP140_ATOMIC_WAIT.dll`, `VCRUNTIME140.dll` and `VCRUNTIME140_1.dll` for onnxruntime-node 1.30.0. Electron links its own C runtime statically, so nothing in the install provided them. A machine without the Visual C++ Redistributable, or with one older than the toolset onnxruntime was built with, failed the worker's `require` with `ERR_DLOPEN_FAILED` ("The specified module could not be found.") on every fork, and semantic search fell back to keyword matches (Sentry DESKTOP-38). The dictation worker's sherpa-onnx binaries import no MSVC runtime DLL, so it was never affected.

`build/msvc-runtime.js` ships the runtime app-local, which the redistributable's terms allow. At afterPack it reads the import tables of every `.dll` and `.node` beside the binding, and copies each runtime DLL they name from the build machine's Visual Studio redist folder (`VC\Redist\MSVC\<version>\<arch>\Microsoft.VC14x.CRT`). It reads the directory again after each copy, because a runtime DLL can import another one, until no new name appears. It finds the redist folder through `VCToolsRedistDir`, which a Developer Command Prompt sets, and through every install vswhere reports whose redist holds a CRT folder for the target arch, and takes the newest. Windows looks beside a module loaded by full path before it looks in System32, so the shipped copies are the ones that load. A run on Windows 11 confirmed it: with the five DLLs beside a copy of the binding, `process.report` listed every one from that directory, and without them every one came from `C:\WINDOWS\SYSTEM32`.

That order is also why the version matters. An app-local runtime older than the toolset the binaries were linked with would replace a newer system copy and break machines that work today, so the build fails unless the redist it finds is at least the highest linker version the binaries record (14.44 for onnxruntime-node 1.30.0). It also fails when no redist is found, and when the redist lacks a DLL the binaries import. Packaging Windows locally therefore needs Visual Studio 2022 17.14 or later, or Visual Studio 2026, or either one's Build Tools, with the "Desktop development with C++" workload and its redistributable component (`Microsoft.VisualStudio.Component.VC.Redist.14.Latest`). The C++ tools alone are not enough: an install without that component names a redist version but has no CRT folder to copy from, and the build error lists it with that reason. The `windows-latest` runner that `release.yml` and `package-smoke.yml` use has to carry a new enough redist too, and the package-smoke Windows job, which runs on each pull request that touches `build/`, is what proves it does.

Two gates in afterPack hold it. `verifyMsvcRuntimeBesideBinding` re-reads the directory and fails on any imported runtime DLL that is not in it. The embed runtime probe (`verifyEmbedRuntimeLoads`, `build/verify-unpacked-worker.js`) then loads the binding under the packaged Electron and reads `process.report`'s list of loaded modules: a runtime DLL loaded from anywhere but beside the binding fails the build. A load alone would prove nothing, since every build machine has the runtime in System32.

If a binding still cannot load on a user's machine, the embed client stops forking for the rest of the run instead of re-forking after each decay window (`latchOnLoadFailure` in `src/main/utility-process/restart-policy.ts`). See [Knowledge Graph index and workers](../architecture/knowledge-graph.md).

## Windows Long Paths

Git worktrees live under `.kangentic/worktrees/<n>/`, which can push deeply nested file paths past Windows' default 260-character limit. Kangentic enables `core.longpaths=true` on Windows during worktree creation (both as a per-command flag for `git worktree add` and as a persistent config in the worktree's local git config). This activates the `\\?\` extended-length path prefix, allowing paths up to 32,767 characters. macOS and Linux are unaffected (1024-4096 byte `PATH_MAX`). See [Worktree creation](../architecture/worktrees/worktree-creation.md#windows-long-paths) for details.

## Windows MAX_PATH is mostly not the wall people expect

It is tempting to treat 260 as a hard ceiling for everything inside a worktree. Measurement says
otherwise. Taken on 2026-07-30 inside a 98-character Kangentic worktree of a React Native / Expo
project, with `node_modules` a real directory rather than a junction:

| | |
|---|---|
| Files | 75,133 |
| Longest absolute path | **337** |
| Files already over MAX_PATH (260) | **1,958** |
| `npm install`, `expo prebuild`, Gradle | all completed |
| `LongPathsEnabled` | `0` |

Node, the JVM and Git route around MAX_PATH with the `\\?\` prefix, so they are unaffected by the
registry setting and unaffected by depth at these scales. **A length-based warning would have fired
on that healthy tree and told the user nothing true.**

### The limit that does bind is still MAX_PATH, applied to a string you never see

The one thing that failed in that worktree was the native compile. It is tempting to blame CMake's
`CMAKE_OBJECT_PATH_MAX` (250 on Windows), because that warning floods the log. Measurement says
otherwise: raising it to 1000 took the warnings from **402 to zero and the build failed
identically**, so it is a policy warning the build routinely survives, not the cause.

The real mechanism is MAX_PATH applied to a composed path that never appears in any log:

```
ninja explain: output ../prefab/arm64-v8a/prefab/lib/aarch64-linux-android/cmake/
               ReactAndroid/ReactAndroidConfig.cmake of phony edge with no inputs doesn't exist
```

That file exists. Its normalized absolute path is 254 characters. But ninja stats it **relative to
the build directory**, and Windows measures the composed string *before* collapsing the `..`:

| | |
|---|---|
| build directory | 170 |
| relative path | 96 |
| **what Windows actually resolves** | **267** |
| normalized path that exists on disk | 254 |

The stat fails, ninja concludes a required output is missing, re-runs the generator, and loops until
`ninja: error: manifest 'build.ninja' still dirty after 100 tries` - a message that names no path, no
limit, and no file.

A second, independent case appears once the first is cleared: CMake hashes leading components of an
object name to fit its own limit, but when even the hashed floor exceeds that limit it gives up and
emits the **full** unshortened name (395 characters, where the floor would have been 254), and ninja
reports `Filename longer than 260 characters`.

Both are MAX_PATH, and both scale with the checkout root, which is why a short root works:

| Checkout | Root | Native build |
|---|---|---|
| `C:\kw` | 5 | builds |
| The project at its normal location | 48 | builds |
| Kangentic worktree, numeric scheme | 73 | fails |
| Kangentic worktree, pre-numeric scheme | 98 | fails |

The practical limit for a given project can only be found by building it, and it moves with the
toolchain: the binding module here was whichever one had the deepest build directory combined with
the longest prefab dependency name.

### What Kangentic does about it

It keeps its own overhead small and bounded, and otherwise stays out of the way. The numeric worktree
folder took Kangentic's contribution from about 49 characters to about 24 (`\.kangentic\worktrees\`
plus a short number); see
[Worktree Directory Naming](../architecture/worktrees/worktree-lifecycle.md#worktree-directory-naming).

There is deliberately **no path-length threshold, no proactive warning, and no configurable worktree
root**. A length check fires on length rather than on the presence of a native toolchain, so it warns
the majority about a failure they will never see, and it cannot observe the case that actually breaks
(the overflow surfaces inside Gradle, in the agent's terminal).

A short worktree root **does** help, as the table above shows, but it can never be a guarantee:
Kangentic controls neither where the user's project lives nor how deep a toolchain builds beneath it.
Bounding its own contribution is the honest limit of what it can promise.

`src/main/git/windows-path-budget.ts` therefore holds no reserves. It recognizes a path-length failure
**after** one has happened, from the error text (`ENAMETOOLONG`, "filename or extension is too long",
"Filename too long", "Filename longer than", "manifest 'build.ninja' still dirty after"), matching
through a wrapped `cause` chain, and `describeWorktreePathLengthCause` appends an explanation so the
user is not left reading raw git output. It is a no-op off Windows.

The CMake `CMAKE_OBJECT_PATH_MAX` strings are deliberately **not** in that list. They are a policy
warning builds routinely survive: measured, they fired 402 times on a build that failed for the ninja
reason above, and zero times on a build that still failed after the limit was raised.

A project whose native toolchain genuinely cannot fit has two options, and the second is usually
better. It can live at a shorter path, which is a property of the project's location rather than of
Kangentic. Or it can point the toolchain's build output somewhere short: Android's
`externalNativeBuild.cmake.buildStagingDirectory`, for instance, moves `.cxx` out of the source tree
and takes checkout depth out of the calculation entirely, which fixes the case at **any** depth
rather than buying a fixed number of characters.

Note that Node resolves through the worktree's `node_modules` junction using the pre-resolution
path, so a tool inside a worktree sees the worktree path even though the junction target lives at
the project root. A junction is not a way around any of this.
