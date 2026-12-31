---
type: Guide
title: Developer guide
description: "How to run, build and test Kangentic from source: the dev server, its esbuild boot build and the dev restart, worktree previews and their data isolation, the production and web demo builds, the unit, UI, E2E and demo test tiers, project structure, environment variables, and packaging notes."
tags: [development, build, testing, worktrees]
sources:
  - resource: scripts/dev.js
  - resource: scripts/main-bundle-staleness.js
  - resource: src/renderer/utils/dev-restart.ts
  - resource: src/renderer/components/layout/DevRestartController.tsx
  - resource: scripts/ensure-node-modules.js
  - resource: scripts/verify-node-modules.js
  - resource: scripts/build.js
  - resource: scripts/sentry-upload-gate.js
  - resource: scripts/worktree-preview.js
  - resource: scripts/worktree-vite-config.js
  - resource: scripts/vite-refresh-hook-signatures.mjs
  - resource: vite.config.mts
  - resource: scripts/dogfood-launcher.ps1
  - resource: scripts/sign-dev-electron.js
  - resource: src/main/platform/show-minimized-inactive.ts
  - resource: demo/vite.config.mts
  - resource: demo/compare-posters.mjs
  - resource: vitest.config.mts
  - resource: playwright.config.ts
  - resource: scripts/build-ui-bundle.mjs
  - resource: scripts/serve-ui-bundle.mjs
  - resource: scripts/test-ui-bundle.mjs
  - resource: scripts/ui-shard-plan.mjs
  - resource: tests/ui/dev-server.ts
  - resource: electron-builder.yml
  - resource: package.json
---
# Developer guide

## Prerequisites

- Node.js 22.14+ or 24+. better-sqlite3 13 is built against Node-API 10, which Node 22 gained in 22.14.0. On 22.13 or older the first `new Database()` segfaults with no message (WiseLibs/better-sqlite3#1514), so the unit tier's global setup refuses to start there. vitest 5 separately declares `^22.12.0 || ^24.0.0 || >=26.0.0`
- Git 2.26+ (worktree support)
- Platform-specific:
  - **Windows:** no C/C++ toolchain. Every native module ships a Windows prebuild
  - **macOS:** Xcode Command Line Tools (a macOS package build compiles node-pty's `spawn-helper`)
  - **Linux:** `build-essential`, `python3` only for an architecture node-pty ships no prebuild for (it ships x64 and arm64, so on those it does not compile on install)

## Quick Start

```bash
npm install
npm run dev
```

The dev server starts Vite (renderer HMR), builds main, preload and the workers once with esbuild,
and launches Electron. A later change to those needs a restart (see below).

## Project Structure

```
src/
  main/                    # Electron main process (Node.js)
    agent/                 # Claude CLI command building, bridge scripts, hook management
      claude-detector.ts   # Locates Claude CLI on PATH, caches result
      claude-status-parser.ts # Parses Claude status line output
      command-bridge.ts    # File-based command queue between MCP server and Electron
      command-builder.ts   # Builds claude CLI invocations
      commands/            # Extracted command handlers (used by command-bridge)
        types.ts           # CommandContext, CommandResponse, CommandHandler interfaces
        column-resolver.ts # Shared column name -> swimlane lookup
        task-commands.ts   # create_task, update_task
        inventory-commands.ts # list_columns, list_tasks
        search-commands.ts # search_tasks, find_task
        analytics-commands.ts # get_task_stats, board_summary, session_history, column_detail
        backlog-commands.ts # list_backlog, create_backlog_task, update_backlog_item, delete_backlog_item, promote_backlog
        index.ts           # Barrel + command handler registry
      git-detector.ts      # Detects git installation and version
      hook-manager.ts      # Injects/strips Kangentic hooks from Claude settings
      mcp-server.ts        # Stdio MCP server for Claude Code agents
      trust-manager.ts     # Pre-populates trust entries for worktrees and their repository in Claude's state file
      status-bridge.js     # Hook script: writes usage data to status.json
      event-bridge.js      # Hook script: appends tool events to events.jsonl
      plan-approval-bridge.js # Hook script: approves a plan, an allowed MCP tool plan mode asks about, and a built-in Artifact read, list or publish, when the session's plan-approval.json says to
      background-shell-hint-bridge.js # Hook script: tells the agent a background command keeps its task working
    config/
      config-manager.ts    # Three-tier config: global -> project overrides -> effective
      board-config-manager.ts # Board config (kangentic.json) export, import, reconciliation
    db/                    # SQLite database layer
      database.ts          # DB initialization, WAL mode, connection caching
      migrations.ts        # Barrel re-export (auto-run on open)
      migrations/
        global-schema.ts   # Global DB schema + migrations
        project-schema.ts  # Per-project DB schema + migrations
        default-data.ts    # Default swimlanes, actions, transitions
      repositories/        # One class per table, synchronous queries
        action-repository.ts
        attachment-repository.ts
        attachment-utils.ts  # Shared attachment file handling
        backlog-repository.ts # Backlog task CRUD
        backlog-attachment-repository.ts # Backlog task attachments
        project-group-repository.ts
        project-repository.ts
        session-repository.ts
        swimlane-repository.ts
        task-repository.ts
    transition-engine/     # Transition engine and session recovery
      terminal-submit-scheduler.ts # Task-keyed lifecycle wrapper around TerminalSubmit (cancel-on-rerun, freshlySpawned wait, launch wait for a starting agent, drag-burst coalesce)
      resource-cleanup.ts  # Task resource cleanup (session, worktree, files)
      session-paths.ts     # Session directory path utilities
      session-recovery.ts  # Orphan detection, dedup, resume on app relaunch
      transition-engine.ts # Executes action chains on swimlane transitions
    git/
      worktree-manager.ts  # Worktree creation, sparse-checkout, cleanup
    boards/                # Board integration adapter subsystem
      board-registry.ts    # BoardRegistry + boardRegistry singleton
      shared/              # BoardAdapter interface, auth, mapping, download, source-store, rate-limit, credential stores, loopback sign-in (see integrations/boards.md)
      adapters/
        github-common/     # Shared `gh` CLI client for both GitHub adapters
        github-issues/     # GitHub Issues adapter (stable)
        github-projects/   # GitHub Projects v2 adapter (stable)
        azure-devops/      # Azure DevOps adapter (stable)
        asana/             # Asana adapter (stable)
        jira/              # Jira adapter (stable, Cloud and Data Center)
        linear/            # Linear adapter (stable)
        trello/            # Trello adapter (stable)
        gitlab/            # GitLab adapter (stable)
        bitbucket/         # Bitbucket adapter (stable, Cloud and Data Center)
    ipc/
      register-all.ts      # Thin orchestrator, creates IpcContext, re-exports
      ipc-context.ts       # Shared IpcContext interface
      send-to-renderer.ts  # sendToRenderer: main-window push chokepoint (destroyed-window guard + IPC recorder)
      task-lifecycle-lock.ts # withTaskLock: serializes per-task async mutation
      helpers/             # Shared helper functions (ensureLocalIgnores, getProjectRepos, etc.)
      handlers/
        backlog.ts         # Backlog CRUD, import, promotion handlers
        board.ts           # Swimlane, Action, Transition, Attachment CRUD
        projects.ts        # PROJECT_* handlers, cleanupProject, openProjectByPath
        session-metrics.ts # Session summary and metrics aggregation
        sessions.ts        # SESSION_* handlers, PTY event listeners
        system.ts          # Config, Claude, Shell, Git, Dialog, Clipboard, Window, Notifications
        task-branch.ts     # TASK_SWITCH_BRANCH / TASK_UPDATE_FROM_BASE handlers
        task-crud.ts       # TASK_LIST, CREATE, UPDATE, DELETE, archive handlers
        task-move.ts       # TASK_MOVE handler with priority rules
        tasks.ts           # Task handler orchestrator, bulk operations
        transient-sessions.ts # Ephemeral command-bar sessions (spawn/kill)
    pty/                   # Terminal session management
      paste-engine.ts      # Bracketed-paste primitive (driven by TerminalSubmit.submitContent)
      pty-buffer-manager.ts # Output buffering, scrollback ring buffer (512KB)
      readers/             # Telemetry file readers
        file-watcher.ts    # fs.watch fast path + polling fallback, with a storm guard
        status-file-reader.ts # Watches status.json + events.jsonl for a session
        session-history-reader.ts # Tails an agent's native history file
      session-manager.ts   # PTY spawn, output streaming, lifecycle
      session-queue.ts     # Concurrency limiter with reentrancy-safe promotion
      shell-resolver.ts    # Cross-platform shell detection
      terminal-submit.ts   # Unified byte-pushing engine: submitContent (paste) + submitKeystrokes (slash-command burst with verifier)
    activity-engine/       # Activity-detection subsystem (engine, watchers, telemetry orchestrator)
      engine/              # Single-predicate state machine: activity-engine.ts, shapes, predicate, event-handlers, watchdog, snapshot-writer
      background-shell/    # Process-tree watcher + resume reconciliation; also hosts the agent-absence sweep (retires a session whose agent CLI exited under a surviving shell)
      session-telemetry.ts # Wires engine + watchers + Ctrl+C coordinator (was usage-tracker.ts)
      user-interrupt-coordinator.ts # 3s settle timer for Ctrl+C; synthesizes Interrupted on stuck state
      usage-accumulator.ts # Per-tool stats, per-session usage cache, rate-limit generation stamping and reset catch-up
      rate-limit-ledger.ts # Stamps each rate-limit window's reset generation (free usage resets)
      pr-command-detector.ts # PR command pattern detector
      push-command-detector.ts # git push destination capture (the pushed_branch PR anchor)
      pty-activity-tracker.ts # PTY-byte fallback for non-hook agents
  preload/
    preload.ts             # Context bridge (window.electronAPI)
  renderer/                # React UI
    components/
      backlog/             # Backlog view, task creation, import, promotion
      board/               # Kanban board, columns, task cards, drag-and-drop
      dialogs/             # Settings, task detail, project management
      layout/              # App shell, app rail, title bar, status bar
      terminal/            # xterm integration, activity log
      window-manager/      # Modeless task-detail windows: tiling, snap, drag/resize, persistence
      CountBadge.tsx       # Count badge: the tinted pill after a label (takes its parent's tone), plus the solid overlay on the app rail
      DescriptionEditor.tsx # Markdown editor with preview toggle
      FilterPopover.tsx    # Reusable filter dropdown popover
      LabelInput.tsx       # Tag-style label input with autocomplete
      MarkdownRenderer.tsx # Renders GFM markdown with HTML shown as text; the Changes panel preview's document variant renders sanitized HTML
    hooks/
      useTerminal.ts       # xterm lifecycle, resize, scrollback restoration
    stores/                # Zustand state management
      backlog-store.ts     # Backlog tasks, labels, import sources
      board-store.ts       # Tasks, swimlanes, optimistic updates
      session-store.ts     # PTY sessions, usage, activity, events
      config-store.ts      # App config, Claude detection, theme
      project-store.ts     # Project CRUD
      toast-store.ts       # Notification queue
    utils/
      terminal-clipboard.ts # Terminal copy/paste (OSC 52 write handler, bracketed paste)
  shared/                  # Code more than one process runs, in domain folders (.claude/rules/shared-domain-folders.md)
    types.ts               # All TypeScript interfaces
    ipc-channels.ts        # IPC channel constants (single source of truth)
    docs-links.ts          # Links into the docs site
    i18n/                  # Lingui setup the main process and the renderer share
    agent/, automations/, board/, browser/, git/, sessions/, terminal/, workflows/, ...
                           # One folder per domain, named after its src/main or renderer folder
tests/
  unit/                    # Vitest -- pure logic, no browser
  ui/                      # Playwright + headless Chromium -- mock electronAPI
  e2e/                     # Playwright + real Electron -- opens windows
  fixtures/                # Mock Claude CLI, test helpers
scripts/
  dev.js                   # Development server (Vite + esbuild + Electron)
  build.js                 # Production build pipeline
  worktree-preview.js      # Starts a worktree dev server in the background
  dogfood-launcher.ps1     # Windows: root shortcut that runs npm run dev under a pinned parent PID
```

## Build System

### Development (`npm run dev` / `scripts/dev.js`)

Three parallel processes:

1. **Vite dev server** -- serves renderer with HMR on port 5173 (5174+ in worktrees)
2. **esbuild build** (once at boot, again on an in-app restart, never a watch) -- bundles `src/main/entry.ts` → `.vite/build/entry.js` (package.json `main`, which loads the app and on Linux may start an update instead - see `.claude/rules/linux-home-install.md`), `src/main/index.ts` → `.vite/build/index.js`, `src/preload/preload.ts` → `.vite/build/preload.js`, and the six `utilityProcess` worker entries as their own bundles next to the main bundle: `src/main/pty/host/pty-host-entry.ts` (the pty host: every PTY and its output pipeline, plus main's one-shot child processes - see `.claude/rules/pty-host-out-of-process.md`), `src/main/retrieval/embedder/embed-worker.ts`, `src/main/retrieval/worker/retrieval-worker.ts` (every read and write of the Knowledge Graph index and the agent transcript parses - see `.claude/rules/retrieval-out-of-process.md`), `src/main/git/line-count/line-count-worker.ts`, `src/main/git/worktree-copy/worktree-copy-worker.ts`, and `src/main/transcription/dictation-worker.ts` (the dictation engine - see `.claude/rules/dictation-out-of-process.md`)
3. **Electron** -- launched with `MAIN_WINDOW_VITE_DEV_SERVER_URL` pointing to Vite

Every renderer dev server (`vite.config.mts`, the worktree config, the HMR probe) registers
`scripts/vite-refresh-hook-signatures.mjs` beside `react()`, which gives a custom hook outside a
component module its Fast Refresh signature. With it, an edit that changes a hook's hook list
remounts the caller instead of crashing it, and so does renaming a hook's result variable. For a
hook AppLayout calls, that remounts the whole window. `.claude/rules/hmr-patterns.md` has the
mechanism and the cost.

`dev.js` owns the Electron child and closes Vite when it exits, so the app never calls
`app.relaunch()` under it. A restart the app asks for (changing Graphics acceleration, or the dev
Restart below) writes the file `dev.js` passes as `--dev-restart-file=`, then quits normally, and
`dev.js` rebuilds main, preload and the workers, copies the external scripts, compiles main's
catalogs, and spawns Electron again with Vite still running (`src/main/app-relaunch.ts`,
`restartElectron` in `dev.js`). A failed rebuild restarts anyway, and a bundle that failed keeps
its previous build.

Vite's HMR reaches only the renderer, so a merge that changes main, preload or a worker needs a
restart. `dev.js` watches `src/main`, `src/preload`, `src/shared`, `src/devtools` and
`packages/protocol/src`, rebuilds every bundle in memory (esbuild contexts with `write: false`)
about 2 s after a change, and compares each output's hash, and each bridge or plugin script's,
with the build Electron runs (`scripts/main-bundle-staleness.js`). It writes nothing while Electron runs, because a pop-out
window loads `preload.js` from disk when it opens. When an output differs it sends
`kangentic:main-stale` over Vite's websocket, and the main window shows a persistent "Main process
changed" toast whose Restart, or `Mod+Shift+F5`, restarts through that channel. A restart while an
agent is mid-turn asks first. The root error screen has the same Restart, for renderer code that
already called a preload method the running preload lacks. All of it is dev only. On Ctrl+C or a closed terminal, `dev.js`
waits up to 3 s for Electron to exit on its own before killing it, since Electron gets the same
signal and records a clean exit itself.

**Dependency check at launch.** Before anything loads from `node_modules`, `dev.js` compares the
installed tree against `package-lock.json` with the release gate's comparison
(`checkNodeModules` in `scripts/verify-node-modules.js`). A match costs milliseconds. On a mismatch,
`scripts/ensure-node-modules.js` prints what differs and runs `npm ci`, unless one of these holds,
in which case it launches on the tree as it is:

- `node_modules` is a junction or symlink. A worktree preview links to the root's tree, and `npm ci`
  through the link would replace it or empty the root's tree, which the dogfood instance and every
  preview run from. The checkout that owns the tree installs on its own next launch.
- A process runs an executable from inside `node_modules`, such as a preview's Electron or an esbuild
  service, or on Windows a `node` process has a native addon from it loaded, such as Vite's rolldown
  binding in a vitest run. `npm ci` deletes the tree before it reaches a locked file, so on Windows it
  fails halfway. The scan is `Get-CimInstance Win32_Process` plus each `node` process's loaded modules
  on Windows, `/proc/<pid>/exe` on Linux and `ps` on macOS. Linux and macOS let a loaded addon be
  deleted, so the scan there looks at executables only.
- That process scan fails or passes 5 s. It fails closed.

A failed `npm ci` stops the launch, since it may have deleted part of the tree. The next launch finds
the tree incomplete and installs again.

The esbuild externals (`better-sqlite3`, `node-pty`, `sherpa-onnx-node`, `sqlite-vec`, `@huggingface/transformers`, `koffi`, `libheif-js`, plus `electron` itself) are not bundled. They load at runtime from `node_modules`. The list is declared identically in `scripts/build.js` and `scripts/dev.js`, so change one and change the other. Everything else is bundled. Getting an external into a packaged build is a separate question, covered under Packaging below.

`dev.js` also refreshes Cursor's copy of the team rules and subagents on every start (`writeCursorRules` from `scripts/cursor-rules.js`, which `prepare` runs on every `npm install` too), so a pull that changed `.claude/rules/` or `.claude/agents/` reaches Cursor without a reinstall. A failure there only warns. See [Shared agent instructions](agent-instructions.md).

Flags:
- `--port=<n>` - override Vite port
- `--ephemeral` - isolated data directory, auto-cleaned on exit (used for worktree previews). The data directory is wiped on every boot, so a previous (possibly crashed) preview's clones never persist. Because the wipe also takes the markers that say what the user has already seen, the boot seeds them back: `hasCompletedFirstRun`, `lastWhatsNewShownVersion`, and every announcement in the committed `announcements.json` stamped read. Without that last one the unread badge on the app rail's News item returned on every preview launch.
- `--fresh` - ephemeral preview with NO project pre-cloned or auto-opened, so the app starts on the Welcome Screen. Use it to exercise the first-launch experience (pick a folder, land on the board, onboarding checklist). Implies the same wipe as `--ephemeral`, but deliberately gets NONE of the seeded markers above, so onboarding and unread announcements present as they would to a real first-time user.

**Single-instance lock warning:** a non-ephemeral launch whose Electron process exits almost immediately with code 0 means another Kangentic instance (usually the installed app) already holds the single-instance lock -- the loser exits silently and the holder's window is focused, which looks exactly like a successful dev launch while you are actually using the other build. `dev.js` detects that signature (non-ephemeral, exit 0, under 5s from spawn) and prints an unmissable warning: quit the other instance (including its tray icon and any background processes in Task Manager), then run `npm start` again. Ephemeral previews skip the lock and can never trigger it.

**Dev build marker:** a dev build names itself `Kangentic (dev)` in the title-bar wordmark and in the OS window title, so a dogfooding `npm start` window is tellable from a packaged build in the taskbar without clicking into it. Both strings are gated on the build-time `__KANGENTIC_DEV__` flag and are dead-code-eliminated from a production build. A worktree preview is a dev window, so it gains the wordmark suffix on top of its preview pill, while its own `#<id> - <title>` label still wins the OS title. The two marketing captures (`walkthrough.capture.ts`, `agent-orchestration.capture.ts`) render against the Vite dev server, where the flag is true, so `hideDevOnlyChrome` in `tests/captures/helpers/capture-page.ts` hides the badge; a capture entry point that forgets the call fails `tests/unit/capture-dev-chrome-parity.test.ts`. The scene captures (`scenes.capture.ts`) render against the built demo, which has no badge, and call it only to satisfy that test.

### Dogfooding on Windows (`scripts/dogfood-launcher.ps1`)

A process tree killer that follows recorded parent PIDs without checking creation times can take the dogfooding `npm run dev` tree down from outside. Windows keeps a process's parent PID after that parent exits and later gives the number to a new process. When the killer's own tree holds that number, it counts the older orphan as a child and kills it with everything below it. Aspire's `dcp stop-process-tree` (Aspire 13.6.1, run for every resource tree when an AppHost stops) does this under a forced PID collision. `taskkill /T` and .NET `Process.Kill(entireProcessTree: true)` skip the orphan.

Every process tree has exactly one exposed slot: the PID of the first exited process above its topmost live process. Moving the dev server changes which PID that is. It does not remove it.

- Windows Terminal: `wt.exe` starts `WindowsTerminal.exe` and exits, so the terminal records a dead parent.
- Anything Explorer starts, including a shortcut, a Start menu entry, and an editor with its integrated terminal: `userinit.exe` starts `explorer.exe` at sign-in and exits, so Explorer records a dead parent too.

Windows does not reuse a PID while any handle to that process is open, and the launcher uses that to pin its slot. The `Kangentic (dev).lnk` shortcut runs the launcher in a console of its own. The launcher opens a second `conhost.exe` window running the host, the host opens a handle on the launcher, and the launcher exits. That window's console host records the launcher's PID as its parent, and the host keeps the PID taken for as long as the window is open. The launcher and its console have exited and neither appears in the process list, so a walk coming down from Explorer's slot stops above the window.

The window's console host is `conhost.exe` by name. With the default terminal set to "Let Windows decide", Windows hands a new console to Windows Terminal, and the dev server would die with that window even though it is not the terminal's child.

Measured with forced PID collisions against `dcp stop-process-tree`. An unpinned launcher's PID came back after 1,328 spawns, and the walk from it killed the console host, the shell, and the shell's child. With the pin, the launcher's PID never came back in 28,280 spawns, while its exited console host's PID came back after 5,656. The walk from that reused PID killed only the process holding it and left the dev window, its host, and its child running.

To set it up, run this once from the checkout you dogfood:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\dogfood-launcher.ps1 -CreateShortcut
```

It writes `Kangentic (dev).lnk` to the checkout root. Double-click it there to start the dev server, or pin it to the taskbar. Git ignores it through a `.gitignore` entry, and the checkout's absolute path inside it means each machine generates its own. `-ShortcutPath` writes it somewhere else, such as the Start menu. `-DevCommand` replaces `npm run dev` as the command the window runs. The window prints a green `Pinned:` line before it starts `npm run dev`. A red `NOT PROTECTED` line means the pin failed and the dev server was not started. When `npm run dev` exits, the window stays at a prompt that still holds the pin, so running it again there is covered too.

### Passkey managers in a dev build on Windows (`scripts/sign-dev-electron.js`)

Windows shows third-party passkey managers only to a program with a valid Authenticode signature, and Electron's own `electron.exe` is unsigned. Under `npm run dev`, a Browser pane's passkey dialog therefore offers only a phone and a security key, while Edge and the signed release offer the saved passkey (decision 52 in the [embedded browser decision log](../architecture/embedded-browser/decision-log.md)).

Only someone with a signer role on the release's Trusted Signing account can fix that, and the dogfood shortcut is where they do it. `npm run dev` itself never signs, so a contributor's launch is unchanged. Make the shortcut with the account's tenant id, the directory the release reads from its `AZURE_TENANT_ID` secret:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\dogfood-launcher.ps1 -CreateShortcut -SigningTenant <tenant id>
```

Before it starts `npm run dev`, that shortcut's window runs `node scripts/sign-dev-electron.js --tenant <id>`. A signed `electron.exe` costs a header read and nothing else. An unsigned one, which only an Electron upgrade brings, asks for an Azure sign-in into a temporary profile folder: the Azure CLI shows Windows' account picker, and you pick the account with the signer role. The script signs a copy, swaps it in by renames (Windows allows a rename of a running program, so a preview on the same `node_modules` does not block it), and deletes the folder. No Azure CLI sign-in outlives the run, and the machine's own `az` profile is never read. A sign-in not finished in three minutes, or any other failure, prints one line, and the dev server starts unsigned.

The shortcut signs before `npm run dev` installs, so the launch that installs a new Electron runs it unsigned. The next launch through the shortcut signs it.

### Production (`npm run build` / `scripts/build.js`)

0. Sets `NODE_ENV=production`, prints whether the Sentry symbol upload is enabled or skipped, and
   prints whether the build is official (`KANGENTIC_OFFICIAL_BUILD=1` in `Kangentic/kangentic`,
   which only `release.yml` sets). The first two are load-bearing. The Sentry bundler plugins skip
   their upload when `NODE_ENV` is `development` and say so only at debug level, and printing
   nothing at all when the token was absent is how two releases shipped with unreadable stacks.
1. `tsc --noEmit` (type check)
2. Vite builds renderer → `.vite/build/renderer/main_window/`
3. esbuild bundles the launch entry + main + preload + the six utility-process workers (embed, line-count, worktree-copy, dictation, retrieval, pty-host) and four worker threads (the pty host's spawn worker and transcript worker, the retrieval worker's checkpoint thread, and main's artifact picture thread), minified.
   A build that uploads fails on any bundle whose sourcemap did not reach the upload
   (`scripts/sentry-upload-gate.js`, see [Error reporting](../telemetry/error-reporting.md#sourcemaps-and-debug-files)), in step 2 as well as here.
4. Copies the bridge scripts that `EXTERNAL_SCRIPTS` (`scripts/copy-external-scripts.js`) lists to `.vite/build/`: `status-bridge.js`, `event-bridge.js`, `plan-approval-bridge.js`, `background-shell-hint-bridge.js`, `browser-policy-bridge.js`, `design-edit-bridge.js`, `mcp-relay-bridge.js`
5. Uploads node-pty's shipped Windows PDBs to Sentry as debug files (`uploadNativeDebugFiles`):
   Windows leg only, gated on a `KANGENTIC_SENTRY_TOKEN` / `SENTRY_AUTH_TOKEN` upload token and on
   the build being authorized to upload (CI, or a local `KANGENTIC_SENTRY_UPLOAD=1`). A missing
   token or a local build is a no-op that says so; with an authorized upload, a failed upload, or
   one whose scan found no debug files, FAILS the build rather than warning past it. The upload runs
   through the `sentry` package's SDK (`createSentrySDK`), with the CLI's usage telemetry off.

### Web demo (`npm run build:demo` / `demo/vite.config.mts`)

The renderer built for a plain browser, so the site and the docs can embed the actual app. A
second Vite invocation, never a second entry in the shared config: it reuses `vite.config.mts` as
a factory, forces production semantics (`__KANGENTIC_DEV__` false, every plugin named `sentry-*`,
the upload gate included, dropped by name, no sourcemaps), and writes `dist/demo/`, which is gitignored and outside every packaging
glob. One plugin injects five classic scripts ahead of the module bundle: the scene registry, the
boot script (`demo/boot.js`: the URL contract, config overrides, still and embed styles, the
hand-over to `demo/stage.html` that hosts a direct visit at the site's 1600 by 1000, the
pre-reveal step runner, a silent microphone in place of `getUserMedia`, the in-place display
language switch that stands in for a restart (`demo/language.ts`), a focus outline held back
until a visitor's first input, the demo's own faces (Roboto and Inconsolata, registered before the
frame reports ready so a poster's text never reflows at the lift, with every terminal on one 6 by
14 cell at 12px and a line height of 1.17; `demo/README.md`, "Fonts"), and, for each scene-only
row a frame names, a `document.write` of that row's own script, so it runs ahead of the seed), the webview shim
(`demo/webview-shim.js`: an iframe standing in for Electron's `<webview>` in the Browser pane,
onto a bundled page with the project's own data at its dev URL), `tests/ui/mock-electron-api.js`
verbatim, and the generated seed (the sample install from `tests/captures/helpers/demo-dataset.ts`
plus, per recording under `tests/captures/fixtures/demo/`, its opening and final terminal frames,
its working-tree diff split into the three scopes, the last output peek its Monitor row shows and,
for a working session, how that peek changes over the recording, the agent message trail a board
card prints under the default Card Preview, and the scaffolded project's git history, blame, and
per-commit diffs from `tests/captures/fixtures/demo/history/`, captured by
`scripts/capture-demo-history.mjs` from the repo `scripts/lib/demo-scaffold-repo.mjs` builds
out of the scaffold's `commits.json`, the Knowledge Graph each project's map draws from
`tests/captures/fixtures/demo/graph/`, built by main's own pipeline in a preview through
`scripts/capture-demo-knowledge-graph.mjs` (`--keep-maps` keeps the drawn maps and only updates
which recorded sessions have no node), and the archived tasks' Completed Tasks rows from
`tests/captures/fixtures/demo/archived/`, real headless runs recorded by
`scripts/capture-demo-archived-runs.mjs`). The
seed leaves out the recorded sessions of a scene-only row (frames, diff, peeks, trail, blame):
the plugin emits them as `scene-rows/<task>.js`, which only a frame naming the row loads. The
plugin also emits every
recording's timed byte stream under `recordings/`, which the live frame fetches when a terminal
mounts to replay the session as it happened, the agent boots a drag or a new Command
Terminal starts (recorded per task and per project by `scripts/capture-demo-sessions.mjs` from
the dataset), the `claude --resume` boot a Resume replays for a session paused at its
recording's end (recorded by the same script as `resume-<sessionId>.json`), and a workflow's own
agent planning it (`workflow-<workflowId>.json`, recorded by the same script against a seeded
preview, beside the plan it saved under `workflow-plans/`), a note sent from the Browser pane
(`send-<sessionId>.json`, the manifest's `browserSends`: the session's conversation resumed and
sent the note the way Send sends it), whose rest frame ships as `send-frames/<session>.js` for only
a frame that shows that session finished, plus the agent transcript behind a session under `transcripts/` (from
`tests/captures/fixtures/demo/transcripts/`, derived by main's own parsers), which the
conversation viewer fetches when it opens. The five scripts, the recordings, the transcripts, the Knowledge Graph file, the scene-only row scripts, the send rest frames, and the guest pages carry a content hash in their
names, as Vite's own chunks do, so a copy GitHub Pages cached from an earlier release is never
paired with a new seed. Beside them it emits `scenes.json` unhashed: the scene list (name, reach, the alt text a
docs figure carries, the maintainer description), the frame size (1600 by 1000), and the app
version, generated from the same registry the page boots, which is what kangentic.com reads at
build time to embed a scene by name. `--base=<path>` on the CLI
moves the base path; the GitHub Pages deploy (`.github/workflows/deploy-demo.yml`, called from
the release graph after `publish-release`, and by `/demo-workflow`'s refresh card (`/refresh-demo`)
between releases) builds with `--base=/kangentic/`. `demo/README.md`
documents the URL contract, the scenes, the numbers, and the Electron-only surfaces that stay
inert in a browser. A scene's scripted pointer is the dot kangentic.com's hero draws, read from
`@kangentic/branding` (`assets/pointer/`) by `demo/pointer.ts`, and `demo/README.md` also documents
the `kangentic-demo-scale` message a host posts so the dot keeps its size in a scaled frame.
`npm run demo:serve` serves the build for a manual look (open
`/demo/stage.html`), `npm run demo:serve:fresh` builds it first, and `npm run demo:measure` reports its weight, its boot timings, the cost of
hosting 1, 4 and 8 frames on one page, and the JS heap after a forced GC (`node demo/measure.mjs
--heap` narrows that to the cases the site budgets). Both run `demo/measure.mjs`.

The scene registry (`tests/captures/scenes.ts`) has a second consumer: `npm run capture` builds
the demo, then `tests/captures/features/scenes.capture.ts` opens every scene in it by URL and
screenshots it per theme into the gitignored `captures/<timestamp>/scenes/`. The rig has no scene
applier of its own; `demo/boot.js` is the applier for both consumers, and it plays a held gesture
(a card mid-drag, a right-click menu) in the still as its choreography's pose, with the page's own
synthetic pointer (`demo/choreography.ts`). A scene whose subject keeps moving
after `ready` (the Knowledge Graph's camera flight) names `settle`, and the rig shoots only once
those elements hold still; it refuses a poster of the map's no-GPU card. `npm run demo:posters`
(`demo/posters.mjs`) drives that same rig for the site's docs figures: every scene in the `clay`
and `rust` themes at the frame's 2x (`CAPTURE_THEMES`, `CAPTURE_RESOLUTIONS`, and
`CAPTURE_OUTPUT_ROOT` into `dist/demo-posters/`), checked against the build's own `scenes.json`
(every scene at every theme, every PNG 3200 by 2000, the build's version equal to
`package.json`'s) and zipped with a `manifest.json` as `dist/demo-posters-<version>.zip`. The
manifest also carries each poster's `focus` rect, which the rig measures on the still and writes
beside it as a `.focus.json` sidecar, and under its own `hero` key the landing page's hero at 1x
and 2x (`hero.capture.ts`). The rig shoots in the full Chromium build with its scrollbars, once the
frame stops changing, and in the faces the demo ships, so a set shot on any OS is the release set.
`deploy-demo.yml` shoots the set, and its `gate` job (`demo-poster-gate.yml`) runs
`npm run demo:poster-gate` on Windows, macOS and Linux, which fails when a live frame lays out
differently from its poster. It deploys the demo with that set only when the gate passes. A rollback skips the gate, since that demo passed it before it was tagged. `npm run demo:compare` lists the stills that differ between a set and the live one, and
writes a page showing them side by side; `demo/README.md`
("The poster set", "Fonts", "The poster gate") carries the manifest shape and the reasons.

### Other build and check scripts

- `npm run build:host` (`scripts/build-host.mjs`) builds the program Kangentic installs on an SSH
  host: one tarball per CPU, into `dist/host`, holding a pinned Node, the helper bundle and
  node-pty's Linux prebuild. See [SSH remote](../platforms/ssh-remote.md).
- `npm run cursor:rules` (`scripts/cursor-rules.js`) writes the Cursor copies of `.claude/rules/`
  and `.claude/agents/`. Every `npm install` and `npm start` runs it too. See
  [Agent instructions](agent-instructions.md).
- `npm run check:integrations` (`scripts/check-integrations.mjs`) asks Trello, Jira, Linear and
  GitLab whether the browser sign-ins this checkout ships still work, the same check
  `.github/workflows/integrations.yml` runs every day. See
  [Boards](../integrations/boards.md).
- `npm run check:distribution` (`scripts/check-distribution.mjs`) checks what an install and an
  update depend on outside this repository: the latest release and its assets, the npm launcher,
  and the domain's and certificates' end dates. The same workflow runs it daily. See
  [Scheduled checks](../releases/scheduled-checks.md).

### Worktree Dev

In worktrees, `dev.js` bypasses `vite.config.mts` and creates an inline Vite config (`scripts/worktree-vite-config.js`). This avoids pattern-matching issues where `.kangentic/**` in the watch ignore would match the worktree's own path. It also gives worktree servers an isolated Vite dep cache (`<worktree>/.kangentic/vite-cache`; `vite.config.mts` uses `.kangentic/vite-cache-tests` when loaded from a worktree, e.g. Playwright's webServer), because the worktree's `node_modules` is a junction to the main repo's, and sharing the default `node_modules/.vite` would let a worktree server boot invalidate the running main server's cache and break its dynamic imports.

**The dependency bundle runs in a child that exits.** Vite pre-bundles dependencies in the process that runs it, and that process keeps the memory. A worktree preview booted on a cold cache held 2,838 MB of commit for its whole life; relaunched on the cache it left, 489 MB. So before it creates its server, `dev.js` runs `scripts/vite-prebundle.js`, which builds the same inline config, fills the cache through Vite's `optimizeDeps`, and exits. The config is shared because Vite keys the cache on a hash of it, and a cache built from another config would be bundled again in the server. Measured after the change: the dev server held 497 MB on a cold boot and 464 MB on a relaunch, and the child took 289 ms when the cache was already current. A child that fails only costs that memory, since the server then bundles in-process as before. The exit cleanup below also keeps the cache, so a relaunch starts warm.

`scripts/worktree-preview.js` creates a `node_modules` junction/symlink from the worktree to the repo root, then starts the dev server in the background: `node scripts/dev.js` run detached with `windowsHide`, with no terminal window, its output in a log file beside the exit record (`os.tmpdir()/kangentic-preview/<hash>-<port>.log`, which outlives the ephemeral cleanup). `--env KEY=VALUE` (repeatable) merges a variable into that server's environment. Values may not contain quotes, newlines, or `& | < > ^ %`, and must not carry a secret. `--terminal` keeps the old launch, a native terminal running the server, where `--env` is spliced into the terminal command because the new tab inherits the terminal host's environment. `tests/unit/worktree-preview-env.test.ts` pins both forms.

**A preview never takes the foreground (#1302).** An agent launches previews while the owner works or plays a game, and the old launch opened a terminal tab and a maximized, activated window. Now the launcher passes `--background` to `dev.js`, which adds `--kangentic-background-launch` to Electron's launch (`src/main/background-launch.ts`, pinned to dev.js by `tests/unit/background-launch-parity.test.ts`). Main's `ready-to-show` then shows the never-shown window minimized and not activated, Win32 `ShowWindow(SW_SHOWMINNOACTIVE)` through koffi (`src/main/platform/show-minimized-inactive.ts`), instead of `maximize()` and `show()`, behind `__KANGENTIC_DEV__`. That raw call skips Electron's own show, and a preview shown only through it stayed a blank window after the user restored it: in front and focused, with no composited frame and one animation frame a second. So the window's first `restore` runs Electron's `showInactive()`, which turns Chromium's drawing on. A background preview's pop-outs open the same way, and no path an agent can reach reopens, focuses or restores one while the main window stays minimized (`src/main/background-preview.ts`). A click on a notification and a second launch are the user's own, so they still raise it. An in-app restart asked for while the window is minimized writes a `background` line into the restart request, and `dev.js` relaunches with the flag again; a window the user restored comes back shown.

Electron's `minimize()` is not enough. On a hidden window it shows it with `SW_SHOWMINIMIZED`, which activates it. Measured on Windows 11 with Electron 45 by an `EVENT_SYSTEM_FOREGROUND` hook, which logs every switch however brief: five probe launches with `minimize()` each took the foreground for a moment, though a 250 ms `GetForegroundWindow` sampler saw only one of them. Five probe launches with `SW_SHOWMINNOACTIVE`, and seven real preview launches captured and evaluated through `kangentic_devtools_*`, logged no switch to a preview window. The owner's own Kangentic held the foreground before each `minimize()` switch, and the probes ran under its agent. Typing and a key chord were checked on the earlier `minimize()` launch, by the sampler only. What a minimized window needs:
- **Screenshots.** CDP `Page.captureScreenshot` of a minimized window timed out at 4s with nothing holding it, and returned in about 33 ms with overlapping 1x1 `capturePage({ stayHidden: true })` calls on the window's own page. `holdGuestRendering` (`src/main/browser/cdp/guest-capture-hold.ts`) holds a hostless page that way while its window is minimized. `capturePage` itself captured with or without the hold. In the first seconds of boot a held capture still missed the 5 s bound on three launches of five, and the next one returned in under 100 ms both times it was tried, so the dev bridge retries a miss once while its window is minimized. That retry has not been seen to fire: the miss did not come back on demand. A first screenshot that still fails is taken again a few seconds later.
- **Input.** CDP clicks, `Input.insertText`, and key events landed in the minimized window with no OS focus, so the bridge never raises it.

macOS and Linux run the same calls and are unmeasured.

`node scripts/worktree-preview.js --stop --port=<port>` writes a stop file; `dev.js` then asks Electron to quit through the dev inspection bridge (`POST /quit`) so the app runs its real quit path (sessions suspended, PTYs killed, the run recorded as a clean exit), and kills it only if that has not finished within 8s. The launcher waits up to 45s for the dev server to exit before force-killing. In a dev build, moving a task to Done or To Do, or deleting it, writes the same stop file for every preview in the task's worktree before the leftover reap (waiting 15s, never force-killing).

**Stopping is near-immediate.** Deleting the two repo clones under `.kangentic/data` in place took about 7s on Windows, and the preview counted as running the whole time. Now the exit cleanup renames `.kangentic/`'s contents (all but the Vite dependency cache) and `.vite/` into a `.kangentic/trash-<pid>-<time>` folder, which takes milliseconds on one drive. Then it exits and leaves the delete to a detached `scripts/preview-trash-delete.js`. That script also removes `.kangentic/` once it is empty, and the next boot hands any trash it left to a fresh deleter. Measured on Windows: closing the app window took 7.2s to the dev server's exit before and 0.56s after, with the trash gone 6s later in the background. A graceful `--stop` returns in about 0.3s. A rename that a held handle refuses falls back to deleting that entry in place.

**One preview per worktree.** Every preview of a worktree uses the same `<worktree>/.kangentic/data`, and both a launch and an exit cleanup delete it. A relaunch that overlapped the previous preview's exit once lost its clone's `.git` to that cleanup. The fill that followed (`git -C <clone> reset --hard HEAD`) then searched upward, found the worktree itself, and wiped every uncommitted change in it. Three things now stop that:
- **The launcher.** It refuses to start while another preview of the worktree is running, and prints the `--stop` command. It waits for one that is shutting down, up to the same 45s. It tells the two apart by the PID file and a stopping marker (`preview-<port>.stopping`, or the `--stop` request file). `dev.js` writes the marker the moment a stop, a closed terminal, or a closed window reaches it, and removes it with the PID file as the last step of its cleanup (`scripts/preview-isolation.js`). The exit record cannot serve here, because the `--wait` watcher clears it within a second.
- **The dev server.** `dev.js` starts the preview's Electron with `GIT_CEILING_DIRECTORIES` set to the preview-projects folder. Electron, its git calls and its agent terminals inherit that, so git started inside a preview project can never find the worktree above it. Every git call in the app (`gitAt` in `src/main/git/git-client.ts`, and `spawnWithAbort`) passes main's environment on, so the variable reaches each one.
- **Devtools git calls on a clone.** The fill, the team-config checkout and the Seed File Changes button go through `runPreviewGit` (`src/devtools/main/ephemeral-projects.ts`), which sets the same ceiling at the clone's parent. `ensurePreviewClone` clears a leftover clone folder that lost its `.git`, because `git clone` refuses a non-empty destination. Every worktree shares one object store, so another session's git maintenance can pack and remove a loose object mid-clone, which fails as `fatal: hardlink different from source` until the repack ends. A failed clone is therefore tried three times, 4 seconds apart. If the last attempt fails too, the preview opens no project, so no `preview.lock` appears and the `kangentic_devtools_*` tools answer `no-lockfile`. The reason is in the preview's log, `<worktree>/.kangentic/data/logs/`. It used to fall back to opening the worktree itself as its board.

`tests/unit/preview-git-isolation.test.ts` and `tests/unit/preview-isolation.test.ts` pin all three against a real repo holding uncommitted work.

`node scripts/worktree-preview.js --wait --port=<port>` blocks until that preview exits, then exits with a code that says why: `0` clean (app window closed or `--stop`), `1` watcher usage/setup error, `2` crashed (dev server exited non-zero), `3` vanished (force-killed with no recorded exit). `dev.js`'s `cleanup()` writes a small `{ pid, exitCode }` record under `os.tmpdir()` (see `scripts/preview-exit-record.js`) as its first statement, since ephemeral mode removes the whole worktree `.kangentic/` directory on exit and nothing under the worktree would otherwise survive to tell the watcher how the server exited. The `/preview` skill runs this backgrounded by default so the harness delivers a task-notification when the preview exits.

## Testing

Four tiers. Pick the lowest one that can fail for the reason the bug would. What earns a test and
what earns a CI job are in `.claude/rules/test-value.md`, and the evidence behind it is in the
[test suite audit](../audits/test-suite-audit.md).

### Unit Tests (`tests/unit/`)

```bash
npm run test:unit
```

- **Runner:** Vitest
- **Speed:** Sub-second
- **What to test here:** Pure logic -- parsers, filters, state machines, utility functions
- **No build needed**, no browser, no Electron
- **Real databases:** better-sqlite3 loads under the unit tier, so a suite that needs SQLite opens
  the real driver with `openTestDatabase()` from `tests/unit/helpers/test-database.ts` (`vec: true`
  loads sqlite-vec, `prepared` records each statement's SQL). Do not probe for the driver and skip:
  `tests/unit/better-sqlite3-loads-in-vitest.test.ts` already fails if it stops loading, and
  `tests/unit/helpers/node-api-floor.ts` stops the whole run on a Node without Node-API 10
  rather than letting each worker segfault
- **Isolated data directory:** every test file gets its own throwaway `KANGENTIC_DATA_DIR` (and,
  on Windows and Linux, platform config base) from `tests/unit/helpers/isolate-data-dir.ts`, so a suite that reaches the
  real `getGlobalDb()` can never open the developer's own database
- **No network lookup:** `tests/unit/helpers/no-network-check.ts` stubs the launch report's
  network check for every file, so a spawn never resolves a real host. Its own test unmocks it

### UI Tests (`tests/ui/`)

```bash
npx playwright test --project=ui
```

- **Runner:** Playwright with headless Chromium
- **Speed:** a test that boots its own page pays that boot before its first assertion, so a test
  here must need a browser
- **What to test here:** React components, forms, dialogs, drag-and-drop, board interactions
- **Two ways to load the app.** Locally the specs load it from the Vite dev server, which
  Playwright starts: no build, and an edit shows on the next run. CI builds the renderer once per
  shard as a static development bundle (`npm run build:ui-bundle`, into `dist/ui-bundle/`) and
  serves that with `KANGENTIC_UI_BUNDLE=1`. The dev server answers one request per source module,
  759 of them into a browser context with no cache, and that boot was most of what a UI test cost.
  The bundle is the development app, so every test hook is in it.
  `npm run test:ui:bundle -- tests/ui/<spec>` builds and runs the CI way, for a spec that fails on
  CI and passes locally.
- **Reaching the app from a spec:** through `window.__zustandStores` and
  `window.__kangenticTestModules` (`src/renderer/App.tsx`), never `import('/src/renderer/...')` in
  the page, because a bundle serves no source path. A spec that needs the dev server itself (it
  fails a module by its source path, or drives the HMR client) loads the page from
  `DEV_SERVER_URL` in `tests/ui/dev-server.ts`, after one `warmDevServer()` call: on CI nothing
  else loads from the dev server, so its first boot is a cold start. `tests/unit/ui-bundle.test.ts`
  fails a spec that does neither, and one that skips the warm-up.
- **CI shards:** each UI shard runs the spec files `scripts/ui-shard-plan.mjs` assigns it by
  measured time, from `tests/ui/shard-timings.json`. A new spec needs no entry: it is weighed by
  its test count until `node scripts/ui-shard-timings.mjs <run-id>` refreshes the file from a green
  run's logs.
- **Vite's log:** the webServer pipes Vite's stdout, so its "page reload", "new dependencies
  optimized" and "server restarted" lines print as `[WebServer]` lines in the run. `gotoVite`
  (`tests/ui/helpers.ts`) logs every navigation it retried or adopted, with what navigated the page.
- **Mock:** `tests/ui/mock-electron-api.js` injects a full in-memory mock of `window.electronAPI` via `addInitScript()`. Supports full CRUD for projects, tasks, swimlanes, actions, sessions, config, attachments.
- **Pre-configure:** `window.__mockPreConfigure(fn)` lets tests set up mock state before React mounts
- **Asserting a tip:** every tooltip is a `Tooltip`, and the renderer has no native `title`
  attributes (`.claude/rules/one-tooltip.md`), so never select by `[title=...]`. Find a control by
  its role and name or a `data-testid`. A tip that adds to the control's name is its accessible
  description, so assert it with `toHaveAccessibleDescription(...)` without hovering. To check what
  the tip draws, hover and read `[data-tooltip]` (its `data-tooltip-part` children for a rich
  tip). It opens after 400ms of pointer movement, so wait for it to be visible. Never assert "no
  tip" right after a hover: that passes during the delay without testing anything.

### E2E Tests (`tests/e2e/`)

```bash
npm run build
npx playwright test --project=electron
```

- **Runner:** Playwright with `_electron.launch()`
- **Speed:** Slower, opens real windows (no headless mode on Windows). `workers` is 1 on
  Windows/local (concurrent `electron.launch()` is flaky there); CI runs the tier on Linux/xvfb at
  `workers: 8`, sharded, with node_modules caching and the `closeApp()` teardown helper (see
  `.github/workflows/ci.yml` and `playwright.config.ts`).
- **What to test here:** PTY sessions, terminal rendering, session lifecycle, shell detection, config persistence
- **Build required** before running
- **Agent homes stay in the data dir:** `launchApp` gives every run its own `CODEX_HOME`,
  `CLAUDE_CONFIG_DIR` and `KIMI_CODE_HOME` under its data dir (`codexHomeForDataDir`,
  `claudeHomeForDataDir`), and the mock CLIs write there. Before, a local run left a trust entry in
  the developer's real `~/.codex/config.toml` and `~/.claude.json` for every test folder, and
  planted rollouts in their Codex history. A spec plants a Codex, Claude or Kimi file through those
  helpers, never `os.homedir()`. A spec that tests Claude accounts passes its own `CLAUDE_CONFIG_DIR`.
  `command-terminal-restart.spec.ts` is the one spec on the developer's Claude home: on a fresh one,
  Claude's model-picker probe held its relaunch past the restore waits. Each run still adds one
  `.claude.json` entry for its project folder there.
- **Boot reuse (opt-in):** a spec that uses the canonical default config and never relaunches
  Electron can import `{ test, expect }` from `./shared-app` instead of `@playwright/test` to
  share one worker-scoped Electron boot. See the header of `tests/e2e/shared-app.ts` for the
  eligibility and never-migrate lists.
- **Leak janitor:** a worker crash bypasses per-fixture teardown and leaves the launched Electron
  app (main plus its GPU and network-utility children) running with a dead parent, pinning the
  worktree's `node_modules`. `tests/e2e/electron-janitor.ts` is wired into Playwright `globalSetup`
  and `globalTeardown` (`playwright.config.ts`) to sweep these. It is conservative: a process is
  killed only when its command line points at the repo's `.kangentic/worktrees/` or the main
  checkout's `.vite/build/index.js` AND its parent is dead, so the dogfooding `npm start` app, any
  `/preview` window, and concurrent runs in other worktrees are never touched. "Parent is dead" is
  resolved against the COMPLETE liveness scan (`scanLivePids`, every process image), not the
  electron/node-only matching scan, so a concurrent worktree's live app whose supervising parent is
  a non-enumerated image is not mistaken for an orphan and reaped mid-test (bug #258); if that
  liveness scan returns nothing the sweep aborts rather than treat every process as orphaned. Every
  kill is logged under the `[E2E-JANITOR]` prefix with PID, parent PID, reason, and a command-line
  excerpt. The pure matching predicate is unit-tested in `tests/unit/e2e-janitor.test.ts`; the
  janitor reuses the scan and kill primitives from `src/main/git/zombie-reaper.ts`.

### Demo smoke (`tests/demo/`)

```bash
npm run build:demo
npm run test:demo
```

- **Runner:** Playwright with headless Chromium, one worker locally and three on CI (the project is
  `fullyParallel`), against `dist/demo/` served by `demo/static-server.mjs` from `beforeAll`
  (deliberately not a `webServer` entry, which would start for every project filter and break the
  UI tier whenever the build is absent)
- **What it asserts:** every scene in the registry reaches its `ready` element (the loop
  iterates `SCENES`, so a new entry is covered with no test change), a held gesture through the
  pose its still plays, and, where it names a `focus`, that element is a real region rather than
  nothing, an empty box, or the whole frame; every choreography finishes a cycle under `loop=1`
  back at rest, a scene that ends its story on a `cut` puts its edit back only behind the landed
  veil, and a visitor's own click stops it; `scenes.json` is served and matches the registry, the ready
  message carries a dialog scene's focus rect, Escape posts `kangentic-demo-escape` when the app
  has nothing of its own to close and stays silent when it does, a task window takes the first
  Escape even with its terminal under the pointer, an open terminal find bar takes the first Escape
  and leaves its window open, Escape posts from a Command Terminal, from the
  bottom panel's terminal, and after a window parks, `settings-language`'s Restart now switches
  the frame to German in place with no English message left on screen and back again, a frame
  draws no focus outline for its own clicks until a visitor's first key, `embed=1` hides the window
  controls, `theme=` applies, an unknown
  scene shows the error card, a `state=` blob naming only part of a nested config block is
  refused, the console stays clean, and boot makes no request off the serving
  origin
- **Build required** before running; CI's two web demo shards and the Pages deploy both run it on
  the exact bytes they ship
- **Type check:** the root `tsconfig.json` covers only `src/` and `packages/protocol/src/`, so
  `npm run typecheck` chains `npm run typecheck:src` (the root program) and
  `npm run typecheck:demo`, a second program (`tsconfig.demo.json`)
  over `tests/demo/`, `tests/captures/`, and `demo/*.ts`, then a third (`tsconfig.demo-build.json`)
  over the web build's Vite config, an ES module the second program's CommonJS settings cannot
  resolve. CI runs `typecheck:src` and `typecheck:demo` as separate steps. The
  rest of `tests/` is typechecked only where those files import it (`tests/ui/helpers.ts`), so
  `tests/unit/` and the UI specs are not.

### Decision Guide

| What you're testing | Tier |
|---------------------|------|
| Logic, parser, store, state machine, repo convention | Unit |
| Layout, focus, keyboard, drag, a visible state | UI |
| Real PTY, file watcher, restart, kill, worktree | E2E |
| The web build boots and stays embeddable | Demo smoke |

Release-time manual validation against real authenticated agent CLIs lives in [release-checklist.md](../releases/release-checklist.md). Automated tests use mock fixtures and intentionally do not exercise real model latency, real tool calls, or conversation continuity across resume.

### Run All

The `/test` command is the full local gate: typecheck, build, then unit + UI + E2E (all tests,
no selection heuristic). `/test quick` runs unit + UI only for the fast inner loop. It is for
manual local runs - the automated gate now runs on CI as PR checks (the **Testing** column runs
`/pull-request`, which pushes a branch and drives the CI checks to green; CI runs lint, typecheck,
the i18n catalog gate (`npm run i18n:check`), unit, build, the web demo, the UI shards, and the Linux Electron E2E shards under xvfb). A push to
`main` passes without running them when its tree already passed on the PR's head
(`scripts/tested-tree.mjs`); a direct push runs everything. CI retries a failed
Playwright test once and still fails the check when the retry passes (`--fail-on-flaky-tests` in
`.github/workflows/ci.yml`), so a green check means no test was flaky. To run tiers directly:

```bash
npx playwright test              # UI + E2E
npm run test:headed               # UI + E2E with visible windows (HEADED=1)
npm run test:unit                 # Unit (separate runner)
npm run lint                      # ESLint over src/ and packages/protocol/src/, zero warnings allowed
npm run i18n:extract              # Update the PO catalogs after changing UI text
npm run i18n:check                # The catalog gate CI and the release build run
npm run i18n:compile              # Compile the catalogs main reads into .vite/build/locales
npm run i18n:translate            # Draft missing translations, marked fuzzy (see translations.md)
npm run i18n:translate-readme     # Translate the README for shipped languages (translations.md)
```

## Adding Features

### New IPC Channel

1. Add channel constant to `src/shared/ipc-channels.ts`
2. Add handler in the appropriate `src/main/ipc/handlers/*.ts` module
3. Add method to `ElectronAPI` interface in `src/shared/types.ts`
4. Add bridge method in `src/preload/preload.ts`
5. Call from renderer via `window.electronAPI.domain.method()`
6. Extend `tests/ui/mock-electron-api.js` if UI tests need it

### New Zustand Store

1. Create `src/renderer/stores/my-store.ts`
2. Use `create<State>()` pattern
3. Bridge to IPC in actions: `const result = await window.electronAPI.domain.method()`
4. Import in components: `const value = useMyStore(s => s.value)`

### New Component

1. Add to appropriate `src/renderer/components/` subdirectory
2. Use `data-testid` attributes for test selectors
3. Use Lucide React for icons (no inline SVGs)
4. Hover text is a `Tooltip` (`src/renderer/components/Tooltip.tsx`), never a `title` attribute.
   An icon-only control also carries an `aria-label`
5. Dialogs: use `useEffect` Escape key listener
6. UI text goes through Lingui (`<Trans>`, `useLingui()`'s `t`, or `msg` in a `.ts` list), then
   `npm run i18n:extract` updates the PO catalogs to commit with it. `npm run i18n:check` is the
   gate CI and the release build run. See [Display language and i18n](../architecture/i18n.md)

### New Test

- Pure logic → `tests/unit/`
- UI interaction → `tests/ui/`
- Needs real Electron backend → `tests/e2e/`

## Conventions

- **TypeScript strict mode** -- `noImplicitAny` enabled
- **No `any` types** -- use proper types from `src/shared/types.ts`, `unknown` with type guards, or generic constraints
- **Icons** -- Lucide React only, no inline SVGs. A persisted icon name renders through `RegistryIcon`, `ColumnGlyph` or `SwimlaneIcon` (`src/renderer/utils/swimlane-icons.tsx`). Never import lucide's `icons` map: only `src/renderer/utils/icon-catalog.ts` does, behind a dynamic import (see `src/renderer/utils/icon-registry.ts`).
- **Test selectors** -- `data-testid` and `data-swimlane-name` attributes
- **Escape key** -- all dialogs use global `useEffect` listener
- **IPC channels** -- `src/shared/ipc-channels.ts` is the single source of truth
- **Dependency blocks** - `dependencies` is at most the esbuild externals (minus `electron`) plus whatever `electron-builder.yml`'s `files:` names directly. Every external except `electron` has to be there; the `files:` half is a permission, not a requirement, since most of what it names arrives transitively and carries no root declaration. Everything else is bundled and belongs in `devDependencies`. electron-builder copies the whole production closure into the asar, so a stray entry there ships its entire transitive tree for nothing. See `.claude/rules/dependency-block-parity.md`
- **`allowScripts`** - the block at the bottom of `package.json` is live npm 12 config, not leftovers from a tool nobody uses. npm blocks a dependency's install script unless `allowScripts` covers it, so deleting the key leaves `npm ci` exiting 0 with an unbuilt node-pty and no esbuild binary. The Electron binary is the one exception: electron 42+ has no install script, and the root package's own `postinstall` (`install-electron`) downloads it, which `allowScripts` does not govern. An entry can also be `false`: better-sqlite3 ships a `binding.gyp`, so npm infers a `node-gyp rebuild` install script for it, which is denied because its prebuilds ship in the package. `npm install-scripts ls` shows what npm is blocking; `tests/unit/allow-scripts-coverage.test.ts` fails when a package with an install script is not covered
- **Lockfile metadata** - never regenerate `package-lock.json` against a populated `node_modules`. npm writes every already-installed package with no `resolved` and no `integrity`, which drops `npm ci`'s supply-chain verification for most of the tree without failing anything. `npm install --package-lock-only` does not repair it; `node scripts/repair-lockfile-integrity.js` does, and `tests/unit/lockfile-integrity.test.ts` fails CI when an entry is missing either field

## Environment Variables

| Variable | Context | Purpose |
|----------|---------|---------|
| `KANGENTIC_DATA_DIR` | Runtime/Test | Override per-project data directory path |
| `VITE_PORT` | Dev | Explicit Vite port (enables external server reuse) |
| `PLAYWRIGHT_VITE_PORT` | Test | Port the UI specs load the app from: the Vite dev server, or the static bundle when `KANGENTIC_UI_BUNDLE=1` |
| `PLAYWRIGHT_VITE_DEV_PORT` | Test | Port of the Vite dev server itself, for the few specs that need one (`tests/ui/dev-server.ts`). The same port unless `KANGENTIC_UI_BUNDLE=1` |
| `KANGENTIC_UI_BUNDLE` | Test | Set to `1` to serve the UI tier the bundle `npm run build:ui-bundle` wrote. CI sets it; `npm run test:ui:bundle` sets it locally |
| `HEADED` | Test | Set to `1` for visible Electron windows in E2E |
| `NODE_ENV` | Build | `development` or `production` |
| `MAIN_WINDOW_VITE_DEV_SERVER_URL` | Dev | Injected by esbuild, points Electron to Vite |
| `MAIN_WINDOW_VITE_NAME` | Build | Renderer output directory name (`main_window`) |
| `CONTEXT7_API_KEY` | Claude Code | Optional. Key for the `context7` docs server in `.mcp.json`, which also connects without one |
| `KANGENTIC_ANALYTICS_MCP_KEY` | Claude Code | Optional. View-only key for the `kangentic-analytics` server in `.mcp.json`. Without it, only that server fails to connect, and `claude mcp list` names the missing variable |

## Further Reading

- [System overview](../architecture/system-overview.md) -- Process model, data flow, IPC channels, stores
- [Sessions](../architecture/sessions/index.md) -- State machine, spawn flow, queue, suspend, resume
- [Transition Engine](../architecture/automations/transition-engine.md) -- Action types, templates, execution flow
- [Database](../database/index.md) -- Full schema reference, migrations, connection management
- [Agents](../integrations/agents/index.md) -- Adapter interface, per-agent CLI details, permission modes, hooks, trust
- [Settings](../settings/index.md) -- Config cascade, all settings keys, permission modes
- [Platforms](../platforms/index.md) -- Shell resolution, path handling, packaging, fuses
- [Activity Detection](../architecture/activity/index.md) -- Event pipeline, thinking/idle state
- [Worktrees](../architecture/worktrees/index.md) -- Branch naming, sparse-checkout, hook delivery
- [User Guide](../user-guide/index.md) -- End-user feature walkthrough

## Documentation Maintenance

Run `/sync-docs` to review and update documentation after code changes. This command:
- Maps changed source files to the concepts that list them in `sources:` frontmatter, through `node scripts/docs-bundle.mjs sources <file>` (see `.claude/skills/sync-docs/SKILL.md`)
- Checks for stale facts (schema, config keys, constants, types)
- Updates docs in-place and reports what changed

The targeted doc-anchor check runs automatically inside `/pull-request` (commit time),
`/merge-pull-request` (merge time), and `/merge-back` (direct push). To run the full review
manually: `/sync-docs`.

## Packaging

electron-builder handles platform-specific packaging via `electron-builder.yml`:

| Platform | Format | Builder |
|----------|--------|---------|
| Windows | Installer | NSIS |
| macOS | Disk image + ZIP | DMG |
| Linux | Package | deb, rpm |

The NSIS installer includes `build/installer.nsh`, which names an update in the installer's window, grants ALL APPLICATION PACKAGES read access on a per-user install folder, and opens the new version when the user opened Kangentic during a quit's silent install; see [Windows installer script](../platforms/packaging-and-security.md#windows-installer-script).

Native modules:
- `better-sqlite3` - Node-API (13+), shipping every platform's addon in the package as `prebuilds/<platform>-<arch>.node`, no rebuild needed. The same binary loads under Electron and under plain Node, which is what lets the unit tier open real databases with it. `build/afterPack.js` deletes every prebuild but the target's before its load probes run, and any `build/` folder, since 13.2.0 loads a compiled addon there ahead of a prebuild
- `node-pty` - pinned to the exact version `1.2.0-beta.19`, because 1.1.0 (npm's `latest`) keeps its ConPTY handle list in one unlocked vector and two PTYs exiting at once crashed the pty host (Sentry DESKTOP-1V), and a caret range never resolves to a prerelease. `tests/unit/node-pty-version-pin.test.ts` fails on a range, a lockfile mismatch, or a `conpty.cc` without the lock, and `scripts/probe-conpty-exit-race.js` reproduces the crash on Windows. Uses prebuilt NAPI binaries, no rebuild needed. It loads only in the `kangentic-pty-host` utility process, which runs from the unpacked tree, so all of `node_modules/node-pty/**` is in `asarUnpack` (which also lets the ConPTY conout worker load from a real directory), and the afterPack gate spawns a real process with it under the packaged Electron binary. The one exception to no-rebuild is its macOS `spawn-helper`: `build/afterPack.js` compiles Kangentic's own (`build/spawn-helper/spawn-helper.c`, via `build/install-spawn-helper.js`) over the prebuilt one. It clears the inherited mach exception ports before exec, and the afterPack and afterSign gates prove that on the built binary. A macOS package build therefore needs Xcode or the Command Line Tools installed
- `sherpa-onnx-node` - prebuilt platform-specific binaries, no rebuild needed (voice dictation, running in its own `kangentic-dictation` utilityProcess worker - see DESKTOP-X in `.claude/rules/dictation-out-of-process.md`; unpacked from asar via the `sherpa-onnx-*` glob in `asarUnpack`)
- `koffi` - a foreign function interface on Node-API, with its prebuilt binary in a per-platform `@koromix/koffi-*` package, no rebuild needed. The `kangentic-pty-host` utility process loads it on Windows and macOS to read another process's environment, the machine's TCP table on Windows and, on macOS, the process list and each process's sockets, for the task leftover reap (`src/main/pty/process-tag/`). Both packages are unpacked via `asarUnpack`, since a native addon cannot be dlopen'd from inside an asar, and the afterPack gate loads koffi from that tree and makes one native call on Windows and macOS
- `libheif-js` - a WebAssembly build of libheif (LGPL-3.0), no rebuild needed. The artifact picture thread loads it to decode an HEIC, from the unpacked tree, so `node_modules/libheif-js/**` is in both `files` and `asarUnpack`. It stays external so the LGPL code ships as its own package rather than inside the bundle
- `sqlite-vec` - a loadable SQLite extension shipped as per-platform binary packages, no rebuild needed (Knowledge Graph retrieval; loaded only by the `kangentic-retrieval` worker, never by main; unpacked via the `sqlite-vec-*` glob in `asarUnpack`, since dlopen cannot read an extension inside asar. The worker and its checkpoint thread (`retrieval-checkpoint-thread.js`) also need `better-sqlite3` unpacked, and the afterPack gate loads vec0 and checkpoints a WAL through the thread under the packaged Electron binary to prove it)
- `onnxruntime-node` - prebuilt native binaries (`onnxruntime_binding.node`, plus `onnxruntime.dll` and `DirectML.dll` on Windows), no rebuild needed (the embed worker's execution provider; unpacked via `asarUnpack`). None ships for Intel macOS, so the Knowledge Graph reports itself unavailable there (`src/shared/retrieval/embedding-runtime.ts`) and afterPack skips the embed probe on that target alone. On Linux x64 its install script also downloads CUDA libraries from nuget.org that nothing loads, since Linux embeds on WebGPU or CPU. Every workflow whose `npm ci` runs install scripts sets `ONNXRUNTIME_NODE_INSTALL: skip` to stop that (`tests/unit/ci-workflow-hygiene.test.ts` pins it), so CI never depends on the download. `build/afterPack.js` also removes any that a local install without the skip left, so no Linux package ships them
- `@huggingface/transformers` and `onnxruntime-web` - pure JavaScript, but both shipped and unpacked so the embed worker resolves them from the unpacked tree
- `onnxruntime-common`, `sharp` (with its `@img/*` platform binding), `detect-libc`, `semver` - what transformers.js requires at module scope; unpacked for the same reason, since the worker never looks inside the asar. `build/afterPack.js` loads the worker's externals from the unpacked tree after packing and fails the build if any of this closure is missing (`build/verify-unpacked-worker.js`)

Security fuses: every fuse is set explicitly with `strictlyRequireAllFuses`, so a new Electron fuse fails the build. The full list and each value is in [Security Fuses](../platforms/packaging-and-security.md#security-fuses).

```bash
npm run package    # Package for current platform
npm run make       # Create distributable
npm run make:win   # Build, then the Windows installer only
npm run make:mac   # Build, then the macOS DMG and ZIP only
npm run make:linux # Build, then the Linux deb and rpm only
npm run publish    # Publish to GitHub (draft release)
```

A copy you package yourself sends no usage events and no error reports by default. Set
`KANGENTIC_TELEMETRY=1` when you run it to turn both on; its errors then arrive in Sentry as
`development`. See [Usage analytics](../telemetry/usage-analytics.md#environment-variables).
