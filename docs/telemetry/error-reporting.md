---
type: Reference
title: Error reporting (Sentry)
description: "How Sentry runs in main and the renderer: path scrubbing, ignoreErrors filters, the console breadcrumb tag allowlist, the handled-failure chokepoints and their sources, error boundaries, foreign native crash handling, errors counted instead of reported (updater, GPU, workers), the GPU escalation report, and sourcemap and debug file upload."
tags: [sentry, crashes, breadcrumbs, scrubbing]
sources:
  - resource: src/main/analytics/error-reporting.ts
  - resource: src/main/analytics/build-origin.ts
  - resource: src/main/artifacts/artifact-domain-report.ts
  - resource: src/main/artifacts/local/artifact-publish-report.ts
  - resource: src/main/artifacts/local/artifact-picture-report.ts
  - resource: src/main/artifacts/local/image-png.ts
  - resource: src/main/artifacts/local/claude-layout-report.ts
  - resource: src/main/artifacts/local/claude-shell-check.ts
  - resource: src/main/artifacts/design-agent-resume-report.ts
  - resource: src/renderer/error-reporting.ts
  - resource: src/shared/error-reporting/sentry-data-collection.ts
  - resource: src/shared/error-reporting/sentry-breadcrumbs.ts
  - resource: src/main/analytics/redact-event-paths.ts
  - resource: src/main/shared/project-roots.ts
  - resource: src/main/db/repositories/project-repository.ts
  - resource: src/main/config/write-failure-notice.ts
  - resource: src/main/config/data-dir-failure.ts
  - resource: src/main/analytics/native-crash-event.ts
  - resource: src/main/shutdown-deadline.ts
  - resource: src/main/diagnostics/host-memory.ts
  - resource: src/main/diagnostics/descriptor-table.ts
  - resource: src/main/diagnostics/sqlite-busy-holders.ts
  - resource: src/main/diagnostics/host-memory-census.ts
  - resource: src/main/pty/process-tag/memory-census.ts
  - resource: src/main/analytics/reportable-module-name.ts
  - resource: src/main/analytics/renderer-classification.ts
  - resource: src/main/utility-process/stderr-tail.ts
  - resource: src/main/utility-process/event-loop-watchdog.ts
  - resource: src/main/pty/host/utility-pty-host-transport.ts
  - resource: src/main/pty/host/host-scheduling-gap.ts
  - resource: src/shared/error-reporting/benign-renderer-errors.ts
  - resource: src/renderer/monaco-error-funnel.ts
  - resource: src/main/diagnostics/gpu-health.ts
  - resource: src/main/updater.ts
  - resource: src/main/updater-launch-install.ts
  - resource: src/main/updater-mac-signing.ts
  - resource: src/shared/release/apple-team-id.json
  - resource: build/verify-signed-team-id.js
  - resource: src/main/pty/agent-launch-report.ts
  - resource: src/main/pty/launch-network-state.ts
  - resource: src/main/pty/launch-output-class.ts
  - resource: src/main/pty/abandoned-launches.ts
  - resource: src/main/transition-engine/resource-cleanup.ts
    title: pruneDirectory's orphan_sweep_refused report
  - resource: src/main/transition-engine/orphan-worktree-facts.ts
  - resource: src/main/git/worktree-task-mark.ts
    title: the counts of a refused worktree sweep
  - resource: src/main/quit-cause.ts
  - resource: src/main/git/worktree-errors.ts
  - resource: src/main/git/git-command-error.ts
  - resource: src/main/retrieval/vec-load-cause.ts
  - resource: src/main/retrieval/worker/checkpoint-labels.ts
  - resource: src/main/retrieval/worker/unpacked-packages.ts
  - resource: src/main/accounts/account-report.ts
  - resource: src/main/agent/shared/cli-version-tag.ts
  - resource: src/main/utility-process/off-main-exec.ts
  - resource: src/main/pty/spawn/agent-start-refused.ts
  - resource: src/main/pty/lifecycle/session-id-manager.ts
  - resource: src/main/git/spawn-with-abort.ts
  - resource: src/main/agent/shared/cli-identity.ts
  - resource: scripts/sentry-upload-gate.js
  - resource: src/main/analytics/handled-report.ts
  - resource: src/main/platform/app-nap-main.ts
  - resource: src/main/platform/stay-awake-main.ts
  - resource: src/main/browser/wake-clock.ts
  - resource: src/main/browser/display-server.ts
  - resource: src/main/browser/cpu-speed-limit.ts
  - resource: src/main/analytics/ipc-handler-report.ts
  - resource: src/shared/error-reporting/handled-error-copy.ts
  - resource: src/shared/error-reporting/ipc-rejection.ts
  - resource: src/shared/error-reporting/refusal.ts
  - resource: src/main/agent/mcp-http/tool-reporting.ts
  - resource: src/main/ipc/helpers/recovery-report.ts
  - resource: src/main/ipc/helpers/spawn-failure.ts
  - resource: src/main/ipc/helpers/task-git.ts
    title: ensureTaskWorktree's project_folder_missing refusal
  - resource: src/main/ipc/handlers/git-diff.ts
    title: refusalForUnusableFolder, the git reads' refusal for a folder that is gone or not a repository
  - resource: src/main/pty/host/pty-host-report.ts
  - resource: src/main/pty/host/host-handled-error.ts
  - resource: src/main/pr/pr-report.ts
  - resource: src/renderer/utils/renderer-failure.ts
  - resource: src/renderer/components/layout/SurfaceBoundary.tsx
  - resource: src/preload/push-callback-guard.ts
  - resource: src/main/diagnostics/push-callback-report.ts
  - resource: src/shared/error-reporting/reported-failure-marker.ts
  - resource: src/renderer/lib/ipc-error.ts
  - resource: src/main/analytics/crash-notice.ts
  - resource: src/renderer/utils/crash-notice.ts
  - resource: src/main/analytics/run-state-tags.ts
  - resource: src/main/analytics/focus-clock.ts
  - resource: src/main/utility-process/late-timer.ts
  - resource: src/main/analytics/run-uptime.ts
  - resource: src/main/ipc/helpers/handler-step-report.ts
  - resource: src/main/pty/session-manager-report.ts
  - resource: src/main/git/git-worktree-report.ts
  - resource: src/main/workflows/workflow-report.ts
  - resource: src/main/db/db-report.ts
  - resource: src/main/remote/remote-report.ts
  - resource: src/main/remote/program-update.ts
  - resource: src/main/remote/link/host-request-unanswered-error.ts
  - resource: src/main/mobile-bridge/mobile-bridge-report.ts
  - resource: src/main/retrieval/retrieval-client.ts
    title: reportFailedCall's retrieval_call report
  - resource: src/main/db/write-lock-probe.ts
  - resource: src/main/boards/shared/unclassified-defect.ts
  - resource: src/main/shared/cli-output-shape.ts
  - resource: src/main/config/board-config-manager.ts
    title: doWriteBack's board_config report
  - resource: src/main/config/board-config/prune-profile-references.ts
    title: the profile_prune stage
  - resource: src/main/pty/readers/wsl-transport-report.ts
  - resource: src/main/pty/host/host-transcript-sink.ts
  - resource: src/main/pty/host/protocol.ts
    title: PtyHostHandledErrorCode, the codes the host relays
  - resource: src/main/transcription/models/download-model.ts
    title: ModelDownloadUnavailableError
  - resource: src/main/transcription/transcription-service.ts
    title: reportFinalizeTimeout, the dictation stop's report at its outcome
  - resource: src/main/transcription/engines/hybrid-engine.ts
    title: the finalize steps (final_load_wait, final_decode, live_fallback)
  - resource: src/main/transcription/engines/transcription-engine.ts
    title: FinalizeStepName
  - resource: src/renderer/components/settings/tabs/PrivacyTab.tsx
---
# Error reporting (Sentry)

Crash and error monitoring is separate from product analytics: the usage analytics `app_error` stays as a
coarse error-rate pulse on the product dashboard, while Sentry (`@sentry/electron`) provides
grouping, deduplication, symbolicated stack traces, and alerting. Desktop and mobile issues land
in one Sentry org, one triage surface.

## Initialization and scrubbing

- **Initialization** (`src/main/analytics/error-reporting.ts`): the SDK initializes in the main
  process (next to `initAnalytics`, before app-ready) and in the renderer
  (`src/renderer/error-reporting.ts`). The renderer SDK has no network path of its own - every
  renderer event transports to the main process over the SDK's internal IPC, and main's
  offline-capable transport is the single point of egress. The renderer init is gated on a boot
  flag (`--kangentic-error-reporting` in `additionalArguments`) that mirrors main's single
  decision, so the two processes can never disagree.
- **On by default only in official builds.** With both switches unset, Sentry starts only in a
  packaged app our release workflow made, the same rule usage analytics follows
  ([Environment variables](usage-analytics.md#environment-variables)). Up to 0.75.1 any packaged
  copy reported, so an error in a copy someone built from source read as one in a release, with no
  source maps to read its stack (GitHub #1401).
- **`environment` says which kind of build sent an event:** `production` for a packaged official
  build, `development` for any other build a switch turned on. Main sets it, because the SDK's own
  default is `production` for anything packaged. A renderer event carries main's value, since the
  SDK drops the renderer's before main sends it. So does a crash main sees while it runs. A crash
  dump found at the next start keeps the value stored by the run that crashed. Events from
  self-packaged copies of 0.75.1 and earlier are stored as `production`.
- **Scrubbing is mostly the SDK's and Sentry's job, not custom code:** the SDK's default
  `normalizePathsIntegration` rewrites stack-frame paths and URLs relative to the app root (the
  user's home directory never reaches Sentry through an app stack frame; breadcrumbs are a separate
  path, below), `dataCollection` turns off everything the SDK would collect on its own, and
  Sentry's server-side data scrubbing is on by default. Sentry 8 replaced `sendDefaultPii` with
  `dataCollection` and collects every field it leaves out, so `src/shared/error-reporting/sentry-data-collection.ts`
  spells out all of them, off, and both processes pass it: no IP address, cookies, HTTP headers or
  bodies, query strings, local variables, or GraphQL, AI, MCP, database and queue payloads. Headers and
  bodies matter in main because the MCP HTTP server runs there, and an error raised while it handles
  a request would otherwise carry the request's token header and its tool arguments. Main also sets
  `attachStacktrace: false`, which Sentry 8 turned on: the SDK reports GPU and renderer process
  exits as messages, and a synthetic stack would group distinct exit reasons together instead of by
  message. Further scrubbing
  rules belong in the Sentry UI (Advanced Data Scrubbing), not in a
  `beforeSend` here. There are four exceptions, all done on the machine before anything is sent
  rather than as Sentry rules, the same shape as the dropped React component stack in [app_error sources](usage-analytics.md#app_error-sources). The utility
  worker's stderr tail (below) is free text, not a stack frame, and Node's `Require stack:` lines print
  absolute install paths under the user's profile, so `src/main/utility-process/stderr-tail.ts`
  replaces the home directory with `~` before the text goes anywhere. A foreign process's crash
  loses its dump, breadcrumbs and full module name in `beforeSend` (see "Native crashes in
  processes that are not ours" below). Every breadcrumb passes a policy before it is recorded
  (see "Breadcrumbs are filtered at the source" below). And `beforeSendEvent` rewrites every
  registered project root to `[project]`, then this machine's home directory to `~`, in every
  string of the event (`src/main/analytics/redact-event-paths.ts`): an exception message is free
  text that path normalization never touches, an OS username is often a real name, and a
  project's folder name can name a client or employer. Monaco's rethrown diff-editor error put
  about 48 home paths in one exception value. Project roots run first, longest first, so a
  project under the home directory loses its folder name too instead of becoming
  `~/projects/<name>`. A root inside the home directory also matches its `~`-relative spelling,
  because a worker's stderr tail is home-redacted before the event is built. Every character
  except letters, digits and `_.-` also matches its percent-encoded UTF-8 bytes, separators
  included (`%20`, `C%3A`, `%5C`), and a space also matches the `+` of a form-encoded query
  string, so a path inside a `file://` URL or a query string is caught too. The same pattern
  drives the home rewrite and the stderr tail's. The roots come from an in-memory ledger
  (`src/main/shared/project-roots.ts`), seeded from the global projects list at boot
  (`ProjectRepository.rememberRegisteredRoots`, which seeds nothing rather than throwing when
  that read fails) and fed by `ProjectRepository.create` and `updatePath`. It never drops a root
  during a run, so an error raised while a project is deleted or moved is still covered.
  `beforeSend` never reads the database, which can be closed or not yet open when an event fires.
  The ledger also remembers each project's repository folder, because git names it in its own
  errors (`<repository>/.git/index.lock`). That is the nearest folder at or above the project
  holding `.git`. For a `.git` file (a linked worktree or a submodule) it is the repository the
  file points into, read through the worktree's `commondir` file, so a worktree of a bare
  repository names the bare repository. That lookup is async and runs one project at a time, so
  a project on an unreachable network share holds one libuv thread rather than all of them. A root at or above the home directory, or at a
  drive root, is skipped and left to the home rewrite. Native crash events are the part this
  cannot reach (see "Native crash fields" below).

  Three folder names are user content wherever they sit, so the same pass rewrites them under
  any root, a root this process never registered included, after the root and home rewrites. A
  worktree folder is `slugify(task.title)-<id>`, so `.kangentic/worktrees/<folder>`,
  `.kangentic/removed-worktrees/<folder>` and `.kangentic/set-aside/<kind>/<name>` become
  `[worktree]`. Claude's transcript folder spells the whole project path, the username included,
  so `.claude/projects/<encoded>` becomes `[project]`. Both separators and their percent-encoded
  forms match. `redactEventText` runs the same rewrites on one string, for text a reporter
  captures before `beforeSend` (the utility worker's stderr tail).

## Filtering

- **Filtering is a different concern and does live in code,** in `ignoreErrors`. Scrubbing removes
  data from an event we keep; filtering decides a whole class of event is un-actionable and should
  never become an issue. Five classes are filtered:
  - Benign Windows stdio write artifacts, in two message shapes. Node's `errnoException` reads
    `write EAGAIN` / `write EPIPE` (the dev `npm start` TTY case) and is matched by those two
    string literals; libuv's `uvException` reads `EPIPE: broken pipe, write` (a packaged GUI
    build, which has no console) and is matched by the two regexes beside them. Neither literal
    matches the other shape, so both forms are listed.
  - Utility-process exits reported by the SDK's own `childProcessIntegration`
    (`'Utility' process exited with '<reason>'`). That event is tagged only with the process
    TYPE - `serviceName` / `name` / `exitCode` go into a breadcrumb added AFTER the capture, so it
    can never say which process died and no `beforeSend` could recover THAT event. Electron's internal
    utility processes (network, audio, storage) are not ours to fix, and Kangentic's own utility
    workers (embeddings, line count, dictation, retrieval, PTY host) report themselves (see
    `utility_process` below), where the service name and exit code are known. Scoped to `'Utility'` deliberately: renderer crashes come through the same
    integration as `'renderer' process exited with ...` and must keep reporting. The breadcrumb
    survives the filter, so an internal utility crash still shows as context on later events.
  - The same SDK integration's GPU variant, but scoped narrower than the Utility filter:
    `'GPU' process exited with 'abnormal-exit'` only, not every reason. A lone GPU death Chromium
    recovers from on its own (DESKTOP-15) is the same un-attributable noise as a utility exit, and
    Kangentic's own GPU health tracker now reports a repeated one (see "A GPU health escalation is
    reported once" below). `'launch-failed'` is left unfiltered. Through Electron 41 it never
    fired: the integration rides `child-process-gone`, and Electron 41 overrode no
    `BrowserChildProcessLaunchFailed`. Electron 44 does override it, so a GPU launch failure that
    Chromium survives now reaches this integration (measured on Linux, see `docs/platforms/gpu-failures.md`).
    The launch failure that ends in the fatal still does not, so DESKTOP-W's ladder is caught by the
    GPU health tracker, which on 44 records the survived failures as fault deaths as well as the
    fallback - see below. Once shutdown has begun, `beforeSend` drops the `launch-failed` message
    (`isQuitTimeGpuLaunchFailure` in `src/main/analytics/error-reporting.ts`). At quit the GPU
    process dies with the session, Chromium relaunches it, the launch fails, and Chromium aborts the
    browser for it, so the message only duplicates that native fatal. DESKTOP-2Q arrived at the
    same instant as a DESKTOP-W event, inside the PTY drain. The GPU health tracker marks a death
    after the quit began and counts it as no fault (DESKTOP-4T, see "A GPU health escalation is
    reported once"). `ignoreErrors` cannot hold this rule, because it cannot see whether
    the app is quitting.
  - The same integration's message for a Browser pane page's renderer,
    `'browser-guest' process exited with ...`, and for the Artifacts viewer's,
    `'artifact-viewer' process exited with ...`. What either page holds is the user's, not ours,
    and one that actually crashes still arrives once, as the reduced native warning described
    under "A Browser pane page's crash becomes a warning without the page" below.
  - `BENIGN_RENDERER_ERRORS` (`src/shared/error-reporting/benign-renderer-errors.ts`) is spread in, so the one
    registry drives the monaco error funnel, the UI-test collector, and Sentry. Patterns there
    must stay unanchored: monaco re-throws as `message + '\n\n' + stack`.
- **One monaco error is reported as handled, with diff context.** Monaco catches an event
  listener's throw and hands it to its error funnel, whose default rethrows it on a timer. Sentry
  DESKTOP-19 ("Illegal value for lineNumber") arrived that way, as an uncaught error with no app
  frame. The funnel (`src/renderer/monaco-error-funnel.ts`) now sends it through
  `reportHandledRendererError` (`src/renderer/error-reporting.ts`) with `source:
  monaco_line_number`, and does not rethrow it. Two more tags make it searchable:
  `hide_unchanged_regions` (`true`, `false`, or `unknown` when no live viewer reports it) and
  `diff_viewers_live` (how many viewers had an editor). Each mounted diff viewer publishes a snapshot
  reader, and the funnel reads them at the moment of the throw. Each becomes a flat
  `diff_viewer_N` context: line counts, scroll metrics, visible line ranges, and the collapse and
  fold state. The funnel's own call stack becomes a `call_site` context. It is captured with a
  raised stack limit, so it holds the outer frames the original error's 50-frame stack lost. Each
  frame keeps only its file's base name, because a production location is a `file://` URL under
  the user's home directory, and the SDK's path normalization does not reach `contexts`. No file
  path or file content is sent. A stuck editor throws on every scroll tick, so the funnel sends at
  most one report per 30 seconds. It absorbs the rest without rethrowing them, and the next report
  carries their count in its `funnel` context (`suppressed_since_last_report`). Every other monaco
  error keeps monaco's default.

## Native and guest crashes

- **Native crash fields are scrubbed by a Sentry rule, not by the app.** A native crash's frames,
  module list and crashpad annotations are built on Sentry's servers from the minidump after
  upload, so `redact-event-paths.ts` never sees them. The `desktop` project carries an Advanced
  Data Scrubbing rule for them (Project Settings > Security & Privacy > Advanced Data Scrubbing),
  stored as this `relayPiiConfig`:

  ```json
  {"rules":{"0":{"type":"userpath","redaction":{"method":"replace","text":"[user]"}}},
   "applications":{"$string":["0"],"$frame.*":["0"],"debug_meta.images.*.code_file":["0"],
   "debug_meta.images.*.debug_file":["0"],"tags.*":["0"],"contexts.*.*":["0"]}}
  ```

  It was tested on 2026-10-03 against synthetic events carrying fake home paths in every place a
  real leak was measured, in a scratch project with a no-rule control. Sentry's ingest servers
  take about two minutes to pick up a changed rule, and events sent sooner can still see the old
  one. With the rule, these arrive scrubbed: exception values, breadcrumb messages, frame
  `abs_path`, the debug image `code_file` and `debug_file`, the crashpad annotations under
  `contexts` (`gpu-url-chunk` carried a `file://` URL under the home directory), tags and
  `extra`. `$string` alone is not enough, because frame, image and tag fields need their own
  selectors, and `$image.*` is not a valid selector (images take a path).
  - **Crashpad annotations also pass through the app.** For a dump it uploads, the SDK copies the
    dump's Crashpad annotations into `contexts.electron` as `crashpad.<key>` on this machine,
    before `beforeSend`, so `redact-event-paths.ts` rewrites the home directory and every
    registered project root in them as well.
    A `LOG(FATAL)` message lands there as `crashpad.LOG_FATAL`, including Electron 44.5's
    install-folder access check, whose message names the per-user install folder under the home
    directory (`tests/unit/redact-event-paths.test.ts` pins that case).
  - **What the rule cannot reach.** Frame `package` (the app's own install path under the user's
    home directory, 133 occurrences in one real Windows event) survived every selector tried:
    `$frame.*`, `$frame.package`, the full path, `$stacktrace.**` and `$exception.**`. The
    readable views (`sentry issue view`, the Sentry MCP) print frame file names, not `package`,
    so what remains is in raw JSON and the Sentry UI's package column. "Prevent Storing of IP
    Addresses" removes `user.ip_address`, but the city derived from the address stays in
    `user.geo`.
  - **New events only.** A rule never rewrites a stored event, so an event from before the rule
    keeps its paths until it ages out. The `desktop` project keeps events for 30 days: an event
    older than that is gone (its issue keeps the counts but shows no latest event), and a search
    sees no further back. The rule was applied on 2026-10-03, so no stored event predating it
    survives past early November 2026.
- **A Browser pane page's crash becomes a warning without the page.** A pane guest (and a popup
  it opened, and an offscreen lane) runs as Kangentic.exe, so its dump reads as ours, but its
  content is the user's page: the event's `contexts.electron.crashed_url` names it, and since
  Electron 42 a guest nearing
  its heap limit writes its JavaScript stack into a Crashpad annotation, which the SDK parses into
  exception frames. The SDK's `getRendererName` (`renderer-classification.ts`) names those
  renderers `browser-guest`. Each surface's webContents is marked when it is created and never
  unmarked, because the SDK asks only after the dump has settled, up to 5 s after the crash, and
  a surface closed by then would otherwise read as ours. `beforeSend` (`toGuestPageCrashWarning` in
  `native-crash-event.ts`) rewrites the event into a warning titled "A Browser pane page crashed",
  grouped by exit reason, with the exception, `crashed_url`, every `crashpad.*` annotation and the
  minidump removed. The exit reason and code, the versions and our own scope stay, so guest crash
  rates are still visible. The SDK's `'browser-guest' process exited with ...` message for an
  abnormal exit is dropped in `ignoreErrors`, like the Utility and GPU ones. A guest dump found
  only at the next startup has no WebContents to classify and stays an ordinary renderer crash.
  Our own windows get no name, and the SDK's live native-crash path turns that into
  `event.process: unknown` rather than `renderer`; `beforeSend` puts `renderer` back when the
  dump's `crashpad.process_type` annotation says renderer (`restoreOwnRendererProcessTag`).
- **An Artifacts viewer's crash is the same warning under its own name.** The viewer is also a
  webview guest, and the page that draws an artifact's picture is an offscreen window, so both used
  to read as a Browser pane page. The page is ours, but what it draws is an agent's work or a copied
  web page, so the event loses the same things. `markArtifactViewerWebContents` names those
  renderers `artifact-viewer`, and the warning is titled "An artifact viewer page crashed" and
  grouped by exit reason apart from a pane page's.
- **Native crashes in processes that are not ours become one warning, and their dumps never
  upload.** This happens in `beforeSend` (`beforeSendEvent` -> `filterNativeCrashEvent`), the only
  hook that can see the minidump attachment. On macOS a task's mach exception ports are inherited
  across exec, so a process Kangentic starts writes ITS crashes into our Crashpad database and the
  SDK uploads them as ours. DESKTOP-K was Homebrew ffmpeg's `ffprobe` failing to start, ten fatal
  events; DESKTOP-N was a Puppeteer `chrome-headless-shell`; DESKTOP-Q was
  `/usr/local/share/dotnet/dotnet`, ten more. None loaded a single Kangentic image. DESKTOP-1D was
  another project's dev Electron Helper, killed mid-launch. It loaded Electron Framework like every
  Electron app does, but from that project's own `node_modules/electron/dist/Electron.app`. On
  Windows the leak is an environment variable instead: the browser process puts its handler's pipe
  name in `CHROME_CRASHPAD_PIPE_NAME`, a child that copied main's environment passed it on, and an
  Electron program a terminal started registered with our handler through it. The first Windows
  one reached the grouped issue (DESKTOP-1S) as `module: Code.exe`, crashed on 0.45.0.
  - **Telling them apart.** This class cannot go in `ignoreErrors`, which is the
    `eventFiltersIntegration` and matches only an event's message and its exception type and value:
    a minidump event has none of those, so the matcher sees an empty candidate list and does
    nothing. It also cannot key off the SDK's `event.process` tag, because that reads `unknown` for
    real macOS crashes too (DESKTOP-E is one). The discriminator is the dump's own loaded-image
    list, read from the attachment in `src/main/analytics/native-crash-event.ts`: a crash is foreign
    only when no image sits under the install root, matches the app executable's name, or is the
    Electron framework inside our own `Kangentic.app` bundle. An unpackaged run checks the install
    root alone, because its `Electron` executable and `Electron.app` bundle are names every dev
    Electron app shares. Every uncertain path keeps the event as ours, because a foreign crash that
    slips through is noise while a real crash misread as foreign loses its dump. One real crash does
    read as foreign on purpose: a helper crash from a bundle the user renamed and then moved between
    the crash and the upload, since nothing left in its image list names us.
  - **What a foreign crash sends.** It is still our defect, since our port leaked, so it is
    reported rather than dropped: level `warning` with a fixed fingerprint, so every one lands in the
    single issue "Foreign process crash reached Kangentic's crash database". Its minidump is removed
    from `hint.attachments` before the SDK builds the envelope, because the dump holds another
    program's memory. That is the second exception to "scrubbing is Sentry's job", next to the
    stderr tail, because no Sentry-side rule can scrub a file it has already received.
    `tests/unit/foreign-crash-real-client.test.ts` pins it against the real client. The event also
    loses the `event.process` and `exit.reason` tags and the dump's own `crashpad.*` annotations,
    all of which describe the wrong process, and its breadcrumbs. The breadcrumb policy (below)
    keeps the `SHELL_EXEC` command line out of the trail, but Node's `child_process` breadcrumb
    still carries the spawned file's name, and a dump found at startup can carry an older build's
    unfiltered trail, so either could name the very program the `module` tag withholds. It keeps a
    small `native_crash` context (crash time,
    whether the dump was found at startup, the uploading version), enough to tell the one-time tail
    of dumps written before an upgrade from what follows it.
  - **The `module` tag** names the crashing program only when an installer or a package manager put
    it where it crashed (`src/main/analytics/reportable-module-name.ts`): system directories,
    Homebrew, MacPorts, Nix, per-user toolchain directories such as `~/.cargo/bin` and
    `~/.local/bin`, the browsers Puppeteer and Playwright download, and any `node_modules`. Anything
    else reads `user-binary`, so the name of a user's own build output never leaves the machine. A
    bare file name is not enough on its own: 0.43.0 sent the names of one user's project test
    binaries. One gap is accepted: `cargo install --path .` and `go install ./...` put a user's own
    binary in `~/.cargo/bin` and `~/go/bin`, and `make install` puts one in `/usr/local`. All stay
    on the list, because the program behind most of the pre-change baseline lives in one of them.
  - **Where the port leaks now, and the before-and-after.** PTY children no longer inherit it: the
    packaged macOS app ships its own node-pty `spawn-helper`, which clears the task's exception
    ports before exec, and the four `child_process` shell launches (the login-shell probe,
    shortcuts, `run_script` automations, the post-worktree init script) run through it too. On
    Windows every child env Kangentic builds for a program it did not write drops the pipe-name
    variable (`src/main/shared/child-env.ts`; the pty host's own launches and a few fixed system
    tools are listed in `docs/platforms/windows.md`), so a program a terminal, an agent run, a script or a git
    hook starts finds no handler to register with. "PTY children and Crashpad's handler"
    in `docs/platforms/windows.md` covers both platforms and what each still leaves out. This check
    stays as the backstop for older builds, for an unpackaged macOS run with error reporting
    switched on (`npm start` keeps node-pty's stock helper), and for anything else started outside
    those paths. Earlier
    builds dropped these events and counted them as the Aptabase event `foreign_minidump_dropped`
    instead, with a bare-basename `module`. That counter is the "before": 33 events over 0.41.0 to
    0.43.0, all macOS, 27 of them from one command-line tool. The Sentry issue is the "after", so
    the comparison crosses from Aptabase to Sentry once. On a release with the change, expect a
    one-time tail from dumps written before the upgrade and uploaded at its first launch
    (`native_crash.crash_time` separates it), then only the residue.
- **A crash of ours while quitting groups apart from the same crash mid-run.** The rule for code
  defects is to leave grouping to the stack. The foreign-crash and Browser-guest warnings above
  replace the stack with a fixed fingerprint, and this is the only native crash that gets a client
  fingerprint and keeps its stack grouping. When
  `native_crash.quit_begun` is `true` (below), `correctNativeCrashEvent` sets the fingerprint
  `['{{ default }}', 'quit-begun']` (`QUIT_BEGUN_CRASH_FINGERPRINT` in `native-crash-event.ts`).
  `{{ default }}` keeps Sentry's own stack grouping, so a quit-time crash still groups by its
  frames, only apart from the same frames mid-run. Its level, stack and dump are unchanged: a
  quit-time crash in our own code is still a defect (DESKTOP-C, node-pty's exit callback after
  `node::Stop()`), so nothing is downgraded or dropped. A `quit_begun` that is `false` or absent
  sets no fingerprint, so a dump the run record cannot place stays with the mid-run issue.
  - **Why.** DESKTOP-W's `LOG(FATAL)` arrives two ways ([GPU process
    failures](../platforms/gpu-failures.md)). Mid-run it kills a working app. At a Linux quit the
    GPU's zygote can be gone first, every relaunch fails with exit code 1002 and the same fatal
    fires while the app is already closing. On 0.62.0 both events, and the 0.58.0 one from another
    install, read `quit_begun: true`, so a mid-run recurrence would have hidden among quit-time
    dumps. The foreign-crash warning's fixed fingerprint above is the precedent for deciding
    grouping on the client.
  - **What it costs.** The first quit-time fatal after the change opened a new issue with the same
    `HandleFatal` title, DESKTOP-72. That issue is the quit-time half; DESKTOP-W from then on is
    the mid-run one. Existing events keep their grouping.
  - **A quit the failsafe ended.** DESKTOP-W's 0.71.0 event was a quit-time fatal in a run whose
    record said `failsafe`, and that branch set no `quit_begun`, so it read as a mid-run
    recurrence. Its dump carried Chromium's `ever_had_universal_access_exemption` crash key, which
    the browser sets only when a frame commits a `file://` page, so that process had loaded its
    window and had run `initRunUptimeTracking`. The single-instance lock keeps any other launch
    from writing the record meanwhile, so the crashed process wrote `failsafe` itself and then
    reached the fatal on its own message loop: main survived its own failsafe ([GPU process
    failures](../platforms/gpu-failures.md)). A `failsafe` dump inside the quit now gets
    `quit_begun: true` (below), and the failsafe kills main itself when its group kill misses.
  - **How it is checked.** `tests/unit/native-crash-event.test.ts` pins which runs get the
    fingerprint, and `tests/unit/foreign-crash-real-client.test.ts` pins that the real client's
    envelope carries it in the same envelope as the `event.minidump` attachment. Sentry keeps a
    client fingerprint on an event whose stack it builds from an attached dump. DESKTOP-72 showed
    it: a 0.70.0 fatal on Ubuntu 26.04 with `quit_begun: true`, whose 30 frames match DESKTOP-W's
    0.62.0 event frame for frame, and whose grouping info names the contributing variant
    `system_exception_stacktrace_hybrid_fingerprint` with the client values `{{ default }}` and
    `quit-begun` and `hashMismatch: false`. So no project fingerprint rule is needed.

## Tags, sessions and breadcrumbs

- **Tagging shares that hook, and runs before the split.** `beforeSend` is `beforeSendEvent`,
  which tags, delegates to `filterNativeCrashEvent`, and then rewrites project roots and the home
  directory in what is left (`redactEventPaths`). `tagTruncatedStack` sets
  `stack_truncated: 'true'` on any event whose parsed stack sits exactly on the SDK's 50-frame
  cap. The parser reads a V8 stack innermost-first and stops there, so a capped event has lost its
  OUTER frames - the app code that called into the library and the timer it ran under - and reads
  as a self-contained third-party failure with `in_app: false` everywhere. Sentry DESKTOP-19 is
  the case that earned the tag: six events, fifty monaco frames each, and no in-app frame. Two caps
  cut it. V8's 50-frame limit cut the original error's outer frames when monaco's listener threw,
  and the parser then cut the one frame of monaco's own rethrow. Those outer frames now arrive in
  the handled report's `call_site` context (see the monaco bullet above). The tag makes "no app
  frames survived" distinguishable from "no app frames" without counting by hand. Tagging is
  annotation, not filtering: it never drops an event.
- **Run state rides every event.** `tagRunState` runs in the same hook and puts eight fixed-enum
  tags, nine on macOS, on every event that is not a native crash (`src/main/analytics/run-state-tags.ts`):
  `since_wake` (`none`, `under_30s`, `under_2m`, `under_10m`, `over_10m`, the time since the last
  `unlock-screen` or `resume`), `cpu_speed_limit` (`100`, `75-99`, `50-74`, `<50`, `unknown`),
  `run_uptime` (`<1m`, `1-5m`, `5-30m`, `30m-2h`, `2-8h`, `8h+`, or `unknown` before the app is
  ready), `main_window` (`visible`, `minimized`, `hidden`, `none` when there is no window, `unknown`
  when it could not be read), `app_focused` (`yes`, `no`, `unknown`), `background_for`
  (`focused`, then `<1m`, `1-5m`, `5-30m` or `30m+` since a Kangentic window last lost the focus,
  `never` when none has held it this run, `unknown` when the focus could not be read),
  `focused_for` (`background`, then `<1m`, `1-5m`, `5-30m` or `30m+` since a Kangentic window took
  the focus, `unknown` when the focus could not be read or a focused app has no stamp this run) and
  `app_nap_activity` (`held`, `none`, `unsupported` off macOS, `failed` when main's native call
  could not run, or once the pty host or the retrieval worker, which each hold their own, relayed
  an App Nap failure or failed its self-check), which says whether main's App Nap opt-out was held
  (see [macOS](../platforms/macos.md#app-nap-while-an-agent-works)). It is main's state only. Each
  worker's own state rides that worker's report: `pty_host.hostAppNapActivity` on a heartbeat stall
  and `utility_process.appNapActivity` on a retrieval worker crash, each `held`, `none`,
  `unsupported`, `failed` or `unreported` (the process never said, which a worker that never ran
  its first task cannot). Sentry DESKTOP-43 on 0.66.0 read `held` and could not say whether the
  host held one too. On macOS the ninth, `thermal_state` (`nominal`, `fair`, `serious`,
  `critical`, `unknown` when the read throws or answers another word), is
  `powerMonitor.getCurrentThermalState()` read when the event is sent. Windows and Linux have no
  such read and send no tag. It came after Sentry DESKTOP-83: `cpu_speed_limit` read `unknown` on
  every Mac event of the 2026-12-18 sweep, because Electron sends `speed-limit-change` on macOS
  only when the limit changes, so no Mac report could say whether the CPU was held down. It is a
  few-value fact about the machine, the class `cpu_speed_limit` already is. For `background_for`, `index.ts`
  stamps the blur from `browser-window-blur` (`src/main/analytics/focus-clock.ts`), and the live
  focus read decides `focused`, so a blur from one Kangentic window to another reads focused. A
  window behind other apps still reads `visible`, so before `background_for` Sentry DESKTOP-63 and
  DESKTOP-43 could say only that the app was in the background, not for how long, which is what
  decides whether the OS was throttling it. Sentry DESKTOP-46 took three releases to collect three
  of these for one reporter, one tag at a time, because its first event could not say whether the
  machine had just woken, the window was covered or the CPU was held down.

  For `focused_for`, `index.ts` stamps the focus from `browser-window-focus`. A focus within 1 s
  of a blur keeps the earlier stamp, so the focus moving between two Kangentic windows does not
  restart it. That rule assumes the blur reaches main before the focus, as it does on Windows; on
  a platform that delivers the focus first, a hand-off restarts the count. A native
  dialog, such as a file picker, takes the focus from the window too, so closing one more than 1 s
  after it opened restarts the count. Sentry DESKTOP-4C on 0.67.0: a Codex hook and a Claude start
  both landed within 3 s of the window coming back after 2.5 minutes away, and
  `background_for=focused` could not say the window had only just come back.

  Main does not wait for the window to read a hook. Measured in a preview on Windows on 2026-12-02
  (Claude Code 2.1.334 under PowerShell), a board Claude started with the window minimized and
  left minimized for 2 minutes. Its hook wrote `SessionStart` 4.1 s after the spawn and `idle` 3 s
  later, and main recorded the session's idle interval 0.46 s after that `idle` line, the activity
  engine's stability wait. Main logged `agent_ran` from the agent's screen before the hook line.
  DESKTOP-4C's events came from macOS, where no such run has been made.

  The run-state tags are read when the event is sent, and renderer events get them too, since the
  SDK re-captures a renderer event through main's client. An event's own tag of the same name wins, so
  a reporter that read the state at the moment its failure happened (`browser_driver`) keeps its
  value. A native crash event gets none: its dump can be one the next launch found, and the state
  read then would describe the uploading run, not the crashed one. A throw while reading is caught,
  since a throwing `beforeSend` drops the event. Each renderer also stamps `window_kind` on the
  events it captures (`src/renderer/error-reporting.ts`): `main`, the pop-out's `PopOutKind`, or
  `unknown`. A pop-out is its own process with its own stores, so an event that cannot say which
  window sent it reads like a main-window bug. The kind is read for each event, not once at
  start: a warm pop-out (a hidden window built before anyone opens it) has no descriptor until an
  open adopts it, and reports its kind from its command line until then. It is stamped in the renderer's own `beforeSend`
  and never set on the scope: the SDK's ScopeToMain integration copies a renderer's scope into
  main's, so a scope tag set in a renderer rode every main-process event as whichever window
  started last. A preview showed exactly that, `window_kind: main` on an `ipc_handler` event
  from main. Nothing in the renderer writes to the scope, and
  `tests/unit/error-reporting-renderer.test.ts` fails a file under `src/renderer` that does.
- **Errors only:** release-health session tracking (the SDK's `MainProcessSession` integration,
  on by default) is filtered out, and tracing and session replay are never enabled.
- **Breadcrumbs are filtered at the source, in both processes.** Every event carries the trail
  of what happened before it: up to 100 breadcrumbs from main and 100 from the renderer. Nothing
  filtered them, and `normalizePathsIntegration` never touches them, so a sample of 23 production
  events carried home paths, agent command lines, task titles, column prompt text, branch names,
  project and file paths inside click selectors, and a Browser pane search URL.
  `filterBreadcrumb` (`src/shared/error-reporting/sentry-breadcrumbs.ts`) is now the `beforeBreadcrumb` in both
  processes. It has to be both: main adds a forwarded renderer crumb with `scope.addBreadcrumb`,
  which never calls main's hook. Dropping a crumb before it is added also keeps it out of the ring;
  on one event, `[agent-push]` debug lines had evicted every click. By category:
  - `console`: kept only under a tag in `CONSOLE_BREADCRUMB_TAGS` (`[AGENT-LAUNCH]`, `[UPDATER]`,
    `[electron-updater]`, `[SHUTDOWN]`, `[terminal-webgl]`, `[gpu]`, `[GPU-HEALTH]`, `[APP]`,
    `[pty-host]`, `[utility-process]`) or
    Electron's own `Error occurred in handler for '<channel>'`, and never at debug level. A kept
    line is rebuilt from its arguments: the tagged string with paths redacted, each Error reduced
    to its name and code, numbers and booleans. A name that is not an identifier reads `Error`, and
    a code is kept only when it is an upper-case constant (`ENOENT`) or an integer. Other arguments
    and raw stacks go, because git and fs error text can hold a branch named after a task. `tests/unit/sentry-breadcrumbs.test.ts`
    parses every literal that opens with one of those tags and fails an interpolation that names
    user content (a title, a branch, a path, an error's text) unless the site carries
    `// breadcrumb-ok: <reason>`. A tag built at runtime (`[${label}]`) is invisible to that scan;
    none resolves to an allowlisted tag today.
  - `ui.click` / `ui.input`: the selector stays, but `title`, `aria-label`, `name` and `alt` lose
    their values (`[title]`), and `type` keeps its value. A crumb with any other quoted value left
    is dropped.
  - `electron`: the lifecycle message and the webContents id stay. A URL stays only when it is the
    app's own `app:///` page, without its query. `powerMonitor.speed-limit-change` is never
    recorded. Main replaces the SDK's Electron breadcrumbs integration with one whose
    `powerMonitor` option skips it (`keepPowerMonitorBreadcrumb`), so the crumb is never built and
    takes no slot. On a CPU the OS keeps throttling it fires every 1 to 2 s, and on Sentry
    DESKTOP-46's 0.62.0 event about 100 of them were the whole of main's trail. The latest limit
    rides that report as `cpu_speed_limit` instead (the `browser_driver` bullet below). Every other
    power event (suspend, resume, lock and unlock, AC and battery) is kept.
    `tests/unit/sentry-power-monitor-breadcrumbs.test.ts` runs the installed integration against
    a real client's ring.
  - Request crumbs (`http`, `electron.net`, `fetch`, `xhr`): method and status stay. The URL stays
    only under a Kangentic prefix (our GitHub repository and release assets), without its
    query. Main's fetch also reaches the board adapters and the webhook automation, whose URLs can
    name an organization or hold a secret.
  - Node's `child_process`: the message is path-redacted and `spawnfile` keeps only its file name.
    Electron's `child-process` is kept whole.
  - `mobile-bridge.relay-dial`: one crumb per mobile relay dial attempt at its outcome, recorded by
    `addRelayDialBreadcrumb` (`src/main/analytics/error-reporting.ts`). It is rebuilt from three
    checked fields: `relay_dial_id` (16 lowercase hex characters), `stack` (a lowercase word such
    as `node` or `chromium`) and `outcome` (`opened`, `failed`, `timed_out`). Anything else on it,
    and a crumb with any field out of shape, is dropped. A dial id is random per attempt, not
    derived from the slot, and the relay's own log records the same id for about a week, so an
    event can be joined to the relay's record of a recent dial ([relay
    transport](../integrations/mobile-bridge/relay-transport.md)). A parked device recycles once per
    relay park timeout (a minute on the hosted relay today), so each paired device whose phone is
    away adds about one crumb per park timeout to the ring.
    That crumb stays: a returning phone lands on the recycled socket, and its `opened` crumb is
    the only record on a later event that names that dial.
  - Anything else, `sentry.event` and `navigation` included, is dropped, so a category a new SDK
    version adds stays out until someone decides otherwise.

  The filter fails closed, the opposite of `beforeSendEvent`: a throw drops the crumb. The
  `[SHUTDOWN] pty-drain:*` lines pass byte-identical. electron-updater's own lines, which carried
  the Squirrel and package-manager detail on past updater issues, go through a tagged logger in
  `src/main/updater.ts`, with its debug output kept out. That logger also strips every URL's query
  and fragment, because the policy keeps URLs in a console line and `AppUpdater` logs a failed
  download's whole stack, signed link included, before the app's own `error` listener runs. A
  suppressed failure would otherwise leave the link in the ring for the next event. Events uploaded
  before this change still carry the unfiltered trail.

## Handled errors and event context

- **A report's level says whether a user saw it fail.** `error`, the default, is for a failure the
  user saw: a toast, a button that did nothing, a lost change, a start that failed. `warning` is
  for one the app recovered from or that showed nothing: a launch the retry started, a session id
  that arrived late, a background cleanup after a Done move, a count Stats missed. `info` is
  `reportHandledMessage`, which reports no failure at all. Sentry sets a new issue's priority from
  its first event's level: `error` and `fatal` make it high, `warning` medium, `info` and `debug`
  low. The default alert emails a new high-priority issue, so an email means a user saw something
  fail. A `warning` issue stays in the stream for the `/sentry` sweep, and Sentry escalates it to
  high if it surges. The level is set on the scope (`reportHandledError`'s last argument,
  `sendHandledFailure`'s, or `level` on a chokepoint report), and each `warning` site says why with
  `// report-warning: <reason>`, which `error-reporting-coverage.test.ts` requires. A warning's
  default fingerprint gains a `warning` word, so it never shares an issue with an error: an
  environment failure goes as `['handled-env', name, code, 'warning']`, and a code defect as
  `['{{ default }}', 'warning']`, which keeps Sentry's stack grouping and splits it. Without the word
  a churn write's `ENOENT` and an IPC handler's would share an issue, as would a Done move's
  background worktree removal and a user's own (one throw site, two callers), and whichever came
  first would set the priority for both. A caller's explicit fingerprint is left as given, and
  names its stage, cause or problem.
- **An issue keeps the priority it was created with.** An issue that existed before the `warning`
  level shipped stays high. Lowering one by hand turns off its auto-escalation, so old issues are
  left alone. A warning site on the default fingerprint starts a new medium issue, and its old
  high issue goes quiet.
- **One report is not an error: an unrecognised artifact domain** (`reportHandledMessage`, level
  `info`). A task keeps links to its designs and documents
  ([Artifacts](../integrations/artifacts.md)), and Kangentic recognises a fixed list of platforms.
  When a person or an agent adds a link that no platform pattern matches, main reports that link's
  domain so the list grows from what is used. That includes a page on a listed site that no pattern
  covers, such as a YouTube channel (`src/main/artifacts/artifact-domain-report.ts`). The event carries
  two tags, `artifact_domain` and `artifact_source` (`user` or `agent`; a publish adds only
  recognised links, so `publish` never reports), and is fingerprinted per
  domain, so Sentry holds one issue per site. The domain is the site the host belongs to, without a
  leading `www.`, and every label left of it collapsed to `*` (`collapseTenantLabels`):
  `acme.sharepoint.com` goes as `*.sharepoint.com`, because a tenant host names the customer's
  organization in its first label. A known two-label suffix (`co.uk`, `com.au`, ...) keeps three
  labels. A host that is already the site (`example.com`) goes as it is. Nothing else of the link is sent: no
  path, no query, no fragment, no name, no task. A host that only means something inside a private
  network is never sent (`isPrivateHost`: `localhost`, a bare name, an IP address, and the `.local`,
  `.localhost`, `.internal`, `.intranet`, `.lan`, `.home`, `.home.arpa`, `.corp`, `.test`,
  `.example` and `.invalid` suffixes). A Tailscale machine name (`.ts.net`) is never sent
  either. Tailscale Funnel can make one public, but it is still one person's machine, never a
  platform to support. Each install reports a
  domain once and at most 100 domains, remembered in `analytics-usage.json`, and nothing is sent
  while error reporting is off. A company's own public domain can still name that company, which is
  the cost of this report, and why Settings > Privacy lists it under what is collected.
- **Three more `info` reports watch an outside contract no test can run** (#1370): an agent CLI's,
  and claude.ai's page. All are fixed messages, sent once per tag set per run, and carry no link,
  id, path, agent text or page text.
  - `Artifact publish ended with no link` (`src/main/artifacts/local/artifact-publish-report.ts`): a
    Publish failed `no-link`, `timed-out` or `agent-exited`. Tags: `publish_failure`, `agent` (the
    adapter name), and `publish_tool`, what the Design agent's publish tool did while the Publish
    waited: `no_link` (it ran and its result held no link, which the bridge marks as
    `SessionEvent.urlsMissing`), `unrecognised_link` (links to no platform Kangentic knows),
    `unfinished` (it made a page and did not upload all of it) or `not_seen`. A Publish reads its
    link out of Claude's `Artifact` tool result, so a change there shows here first.
    `agent-exited` is sent only when nobody asked for the end (`SessionManager.agentDiedUnasked`):
    a stop, a task move, a typed `/exit` (the agent's SessionEnd announces it), a quit and a lost
    pty host send nothing. An agent that died and left its shell open is ended by the
    agent-absence sweep through `kill()`, so the exit's `intentional` flag alone cannot tell them
    apart. Two gaps: the sweep does not judge a Design agent on WSL or an SSH host, so a death
    there shows as `timed-out`, and one whose next message replaces its session before the sweep
    looks is not reported.
  - `claude.ai artifact page was not laid out as expected`
    (`src/main/artifacts/local/claude-layout-report.ts`): copying a claude.ai artifact reads that
    page's own markup, which can change without notice. One tag, `layout_assumption`:
    `content_frame_timeout` (a frame stayed on the content host for the whole 10 s wait and never
    became the artifact's), `canvas_without_boards` (the canvas's list names boards and its markup
    holds none), `no_board_read` (boards are marked and none was read), `boards_missing` (some
    were read and one was not) or `shell_layout` (`claude-shell-check.ts`: the page around an
    artifact made in a chat draws nothing of its own and holds a frame that is not the one
    full-size `srcdoc` frame an HTML artifact is). A slow network can end the same way, so one
    event proves nothing, and many of one value are the sign of a change. A link the person cannot
    open, an empty canvas, a board too large to keep, a board that shares its address with another,
    and a page closed under the copy send nothing. Neither does a shell that draws something beside
    a frame, or one with no frame at all, since a React artifact can look like either. A React
    artifact that draws nothing but one embedded page does send `shell_layout`. Two changes stay
    invisible: content moved to another host reads as a link that won't open, and a warm-up page
    under a new path is copied as if it were the artifact.
  - `Design agent resume rejected` (`src/main/artifacts/design-agent-resume-report.ts`): a stored
    conversation passed every check before the spawn and the agent still exited or said it has no
    such conversation, so the start went on fresh. Tags: `agent`, `resume_cause` (`exited` or
    `no_conversation`) and `cli_place` (`local`, `wsl` or `ssh`).
- **Boundary-caught errors** never reach the SDK's global handlers (React swallows them), so the
  one `createRoot` passes `onCaughtError` (`src/renderer/index.tsx`), which reports every catch
  once through `reportCaughtRenderError` (`source: react_boundary`). React hands it the boundary
  instance, whose `boundaryReportTags()` names it: `boundary` (`root`, `panel` or `diff`) and, for a
  panel, `panel`, the surface's English name. The component stack goes in a context: component
  names only, never props or text. No boundary reports from its own `componentDidCatch`, so a catch
  is one event. Each surface of the main window has its own boundary (`SurfaceBoundary`: the
  board, sidebar, app rail, title bar, terminal panel, backlog, status bar, settings, search and the Command
  Terminal layer), and so does each task window, so one throw no longer unmounts every terminal.
  `ErrorBoundary` and `PanelErrorBoundary` also keep the usage analytics funnel.
- **A first event answers four questions.** Sentry DESKTOP-36, 43, 46, 48, 4J and 4Q each needed
  a later release whose only job was to add tags, and what they lacked had one shape. Each
  question is now answered where every report passes, so a new reporter inherits it:
  - Why, as a fixed word. An error that wraps another program's text has that text withheld, so
    something must stand in for it. `git_cause` and `az_server_code` do for git and az. For any
    failed child process, the shared send (`sendHandledFailure`) adds `exit_code` (the integer),
    `exit_signal` (a `SIG*` name) and `timed_out` (`true`, `false`), read by shape from
    `spawnWithAbort`'s `exitCode`, `signal` and `timedOut` or from Node's `execFile` rejection
    (whose numeric `code` is read only beside its `killed` field, which keeps another class's
    numeric code out). For a wrapper it adds `cause_name` and `cause_errno`, the class and errno of
    the error one level down its `cause`. A caller's own tag of the same name wins. None is in a
    latch key or a fingerprint, so no issue regroups.
  - Which path delivered. A dispatcher's tag names it (`channel`, `tool`, `verb`, `stage`), and
    where one failure can arrive several ways the report says which: `automation_runner` carries
    `automation_trigger`, `mcp_tool` carries `caller`.
  - How long, as a bucket. The two dispatch wraps time the call they already wrap and tag
    `ran_for` (`<1s`, `1-5s`, `5-30s`, `30s+`), which tells a throw on entry from a call that
    waited on something.
  - What the machine and the window were doing: the run-state tags above.

  A tag that describes one occurrence (`ran_for`, `caller`, `attempts`) goes in as a `detailTags`
  entry, which is sent but kept out of the latch key, like a `correlationTags` entry. In the key,
  one defect that fails fast once and slow once would report twice.
- **Handled failures report at their chokepoints**
  (`src/main/analytics/handled-report.ts`, rule `.claude/rules/error-reporting.md`). Each
  chokepoint holds a `createChokepointReporter(source)`, which sends a copy of the error whose
  message is `Handled <source> failure: <ErrorName>` over the original frames (`pathFreeCopy`),
  never `error.message`, a runtime error's included: V8 quotes the property it could not read and
  Node's `ERR_INVALID_ARG_*` quotes the value it got, either of which can be a title. Tags are `source`,
  `error_name`, `errno`, `syscall`, `git_cause`, `git_os_reason`, `git_stderr`, `git_subcommand`, `git_binary`, `az_server_code` and the `paste_*` facts when the error carries them, and the chokepoint's own short enums.
  `errno` and `cause_errno` are the error's code when it is a constant such as `ENOENT`, else its
  numeric `errno` (`errnoTagOf`), for a system error libuv has no name for. The number is a tag
  only: the fingerprint, the latch key and the choice to report still read the constant.
  `git_cause` is what a failed git command refused on (below, with the launch report's worktree
  causes), and it is part of the latch key, because every git failure throws from one line.
  `git_os_reason` is the operating system's reason on git's own line, as one of the fixed words
  below, sent with every `git_cause` and kept out of the latch key. Before it, a handled report
  whose cause was `other` said nothing more (Sentry DESKTOP-67 and DESKTOP-6B). `git_stderr` is
  what kind of text git wrote, in fixed words (below), and it is kept out of the latch key too.
  `az_server_code` is the Azure DevOps server code (`TF51005`) that refused an az call on the
  Import path or a work item title read for an issue link, or `none` when az's answer carried no
  code. `boards/adapters/azure-devops/client.ts` reads it from az's stderr and keeps only the code,
  since the rest quotes the user's query and project. `azServerCodeOf` sends only a value of that shape.
  It is part of the latch key too. Most WIQL refusals carry no code, so `none` is common: Sentry
  DESKTOP-47's day-precision refusal had none. The `paste_*` facts are what a paste that failed
  saw (`PasteSubmitError` in `src/main/pty/paste-engine.ts`, read by `pasteFactsOf`): `paste_code`
  (`no-submission-evidence`, `timeout`, `held` or `aborted`), `paste_reason` (`no-signal`, or
  `paste-mode-off` when the agent turned bracketed paste off and Enter was not pressed again),
  `true` or `false` for `paste_first_window_data` (the first window took output as proof),
  `paste_retried`, `paste_mode_off` and `paste_settle_output`, and `paste_first_bytes` and
  `paste_retry_bytes`, the bytes each window saw after its Enter as a bucket (`0`, `1-9`, `10-49`,
  `50+`), never a count or text. `paste_code` and `paste_reason` are part of the latch key. Sentry
  DESKTOP-52 was a paste with no sign of a submit that could not say which case it was. It skips what is
  not a defect (`isExpectedFailure`: shutdown, an abort, a `UserConfigurationError` or
  `RefusalError`, the named expected classes, a network errno, `fetch failed` with a network
  cause, a relay dial that never opened as `RelayDialError`, a `GitCommandError` whose
  `git_cause` is `dubious_ownership` or `xcode_license`), skips an error another reporter
  already sent (`markReported` and `isReported`, which reads one level of `cause`), latches once
  per key per run and stops after 25 keys. A relay dial is expected because undici fails a network
  error and a non-101 answer from the relay with the same fixed text, so the client cannot tell
  them apart. The relay watches its own health. Sentry DESKTOP-4G was Pair a device reporting
  that failure as a defect. git will not read a repository another user owns until the user
  lists it in `safe.directory`. A project inside a WSL distro or on a network share meets that
  refusal from Git for Windows (Sentry DESKTOP-67), and it is the user's setup, not a defect.
  Kangentic never adds the folder itself. The base branch picker shows git's own text, which
  names the command to run. A Mac's git refuses every command until the Xcode license is accepted,
  and that is the user's setup in the same way. An errno,
  libuv's Windows `UNKNOWN` or a `SQLITE_` failure is fingerprinted `['handled-env', name, code]`;
  a code defect keeps Sentry's stack grouping. A `warning` adds a `warning` word to either. The sources:
  - `ipc_handler`: every `ipcMain.handle` handler, wrapped once at install
    (`src/main/analytics/ipc-handler-report.ts`, before `installDiagnostics`). The renderer's copy
    of the same rejection (`Error invoking remote method '<channel>': ...`) is dropped by main's
    `ignoreErrors` (`IPC_REJECTION_DUPLICATE_PATTERN`), except `No handler registered for` and an
    uncloneable result, which only the renderer sees. The channel is never in a fingerprint. Its
    cap is 100 keys, not 25, because a defect past it would reach Sentry from neither process. A
    report also carries `ran_for`, how long the handler ran before it failed. An `ipcMain.on`
    listener has no caller to reject to, so it is not patched. It registers through `onReported`
    in the same module, which reports its throw or rejection the same path-free way with `channel`
    and `kind: listener`, logs it, and rethrows nothing. Registered bare, a listener that threw was
    an uncaught exception: it reached Sentry with the error's own text and nothing that named the
    channel. A helper and not a patch of `ipcMain.on`, because a patched `on` registers a wrapper
    and a later `removeListener` would find nothing to remove.
    `tests/unit/ipc-handler-report.test.ts` fails a bare `ipcMain.on(` under `src/main`.
    When the error's report reached Sentry in this run (see
    What the user sees below), the wrap rethrows a copy whose message ends in
    `REPORTED_FAILURE_MARKER`, leaving the original untouched for anything else that holds it; the
    marker is a suffix, so `IPC_REJECTION_DUPLICATE_PATTERN` still matches the renderer's copy.
  - `mcp_tool`, `mcp_command`, `mcp_request`: a tool callback (tag `tool`), a command handler and
    the HTTP request layer of the MCP server (`src/main/agent/mcp-http/tool-reporting.ts`). A
    `mcp_command` report from a workflow reply carries `command` (`save_workflow`,
    `add_workflow_task` or `start_workflow`) and `stage` `reply_clause`: the plan approval clause read
    after a committed write threw, so the write stands and the reply omits the clause. A
    `mcp_tool` report also carries `caller`, the kind of session that asked (`task`,
    `command_terminal`, `workflow_agent`, `answer_agent`, or `external` for a connection that
    named no session Kangentic knows), and `ran_for`. A server is built per request, so one caller
    covers every tool on it. The workflow commands (`workflow-commands.ts`) answer a failure as
    `{ success: false }` and never throw, so the command wrap, which reports only a throw, did not
    see a defect in one. `reportWorkflowCommandFailure` reports it there, tagged with its
    `command`, and a `WorkflowRequestError` stays a refusal. The task report command answers a
    failed read of the task's git changes as text in its reply for the same reason, so it
    reports that read itself, with `command: get_task_report` and `stage: changes`.
    `kangentic_register_project` answers a failed read of a host's board file and a failed write of
    `kangentic.local.json` as warnings in its reply, so it reports both itself, with
    `command: register_project` and `step` `host_board_read` or `local_board_write`.
  - `mcp_server_start`: the MCP HTTP server failed to start (`src/main/index.ts`). Every agent
    then runs with no Kangentic tools, and before this the failure only fed the Settings check.
  - `retrieval_call` (tag `method`, a fixed `RetrievalMethod`): a call the retrieval worker
    answered with a failure (`reportFailedCall` in `retrieval-client.ts`). Every caller catches
    that rejection and degrades, and the worker cannot report, so a defect in a worker handler
    reached nobody. It is sent for a runtime defect (`TypeError`, `RangeError`, `ReferenceError`)
    and for a SQLite failure, the two classes that are never an expected answer. A plain `Error` a
    handler throws on purpose is left to the call site, and a worker that is down rejects with
    `RetrievalUnavailableError`, an expected class. The error is rebuilt in main from the reply,
    so every failure has the same frames: it is fingerprinted `['retrieval-call', method, name,
    code or 'none']`, the same exception the relayed worker failure below takes.
    The level follows who was waiting. `BACKGROUND_METHODS`, in the same file, lists the methods
    only the app's own passes call: indexing, the archive, storage upkeep, embedding, writing
    summaries and naming map regions. A SQLite failure of one goes out as `warning`, with
    `warning` added to the fingerprint, since nobody waits on it and the pass that called it
    carries on (Sentry DESKTOP-8K: `index.session` with `SQLITE_CANTOPEN` in a hidden app). Only
    the summary pass shows anything, a line in Settings that says a call failed and when it is
    tried again. Every other method stays `error`, a new one included until it is listed. So does
    a runtime defect of any method, and a code that says the statement was wrong
    (`isSqliteStatementDefect` in `src/main/db/sqlite-error.ts`: `SQLITE_ERROR`, `SQLITE_MISUSE`,
    `SQLITE_RANGE`, `SQLITE_MISMATCH`, `SQLITE_CONSTRAINT*`).
    A `SQLITE_CANTOPEN` of one project's database also carries `db_file_exists` (`yes` or `no`), a
    detail tag the worker reads as it replies. DESKTOP-8K did not say why the open failed. `no`
    means the file was gone, or in a folder the worker may not read. `yes` means it was there, and
    it or its `-wal` or `-shm` file would not open. It says only whether Kangentic's own database
    file was where Kangentic keeps it, so it is part of the failure code Settings > Privacy
    discloses, as `vec_file_exists` is below.
  - `retrieval_write_lock_probe` (tag `stage: call_timeout`): the write-lock probe a background
    call timeout asks before it leaves the retrieval worker running
    (`src/main/db/write-lock-probe.ts`) threw something other than `SQLITE_BUSY`. The worker is
    then killed as before, so the report is the only trace of the probe failing.
  - `automation_runner` reports a row's error once its retries are spent, and only a defect: an
    adapter's classified outcome (`AutomationRetryableError`, `AutomationPermanentError`,
    `AutomationTimeoutError`) is the user's endpoint or script answering. A Run script row whose
    script exits non-zero throws the permanent one, so it is a failed run in the run log and no
    event (Sentry DESKTOP-49 was every such script reported as a defect). A row a move stopped
    rejects an error named `AbortError` whose cause is the move's reason. The runner closes the run
    `interrupted` and rethrows it. The `turn_end` pass catches the rethrow and skips it. Sentry
    DESKTOP-4X was a Run script a move stopped, rejected as a plain `Error` and reported as a
    defect. The runner rethrows whatever the row threw, so a `TypeError` that lands during the
    move still reports. Its tags are `automation_type` and `automation_trigger` (`enter`,
    `turn_end` or `exit`), plus `attempts`, how many attempts the row took, and the `paste_*` facts
    for a Send message row whose paste failed. The
    run log and the toast record a failed paste as a plain sentence (`pasteFailureDetail`), not the
    engine's message, which stays in the main log.
  - `mobile_verb` (tag `verb`, plus `relay_dial_id`), `automation_runner`, `turn_end`,
    `workflow_engine` (tag `stage`), `pr` (tag `stage`, and `provider` on a read's report, below), `git_actions` (tag `stage`:
    `terminal_delivery` or `link_created_pr`), `board-sign-in-keep-alive` (tag `provider`), `browser_driver` (tag `kind`, built-in
    classes and the attach, capture and composite failures only), `browser_passkey_guard` (tag
    `surface`: `lane`, `drive` or `created`, for a virtual passkey authenticator a guest refused;
    `src/main/browser/passkey-guard.ts`, no new data class). A `ScreenshotNotComposited`
    report also carries eleven fixed tags, so it can say why the capture got no frame (Sentry
    DESKTOP-46, a timeout 18 s after an unlock that could not say whether the capture hold armed):
    `surface` (`pane`, `hidden`, `parked`, `popout`, `lane`), `host_window` (`visible`,
    `minimized`, `hidden`, `none`) and `hold` (`armed`, `skipped_hidden`, `no_host`), both read
    when the capture started, `host_hold` and `guest_hold` (`settled`, `none`), and `since_wake`
    (`none`, `under_30s`, `under_2m`, `under_10m`, `over_10m`), the time since the last
    `unlock-screen` or `resume` (`src/main/browser/wake-clock.ts`). `host_hold` and `guest_hold`
    are read when the capture times out, not when it starts. Each says whether any of the hold's
    own `capturePage` calls on that side had returned by then. They came after DESKTOP-46's 0.60.0
    event armed the hold on a visible host and still got no frame: `host_hold: none` means the
    host compositor stopped answering, and `settled` on both means the hold was answered and CDP's
    capture hung anyway. They mean something only with `hold: armed`. A hold that never armed
    reports `none` on both. The seventh, `display_server` (`x11`, `wayland`, `other`), names the
    display server Chromium draws to, read from Electron's own `--ozone-platform` switch and never
    from an env value (`src/main/browser/display-server.ts`). It is `other` off Linux and for any
    other backend. It came after two 0.61.0 events from one Debian install timed out on a parked
    pane. On Wayland a minimized app still reads `host_window: visible`, so `host_window` alone
    cannot say whether the app was on screen. The eighth, `cpu_speed_limit` (`100`, `75-99`,
    `50-74`, `<50`, `unknown`), is the latest CPU speed limit the OS advertised through
    powerMonitor's `speed-limit-change`, in percent, bucketed
    (`src/main/browser/cpu-speed-limit.ts`). Electron emits that event on Windows and macOS only,
    so Linux always reads `unknown`, and so does a run whose limit never changed. `unknown` never
    means unthrottled. It came after the 0.62.0 Windows event, whose trail was about 100
    `speed-limit-change` crumbs, one every 1 to 2 s, that filled main's ring and evicted every
    other crumb (see the breadcrumbs section). A Mac capture reads `unknown` there unless the
    limit changed this run, so a Mac event says how hot the machine ran through the run-state
    `thermal_state` instead. A timeout at `serious` or `critical` is still sent, not counted:
    macOS captures are unmeasured, and the one event behind the tag (DESKTOP-83) is not a pattern.
    Counting it waits for events that show timeouts gathering at those states. A timeout on a visible host or a lane under a limit
    below half is counted, not sent (see Counted, not reported). So is a timeout with `hold: armed` in a
    background app whose main holds its App Nap activity (`appMayBeDescheduled`, which only macOS
    sets), counted as `not_scheduled` whatever `host_hold` and `guest_hold` read. A settled side
    says that renderer ran, not that the compositor drew a frame while macOS treated the app as
    background. One hidden Mac sent every 0.69.0 and 0.70.0 macOS event of DESKTOP-46 in that
    state, with both sides settled, neither, and only the host, and outran a narrower exemption
    within one release twice (decision 44). A lane in that state is counted the same way. Its
    offscreen window has no host and is never minimized, so its hold always reads `no_host` and
    the armed rule could not see it. The one macOS lane event, on 0.71.0, waited 15 s for a gap
    line that never came and reported. The lane before it, on 0.65.0, was Windows under a limit
    below half, and so was one on 0.72.0 (2026-12-16 14:55Z, not the full-speed 0.72.0 lane event
    below). Both were sent, because the `cpu_limited` check asked for a visible host and a lane has
    none. It now also takes a lane, told by `hold: no_host`. A host whose window cannot be read
    (`host_window: none` with `hold: skipped_hidden`) and a minimized host still report under that
    limit. A timeout inside which the pty host's own watchdog wrote a `process not scheduled` line
    counts as `not_scheduled` too: the capture takes the host's mark (`hostSchedulingGap`) when it
    starts, and the driver asks about it once the agent has its answer. The host writes that line
    only once the OS runs it again, so a host hidden outright in that background state waits up to
    15 s for it (`CAPTURE_HOST_GAP_WAIT_MS`). A focused app, or one holding no activity, reports at
    once, a lane included.
    The ninth, `document_commits` (`none`, `restarted`, `over_cap`), says whether the page committed
    a new document while the capture waited. Two Windows lane events (0.71.0 and 0.72.0, focused
    and in the background, no limit, no gap) started their capture as the page loaded again, and a
    capture in flight at a commit never answers, on a lane or a pane (measured on Electron 45.6.1,
    decision 44). `captureScreenshot` now sends the capture again at each commit, up to
    `MAX_CAPTURE_RESTARTS`, so a timeout reading `restarted` or `over_cap` is a page that kept
    navigating, and one reading `none` is another cause. A lane's timeout no longer tells the agent
    to wait for Kangentic to show again, since a lane has no window to show.
    The tenth and eleventh, `page_loading` and `page_answered` (`yes`, `no`, `unknown`), say what
    the page was doing. They came after Sentry DESKTOP-8A, a Linux X11 timeout on a page whose first
    `dom-ready` took 44 s, where neither the report nor the agent's answer could say the page was
    loading. `page_loading` is `isLoadingMainFrame()` when the capture times out. `page_answered` is
    whether the page answered a constant `Runtime.evaluate`, sent after each capture attempt and
    again halfway through the wait. Only the newest one counts, and one that has waited under a
    second (`PAGE_ANSWER_MIN_WAIT_MS`) or that failed reads `unknown`. A timeout reading
    `page_loading: yes` is counted as `page_loading` and not sent since Sentry DESKTOP-83, when two
    more installs sent one (decision 44). Three such timeouts are still sent: an armed hold with
    `host_hold: none`, since a page cannot stop Kangentic's own window from drawing, a host hidden
    outright, and a page that did not answer.
    Every timeout that is still sent carries `host_gap` (`yes`, `no`, or `unknown` with no host
    stderr to read) as a detail tag, outside the latch key. Settings > Privacy lists the three facts
    about the page (`document_commits`, `page_loading`, `page_answered`). The rest are not a new
    data class. The `electron` breadcrumbs already carry power events and window focus with their
    timestamps (the speed-limit crumb included, until this change). The two hold tags describe
    Kangentic's own calls. The display server and the speed-limit bucket are few-value facts about
    the machine, the same class as `host_window`. `document_commits` is a count of the page's own
    loads, bucketed to three values, and the two page facts are three-value answers about that same
    load. None of the three holds anything from the page or its address. A `CaptureExceedsSurface`
    report carries five, so it can say what the refused request looked like (Sentry DESKTOP-48, a
    refusal that could not say which of the bound's inputs was wrong): `surface` as above, `target`
    (`viewport`, `full_page`, `element`),
    `clipped` (`yes`, `no`), `emulated` (`yes`, `no`, and `unknown` when no CDP session was
    attached to say) and `widget_size` (`reported`, or `fallback` when the host window stood in
    for a pane that had not reported its size). `widget_size` names where the recorded size came
    from. The refusal checks the image against that recorded size, and the read of the pane taken
    at capture time under an override is not reported. The five tags describe Kangentic's own
    request and hold no size, selector or page content, so they are not a new data class either.
    Two more go out as detail tags, outside the latch key: `capture_overshoot` (`<1.1`, `1.1-1.6`,
    `1.6-3`, `>3`), how many times the pane's recorded size the refused image was on its worse axis,
    and `capture_replan` (`same`, `changed`, `none`), whether the second plan asked for another
    size, or no second image came back. A clipped capture is planned and taken twice before it is
    refused, so `same` means a second reading of the page gave a plan of the same size. It does not say
    the page had taken main's zoom, since the wait for that can run out. A plain viewport
    capture with no override that comes back larger than the recorded pane is returned, not
    refused, and reports nothing. The error's `detail` is never sent. The latch keys on tags, so
    each combination reports once per run, and those reports count toward the source's 25-key
    cap.
  - A `mobile_verb` report's `relay_dial_id` is the random id of the relay dial the request
    arrived on, so the event can be joined to the relay's log of that dial. It goes in as a
    `correlationTags` entry, which is sent but kept out of the latch key. In the key, one defect
    would report again on every dial until the cap was spent.
  - A `pr` report from a provider read carries `provider` (`github`, `azure_devops`, `gitlab`,
    `bitbucket`) and the read as `stage` (`pr_by_branch`, `pr_by_number`, `pr_checks`, `job_log`,
    `pr_by_commit`, `build_read`, GitLab's `mr_branch`, `mr_number`, `mr_commit`, `mr_checks`,
    `mr_log`, `mr_create`, `mr_scopes`, and `connect_scopes` for the scope read at GitLab's
    Connect, and Bitbucket's `pr_branch`, `pr_number`, `pr_commit`, `pr_checks`, `pr_log` and
    `pr_create`). GitLab and Bitbucket read over REST rather than a CLI, and their defects take the
    same path. Four `pr` reports carry `stage` alone: `create_blocked_reason`, when a connector
    could not say why Create pull request is off, `sign_in_missing`, when a connector could not
    say whether a PR link's server has a sign-in, and `gitlab_credential_warm` and
    `bitbucket_credential_warm`, when the boot read of the saved sign-ins failed.
    Each read ends in a catch that sorts what the host said: missing or signed out,
    a transient failure that keeps the link, and everything else, which reads as "no PR here" and
    returns empty. That last branch also held what the CLI never said, output that will not parse
    and a throw of the client's own, and read as "no PR" those unlink a PR the task has. The scan
    passed the catch because its other branch throws. `reportUnclassifiedDefect`
    (`src/main/boards/shared/unclassified-defect.ts`) now runs first on that branch and reports a
    runtime defect or a `SyntaxError` only, on both clients. Then the read throws the provider's
    transient error, so the link stays (DESKTOP-6J, DESKTOP-6H cleared it on a background
    refresh). The throw rests on the error's class, never on whether the report was sent, so a
    repeat the latch keeps silent keeps the link too. The CLI's own refusal stays an expected
    outcome. So does a `gh` or `az` that exited cleanly and printed nothing (`isEmptyCliAnswer`,
    Sentry DESKTOP-8N): both clients ask that first, throw the transient error and report nothing,
    so neither sends `output_shape: empty`. A `SyntaxError` report adds two detail tags read from the output it could not parse,
    and never the output itself (`src/main/shared/cli-output-shape.ts`): `output_shape` (`empty`, `ansi_escape`, `leading_text`,
    `truncated_json`, `trailing_text`, `other`) and `output_length` (`0`, `<100`, `<10k`,
    `10k+`). They describe what the CLI printed, not anything the user wrote, and Settings >
    Privacy lists them. They say whether skipping text before the first bracket would read the
    answer, which the client deliberately does not try until a report says it would help.
    The three ladder reads (by number, by branch, by commit) also send `ran_for`, how long the CLI
    ran (`ranForBucket`), and `caller`, who asked (`PRLookupCaller`): `refresh_poll` (the refresh
    scheduler), `link_pass` (a link pass whose failed read shows nobody anything: after a push or a
    commit, a promote, a task save, an agent's task write, a pull request candidate, a re-poll),
    `person` (Refresh pull request) or `agent` (the `kangentic_link_pr` tool). Both are detail tags.
    `linkPR` takes the caller as a required option, so a new call site has to pick one, and it rides
    `PRResolveOptions.lookupCaller` to every connector. GitHub and Azure DevOps send both tags;
    GitLab and Bitbucket read over HTTP with no CLI to time, so they send `caller` alone. A background
    caller (`refresh_poll`, `link_pass`) keeps the link on this failure and shows nobody anything, so
    it sends `warning`; anything else, and a read with no caller, sends `error`. The deciding word is
    also a tag, `requested_by` (`background` or `person`), so it is in the latch key: a background
    warning never spends the key a person's later failure of the same kind would report under.
    Sentry DESKTOP-7M on 0.72.0 was a cut-short reply from the commit read, which could say neither.
  - `board_config` (tag `stage`: `write_back`): the export of the board to `kangentic.json` after
    an edit or a project open threw (`doWriteBack` in `board-config-manager.ts`). Two of its callers,
    a debounce timer and the open path, drop the line it returns, so a board edit that never
    reached the shared file told nobody. The third, `writeBackForProject` (an MCP edit to a project
    that is not the active one), puts the returned reason into the tool's reply. A remote project's
    push happens after that return, so its failure reaches Sentry as `host_write` and not the reply. A
    second stage, `profile_prune`, is a `warning`: a column was deleted and the write that takes it out
    of the Board Profiles failed (`pruneDeletedColumnFromProfiles`). Another, `local_dropped_board`, is the
    write that moves a dropped home board's columns under its id in `kangentic.local.json`. A skipped write-back (a conflicted or newer file,
    automations this build cannot read) is a decision, not a throw, and reports nothing. A remote
    project's `kangentic.json` lives on its host, and three more stages cover it: `host_read` (a
    read of the host's file failed), `host_write` (a push of the board to the host failed) and
    `host_poll` (the delayed open-time apply, run once the host answers, threw). A dropped link
    is an expected failure and reports nothing.
  - `remote_session_relay` (tag `stage`): the copy of a host agent's files into this computer's
    session folder (`remote-session-relay.ts`). `watch_files` (the transcript is not copied, so
    the viewer, search and token count stay empty), `resume_seed` (a resumed agent starts with
    none of its earlier conversation), `deliver` (a status line or record never reached the
    session folder), `hook_write` (a hook record is not stored, so the board misses an activity
    change or never shows a permission prompt), `transcript_write`, `transcript_promote` and
    `index_read`. `deliver` and `transcript_promote` skip a rename onto a file another process
    holds (`EPERM`, `EACCES`, `EBUSY` on Windows): the next status replaces a lost one, and
    `retryPromotion` exists for a held export.
  - `remote_host` (tag `stage`): main's own work for an SSH host. `worktree_path`,
    `rejoin_snapshot` and `rejoin_adopt` (an agent a host kept running is not taken back),
    `sign_in_rollback` (a failed sign-in change could not be undone, so the host's keys sit
    aside), `reveal_projects`, `home_mirror_remove`, `shell_folder_remove`, `restore_files`,
    `port_forward_plan`, `install_identity_write` and `connect_install`. A drop is not a defect:
    a request the host never answered rejects with `HostRequestUnansweredError`
    (`remote/link/host-request-unanswered-error.ts`) and an unreachable host with
    `HostUnreachableError`, both expected classes, so a report fires only for a helper's failed
    answer and for Kangentic's own errors. The first's `code` says which of its four outcomes it
    was: `HOST_LINK_STOPPED` (the link was stopped with the request out), `HOST_LINK_DOWN` (its
    wait ran out with the link not connected, or down for at least half the wait),
    `HOST_NO_ANSWER` (its wait ran out on a link that was up for most of it) or
    `HOST_REPLY_LOST` (a drop lost its answer, and it is not safe to ask twice). Each pending
    request keeps how long the link was down during its wait (`RemoteLink.setState`). Before the
    first class existed, a dropped link
    rejected its pending requests with a plain `Error`, and any reporter here would have filed
    every drop. `connect_install` reports what only Kangentic can fix: a host program that is
    missing or fails its checksum (`HostProgramMissingError`, `HostProgramMismatchError`), an
    install script that exits with its own status, 1 to 254 (`isScriptExitCode`), and a runtime
    defect. A failed probe, ssh's own 255, a stopped run, an unsupported host and an `ssh` that
    died with any other status report nothing (Sentry DESKTOP-8T was -1, sent as
    `exit_code=4294967295`), and a connect nobody asked for tries that one again. An archive missing
    for a CPU Kangentic has a program for is a missing program, not an unsupported host
    (`isMissingArchFailure`). A missing program carries `program_problem` when the read of the
    build's programs said what was wrong: `no_manifest`,
    `manifest_unreadable`, `wrong_version`, `file_missing` or `bad_entry`. An installed build
    tries that one again for five minutes, since an update can still be putting the files in
    place (DESKTOP-8V), and reports it only once the tries have run out. A Reconnect or an added
    host gets one try, so it reports a missing program at once.
    `HostInstallError` carries the `step` (`asset`, `probe`, `install`), the exit status and the
    host's CPU (`hostArch`) that those decisions read. Nothing under `remote/helper/**` reports, since it runs on the host and its
    reply carries the failure, and `remote/link/**` and `remote/protocol/**` run in the pty host
    and relay a code.
  - `remote_program_update` (tag `stage`, detail tag `ran_for`, `remote/program-update.ts`): an
    update of a host's program after an update of the app that could not finish, so the old
    program keeps running until the next run tries again. `hold` (the host could not be asked
    again under the hold), `suspend` (a terminal still ran after the agents were stopped),
    `stop` (the old program refused the stop, did not exit, or answered after it), `reconnect`
    (the link did not come back, or came back to another version) and `resume` (an agent could
    not be brought back). The error is `ProgramUpdateStepError`, whose fixed message stays in
    the log. A drop during the swap is an expected class and reports nothing, and a host removed
    during it reports nothing either.
  - `mobile_bridge` (tag `stage`, `src/main/mobile-bridge/mobile-bridge-report.ts`): what the
    phone bridge does outside a verb's own handler, which `mobile_verb` never sees because the
    router reports a handler's throw and nothing else. After a verb answered OK:
    `move_after_commit`, `pause_after_accept`, `open_after_accept`, `start_after_accept`,
    `command_terminal_start` and `resumable` (the phone was told it worked and the rest failed).
    Before a move: `move_unsaved_work` (the unsaved-work check threw, so the move was refused).
    The feeds: `transcript_read`, `transcript_seed`, `queue_feed`, `spawn_feed`, and
    `event_oversize` with `event_kind` (the closed `BridgeEvent` kind of an event built past the
    frame cap). Stored state: `roster_load` and `push_registrations_load` (a file that is there
    and will not read or parse, so every phone reads as unpaired or gets no notifications),
    `secure_storage` and `pairing_write`. Push: `push_send`, `push_clear`, `push_key` and
    `push_resolve`. The wire: `decode` (a frame a paired phone sealed would not decode),
    `response_encode` with `verb`, `roster_dial`, `relay_socket_build` and `relay_url`. A board
    read: `workflow_facts` (a home project's workflows opened and then would not read, so the
    phone's cards go without their strip; a home database that will not open is the `db_open`
    report and is skipped here). A relay dial that never opened (`RelayDialError`), a socket
    that dropped mid-send, bytes nothing authenticated on a public relay slot, and a read that
    failed after its subscription ended report nothing. `wire-mappers.ts` runs in the retrieval
    worker and cannot report.

    A registrations file that reads but will not parse, or is not an object, is renamed to
    `mobile-push-registrations.json.corrupt`, so the next registration writes a clean file. It
    reports as `PushRegistrationsCorruptError` under `push_registrations_load`, with `load_cause`
    (`empty`, `nul_filled`, `truncated` or `invalid`) and the parse error as `cause_name`. It is
    an environment failure, so it groups on `['handled-env', 'PushRegistrationsCorruptError',
    load_cause]`. Sentry DESKTOP-5H was such a file, kept for two app runs with every push dropped
    in between.

    A roster or registrations file that is there and cannot be read may be whole, so nothing is
    written over it on the strength of that read. The change that would have been saved (a
    pairing, a revoke, a rename, a capability change, a registration) is not, and it is reported
    as the write it is to the
    user: the `mobile_bridge_roster` or `mobile_push_registrations` write-failure report with
    `stage: read_before_write`, and the "Change not saved to disk" toast. Before this the read
    fell back to an empty list, and the next save replaced the file with it, which unpaired
    every other phone.
  - `workflow_engine` gained a `stage` for each step that used to fail to a log line. Recovery:
    `recovery_verdict`, `recovery_hold_move`, `recovery_drained`, `recovery_record`,
    `recovery_resume`, `recovery_arm`, `recovery_mark_failed`, `recovery_attempt`,
    `siblings_read` and `stall_notice`. The board reads every evaluation rests on: `unread`
    (reported once, inside `noteUnread`), `tasks_read`, `task_hold`, `lanes_read`,
    `membership_read`, `workflow_state_read`, `step_task_read`, `stalls_read`, `take_in_read`,
    `never_started_read`, `view_read`, `open_workflows_read`, `hidden_project_read` and
    `hidden_project_pause`. The lock: `lock_read` (which fails open), `lock_title_read` and
    `hold_refusal_read`. A step: `step_applies_read`, `step_record` and `step_move`. Start,
    pause and delete: `start_done_move`, `start_undo`, `start_failure_notice`, `pause_member`,
    `delete_end_agent`, `project_delete_detach`, `project_delete_workflows` and
    `plan_approval_adopt`. The workflow's own agent: `agent_access_restart`,
    `agent_pause_mid_start`, `agent_conversation_record`, `agent_forget_session`,
    `agent_turn_index`, `agent_db_read` and `agent_db_write`. Its prompt: `plan_read`,
    `columns_read`, `columns_history_read`, `brief_source_read`, `prompt_facts` and
    `prompt_link_read`. The hang check: `hang_check` and `hang_record`. Listeners:
    `board_listener` and `changed_listener`. Three catches rethrow a defect and used to return
    silently on a SQLite failure (`tasks_read`, `task_hold`, `plan_approval_adopt`); that branch
    now reports, grouped as an environment failure. The agent's database stages skip a
    connection a project delete closed under them (`isClosedConnectionError`). A `plan_read`
    failure no longer answers "no plan saved": that gave the workflow's agent a new workflow's
    first message, it planned from the brief again, and its save replaced every task the user
    had shaped. The agent is told a plan may be saved and to read it with
    `kangentic_get_workflow` before it saves anything. A workflow that is gone still answers
    null.
  - `db` (tag `stage`, `src/main/db/db-report.ts`): `soft_read` (a `softly()` access that asks
    for no dialog fell back with nobody told), `dialog_show` (the unreadable-database dialog
    itself failed), `automation_config_parse`, `draft_parse` (a stored workflow plan that will
    not parse reads as an empty one), `dev_port_listener` and `unbindable_column`. No writer
    replaces a stored plan that will not parse (`storedPlanIsUnreadable` in
    `workflow-repository.ts`): a save is refused with the reason and the two layout writes are
    skipped, so the text a person shaped stays in the row. `unbindable_column` is a task create,
    update or override change refused because one column held a value SQLite cannot store
    (`UnbindableColumnError`, `src/main/db/bindable-columns.ts`). It carries `column`, the
    column's name, and `value_type`, the value's `typeof`, never the value. Sentry DESKTOP-94 was
    better-sqlite3's own `TypeError` for such a save, which names neither.
  - `retrieval_service` (tag `stage`): `job`, a runtime defect in main's own index job, and
    `model_download`, an embedding model that never reached disk. A model file the host or the
    network did not serve rejects with `ModelDownloadUnavailableError`
    (`transcription/models/download-model.ts`: a timeout, or a 408, 429 or 5xx answer), an
    expected class, so neither this stage nor dictation's `download` files it. Any other status
    stays a plain `Error` and reports: an address this build ships is wrong or gone.
  - `git_worktree` (tag `stage`, `src/main/git/git-worktree-report.ts`): the worktree work that
    is not a removal (`worktree_removal` keeps those). `base_branch_write` (the worktree has no
    recorded base, so merge-back and `/pull-request` target `main` whatever it was cut from),
    `branch_rename`, `branch_remove`, `removed_listener`, `removing_listener`. Linked folders:
    `link_record`, `link_create`, `link_remove` (a `node_modules` link that stayed, or on Windows a
    `node_modules` that could not be read to tell) and `link_precheck`. The set-aside folder:
    `removed_deleter` (the background deleter stopped, so `removed-worktrees/` grows without
    bound), `removed_entry` (a code defect ended the delete of one set-aside copy, and the deleter
    went on to the next, at `warning`), `removed_drain` (a set-aside copy that access is still
    refused to 30 seconds after the first try, which the user is told about once) and
    `removed_delete` (a project delete's first
    pass over a set-aside copy, at `warning`, since `delete_kangentic_folder` tries the same files
    again and reports what stays). The last two add `blocked_by`
    (described under `worktree_removal` below). Spares: `spare_discard` and `spare_check`. `reap_walk` (the
    removal-failure reap's own walk threw). The Changes panel: `diff_watch`,
    `changes_commits_in_clone`, `changes_branch_log` and `changes_commit_files`, plus
    `untracked_count` and `untracked_count_worker`: an untracked file whose lines could not be
    counted, in main and in the line-count worker. The file still lists, with no lines, so both are a
    `warning`. The count
    does not open a path that is not a regular file (a socket, a FIFO or a device, or a symlink to
    one), and gives it no lines, as it does on an SSH host. Sentry DESKTOP-79 and DESKTOP-7A read
    `syscall=open` with no errno, and the best match is macOS refusing to open a unix socket, with a
    number libuv does not name. The worker cannot report, so it relays the failure's class, errno
    (numeric too) and syscall and main sends the report, once per class and errno. PR reads:
    `head_read` and `refs_read`. `refs_read` is a `warning`, since one way of linking a pull
    request is skipped and nothing is shown. The level's own fingerprint word keeps it apart from
    the `error` events sent before it was one. `fetch_outcome_listener` and `auto_fetch_config`. Each carries
    the shared `git_cause`, `exit_code` and `timed_out` when git failed. What is skipped, each
    with its own test: a rename onto a branch that exists or from one that is gone, and a remove
    of a branch that is gone, checked out, or that git ran nothing for because the Xcode license is
    not accepted (git's own refusals, read from its English text as
    `gitFailureCause` does, so a git in another language reports them once a run), a `refs_read`
    in a folder with no `.git` (a plain project folder has no refs, Sentry DESKTOP-6B; a damaged
    `.git` still reports, and an SSH host's answer is taken as it is), a job the
    project's close cleared from the queue, a missing folder, a watch the OS refused for
    want of watches or handles (`ENOSPC`, `EMFILE`, `ENFILE`: Linux answers `ENOSPC` once the
    user's inotify limit is spent), a watch Windows refused with `EISDIR` (libuv's mapping of
    `ERROR_INVALID_FUNCTION`, which `ReadDirectoryChangesW` returns for a file system with no
    change notifications, such as a WSL distro or a network share, as in Sentry DESKTOP-68),
    and an untracked path that is not a file any more (`ENOENT`,
    `ENOTDIR`, `EISDIR`: deleted since git listed it, or a nested repository, which git lists as
    one folder). A `diff_watch` first arm that fails for any reason but a missing folder,
    reported or not, hands the panel to the 10 s fallback poll (`FALLBACK_POLL_MS`), which
    tries the watch again on each tick. Before the poll, a watch that could not open left the
    Changes panel with no live updates and nothing on screen to say so. The poll is also why
    `diff_watch` is a `warning`: the panel stays live. A folder inside the tree that this user may
    not read is skipped and not reported (`openRecursiveWatch`). Node's Linux watcher walks the
    tree itself and throws `EACCES` at the first such folder, which put the whole panel on the
    poll, and one that appeared under a running watch threw an uncaught exception (Sentry
    DESKTOP-8B). So `errno=EACCES` or `EPERM` here now means the checkout's own folder, its git folder, or a
    folder that lost its permission between the check and the watch.
    `zombie-reaper.ts` takes its reporter as an argument, since
    the E2E janitor imports that file in the Playwright process.

  - `handler_step` (tags `area` and `step`, `src/main/ipc/helpers/handler-step-report.ts`): a
    step inside an IPC handler or one of its helpers that failed after the handler had already
    answered, or that the handler caught so it could go on. The IPC wrap reports a handler's
    rejection and nothing a handler swallows, so each of these used to end in a log line.
    `area` names the handler family and `step` the step:
    - `archive`: `session_reset`, `unarchive_spawn`
    - `auto_spawn`: `toggle_suspend`, `toggle_spawn`
    - `backlog`: `promote_attachment_missing`, `promote_spawn`, `demote_attachment_missing`,
      `import_prune`
    - `browser`: `terminal_slot_lookup`, `task_exists_read`, `live_session_lookup`,
      `annotation_capture_copy`, `jar_seed`
    - `command_terminal`: `restore_claim`, `browser_slot_lookup`, `browser_end`,
      `annotation_draft_remove`, `history_list`, `history_find`, `history_write`,
      `history_read`, `history_locate`
    - `git_diff`: `local_only_count`, `linked_commits_read`
    - `git_stats`: `churn_write`, `churn_capture`. `churn_write` skips a read whose folder was
      removed under it or holds no repository (`not_a_repository`, `GitDirectoryMissingError`,
      `ENOENT` on a folder that is gone). It also does not report a write that failed on a
      connection a project delete closed under the read (`isClosedConnectionError`, Sentry
      DESKTOP-64). A read git was refused permission for (`git_cause` `permission`) is tried once
      more after 500 ms (`PERMISSION_RETRY_DELAY_MS`), outside the git read queue. A second try
      that works writes its counts and reports nothing, and a folder that is gone by then is skipped.
      So is a read that worked when its worktree is gone at the write, since git may have read the
      main checkout instead.
      Any other second failure sends the one report, with `attempts` `2`. What refused the
      first read in Sentry DESKTOP-87 is not known. Every failed read,
      skipped or reported, writes git's first fatal line (or the error's name and code) to the
      local log under `[GIT_STATS]`, which is not a Sentry breadcrumb. A reported read carries
      `git_subcommand`, since the read runs `status`, `diff`, `merge-base` and more, and Sentry
      DESKTOP-5N's `git_cause=other` could not say which one refused. A cause git names that is
      not a gone folder (`other` included) is never skipped: it is the only sign of a refusal
      nothing names yet.
    - `handoff`: `handoff_record`, `handoff_prepare`, `handoff_start`, `handoff_finalize`
    - `mcp_watch`: `connection_check`, `session_start_check`
    - `monitor`: `snapshot_fetch`, `snapshot_push`
    - `projects`: `mcp_config_write`, `mcp_config_remove`, `workflow_detach`,
      `delete_tasks_read`, `worktree_detach`, `delete_links_unreadable`,
      `delete_kangentic_folder` (a deleted project's `.kangentic` still there after 30 seconds of
      retries, which the user is told; adds `ran_for`, `holder_tree`, where `none` means no holder
      was seen, `reap_left_running`: `yes` when the delete left one of the project's processes
      running in its worktree, else `no`, `blocked_by`
      (described under `worktree_removal` below), and `links_cleared`: `no` when a
      worktree's link would not come out first or could not be looked for, or when a set-aside copy
      that stayed may hold one; DESKTOP-86),
      `shell_folder_remove`, `tool_breakdown_repair`,
      `background_call_project_read`, `hide_suspend`
    - `relocate`: `terminal_kill`, `worktree_repair`, `adapter_relocate`
    - `search`: `answer`, `project_summaries_read`
    - `session_metrics`: `metrics_capture`, `workflow_usage_capture`, `pty_grid_write`,
      `transcript_tokens`, `transcript_tool_counts`, `live_result_tokens`,
      `earlier_result_tokens`, `earlier_runs_fill`, `earlier_run_read`, `earlier_run_write`,
      `tool_breakdown_batch`, `tool_breakdown_flag`. `transcript_tokens`,
      `transcript_tool_counts`, `earlier_run_write` and `earlier_result_tokens` do not report a
      database call that failed on a connection a project delete closed under the read
      (`isClosedConnectionError`). `pty_grid_write` (`persistPtyGrid`) sends `warning` for a
      failure of the machine and `error` for a code defect (wrong SQL included,
      `isSqliteStatementDefect`), since a lost size shows nothing until a restart. On
      `SQLITE_BUSY` it writes once more after `PTY_GRID_BUSY_RETRY_MS` (750 ms), unless a newer
      size came first, and reports only if that fails too (Sentry DESKTOP-5V). The write runs on
      main, where the first attempt can wait out the 5 s busy timeout, so the retry waits at most
      `PTY_GRID_RETRY_BUSY_TIMEOUT_MS` (100 ms). A Command Terminal's size is written by its
      history, which reports it under `history_write`.
    - `session_reconcile`: `settings_suspend`, `settings_respawn`, `reconcile_read`
    - `session_resume`: `resume_on_open`, `on_decided_hook`, `caller_hook`, `resume_miss_mark`
    - `spares`: `sweep_inputs_read`, `startup_sweep`, `referenced_folders_read`
    - `spawn`: `opening_prompt`, `from_column_read`, `return_recap_read`,
      `auto_command_record`, `expired_notice_filter`, and `agent_spawn` / `return_recap` from
      the transition engine's recap budget
    - `ssh_connect`: `connect_all`
    - `system`: `summarize`, `branch_list`, `open_path_rejected`, `notification_task_title`,
      `notification_workflow_title`. Whether a `branch_list` failure is reported and whether the user
      sees it are two decisions. A failed git shows: the handler rejects with git's own
      text, or the error that says why git never ran (`gitFailureText`), as a `RefusalError`, and the
      base branch picker shows it in place of an empty list. Dubious ownership, the Xcode license, no
      git on PATH and an SSH host that cannot be asked send nothing. An exit 69 in other words sends. A remote project's `branch_list` that
      git answers `not a git repository` sends nothing either: the folder on the host is a plain
      folder, which `isProjectGitRepo` cannot see from here, and the picker opens empty as a
      local folder with no `.git` does (DESKTOP-67). A local project still reports it. Every
      other failure is an `error`, because the picker has no branches to offer.
    - `task_branch`: `carry_changes`, `base_branch_write`
    - `task_cleanup`: `leftover_reap`, `leftover_report_send`, `wsl_distros_read`,
      `annotation_draft_remove`, `worktree_cleanup`, `done_worktree_delete`
    - `task_crud`: `bulk_delete_item`, `automation_run_again`
    - `task_git`: `same_directory_check`, `setup_failure_notice`
    - `task_windows`: `close_windows`
    - `transcripts`: `page_read`, `locate_read`, `timeline_read`, `task_report_index_read`,
      `task_last_message_read`
    - `announce`: `board_listener`, `renderer_send`

    Four of them sit on a catch whose common failure is another program's plain `Error` (an
    agent CLI that exited, timed out or was not signed in): `search` / `answer`, `system` /
    `summarize` and both `mcp_watch` steps. They report only a runtime defect or an errno
    (`isDefectOrEnvironmentFailure`). `task_move` gained the stages `exit_automations`,
    `enter_automations` (a column's rows never ran), `pr_forget`, `commit_push`,
    `settle_announce` and `on_committed` (phones miss the move). `session_handlers` gained
    `message_trail_facts`, `session_db_write`, `queue_snapshot`, `idle_pause`,
    `stale_session_id`, `startup_failure_notice`, `startup_failure_read`,
    `start_blocked_record`, `agent_never_ran_mark`, `refused_start_pause`, `launch_retry` (a
    failed launch's retry threw before its worktree or agent start),
    `pushed_branch_record` and `plan_exit_move`. A PR candidate that failed to link reports as
    `pr` with `stage: link`. `accounts` gained `usage_record`, `turn_failure_report`,
    `login_start` and `login_complete`.

    Four of the catches used to go on to a destructive step. A Backlog promote or demote whose
    attachment copy fails while the source file is still on disk now undoes the half-made row
    and rethrows, so the originals are never deleted. A project delete that could not read its
    worktree links used to delete through a live one. It then left `.kangentic` on disk instead,
    until its removal became a walk that takes a link out as a link and never enters an entry it
    cannot identify, so now it removes everything else. An Earlier conversation whose transcript lookup
    threw keeps its row. A local-only commit count that failed on a real HEAD reads as "may
    have changes", not zero.

    A `node_modules` link that will not come out now refuses the removal: `clearWorktreeLinks`
    answers false, and `tryGitRemoval` stops before `git worktree remove --force` and the
    recursive delete, which would otherwise have gone through the live link into the main
    checkout's `node_modules`.
  - `task_move` (a rollback that failed), `exit_message_carry` (an exit message held for a
    restarted agent whose hold or run-detail write threw; tag `stage`: `hold`, `record`), `project_recovery` (tag `pass`: `resource_cleanup`,
    `session_recovery`, `session_reconcile`, `host_connected`, `cold_open`,
    `deferred_board_config`, `pty_host_loss`, `activate_project`, `remote_projects`, `issue_titles`,
    `attachment_heal`), `db_open` and
    `db_migration` (tags `database`, `stage`: `open`, `pragma`, `migrate`, `initialize`), `held_messages`, `session_handlers` (tag `stage`),
    `session_transcript_path` (a write of the agent's reported transcript path to its session row
    that threw; tag `stage`: `status_line`, `session_start_hook`), `accounts`, `agent_list` (a defect in the agent inventory's deferred read of the agents in use; tag `stage`: `in_use_read`), `artifact_detection`, `artifact_link` (a link an agent, a publish or a person added that was lost because the project's database threw; tag `link_source`; a deleted project sends nothing), `artifact_server` (the loopback server that serves local artifacts; tag `stage`: `viewer_file` for one of the viewer's own files missing from the build, with `viewer_file`: `page`, `style`, `script`, and `server_error` for an error on the server once it was up), `artifact_picture` (a picture of an artifact that did not draw, `src/main/artifacts/local/artifact-picture-report.ts`; tags `picture_for`: `card`, `board`, `copy`, `agent`, `picture_outcome`: `failed`, `timed_out`, `empty`, and for `failed` a `picture_reason`: `no_token`, `bad_manifest`, `load_failed`, `no_board`, `unknown`; `error` for Copy image, whose user sees it fail, and `warning` for the rest, so it is fingerprinted by purpose and outcome; a file the viewer has no picture for, a crop outside its board and a version that is gone send nothing), `local_artifacts` (the store and index behind them; tag `stage`: `prompt` for a send whose notes could not be kept as the next version's prompt), `artifact_file_conversion` (a defect in the reader that draws a Word, Excel or PowerPoint file, or in the thread that turns an HEIC into a PNG, which then shows as its card; tag `file_kind`: `docx`, `xlsx`, `pptx`, `heic`; for the picture thread also `thread_outcome`: `timeout`, `crash`, `failed`, and `thread_error`, the class name of the error the thread hit; nothing of the file is sent), `artifact_picture_png` (the same thread failing to encode a picture an agent, a Copy or a pasted design link asked for, which Chromium then encodes on main, at `warning`; tags `stage`: `encode`, `thread_outcome` and `thread_error` as above, `caller`: `agent`, `agent_sized`, `motion_step`, `motion_strip`, `copy`, `link_original`, and `ran_for`, the wait for the encodes ahead of it included; nothing of the picture is sent), `metrics_snapshot` (the 45 s crash-resilience snapshot; tag `stage`: `batch` for a project's write, at `warning` when the database was locked or unavailable and `error` for a defect, and `session` for one session's capture, at `error`), `diff_watch_lost` (a Changes panel file watch that
    failed after it was armed, which Node emits as an `'error'` on the watcher, DESKTOP-58, as
    against the `diff_watch` stage of `git_worktree` below, a watch that could not be opened; tag
    `watch`: `tree`, `git_meta`, `git_logs`, and `rearm`: `held` when the watch armed again,
    `polling` when it could not and a 10 s poll keeps the panel current instead; no path is sent),
    `artifact_tools` (an agent's artifact tool; tag `stage`: `canvas_sheet`, `index_after_save`,
    `save_after_lane_moved`, and `picture_capture` for a picture Chromium failed on every try. That
    one adds `capture_cause`, Chromium's reason as a fixed word: `unknown`, `not_implemented`,
    `frame_gone`, `timeout`, `embedding_token_changed`, `viz_sent_empty_bitmap`,
    `unknown_viz_error`, `surface_not_available`, or `other` for any other text, and goes out at
    `warning`, since the agent is told to ask again and the user sees nothing fail),
    `worktree_removal` (tags `profile`,
    `timed_out`, `holders`, `holder_tree`, `refused`, `platform`, `caller`, `path_class`, `syscall`, `blocked_by` and `reaped`, below), `preload` (our own windows only),
    `pop_out_load` (tags `kind`, `error_code` and `stage`: `open` for a window a user opened,
    `warm` for a hidden warm window whose page did not load, `warm_build` for one that could not
    be built), `dictation` (tag `stage`: `download` and `prepare`
    for an engine that failed to get ready, and `finalize` for a stop the worker did not answer
    within 30 s, reported when the late watch ends and not at the 30 s mark, Sentry DESKTOP-6T,
    below), `owner_turn` (the read of whether an
    agent's move came in a turn the owner started; the move still runs, as the agent's),
    `owner_approval` (the read of the owner's answer to an agent that asked to reset running tasks;
    nothing is reset, and the agent is told to ask again),
    `carried_owner_turn` (a write, carry or take of a turn a restart cut off, kept as a transcript
    position on its session row; the turn end then reads only its own turn, as before),
    `idle_pause_lift` (a workflow that could not be read while deciding whether an open or an
    owner's move lifts an idle pause, and the pause stays held; or the enter rows that run with the
    agent paused after `spawnAgent` declined that lift, which could not run at all),
    `app_nap` (macOS only: the App Nap activity could not be held; tag `stage`: `load` when koffi,
    libobjc or a class did not load, `begin`, `end`, `check` for the self-check after the boot
    settles or a host or retrieval worker self-check request that threw, `holder` for a session
    listener that threw or a tell to the retrieval worker that threw; any stage but `holder` turns the opt-out
    off for the rest of the run, `src/main/platform/app-nap-activity.ts`),
    `stay_awake` (the Stay awake hold, `src/main/platform/stay-awake-main.ts`; tag `stage`:
    `load` (koffi or kernel32's power request calls would not bind on Windows), `start`, `stop`,
    `holder`; after a Windows failure the hold falls back to Electron's `powerSaveBlocker`),
    `idle_browser_sweep` (the sweep that closes unused browser pages,
    `src/main/browser/idle-browser-sweep.ts`; tag `stage`: `close` for one page that could not be
    closed, with its `surface` (`pane` or `lane`), and `pass` for a pass that threw. Both go out as
    a warning, since the page stays open and the next pass, a minute later, tries again),
    `updater_launch_install` (Windows: the installer of a downloaded update could not be started as
    the app opened, `src/main/updater-launch-install.ts`; tag `stage`: `start_installer`. A warning,
    since the app opens as usual and a quit or Restart to update can still install that version),
    `updater_home_unpack` (Linux: a downloaded update could not be unpacked into the home folder,
    `src/main/updater.ts`; tag `stage`: `unpack`, a warning, since the update then goes through the
    package manager, or `announce` when the step after the unpack threw. A full disk is counted and
    shown instead, once however many checks meet it. An unpack a quit cut short is not reported, and
    one that failed for a passing reason only on its third try),
    `updater_home_install` (Linux: the record or the link beside the home folder versions could not be
    saved, or the record could not be read, `src/main/linux-home-install/home-install.ts`; tag
    `stage`: `link_current`, `save_auto_update`, `confirm`, `prune` (a delete that failed too),
    `needs_package`, `select`. All warnings, since the run itself is unaffected and only that one
    change is lost),
    `updater_history` (the Updates page's release list from GitHub could not be read,
    `src/main/updater.ts`; a network failure is expected and skipped. Electron's `net.fetch` gives
    one as a plain `Error` whose whole message is `net::ERR_NAME_NOT_RESOLVED` or the like, with no
    code (Sentry DESKTOP-26), so `isNetworkFailure` reads that message against a list of Chromium's
    connection, DNS, proxy and TLS codes. A code that is not on the list, such as
    `ERR_UNSAFE_PORT` or `ERR_INVALID_URL`, still reports. Also skipped is a 403 or 429,
    GitHub's rate limit on an unauthenticated address, so what reports is any other non-2xx
    answer, `ReleaseHistoryHttpError`, or a body that would not parse. The page shows
    its own notes and a line saying earlier releases could not load).
  - `session_manager` (tag `stage`, `src/main/pty/session-manager-report.ts`): main's side of a
    session, for what used to fail to a log line. The queue: `queue_gate` (a column's agent
    limit is off), `queue_loop`, `queued_spawn` (a queued agent never starts and its card can
    stay Queued) and `queued_command_rebuild`. Listeners: `turn_ended_listener`,
    `turn_ended_held_listener` (a column's turn-end rows and the workflow step check never run
    for that turn) and `session_resumed_listener`. The history tail: `history_attach`,
    `history_locate` (a defect or an errno only: a locator also runs other programs, whose
    failure is theirs), `history_parse` and `earlier_run_totals`. The status and events files:
    `status_parse`, `status_usage_dispatch`, `events_dispatch` and `events_flush`. A consumer
    that throws while the reader hands it an event used to be swallowed with the file-read
    errors, and is now caught on its own. A WSL distro's hook transport: `wsl_hook_append`,
    `wsl_hook_drain`, `wsl_hook_remove`, `wsl_hook_response` and `wsl_mcp_relay`. Those two
    files are bundled into the pty host and the SSH helper as well, so they import no reporter
    and report through a slot main fills (`readers/wsl-transport-report.ts`). An MCP answer
    whose body is lost on a 2xx now ends the agent's call with a JSON-RPC error for its own id.
    The relay used to print nothing there, and the call waited with no reply. And
    `launcher_write`, `hooks_release`, `typed_text_record`, `message_trail_read`,
    `task_tree_probe` (a project's Stop script never runs after an idle pause),
    `screen_prompt_read` (a prompt on an agent's screen could not be looked for, so the keys
    Kangentic types were not held for it),
    `project_close`, `host_lost_exit`, `late_reap_answer`, `late_answer_error` and
    `late_answer_lost` (a late-answer callback threw), and `heartbeat_ping`. The source has
    more stage values than the 25 keys a chokepoint reports in a run, which is the cap doing its
    job: one run never files them all.
  - `pty_host`: a fixed code the host relays as a `handledError` event (`root_pin`, `cli_pin`,
    `orphan_cleanup`, `pty_kill`, `transcript_flush`, `spawn_worker_fallback`, `uncaught`, and,
    added with the stages above, `transcript_open` (a project's database would not open, so its
    sessions' transcript chunks are dropped; a lock is not one, since the chunk is kept and written
    once the lock is gone), `transcript_worker_fallback` (the host's transcript worker died three
    times or never started, so the host's terminal thread writes the transcripts), `root_exit_read`, `orphan_api_load`, `task_tree_probe`,
    `host_memory_census` (a low spell's census scan failed), `process_table_fallback`, `drain_listener` (a phone's stream misses bytes),
    `console_input_write` (a live Windows PTY's console input refused a write, so typed or queued
    input was lost; after a kill or an exit the same error is expected and dropped, Sentry
    DESKTOP-77), and for an SSH
    link, which runs in the host too, `remote_rebind`, `remote_reconcile`, `remote_handler`,
    `remote_frame` and `port_forward_poll`, and on macOS the host's own App Nap activity,
    `app_nap_load`, `app_nap_begin`, `app_nap_end`, `app_nap_check` and `app_nap_holder`, every one
    but the holder's also turning `app_nap_activity` to `failed`). The link's codes skip a drop
    (`isLinkDrop`), and `remote_frame` is relayed only for a frame that passed its checksums and
    still broke the protocol, since a damaged frame is the designed drop path, or for a message in
    parts that broke it (a part out of order or past the 6 MiB cap, a `MessagePartError`). Also a
    heartbeat stall, once per run, fingerprinted `['pty-host', 'heartbeat-stall']`. The stall is
    sent when it ends, not at the 11 s threshold, because DESKTOP-43 could not tell a late answer
    from none. Its `outcome` tag is `answered` (with `answeredAfterMs`), `host_exited`,
    `no_answer` (no answer within the ping's 15 s budget) or `shutdown` (the app quit first).
    A beat whose 11 s threshold timer fired more than 60 s late, four times the ping's budget, is
    voided and sends nothing. The machine slept or main's own loop did not run, so the budget ran
    out with nothing watching the host (the 0.60.0 DESKTOP-43 event fired 15.7 h late). The
    wall-clock lateness decides it, not the wake clock, because a wake's overdue timers can run
    before the `resume` event arrives. A host that stays frozen is still reported by the next
    beat, whose timer fires on time. A beat whose threshold timer fired more than 5 s late
    reports only when the host's watchdog wrote an `event loop held` line during it. A timer that late means main's
    own loop did not run, and the watchdog prints once the host's loop is held 5 s, so a late beat
    with no line measured main, not the host (the 0.62.0 DESKTOP-43 event fired 18.7 s late with
    an empty stderr tail). The check counts every watchdog line the tail was given, so a trim of
    the 8 KB tail cannot hide a new one. It waits about a second after the beat ends, because main
    resumes with its overdue timers, the threshold and the ping's timeout, before it reads the
    line the host wrote during the hold. A quit inside that second decides at once and writes the
    stall to disk as below. An on-time beat with no answer still reports, line or not.
    Nothing sent from the quit path lands. So a `shutdown` stall is written to
    `pty-host-stall-at-quit.json` in the config directory, and the next launch reports it, as
    `abandoned-launches.ts` does. Its `pty_host` context lists the other requests in flight and
    `heldStep`. That is the host watchdog's line when one was written during this stall, and null
    when none was: main's own loop was held, or the watchdog never ran. A held `transcript:open` or
    `transcript:flush` step means the transcript worker's fallback was running, since only then
    does the host's thread open a project database. The 0.72.0 DESKTOP-43 event was held at least 15 s in
    `transcript:open`, from when that thread did. It also carries
    `hostAppNapActivity`, the host's own App Nap state as the host last said it (an `appNapState`
    event on each change), read when the stall was seen, or `unreported` for a host that never
    said and for a stall file a 0.66.0 run wrote. Its
    `utility_process.stderrTail` is the host's stderr, redacted as a crash report's is. A stall
    in which the OS did not run the host at all shows there as the watchdog's
    `[pty-host] process not scheduled for N s` line (see the watchdog paragraph in the retrieval
    worker bullet below). That line is
    never a held line, so it neither sets `heldStep` nor keeps a late beat from being voided.
    An `answered` stall that was the OS is not sent at all. The host wrote a `process not
    scheduled` line during the beat and no held line, `app_focused` is `no`, and the host's state
    and main's `app_nap_activity` are each `held` or `none`. With both `held`, the app held every
    activity it can ask macOS for, and the host still lost its CPU (the 0.67.0 DESKTOP-43 event
    answered after 11.5 s with four such lines and no held step). With either `none`, no agent may
    be working. The activity is held only while one is, so macOS napping an idle app is the design
    (the 0.72.0 DESKTOP-43 event with no live session answered after 13.7 s). A `none` while an
    agent works, here or on an SSH host, is a hold that should have been on, so it still reports, as
    do `failed`, `unreported` and `unsupported`. Whether one works is read from the live sessions
    when the stall is seen (`anyAgentWorking`). A recent wake does not count on its own. A host the
    OS left unrun writes the line when it runs again, so a stall with `since_wake` under 2 minutes
    and no new line still reports. A counted stall is logged as `[pty-host] answered a heartbeat
    after N ms; the OS did not run it...` with a count for the run, and it leaves the once-per-run
    latch alone, so a real stall later still reports. An answered stall whose host said `held` or
    `none` waits out the same second as a late beat before this is decided, because the host's
    watchdog writes its line as the host resumes, on another pipe than the answer. When the rest of
    the rule holds (`stallMayBeOsScheduling`), that read repeats every second until a gap or held
    line arrives, for up to 10 s (`HOST_GAP_LINE_WAIT_MS`). The 0.70.0 DESKTOP-43 event answered
    after 16.4 s and its gap line landed after the one read. The bound stays under the 16 s the next
    beat needs to stall and end, since the settle holds one slot. A quit during it writes the stall
    file as below. `no_answer`,
    `host_exited` and `shutdown` always report.
  - `pty_host` also reports the first host crash of a run, fingerprinted
    `['utility-process-first-crash', service, cause]`, apart from the five-crash latch.
  - `retrieval_worker`: the worker's reply carries the error's class and code, and a sqlite-vec load
    failure and an embeddings init failure each report once. A worker report is fingerprinted
    `['retrieval-worker', code, errorCode or errorName or 'none']`. The worker codes are
    `sqlite_vec_load` and, on macOS, the worker's own App Nap activity (`app_nap_load`,
    `app_nap_begin`, `app_nap_end`, `app_nap_check`), each of which also turns
    `app_nap_activity` to `failed`. A sqlite-vec load failure
    (`sqlite_vec_load`) also carries `load_cause`, the loader's reason as a fixed word (`not_found`,
    `bad_image`, `blocked_by_policy`, `access_denied`, `entry_point` or `other`), and
    `vec_file_exists` (`yes` or `no`). The worker reads both: the cause from SQLite's message
    (`src/main/retrieval/vec-load-cause.ts`), which is the operating system's own words. Neither
    the message nor the path leaves the worker, and main sends a cause outside the six words as
    `other`. Sentry DESKTOP-4Q carried only `SqliteError`. The
    message described the wrong file until the load dropped the extension's suffix
    (`withoutLibrarySuffix`): SQLite retries a failed load with the suffix appended and keeps the
    last error, so every failure read "module could not be found". On Windows, `not_found` with
    `vec_file_exists: yes` usually means a DLL the extension links against is missing. Two more
    came after DESKTOP-4Q on 0.69.0 reported the file itself gone. `vec_dir_exists` (`yes`, `no`)
    says whether the folder the path names was there, the platform package
    (`sqlite-vec-windows-x64`), read by the worker. `first_run_after_update` (`yes`, `no`,
    `unknown`) says whether this run is the first of its version, read in main from the usage
    flags' `lastRunVersion` before `trackUpdateOutcome` overwrites it (`firstRunAfterUpdate` in
    `src/main/analytics/usage.ts`). A first-ever run reads `yes` too, and `unknown` means the flags
    never loaded or the check had not run. A missing folder, or a first run, points at the
    installer. A folder with only the DLL gone on a later run points at something that removed it.
    DESKTOP-4Q on 0.73.1 then said the file and its folder were both gone on the first run after an
    update, and not whether that was one folder or the whole unpacked tree, or a file still on its
    way. So a file missing from a packaged app (its path runs through `app.asar.unpacked`) adds up
    to three more. `unpacked_missing` is how many of the packages `electron-builder.yml` unpacks had no
    folder when the load failed, sqlite-vec's own included, as `0`, `1`, `2-4` or `>=5`
    (`src/main/retrieval/worker/unpacked-packages.ts`). `vec_file_appeared` (`yes`, `no`) is
    whether the file was there 10 s later. The one report waits for that second look, so a quit or a
    worker crash inside the 10 s loses it. When the file did come, the worker loads it into each
    database already open. `vec_late_load` says how that ended: `loaded`, and search by meaning works
    for the rest of the run, or one of the `load_cause` words when a database would not take it. It
    is absent when the file did not come, or when no database was open. Nothing repairs the install. Every other load failure
    reports at once with none of the three.
    A load with `vec_late_load: loaded` goes out as `warning`, with `warning` added to the
    fingerprint: search by meaning worked, and nobody saw the gap. Every other load failure is an
    `error`, one with no database open to take the late file included. Each code reports once per
    level per run, so a load that recovered does not silence a restarted worker's that did not.
    Apart from that word the fingerprint leaves all of these out, so the issue keeps grouping. All but `unpacked_missing`
    are fixed words of the kind Settings > Privacy already discloses ("a fixed failure code").
    `unpacked_missing` is a count, and has a line of its own there.
    `vec_file_exists` says only whether Kangentic's own bundled extension file was at the path
    Kangentic resolved for it. It describes the install, not anything the user made or opened, so
    it is part of that failure code rather than a new data class.
  - `agent_session_id`: a session whose id no capture path found within 30 s of its spawn
    (`SessionIdManager`'s window), reported once its outcome is known, never at the window (Sentry
    DESKTOP-36 reported there and could not tell late from never). An id that arrives later sends
    `AgentSessionIdCapturedLateError` with `captured_after_s` (a seconds bucket, counted to when
    Kangentic noticed the id, so an upper bound: an id the suspend-time scrollback scan finds
    counts at the suspend), `after_prompt_s` (the same buckets from the agent's first prompt
    to the capture, or `none` when no prompt was seen), `after_output_s` (the same buckets from the
    agent's first visible output, the first text after the shell's handoff, to the capture, or
    `none` when the agent showed none) and `captured_by` (the path that finally
    delivered the id: `hook`, `status`, `status_first` for a status line's id taken only as the
    first one (Antigravity's `conversation_id`), `output` for the live PTY stream, `scrollback` for the
    suspend-time scan, `filesystem`, `index` for a host's session index, or `unknown`). Sentry
    DESKTOP-4J, an Antigravity id minutes late, could not say whether the id came from a hook
    that fired late or only from the shutdown summary at a suspend. A late id also sends
    `output_class` and its detail tags (`other_from` and the rest, as for a launch report),
    classified from the session's output read at the 30 s window (`noteSessionIdCaptureWindowPassed`
    posts the read then), or `not_read` when the agent had printed nothing by then. The window, not
    the outcome: by the time a late id arrives the agent has drawn over whatever held it. A shell
    that had not run the typed line by the window is read again a capture window after it does
    (`noteTypedLineRan` arms the read), or at the outcome if that comes first, and that read
    replaces the window's, unless it found no ring (the host restarted since), which keeps the
    window's. `output_read` says which read the report carries: `window`,
    `after_line` or `at_outcome`. `typed_line_s` buckets the time from the spawn to the shell
    running the typed line, on the `after_output_s` edges, or `not_run`. Sentry DESKTOP-4C on
    0.67.0 was a zsh on macOS that ran the line 58 s after the spawn, so the window's read saw the
    shell still loading (`clear_shape: none`, `other_from: unknown`) and never looked at Codex.
    A shell whose handoff clear Kangentic does not recognize never sets the line's time. Its
    report keeps the window's read when its agent showed a sign of its own (its alt screen,
    SessionStart, a hook line, an event of its own, an end signal or an id). A never-captured
    session with no such sign whose line never ran is read again at the outcome instead, however
    it settled. That read replaces the window's unless it found no ring, and the window's class
    rides beside it as `window_output_class`. Sentry
    DESKTOP-36 on 0.69.0 carried only the window's read, taken 30 s in while zsh was still loading,
    and could not say what the shell showed five minutes in. Sentry
    DESKTOP-4C on 0.65.0 was a Codex 0.172.0 with its prompt on the command line that drew output,
    then ran no hook and started no turn for one to five minutes, and could not say what was on
    screen. A startup screen that waits on the user fit every tag. Measured in a preview on Windows
    on 2026-11-30, Codex 0.172.0, started from a board task in a new worktree with the prompt on the
    command line, showed no such screen: its `SessionStart` hook ran 4.4 s after the spawn and its
    prompt hook 0.5 s later, with Kangentic's folder trust and hook trust written ahead of it.
    DESKTOP-4C's event came from macOS under zsh, where no run has been made. Codex 0.172.0's own
    source (`rust-v0.172.0`, `codex-rs/tui`) draws three screens before its first turn that wait for
    a key and hold a command-line prompt: folder trust, which Kangentic's trust entry stops unless the user's own answer is there; hooks
    review, for any hook new or changed since trusted, which Kangentic's hook trust covers for its own
    hooks only; and the model migration notice ("Codex just got an upgrade"), which OpenAI's model list
    raises on any version and nothing Kangentic passes stops. None of them is macOS-only. The Codex
    adapter names each one (`codexNamesStartupScreen`), so a late id held by one reads
    `output_class: startup_screen` with its `startup_screen` word. A late id behind a screen that
    waits on the user and that Kangentic does not try to stop sends nothing, logs a local
    `console.warn` and is counted as `app_error` (`source: agent_session_id`, `reason:
    id_behind_user_screen`, `agent`, `startup_screen`, `platform`) once per agent and screen per run
    (`startupScreenWaitsOnUser`), when no prompt had reached the agent by the window: the wait was
    the user's, not a missed capture. For Codex that is the model migration notice, and hooks review
    when the session's `hook_trust` is `confirmed`. Codex counts the hooks under review through its
    own app server with the spawn's `-c` overrides applied (read at `rust-v0.177.0`), so with
    Kangentic's hook set confirmed trusted, a review that still shows lists the user's or the
    project's own hooks. Sentry DESKTOP-4C on 0.73.1 was that case. Hooks review under any other
    `hook_trust` still reports, because Kangentic's own trust did not take. A folder trust screen
    still reports, because Kangentic writes the trust entry to stop it, so it showing means that
    write failed or the folder holds the user's own answer (`folder_trust` says which). A late id
    with plain output and no input still reports, unless it landed with the session's first prompt
    (below). A never-captured session that is no death at
    start (below) reads the same window: it sends `output_class` and its detail tags. It sends
    nothing behind a screen that waits on the user when no prompt had reached the agent by the
    window and nothing was typed into it either. A key
    typed, or a command Kangentic typed (a typed opening, a column's command), answers the screen
    or loses its prompt into it, so a missing id after one is a real miss and still reports. Sentry
    DESKTOP-36 on 0.66.0 was a board Codex 0.172.0 with its prompt on the command line that drew
    its TUI, ran no hook for one to five minutes, took no key and was suspended, and its report
    said nothing of the screen. The migration notice fits it and is not proven.

    One late capture sends nothing: a session started with no opening prompt
    (`opening_prompt` `none`) whose first prompt came no more than
    30 s before the id, or within 2 s after it. Such an agent may have no conversation, and so no
    id, until someone types, so the capture window is counted from the prompt (Sentry DESKTOP-4C
    was a Codex terminal whose first prompt came minutes in). The id lands first because main
    reads a batch's ids ahead of its events, which is what the 2 s wait is for. A late id that came
    no more than 30 s after the agent's first visible output, or with it, sends nothing either, at
    any `opening_prompt`. An agent that prints nothing has no id to give, and no capture path is
    faster than its first line (Sentry DESKTOP-4W was a Cursor print run silent for a minute whose
    id came with its first stream line). An agent that drew early and gave its id late still
    reports. An id read from the output waits the same 2 s for that output to be noted, since the
    two come from one chunk in either order. The output skip logs a local `console.warn`, and an
    on-time capture does not spend the agent's one late report.

    A late id that landed with the session's first prompt is counted and not reported, at any
    `opening_prompt`. An id landed with the prompt when it came under 1 s after it, or up to 2 s
    before it, since main reads a batch's ids ahead of its events. A session given an opening
    prompt that has not been seen when the id arrives waits the same 2 s for it, unless the id is
    already on time by the output. The agent had no
    id to give before that turn, so its start or its first turn was slow and the capture was not.
    A session that a startup screen Kangentic tries to stop held first, with no prompt through when
    the screen was read, still reports: answering such a screen lets the prompt and the id through
    together, and the cause may be our own trust write failing (`heldByOwnStartupScreen`).
    The count is
    `app_error` (`source: agent_session_id`, `reason: id_with_first_prompt`, `agent`,
    `opening_prompt`, `typed_line_s`, `captured_after_s`, `platform`), once per agent per run,
    logged as a local `console.warn` each time, and it spends no late report. An id that lands a
    second or more after the prompt still reports, except that a session with no opening prompt is
    still judged from its prompt by the 30 s rule above. This reverses an earlier decision. Such an id
    used to report for a session given its prompt at launch, as a wait Codex makes on its own (its
    server start, a required MCP server). Sentry DESKTOP-4J and four DESKTOP-4C events on 0.73.1
    were that shape, and no change to a capture path could have made them faster. The slow start
    is still measured, by the count.

    One shape of it still reports: a session whose screen read shows a startup screen
    (`output_class` `startup_screen`) that is not counted as the user's above, with no prompt seen
    by that read (`heldByOwnStartupScreen`). Answering a folder trust or hooks review screen lets
    the prompt and the id through together, so a count there would hide that Kangentic's own trust
    did not take. None of the five events above had such a screen: each read `output_class` `other`.

    A late id whose window held a pty host scheduling gap sends nothing either. The window runs
    from the spawn, where `noteSessionIdCaptureWindowOpened` takes `hostSchedulingGap.mark()`, to
    the outcome, plus `HOST_STDERR_SETTLE_MS` (1 s), since the host writes its `process not
    scheduled` line only once it runs again. The outcome is the capture for a late id, and the
    removal or the ceiling for an id never captured, which has no capture. Such an id is counted as `app_error` (`source:
    agent_session_id`, `reason: late_id_host_not_scheduled`, `agent`, `platform`) once per agent
    per run, logged as a local `console.warn` each time, and spends no late report. An agent that
    already sent its late report this run sends and logs nothing more for a late id. Every
    `AgentSessionIdCapturedLateError` and `AgentSessionIdNotCapturedError` that is sent carries
    `host_gap` (`yes`, `no`, or `unknown` with no host stderr to read, a host restarted since the
    spawn, or a session on an SSH host). A session on a host takes no mark: its agent runs there,
    and this computer's pty host only relays its id. Sentry DESKTOP-4C on 0.69.0 was a Codex
    0.172.0 under zsh on a Mac in the background (`app_nap_activity=held`) whose shell ran the
    typed line 30 to 60 s in and whose hook gave the id one to five minutes in, on the Mac whose
    pty host wrote 4 to 15 s `process not scheduled` lines (DESKTOP-43). That has a known cost. On a
    Mac hidden for hours a window that long almost always holds one such line, so `yes` says the
    OS stopped running the host at some point in it, not that this held the id, and a real capture
    defect there is counted, not reported. A never-captured id is not routed this way, only
    tagged: a gap delays an id, it does not lose one, because main reads the hook's line once the
    host runs again, and a few seconds of gaps cannot account for five minutes with no id.

    A session removed
    with no id, or still without one five minutes after its spawn (a paused row is never removed),
    sends `AgentSessionIdNotCapturedError` with `settled_by` (`removed`, `ceiling`),
    `session_status` and `agent_ran_for_s`: a seconds bucket from the first sign the agent ran to
    the session's end, `not_run` when it never showed it ran, `running` when the session is still
    up at the ceiling, and `unknown` when the ceiling finds it no longer running with no exit
    recorded. A removed session whose agent ran always gets a bucket. It also sends
    `agent_life_s`: a seconds bucket from the first sign the agent ran to when it ended by
    `agentEndedAt`, which for a shell the sweep retired is its last output, with `not_run`,
    `running` and `unknown` as for `agent_ran_for_s`. When its output was read (below), it adds
    `output_class` (with `other_from` and `clear_shape` for `other`). Only a session the minute
    missed, whose output is read at the outcome (`output_read` `at_outcome`), adds `exit_code` and
    `exit_by` too, as the launch report does. A
    session that was no death at start instead adds `output_class` and its detail tags from the
    window's read (above). An agent that
    exited seconds after it started had no conversation to capture, and one still running had one
    the capture missed (the DESKTOP-36 recurrence on 0.60.0 could not say which). The end is the
    PTY's exit, or the removal when that came first, so the bucket is an upper bound on the
    agent's own life: a shell outlives the CLI it ran, and the agent-absence sweep ends it later.
    Measured in a preview with Codex 0.163.0 under PowerShell: a signed-out Codex opens on its
    sign-in screen in the alt screen 2.7 s after the spawn, which counts as the agent having run,
    fires no hook and writes no session. Quit from that screen, its session was retired 82 s
    later. That is the shape of the DESKTOP-36 recurrence, and it is the user's setup, so it no
    longer reports: a never-captured session sends nothing when its CLI holds no login (`login`
    `signed_out`), its store is not `present`, and no prompt was seen. All three, because a CLI
    can answer "not logged in" and still work, on a key in its environment or a model provider
    of its own. That one takes prompts and writes its store, so its miss still reports, with
    `login` saying what the CLI answered. A late id needs only the first and last: signed out at
    the window and no prompt seen, whatever the store says. The late id already proves the
    conversation came after the window. That the delay is the sign-in is a reading of the event,
    not a measurement: DESKTOP-4C came back on 0.62.0 as a Codex with its prompt on the command
    line, signed out at the window, whose id came by the hook one to five minutes after the spawn,
    and Codex's source writes a conversation's file at its first persist. No signed-out run that
    then signed in has been timed. It costs a CLI that works signed out, sees no prompt and
    captures late its report. Codex's store used to be no help here, because it answered `present`
    whenever a rollout folder for today or yesterday existed, so an earlier run that day said
    nothing about this session. It now answers about this session (below), but a late id does not
    need it. The screen's own text is not what decides it: ConPTY
    draws that screen as cursor moves, which read as one run-on line, so
    `identifyUserSetupFailure`'s whole-line patterns cannot match it.
    Kimi Code answers `login` too, because of DESKTOP-6Z: a 2.12.0 on Kangentic 0.72.0
    whose prompt was typed in and never seen, with `id_store` `absent` and `login` `unknown`. A
    Kimi with no model set refuses its prompt and makes no session, which fits that event but was
    not proven for it. Kimi's prompt event comes from a file found by the id, so a Kimi with no id
    always reads `prompt_seen` `no`, and it answers `signed_out` only when it has no login file and
    no model at all. A never-captured session
    whose agent died at start goes to the launch report instead, as stage `agent_exited` with
    cause `no_conversation`, carrying every tag below, the launch tags every launch report sends,
    and what the launch printed and how it ended (`output_class`, `other_from`, `clear_shape`,
    `exit_code`, `exit_by`). For the ceiling route all four must hold: it settled at the
    ceiling with its PTY exited on its own (`settled_by` `ceiling`, `session_status` `exited`),
    not by a removal and not by a `kill()` that kept its row (`intentionalExit`, such as the
    `cleanup_worktree` action's or a user's stop). The agent-absence sweep's retirement still
    counts: it ends a shell whose agent had already exited, and marks it with `overrideExitCode`
    0. Its agent ran and ended under 60 s later, counted in milliseconds; no prompt was seen;
    and its store is not `present`. Such a run had no conversation to capture. The minute is not
    the gate for reading the output. The output is read for every never-captured session that
    settled at the ceiling with its PTY exited on its own and no prompt seen, whatever the clock
    says. The sweep retires a shell only after two looks a minute apart, and a shell's repaints
    keep its last output moving, so a Codex dead seconds in measured past the minute (DESKTOP-36).
    If that output names a failure (an identified class, `isIdentifiedFailureClass`) and the
    store is not `present`, it goes to the launch report as `agent_exited` / `no_conversation`,
    as an agent under the minute does. Output that names nothing keeps the 60 s rule. An agent
    whose capture report is already spent still has its output read. The under-a-minute case
    still claims its launch report before the read answers. A second route skips the ceiling: an
    exit the capture report's own read sees goes to the launch report too, whatever settled the
    outcome. That is a never-captured session whose settled print reads `other` with
    `other_from` `agent_exited`, read before Kangentic stopped it, with no prompt seen, nothing
    typed into it by a person or by Kangentic, and a store not `present`. A print read after a stop does not count: a stop
    can type the agent's exit sequence, and the shell's prompt then follows it. Its launch report
    carries that print and its `output_read`. DESKTOP-36 on 0.69.0 was a Codex 0.171.0 under PowerShell that drew its alt
    screen and was gone before the 30 s window read, with its row removed minutes later, so the
    ceiling rule never saw it.
    A session whose own records prove it had no conversation takes both routes whoever typed into
    it and however long it ran (`neverHadConversation`). All five must hold: its status records
    prove no turn ran (`status_working` `no`, or `no_records` from a CLI version known to write one
    for every turn, `streamOutput.recordsEveryTurn`: Codex from 0.171.0), `id_store` `absent`, `fs_scan` `empty`, `prompt_seen` `no`, and an `opening_prompt`
    that is not `none`. A session given nothing to do that someone types `/quit` into is no failed
    launch, and sends nothing (below). DESKTOP-36 on 0.74.0
    was a board Codex 0.179.0 under PowerShell 7 with its prompt on the command line. Someone typed
    into it, it ran one to five minutes, and it exited 0 by itself with no rollout and no
    conversation. The keys kept it a missed id. Which screen it left from is not known, and
    `screen_before_exit` is there to name it. Three exits with no turn were measured. A Codex
    0.180.0 left from its composer writes `idle` and then `clear`, and prints a `Session ID:` line
    0.74.0 would have taken as the id, so the event was probably not that one. A Codex 0.179.0
    quit at its first paint, before it had loaded, writes no record, prints no id, runs no hook and
    saves nothing, which is what the event showed. A startup dialog writes its own record and no
    `working`. A Codex that takes its prompt writes `working` (0.171.0, 0.179.0, 0.180.0). The
    other way round, `status_working` `yes` means a turn ran, so no route sends that session to the
    launch report, under the minute or not. `unknown`, and `no_records` from any other CLI or
    version, prove nothing and change nothing. A session Kangentic stopped takes neither route.
    Known gap: the untouched route runs only while the agent's never-captured
    report is unspent this run. Once it is spent, a later such session is dropped before its print
    is read, as it was before this route existed.
    A launch whose shell never ran the typed line goes to the launch report too, as stage
    `never_started` with `judge` `id_ceiling`. It carries every tag below, the launch tags, its
    print's tags and `host_gap`. All of these hold:
    - it settled at the ceiling still running;
    - the line never ran (`typed_line_s` `not_run`);
    - the agent showed no sign of its own: no alt screen, SessionStart, hook line, end signal or
      id, and no event Kangentic did not make (a status line's event is one);
    - the store is not `present`;
    - the print read at the outcome was read before anyone stopped the session, and is `other`
      with either `clear_shape` `none`, or `other_unknown_by` `no_handoff` and `newest_line`
      `question`.

    Such a session never had an agent to give an id. A clear Kangentic does not recognize means a
    line did run, so that session keeps the capture
    report. The question is the exception. A shell stopped at one in its startup files ran nothing,
    and the rows it erased around the question read as `clear_shape` `row_erases`. DESKTOP-36 on
    0.75.0 was that, a workflow's Codex under zsh on Ubuntu, and it was filed as a missed id. A
    print that did hand off stays a capture report, such as the bash launches on Debian (0.73.1)
    that read `ed2` with `other_from` `agent_running`, because there the shell ran the line and
    Codex drew nothing. DESKTOP-36 came back on 0.69.0 as a board
    Codex 0.172.0 under zsh, on the same Mac as DESKTOP-4C. It was in the background for over 30
    minutes and still running at the ceiling, with no handoff clear in five minutes. The only sign
    it ran was `agent_ran_by` `synthetic_event`: the PTY tracker's stand-in Prompt for shell output,
    which zsh's own startup output can produce. For this route a stand-in no longer counts as the
    agent running. Since DESKTOP-4Z on 0.75.0, the sweep and its pause do not count it either. The
    never-started timer still does (`hasAgentRunEvidence`). The one retry counts it only once the
    shell ran the typed line (`launchOwesAgentSign`), so a run whose agent may have had its prompt is
    never started twice.
    Those read it only for an adapter that reports its start (Claude, Droid). Codex does not, so
    none of them would have acted on this launch either way. A launch they own (such an adapter
    with no sign at all) and one whose output named a cause stay theirs. This route never takes
    their one launch report first. It does take the session's one launch report while the shell is
    still running, so a `shell_exit` report for the same shell later sends nothing. Why the line
    never ran is not known: zsh may still have been in its startup files, or those files ate the
    line. `host_gap` says whether the OS stopped running the pty host meanwhile.
    Unlike the route above, this one still runs after the agent's never-captured report is spent
    this run. Every condition but the store and the print is known before the latch check, so a
    session that meets them still has its print read. One whose print rules it out sends nothing,
    as before. Known gap: a removed or stopped row whose line never ran still files as a missed
    id. A person ended it, and whether they gave up is judged elsewhere.
    A terminal nobody used sends nothing either. A never-captured session started with no opening
    prompt (`opening_prompt` `none`), that no prompt reached (`prompt_seen` `no`), and whose store
    reads `absent`, had no conversation, so there was no id to capture. This is DESKTOP-36's
    shape on 0.62.0: a signed-in Codex Command Terminal, still running at the ceiling, with no
    hook line and `id_store` `present`. For Codex that `present` was the day's whole rollout
    folder. The store now answers about this session: `present` only for a rollout whose
    `session_meta` was made at or after the spawn less one second, in the session's cwd, with no
    upper bound on how late, and `absent` for a folder that holds only earlier runs. It is asked
    again when the session settles, not only at the window, because a conversation made after the
    window is no miss of ours. A read that fails reads `unknown`, or `present` when the window's
    read said `present`. Both report, so a stale `absent` is never carried over it. A session where someone typed and the hook was lost has a rollout and
    still reports. A death at start goes to the launch report first. That a Codex makes no
    conversation file until its first turn is Codex's source (a new session's file is created at
    its first persist), not yet a measurement on a signed-in run. Were it written at launch, an
    untouched terminal would read `present`, so this store rule would do nothing there and never
    drop a real miss. The unused-session rule below (`explainedByUnusedSession`) is what drops an
    untouched session whose store reads `present`, and only for an agent that declares it makes its
    conversation at its first prompt. A rollout that is someone else's never counts. That covers a
    rollout whose id another session of this run captured, kept after that session's row is
    gone, and a subagent's rollout, whose parent keeps its own. DESKTOP-36 came back on 0.63.0 as
    the same terminal, removed about 30 s in, reading `present` from the rollout of a Codex
    started 13 s later in the same folder that had already exited. A second Codex whose id
    nobody captured can still read as this session's, which only moves the answer toward
    `present`. The filesystem scan finds a match ambiguous in that same case: the same agent in the
    same folder with a sibling launched within 60 s of this session's span from spawn to launch,
    or one whose typed line has not run yet and could still launch there (up to the 4 minutes such a
    line is waited on, `UNRUN_LINE_CEILING_MS`). What a Codex scan then does with the match is below. A launch is
    when the shell ran the typed line (the session's `agentOutputAt`), or the spawn while that is
    not known. For an agent whose scan can match a session however late it
    was made (Kimi Code's), the match is dropped at any distance in time when the sibling is still
    scanning for its id, or dropped its own match less than 5 minutes after its spawn
    (`folderMatchConflict` in `src/main/pty/lifecycle/session-id-manager.ts`). Codex's scan also
    waits for a first message, but declares that it only matches a session made near its own launch
    (`filesystemMatchWithinSpawnWindow`), so only the 60 s rule applies to a Codex sibling.
    A Codex match found ambiguous was dropped for good, and a dropped Codex went on blocking the
    others, so DESKTOP-36 came back on 0.72.0 as five Codex sessions started in one folder in 69 s
    with no id between them (GitHub #1291). A Codex scan now asks about each rollout before it
    takes it (`mayBeAnotherSessions`) and waits where its match was dropped, until each sibling
    inside that 60 s is ruled out: the rollout's stamp is more than 1 s before the sibling's spawn
    or after its close, the sibling has another id, or nobody ever prompted it. A sibling closed
    with no id still counts. Two prompted sessions started together still get no id from the scan,
    and their `fs_scan` reads `dropped`. A Codex in a WSL distro keeps the final drop, since its
    clock can drift from this computer's. The store check's match is not cut off at the next spawn
    in the folder.
    A session typed into stamps its `session_meta` at its launch, which a slow shell can put 30 to
    60 s after its spawn (GitHub #1261), so a sibling launched inside that span would hide the
    session's own rollout and drop a real miss.
    `hook_seen` plays no part in the rule. That event read `yes` by the window, which is
    unexplained: it ran Codex 0.170.0, which has not been measured. On 0.171.0 a Command Terminal
    with no prompt, closed 32 s in, wrote no rollout at all, at launch or on exit, and its report
    settled at the removal before its PTY exited.
    DESKTOP-36 came back on 0.65.0 through exactly that residual: a Command Terminal Codex 0.169.0
    on zsh, closed about 100 s in with no keystroke on its trail, `id_store` `absent` at the window
    and `present` at the settle, from a rollout nobody in this run had claimed. So a Command
    Terminal nobody typed into, with no opening prompt and no prompt seen, is now explained whatever
    its store says, for an agent that makes its conversation at its first prompt
    (`sessionId.conversationStartsAtFirstPrompt`, which Codex, OpenCode, Antigravity, Kimi and Kilo declare).
    The direct fact is the row's `hasUserInput`: any key or paste sets it, and a resumed
    terminal starts with it. It is never read for an agent that makes its conversation at launch
    (Claude), whose `present` store is a real miss. A terminal someone typed into still reports,
    now with `user_input` `yes`.
    The second 0.65.0 event was a board task, not a terminal: a Codex 0.172.0 on zsh that startup
    recovery started with no prompt, still running at the ceiling, `absent` at the window and
    `present` at the settle, with no keystroke in a terminal on its trail. A board task's command
    typed as keystrokes is the system's and never sets `hasUserInput`, so for a board session the rule
    also needs `hasSystemSubmit` unset. `TerminalSubmit.submitKeystrokes` sets it as it types a
    command (a column's auto_command, a typed opening, a recap), and a paste sets `hasUserInput`
    instead. So a board session nothing was submitted to is explained, and one its column typed
    into still reports, with `system_submit` `yes`. A Command Terminal is still judged on
    `hasUserInput` alone. The `present` read most likely came from a sibling. That start was one
    of five Codex launches in one 0.4 s burst, and the report came exactly at their ceiling. A rollout in
    the same folder made after the spawn whose id no session had captured reads as this session's,
    so a sibling from the burst that missed its id too, whose own report the once-per-agent latch
    hid, or a Codex outside Kangentic, would do it. The scan's ambiguity drop played no part:
    `fs_scan` read `empty`, not `dropped`. The tags carry no folder, so this fits the evidence and is
    not proven.
    DESKTOP-3A came back on 0.65.0 through the same rule's absence: an OpenCode 2.4.3 Command
    Terminal still running at the ceiling, `opening_prompt` `none`, `prompt_seen` `no`, `hook_load`
    `events`, `hook_seen` `no`, `fs_scan` `empty`, `id_store` `unknown`. The plugin loaded and heard
    events, so this was not #953's plugin that never loaded. OpenCode's store check answers
    `unknown` for a CLI in a WSL distro or on a remote server, and for a local database it cannot
    open, so the event most likely came from a distro. Either way the `absent` rule that already
    drops an untouched local OpenCode could not fire, and OpenCode did not declare
    `conversationStartsAtFirstPrompt`. Measured on 2.4.3, untouched for 120 s on Windows and in a
    distro: no session row and no `session.created`, but the plugin heard the startup events, which
    gives exactly `hook_load` `events` with `hook_seen` `no`. The first prompt made the row and the
    event at once. OpenCode 1 was already measured the same way on 1.18.31. So OpenCode now declares
    it for both majors, and an untouched OpenCode terminal sends nothing. The 0.65.0 event predates
    the `user_input` tag, so its `prompt_seen` `no` was the only sign nobody typed. A terminal that
    was typed into still reports.
    DESKTOP-3A came back on 0.68.0 on macOS: an OpenCode 2.4.3 Command Terminal with `user_input`
    `yes`, `hook_load` `events`, `hook_seen` `no`, `fs_scan` `empty`, `id_store` `present`, settled
    at its removal. It was one of about ten OpenCode terminals opened and closed in one project root
    in 13 minutes, keyed into but never prompted, so its plugin heard no root `session.created`.
    OpenCode's store check counted any root row made in the folder after the spawn, a sibling's
    included, and ignored the ids other sessions of this run had captured. It now skips them, as
    Codex's check does. A row this terminal made, or an unclaimed sibling's, still reads `present`
    and reports.
    DESKTOP-56 on 0.66.0 was the same case for Antigravity: an agy 1.5.20 Command Terminal with
    `opening_prompt` `none`, `user_input` `no` and `prompt_seen` `no`, still running at the ceiling.
    agy had no store check then, so its `id_store` read `unknown`. Measured on 1.5.20 in a Command
    Terminal with no opening prompt: untouched for 116 s, agy fired no hook and its status line's
    `conversation_id` stayed empty. The first prompt brought SessionStart, with the id, and the
    status line's id within a second. So Antigravity declares it too, and an untouched agy terminal
    sends nothing.
    DESKTOP-56 came back on 0.74.0 from a board agy 1.6.2 under PowerShell that nobody typed into,
    suspended after one to five minutes with `hook_load` `setup` and no hook line. `id_store` and
    `login` read `unknown` and the screen had no name, so the report could not say whether agy
    stopped at its sign-in screen, at folder trust, or in a session whose hooks were lost. The
    adapter now answers all three from what 1.6.3 was recorded doing
    ([Antigravity](../integrations/agents/antigravity.md#startup-login-and-storage-on-163)).
    A sign-in screen is the user's wait, so a session behind one is counted and sends nothing.
    What held that session is not known: on 1.6.3 the hooks of a board start fired, with one
    session in the folder and with two.
    Filtering the rollouts by their `session_meta.source` was weighed and not shipped. Codex writes
    `cli`, `vscode` (the serde default), `exec`, `mcp`, and object forms for custom, internal and
    subagent sources (`SessionSource`, codex-rs `protocol.rs`). Measured on one machine's
    `~/.codex/sessions`: the TUI wrote `cli`, `codex exec` wrote `exec`, and one TUI rollout
    (`originator` `codex-tui`, 0.163.0) wrote `vscode`. A board column set to run non-interactively
    starts `codex exec` as a real agent session, so `exec` can be the session's own rollout, and a
    TUI can write `vscode`: skipping either could hide a session's own conversation and drop a real
    miss. Kangentic's headless Codex runs pass `--ephemeral` and write no rollout.
    The DESKTOP-36 events after the signed-out drop were one install's Codex 0.163.0 that ran
    with a command-line prompt, exited seconds in and wrote no rollout, on three days. As a
    missed id it hid among the real misses, and dropping it would lose the only sign that a
    launch dies at start. It is the session's one launch report, so a CLI that already named its
    startup failure sends nothing more, the launch report's key keeps it to one per agent per
    attempt each run (a retry that also dies at start sends its own), and it spends no capture
    report. Known gap: once an agent has spent both kinds this run,
    the window holds none of its sessions, so a later death at start sends nothing. Any other
    session with a login that misses its id stays in this report. Each kind reports once per
    agent per run, as its own issue. Both carry
    `agent_cli_version`, `start_path`, `shell`, `opening_prompt` (`command_line`, `typed`, `none`,
    or `unknown` where the spawn did not say), `create_chat` (how a fresh start got the id before
    launch: `ok`, or the CLI's miss, `failed`, `timeout` or `no_id`, from the adapter's
    `createSessionId`; `aborted` when the spawn stopped waiting for it; `not_asked` for a CLI that
    takes Kangentic's id, one that cannot create one, a run that reports its own, an agent started during a worktree's setup script, and a resume;
    `unknown` where the spawn did not say), `agent_started` and `first_output`
    (`yes`, `no`, at the window), `hook_seen` (`yes`, `no`: whether the agent's own hooks wrote a
    line to the session's events file that main read, as of the outcome. It was read at the window
    until DESKTOP-4C on 0.73.1, so a hook that spoke after 30 s read as one that never did. It no
    longer counts PTY output or the engine's watchdog standing in for an event, which set it for
    DESKTOP-4J), `status_working` and `screen_before_exit` (sent for a never-captured id only, both
    read off the status records the agent writes to its own terminal, for a CLI that writes them:
    Codex from 0.171.0, and Goose. `status_working` is `yes` once a record said a turn was running,
    `no` when records came and none did, a startup dialog's included, `no_records` when none came, and `unknown` for an agent
    that writes none or a host whose helper predates the field. `screen_before_exit` is the newest
    screen a record named: `idle`, `working`, `blocked`, `done` or `error`, a startup dialog as
    `trust_prompt`, `hooks_review` or `startup_dialog`, or `unknown`. The `clear` an agent writes
    as it exits is not one), `hook_finding` (`trusted_never_spoke`, sent only when it holds: `hook_trust` is
    `confirmed`, `hook_seen` is `no`, `hook_load` is not `events`, and the session had a
    conversation, so its id came late or `id_store` is `present`. Such a session's activity rests
    on the silence timer. Why the hooks said nothing is not known), `prompt_seen` (`yes`, `no`: whether the agent's own Prompt event
    arrived, read when the outcome is known, so a prompt typed after the window counts; with no
    opening prompt and none seen, the agent may never have made a conversation to resume; PTY
    output standing in for a prompt, which the tracker pushes for a session's first frame, does
    not count, and used to), `user_input` (`yes`, `no`: whether anyone typed into the
    session or anything was pasted, Kangentic's own paste included, the fact an untouched session is
    judged on, DESKTOP-36), `system_submit`
    (`yes`, `no`: whether Kangentic typed a command into it as keystrokes, the fact an untouched
    board session is judged on beside `user_input`. Text of more than one line or over 1,000
    characters is pasted unless it is a slash command, so such an opening prompt
    reads `user_input` `yes` and `system_submit` `no`), `agent_ran_by`
    (which sign first said the agent ran: `alt_screen`, `hook`, `session_id`, `synthetic_event`
    for an event Kangentic made with no hook behind it, the PTY tracker's stand-in for any shell
    output and a history parser's hint among them, which an adapter that reports its start sends only
    once its shell ran the typed line, `unknown` for a run whose sign was not recorded, or `not_run`; a cmd error line
    that ran nothing reads `synthetic_event`, which is how DESKTOP-4Z read as an agent that ran;
    a launch whose agent showed no sign of its own (`synthetic_event` or `not_run`) and whose line
    never ran no longer stays in this report when it is still running at the ceiling, and goes to
    the launch report as `id_ceiling`),
    `typed_line_s` (above), `fs_scan` (what the filesystem pathway did: `none`, `pending`,
    `found`, `empty`, `dropped` for a match another session could own, one a Codex scan still
    waits on included, `failed`), `id_store`
    (`present`, `absent`, `unknown`: whether the agent's own store holds this session, from the
    adapter's `sessionId.storeEvidence`: for Codex a rollout in the UTC yesterday, today or tomorrow folder
    made since the spawn in the session's cwd, whose id no other session of this run captured and
    that is no subagent's, for OpenCode a `session` or `session_v2` row
    of `opencode.db` made since the spawn in the session's cwd, which until DESKTOP-3A was only
    whether the file existed, and for Kimi a `session_index.jsonl` session of the session's cwd
    whose folder was made since the spawn and whose id no other session of this run captured,
    which until DESKTOP-6Z it did not answer at all. For Antigravity it is a conversation file made
    since the spawn, unclaimed, that agy's folder map ties to the session's cwd. It reads `absent`
    when none was made and `unknown` when a new one has no folder yet), `node_on_path` (`yes`, `login_shell`, `no`,
    `unknown`: where a bare `node` came from for the session's hooks, the same answer the launch
    reports send, below. A session stamped at its spawn answers with that stamp; one with none, or
    one stamped `unknown`, falls back to a lookup on main's PATH at the window. A session in a WSL distro or on a host, a
    failed lookup and one past 2 s read `unknown`. A node installed after Kangentic started reads
    `no` and may still run the hooks, so `no` is a hint), `hook_trust` (the launch reports' word
    for whether the spawn passed hooks its CLI confirmed it trusts, below, sent only by an agent that
    says; DESKTOP-4C on 0.72.0 stopped at Codex's "Hooks need review" with `captured_by=hook` and
    could not say whose hooks the screen listed), `folder_trust` (the launch reports' word for what
    came of the folder's trust entry, below, sent only by an agent that says), `plugin_major` (`1`,
    `2`, `none`, `other`: which major's activity plugin the spawn's command wired, from the adapter's
    `takeSpawnPluginMajor` at the spawn, sent only by an agent whose majors take different plugins,
    OpenCode today. `none` is a remote server or a spawn with no events pipeline. DESKTOP-3A on 0.73.1
    could not say whether an OpenCode 2 ran OpenCode 1's wiring; beside `agent_cli_version` this says
    it) and `login` (`signed_in`, `signed_out`, `unknown`: whether the CLI holds a
    login, from the adapter's `sessionId.loginEvidence`, asked at the window about the home the
    session ran in, its account's folder or the agent's own. Codex reads `auth.json` there and
    runs `codex login status` only when there is none. Antigravity runs `agy login --status` when
    its `--help` lists `login`, and reads `signed_out` only on agy's own sentence. The command
    prints the account's email, which is never logged or sent. Kimi Code reads its home folder, in
    a distro too, for a login file or a default model, and `KIMI_MODEL_NAME` for a CLI on this
    computer, and sends the name of none. A model list with no default reads `unknown`. Every other
    agent, a Codex or Antigravity in a distro, any CLI on a host, a session whose account is no
    longer known, and a check that gave no answer within 25 s read `unknown`), and `hook_load` (`events`, `setup`, `none`, `replaced`, `unknown`: whether the
    agent's hook layer loaded in this session, from the adapter's `sessionId.hookLoadEvidence`,
    asked at the window and again when the outcome is known, each read told which it is (`phase`). The outcome's answer wins, so a layer
    that loaded after the window counts, and the window's answer stands in when the outcome's is
    `unknown`, as for a removed session whose folder is already gone. Antigravity reads its own
    wiring (`readAgyHookLoadEvidence`): `events` for a line in the events file, `setup` for a
    `.agents/hooks.json` whose Kangentic entry reaches this session's events file (through
    `env:KANGENTIC_EVENTS_PATH`, as every local spawn now writes it, or by the session's own path)
    and no line, `none` for a folder with no Kangentic entry, and `replaced` for an entry an earlier
    build wrote that names another session's file by path. agy re-reads the file on every event
    (measured on 1.5.19), so such an entry took over an earlier session's hooks. Its outcome read counts only a line, because teardown or a sibling can rewrite the
    file by then, and a host, a WSL session, a gone session folder and a file that does not parse read
    `unknown` (DESKTOP-4J on 0.65.0 read `unknown` for want of a check). Codex's hooks are command
    line arguments and leave no file, so it reads what they run and write
    (`readCodexHookLoadEvidence`): `events` for a line in the events file, `setup` for no line with
    the bridge copy the hooks run (`.kangentic/codex-event-bridge.cjs`) in the session's folder,
    and `none` for no line and no copy. With no line, its outcome read, a WSL session, a gone
    session folder and a failed read read `unknown`, and a host or a session with no events file
    always does. Beside `hook_seen=no`, `events` says a
    hook wrote a line that main never read. OpenCode reads
    the marker its plugin writes beside the events file when it is set up (`opencode-plugin.json`,
    two timestamps): `setup` for a plugin that loaded and heard no event, `events` for one that
    heard one, `none` for no marker or one an earlier run of the folder left (1 s slack, 30 s for a
    CLI in a WSL distro, whose clock can trail). A host over SSH, remote mode, an unreadable marker,
    a session folder that is gone, every other agent and a check past 2 s read `unknown`.
    With `hook_seen=no` it tells a plugin that never ran from one that ran and heard nothing,
    which DESKTOP-3A's OpenCode 2 events could not). Every
    value is fixed; no path or id leaves. One `prompt_seen` source has been
    confirmed in a real run: OpenCode 1's plugin writes `prompt` on `chat.message` (1.18.31,
    Windows), and OpenCode 2's on `session.execution.started` (2.4.3, Windows and a WSL distro).
    Cursor's `beforeSubmitPrompt` hook was written from its docs. DESKTOP-4C's
    `yes` for Codex does not confirm its `UserPromptSubmit` hook either: it was sent before PTY
    output stopped counting, and that run's first frame alone would have set it. Until a run
    confirms an agent's source, its `no` alone is not grounds to stop a report. The signed-out rule above reads
    it only beside the CLI's own answer that it holds no login and a store that is not there.
    The on-time rule needs no such proof, since it acts only on a prompt event that did arrive.
  - `agent_accounts` is a `subsystem` tag, not a chokepoint source: a named account problem from
    `reportAccountProblem` (`src/main/accounts/account-report.ts`), sent as `Agent account problem:
    <problem> (<agent>)` with the tags `subsystem`, `account_problem` and `agent`, fingerprinted
    `['agent-accounts', problem, agent]`. A usage or identity problem and entries kept aside go out as
    `warning`, the rest as `error`. A `spawn-account-unresolved` with every row signed out or without
    a plan (`reason: all-signed-out`) is a `warning` too, with that reason and `warning` added to its
    fingerprint. Its facts count the agent's rows by status, because Sentry DESKTOP-8D could not say
    which state left nothing to run. The problems, their facts (a context, never a tag) and
    what is never sent are in [Agent accounts](../integrations/accounts.md#what-is-reported). It
    reports once per problem, agent and fixed `reason` per run, so a usage read's `cache-stale`
    cannot spend the report a later `run-failed` needs. A `usage-read-empty` whose CLI run failed
    carries three more tags, because Sentry DESKTOP-4E was one failed `claude -p /usage` with
    nothing to say why: `run_failure` (`timeout`, `signal`, `exit_code`, `spawn_error`,
    `host_unavailable` for a pty host that gave no answer, `other`, or `unknown` when the adapter
    did not say, read from the run's rejection by `execRunFailureOf`), `run_exit` (the exit code
    from 0 to 255, else `other`, only with `exit_code`) and `agent_cli_version`. On Windows the
    CLI runs through cmd, so a missing CLI reads `exit_code`, and the version reading `unknown`
    is what tells it. The caught error goes as its class and errno in the `cause` context. A
    failed run is sent from the second read in a row that fails for one account: one failed run
    during a network drop is not a defect. A CLI too old for a flag the read passes is not run: the
    read is counted once per streak as `app_error` (`reason: cli_too_old`) and never reported.
    DESKTOP-4E on 0.74.0 was a Claude Code 2.1.138, whose `--safe-mode` came in 2.1.169, and no
    release of ours could have fixed it.
    A `timeout` adds `host_gap` (`yes`, `no`, `unknown`): whether the pty host, which runs the CLI
    on its spawn worker, wrote a `process not scheduled` line during the run. It is read
    `HOST_STDERR_SETTLE_MS` after the timeout, since on a hidden Mac the watchdog is held too and
    its line lands as the host runs again. `unknown` is no host stderr (the in-process fallback) or
    a host that restarted during the run. When every failed run in the streak timed out with
    `host_gap: yes`, the streak is counted once as `app_error` (`source: agent_accounts`, `reason:
    run_timed_out_host_not_scheduled`) and never reported. DESKTOP-4E came back on 0.67.0 as two
    such runs 15 minutes apart on a Mac with no window focused and no agent working, so no App Nap
    activity was held, and a run that takes about 1.2 s passed its 30 s timeout twice. Through
    0.69.0 the watchdog wrote at most one such line a minute, so a run that started within a
    minute of an earlier line could miss its gap and still report, with `host_gap: no`. It now
    writes one for every late check.
    An `identity-read-failed` whose sign-in run failed carries the same tags, `host_gap` and its
    count included, and the same `cause` context. It also waits for a second failed run in a row, counted apart from usage
    reads, because Sentry DESKTOP-60 was one `claude auth status` that timed out on a host out of
    memory. An `unreadable` sign-in answer is sent on the first read, since its run exited 0. It
    carries `agent_cli_version`, `output_shape` and `output_length`, the words a pull request read's
    `SyntaxError` sends (`src/main/shared/cli-output-shape.ts`), with one more shape,
    `json_without_answer`: JSON that parsed and has no `loggedIn`. DESKTOP-60 came back on 0.74.0 as
    such an answer and could not say which it was. The answer holds an email, so none of it is sent.
    A `cache-stale` read waits for a second in a row the same way, counted apart from failed runs.
    Its run exited 0 and its own usage fetch refreshed nothing, which a network drop, a refused fetch
    and a sign-in that needs renewing all look like. DESKTOP-4E's one on 0.62.0 was a first read, and
    its cause is not known. It carries `cache_age` (`under_1h`, `1h_to_1d`, `over_1d`, or `unknown`)
    and `agent_cli_version`, so a cache that never refreshes reads apart from one that missed a pass,
    and `plan_check`, what the plan check after the read did (`answered_ok`, `refused`, `no_answer`,
    `failed`, `pending`, `skipped_recent`, `skipped_marked`). On 0.72.0 DESKTOP-4E's stale reports
    could not say whether their check had just found the plan ran out. A streak whose check marked
    the account refused is now counted once (`reason: cache_stale_plan_refused`) and never reported.
    A `no-cache` read, sent only for an account that had a reading, carries `agent_cli_version` and
    `reading_source`: `idle` when an idle read once found a cache in the home, `live` when every
    stored reading came from a running session's report, `unknown` for a row that held a reading
    before the account's `usage_source` column and has had no idle reading since (live reports do
    not set it). DESKTOP-4E's 0.73.1 event was a
    `no-cache` report with no tags, which could not tell a lost cache from a home where no idle read
    had found one. Both stay reported: on Claude Code 2.1.352 the first `claude -p /usage` run in a
    freshly signed-in subscription home wrote the cache, so a run that worked and left none is a
    fault either way.
    A `no-windows` read carries `agent_cli_version` too. DESKTOP-4E's 0.61.0 event was one with
    no version, and a plan whose windows are all null looked the same as a Claude Code release
    that renamed them. The renamed case now has its own problem: a Claude cache whose
    `utilization` names none of the known windows is `usage-read-unreadable`, with its keys, and
    so is one whose `utilization` is missing or not a record, with the cache's keys.
  - `preload_callback` (tag `method`, such as `config.onChanged`): a renderer callback that threw
    when the preload called it on a push. That throw is an error of the preload's isolated world,
    which the renderer's SDK cannot see: measured in Electron 45, the main world's `error` and
    `unhandledrejection` listeners heard nothing and the preload's own listener got `Script error.`
    with no stack. `guardPushCallbacks` (`src/preload/push-callback-guard.ts`) wraps every `on*`
    method's callback once, before the API is exposed, so the throw stops there and the channel's
    other listeners still run. It sends main a crash record, and
    `src/main/diagnostics/push-callback-report.ts` reports it for our own windows. The context
    bridge rethrows the callback's error as a plain `Error` with only the preload's frames, so
    these are fingerprinted `['preload-callback', method]`: the frames cannot split them. The
    message stays in the local record only.
  - `renderer` (tags `area`, `op`): `reportRendererFailure` (`src/renderer/utils/renderer-failure.ts`)
    for the board load, a card that opens nothing, terminal replay and frame hold, session sync in
    a packaged build, the project list, pop-out boot, the Monitor's task bundle and the WebGL
    fallback. It is fingerprinted `['renderer', area, op, name]`, the rule's second exception to
    stack grouping: a renderer catch often holds an IPC rejection only the renderer sees (no handler
    registered, a clone failure), whose frames are Electron's `ipcRenderer` internals in every area. It is latched
    per key under HMR, and has no Sentry import: `error-reporting.ts` registers its sink at init.
    The WebGL fallback's `webgl` context holds the failure kind (a word), the context-loss count (a
    number), and `featureStatus` (a word): Chromium's `getGPUFeatureStatus().webgl` as main read it,
    `pending` when the GPU process had not reported in time, or `unknown` before the status is
    read. A machine where Chromium reports WebGL off never files it (DESKTOP-32,
    [GPU process failures](../platforms/gpu-failures.md)). The same feature-status class already
    ships in the GPU process report's `featureStatusOnReport`.

    The stores report their own work as `area` and `op`: `board` (`move`, `reorder`, `complete`,
    `unarchive`, `archived_delete`, `archived_bulk_delete`, `bulk_unarchive`, `archived_refresh`,
    `shortcuts`), `task_detail` (`view_state_parse`), `projects` (`open_missing_row`,
    `open_not_found_listed`), `workflows` (`action`, `agent_open`, `agent_resume`, `agent_pause`,
    `create`, `home_summaries`), `config` (`seen_update_version`,
    `seen_installed_version`, `app_version`, `auto_update`), `updater` (`load_status`, `load_history`, `check`, `install`,
    `cancel_install`, `online_check`, `open_release_link`, `copy_install_command`), `monitor` (`subscribe`, `snapshot`), `knowledge_graph` (`snapshot`, `scope_snapshot`),
    `backlog` (`load`), `session_sync` (`reconcile_after_refused_suspend`) and
    `command_terminal` (`project_cleanup`). Each is a `try` that runs renderer code after an IPC
    call answered: a list apply, a `JSON.parse`, a store listener. A `try` that holds only the
    IPC call reports nothing from the renderer, because main's wrap already reported or refused
    its rejection and `reportRendererFailure` drops it. The two `projects` operations send a new
    `Error` with no `cause`, never the rejection, whose text holds the folder's path.

    Components and hooks report the same way: `browser` (`inspect`, `send_to_agent`,
    `annotations_save`, `annotations_load`, `stroke_end`), `board_manager` (`save`, `reorder`,
    `profiles`), `command_terminal` (`spawn`, `branch_switch`, `resume_in_place`,
    `start_after_refused_resume`, `stop`), `task_detail` (`toggle_session`, `archive`,
    `send_to_backlog`, `move`), `new_task` (`create`), `changes` (`pixel_diff_worker`,
    `pixel_diff_compare`), `conversation` (`live_poll`), `description` (`paste_markdown`),
    `markdown` (`pipeline_load`, `code_colorize`, `image_load`), `language` (`suggestion`),
    `knowledge_graph` (`scene_build`), `icon_picker` (`catalog_load`), `settings` (`write`) and
    `artifacts` (below).
    Two hooks: `projects` / `switch_load` (a project opens with none of its windows restored)
    and `terminal` / `frame_hold_answer`.
    The Artifacts viewer is a page in a webview with no Sentry, so `ArtifactViewerFrame` reports for
    it as `artifacts`: `viewer_bad_manifest`, `viewer_load_failed` and `viewer_no_token` (the
    viewer's own reason for the error it shows), `viewer_script_missing` (the page loaded without
    its script), `viewer_show` (the viewer threw), `viewer_page_load` (the page did not load, with
    Chromium's `error_code` in a `viewer_page` context), `viewer_event` (one event from the viewer
    that failed) and `viewer_events_lost` (three polls in a row failed with the viewer still
    there). The viewer's detail line can quote the artifact, so it is never passed on. A version
    deleted or replaced under an open view (`not_found`), a show a newer one overtook, and a view
    that closed or reloaded send nothing.
    The pixel diff runs in a web worker, which cannot report: a failed comparison relays the
    error's class name alone, and the client reports it under that name. A Knowledge Graph scene
    that cannot get a WebGL context throws `WebglRendererUnavailableError` and reports nothing,
    since that is the machine and not a defect.

    Three classes never report from the renderer. An `AbortError`. A `RefusalError` the renderer
    raised itself, such as a Command Terminal start whose project closed under it. And the
    renderer's own network (`Failed to fetch`, `NetworkError`, `Load failed`). A lazy chunk that
    did not load opens with the same words (`Failed to fetch dynamically imported module`) and
    does report: the app's chunks are files in its own package, so a missing one is a broken
    build or install.

  Settings > Privacy names this data: an error's type, a fixed failure code and, for an interface
  crash, the names of the components it was in. It also names the relay dial id, the one value
  here that another system keeps too: the relay logs it for about a week, so for that long an
  event can be matched to the relay's record of that connection. It carries no slot, key or
  content. And it names the run-state tags, in their own line: how long the app had been
  running, how recently the computer woke, whether its window was showing and focused, how long
  since it was last focused, whether the processor was being slowed, and on a Mac whether the App
  Nap opt-out was held (`held`, `none`, `unsupported` or `failed`) and how hot the computer ran
  (`thermal_state`: `nominal`, `fair`, `serious`, `critical` or `unknown`), each as a fixed range
  or word.
  Those rode one reporter's events before
  (`browser_driver`); on every event they are a class of their own, so they are listed. The same
  line names `window_kind`, which window an event came from: it describes the app and not the
  failure, as the run-state tags do. What a failed step adds about itself (`exit_code`,
  `exit_signal`, `timed_out`, `cause_name`, `cause_errno`, `ran_for`, `attempts`, `caller`) is
  part of the fixed failure code the list already names. A failed automation's
  `automation_trigger` and the `paste_*` facts have a line of their own.
- **Grouping a defect reached through a dispatcher.** The dispatcher frames (the IPC wrap,
  `runHandler`, the `registerTool` proxy, `capability-router`'s dispatch) are the same for every
  handler, so they cannot split an issue and stay in the stack. If one ever groups unrelated
  handlers together, the server-side stack trace rule (Project Settings > Issue Grouping > Stack
  Trace Rules) is `stack.abs_path:**/ipc-handler-report.ts v-group -group`: `-group` takes the
  dispatcher's frame out of grouping and `v-group` takes every frame below it, its callers in
  Electron's IPC plumbing, so only the handler's own frames above it group. The same line with
  another dispatcher's file covers the rest. It is not set today.
- **Handled errors are forwarded too** (`reportHandledError`; the renderer counterpart,
  `reportHandledRendererError`, serves the monaco funnel above): the deliberate catch sites that
  otherwise emit only a sanitized count - updater structural failures (`source: updater`,
  fingerprinted `['updater', name, code]` when the error has a code, else grouped by stack), PTY
  spawn failures (`source: pty_spawn`), an agent history view Kangentic did not recognize
  (`source: history_view`, tags `agent`, `agent_cli_version` (the vetted `cliVersionTag`) and
  `place` (`local`, `wsl`, `ssh`), fingerprinted `['history-view', agent]`, a `warning`), a failed read of
  the global database (`source: global_db_read`, tags `operation` and `database: global`), a Kangentic utility worker that has crashed past its restart cap
  (`source: utility_process`, with `service`, `exitCode`, `crashCount`, and `cause`, for a
  retrieval ready timeout `spawned` and `ready_timer_late`, and for a retrieval request timeout
  `request_timer_late`, fingerprinted
  `['utility-process-latched', service, cause]`, its stderr tail run through `redactEventText`; an embed
  worker that could not load a native module, `ERR_DLOPEN_FAILED`, is reported once a run in its place with
  `code: ERR_DLOPEN_FAILED`, fingerprinted `['handled-env', 'utility-process-load-failed', service, 'ERR_DLOPEN_FAILED']`,
  with the same redacted stderr tail), and a GPU health
  escalation reported on the next launch (`source: gpu_process`, with `reason`, `exitCode`, and
  `crashCount` - see the GPU health bullet below), a failed agent launch (`source: agent_launch`,
  see "Every failed launch that is reported has one report" below), a task leftover reap or a
  leftover-list Stop that
  failed (`source: task_reap`, with `stage` (`reap` or `stop`) and `code` (`reader_load`,
  `empty_scan`, `process_list`, `window_list`, `connection_list`, `reap_error`, `host_timeout`,
  `host_exited`, `host_error`, `wsl_error`), once per stage and code per launch; the message is
  fixed, and only a `reader_load` event carries text, the path-stripped load error in a
  `task_reap` context, since any other failure's text can come from a process scan. The report
  is fingerprinted `['task-reap', stage, code]`. A reap goes out as a `warning`, since it is
  background cleanup, and a Stop as an `error`, since its row shows `failed`. The three
  host codes are main's request to the pty host failing with no result. `host_timeout`: a running
  host did not answer within the budget, which starts when the request's batch starts running in
  the host, not when main sent it. `host_exited`: the host exited before it answered, or was still
  down when the budget ran out. `host_error`: any other rejection. A failure in
  a scan pass also carries a `pass` tag. `first`: nothing was signalled yet. `second`: the
  graceful kills went out. `last`: the survivor check after the force pass, which ran, possibly with no target.
  `reader_load`, the three host codes, `wsl_error`, and a `reap_error` from the home-directory
  lookup (which runs before any scan), carry no `pass` tag. A `window_list` failure also carries a
  `cause` tag saying how `lsappinfo`'s last attempt failed. `spawn_error`: it never started, or the
  spawn worker lost the run. `exit_code`: it exited non-zero. `signal`: something other than the
  timeout killed it. `timeout`: it ran past its timeout. A reap that ran out of time in pass
  `first` runs once more as a new host request with its own budget, whatever the gap, since
  nothing was signalled, and reports that run's outcome instead. A failure of that retry carries
  `retried: yes`. A retry from a late answer leaves out a task that has a live or starting session
  again, and with none left the failure settles as below. Any other failure that ran out of time (a
  retry that ran out of time too, a later pass, a Stop, a `host_timeout`, whose reap still runs in
  the host) asks whether the pty host's watchdog said the OS did not run the host since the
  request went out (`settledHostGapSince`, read again after `HOST_STDERR_SETTLE_MS`). When it did,
  the failure is counted in usage analytics (`app_error`, `reason:
  reap_tool_timeout_host_not_scheduled`) and not reported, and it spends no report, so a later
  failure with no gap in the same run still reports. When the watchdog said nothing, the report
  carries `host_gap` (`no` or `unknown`). Sentry DESKTOP-71 on 0.69.0 was a Command Terminal's
  reap on a Mac in the background, whose `lsappinfo` ran out of time twice. On 0.70.0 it came back
  with the app in front and `host_gap: no`, which the retry did not cover then. Nothing else reaps
  a Command Terminal's tag, so its reaper also runs a reap that did not finish once more a minute
  later. Every report carries `caller`, who reaped (`TaskReapCaller`): `done_move`, `task_cleanup`,
  `mcp_delete`, `project_delete`, `startup_sweep`, `command_terminal`, `lost_command_terminal`, or
  `leftover_list` for a Stop. A caller that reaps again later (the Command Terminal reaper, and the
  lost-terminal reap after a pty host crash) holds its first reap's reports until the later reap
  settles them (`TaskReapReportHold`): it sends them once, with `later_reap: failed`, when the later
  reap fails too, and counts them in usage analytics (`app_error`, `reason`
  `reap_failed_later_reap_done` or `reap_failed_later_reap_skipped`, once per stage, code and
  outcome per run) when the later reap finishes, or never runs because a terminal runs under the
  tag again or the reaper was disposed. A quit drops what is held. Holding spends no key. Sentry
  DESKTOP-71 on 0.72.0 was a Command Terminal reap reported at its inline retry, before the later
  reap that may have finished the job.
  `pass`, `cause`, `host_gap`, `retried`, `caller` and `later_reap` stay out of the message and the
  once-per-launch key, so none of them splits the issue. A Stop
  that refused a process, such as Kangentic's own tree or a held PTY, is not reported. Neither is
  one that found the process still running after the force kill), an orphan sweep at project open
  that refused to clear most of a folder (`source: orphan_sweep_refused`, `pruneDirectory` in
  `src/main/transition-engine/resource-cleanup.ts`, with `folder` (`worktree`, `session`, `task`),
  fingerprinted `['orphan-sweep-refused', folder]`, a `warning`, once per folder kind per run, because a refusal
  repeats at every open until the folder changes. Its `orphan_sweep` context holds the two counts,
  `orphans` and `directories`, and two buckets that separate a wrong database that passed the
  ownership check from leftovers of the right one, which Sentry DESKTOP-50 could not:
  `newest_orphan_age` (`<1h`, `1-24h`, `1-7d`, `7-30d`, `>30d`) and `tasks` (`0`, `1-4`, `5-19`,
  `20-99`, `>=100`, how many tasks the database holds, archived ones included). A refused worktree
  sweep adds ten more, listed under [What a refused worktree sweep counts](#what-a-refused-worktree-sweep-counts).
  No folder name, path or task id is sent), and a guarded synchronous write that could not
  reach disk (`src/main/config/write-failure-notice.ts`, one report per failing `source` tag per
  outage: `config`, `config_dirs`, `config_project_override`, `browser_url`, the
  three `mobile_bridge_*` stores, `asana_credential`, `jira_credential`, `linear_credential`, `trello_credential`, `gitlab_credential`, `bitbucket_credential`, plus `errno` and `syscall` tags when the
  error carries them; `config_dirs` is the one source that is a directory creation rather than a
  write (`ensureDirs()` at config load), and it also carries `config_dir` (`config`, `projects`, `models`),
  `config_dir_origin` (`env`, `flag`, `appdata`, `home`) and `config_dir_state` (`drive_missing`,
  `dangling_link`, `invalid_path`, `other`), from `src/main/config/data-dir-failure.ts`, which say
  why a directory could not be created without sending its path) - send the real error to Sentry so hidden issues
  are diagnosable, not just counted. The guarded write is the one exception to "the real error".
  Node writes the paths a syscall touched into an fs error's message, and a project on another
  drive reached Sentry whole that way (Sentry DESKTOP-1Z). A config file a guarded write targets
  can also sit outside both the home directory and every project, such as a relocated config
  directory on another drive. So it sends a copy whose message is built
  from the errno and syscall (`EPERM: rename failed`), with the original frames and no `path` or
  `dest`. A message that names a session directory or a worktree, such as a spawn's
  `Cannot create session directory at <path>` on a full disk (Sentry DESKTOP-21), needs no such
  copy, because `beforeSendEvent` redacts every registered project root (see "Initialization and
  scrubbing" above). ENOSPC arrives on that last path and is deliberately NOT
  filtered: it is a host condition rather than a defect, but it is also the only evidence the
  user-facing toast fires at all, and the per-source latch already caps the volume at one event
  per outage. The `errno` tag is what makes muting it later a Sentry-UI change rather than a code
  change (Sentry DESKTOP-1C). Each report passes the fingerprint
  `['sync-write-failure', source, errno]` (`none` for an error with no errno). Sentry's default
  grouping is by stack, so every caller of `safeWriteJson` opened its own issue for one outage
  (DESKTOP-1C, then 1Y from the `CONFIG_SET` handler, then 2K from `CONFIG_SET_SYNC`), and
  archiving one never stopped the next. With the fingerprint, one source and errno is one issue.
  The user's notice has a latch of its own: a report made before any
  window exists leaves the notice armed, so the source's next failure raises it with no second
  Sentry event. The utility-worker report also
  carries a `utility_process` context block with the last 8 KiB of the worker's stderr (home
  directory redacted). Every worker is forked with stderr piped for this; with Electron's
  `inherit` default, a packaged GUI build sent the worker's uncaught-exception dump nowhere, so
  every DESKTOP-H event could only say "exit code 1". Content lives in the context, never in a
  tag or the message, so grouping is unchanged. The same block lists `crashes`, one line per crash
  in the decay window, oldest first: the cause (`exit`, `fork_failed`, `ready_timeout` or
  `request_timeout`), the exit code when there is one, and for a request timeout the method that
  did not answer and the other methods still pending, as in
  `request_timeout method=projects.summaries pending=transcript.usage(12)`. A retrieval worker's
  `ready_timeout` also says whether the child ever emitted Electron's `spawn` event and how late
  main's ready timer fired, as `ready_timeout spawned=no ready_timer_late=on_time`
  (`on_time`, `1-5s`, `5-30s`, `30s+`), so a worker that never launched reads apart from one that
  launched and stayed silent (Sentry DESKTOP-63: twelve timeouts, no stderr, no way to tell). The
  ready timer runs on main. When it fires it first gives a `ready` queued behind it one turn of the
  loop, and when it fired over 5 s late (`MAIN_TIMER_LATE_MS`, the pty host heartbeat's bound) it
  waits one more `READY_TIMEOUT_MS` instead of counting a crash, since a timer that late measured
  main, not the worker. A second late firing counts. A call's timer does the same: over 5 s late it
  gets its budget once more. Each crash line keeps the later of the two firings' lateness, as the
  pty host's requests do, so a held main followed by an on-time wait never reads `on_time`:
  `request_timeout method=transcript.trailRead request_timer_late=on_time`. A ready or call timer
  whose window holds a new `process not scheduled` line from the worker's own watchdog (below)
  measured the OS, not the worker, and also gets its budget once more, on a count of its own, so a
  timer that was both late and in a gap waits twice. The ready timer counts every such line its
  stderr tail has seen, an earlier fork's included, and a call timer only lines written after the call was sent. Each ready and request
  timeout line then says whether the worker wrote one, as `worker_gap=yes` or `worker_gap=no`, so
  a crash after a gap reads apart from a worker that ran and stayed stuck. A fork the OS never ran
  far enough to start its watchdog writes nothing: that is the silent
  `ready_timeout spawned=yes ready_timer_late=on_time worker_gap=no app_nap=unreported` shape,
  three of the six 0.67.0 DESKTOP-63 crashes, and a native load that hangs looks the same. When
  the fork or a worker before it wrote a `process not scheduled` line, main holds its App Nap
  activity and the app is in the background, its ready timer re-arms for as long as that holds.
  The first firing that finds the app in front gives it one more full budget, and a fork still
  silent after that counts. The client carries the gap across forks
  (`previousWorkerNotScheduled`, OR-ed on every exit and drop, cleared on `ready`), so a silent fork
  that went with no crash cannot clear it. Through 0.70.0 the wait was one budget, which a hidden
  Mac used up, and a dropped fork's empty tail cleared the carried gap (DESKTOP-63 crashes 2 and 3).
  A call queued on a fork that has not started waits no longer than its own budget: it fails with
  `The retrieval worker has not started`, and the fork is left alone. Each retrieval crash
  line also carries `app_nap=`, before any `watchdog=`, the worker's own App Nap state as it last told main
  (`held`, `none`, `unsupported`, `failed`, or `unreported` for a worker that never said), and the
  block's `appNapActivity` is the newest crash's. Sentry DESKTOP-63 on 0.66.0 had main's ready
  timer on time, the worker spawned and silent, and the worker holding no activity, which is why
  it now holds one. The latching crash's
  cause is also a `cause` tag, for a retrieval ready timeout so are `spawned` (`yes`, `no`) and
  `ready_timer_late`, and for a request timeout `request_timer_late`. Only `exit` is a process exit, so a `request_timeout` latch means the
  worker hung; DESKTOP-1Q said only "exit code unknown" and could not tell. Each crash is a string
  because Sentry normalizes contexts to depth 3, which turns an object inside the list into
  `[Object]`. The pending list names every job in flight, since the retrieval worker schedules
  nothing itself, but not which one held the loop. For that, the worker runs an event-loop watchdog
  thread (`src/main/utility-process/event-loop-watchdog.ts`, which the pty host runs too, with the
  `[pty-host]` prefix, for its heartbeat stall, and the dictation worker with `[dictation-worker]`).
  When its heartbeat stops for about
  5 s, it writes `[retrieval-worker] event loop held 5 s in <step>` straight to stderr, naming the
  innermost `timeSyncWork` span that was running (or `outside any labelled step` when none was), so
  the line is in the stderr tail by the kill, 15 s or later. Every handler's synchronous slice runs inside a
  `method:<name>` span, and each agent's transcript parse has one of its own
  (`transcript:parse-codex`, or `transcript:read-goose` and `transcript:read-opencode` for the two
  agents that read a database),
  because a parse runs after its read's `await`, outside any span around the call. The shared
  steps have `transcript:split-lines`, `transcript:previews` and `transcript:final-reply`.
  The stderr tail is one worker's text and cannot say which crash wrote it, so a
  crash with a watchdog line also carries it on its own `crashes` entry, read at report time:
  `request_timeout method=transcript.trailRead watchdog="[retrieval-worker] event loop held 5 s in transcript:parse-codex"`.
  Sentry DESKTOP-4P's entries all read `in db:checkpoint`. The two checkpoint sites now have labels
  of their own, `db:checkpoint-tick` (main's 5 s request) and `db:checkpoint-after-write` (the pacer
  after the worker's commits). Both run on the worker's checkpoint thread and hold no loop. The
  labels name the in-loop fallback when that thread cannot run. A request that times out while the
  newest watchdog line, written since the worker's last message, names one of them is failed without
  a kill or a counted crash, for up to a minute (`CHECKPOINT_HOLD_MAX_MS`), so it reaches no
  latch report. The watchdog also times its own once-a-second check. When one fires 3 s or more
  late (`WATCHDOG_NOT_SCHEDULED_MS`) it writes `[retrieval-worker] process not scheduled for 12 s`
  (`[pty-host]` in the host), in the same way. Its thread runs beside the loop, so a held loop never delays it: only the OS not
  running the process does, which is what a background app under a throttle such as macOS App Nap
  would show (the 0.65.0 DESKTOP-43 event answered 16 s late with no held line). It reads a
  monotonic clock, which on macOS and Linux does not count a sleep. On Windows it may, so a wake
  can write the line too, and the event's `since_wake` tells the two apart. The line is written for
  every late check. Through 0.69.0 it was written at most once a minute, and a 15 s call that
  opened under a minute after the last line could hold a whole gap and still read `worker_gap=no`
  (Sentry DESKTOP-63 on 0.69.0). A throttled process is late on nearly every check, so the stderr
  tail keeps only the newest four of these lines (`NOT_SCHEDULED_LINES_KEPT`) and the 8 KB tail
  never fills with them. The phrase shares no words with `event loop held`, so nothing that counts
  held lines counts it. It has its own count, `StderrTail.notScheduledLinesSeen`, which counts every
  line, the ones the tail dropped included, read by the retrieval timers above, the pty host's
  heartbeat stall and the dictation finalize watch below. The descheduled process writes the line
  itself, once the OS runs it again, so it can land after main's timer. A retrieval call that times
  out while the app is in the background and the worker said `held` no longer waits for one. It
  fails the call with `The retrieval worker is behind`, leaves the worker and its other calls
  running, counts no crash, and logs `[retrieval] <method> did not answer in time with the app in
  the background; the retrieval worker holds no write lock, left running (N this run)`. The 0.70.0
  DESKTOP-63 crash 1 was a throttled worker with a backlog, past both re-arms, and the kill threw
  the backlog away. The worker is still killed when another connection holds a project database's
  write lock, since then main's writes wait out their busy timeout (DESKTOP-5V). Main asks SQLite,
  not the worker, because a descheduled worker cannot answer: `anotherConnectionHoldsWriteLock`
  (`src/main/db/write-lock-probe.ts`) tries `BEGIN IMMEDIATE` with a zero busy timeout on each open
  project connection and rolls back. A probe that throws reads as held and reports through the
  `retrieval_write_lock_probe` source (`stage: call_timeout`). A worker that is really stuck is
  killed by a later call that times out with the app in front, with two exceptions. A call whose
  window holds a new `process not scheduled` line gets its budget once more (`gapRearmed`), and a
  call that times out while the watchdog names a WAL checkpoint fails without a kill, for up to
  `CHECKPOINT_HOLD_MAX_MS`.
- **A dictation stop the worker does not answer in time reports at its outcome.** Sentry
  DESKTOP-6T was a stop on a machine under memory pressure that waited out the 30 s
  `FINALIZE_TIMEOUT_MS` in `src/main/transcription/dictation-client.ts`. The IPC wrap reported the
  rejection at the threshold, and the user lost the utterance. Now the client rejects the stop at
  30 s with `DictationTimeoutError` (`FinalizeTimeoutError`) and keeps the request open for
  `FINALIZE_LATE_WAIT_MS` (90 s) more. The open request keeps the idle recycle off. The stop
  commits the last live partial, the text the user watched, and with no partial it refuses with a
  `RefusalError` that the IPC wrap skips. No cancel is sent at the threshold, since one would close
  the session under a decode that may still finish. When the watch ends, the `dictation` reporter
  sends one event with `stage: finalize` and `outcome` in the latch key: `late_answer` or
  `late_error` (the worker answered after the threshold), `worker_exit`, or `no_answer` (nothing
  by the end, and the session is then cancelled). Dictation turned off or the app quitting during
  the watch sends nothing, and neither does a remote engine, whose latency is the user's own
  server. The detail tags are `late_by` (`<15s`, `15-45s`, `45-90s`, answers only),
  `finalize_step` (the last step the worker named in a `finalize-step` message: `not_started`,
  `decode`, and the hybrid engine's `final_load_wait`, `final_decode` and `live_fallback`;
  `live_fallback` is also every finalize's step on a preset with no refinement model, where it
  means the live decode ran, not that a fallback happened), the
  engine id, `live_model_kind` and `final_model_kind` (registry kinds, or `none`), `held_for`
  (from the frames taken in: `<10s`, `10-60s`, `1-5m`, `5m+`), `committed` (`partial`, `none`),
  and `worker_held` and `worker_not_scheduled` (`yes`, `no`), whether the dictation worker's own
  event-loop watchdog wrote a held line or a not-scheduled line since the finalize was sent. The
  worker starts that watchdog first, with the `[dictation-worker]` prefix.
- **Every failed launch that is reported has one report.** A user whose terminal never starts leaves, and most of
  these failures throw nothing, so `src/main/pty/agent-launch-report.ts` is the one way a launch
  failure reaches Sentry. Each report has a `stage`, and each stage its own error name:

  | `stage` | Fires when | Error name |
  |---|---|---|
  | `preflight` | A worktree, checkout, session folder or adapter step failed before any PTY, or a Command Terminal, workflow agent or startup recovery start threw | `AgentLaunchPreflightError` |
  | `pty_spawn` | The shell did not spawn, or a spawn on an SSH host failed at its registration or its PTY spawn there (`remote_step`). Its `source` stays `pty_spawn` | `PtyOutputNotConnectedError`, `PtyHostTimeoutError`, `PtyHostExitedError`, `RemoteSpawnRefusedLiveError`, `RemoteSpawnRefusedRetiringError` or `RemoteHostNoAnswerError` (below), or the plain `Error` every earlier issue was grouped on |
  | `shell_exit` | The shell exited on its own with no sign the agent ran | `AgentLaunchShellExitError` |
  | `never_started` | The sweep found no agent and no sign of the agent's own; or a timer, where the sweep cannot judge, found no sign at all, not even a stand-in event; or a launch on an SSH host whose adapter reports its start and whose output named its cause; or a never-captured launch whose shell never ran the typed line, whose agent showed no sign of its own and that is still running at the ceiling (`judge` `id_ceiling`, sent from the `agent_session_id` report) | `AgentLaunchNeverStartedError` |
  | `agent_exited` | A CLI named its own startup failure (`describeStartupFailure`), or a never-captured session's agent ran, then ended on its own under a minute later, or later with output that names a failure or with records of its own that prove it had no conversation, with no prompt, no session store and no deliberate kill, or a never-captured session's settled print, read before any stop, showed its agent exited (`other_from` `agent_exited`) with no prompt and no session store, and with nothing typed into it or records of its own that prove it had no conversation. A session whose record says `working` takes none of these capture routes (cause `no_conversation`, sent from the `agent_session_id` report with its tags, the launch tags below, `output_class`, `other_from`, `exit_code` and `exit_by`). For a shell the agent-absence sweep retired, the agent's end is the shell's last output, since the sweep can kill it minutes later. A session whose launch already reported sends no capture report | `AgentLaunchAgentExitedError` |
  | `abandoned` | A person, or a quit an update or the OS began, ended a launch that had shown nothing for 15 s | `AgentLaunchAbandonedError` |
  | `start_stalled` | A Design agent did not reach its input box in its start's wait and its output named no screen its user answers. Sent at the stall, with `resumed` (`yes`, `no`), `agent_started` and `renderer_from` (below), so its later kill or exit sends nothing. A stall on a screen the user answers (a trust prompt, a bypass warning, an MCP server's approval) is counted in usage analytics instead (`agent_launch`, `start_stalled_on_user_screen`). Before this, DESKTOP-2J reported only at a kill minutes later, as `abandoned (other)` | `AgentLaunchStartStalledError` |
  | `retry_outcome` | The one retry of a failed launch was made or skipped (`retry`, below). A second event, always a `warning` | `AgentLaunchRetryOutcomeError` |
  | `pty_port` | A renderer that stays open never got its terminal port | `PtyPortDeliveryError` |

  `reportHandledError` takes a fingerprint, and these reports pass `['agent-launch', stage, cause]`,
  so each cause opens its own issue whichever call path reported it. `pty_spawn` passes none, because
  its issues are grouped on the lines in `recordSpawnFailure`, which claim the report and keep
  sending from those lines. A retry that worked sends one `AgentLaunchRecoveredError`, tagged
  `retry: recovered`, as a `warning`, so a recovered failure still shows.

  A launch's own report goes out before its retry is decided. Holding it for the answer would lose it
  to a quit, so what became of the retry is an event of its own (`launchRetryReporterOf`), with the
  failed launch's tags, its `output_class`, `typed_line_s` and one word in `retry`, which is its `cause` too:

  | `retry` | What happened |
  |---|---|
  | `made` | The retry started a session. `retry: recovered` or a report with `attempt=2` can follow |
  | `start_failed` | The retry was tried, and its worktree, checkout or agent start failed, or a step before them threw (reported as `session_handlers`, `stage` `launch_retry`) |
  | `refused` | The retry was tried where no agent may start, such as a task moved to To Do |
  | `overtaken` | The retry was tried, and a newer action on the task took over |
  | `pause_declined` | The failed launch was not parked, because the task had moved on |
  | `pause_failed` | Parking it, or a step before the retry was decided, threw |
  | `resume_miss` | A resume whose CLI found no conversation was left unmarked, so a retry would get the same answer |
  | `not_allowed` | `mayRetryLaunch` said no. `attempt` and `output_class` say why, or the launch had already waited out its 4 minutes with the line never run (`typed_line_s` `not_run`, and its `never_started` report says `start_wait_s` `over_240`) |
  | `other_start` | Another start owned the task by then, or the retry found its session running |
  | `stopped` | A person's own action on the task ended the retry before it was made |

  A cause that is the user's own setup sends none, as its launch report does not. An `agent_exited`
  report for a CLI that named its own failure carries `retry: not_considered`: the CLI ran, and only a
  launch with no sign its agent ran is weighed for a retry. Sentry DESKTOP-7D's `agent_exited` took
  that path, so its missing second event was no retry that failed in silence. The `agent_session_id`
  reports pass their own fingerprint head instead of a stage and cause:
  `agent-session-id-captured-late` goes as a `warning`, and `agent-session-id-not-captured` as an
  `error`.

  An event carries `stage`, `cause`, `platform`, `agent`, `agent_cli_version`, `place` (`local`,
  `wsl`, `ssh`: where the agent ran, which a host session's report once showed only by what it
  lacked), `start_path` (`board`,
  `resume`, `command_terminal`, `workflow`, `phone`, `startup_recovery`, `retry`, `open`, `phone_open`, `agent`, `design_agent`; never `shell_pane`, since a shell pane runs no agent and makes no launch report), `shell`, `attempt`,
  `launcher` (`none`, `present`, `missing`; for an `abandoned` report, read where Kangentic decided to
  end the launch, since the session's folder that holds the file can be gone by the exit, as it was
  for DESKTOP-2J), `typed_route` (`typed`, `launcher`, `shim_direct`,
  `none` with no typed line: how the typed line reached its program; `shim_direct` is a `.cmd` head
  the line stepped around, so cmd never read the line), `command_head` (`present`, `missing`, or `unknown`
  for no recorded path, a bare command name or a WSL shell: whether the CLI path the command builder
  was handed exists at report time, never the path), `command_head_kind` (`exe`, `batch` for a
  `.cmd` or `.bat`, `ps1` for the shim PowerShell runs in its place, `other`, or `unknown` for no recorded path or a bare name: that path's
  extension and nothing else), `command_head_since_detection` (`same`,
  `changed`, `unknown`, below), `shell_printed` (`none`, `before_launch`,
  `after_launch`, around the spawn's clear), `first_output_s`, `session_age_s` (both buckets),
  `typed_line_bytes`, `user_input` (`yes`, `no`: whether anyone typed into the session or anything
  was pasted, Kangentic's own paste included, as on the capture report), `overlay_ceiling`, `permission_mode` (the session's resolved mode, or `none`)
  and `account_kind` (`default`, `folder`, `key-file`, or `none` with no account). Either of the
  last two reads `other` for a value that is not one of its known words, so no free text is sent.
  They came with Sentry DESKTOP-2J, whose launches could not say they ran in bypass mode on a
  folder account. DESKTOP-2J's own cause was Windows 10: its inbox ConPTY draws a shell's clear as
  a blank repaint with no `\x1b[2J` or `\x1b[3J`, so no launch there logged `typed_line_ran` and
  every overlay hit its ceiling. That repaint now counts as the clear (see
  [Windows](../platforms/windows.md)). A report on a session adds `output_class`
  (`command_not_found`, `permission_denied`, `no_such_file` (the command's own path, or on
  Windows a cmd redirect whose file is not there, which reads the same "cannot find the file"),
  `bad_interpreter` (the command exists and its shebang's interpreter does not),
  `launcher_unreadable` (the shell could not read the launcher file its typed line names, such as
  `cat: <dir>/launch.sh: No such file or directory`), `exec_format` (the command's file, or the
  program its shim starts, is not a program this machine runs), `file_in_use` (Windows could not start
  it because another process holds it, below), `bad_cpu_type` (macOS refused the binary for its CPU type, zsh's
  `bad CPU type in executable:`), `killed` (the shell reported the command killed, such as bash's
  and dash's `Killed` or zsh's `killed`), `crashed` (a segmentation fault, bus error, abort or illegal instruction), `unknown_option`, `line_too_long`,
  `conversation_missing`, `startup_screen`, `login_required`, `bad_configuration`, `other`,
  `not_read`, `unreadable`).
  `login_required` and `bad_configuration` are the user's own setup, so a launch classed as either
  is counted in the usage analytics event `spawn_failed` and never sent (`AgentUserSetupError`, below).
  `startup_screen` is a screen the CLI drew before it started and waited on, named by its adapter
  (`AgentParser.namesStartupScreen`), and it adds `startup_screen`: `bypass_warning`,
  `trust_prompt` or `mcp_approval` for Claude Code, `trust_prompt`, `hooks_review` or `model_migration` for Codex,
  and `trust_prompt` or `sign_in` for Antigravity. Such a screen holds the agent before its hooks, status line and
  alt screen, so the launch shows no sign it ran. It names no failure (`isIdentifiedFailureClass`
  is false for it): a person watching can answer it, so the sweep still judges the launch, and it
  keeps its retry. Output that is `other` adds `other_from`:
  - `shell`: the last lines hold a PowerShell error record (a line that starts with `CategoryInfo`
    or `FullyQualifiedErrorId`), or a line in the shell's own framing sits ahead of its prompt
    again: on a POSIX shell a named shell such as `bash: ` or `fish: `, zsh's `(eval):1: ` inside
    the launcher's `eval`, or nushell's `Error: nu::`, on cmd its `is not recognized` line,
    "The system cannot find the path specified." or its lines for a program that would not start
    (below), and on PowerShell the line of `~` that marks where in the typed line, or in a `.ps1`
    shim, the error is (`+   ~~~~`, or `|   ~~~~` for a shim under PowerShell 7). PowerShell 7 prints that line and no error
    record. A line PowerShell 7 refused at parse time runs nothing, `Clear-Host` included, so with
    no handoff clear a `ParserError:` header among the last lines reads `shell` too. Either way the
    shell refused the typed line.
  - `agent_exited`: the typed line's command printed and ended, and the prompt came back. The
    prompt is what the shell drew before the echoed `clear; ` of the typed line, or PowerShell's
    `Clear-Host; ` (`buildSpawnClearPrelude`), on the row before the handoff clear, and it came
    back when the newest line starts with it. On PowerShell the text before `Clear-Host; ` must end
    in `>`, and the prompt is that text up to its first `>`: PSReadLine draws the first typed keys,
    then the prompt's last `>` again ahead of the rest, so the row reads
    `PS C:\project> C> Clear-Host; ...` under ConPTY on PowerShell 7.7 and 5.1. On cmd the prompt is
    a drive or share path ending in `>` in front of the echoed `cls & `. ConPTY sends frames, so a
    line typed as cmd starts can be cleared before it is ever drawn (no echo in 8 of 8 runs typed
    at once with a line of up to 1.6 KB, an echo in 12 of 12 typed after 600 ms). A cmd launch with
    no echo is read by its prompt alone: the folder prompt drawn before the clear, or the one that
    came back after it.
  - `agent_running`: the prompt did not come back, so the command still holds the terminal.
  - `unknown`: there is no handoff clear, or no prompt in front of the typed line, or a
    prompt of one character (`$`, `❯`), which an agent's own lines can start with. It adds
    `other_unknown_by`, which says which: `no_handoff`, `no_echo` (no row before the clear echoes
    the typed line after a prompt, or the ring trimmed it away), `echo_cleared` (cmd cleared the
    line before ConPTY drew it, and no prompt has come back, so the command may still hold the
    terminal), `short_prompt`, or `user_typed` (a
    shell's refusal is there, but a word a person typed was refused too, below). A one-character
    prompt is not read even when the newest line is that prompt and nothing else, since an idle
    agent's input row reads the same and `agent_exited` judges a host launch dead
    (`shellAtBarePrompt`). Sentry DESKTOP-4Z on 0.69.0, a zsh launch on macOS, read `unknown` with
    its clear found and could not say which. A line typed before zsh drew its prompt is read: zsh
    draws the prompt and the line again after the terminal's own echo (`zshTypeaheadBeforePrompt`
    in `launch-output-captures.json`, beside `zshOneCharPrompt`).

  `no_handoff` adds `newest_line`, the shape of the last thing the shell showed, since a shell
  that never ran the typed line can be waiting on its own startup files. Sentry DESKTOP-5P and 2E
  on 0.72.0 were zsh launches that said `no_handoff` and nothing more:
  - `question`: it ends in `?`, in a choice such as `[Y/n]`, or in a `:` with the cursor after it.
  - `typed_line`: Kangentic's line is there and never ran.
  - `bare_prompt`: it ends in a prompt mark, with no typed line.
  - `text`: anything else, a percentage such as `50%` included. A prompt with text drawn at its
    right edge (zsh's `RPROMPT`) reads `text` too.
  - `none`: no readable line.

  The terminal echoes the typed line after a question that does not read yet, so the line is cut
  off before the rest is judged. The shapes come from zsh 5.9 stopped in its startup files
  (`zshStartupSource` in `launch-output-captures.json`). The question in those captures is a
  stand-in, not the one the reports came from. Only the word leaves.

  A prompt that changes between draws (an exit status, a clock) reads `agent_running` for a command
  that ended. Through 0.72.0 every cmd launch read `unknown` by `no_echo` (Sentry DESKTOP-2J and
  2E), because only a POSIX shell's and PowerShell's lines were read. Through 0.68.0 every PowerShell launch read `unknown` (Sentry DESKTOP-4Z, a Codex on
  PowerShell whose `alt_screen` launch read the same whether it died early or the sweep retired it
  while it still drew). The ConPTY captures in `launch-output-captures.json` (`pwsh7*` and
  `powershell51*`: an agent that printed and exited, one that held the terminal, one in the alt
  screen that left it and exited, one that stayed there, and a file that is no program) pin each
  answer, as `cmd*` does for cmd. The SSH host judgment (`shellAtBarePrompt`) still reads only a POSIX shell's prompt, so a
  PowerShell or cmd launch's answer is sent and never judges one.

  A `start_stalled` report adds two tags of its own. `agent_started` (`yes`, `no`) says whether the
  agent reported its start (`agentStartObservedAt`). Claude does not while a screen it draws first is
  up. So `yes` is a Claude at its input box that Kangentic did not recognize, or one that opened a
  prompt after its start (its account prompt), and `no` one that never got there. `renderer_from` says where Kangentic read the launch's renderer choice
  (`AgentAdapter.rendererChoiceSource`): `environment` (a variable Kangentic itself runs with),
  `settings` (Claude's settings files, whether an `env` variable, `tui` or `axScreenReader`) or `default` (nobody chose, so Kangentic turned fullscreen
  on). An agent that does not say sends none. Sentry DESKTOP-93 and DESKTOP-90 were Design agents
  that stalled at every start, and their events could not say either. A renderer variable in the
  `env` block of Claude's settings was not read then, so Kangentic waited for an alternate screen
  the classic renderer never enters ([The renderer](../integrations/agents/claude-code.md#the-renderer)).

  Output that is `other` also adds `clear_shape`, the shell's clear as the output shows it
  (`spawnClearShapeOf`, `src/main/pty/buffer/spawn-handoff.ts`): `ed2` (`\x1b[2J`, a POSIX
  `clear`), `ed3` (`\x1b[3J`, Windows 11's ConPTY), `blank_repaint` (blank rows ending with the
  cursor home, Windows 10's ConPTY and some Windows 11 PowerShell launches, below), `row_erases` (three or more blank rows after printable output
  that end some other way, so no shape took them), or `none`. DESKTOP-2J's tags said the handoff
  never came and not what came instead. That machine's Windows 10 host sends the blank repaint,
  which now reads `blank_repaint`. A PowerShell launch on Windows 11 can read it too: on build 26300,
  PowerShell 7.7 and 5.1 drew `Clear-Host`'s blank rows 12 bytes ahead of its `\x1b[3J`
  (`launch-output-captures.json`), so the word alone does not prove a Windows 10 host.

  A `command_not_found` from PowerShell or cmd, which quote the term they could not run, adds
  `unrecognized_term`. The term is compared on the machine with main's copy of the typed line
  (`ManagedSession.typedLine`), and only the word leaves, never the term or the line, which holds
  the task's prompt:
  - `head`: the term is the command the line runs.
  - `head_tail`: the head with characters lost from its front.
  - `line_piece`: a piece of the line after the head, as when the line reached the shell in two
    pieces.
  - `prelude`: a piece of the clear prelude ahead of the head (`Clear-Host; `), as when the line
    lost its front inside `Clear-Host`.
  - `shim_program`: none of the line's text, and a program the head's `.cmd` or `.ps1` shim starts.
    When that file is gone and its folder is not, the shell names it and never the shim
    (`cmdShimTargetMissing` in `launch-output-captures.json`). An update of an npm-installed Claude
    leaves exactly that for about 0.75 s (below). Sentry DESKTOP-76 and 3Q on 0.72.0 said `other`
    with the head present, which fits it. The shim is read only for a term that is nowhere in the
    line (`batchShimProgramsOf`), and the paths are compared on the machine.
  - `other`: none of the above.

  A term found after the head reads `line_piece` before a term that ends the head reads
  `head_tail`, since a split can start a piece at any byte. It reads `line_piece` before `prelude`
  too, since a short piece such as `e` is in both. Only a local spawn keeps its typed line,
  so a launch on an SSH host and a launch through a launcher file send no `unrecognized_term`. They
  do send the `missing_program` below.

  A refusal from before the shell ran the typed line does not decide the class (`startupRefusalsOf`):
  a cmd `AutoRun` or a profile that names a command the computer lacks, or a program that would not
  start (cmd's "Access is denied." among them), which the launch does not run. The report then says
  how the launch itself went, and adds `startup_refused: yes` to an `other`. Through 0.72.0 such a line decided it, so a computer with one read `command_not_found`
  and `other` for every cmd launch, the two words a missing shim program gave
  (`cmdStartupCommandMissing` in `launch-output-captures.json`, recorded with `cmd /k` in place of a
  registry change). A launcher file and an SSH host have no typed line, so there the refused term is
  compared with the command the launch runs. The start bound reads the same class, so a profile's own
  error no longer ends a launcher start early either.

  PowerShell breaks one error over several rows, and the classes read it as one line
  (`wholeTailLinesOf`). Windows PowerShell 5.1 wraps its error record to the terminal by itself, in
  the middle of a path in a narrow one, so terms are compared with their spaces out. PowerShell 7
  prints an error inside a script, which a `.ps1` shim's is, as a `Line |` report with the message
  behind a gutter. Through 0.72.0 such a launch read `other`, whatever the shell had said.

  A shim's program that is there and would not start has a class of its own. Each was captured from
  cmd, Windows PowerShell 5.1 and PowerShell 7.7 (`shimTargetSource` in
  `launch-output-captures.json`). Through 0.72.0 all of them read `other`:

  | What is at the program's path | cmd | Either PowerShell |
  |---|---|---|
  | Nothing, its folder there | `command_not_found`, `shim_program` | the same |
  | Nothing, its folder gone too | `no_such_file` | `command_not_found`, `shim_program` |
  | The 1 KB placeholder the package ships | `exec_format` | the same |
  | A program another process holds open | `file_in_use` | the same |
  | An empty file | `permission_denied`, after about 5 s | `exec_format` |
  | A program cut off partway | `other`, `agent_running`, with `agent_process` `absent`: cmd prints nothing | `exec_format` |

  cmd's lines name no cause for a launch on an SSH host (`TypedInput.onHost`). A host is always
  Linux, so there they are text the agent showed, and a host launch is ended on its output with no
  process check.

  A refusal of a word a person typed does not decide the class (`refusesUserInput`). Sentry
  DESKTOP-7Q was an agent that left early: the person typed at the bare PowerShell prompt, and the
  report read `command_not_found` for their word and hid the agent's own ending. When `user_input`
  is `yes` and the refused term is nowhere in the typed line and no program the head's shim starts,
  the line is passed over and the older ones are read, in cmd, PowerShell and a POSIX shell alike. Each such
  word starts the count of 12 final lines again, since a PowerShell 5.1 error record is about six
  lines and two would hide the agent's ending. With no typed
  line to compare (an SSH host, a launcher file) the refusal still decides, and so does a missing
  `node`, which is Claude's hooks in Git Bash. The term is compared on the machine and never sent.
  The same reading ends a pending launch early (`checkPendingLaunchOutput`), so a person's typing
  error no longer does that.

  A `command_not_found` from a POSIX shell (bash or dash's `<shell>: [line N: ]<term>: [command ]not
  found`, zsh's `zsh: command not found: <term>`) adds `missing_program` instead, read off the
  newest such line and compared on the machine the same way (`missingProgramOf`,
  `src/main/pty/launch-output-class.ts`):
  - `node`: the term's file name is `node` or `node.exe`, a hook's event bridge that found no node.
  - `head`: the term is the command the launch runs, or that command's file name. With a typed
    line, the command is read off it past the POSIX `clear; ` and `export` prelude.
  - `other`: any other program.

  A start through a launcher file and one on an SSH host have no typed line, so the term is compared
  with the command the launch runs (`ManagedSession.agentCliPath`, on a host the CLI's path there).
  Through 0.74.0 they sent nothing, and Sentry DESKTOP-3Q was a launcher start that could not say
  which program was missing. With no command known either, only `node` is sent, since `other` means
  the term was compared and is neither.

  Sentry DESKTOP-76 (#1021) read `command_not_found` with no `unrecognized_term`: a Claude started
  from Windows PowerShell 5.1 on Windows 10, so the deciding line came from a POSIX shell, not
  PowerShell. Claude runs each hook and its status line in Git Bash (`bash -c`, no profile), and
  `scripts/probe-claude-hook-node.js` printed `/usr/bin/bash: line 1: node: command not found` for
  every hook of a Claude whose node only a bash profile adds ([Windows: hooks that start
  node](../platforms/windows.md#windows-hooks-that-start-node)). The capture is pinned in
  `launch-output-captures.json` (`powershell51HookNodeMissing`). It was recorded on Windows 11,
  whose ConPTY passes Claude's alt screen: the screen draws the hook error inside a box, so the
  whole capture does not classify `command_not_found`, and on Windows 11 the alt screen marks the
  agent started and no launch report is sent at all. The test reads the measured line itself. On
  Windows 10 the hooks are the only start sign, which is the launch that reports. Two whole Git
  Bash streams are pinned beside it (`gitBashSource`): a head no folder holds reads
  `missing_program: head`, and `node` inside a non-login `bash -c`, the shape of Claude's hooks,
  reads `node`. Whether a whole Windows 10 Claude capture classifies `command_not_found` is
  unmeasured, since no Windows 10 machine was at hand.

  Every launch report of an adapter whose hooks start a bare `node` (`AgentAdapter.hooksRunNode`)
  adds `node_on_path`, stamped at the spawn so the quit's record has it (`launchTagsOf`): `yes`
  (on main's PATH), `login_shell` (added from Git Bash's login profile, below), `no`, or `unknown`
  (the lookup had not answered, or the hooks run in a WSL distro or on a host). On Windows,
  Kangentic asks Git for Windows' own `bash.exe` for its login shell's node at boot and appends
  that folder to main's PATH (`src/main/agent/shared/hook-node.ts`), so every later session's
  hooks find it; a local spawn of such an adapter waits up to 5 s for that lookup. macOS and Linux merge
  the login shell's PATH at boot already (`restoreShellEnv`).

  Every launch report of an adapter that asks its own CLI to confirm its hooks before passing them
  (`AgentAdapter.takeSpawnHookTrust`, Codex's `hooks/list` read) adds `hook_trust`, taken at the
  spawn (`launchTagsOf`): `confirmed` (the command passed hooks the CLI confirmed it trusts),
  `not_confirmed` (the CLI answered without trusting them), `read_failed` (the read did not run to
  an answer), `unread` (no answer by the spawn: still running past the spawn's wait, or never
  started), `stale` (the CLI file changed since the read), `setup_failed` (trust was confirmed but
  the hook script could not be put in the session's folder), `no_hooks` (the spawn asked for none),
  or `other` for a value that is none of these. Every word but `confirmed` means the session ran
  without the hooks. A session on an SSH host answers from that host's own read. Other agents send
  no tag. It says whether a startup screen about hooks counted Kangentic's: Codex's "Hooks need
  review" lists every hook for the folder, the user's own and a plugin's included (DESKTOP-4C).

  Every launch report of an adapter that records trust for the folder before its spawn and says what
  came of it (`AgentAdapter.takeSpawnFolderTrust`, Codex's entry in `config.toml`) adds
  `folder_trust`, taken at the spawn (`launchTagsOf`): `written` (the entry was added just before this
  spawn), `already_trusted` (the folder's entry was there), `already_untrusted` (the folder was
  recorded at any other level, which is left alone), `untrusted_root` (the user marked the project
  untrusted, so its worktree got no entry), `quote_in_path` (the path holds a single quote, which the
  entry cannot hold), `write_failed`, `unknown` (no outcome was kept for the folder), or `other` for a
  value that is none of these. Never the folder. Other agents send no tag. Read it beside
  `startup_screen=trust_prompt`: `already_untrusted` and `untrusted_root` are the user's own answer,
  `quote_in_path` and `write_failed` explain the screen, and `written` or `already_trusted` means
  Codex did not use an entry that was there, because another program rewrote the file in between or
  Codex looks the folder up another way. A linked project folder is not that other way on 0.177.4
  ([Codex CLI](../integrations/agents/codex-cli.md#directory-trust)). On an SSH host, `written` means
  this computer's copy of the host's file, which is sent to the host before the spawn (DESKTOP-4C).

  Sentry DESKTOP-3Q on 0.66.0 said PowerShell did not recognize a term with the head present on
  disk, and could not say which term. Measured on PowerShell 7.7 and 5.1 on 2026-11-30: the typed
  line quotes every head, and a front loss that cuts into the quote leaves one open, so PowerShell
  waits at `>>` or prints a ParserError and names no term. A loss inside `Clear-Host` names that
  word and then runs the head anyway. So `head_tail` needs an unquoted head, and the lost-front
  reading of DESKTOP-3Q does not fit a quoted one. PSReadLine's prediction is not it either: a
  3.7 KB line typed in one write 0 ms, 300 ms or 4 s after PowerShell 7.7 started ran as typed, with
  prediction on and off, each time naming the head. cmd, measured on Windows 11 the same day, says
  "cannot find the path" (`no_such_file`) for a quoted head whose folder is missing too. When only
  the file is missing it is `command_not_found`, and the term it quotes keeps the typed double
  quotes, which the comparison strips.

  The 0.67.0 events (2026-12-03) answered the first part. The head detection found was gone
  (`command_head: missing`, `command_head_since_detection: changed`) and PowerShell refused that
  exact head (`unrecognized_term: head`). Claude Code's native installer had updated itself 3.5 h
  earlier while the app ran on an 8-hour-old detection, and the retry 35 s later read the same
  cached detection and typed the same path. A start now detects again when the found file changed
  on disk ([Shells and paths](../platforms/shells-and-paths.md)). The 0.69.0 event (2026-12-04) is
  another shape: the head was present, `command_head_since_detection` read `unknown`, and the term
  was in no part of the line the classifier then searched (`other`), and the retry 3 s later
  recovered. A loss inside `Clear-Host` fits that, but the classifier never searched the prelude,
  so `prelude` was added to tell it apart on the next event.

  A shell refusing the line, an agent that started and left, and an agent waiting at a screen need
  different fixes, and every bash launch of Sentry DESKTOP-2J read `unknown`. A class that names a
  cause has no `other_from`. An ending adds `exit_code`, `exit_signal` and, for `abandoned`, `ended_by`
  (`pause`, `kill`, `quit`) and `agent_process` (`present`, `absent`, `unknown`). An `abandoned`
  report from a quit adds `quit_by` (below). A pause or kill's `abandoned` report is sent at the
  PTY's exit, after the kill, so its output is read where the launch is ended, beside
  `agent_process` (`noteAgentProcessBeforeEnd`), and the report uses that read. Read at the exit,
  the row could already be gone (a kill, then a remove, then the exit), and every event of Sentry
  DESKTOP-2N said `not_read`, one of them with `shell_printed=after_launch`. A launch that printed
  nothing posts no read and still says `not_read`. So does one ended just inside
  `LAUNCH_ABANDON_MS` whose exit lands past it with its row already gone. Its ending posted no read,
  since a quick Stop is no failure, and its exit finds no ring.

  A pause or kill's `abandoned` report also says who paused it, `paused_by`: `user` (the Pause
  button), `auto` (the idle pause), `system` (a reconcile or a settings restart), `low_memory`, or
  `none`. A Done move, a column move and a workflow's suspend name nobody, so `none` cannot tell
  them apart, and a kill is always `none`. A pause or kill before the typed line ran is counted,
  not reported, when an earlier launch of the same shell in this run took longer than that to run
  its line (`stoppedBeforeShellsUsualLine`, `agent-launch-report.ts`). Its shell was still loading.
  Sentry DESKTOP-2J came back on 0.67.0 as a zsh paused at 17 s whose instant prompt drew at once,
  while an earlier launch of it had run its line at 19 s. That count is `app_error` with `source:
  agent_launch` and `reason: stopped_before_shells_usual_line`. The slowest time is kept per shell
  path, place and host, in memory for the run, and never sent. A line that ran at or past the 120 s
  start ceiling is not kept. It came from a very slow shell or a machine that slept after the spawn,
  the time cannot say which, and it would keep later stops of that shell from reporting. With no
  earlier launch of the shell to compare against, the stop reports as before. A launch nobody stops still reaches
  `never_started` at its start bound, so a shell that never runs its line is not hidden,
  and a quit is judged as before.
  A report of a session's launch, and its `recovered` report, add `network`: this computer's
  network at the launch's spawn (`launch-network-state.ts`). `offline` when Electron's
  `net.isOnline()` reads false. Otherwise a lookup of `github.com`, the host the updater already
  resolves: `online` when it answers, `no_dns` when the resolver fails the name or does not answer
  in 3 s, or while an earlier lookup still holds the resolver (no second one starts), and
  `unknown` for any other failure, or when the check had not answered by the report.
  The check starts at the spawn and is never waited on, so the retry waits on nothing new.
  `network_at_judge` takes the same reading again when the launch is judged. A report that reads
  the launch's output starts the check beside that read and holds only its Sentry send for the
  answer, at most the lookup's 3 s; the latch, the local line and the read the retry waits on keep
  their timing. A quit that starts during that wait drops the event, as it drops one whose read is
  still out, so the window grows only on a resolver that stalls. A report sent at once (no output
  to read, a quit's `abandoned`, a `recovered`) takes the last answer while it stands, else
  `unknown`, and waits for none.
  Launches share one lookup in flight and reuse an answer for 10 s. The 3 s bound answers the
  check but cannot cancel getaddrinfo, so while a lookup is still out a new check reads `no_dns`
  and starts none: a resolver that stalls for minutes holds one of libuv's threads, not one more
  every 10 s. Only the word leaves, never the host's address or which network. A launch on an SSH
  host (`place=ssh`) sends this computer's reading too. It says whether this end of the link had a
  network, never whether the host could resolve a name. Settings > Privacy lists it under what is
  collected.

  Sentry DESKTOP-2E and 2G on 0.68.0 were a Claude 2.1.334
  `--resume` that read `never_started` on a machine with no working DNS, then its retry's
  `recovered`. The tag is sent, not used to hold the event back: measured on Claude 2.1.335
  (`scripts/probe-claude-startup-screens.js`, the resume cells), a resume whose every request
  went to a proxy that never answers, or to one whose name cannot resolve, still drew its screen
  and ran SessionStart and its status line within 2.1 s. A proxy cannot stand in for a system
  resolver that stalls inside getaddrinfo, or for a signed-in account's startup, so what held
  2E's launch is not yet known.
  `never_started`, the `recovered` report of its retry and every `retry_outcome` carry `typed_line_s`, the time from the
  spawn to the shell running the typed line (`agent_session_id` above has its buckets, `not_run` for
  a line that never ran). It was added because DESKTOP-2E on 0.74.0 could only be read off its breadcrumbs. Its
  `60-300` bucket does not tell a line that ran at 72 s from one at 100 s.
  `never_started` adds `start_wait_s`, the time from the spawn to the judgment: `under_120`, `120_150`,
  `150_180`, `180_240`, `over_240` or `unknown`. A launch whose shell never ran the line is judged at 4
  minutes (`over_240`), or from 2 minutes once its output shows the shell stopped and has been quiet for 60 s
  ([Agent absence sweep](../architecture/sessions/agent-absence-sweep.md#a-board-launchs-start-bound)).
  The seconds buckets above read both as one value. It is one `error`, sent when the wait ends. Nothing is
  sent at 2 minutes for a launch still being waited on.
  `never_started` adds `judge` (`sweep`, `timer`, `prompt_back`, `id_ceiling`). `id_ceiling` is a launch the session-id report found still running at its ceiling with its typed line never run, which also carries that report's tags and `host_gap` (`agent_session_id` above, Sentry DESKTOP-36 on 0.69.0 and 0.75.0). A launch on an SSH host judged on its output sends `sweep` though no sweep ran, with no `agent_process` tag and a `typed_line_bytes` of 0. One judged because its output read `other` and the shell's prompt came back after the typed line (`other_from=agent_exited`, Sentry DESKTOP-2E) sends `prompt_back`. An `agent_exited` report with cause
  `no_conversation` carries this list, read when the report is made and before its output is read, with the `agent_session_id` report's
  tags over it, which win where both name a fact (`agent`, `agent_cli_version`, `start_path`,
  `shell`), then `output_class`, `other_from` and `clear_shape` as above, `exit_code` (`unknown` with
  none on the row) and `exit_by` (`pty`, or `sweep` for a shell the agent-absence sweep retired,
  whose code the retirement masks to 0). A Design agent that was gone before it reached its input
  box reports `agent_exited` too (`SessionManager.noteDesignAgentExitedAtStart`, with `start_path`
  `design_agent`), since its start is refused with a `RefusalError` and refusals never report. Its
  `exit_by` can be `agent`: the CLI left and its shell is still up, so there is no `exit_code`. When
  a message was waiting it is an `error`. When the agent was only being started as the view opened,
  it is a `warning` with `unwatched` as a last fingerprint word and its own latch, so it neither
  spends nor lowers the report of a start someone waited on. Until Sentry DESKTOP-4Z it had none of the last four, and
  could not say why the agent left. On 0.63.0 it said `no_such_file`, cmd's "cannot find the path",
  and still could not say whose path, because it had no `command_head` or `launcher`. Its output is
  read when the ceiling settles it, minutes after the exit, because the host keeps an exited
  session's output until its row is removed. A row that is gone, or a ring a restarted host no
  longer holds, reads `not_read`, and a read that fails `unreadable`; either way it is sent. Its
  cause stays `no_conversation` whatever the class, so one issue holds them all. On 0.64.0 it said
  `command_head=present` beside `no_such_file` under PowerShell, so cmd ran only because the head
  is a `.cmd` shim and a path its chain names was gone. Nothing had read the shim, because the
  4271-byte line was typed whole. So an `agent_exited`, `never_started`, `abandoned` or `start_stalled` report on Windows whose
  class is `no_such_file`, `exec_format`, `file_in_use` or `permission_denied`, or
  `command_not_found` with an `unrecognized_term` of `shim_program` or
  `other`, and whose head is a `.cmd`, `.bat` or `.ps1` shim (`isNpmShimCandidate`) on this disk (no WSL
  shell, no SSH host, no CLI run on another host through `cliTarget`) reads the shim when it reports (`batchShimReportTagsOf`). `batch_shim` is its give-up word as above, or
  `resolves` for a shim this would start directly, with `batch_shim_shape`, `batch_shim_arguments`,
  `batch_shim_starts`, `batch_shim_lines`, `batch_shim_ps1`, `shim_target`, `shim_target_kind`, `batch_shim_variable` and `batch_shim_variable_name` as for a
  refusal (below). `shim_program_state` says what is at that program's path when the report is sent
  (`shimProgramStateOf`): `whole`, `not_a_program` (a file with no Windows program header, as the
  placeholder), `missing`, `set_aside` (missing, with the copy an updater renamed to
  `<program>.old.<time>` still beside it), `unreadable`, or `unknown` for a shim that names no program
  of its own. A `.ps1` head the batch reader cannot follow sends the state alone, since that
  reader's give-up word is about batch files. After a launch that could not start the program, `whole` is an update that has
  since ended and `set_aside` one that was cut short, which nothing finishes. This read expands a shim's `%NAME%` against the environment its launch read it
  against: main's, with the adapter's variables on top (`ManagedSession.adapterEnv`, kept in main and
  never sent), so a `SET` that names a variable only the adapter adds reads `resolves` here too. `target_missing` alone says an
  npm-shaped shim's own target is gone, and with `absolute_path` or `env_var_path` and
  `shim_target=missing` it says a wrapper points at a file that is gone. Fixed words only, never the
  shim's text or a path.
  On 0.65.0 DESKTOP-4Z said `batch_shim=resolves`, so the shim was readable and its target was on
  disk, and the line was 6629 bytes, under cmd's 7000-byte typed budget. The path was not missing.
  Codex's `hooks.state` trust keys are spelled `C:\<session-flags>\config.toml:...` on Windows, and
  PowerShell re-quotes a native argument only when it holds whitespace, so the value reached the
  shim's cmd bare and cmd read `<session-flags...` as an input redirect: "The system cannot find the
  file specified." and no agent. Measured with an npm-style shim that prints its argv, under Windows
  PowerShell 5.1, pwsh 7 and Git Bash alike: the value failed every time, and arrived intact with a
  space in it, without its `<` and `>`, or with node at the head. That `hooks.state` was on that
  event's line is inferred from its length. The PTY tracker's stand-in for cmd's one line is what
  read as an agent that ran (`agent_ran_by` now says `synthetic_event`). So a PowerShell or Git Bash
  line with a `.cmd` head whose arguments cmd would act on (any of `< > & | ^ %` in a value with no
  space, or a `%` in a quoted one, with every value bare once one holds a `"`, `cmdWouldActOn`)
  now starts what the shim would
  have, node and its script (`typed_route` `shim_direct`), at any length, and one whose shim cannot be
  read is refused before its PTY (below). A preflight report
  adds `error_type` and `errno` when the error has them, and `start_refused_reason` for a start
  refused before it had a PTY (`AgentStartRefusedError`): `worktree-missing` or `folder-missing`
  for a gone folder. The folder's path is redacted, so this tag is what tells a gone worktree from
  a gone project folder (Sentry DESKTOP-2P could not). A step that failed on a pty host request
  with no answer reads `cause: host_timeout` or `host_exited` whatever step it was, and a timeout
  adds `host_method`, `timer_late` and `host_held` as at `pty_spawn` (below). A timed-out `exec`
  (a child the host starts for main, such as a CLI version check) adds `exec_queue_at_send` and
  `exec_queue_at_timeout`: how many other exec requests main was waiting on when it was sent and
  when it timed out (`0`, `1`, `2-4`, `5+`). The host starts every exec on its one spawn worker, so
  a deep queue is a wait the synchronous spawn reasoning does not cover. The count is exec requests
  only. The same worker also starts every CLI run and every git start on a task's lifecycle
  (`spawnOffMainCli`), which are commands with no answer for main to wait on, so `0` means no exec
  ahead of it, not an idle worker. It is claimed at once
  and sent after `HOST_STDERR_SETTLE_MS`, with no late answer to wait for. One of DESKTOP-2P's two 0.64.0
  events was a `PtyHostTimeoutError` filed as `agent_start`, which could not say which request its
  start waited on. Traced at the code that ships this: on a local project every pty host request
  inside that step is caught or answers as a failed spawn, so the timeout most likely came from an
  SSH host's helper call (method `remote`). A helper request that named no wait got the transport's
  15 s, under the link's own 30 s, so main gave up first with a bare `PtyHostTimeoutError` before
  the link's `HostRequestUnansweredError` could name the call. `PtyHostClient.remote` now waits the
  link's wait plus a grace for every helper request (`LINK_REQUEST_TIMEOUT_MS`), and so do a spawn
  on a host, taking sessions back and each read of a host's session. The 0.64.0 events
  had no `place` tag to confirm the host. A `.cmd` head a launch had to step around and
  could not read (`AgentBatchShimUnresolvedError`) adds `batch_shim_refused_for`: `too_long` for a
  line past cmd's budget (card reason `prompt-too-long`) or `cmd_operator` for arguments cmd would act
  on (card reason `shim-unreadable`, DESKTOP-4Z). A command too long for its shell
  (`AgentCommandTooLongError`) is refused by design and its card says `prompt-too-long`, so
  `reportPreflightFailure` counts it as `spawn_failed` and sends nothing, on every path, and spends
  no key (Sentry DESKTOP-3Z spent the run's one OpenCode resume key on one). An agent set to run
  on a remote server with no server URL (`resolveExecutionTarget`,
  `src/main/agent/shared/execution-target.ts`) throws a `UserConfigurationError` whose message
  names Settings > Agent: a setting the user left empty, so it counts `spawn_failed` and sends
  nothing (Sentry DESKTOP-2P and DESKTOP-3Z on 0.72.0 were that throw filed as a defect). A remote start its
  host's link refused (`isRemoteLinkRefusal`: a `HostUnreachableError` or `UnsupportedOnHostError`,
  or a `HostRequestUnansweredError` whose `code` is `HOST_LINK_STOPPED` or `HOST_LINK_DOWN`, bare or
  as the `cause` of a wrapper) goes the same way at `preflight`, and at `pty_spawn` `recordSpawnFailure` keeps its
  `app_error` count and files nothing. That is the host's state, and the router's sentence named the
  host's id. A stopped link is a Remove, a quit or a reconnect with the request out, and it is
  matched by name and code, never the message. Sentry DESKTOP-4N's earlier events were a
  `HostUnreachableError`, sent renamed as `AgentLaunchPreflightError (worktree_other)`, and its
  0.69.0 event a `pathPresence` that sat out its 30 s while the link was reconnecting, which the
  link now rejects as `HOST_LINK_DOWN`. A request whose wait ran out on a link that was up
  (`HOST_NO_ANSWER`) is still filed, since a host too slow for its wait is ours to look at. It adds
  `host_method` (the helper method, a fixed word `RemoteHostService.sendHelper` stamps on main's
  side), `ran_for` (a seconds bucket from the launch buckets, which reach `60-300` and `>300`),
  `link_state` (main's own view of the link over the wait, from the `remote-link` events it hears:
  `connected` throughout, `dropped` and back, `down` at the end, or `unknown` with no report yet), and
  `errno: HOST_NO_ANSWER` from the code. `link_state` checks the link's own split: a `down` on a
  `HOST_NO_ANSWER` event would say the split is wrong. Two tags come from the link itself, each
  `yes` or `no`: `host_gap` (a drop lost part of the host's stream during the wait, or the program on the host restarted) and
  `host_took_request` (the host acknowledged the request). Sentry DESKTOP-7F read `connected` and
  nothing said its answer had been sent and lost. An event with `host_gap: no` has another cause. A
  request whose answer a drop lost is filed with the same tags and `errno: HOST_REPLY_LOST`. The same wait at
  a host step of the spawn (the relay's registration, or the spawn on the host) reaches `recordSpawnFailure` at `pty_spawn`,
  which sends the same tags (a spawn sends no `link_state`) and `errno` under the cause `host_no_answer`,
  as a `RemoteHostNoAnswerError` from its own line with a fixed message, and keeps its `app_error`
  count. Sentry DESKTOP-78, a `writeFiles` registration at startup recovery, read `other` with none
  of them and grouped with every plain spawn failure (`isHostNoAnswerError` matches it by name and
  code). A lost answer at a host step is filed there too, as a `RemoteHostReplyLostError` under the
  cause `host_reply_lost`. DESKTOP-4N's newest 0.64.0 event was a `HostRequestUnansweredError`
  at `worktree_other`, and its breadcrumbs show the host timing out other requests in the minutes
  before it, so it was most likely that wait, which still files. The remote worktree create already
  waits 240 s (`CREATE_TIMEOUT_MS`), so no wait changed. It is not every `isExpectedFailure` class:
  `AgentCwdMissingError` is one, and a gone folder is reported here on purpose. A preflight failure
  once shutdown has begun sends nothing, counts no `spawn_failed` and writes one local
  `[AGENT-LAUNCH] ... shutdown=yes` line, whatever the error: the spawn
  refuses itself then (`Cannot spawn session during shutdown`), and a quit takes a host's links down
  under starts still running. Sentry DESKTOP-4V was a Command Terminal start that an update's
  `quitAndInstall` overtook. In any shell, a launch
  past cmd's typed budget whose `.cmd` shim cannot be read past
  (`AgentBatchShimUnresolvedError`) is refused before its PTY with the same card reason as a command
  too long, but unlike one it is reported, under the cause `batch_shim_unresolved` whichever path
  started it, because the gap is the launcher's. `batch_shim` names why
  the shim gave up (`unreadable`, `unparsed`, `target_missing`, `target_batch` for a chain of
  shims past `MAX_SHIM_HOPS` or a `.cmd` a wrapper hands to another program, `target_ps1`,
  `target_extensionless`, `target_other`, `node_path`, `own_setup` for a wrapper, or a shim before
  it, that sets a variable of its own that cannot be carried, or a wrapper that runs any other
  command beside its start, such as a `call` or a `cd`).
  With `unparsed`, `batch_shim_shape` says what the program line of the shim that gave up looked
  like (`batchShimShapeOf`), read from its text and never the text itself: `absolute_path` (a quoted
  target that names its drive or share), `env_var_path` (a quoted target under a `%NAME%` other than
  the shim's folder, a `.cmd` or `.bat` included when it is the only word before `%*`),
  `unquoted_shim_folder`, `unquoted_program`, `calls_batch` (a `call`, or any other
  `.cmd` or `.bat` program), `no_program_line` (no line passes `%*` on) or `other`.
  Each `%NAME%` in a wrapper's target is expanded as cmd would expand it (`expandedWrapperPath`), so
  `env_var_path` names a refusal only where that was not enough. `unparsed` with `env_var_path` and no
  `shim_target` means the target could not be known: a name with no value in the spawn's environment
  or the shim's own `SET`s, `%NAME:~0,3%`, `%NAME:a=b%`, a `!` or `^` anywhere after the leading
  `%NAME%` (a target that starts with `!NAME!` is `other`), a value that holds a `%` or a `"`, or a
  result that names no drive or share. `own_setup` with `env_var_path` and no `shim_target` means a
  `SET` of the shim's own could not be carried, which `batch_shim_variable` names. With `shim_target`,
  the variables were expanded and the target was refused as an `absolute_path` one is. Before
  this, DESKTOP-3Y came back on 0.77.0 as a Codex launcher that was `unparsed` with `env_var_path`.
  A `no_program_line` launcher adds three more (`launcherDetailOf`). `batch_shim_arguments` is how it
  hands its arguments on: `shift_loop` (a `SHIFT`, whatever else it reads), `numbered` (`%1` to
  `%9`) or `none`. `batch_shim_starts` is the first of these, in this order, that any of its commands
  starts: `powershell` (`powershell`, `pwsh` or a `.ps1`), `node` (node, or a `.js`, `.mjs` or `.cjs`),
  `exe` (a program named with its `.exe`), `other` (another batch file, a bare name or a `%NAME%`) or
  `none`. `batch_shim_lines` is how many of its lines are not blank (`0`, `1-9`, `10-49`, `50+`).
  DESKTOP-3Y came back on 0.72.0 as a Codex launcher that was `no_program_line` and nothing more.
  An `absolute_path` or `env_var_path` wrapper is read further (`wrapperOutcome`) and keeps that
  shape on whatever word it gives up with. When its target is known, it adds `shim_target` (`present` or
  `missing`, one `existsSync` of the expanded target) and `shim_target_kind` (`exe`, `script_js`,
  `ps1`, `batch`, `extensionless` or `other`, by the target's extension). `unparsed` with
  `absolute_path` then means a line this does not repeat exactly: a `%NAME%` inside the target that
  cannot be expanded (with no `shim_target` tags), a runner or a flag in front of the `.exe`, anything after `%*`, two
  different starts, or a named `node.exe` that is not on disk.
  With `target_ps1`, `batch_shim_ps1` says which of `powerShellLaunchOf`'s refusals it was
  (`BatchShimPs1Refusal`): `own_variable` (a shim of the chain sets a variable of its own that
  cannot be carried into the direct start),
  `no_start_line` (no line hands the arguments to the script), `after_script` (an argument or a
  second command after it), `inside_quotes`, `no_program` (the script called with no program, npm's
  shim for a `.ps1` with no shebang), `unquotable_flag`, `unset_variable` (a `%NAME%` program
  with no value), `other_program` (not `pwsh` or `powershell`), `program_not_full_path` (relative,
  no drive, or a name that cannot be expanded), `two_starts` (other flags, another PowerShell or another
  path on a second line) or `program_missing` (a named path not on disk, with no bare name).
  Sentry DESKTOP-3R saw only the typed refusal, 30 to 60 s later, and could not say which shim, and
  DESKTOP-3Y's one `target_not_script` covered every target that was not a program or a script.
  DESKTOP-3Y came back on 0.63.0 as a Claude shim that was `unparsed` and nothing more, and on
  0.64.0 as `target_ps1` and nothing more, after #1119 had started a `.ps1` through the PowerShell
  its shim names. `batch_shim_ps1` is what says which shape to support next. On 0.65.0 it came back
  as `unparsed` with `absolute_path`: a Claude wrapper that quotes its target in full. Such a
  wrapper now starts an `.exe` that is its program, a Node script behind a node, or a `.ps1` through
  its PowerShell, and one that still cannot be started names its target with `shim_target` and
  `shim_target_kind`.
  On 0.66.0 it came back as `target_ps1` with `own_variable`: a Claude `.cmd` that sets a variable
  before its `.ps1`, from the install #1229 described, and that tag could not say which `SET` it
  was. A variable the chain sets is now carried into the direct start when its value can be known
  ([Shells and paths](../platforms/shells-and-paths.md)). For one that cannot (an `own_variable`,
  or an `own_setup` a variable caused), `batch_shim_variable` names the shape of the first such
  `SET` (`BatchShimVariableShape`): `conditional` (in a block, an `IF`, `FOR` or `ELSE`, after `&&`
  or `||`, or after a `GOTO`, `CALL :label`, label or `EXIT`), `switch` (`/A` or `/P`),
  `delayed_expansion` (a `!` in the value), `unresolved_reference` (`%1`, `%~f0`, `%NAME:a=b%`, a
  name set nowhere, or one the chain unset), `caret_or_quote` (a `^` or inner `"`), `pipe` (either
  side of a `|`), `paren_cut` (a bare value ended by a block's parenthesis), `redirect` (a `<` or
  `>` in a bare value), `odd_name` (a name with a space, `%`, `!`, `^` or `"`), `empty_value` (an
  unset of `PATH`, `SystemRoot`, `ComSpec` or `windir`), `embedded_set` (a `CALL SET`) or
  `dp0_reassigned` (a `dp0` that is not the shim's folder). `other` is left for a shape none of
  these names. On 0.72.0 it came back as `other` with `agent=none`, when `other` covered seven of
  these shapes and every empty value. An empty value is now carried as an unset unless it is one of
  the four `empty_value` names. `batch_shim_variable_name` is `path` when it sets `PATH`,
  else `other`. Both are fixed words, and the variable's name and value never leave. `own_variable`
  was checked before the shim's PowerShell was read, so with the variable carried this install may
  next report another `batch_shim_ps1` word (`no_program`, `two_starts`). That is the next shape,
  not this fix failing. On 0.75.0 it came back as `target_extensionless` for Kilo, whose `bin/kilo`
  is a node script. Such a target now starts through node when the shim's own line hands it to node,
  so `target_extensionless` means the shim does not plainly hand it to node. No line passes the
  arguments on to it, or it sits inside a longer quoted string. Or the line names another program,
  none, two different starts, a program variable with no value, a node path that is not on
  disk or cannot be resolved in full, or node with something a direct start would drop or does not
  repeat, such as a `--name=value` flag. A refused start's `agent` is the agent the spawn was
  starting (`AgentStartRefusedError.agentName`, set by `performSpawn`), and the caller's only when
  the error names none: a board Resume on the project's default agent passes none, which read `none`. A
  Post-Worktree Script failure (`WorktreeSetupScriptError`) adds how the script ended, from
  `spawnWithAbort`'s fields: `script_signal` (a `SIG` name, for a script something else killed),
  `timed_out` (`yes`, `no`) and `script_exit` (an exit code the script did not choose, such as
  libuv's negative one for a shell that never started). Sentry DESKTOP-3D had none and could not
  tell an exit from a kill. On 0.72.0 it answered: the user's script exited 1. So a script that ran
  and exited non-zero by itself (`isPlainSetupScriptExit`) now counts as `spawn_failed` and sends
  nothing. A branch switch, which makes a worktree with no start, sends nothing for one either
  (`isExpectedFailure`). A signal, the timeout, an errno and a Windows status that ended the shell
  (0xC0000000 to 0xCFFFFFFF, such as a closed console) are still reported, since each can be
  Kangentic's.

  A report on a resuming session adds what the resume check read before it
  (`assessResumeConversationWithEvidence`, `src/main/transition-engine/resume-conversation-guard.ts`),
  because a `conversation_missing` after an `unknown` verdict could not say which of the check's
  paths it took (Sentry DESKTOP-2M). `resume_turns` (`yes`, `no`) is whether any record of the
  lineage showed a turn. `resume_agent_report` (`status`, `session_start`, `none`) is the
  agent-written report the check read first. `resume_transcript` (`on_disk`, `missing`,
  `not_reported`, `unknown`) is a stat of the transcript the agent reported, or else the newest
  one a record kept. `unknown` there is a stat that failed with anything but ENOENT. An `on_disk`
  transcript adds two facts where the agent's adapter reads them (`describeResumeTranscript`, Claude
  today). `resume_transcript_folder` (`cwd`, `other`, `unknown`) is whether it is in the folder the
  CLI's own resume from the spawn's cwd reads, by that folder's name, so another account's home does
  not read as `other`. `resume_transcript_messages` (`yes`, `no`, `unknown`) is whether it holds a
  message, from its first 64 KB, where `no` needs the whole file read. Sentry DESKTOP-7D was refused
  with its transcript on disk and every other tag saying the resume should have worked. Neither
  fact decides the resume, and an SSH host's transcript has neither. `resume_cwd`
  (`same`, `moved`, `unknown`) is whether the spawn runs in the cwd the conversation last ran in.
  `resume_account` (`same`, `changed`, `none`, from `resumeAccountMatch` in
  `src/main/accounts/account-service.ts`) is whether the spawn runs on the account the
  conversation was written on. An override, or a signed-out or `replaced` conversation account, puts a resume on
  another account, whose config folder holds no such conversation. `changed` says the accounts
  differ, not that the difference lost the conversation. `none` is an agent with no accounts.
  `resume_gone_check` is which step of the adapter's proof that the conversation is gone refused
  (`ConversationGoneRefusal`, Claude today), sent only when the check asked for the proof and it did
  not hold: `no_path` (no reported path this computer can look up), `recorded_path` (the recorded
  file is there, or its absence is not proven), `running_home` (the home this resume runs in may
  hold it), `other_home` (another home does), `root_unreadable` (a projects folder could not be
  listed), `no_root` (neither projects folder exists, so nothing was searched) or `error` (the proof
  threw). Sentry DESKTOP-7D's events fit two of these and could not say which. It decides nothing.
  `resume_previous_end` is how the session being resumed had ended, off its record
  (`ResumedSessionEnd`): `paused_user`, `paused_system`, `paused_auto` or `paused_low_memory` by who
  paused it, `paused` for a pause that names nobody, `exited_ok`, `exited_error` or `exited` by its
  exit code, `orphaned`, `running` or `queued`. It is left out when no record says. Startup writes
  before it resumes, so a session a crash cut off reads `orphaned`, or `paused_system` with auto-resume
  off. DESKTOP-7D resumed a conversation nobody had spoken in, and nothing said how its session ended.
  None of these tags carries a path or an account id. The stat runs after the cwd migration, so
  `resume_cwd: moved` with `resume_transcript: missing` can be a file the migration moved, not a
  deleted conversation. Only the two task spawn chokepoints run the check, so a workflow agent's
  resume and a Command Terminal's Earlier conversation carry no `resume_*` tags.

  `command_head_since_detection` says whether the command head still resolves to the file
  detection found. `src/main/agent/shared/cli-identity.ts` compares the real path, device, inode,
  size and modified time. A link repointed at another version reads `changed`, and so does a file
  replaced or rewritten. A path that no longer resolves reads `changed` too, and `missing` on
  `command_head`. It reads `unknown` where detection recorded nothing for the path: a sibling shim
  swapped in on Windows, a bare name, a WSL shell. A spawn now detects again when its cached path
  reads `changed`, and that re-detection records the new file, so a report for a launch after it
  compares against the new record. A `changed` report is then a file replaced between the spawn's
  detection and the report.

  `agent_process` says whether the shell still had an agent under it when the launch was ended:
  `present` is a CLI that ran and stayed silent past the abandon bound, `absent` a command that had
  already ended. It means what the agent-absence sweep means by an agent, any descendant of the
  shell but a console host. Main reads it from the pty host's process table where it decides to
  end the launch (`noteAgentProcessBeforeEnd`, in `kill()` and `suspend()`), before the kill or the
  exit sequence reaches the agent, and never waits for it: read at the exit, the hangup would
  already have ended a live agent. On Windows the kill can still end the shell before the listing
  is taken (both kills of Sentry DESKTOP-2J and 76 on 0.72.0 read `unknown`). A listing without the
  shell reads `present` when it holds a child the pty host vouches for by its creation time, and
  `unknown` otherwise, never `absent`
  ([Agent absence sweep](../architecture/sessions/agent-absence-sweep.md)). It also reads `unknown`
  when the read fails, for a WSL shell, and for a quit, where nothing can read. It also reads
  `unknown` for a launch ended just short of the abandon bound whose exit lands past it: the read
  is posted only for a launch already past the bound, so a quick Stop costs no listing.

  Every output class rests on lines a real shell printed, never on wording from memory:
  `tests/unit/typed-launch-round-trip.test.ts` types each failure into each shell CI runs and pins
  the line it printed: bash 5.2, zsh 5.9, fish 3.7.0 and nushell 0.116.0, as CI's Ubuntu 24.04
  runs them, and zsh 5.9 with BSD `cat` on a macOS runner. nushell never names an exec format
  error: it hands such a file to `/bin/sh`, which reads its first bytes as a command not found, so
  that case stays `other` there. macOS differs from Linux in three ways. BSD `cat` leaves the path
  unquoted. The long `/private/var/folders/...` temp path wraps zsh's job line, so what is left
  once zsh's redraw is read out is just `zsh: killed` or `zsh: segmentation fault`, and the shapes
  take the command text as optional. macOS prints no `(core dumped)`. PowerShell's missing
  `launch.ps1` was measured on Windows, where no launcher is used. POSIX pwsh, the one that uses
  it, has no round trip in CI yet.

  Every value is fixed. A command holds the task's prompt and scrollback can hold secrets, so the
  last output is classified in main and only the class leaves. It is the launch's own output, never
  the ring a retry or resume carried over from the session it replaced (`getLaunchOutput`). The classifier anchors on how a shell
  words a failure, so text the shell echoed, such as a task titled "fix permission denied", cannot
  match. Detection keeps whatever a CLI printed, so `agent_cli_version` must look like a version or
  it reads `unknown`. The launcher's path stays in main, and only whether it still exists leaves.
  Git writes branch names into its errors, and branches are named after tasks, so a worktree or
  checkout report sends a fixed message and a `cause`. A checkout sends `checkout`. A worktree sends
  what it failed on, read in main from git's own `fatal:` line (`worktreeFailureCause`,
  `src/main/git/worktree-errors.ts`): `worktree_smudge_filter` (a required filter such as Git LFS
  failed on a file), `worktree_invalid_path` (a file name this computer cannot store),
  `worktree_branch_checked_out`, `worktree_branch_exists`,
  `worktree_path_registered` (the folder is gone and git still lists it. A creation prunes and tries
  once more, so this is a refusal the prune did not clear, Sentry DESKTOP-8M),
  `worktree_path_locked` (the same, on a worktree somebody locked, which no prune clears. Sent as
  `worktree_other` before it had a name, and one candidate for Sentry DESKTOP-4N's),
  `worktree_path_exists`, `worktree_invalid_reference`,
  `worktree_invalid_branch_name`, `worktree_ref_lock`, `worktree_not_a_repository`,
  `worktree_xcode_license`, `worktree_permission`, `worktree_no_space`, or `worktree_other`. Three come from a type instead:
  `stale_directory` (a folder that would not clear), `worktree_setup_script` (the Post-Worktree
  Script failed, `WorktreeSetupScriptError`, reported unless it exited non-zero by itself) and `project_folder_missing`. That last one is a
  project folder that was moved, deleted or is on a drive that is not connected
  (`ProjectFolderMissingError`, Sentry DESKTOP-4N). It is a `UserConfigurationError`, so it counts
  `spawn_failed` with that reason and sends no event. A local project only: a host project's folder
  here is a stand-in, which never proves the host's folder gone. Each phrase was read off real git, and
  `tests/unit/worktree-failure-cause-real-git.test.ts` produces each one, except the full disk,
  which no test can make, and the Xcode license. Every other failed git command the git client runs (`runGitCommand`,
  local or on an SSH host) throws a `GitCommandError` (`src/main/git/git-command-error.ts`), whose
  `gitCause` any handled report sends as the `git_cause` tag: `smudge_filter` and `invalid_path`
  (as above), `unknown_revision` (a revision that
  names nothing, such as the HEAD of a repository with no commits), `missing_object` (a full hash
  the repository no longer holds), `unreadable_object` (an object whose file is damaged, empty or
  gone), `no_merge_base` (a three-dot diff of two branches that share no commit), `broken_ref` (a ref that names an object the repository does
  not hold, which fails a read that parses every listed ref's object, Sentry DESKTOP-6B),
  `corrupt_packed_refs` and `bad_config` (a line git cannot parse in `packed-refs` or in a config file),
  `not_a_repository`, `broken_gitfile` (a worktree's `.git`
  file that is empty, names no folder, or names a folder holding no repository, which an older git
  words as `gitfile does not point to a valid repository`), `newer_repository_format` (a repository a newer git
  wrote: `fatal: unknown repository extension found:` for an `extensions.*` key this git does not
  know, or `fatal: Expected git repo version <= 1, found 2`), `dubious_ownership`, `xcode_license`, `ref_lock`,
  `index_lock`, `corrupt_index`, `permission`, `no_space`, `launcher_failed`, or `other`. It is read
  from git's stderr only, since a failed `show` can print file text first, and
  `tests/unit/git-failure-cause-real-git.test.ts` produces each phrase but the full disk, the
  launcher's, the Xcode license's, and the filter's and unstorable name's, which the worktree test above produces.
  A filter writes to the same stderr as git and can say any other cause's words, so git's line for
  it is tried first. That line names the file and the filter, and neither is captured or sent.

  `xcode_license` is a Mac still waiting for its Xcode license to be accepted. macOS's `git` is a
  stand-in that starts Xcode's, and until then it runs nothing, exits 69 and prints Apple's words:
  `You have not agreed to the Xcode license agreements`, or `Agreeing to the Xcode/iOS license
  requires admin privileges` for a user who is no admin. The words decide, never the platform and the
  exit code. They come from public bug reports, one of them for `git --version` with exit 69, because
  no test can produce them. Sentry DESKTOP-67, 8Y, 8Q, 91 and 92 all exited 69 on macOS. Their events
  held no text, so this is the likely cause and not a proven one. It is the user's setup, so nothing
  reports it: not the branch list, whose picker shows the text, not the churn write, not a
  `branch -D`, not a relocated project's `worktree repair`, and not a start, which counts `spawn_failed` and shows the text in its notice.
  An exit 69 with other words still reports, its `git_stderr` says what kind of text it had, and the
  picker shows that text too.

  `launcher_failed` is `error launching git:` from Git for Windows' `cmd\git.exe`, the small launcher
  on PATH that starts the real git beside it. Only that prefix is matched, because Windows writes the
  rest and may translate it. It is a report and not the user's setup, unlike `GitNotOnPathError` below,
  where PATH proves there is no git. It fits the exit 1 events of Sentry DESKTOP-67 (a branch list)
  and DESKTOP-6B (`refs_read`), and is proven for neither, so skipping it would hide the event that
  settles it. For 6B no earlier git call in the read had to work: a full sha starts no git, the sha can
  come from the task's row, and the reads before it swallow their own failures. So nothing there counts
  against the launcher. 6B's exit 128 event is git's own refusal and something else.
  Every `GitCommandError` also carries `gitSubcommand`, which a report sends as `git_subcommand`:
  the first word of the command after git's global options (`-C`, `-c`, `--git-dir` and the rest
  that take a value), read against a fixed list of the commands Kangentic runs (`status`, `diff`,
  `merge-base`, `rev-parse`, `worktree` and so on), else `other`, or `unknown` for an error built
  without its arguments. It is in the chokepoint latch key beside `git_cause`, since every git
  failure throws from one line.

  A local git that could not start at all rejects with a string `code: 'ENOENT'` (the child never
  ran). When the folder it ran in is still there, `runGitCommand` asks where git is on PATH
  (`gitBinaryOnPath`, `src/main/git/git-detector.ts`, the same `which` lookup the git detector
  uses, run only on this failure). No git on PATH throws `GitNotOnPathError`, a
  `UserConfigurationError` that keeps the spawn error's message and `code`: a user's setup, so the
  churn read, the branch list and every other chokepoint skip it, and a launch counts it as
  `spawn_failed`. A git that is on PATH and still could not start keeps reporting, with a
  `git_binary` tag read from the found file's extension alone, never its path: `exe` (`.exe` or `.com`,
  or no extension off Windows), `script_shim` (`.cmd` or `.bat`) or `other`. It is in the latch key
  beside `git_subcommand`. Sentry DESKTOP-5S on 0.72.0 was a churn read's `spawn git ENOENT` in a
  folder that was there, with nothing to say which. Probed on Windows 11 with a scratch folder holding
  only `git.cmd` on PATH: `which` finds the shim and `execFile('git')` fails ENOENT, because
  `execFile` never starts a `.cmd`. So a git installed only as a shim (scoop, a version manager)
  reads `script_shim`. Starting git through its shim is its own change and is not made here.
  `tests/unit/error-reporting-session-steps-behavior.test.ts` and
  `error-reporting-ipc-misc-behavior.test.ts` run both outcomes through the real churn read and
  branch list. A git the OS refuses to start for another reason (EACCES, EPERM) reports too, with no
  `git_binary`, and the base branch picker shows the spawn error's text.

  Sentry DESKTOP-5N, a churn read's `git status` that exited 128 with `git_cause=other`, was
  probed with the churn read's exact arguments in a linked worktree on git 2.51.0 (the same test
  file): a worktree whose admin folder under `.git/worktrees/` is gone, and a `.git` file naming a
  folder that is not a repository, both read `fatal: not a git repository:` on git 2.51
  (`not_a_repository`) and `fatal: gitfile does not point to a valid repository:` on CI's older
  git, which read `other` until it joined `broken_gitfile`;
  an index with a required extension this git does not know reads `corrupt_index` (`error: index
  uses <ext> extension, which we do not understand`, then `fatal: index file corrupt`); an index
  entry whose blob is gone does not fail `git status` at all, which compares hashes and never
  reads the blob; and only the newer repository format read `other`, which is now its own cause.
  The incident's line may be none of these, so the next event's `git_subcommand` and `git_cause`
  are what settle it.
  A preflight event sends `git_cause` too, read from the error or the one it wraps
  (`errorShapeTags`, `src/main/pty/agent-launch-report.ts`). It and every handled report
  (`gitOsReasonOf`, `src/main/analytics/handled-report.ts`) send `git_os_reason` beside it: the
  reason the OS gave, read off the end of git's own `error:` or `fatal:` line (`gitOsReason`), with
  `error:` lines read first because git puts the OS reason there and a summary on the `fatal:`
  after it. Its values are `filename_too_long`, `no_such_file`, `not_a_directory`,
  `is_a_directory`, `file_exists`, `directory_not_empty`, `invalid_argument`, `read_only`, `busy`,
  `too_many_open_files`, `io_error`, or `other`. A Windows `git worktree add` that read
  `worktree_other` with nothing else (Sentry DESKTOP-4N) now says which.
  Both also send `git_stderr` (`gitStderrKind`), what kind of text git wrote. `fatal_line` and
  `error_line` are git's own line in English, so beside `git_cause=other` a phrase is missing here.
  `other_text` is neither: a git in another language, or another program in git's place. `empty` is
  nothing but white space. No stderr at all never gets this far, because `runGitCommand` reads that
  exit as an answer and not a failure. Sentry DESKTOP-8P, 4N and 8Q read `other` for the cause and
  the OS reason, which could not say whether there was anything to read.
  A launch report also sends `git_subcommand`, `git_exit_code` (`exit_code` is the agent's own exit
  there) and, for a local `worktree add` that failed, `worktree_left`: what was at the worktree's path when git
  exited, read before any cleanup (`src/main/git/worktree-add.ts`). `none` is no folder or an empty
  one, `partial` a folder git does not list as a finished worktree, `modified` a listed worktree on
  another branch or with changed files, and `unknown` a check that failed or a folder that was there
  before the add. All six tags stay out of a launch report's latch key and of every fingerprint.
  A `worktree add`, `switch -c` or `checkout` that exits non-zero after it finished, which is what a
  failing `post-checkout` hook makes it do, is no failure: the start goes on and nothing is sent.
  Main logs one `[WORKTREE] git <command> exited` line with the end of git's output, on this computer only,
  because a hook's output is the project's text.
  `permission` and `worktree_permission` match git's own `fatal:` or `error:` line ending in the
  OS's "Permission denied", so ssh's refused login and a `warning:` about a file git skipped read
  `other`. A git
  that prints another language reads `other`. Sentry DESKTOP-4A was `git:diffFiles` failing with
  only `Error` to go on. Its cause turned out to be a repository with no commits, where the
  Changes panel now diffs against the empty tree. Sentry DESKTOP-6E was `git:taskChanges` and
  `git:diffFiles` meeting a folder that was gone. Those two reads, along with `git:fileContent`
  and `git:fileImage`, now catch `gitAt`'s `GitDirectoryMissingError` at each call site
  (`refusalForUnusableFolder`, `src/main/ipc/handlers/git-diff.ts`) and refuse with a sentence that
  names the folder: the project folder when it is gone, else the task's worktree folder. Only
  absence refuses (ENOENT or ENOTDIR, `isFolderGoneError`, the test a start uses too). A folder
  git could not read for another reason, such as EACCES, still reports. The class
  stays out of `EXPECTED_FAILURE_NAMES`, so the same error anywhere else still reports. Sentry
  DESKTOP-6V and DESKTOP-6W were the same reads on a folder that is there but is not a
  repository, one load reported twice because the read rejects with whichever git child fails
  first. The same function now refuses that too, by git's own refusal (`isNotARepositoryError`),
  so a project on an SSH host refuses on its host's answer: "The project folder is not a git
  repository.", or the task's worktree folder when the read ran in one. A refusal sends no
  report. Outside a repository
  `git diff` never prints `fatal: not a git repository`. It falls back to `--no-index` mode,
  prints that mode's usage after a warning or after `error: unknown option` (for `--cached`), and
  exits 129, so `not_a_repository` also matches the `warning: Not a git repository. Use
  --no-index` line and the `usage: git diff --no-index` line. Kangentic
  never runs `git diff --no-index` itself. One git runner is not named this way yet:
  `spawnWithAbort` (fetch, prune, `branch -D`), whose `branch -D` and
  `worktree repair` read `xcode_license` off its message (`isXcodeLicenseRefusal`). Blame, the branch summary, the commit graph and
  file history read through `gitAt` now, so their failures are `GitCommandError`s too. No preflight report sends an error's message: the event is the stage's
  built error (`Agent launch failed: preflight (<cause>)`) carrying the original's frames, with
  its class in `error_type` and its code in `errno`. Messages here held branch names, task titles
  and URLs, and redacting paths left those. A failure `spawnAgent` reported and rethrew is marked
  (`markReported`), so the caller that catches it again (`auto_spawn`, `create_spawn`) sends
  nothing.

  One event per `stage`, `cause`, `attempt` and `agent` per run, on top of one report per session
  (`launchFailureNoted`), so one broken machine cannot use up the org's quota. `attempt` is in the
  key because a retry that failed has to reach Sentry, and `agent` because one agent's failure must
  not hide another's. The local `[AGENT-LAUNCH]` line is written
  whether or not the event goes, and that tag is a breadcrumb, so these events carry their trail.

  **Sentry stays a list of bugs we can fix, so what the user's own setup causes stays out.** That is
  decided in one place, the early return in `reportHandledError`, by `UserConfigurationError`. These
  reach it through the same path as any failure, and it drops them, so nothing else decides:

  - `AgentCliNotFoundError`: the CLI is missing.
  - `AgentUserSetupError`: an installed CLI is not logged in or refuses the user's own configuration,
    as its adapter identified from the CLI's words (`identifyUserSetupFailure`).
  - `GitUserStateError`: a dirty tree, a branch in use elsewhere, a missing base branch, a path too
    long. `BranchCheckoutBlockedError` is the same.

  Excluded failures still count in usage analytics as `spawn_failed`, with a fixed reason. The CLI's line
  that named the failure goes to the user's notice and nowhere else.

  **Only a cause identified positively is excluded.** An unknown failure from an installed CLI is
  reported, because it may be our bug. So is one that reads as command not found (detection and the
  shell disagreed) or that rejects an option we passed (we built a bad command). A recognizer reads
  whole lines at the end of the output, so a typed prompt quoting one of these sentences cannot
  match, and it leaves out any file Kangentic writes. See
  [Which agents identify what](../integrations/agents/optional-properties.md).

  An abort is a task taken over, not a failure, and a refusal at a Command Terminal start (the cap, a
  slot taken, a conversation in use) is an answer, so none of those is reported at all. The one
  refusal that is reported is a launch whose `.cmd` shim cannot be read past
  (`AgentBatchShimUnresolvedError`, cause `batch_shim_unresolved`), because the gap is the
  launcher's, not the user's.

  The quit path sends nothing (`synchronous-shutdown.md`), and no exit listener runs there. So a
  launch a person quit on goes on disk, as `abandoned-launches.json` in the config directory, and
  the next launch reports it (`src/main/pty/abandoned-launches.ts`). A person who never opens the
  app again is not reported.

  Nothing inside the quit can read the host's ring, so the record's `output_class` is the class the
  start bound's read last found (`checkPendingLaunchOutput`, with `other_from` and `clear_shape`
  for `other`, `startup_screen` for a screen, `unrecognized_term` for a term PowerShell or cmd
  could not run and `missing_program` for one a POSIX shell could not find), or
  `not_read` when none ran, and it names the cause as a kill's class does
  (`reportRecordedAbandonedLaunch`). The ready ceiling could not carry this: a launch whose typed
  line printed anything marks the agent ready and disarms it, which is DESKTOP-2N's
  `shell_printed=after_launch` shape. The start bound's read runs at the 30 s grace and again on new
  output, so three gaps stay. A quit between `LAUNCH_ABANDON_MS` (15 s) and that read records
  `not_read`. A launch the sweep cannot judge from its process tree (a WSL shell) is never read.
  And output that names a cause has the sweep report it first, so a quit record mostly carries
  `other`. The class names the cause on a kill and a quit alike, so an `abandoned` launch that was
  read files under `abandoned (other)`, `abandoned (no_such_file)` and the like, and only a launch
  still `not_read` or `unreadable` joins DESKTOP-2N's `abandoned (unknown)`. That issue going quiet
  means its launches were read, not that they stopped.

  That report says what began the quit, as `quit_by`: `update` (the updater's install, which every
  `quitAndInstall` call goes through), `os` (the Windows `session-end` route and the macOS and Linux
  `powerMonitor` shutdown route in `src/main/index.ts`), or `user`. Each route notes it just before
  its quit (`src/main/quit-cause.ts`, first note wins) and `syncShutdownCleanup` reads it into
  `abandonedLaunchTags`. It is a fixed word, never read from text. The report stays: the launch
  still showed nothing for a minute or more, which an update's installer does not explain. Sentry
  DESKTOP-2N was a person installing an update, and only a timestamp match against DESKTOP-4V showed
  that, because the report said `abandoned` and nothing else. `user` is also the answer for a quit
  nobody noted: a POSIX signal cannot say whether a person or the OS sent it, and an app quitting
  with a downloaded update installs on the way out (`autoInstallOnAppQuit`) without going through
  the updater's install, so both read `user`.
- **A start an SSH host refused is its own issue, under a fixed message.** The host's program
  refuses a start beside a task's live PTY (`SPAWN_REFUSED_LIVE`) and a start while it exits for
  the app's own version (`SPAWN_REFUSED_RETIRING`). The first's sentence names the task's id and a pid
  on the host, and the second's names neither. Sentry DESKTOP-6M filed the first as `cause=other` with that sentence as its
  message. `recordSpawnFailure` now reports each from its own line, as
  `RemoteSpawnRefusedLiveError` (cause `remote-refused-live`) and `RemoteSpawnRefusedRetiringError`
  (cause `remote-refused-retiring`), and sends a fixed sentence as the message, to Sentry and in the
  `app_error` count alike. The terminal's scrollback keeps the host's own sentence, which stays on
  this computer. A refusal beside a live PTY reaches the report only when settling it did not clear
  it (`remote/live-spawn-refusal.ts`), and adds `live_refusal`: what became of it (`still_live`,
  `let_go_outlived` for a terminal the app had let go of that the host still called alive after a hangup by
  pid, `pending_take_back`, `hangup_failed`, `could_not_ask`, `retry_refused`, `retry_skipped` when the
  start was ended or the app began to quit before its one retry, or `not_settled` when nothing
  could look), with `ran_for` for how long the settle took. When the terminal was one the app had let
  go of, `old_kill` says what it had been sent before the refusal: `none`, `parked` (its exit keys, with the
  kill waiting out the grace), or how long ago the kill went (`under_5s`, `under_1m`, `under_10m`,
  `over_10m`). DESKTOP-6S had neither, so its one event could not say whether a kill was lost. None of the
  three is in the latch key.
- **A ConPTY whose output never connected is its own issue.** Sentry groups a `pty_spawn` report
  by the error's type and the code line of each in-app frame, and ignores the message (DESKTOP-23's
  grouping info). So `recordSpawnFailure` (`src/main/pty/spawn/pty-spawn.ts`) reports that shape
  from its own line as `PtyOutputNotConnectedError`, with `errno: PTY_OUTPUT_NOT_CONNECTED`. A real
  CreateProcessW failure keeps the plain `Error` and the line every earlier `pty_spawn` issue was
  grouped on. Rewording that line, or any other frame's line on the spawn-failure path, regroups
  them all. A report with no errno is tagged `errno: none`. The message names the attempt's time
  and the longest stall of the pty host's event loop while it waited (`RootPidGate.longestStallMs`).
  An attempt of about 5000 ms is node-pty's connect timeout, and a fast failure is the conout
  worker's own error. A stall past 5 s on a timeout is a lead, not a measured cause: it fits the
  timeout firing while the host's loop was held with the worker's ready message still unread. A
  short stall on a timeout points at the worker instead. A local spawn sends `place: local` or
  `wsl`. A spawn on an SSH host does not check this computer's disk (`diagnoseSpawnFailure` with
  `remote`): it sends `shell: host_login`, `shellExists` and `cwdExists` as `unknown`,
  `place: ssh`, and `remote_step`, either `register` (the session's registration with the host,
  which makes its hook and status folders there) or `spawn` (the host's PTY spawn). Sentry
  DESKTOP-5T sent `shell=other`, `shellExists=false` and `cwdExists=true` for a host spawn, which
  described the placeholder file name and the empty local stand-in folder.
- **A spawn the pty host did not answer is its own cause, sent at its outcome.** Sentry DESKTOP-69
  was a resume on Linux whose spawn request ran out main's 15 s budget (`SPAWN_REQUEST_TIMEOUT_MS`)
  and read `cause=other`. A later event of it was a start on an SSH host, which shared that budget
  and gave up before the link did. Such a start now waits 32 s (`REMOTE_REQUEST_TIMEOUT_MS`). On Linux
  this computer's own host answers a spawn in the same turn, so 15 s of silence is
  a host whose loop never reached the request, a fork that hung, or a main that did not read an
  answer that had arrived, and the event could not say which. `recordSpawnFailure` now files a
  `PtyHostTimeoutError` (`hostRequestCauseOf`) as `cause: host_timeout` and a `PtyHostExitedError`
  as `host_exited`, each from its own line under its own type. A timeout adds `host_method` (the
  request, a fixed word), `timer_late` (how late main's request timer fired: `on_time`, `1-5s`,
  `5-30s`, `30s+`, `lateTimerBucket`), and three tags read at its outcome: `host_answered` (`late`,
  `late_error` for a late answer that was an error, `host_exited`, or `none` once
  `LATE_SPAWN_ANSWER_BOUND_MS`, 60 s, passes), `host_answered_after`
  (a seconds bucket from the send, or `none`) and `host_held` (`yes` when the host's watchdog wrote
  a held line after the send, `no`, `unknown` with no stderr). The report claims its key at the
  timeout, so no other stage sends in the gap, and sends once the late answer settles and the
  host's stderr has had `HOST_STDERR_SETTLE_MS` to land. `PtyHostClient.spawn` still kills the PTY
  the host may start. The request timer has the guard the retrieval worker's ready timer has
  (`armTimer` in `utility-pty-host-transport.ts`): a timer that fired more than `MAIN_TIMER_LATE_MS`
  late is armed again once, since it measured main, not the host, and a timeout after that re-arm
  still sends the first firing's lateness as `timer_late`. Each firing also gives an answer queued
  behind it one turn. On Windows (Electron 45.4.1) a utility-process reply that arrived while main
  was held reached main before the overdue timer in 48 of 48 trials, so the turn caught nothing
  there, and the re-arm is what a held main relies on. That only lengthens main's wait. The host sizes a ConPTY
  retry from the spawn's own send (`retryWindowMs`). The heartbeat's ping opts out
  (`lateTimerGuard: false`), because the heartbeat judges a late timer itself. The guard is not
  the diagnosed cause of DESKTOP-69: its machine had 4.8 GB swapped out a minute before, and these
  tags are what will say whether main or the host was held.
- **Host memory pressure carries a `host_memory` context on every event** (`setHostMemoryContext`,
  `src/main/diagnostics/host-memory.ts`; DESKTOP-16 was a renderer OOM where the crashing process
  held 179 MB while the host had 2.15 MB of Windows commit remaining out of an 89.8 GB limit - a
  minimal reading like that took a multi-hour investigation to establish because the diagnosis
  lived only in the minidump's `chromium_stability_report`, not on the event proper). The main
  process samples `process.getSystemMemoryInfo()` every 60s and calls `Sentry.setContext` on the
  ambient scope (not `beforeSend`, which is already `beforeSendEvent` above and has no
  transaction for `setMeasurement` to hang on), so whatever event fires next - including a native
  crash - carries the freshest sample. `correctNativeCrashEvent` prunes `host_memory` under the
  same stale-dump condition as `app_memory`/`free_memory`, since a startup-found dump can otherwise
  present the uploading launch's memory as the crash's. The commit fields are Windows-only. On
  Linux the sample carries `physicalAvailableBytes` instead, the kernel's MemAvailable
  (`available`, Electron 44+), because `physicalFreeBytes` there is MemFree, which leaves out page
  cache and reads near zero on a healthy machine. It is null on every other platform. Linux
  samples also carry `swapTotalBytes` and `swapFreeBytes`, and macOS samples `memoryPressureLevel`
  (the kernel's `kern.memorystatus_vm_pressure_level`, read a tick late) and `memoryFreePercent`
  (`kern.memorystatus_level`, which judges the warn level). The workflow's memory gate reads the
  same samples (`memoryHeadroom`, `src/main/workflows/workflow-memory-gate.ts`), and crash records
  and the renderer give-up dialog read the last one.
  On Windows the sample also carries `appCommitBytes`, Kangentic's own commit (the sum of every
  Electron process's `privateBytes`, which Electron reports in KB), and on every platform
  `liveSessionCount`, the running agent sessions, so a reading tells Kangentic's share of the
  commit from the rest of the machine's (Sentry DESKTOP-5P).
- **A low spell leaves two log lines and, on Windows, a census with a log line of its own.** Memory reads low below the smaller of 2 GB
  and 5% of the limit, and recovers at twice that (`updateLowMemoryLatch`). `trackLowMemorySpell`
  logs one `console.warn` tagged `[host-memory]` when a spell starts and one when it ends, with its
  duration, its lowest headroom and the limit at both ends, so a spell can be read back when
  diagnosing a crash. There is no toast, analytics event or automatic pause. A low reading was a
  short spell of reservations on a limit that grows, and the load came from working agents that a
  pause of waiting agents never touched.
  - At the start of each spell on Windows, main asks the pty host for one read-only census of who
    holds the commit charge (`src/main/diagnostics/host-memory-census.ts`,
    `src/main/pty/process-tag/memory-census.ts`; Sentry DESKTOP-5C, 5D, 5E, 5F and 5P, one install
    out of commit for two days across relaunches, with Kangentic's own live load explaining about
    10 GB of it). The host's task scan reads each same-user process's `PrivateUsage` on the
    `PROCESS_VM_READ` handle its environment read already opens, so it never reads another user's
    or another session's process. It sums them into groups: Kangentic's own Electron processes, the
    processes under a live PTY, Kangentic's other children (`kangentic_children`: below an Electron
    process but under no live PTY, such as a headless agent CLI run or git), the processes carrying
    a task tag outside every live PTY tree, and every other process of the user. Main sorts each tag against the open projects: a task with a
    live session (`mid_board_beside_session`, a second copy a resumed agent started or something it
    detached), a parked one (`mid_board_no_session`), an archived, To Do or Done one
    (`terminal_task`), or an id no open project knows (`unknown_tag`).
  - Every spell takes a census, but its `info` event, `Host memory census at low commit`
    (fingerprint `host-memory-census`), goes at most once per 7 days per install
    (`HOST_MEMORY_CENSUS_SEND_INTERVAL_MS`, Sentry DESKTOP-62). One event per spell sent 114 in 30
    days from 24 installs, most of them bursts of 4 to 17 from one install inside a few days; at
    the 7-day rate those 30 days would have sent about 25 to 30, with a ceiling of 5 per install in
    30 days. The time of the last send is kept in `host-memory-census.json` in the config directory,
    since a spell can outlast a run, and the 7 days start only once Sentry took the event (an
    install with reporting off starts none). A send time in the future, from a clock set back,
    reads as due. Every spell still logs its lines and still sets the scope context below, sent or
    not. The event's tags are `census` (`ok` or `failed`), a `<group>_gb` and a `<group>_count` for each of
    `kangentic`, `live_pty`, `kangentic_children`, `mid_board_beside_session`,
    `mid_board_no_session`, `terminal_task`, `unknown_tag` and `other_same_user`, and `unmeasured_count` (same-user processes whose commit could not be read).
    `mid_board_beside_session` alone is also split, over every process in it, into
    `mid_board_beside_session_earlier_session_gb` and `_count` (created before the task's newest live
    PTY root, so an earlier session started it) and `mid_board_beside_session_parent_gone_gb` and
    `_count` (its parent pid names no listed process or a younger one, and it is not in the earlier
    sum). The two are disjoint, because an earlier agent that exited leaves everything it started
    without a parent too. What is left of the group is this session's work, still linked. A process
    with no creation time is never in the earlier sum. Inside the earlier sum,
    `mid_board_beside_session_earlier_agent_gb` and `_count` are the processes whose label is an
    agent CLI's own process, so an earlier agent copy reads apart from a dev server that session
    started. The host labels every earlier-session process and matches the label against the names
    each adapter declares (`processNames`), which main sends with the request: the executable's
    name for a native install, the npm package's name for one under node, since an agent installed
    through npm runs as `node.exe` like the dev server. It counts processes, not copies: an npm shim
    and the native binary it starts both match. Only the count and size leave the host. A process it
    could not label (`describe` failed, or skipped it as gone mid-read) is in
    `mid_board_beside_session_earlier_unlabeled_gb` and `_count` instead, so a zero agent count
    beside it reads as unknown, not none. A Claude Code background session (`/bg`) is a
    tagged `claude` process outside the PTY, so one started before the task's newest session counts
    here too, although it is live work that `claude stop` ends, not a leftover. Inside the
    parent-gone sum, `mid_board_beside_session_parent_gone_repeated_gb` and `_count` are the
    processes that repeat a label another parent-gone process of the same task has. For each label
    held more than once they count every copy beyond the largest, so three `node (vite)` count two.
    Labels compare without case. `mid_board_beside_session_parent_gone_unlabeled_gb` and `_count`
    are the parent-gone processes the host could not label. Both are subsets of the parent-gone sum
    and disjoint from each other. The host labels parent-gone processes only of a tag with a PTY it
    holds, a Command Terminal's or a workflow agent's own id included. The comparison stays within
    the parent-gone sum. A pile-up whose first copy is still linked, or runs under the live PTY, is
    undercounted by one. A plain label with no script name (`cmd`, `node`) can repeat inside one
    launch chain, and its size tells that apart from a pile-up of servers. These tags were added to
    choose Sentry DESKTOP-62's next step. A pile-up would have meant steering agents to
    `kangentic_check_dev_ports`, and none meant a lower rate. The first event with them (0.70.0,
    2026-12-06, one Windows install) read `parent_gone` `0` in every bucket, and `earlier_agent`
    `0`, so #1275's choice to keep mid-board processes stands and the event dropped to the 7-day
    rate above. That event's `earlier_session` was the whole of the group, 8-16 GB across 20-99
    processes: non-agent work an earlier session of a live task started, which the board keeps by
    decision (`.claude/rules/task-process-tag.md`). Sizes read `0`,
    `<0.5`, `0.5-1`, `1-2`, `2-4`, `4-8`, `8-16`, `16-32` or `32+` GB, and counts `0`, `1-4`, `5-19`,
    `20-99` or `100+`. Every census's tags go on the ambient scope as the `host_memory_census`
    context (`setHostMemoryCensusContext`), so the next crash carries the latest, and
    `correctNativeCrashEvent` prunes it with `host_memory`. No pid,
    process name or task id leaves the computer. A census the host did not answer is reported once
    (`host_memory_census`, stage `census_request`). A scan that failed in the host is relayed
    under the host code `host_memory_census`, and the census reads `census: failed`. A failed
    census sends its event once per run and starts no 7 days, so it cannot use up the week a good
    reading needs. It still sends at all because a host with no process reader answers `failed`
    without relaying anything. Each census also logs one
    `[host-memory] census` line of the same buckets. Settings > Privacy lists it.
    It goes through the pty host transport `register-all.ts` hands over
    (`requestHostMemoryCensus`), not through the session manager's client, since a second client on
    the transport would take its events.
  - The sums say how much, not what (Sentry DESKTOP-62: 4-8 GB beside live sessions on one install).
    So the host also keeps the five largest processes of each task tag. It labels those through
    the reader's `describe` (`labelProcess`, as the reap's `[TASK-REAP] kept` line does) and answers
    the labels without pids. It labels every earlier-session process too, for the agent count above,
    and every parent-gone process of a live task, for the repeat count, and answers none of those
    labels. The untagged groups get no detail: the Windows reader reads a command
    line only for a tagged process, so their rows would all read unnamed. Each row notes
    `earlier session` when a live task's earlier session started it (created before the task's
    newest live PTY root), `this session` when it started after that root, and `parent gone` when
    its parent is gone (the parent pid names no listed process, or a younger one). Main writes them as `[host-memory] census detail` lines, with an 8-character task prefix,
    to this computer's log only. `[host-memory]` is no breadcrumb tag, and nothing of the detail
    reaches Sentry or the event. The installs on DESKTOP-62 reported 20 to 99 processes in that
    group, which five rows cannot stand in for, so the host also sums every tagged process by the
    same two flags (`earlierSession` and `parentGone` on each tag's sum), and splits the earlier sum
    by label (`earlierAgent` and `earlierUnlabeled`) and the parent-gone sum by repeated label
    (`parentGoneRepeated` and `parentGoneUnlabeled`). Those sums are the
    `mid_board_beside_session_earlier_session_*`, `_earlier_agent_*`, `_earlier_unlabeled_*`,
    `_parent_gone_*`, `_parent_gone_repeated_*` and `_parent_gone_unlabeled_*` buckets above: sizes
    and counts only, never a label.
  - A dev build can take a census on demand with `kangentic_devtools_memory_census`, which logs the
    same lines and reports nothing. It classifies against its own instance's PTYs and database, so
    it measures a dogfood machine only when pointed at the main checkout's instance.
- **An EMFILE report says how full main's descriptor table was** (`src/main/diagnostics/descriptor-table.ts`,
  Sentry DESKTOP-59). DESKTOP-59 was a config write that failed with `EMFILE` on Windows: main held
  all 8192 slots of the C runtime's descriptor table, and nothing said whether the table had filled
  over hours or in a burst. libuv opens a file with `CreateFileW` and then takes a CRT descriptor
  with `_open_osfhandle`, which fails when no slot is free. SQLite, `fs.watch`, node-pty's pipes and
  child stdio hold Win32 handles instead, and each worker process has its own table.
  - Main opens the null device with `fs.openSync`, keeps the descriptor number and closes it, once
    at launch and then every 5 minutes. The CRT hands out the lowest free slot. Measured on Windows
    with Node 24 and with Electron 45.4.1, the DESKTOP-59 release: after 20 opens, closing
    descriptors 8 and 15 made the next two opens return 8 and 15. So the number is a floor on how
    many slots are held, and a floor that climbs is a leak. On macOS and Linux the same number also
    counts sockets and pipes, so the table it reads is wider there.
  - The first reading of a run that reaches 2048, or that finds the table full, sends one `info`
    report, `Main process descriptor table high` (fingerprint `descriptor-table-high`). The 2048
    mark is set for Windows' 8192. On macOS and Linux the table's size is the soft open-file limit,
    and where that is under 2048 the first report a leak sends is the `full` one. Its tags
    are `descriptor_latest`, `descriptor_peak`, `uptime` and `pty_host_in_main`. `pty_host_in_main`
    turns true once the pty host gave up restarting and its core moved into main
    (`markPtyHostRunningInMain`), since every terminal's pipes are main's from then on.
  - Every handled report whose `errno` tag is `EMFILE` carries a `descriptor_table` context in
    `reportHandledError`. The context holds the same four values plus `at_report`, a fresh reading
    taken as the report goes out. `reportSyncWriteFailure` and `sendHandledFailure` both set the tag,
    so the `safeWriteJson` path and every chokepoint reporter carry it. Only those reports carry it:
    on every event it would also need pruning from a crash a later run uploads, as `host_memory`
    does.
  - On macOS and Linux the high report and every EMFILE report also carry a flat
    `descriptor_kinds` context: what kind each descriptor main holds is (Sentry DESKTOP-5W, a
    Fedora install whose table passed 2048 after a day, about 80 an hour, with nothing to say what
    grew). Linux reads each `/proc/self/fd` link and macOS `fstat`s each descriptor `/dev/fd` lists
    (`readDescriptorKinds`). The context holds one bucket per kind, `kind_socket`, `kind_pipe`,
    `kind_eventfd`, `kind_epoll`, `kind_inotify`, `kind_anon_other` (another Linux anonymous
    inode), `kind_memfd_shm`, `kind_file`, `kind_char_device` and `kind_other`, plus `kinds_at`,
    the uptime bucket it was read at, and `source`. Listing a directory takes a descriptor, so a
    full table cannot list itself: the probe reads the breakdown on every reading at or above the
    mark and keeps it, and a report whose fresh read fails sends that one as `cached`, or every
    kind `unknown` as `unavailable`. The link text and paths are classified in place and never
    kept. Windows sends no breakdown, since its probe counts only C runtime descriptors.
    `kangentic_get_process_metrics` returns the raw counts locally (`main.descriptorTable.kinds`).
  - Each value is a bucket. Counts read `<64`, `64-255`, `256-1023`, `1024-2047`, `2048-4095`,
    `4096-8191`, `8192+`, `full` or `unknown`. Uptime reads `<10m`, `10m-1h`, `1-4h`, `4-12h`,
    `12-24h`, `1-3d` or `3d+`. No raw count, path or message is sent. Settings > Privacy lists it
    under what is collected.
  - An uncaught EMFILE does not pass through `reportHandledError`, so it carries no context.
  - The leak found behind it: node-pty kept one descriptor per Windows PTY, its console input
    pipe (microsoft/node-pty#947). That leak lands in whichever process spawned the PTY, so it
    reaches main once the pty host has fallen back into it. The pty host core now closes the pipe
    when it releases a PTY (`docs/architecture/sessions/agent-absence-sweep.md`).
- **A `SQLITE_BUSY` report says who else may have held the lock** (`src/main/diagnostics/sqlite-busy-holders.ts`,
  Sentry DESKTOP-5V). DESKTOP-5V was a plan-exit auto-move whose write waited out main's 5 s busy
  timeout, then a second write that waited out another, about 10 s with main's thread blocked.
  Main holds one synchronous connection per project and no write spans an `await`, so it cannot
  hold the lock against itself: the holder is the retrieval worker or the pty host's transcript
  writer.
  - Every handled report whose `errno` tag is `SQLITE_BUSY` carries a flat `sqlite_busy` context
    in `reportHandledError`, from the source `register-all.ts` sets (`setSqliteBusyContextSource`).
  - `retrieval_longest_hold` is the longest write hold the retrieval worker reported in the last
    30 s, as `none`, `<1s`, `1-5s`, `5-10s`, `10-30s` or `30s+`. The worker posts a `write-hold`
    message for each commit that held the lock 1 s or more (`LONG_WRITE_HOLD_MS`), in production
    too. It posts at the commit, and its write is one synchronous call, so it cannot post a hold
    that is still open.
  - So a `SQLITE_BUSY` report is sent 10 s after the failure (`SQLITE_BUSY_REPORT_DELAY_MS`),
    with the context built then. A hold still open when main's wait ended that commits within
    those 10 s is named. The run-state tags are read at the failure and sent on the event, so they
    describe it rather than the send. The event's timestamp and breadcrumbs are the send's.
    `reportHandledError` returns true at once. A report still waiting when the app quits is
    dropped, since the quit path sends nothing.
  - A busy report tagged `database: global` goes at once: no other process writes the global
    database, and its Retry or Quit dialog can end the app inside the delay. Both reports about
    it carry the tag (`db_open` and `global_db_read`).
  - `pty_host_held` is `yes` when the pty host's own event-loop watchdog wrote a line in the last
    30 s, `no` when it did not, and `unknown` with no host stderr to read. It reads the host's
    evidence, not the heartbeat: main is the thread stuck in the busy wait, so its pings read late
    either way.
  - A busy plan-exit move is retried once, 750 ms later and off the first attempt's stack
    (`PLAN_EXIT_BUSY_RETRY_MS` in `ipc/handlers/sessions.ts`), and reports only when the retry
    fails (`plan_exit_retry: failed`) or finds the first attempt's write had landed before a later
    step failed (`landed`). It reports about 11 s after the first wait began, so with the delay
    its context is built about 21 s after it, still inside the 30 s lookback.
  - The crash-resilience metrics snapshot (`metrics_snapshot`, every 45 s) reports a batch that
    failed on the environment (a locked or unreadable database, or a file-system errno) at
    `warning`: nobody sees it, and the next tick writes the same figures. A defect in that
    batch (wrong SQL included, `isSqliteStatementDefect`), which fails every tick, stays an
    `error`. The warning's
    fingerprint gains its `warning` word, so it does not join the shared `SQLITE_BUSY` error issue
    (Sentry DESKTOP-5V on 0.73.1).
  - No count, path or message is sent. Settings > Privacy lists it under what is collected.
- **A worker crash is logged after its stderr pipe ends.** Electron 44.5.0 drains a utility
  process's stderr after `exit`, so `UtilityRestartPolicy.recordCrash` holds the crash's log line
  and latch report until the pipe ends, bounded at 500 ms (`STDERR_DRAIN_BOUND_MS`). Measured on
  44.5.1, `end` follows `exit` by about 3 ms. The count, backoff, telemetry and the latch decision
  stay synchronous.

### What a refused worktree sweep counts

Sentry DESKTOP-89 was 10 orphans of 10 folders in a database with 5 to 19 tasks, and could not say
whether the rows, the names or the folders were wrong. So the `orphan_sweep` context of a refused
worktree sweep adds ten counts (`src/main/transition-engine/orphan-worktree-facts.ts`):

- `rows_with_path`: tasks with a `worktree_path`.
- `rows_unnamed`: those whose path gave no folder name.
- `orphans_in_worktree_folder`: orphans that some task's `worktree_folder` names.
- `orphans_numbered`: orphans with a plain number for a name.
- `orphans_named`: orphans with any other name.
- `orphans_listed_by_git`: orphans git lists as worktrees of this repository, or `unknown` when git
  could not say.
- `orphans_marked`: orphans whose `kangentic-task` mark names a task this database holds.
- `kept_marked_elsewhere`: folders whose mark names a task it does not hold.
- `kept_mark_unreadable`: folders whose mark is there and could not be read, or whose `.git` file is
  written in another operating system's form.
- `kept_foreign`: folders with a name Kangentic does not make that are or hold a git checkout, and on
  an SSH project those the host could not say about.

The sweep keeps the last three kinds, so they are in `directories` and never in `orphans`, and the
refusal weighs the orphans against the folders that are left. The counts are worked out only for the
refusal that is reported. An ordinary open runs `git worktree list` only when a folder no row names
has a name Kangentic does not make and no `.git` of its own.

## What the user sees

A failure users hit closes its loop in two places: the moment it happens, and the release that
fixes it. Both are collective. Nothing matches a report to this install or tells a user "you hit
this".

- **A failure toast says it was reported.** When main sent the failure's report to Sentry in this
  run, the failure toast the user already sees draws one more line under its body: a bug icon in
  the card's color and "This issue has been automatically reported to Kangentic"
  (`ToastItem.tsx`, `.claude/rules/toast-shape.md`). It never promises a fix: `/sentry` leaves
  upstream and host-exhaustion issues unfiled. No toast is added for a handled error that
  recovered on its own.
- **What counts as sent.** `reportHandledError` returns whether it handed the report to Sentry
  (false with reporting off or for a user-configuration error). `handled-report.ts` keeps the
  errors whose report Sentry took in `wasSentToErrorReporting`: the error a send carried, and a
  latched repeat of a key whose first send was taken. A refusal, an expected failure, a key past
  the cap and a run with reporting off are never in it. `isReported` cannot answer this, since it
  also holds errors marked while nothing was sent. "Sent" means the SDK took the event, not that
  the transport delivered it: a `beforeSend` drop or an offline upload still counts. Waiting for
  each handled event's `afterSendEvent` would tie a toast to a network round trip, so the toast
  takes the SDK's word; the crash notice, which has no toast to hold up, waits for the 2xx.
- **How the fact reaches the toast.** An IPC rejection reaches the renderer as message text only,
  so the IPC wrap rethrows a sent error as a copy whose message ends in `REPORTED_FAILURE_MARKER`
  (`src/shared/error-reporting/reported-failure-marker.ts`). `describeIpcError` strips it from every reason, and a failure toast passes
  `ipcFailureToastFields(error)` (or `ipcErrorWasReported(error)`), so the toast's `reported` field
  draws the line. `tests/unit/toast-reported-fields.test.ts` keeps new toast sites passing it.
  An error from an inner chokepoint the handler rethrew is marked too: it is in the sent set.
- **One notice after a crash.** `src/main/analytics/crash-notice.ts` listens to Sentry's
  `afterSendEvent` and earns a notice only from a `fatal` native crash event the transport
  accepted (2xx). A dump found at startup from a run whose exit was `abrupt` is the app crash
  ("Kangentic crashed", with the dump's crash time); a live renderer crash sent within
  `WINDOW_RELOAD_ARM_MS` (60 s) of the main window's reload gate arming the holder
  (`armWindowReload`, in the `render-process-gone` handler) is "The window crashed and reloaded".
  Past that window a renderer crash is some other window's, or one whose report never went out,
  and shows nothing. The ping goes out even while the page is loading, since the mount's take can
  run before the load finishes. A foreign dump is a `warning` and never uploads, a clean previous
  exit shows nothing, and at most one notice shows per launch. The main window takes it on mount
  and on each `IPC.CRASH_NOTICE_READY` ping (`IPC.CRASH_NOTICE_TAKE`), and the toast carries the
  reported line.
- **The fix reaches users through the release notes.** `/release` writes a fix whose commit names
  a DESKTOP shortId and carries a `Release-Note:` line as an ordinary Bug Fixes entry in the
  symptom's words, with no shortId, and links one GitHub number per entry (the issue the fix
  closed, else the PR, else the commit of a direct push). A shortId commit with no `Release-Note:` line only improved diagnostics
  and goes in the Other section. The `/sentry` sweep opens one short public GitHub issue for each task it files,
  a report-only fix included and a security problem excepted, read for anything sensitive first; Sentry's own GitHub issue automation stays off, because its
  issues carry the event's stack, tags and a link into the project.

## Counted, not reported

- **A Browser pane capture the computer or the page stopped is counted, not reported.** `withGuest`
  (`src/main/browser/browser-pane-driver.ts`) sends a `ScreenshotNotComposited` whose cause is the
  computer or the page and not the app to usage analytics as `browser_capture_unavailable`, with `shape` and the
  capture's `surface`, once per pair per run, and never to Sentry. `cpu_limited` is a visible host
  or a lane while the OS held the CPU below half speed (`isCpuLimitedTimeout` in `cdp/cdp.ts`).
  `not_scheduled` is a timeout inside which the pty host's watchdog wrote a `process not scheduled`
  line, read once the host runs again, or any armed hold or lane in a background app with main's
  App Nap activity held (the `browser_driver` bullet above). `page_loading` is a page that had not
  finished loading (`isExplainedByLoadingPage` in the driver), checked after the other two so that they
  keep naming the machine. A loading page still reports with an armed hold whose host side read
  `none`, behind a host hidden outright, or when the page did not answer. Every other timeout still
  reports too, with its eleven tags and `host_gap`. The agent gets the error's own message either way.
  Decision 44 in `docs/architecture/embedded-browser/decision-log.md` holds the measurement.
- **A Browser page that closed under a call is neither counted nor reported.** `withGuest` asks
  whether the guest is destroyed after each of its waits and before it reads a throw, and answers
  `surface-gone` (Sentry DESKTOP-8J, a `TypeError` from `loadURL`). A `TypeError` from a page that is
  open still reports.
- **User-configuration errors are a deliberate exclusion.** `reportHandledError`
  early-returns on a `UserConfigurationError` (`src/shared/error-reporting/user-configuration-error.ts`). A
  missing agent CLI (`AgentCliNotFoundError`) is the user's environment, not a defect we can ship
  a fix for, so it is surfaced in the app instead - the spawn-blocked toast names the agent and
  points at the CLI path override in Settings > Agent - while `spawn_failed` still counts it, so
  "how often are users hitting a missing CLI" stays answerable. A future user-config error opts
  itself out by extending that class rather than by adding a message pattern to a filter list.
- **A folder Kangentic cannot write to is refused, not reported.** Before it registers a new
  project, `registerLocalProject` (`src/main/ipc/helpers/project-create.ts`) writes and removes a probe
  file in `<folder>/.kangentic/`. A refusal throws an error that starts with
  `PROJECT_FOLDER_NOT_WRITABLE_PREFIX`, which reaches no Sentry issue because a user's folder
  permissions are not a defect in the app (Sentry DESKTOP-28 was this folder arriving through the
  config write instead). The Add project flow turns the sentinel into a toast, and nothing is
  registered, so `project_create` does not fire either.
- **A reap failure a later reap settled is counted, not reported.** A Command Terminal's reap, and
  a lost terminal's after a pty host crash, run once more a minute later when the first did not
  finish. The first reap's failure reports wait on a `TaskReapReportHold`
  (`src/main/pty/task-reap-failure-report.ts`) until that later reap settles. A later reap that
  finishes sends `app_error` with `reason: reap_failed_later_reap_done`, and one skipped because a
  terminal runs under the tag again sends `reap_failed_later_reap_skipped`. Each carries `stage`,
  `code`, `platform` and `caller`, once per stage, code and outcome per run. A later reap that fails
  too sends the held reports, tagged `later_reap: failed` (the `pty` bullet above).
- **A worktree the task's reap left a process in, or that no probe can explain, is counted, not
  reported.** Every terminal transition runs `reapTaskLeftovers`
  (`src/main/ipc/helpers/task-cleanup.ts`) before it removes the task's worktree. The reap keeps some processes on purpose (shared, outside, a visible app, under
  tmux or a live PTY), cannot stop some, and with "Stop leftover processes" off stops none. A kept
  process working inside the worktree holds the folder on Windows, so the removal fails with `EBUSY`.
  The user was told through the leftover-processes toast, and the removal is retried once the
  process ends. The reap now resolves with its verdict (`ReapVerdict`: the tasks it left a process
  working inside the worktree of), and the removal right after it passes `reapLeftRunning`. A failed
  removal with that set sends `app_error` (`source: worktree_removal`, `reason: reap_left_running`,
  with `caller`, `profile`, `errno`) instead of an issue. The Done move hands the same verdict to the
  first of its scheduled retries, ten seconds later, since the kept process is usually still there.
  A later scheduled step, and a retry that a Stop, a late reap answer or the row's recheck starts,
  has no verdict of its own. The process it waited for may be gone, and any other process the same
  reap kept in that worktree may not be. DESKTOP-3P came back on 0.62.0 from one of these. So a
  retry with no verdict that names the task, every scheduled step included, first asks whether a process reported as left in that worktree still runs
  (`leftInWorktree` in `leftover-process-reports.ts`, then `checkReportedProcesses`, by identity and
  never by a scan). If one does, a failure is counted. If none does, or the host cannot say, it is
  reported. What a startup sweep kept is remembered for the same question (`rememberLeft`), and
  still never shown. A reap that failed, or that the host had not answered in time, names no task,
  and a failure after it reports unless a late answer has named a process there since, or it has
  the `no_holder_seen` shape below. Sentry
  DESKTOP-3P was 15 events, every one `EBUSY` on Windows. Its `holders: none` on 11 of them is no
  evidence against a kept process: the holder scan (`findWorktreePathHolders`) reads command lines,
  and a process holding the folder only as its working directory cannot be seen on Windows.

  The cold open's retry of a Done task's removal (`caller: startup_retry`) takes the startup
  sweep's verdict the same way. The 0.62.0 recurrence of DESKTOP-3P was this retry, before it was
  given the verdict. The sweep runs just before it, once per launch, and a later open in the same
  launch gets the same verdict, waiting for it while the first sweep still reaps. So a process the
  sweep keeps finding in the folder is counted at every launch. The verdict is the first sweep's
  for the whole launch, by decision: a kept process that exits before a later open leaves that
  open's failure counted too, the price of not reporting the same held folder on every project
  switch. With "Stop leftover processes" off the sweep scans nothing, by decision, so nothing is
  known and a failed startup retry still reports. The cost is one event per launch for a user who
  keeps a process in a Done task's worktree with stopping off. The one exception is a refusal with
  no holder seen, of the folder itself or of the `rmdir` of a folder inside it, which is counted
  whether or not the sweep ran (below).

  A Done move's own removal (`done_fallback`) and its scheduled retries but the last
  (`done_retry_delayed`) are also counted when no probe saw anything: on Windows, `EBUSY` on the folder itself (`path_class:
  root`), no holder seen, no timeout, no refusal, and nothing the reap left there. A holder scan
  that failed or timed out names no one, so it counts as no holder seen. These send
  `app_error` with `reason: no_holder_seen`. DESKTOP-3P came back on 0.63.0 as exactly this pair,
  18 seconds apart on one install. Whatever held the folder carried no task tag, so the tagged reap
  cannot see it, and the command-line holder scan cannot see a process that holds the folder only
  as its working directory. The one holder of Kangentic's ever measured, the Changes panel's
  recursive folder watch, is released by `notifyWorktreeRemoving` before every attempt. So the
  report reads the same for an editor, Explorer, an indexer or antivirus as for a handle of ours,
  and another event cannot point at anything new. No user sees it: the folder stays and the
  startup retry removes it. The owner accepted one cost on 2026-11-25. A future Kangentic
  folder-handle leak inside a worktree would show only as a usage analytics count, not as a Sentry
  issue.

  The `rmdir` of a folder inside the worktree (`path_class: other`, `syscall: rmdir`) is counted the
  same way, by the owner's decision on 2026-12-01. DESKTOP-3P came back on 0.64.0 as that pair, 29
  seconds apart on one install, with every other tag the root's. A refused `rmdir` with no holder
  seen is a process whose working directory is that folder, or a file manager open on it, and no
  probe sees either. The cost above now covers a handle leak in any folder of a worktree.

  The cold open's retry (`startup_retry`) counts both shapes too, with the same guards, by the
  owner's two decisions on 2026-12-02. The first covered the folder-inside shape: DESKTOP-3P came back
  on 0.68.0 as one `startup_retry` event of it, under a minute after the update restart. The same
  install had sent a `done_fallback` and `done_retry_delayed` pair of it on 0.67.0 about 2h45m
  earlier, and the tags cannot say whether it was the same folder. The second covered the folder
  itself (`path_class: root`): a second install sent that shape from `startup_retry` on 0.67.0. At a
  cold open Kangentic runs nothing in a Done task's worktree, so whatever holds the folder is outside
  the app. The accepted cost is that a folder something outside the app holds at every launch shows
  only as a usage analytics count, never as a Sentry issue. The last scheduled retry (`done_retry_final`)
  still reports, so a folder that outlives a Done move still reaches Sentry once, if the app is
  still open at that step.

  Every other shape still reports: another errno, a holder seen, a timeout, a refusal, a held file
  (`unlink` or any other syscall on a path inside it), `.git`, `node_modules`, an EBUSY that names
  no path, any other caller (the last scheduled retry below, the other three Done retries,
  `cleanup` and the rest), and macOS and Linux.

  Counting decides only whether Sentry hears about a held folder, not whether it goes away. So a
  Done move whose removal fails retries it while the app runs, 10 s, 1 min, 5 min and 30 min after
  the failure (`scheduleDoneWorktreeRemovalRetry`, `DONE_REMOVAL_RETRY_SCHEDULE_MS`, the owner's
  pick on 2026-12-01), instead of leaving the folder, often partly deleted, until the next project
  open. Each step re-checks under the task lock, and the schedule stops once the folder is removed,
  the task leaves Done, the project is deleted or relocated, or the app quits. A task has one
  schedule: a second Done move replaces the first's. Every step but the
  last is `done_retry_delayed` and keeps the rule above. The last is `done_retry_final`: its failure
  is a folder that outlived every step, so it reports whatever its shape, the no-holder shape
  included, with `stayed_for` (`<1m`, `1-5m`, `5-30m`, `30m-2h`, `2h+`, sent with the report and
  kept out of its latch key). One shape stays counted there by the owner's call: a folder the reap
  kept a process in and told the user about (`reap_left_running`). DESKTOP-3P's first 15 events
  were that shape, and the user chose to keep that process running. After the last step the startup
  retry (`startup_retry`) takes the folder and reports a failure, except the two no-holder shapes
  above, which it counts.

  A failure from the Done move's own removal, its scheduled retries or the startup retry reports as
  a `warning`, since the board has already moved. So does a project delete's (`project_delete`): its
  last step removes the whole `.kangentic` folder, this worktree with it, for another 30 seconds,
  and `delete_kangentic_folder` is the `error` for what still stays. A project that is itself a
  worktree has no such step, and its user is shown nothing about the folder. Every other caller, a
  Stop from the list included, reports as an `error`.

  `blocked_by` says why the entry a removal ended on would not go (`removalBlockOf`,
  `src/main/git/removal-block.ts`). It is read from the final error, after the retries, and kept out
  of the latch key. The entry's path is never sent.

  - `no_access`: it cannot be read. Its rights deny this user, or it is marked for deletion while
    another program still has it open. Windows answers the two the same way in every call
    ([measured](../architecture/worktrees/worktree-lifecycle.md#a-folder-windows-denies-access-to)),
    so this word never means the folder will stay for good.
  - `no_delete`: it can be read and not deleted. Its rights say so, or a program is running from it.
  - `no_delete_cleared`: the same on macOS, after the access rules on a set-aside copy were cleared, so
    no rule the clear reaches was the cause. It leaves three alone: one on a file hard-linked from
    outside the copy, one on a link itself, and one on the folder the copy is in. Only `removed_drain`
    and `removed_delete` send it. On macOS a plain `no_delete` with `EACCES` from those two stages
    means the clear itself failed (DESKTOP-8B).
  - `held`: another program has it open (`EBUSY`).
  - `other`: any other error, or an entry that was gone by the time it was looked at.

  Sentry DESKTOP-86 and DESKTOP-96 are the reason: one denied folder kept a deleted project's whole
  `.kangentic` folder, and `EPERM` alone could not tell a denied folder from a held one.

  What still reports carries three more fixed values to split the rest. `caller` names the path
  that asked: `done_fallback` (a Done move's in-place delete after its move aside failed),
  `done_retry_delayed` (its scheduled retries at 10 s, 1 min and 5 min), `done_retry_final` (the
  last scheduled retry, at 30 min, which also sends `stayed_for`), `done_retry_stop` (a Stop from the leftover
  list, one that finished late included), `done_retry_recheck` (the list found a process had ended),
  `done_retry_late_reap` (a reap main had stopped waiting for stopped one; 0.62.0 sent all of these but `done_retry_final` as
  `done_retry`), `cleanup` (To Do, Backlog, delete), `stale_cleanup` (a failed creation's leftovers),
  `startup_retry`, `mcp_delete`, `project_delete`, `spare`, `create_clear`, or `other`. The stack
  cannot say: DESKTOP-3P's frames were cut at an `await` inside the removal. `path_class` is where
  the manual removal last failed: `root`, `.git`, `node_modules`, `other`, or `none` when the error
  named no path. `syscall` is the syscall it failed in (`rmdir`, `unlink`, `rename` and a few more
  a removal makes), `other`, or `none`. The path itself never leaves: it holds the task's folder
  name. The process readers are not widened to read an untagged process's working directory to
  explain the rest. Their gates forbid it by design.

  Two more fixed values say what `holders` alone could not, after DESKTOP-3P came back on 0.71.0
  as a `done_fallback` and `done_retry_delayed` pair 15 seconds apart on one Windows install, both
  `holders: some` on the folder's own `rmdir`. `holder_tree` is `kangentic` when a holder the scan
  named descends from Kangentic's main process (`descendsFrom` in `zombie-reaper.ts`: a pty host
  child, another task's agent, a `/preview`), `outside` when every named holder is outside the
  app, and `none` when none was named. The self-skip set leaves out main's ancestors only, so its
  descendants can be named, and `holders` alone does not say whose they are. The walk takes a
  parent link only when the child was created after that parent, so a parent pid Windows has
  handed on does not make a stranger read as Kangentic's. It is part of the event's shape, so a
  run reports each value. `reaped` is `some` when this attempt's reap ended a process and `none` otherwise. It
  describes one attempt, so it is sent with the report and kept out of its latch key. Neither
  sends a holder's name or command line. Those stay in the local `[WORKTREE] remove finished`
  line, which now marks each holder `tree=kangentic` or `tree=outside`. No holder kind is sent:
  naming the kind would mean classifying image names, and the two values answer the question this
  section used to leave open.

  The 0.71.0 pair also showed a defect in the holder scan. The reap scans through the 5-second
  scan cache, and when it ended a process the second attempt's holder scan read the same cached
  rows, so it could name a process the reap had just ended. That inflated `holders: some`, and it
  could put a dead pid in the "Held by" line a re-creation shows (`staleWorktreeError`). The reap
  now drops both scan caches once it ends anything (`endCandidates`), and a scan already in
  flight then stores nothing, so the holder scan reads the processes still there. That shifts
  some events. A reap that ended the only holder, followed by a holder scan that finds nothing,
  now reads `holders: none`. On Windows an `EBUSY` on the folder itself, or on the `rmdir` of a folder inside it, with no timeout and no refusal, then
  takes the counted `no_holder_seen` path for `done_fallback`, `done_retry_delayed` and
  `startup_retry` instead of reporting, under the owner's decisions of 2026-11-25, 2026-12-01 and
  2026-12-02 above. `done_retry_final` still reports it. The tags cannot say whether the 0.71.0
  pair was this case, because nothing then recorded whether the reap ended anything.

  The churn read was checked as a holder too, on 2026-12-09. A Done move fires its churn capture
  into the worktree just before the removal, and that read runs six git processes with the
  worktree as their working directory, which no command-line scan can see. Measured on Windows
  with real git (a 400-file repository, 60 changed files, the `moderate` profile), firing the read
  and then calling `removeWorktree` directly, without the wait described next: the read failed in
  20 of 20 runs because the folder went first (the 12 that recorded a code were all `ENOENT`),
  and in 1 of the 20 `git worktree remove` failed with "Permission denied" on the worktree folder
  while git ran inside it, which the manual removal then recovered. With the read awaited first,
  it succeeded in 12 of 12 (0.3 to 0.7 s), and every removal succeeded 0.1 to 0.2 s after it.
  The app already awaits it: `deleteTaskWorktree` calls `waitForChurnRead`, bounded by
  `CHURN_READ_WAIT_MS` (15 s), before it moves the worktree aside or removes it in place. So no
  Kangentic git process is in the folder at the Done move's first attempt unless the read
  outlives that bound, and no ordering change was needed.
- **A recoverable utility crash is counted, not reported.** Only the crash that exhausts the
  restart cap produces a Sentry issue, and only once per latch, except an embed worker that could not
  load a native module (`ERR_DLOPEN_FAILED`), which is reported on its first crash because it
  stops forking then; usage analytics sees at most two
  `utility_worker_crashed` events per service per app run, the first crash and the latch. The same
  volume-versus-diagnostic split as `spawn_failed`.
  Every crash does log its stderr tail to the main console as a
  `[utility-process] <service> <what happened> (crash <i> of <cap>)` warning, which the log
  mirror persists to `<project>/.kangentic/logs/<date>.log`, so the text is on disk locally whether
  or not error reporting is on. An exit reads `exited with code <n>`. A crash with no exit says what
  the worker failed to do, as in `did not answer projects.summaries in time`. The package smoke
  matches the `(crash <i> of <cap>)` suffix every cause shares. The Knowledge Graph settings tab shows the same reason, plus
  the first error line, while semantic search is off because of it.
- **A GPU health escalation is reported once, and on the NEXT launch, not live.**
  `src/main/diagnostics/gpu-health.ts` counts GPU `child-process-gone` deaths the same way
  `UtilityRestartPolicy` counts a worker's, but cannot report live: the failure sequence this exists
  for can end in Chromium calling `LOG(FATAL)` (`IntentionallyCrashBrowserForUnusableGpuProcess`),
  which kills the whole process before an async Sentry POST queued at that moment would ever
  transmit. (Through Electron 41, Electron never emitted `child-process-gone` for a launch failure
  at all, so no `'GPU' process exited with 'launch-failed'` event could arrive. Electron 44 does.
  The first one Sentry kept, DESKTOP-2Q, arrived at the same instant as a DESKTOP-W fatal during an
  OS shutdown, which is why that message is now dropped once shutdown has begun; see "Filtering".)
  EVERY death writes the durable record at `<configDir>/gpu-health.json`, from the first - not
  just a threshold breach.
  The ordering is why: Chromium calls `GpuProcessHost::RecordProcessCrash` (and the `LOG(FATAL)`
  under it) from the delegate, BEFORE the observer notification Electron emits
  `child-process-gone` from, so the death that actually kills the app is one JS never hears about.
  A write gated on three observed deaths can therefore lose the whole incident, which is what
  DESKTOP-18's seven 8-to-12-second launches would have done. Each write carries
  `app.getGPUFeatureStatus()` AT THAT MOMENT plus a bounded `deaths` sequence (20 entries, middle
  trimmed, first and last kept) recording the reason, exit code, GPU mode and timestamp of each
  death in order - the sequence is the only thing that can show how Chromium walked its ladder,
  where a single end-state snapshot cannot. Each entry's mode is read after Chromium handled that
  death, so it names the rung the death left behind: the death that triggers a fallback already
  reads the lower rung. The FALLBACK writes too, from
  `gpu-info-update`: once this run has been seen compositing on the GPU, the moment
  `gpu_compositing` leaves it, and each later status change, appends to a bounded `modeChanges`
  list (8 entries) and moves the record's `lastAt`. That is DESKTOP-W's only trace. Its deaths
  were launch failures, which Electron 41 never forwarded to JS (Electron 44 forwards the ones
  Chromium survives), and on Linux the running GPU
  process's death through a dead zygote reads as a normal exit that fires nothing either (see
  [GPU process failures](../platforms/gpu-failures.md)). A fallback-only
  record has `count: 0` and `reason: 'hardware-fallback'`. On Linux each fallback entry also
  carries a `linux` block from `src/main/diagnostics/linux-gpu-zygote.ts`: the GPU zygote's state
  (`alive`, `dead`, `unknown`), the system-wide thread count, and the soft process limit. A dead
  zygote and a fork refused at the limit produce the same DESKTOP-W stack, and this block is what
  tells them apart. A dead zygote also records a fallback on a machine that never composited on the
  GPU. `src/main/index.ts` reads the record once `app.whenReady()`
  resolves on the FOLLOWING launch, skips it if `isEscalationFromCurrentRun` says THIS run wrote it
  (the writer is installed at module scope and the reader runs after `createWindow` and an `await`,
  so a GPU crash-looping from startup writes into that gap; consuming it there would burn the
  report on a run about to be killed and leave the next launch with nothing),
  **clears it BEFORE reporting** (so a launch with error reporting
  off - the kill switch, or `KANGENTIC_ERROR_REPORTING=0` - still consumes it silently rather than
  carrying it forward to a later launch that might have reporting on; the local crash JSONs and the
  `gpu_process_gone` analytics count exist either way). The clear is a compare-and-clear against the
  `lastAt` that was reported, because a crash loop can write a FRESH record between the read and the
  clear and an unconditional unlink would take it. The reverse race is not guarded: the writers are
  installed at module scope and each write rebuilds the file from this run's state alone, so a
  boot-time death or fallback on THIS run can overwrite the previous run's record before the report
  block reads it. A VM or broken-GL machine that falls back at every boot makes that common. The
  recovery decision is safe, because it reads the record at module scope before any GPU process
  exists, and the software mode it engages never writes. What can be lost is the report of something
  the previous run survived: a fallback, or a crash loop that reached the report threshold.

  Only FAULT deaths count toward the report and the recovery, and the record is judged when it is
  read, so a record an older version wrote is judged the same way. A fault death
  (`isGpuFaultDeath`) has a reason naming a failure in the GPU process itself (`crashed`,
  `abnormal-exit`, `launch-failed`, `integrity-failure`) AND an exit code outside the
  session-teardown set: `0xC000026B` (STATUS_DLL_INIT_FAILED_LOGOFF), `0x40010004`
  (DBG_TERMINATE_PROCESS) and `0xC000013A` (STATUS_CONTROL_C_EXIT), compared unsigned because
  records store the signed form, AND the death did not come after the quit began (`quitBegun`,
  below). `killed`, `oom` and `memory-eviction` never count. The reason alone
  is not enough, because Chromium reports an exit code it does not recognize as `crashed`. A Windows
  shutdown with the dev instance open wrote five GPU deaths in 126 ms: one `killed` with
  `0x40010004`, then four relaunches `crashed` with `0xC000026B`, because Windows will not start a
  graphics process while the session is ending. The main process died with them and recorded no
  exit. Counting every death, that read as a crash loop that killed the run, and the next launch
  turned a healthy GPU's acceleration off. A fallback counts too, unless a non-fault death came up
  to 5 s before it, since Chromium steps down its ladder on the counted failure itself.

  A death after the quit began is never a fault, whatever its reason and code. `crash-capture.ts`
  reads `isShuttingDown()` at each `child-process-gone` and passes it on, and the death is kept in
  the record marked `quitBegun`, so a triage still sees it. DESKTOP-4T was that teardown filed as a
  crash loop: on a Fedora install, each run ended in DESKTOP-W's quit-time fatal (`quit_begun`
  true), and in the same second the GPU's zygote was already gone and five relaunches failed
  `launch-failed` with exit code 1002 inside 10 ms. Mid-run the GPU worked on that machine. As
  non-fault deaths, they also explain the fallback to the last rung that the quit set off.

  Not every pending record earns an issue: `shouldReportEscalation` reports on 3+ fault deaths, OR
  when `gpuEndedPreviousRun` holds. That needs all three of: the previous run ended `abrupt`; the
  GPU faulted repeatedly (3+ fault deaths, or a fallback no non-fault death explains, which is
  DESKTOP-W's only trace); and the latest fault sits within 90s of that run's last known sign of
  life (`run-uptime.ts`'s `at` checkpoint). `abrupt` alone means only that no exit was recorded,
  which covers a renderer OOM, a task-manager kill and a power loss. A lone crash cannot have
  killed the app, because Chromium's fatal is only reachable after it has fallen back, which takes
  three counted failures. A fallback the run survived is not reported: VMs and broken-GL machines
  can fall back at every boot. When it does report, `src/main/index.ts` calls `reportHandledError` with
  the message `GPU process exited repeatedly (...)`, or `GPU left hardware acceleration with no GPU
  process exit reported` for a fallback-only record, which groups as its own issue. Through
  Electron 41 that was the launch-failure shape. On Electron 44 the launch failures Chromium
  survives count as fault deaths, so that shape reports as `GPU process exited repeatedly`, and
  the fallback-only message is left for a fallback no reported death explains. It carries tags
  `source: gpu_process`, `reason`, `exitCode`, `crashCount`, and a `gpu_process` context carrying
  `reason`, `exitCode`, `count`, `faultDeathCount` (how many of `count` were fault deaths; the gap
  is kills, teardown exits and deaths after the quit began), `firstAt`, `lastAt`, `escalatedInVersion` (the app version that
  produced the escalation, not the one reporting it - the same build-attribution concern the native
  crash correction below exists for), `featureStatusAtEscalation`, `featureStatusOnReport`, and
  `previousRunExit`. The last three are deliberately three separate facts, not one:
  `featureStatusAtEscalation` is what Chromium's GPU mode was at the record's LATEST WRITE, a death
  or a fallback (the one fact neither DESKTOP-W nor DESKTOP-15 could say); `featureStatusOnReport` is what it is on
  THIS boot, read live, which may already differ (a machine can recover on its own between launches);
  and `previousRunExit` is the previous run's `run-uptime.ts` exit kind (`abrupt` means that run ended
  in a process kill, the DESKTOP-W shape; `clean` or `failsafe` means Chromium recovered on its own,
  the DESKTOP-15 shape; `unknown` on a first launch or a wiped config dir), so the two failure shapes
  are distinguishable on arrival. The context also carries `deaths` (the sequence above),
  `modeChanges` (the fallback steps above),
  `gpuInfoOnReport` (`app.getGPUInfo('complete')`, the one call of it in this path, naming the
  machine's actual graphics stack), `killedTheLastRun`, and `softwareRenderingEngaged`.

  `buildGpuProcessContext` in `gpu-health.ts` builds this object. Sentry normalizes contexts to
  depth 3, which turned every entry of `deaths` and `modeChanges` into `[Object]` and
  `gpuInfoOnReport.gpuDevice` into `[Array]`, so DESKTOP-29 arrived with none of the fields that
  explain it and the Linux reading had never reached Sentry. Each `deaths` and `modeChanges` entry
  is now one line, as in `launch-failed code=1002 at=<iso> compositing=<value> webgl=<value>`, with
  ` quit=begun` at the end of a death after the quit began, and a
  `modeChanges` line on Linux ends with `zygote=<state> schedulingEntities=<n>
  maxUserProcesses=<limit>`. `gpuDevice` sits a level deeper, where any array flattens, so it is one
  string with its first four adapters joined by `; `. `normalizeDepth` stays at the default, because raising it
  is global, grows every event, and widens what `redact-event-paths.ts` walks.
  `tests/unit/gpu-health.test.ts` runs the builder's output through the real `@sentry/core`
  `normalize`. The other contexts were audited for the same flattening and hold only flat values:
  `host_memory`, `host_memory_census`, `native_crash`, `task_reap`, `descriptor_table`, `descriptor_kinds`, `sqlite_busy`, `call_site` (a list of strings) and
  `diff_viewer_N`.
- **A GPU failure that killed the last run also downgrades this one, once.** When
  `killedTheLastRun` (`gpuEndedPreviousRun`, above) holds, `src/main/index.ts` has already started Chromium with
  `app.disableHardwareAcceleration()` and `--in-process-gpu` (decided at module scope, because
  that API throws once the app is ready), and now persists `graphicsAccelerationEnabled: false` with
  `graphicsAccelerationOffBy: 'app'` so later launches read the setting instead of re-deriving it
  from a record that is about to be cleared. `graphicsAccelerationOffBy` is what stops a later
  failure overwriting a choice the user made themselves. The renderer PULLS this state
  (`IPC.GPU_HEALTH_STATUS`) rather than main pushing it: both facts are decided during boot, when a
  `webContents.send` can land before any listener is registered and be dropped silently, and the
  record behind them is already gone. A read from the main window consumes the notice, so a reload
  cannot re-toast. A pop-out's read never takes it.
  The way back is the Settings > Performance toggle, which saves and restarts in one call
  (`IPC.GPU_HEALTH_SET_ACCELERATION`) through the normal quit, so that run records `clean`.
  See "Graphics failures" in [Troubleshooting](../user-guide/troubleshooting.md#graphics-failures) for what the user sees.
- **A transient updater feed failure is counted, not reported.** `hasTransientNetworkCause`
  (`src/main/updater.ts`) gates the `reportHandledError` call in the `autoUpdater.on('error')`
  handler, and sits deliberately AFTER `trackEvent('app_error')` so the "how often do update
  checks fail" volume view survives. GitHub returning a 504 on a routine check is not something
  we can ship a fix for, and the next check succeeds.

  It exists because the neighbouring `isTransientUpdaterError` cannot see these. electron-updater's
  `newError()` constructs a new `Error` and assigns its own `code`, and `GitHubProvider` rewraps
  twice, so an `HTTP_ERROR_504` arrives as `ERR_UPDATER_INVALID_RELEASE_FEED` and every code-based
  branch misses. The original failure survives only as nested stack text inside the wrapper's
  message, so the check reads the message, and requires BOTH a feed wrapper (by code or by the
  literal phrase the wrapper writes) and a transient shape in the text. A genuinely malformed feed
  carries no transient shape and stays reportable.
- **A denied elevation prompt is counted, not reported.** `isElevationDeniedError`
  (`src/main/updater.ts`) gates the same `reportHandledError` call from the same position, one
  branch below the one above. A Linux user on a `.deb` or `.rpm` install who presses "Restart to
  update" on an update that goes through the package manager, and then dismisses the polkit
  dialog, has declined the update, which is their own choice and not a defect. The `app_error` counter still fires, so "how often is a Linux update declined"
  stays answerable.

  It is a message pattern rather than a `UserConfigurationError` subclass, against that class's own
  advice, because the throw site is third-party: `BaseUpdater.spawnSyncLog` throws a bare
  ``Error(`Command ${cmd} exited with code ${status}`)`` with no `code` and no `cause`, so the
  message is all there is to test. Only exit 126 and 127 are suppressed, and pkexec(1) is what
  makes those two safe. It exits 126 when the user dismissed the dialog and 127 when the user is
  not authorized or authentication failed, both meaning the elevated command never ran; when the
  command does run, pkexec returns that program's own value, and `dpkg` exits 1 or 2 while `rpm`
  exits 1. A genuine install failure therefore never wears either code.

  Exit 1 is not matched. `gksudo` / `kdesudo` exit 1 when cancelled, which is indistinguishable
  from a command that ran and failed, so those declines still report.
  `LinuxUpdater.determineSudoCommand` picks `pkexec` on a stock GNOME or KDE desktop, which is the
  case this was written for. A bare `sudo` exit 1 has its own gate, the sudo fallback entry below.
  Because the pattern hand-matches a third-party
  template, `tests/unit/updater-error-classifier.test.ts` reads the installed
  `electron-updater` and fails if that template is reworded or a fifth sudo front-end appears.
- **A refused macOS authorization is counted, not reported, and a denial is told.**
  `isAuthorizationRefusedError` (`src/main/updater.ts`) is the macOS twin of the gate above, at the
  same position. Squirrel.Mac's ShipIt asks for admin rights when the app or its folder is not
  writable by the user running it (an app an administrator put in /Applications, run by a standard
  user), and macOS shows a password prompt. OSStatus -60005 (`errAuthorizationDenied`) is the
  rights refused, and -60006 (`errAuthorizationCanceled`) is the user pressing Cancel. Neither is a
  defect (DESKTOP-4M). The match is the `OSStatus error -60005` (or `-60006`) text alone: the sentence around it carries a curly
  apostrophe and Squirrel raises it natively, with no stack. A Cancel stays quiet, since the user
  just answered. A denial sets the updater's status to `blocked` (`notifyUpdateBlocked`), as the
  read-only volume below does, because it repeats on every Restart to update. The Updates page
  header then says why. See [macOS updates need an administrator](../releases/deployment.md#macos-updates-need-an-administrator).
- **A read-only volume is counted, not reported, and the user hears about it.**
  `isReadOnlyVolumeError` (`src/main/updater.ts`) gates the same `reportHandledError` call from
  the same position as the two above. A macOS app launched straight from the mounted DMG, or
  running translocated, cannot write over itself, so Squirrel.Mac refuses the install. That is a
  property of where the user put the app, not a defect: no build of ours would behave
  differently. DESKTOP-1A filed it 11 times from a single install.

  This branch also sets the updater's status to `blocked`, and the Updates page header shows a
  sentence pointing at the Applications folder. The reason is that the condition is permanent and
  silent: an install in this state never updates again and says nothing, so dropping the Sentry
  issue without telling anyone would leave the user on a frozen version indefinitely. It is state,
  not a notice, so a condition every check rediscovers only sets the same state again.

  The pattern matches Squirrel's opening sentence only. Squirrel appends a recovery suggestion
  naming Downloads, macOS Sierra and a GitHub issue URL, none of which identifies the condition.
- **A full disk is counted, not reported, and the user hears about it.**
  `isNoSpaceError` (`src/main/updater.ts`) matches `No space left on device` in the message, the
  form Squirrel.Mac's `ditto` gives when it cannot unpack a downloaded update into ShipIt's cache
  (DESKTOP-6P), or `code: 'ENOSPC'`, the form a Node write on the download path gives. It sits
  beside the read-only gate, below `trackEvent`. A full disk is the host's condition, like the
  disk-full Windows installs (DESKTOP-6D, 6F, 6G), but here the app was left offering a Restart to
  update that did nothing, so the gate sets the status to `blocked` with a sentence asking for
  disk space.

  Unlike a read-only volume, a full disk can clear, so the block ends by itself. Each scheduled
  check that finds the same version hands the cached update to Squirrel again. On a Mac that
  unpacks at download time (Automatic updates on), the block ends when Electron's own updater
  reports the update unpacked. Everywhere else it ends at the next finished download. One episode
  is one count: while the status is blocked for disk space, a repeat of the error returns above
  `trackEvent`. That catches electron-updater dispatching one Squirrel failure twice, and each
  retry that finds the disk still full.
- **A refused update signature is still reported, as one issue, and a modified copy's user hears
  about it.**
  `isSignatureRequirementError` (`src/main/updater.ts`) matches `code failed to satisfy specified
  code requirement`, Squirrel.Mac's errSecCSReqFailed text. Squirrel checks a downloaded update
  against the RUNNING copy's designated requirement, so this means one of two things. The running
  copy is no longer signed by us (an ad-hoc copy's requirement is its own cdhash, which no release
  can satisfy), or a release was signed by another identity. The second would hit every Mac, so
  this gate does not drop the report the way the read-only one does.

  The event has no frames, so Sentry groups it by message, and the message names ShipIt's staging
  folder (`update.<random>`), new on every attempt. That split one install's failure into
  DESKTOP-2R and DESKTOP-2T. `signatureRequirementReport` replaces the folder with
  `update.<staging>` in the message and stack, and reports under the fixed fingerprint
  `['updater', 'signature-requirement']`. The `running_signing` tag tells the two causes apart. It
  comes from `codesign -dv` on the running bundle (`src/main/updater-mac-signing.ts`), read once
  per run:
  - `adhoc`, `unsigned` or `other-team`: this copy was modified or re-signed after it left us.
  - `our-team`: the copy is ours, so look at the release's signing.
  - `unreadable`: codesign failed.

  "Our team" is the Team ID in `src/shared/release/apple-team-id.json`. `build/afterSign.js` fails a
  release leg whose signature or `APPLE_TEAM_ID` disagrees with that file, so the tag cannot go
  stale quietly. Once the tag is known, the branch also sets the status to `blocked`, and the
  Updates page header tells the user to download Kangentic again, with a link to the latest
  release. It skips that on `our-team`, because a fresh download would fetch the same release.
- **A `.deb` install with no package manager is counted, not reported, and the user hears about
  it.** `isPackageManagerMissingError` (`src/main/updater.ts`), the branch below the signature one.
  `electron-updater` picks its updater from the `package-type` marker in `resourcesPath`, so a
  `.deb` unpacked outside dpkg runs `DebUpdater` on a host that may have neither `dpkg` nor `apt`.
  `DebUpdater.doInstall` then refuses before any elevation with a bare `new Error` and no `code`,
  so the message is all there is to test. `BaseUpdater.quitAndInstall` resets its own latch when
  the install fails, so every "Restart to update" click dispatches the error again. DESKTOP-R
  filed two events from two clicks 3 seconds apart on one Arch install. This is not
  `isElevationDeniedError`, because no prompt was shown and nothing was declined. An install pacman
  owns no longer reaches this: `isOwnedByPacman` stops the updater at startup, so the branch now
  covers a `.deb` unpacked by hand.

  It sets the status to `blocked` through `notifyUpdateBlocked`, as the macOS cases, the full disk and the
  sudo fallback below do, so two clicks leave one blocked state. The page header shows the error
  text word for word, with a link to the release page and no other advice. The fix depends on how the package got there, and the event cannot say
  which tool unpacked it. Because the pattern hand-matches a third-party string,
  `tests/unit/updater-error-classifier.test.ts` runs it over the messages in the installed
  `DebUpdater.js` and fails if none or more than one matches. `RpmUpdater` has no equivalent
  check, so this is the only message to match.
- **A sudo fallback that cannot prompt is counted, not reported, and the user hears about it.**
  `isSudoFallbackFailure` (`src/main/updater.ts`), the branch below the package manager one,
  matches `Command sudo exited with code 1`. The command name is the elevator `electron-updater`
  picked, and `sudo` is its fallback when none of `gksudo`, `kdesudo`, `pkexec` or `beesu` is on
  PATH. A GUI-launched app has no terminal for sudo to ask on, so sudo exits 1 at once, for
  `dpkg -i` and again for the `apt-get install -f -y` repair. No prompt is shown, the app does not
  quit, and every click repeats it. DESKTOP-44 filed this from an Ubuntu 26.04 host without
  pkexec. `RpmUpdater` elevates the same way, so the gate covers `.rpm` too.

  sudo also exits 1 when the package manager under a passwordless sudo fails, which is a real
  defect, so the message alone does not decide it. The branch runs `sudo -n true` through
  `execFileAsync`, in the pty host. Both failures of one click wait on the same probe, and the next
  failure after it settles runs a fresh one. Any non-zero exit means sudo needed a password: classic sudo
  exits 1, and sudo-rs parses `-n` the same way with an undocumented code. Then the branch logs,
  sets the status to `blocked` ("No graphical password prompt, such as pkexec, is installed.",
  with the terminal command that installs the downloaded package), and drops the report. An exit 0 means sudo could have run the
  install, so the failure reports as structural. A killed or timed-out probe, a spawn error, or a
  pty host that gave no answer also reports, and shows nothing. Both reports carry the probe's
  answer as `sudo_probe` (`can-elevate`, `unknown`), and an `unknown` also carries how the probe
  failed as `sudo_probe_failure` (`timeout`, `signal`, `exit_code`, `spawn_error`,
  `host_unavailable`, `other`, read by `execRunFailureOf`). DESKTOP-44 sent one from v0.60.0, a
  build with this gate, and could not say which of the two let it through. If the status push or the
  reporting tail throws, that is our defect, so the branch reports it straight to
  `reportHandledError`. sudo's stderr is never read: classic sudo translates it, and the
  breadcrumbs had it filtered.
- **An EAGAIN install failure is counted, not reported.** `isResourceUnavailableError`
  (`src/main/updater.ts`), the branch below. DESKTOP-1B is the POSIX `EAGAIN` reaching us through
  macOS's `NSError` rendering rather than through Node, which is the only reason
  `isTransientUpdaterError` misses it: `ECONNRESET` and friends sit beside `EAGAIN` in the same
  errno table, but a Squirrel.Mac error carries no `code` for those branches to read. It is as
  transient as the network blips above and gets the same treatment.

  The pattern matches `Resource temporarily unavailable`, the strerror text, and ignores the
  `The operation couldn't be completed.` sentence in front of it. That half is `NSError`
  boilerplate identifying nothing, and it carries a typographic apostrophe no source pattern
  should have to reproduce.
- **A prerelease build with no matching release is counted, not reported.**
  `isPrereleaseWithNoMatchingRelease` (`src/main/updater.ts`), the last branch before the report.
  `AppUpdater` derives `allowPrerelease` from whether the running version has a prerelease
  component, so a `0.41.0-dev.1` build asks `GitHubProvider` for a `dev` channel, finds nothing
  in the feed, and throws. We publish no such channel, so that is the build's expected steady
  state. DESKTOP-17.

  The predicate is conjunctive and the version half is the point of it. `GitHubProvider` throws
  the same `No published versions on GitHub` sentence from two places: the tag-is-null throw,
  which carries `ERR_UPDATER_NO_PUBLISHED_VERSIONS` and needs `allowPrerelease`, and the feed's
  own entry lookup, which throws it codeless when the Atom feed has no entries at all. On a
  stable build that second one means our releases feed is empty or broken, which still reports.
  `tests/unit/updater-error-classifier.test.ts` pins both throw sites against the installed
  `electron-updater`, and pins the stable-build negative.

  Two gaps are named rather than left implicit. The macOS predicates above get no upstream drift
  guard and cannot: Squirrel.Mac is compiled into Electron and the EAGAIN text is macOS
  localization, so neither string has a source on disk to assert against. A reword would cost a
  rediscovery, not a silent regression, since the issue would simply reappear.
- **Reading `app_error` / `source: updater`: the count is not every updater failure.** The
  suppressions above are not uniform about it, and the split is older than any of them.
  `isTransientUpdaterError` gates ABOVE `trackEvent`, so the classes it catches (a raw
  `ECONNRESET`, `ETIMEDOUT`, `EAI_AGAIN`, `ENOTFOUND`, `ENETUNREACH`, `EPIPE`, an `HTTP_ERROR_5xx`
  / `408` / `429` / `618`, a download whose message reads `Cannot download "...", status 5xx | 408 |
  429 | 618:`, a `net::ERR_`, an aborted request, a failed pipe) produce no event at all. That was the deliberate call when it was written: keep network blips out of `app_error`
  entirely. Every gate added since sits BELOW `trackEvent` and keeps the count.

  A failed download never matches the `HTTP_ERROR_` branch. `doDownload` passes a plain Error with
  no `code` to its callback, so those statuses are matched in its message, `Cannot download "...", status <code>:`.
  DESKTOP-24 was a signed link that expired while the machine slept (status 618), and the next
  check gets a fresh link. `tests/unit/updater-error-classifier.test.ts` renders the template it
  reads from the `httpExecutor.js` electron-updater loads and runs the predicate on the result, so
  an upstream fix or reword fails a test instead of going quiet. A 403 or 404 stays reportable, and
  its URL holds `sig=` and `jwt=`. `stripUrlQueries` in `updater.ts` removes every URL's query and
  fragment from what leaves the app: the report's message and stack, the `app_error` message, and
  the `[electron-updater]` log line (see "Breadcrumbs are filtered at the source").

  The practical consequence: one underlying network failure is counted or not depending on
  whether electron-updater rewrapped it. A feed fetch that fails with an intact errno is
  suppressed silently; the same fetch failing through `GitHubProvider`'s double rewrap loses its
  code, falls through to `hasTransientNetworkCause`, and IS counted. So "how often do update
  checks fail" undercounts by exactly the class that kept its errno. Moving
  `isTransientUpdaterError` below `trackEvent` would make the file consistent, and is the obvious
  cleanup, but it would redefine a metric that has counted the same way since April 2026
  (`5513c7cc`). Treat it as a telemetry decision, not a refactor.

  Also note `sanitizeErrorMessage` truncates to 180 characters, which is shorter than the
  read-only-volume message. The classes are still distinguishable by their opening sentence,
  since there is no per-class tag on the `app_error` event. The Sentry report for a refused
  signature is the one that carries a class tag (`running_signing`).

## Investigating an issue

- **Affected-install counts:** the same pseudonymous, non-reversible `clientId` documented under
  [Unique Installs](usage-analytics.md#unique-installs) is attached as the Sentry user id, so an issue's Users column means
  "installs affected." It contains no personal data and shares the same kill switches. The
  release that sends usage analytics to Umami alone cuts the id from 64 characters to 32, so
  each install shows as a new Sentry user once and an issue's Users count restarts with it.
- **Investigating an issue:** the `/sentry` skill (`.claude/skills/sentry/SKILL.md`) teaches an
  agent to retrieve and diagnose issues from the org. It retrieves through Sentry's own `sentry`
  CLI (`sentry issue list`, `sentry issue view`, `sentry api`) and keeps the raw API endpoints as
  the fallback. Nothing rewrites that output on the way to the reader. Home paths are removed
  earlier: the app rewrites its own home directory in event strings from the first release that
  includes `redact-event-paths.ts`, and every registered project root from the release that carries
  the DESKTOP-21 fix, and Sentry's rule scrubs most stored fields (see "Native crash
  fields" above). An event stored before either change, and any frame `package`, can still carry
  one.

## Sourcemaps and debug files

- **Sourcemaps** upload at release time only: `@sentry/vite-plugin` (renderer) and
  `@sentry/esbuild-plugin` (main/preload) activate when an upload token is present
  (`KANGENTIC_SENTRY_TOKEN`, or the conventional `SENTRY_AUTH_TOKEN` as a CI fallback) AND the
  build is authorized to upload: in CI (`CI=true`), or locally only with an explicit
  `KANGENTIC_SENTRY_UPLOAD=1`, so a developer's persisted token never uploads a local build. They
  generate hidden maps, upload them with debug IDs, and delete them from the output. Nothing ships in the
  artifact; resolution is entirely server-side. The DSN in source is a public routing
  identifier by design, not a secret. `KANGENTIC_SENTRY_TOKEN` is also what the `/sentry`
  skill's raw-API fallback reads. Normal retrieval uses the `sentry` CLI's stored login instead. Both plugins pass an
  explicit `release.name` of `Kangentic@<version>`, matching what `@sentry/electron` reports at
  runtime; left unset the bundler default is `GITHUB_SHA`, which files the artifacts under a name
  no event ever carries. A build that uploads runs its main-process bundles one at a time
  (`runEsbuildBundles` in `scripts/build.js`): the `sentry` package the plugins drive keeps one
  module-global env per command, so two uploads in flight at once leave one of them with no token.
- **A native crash is attributed to the build that crashed, not the one that uploaded it.** Crashpad
  writes the dump; the SDK uploads it on the next launch. If the user upgraded in between, that later
  build's release tag and scope ride along: DESKTOP-M crashed on 0.38.0 and arrived tagged
  `Kangentic@0.39.0`, with an `app_start_time` 21 minutes AFTER the crash and seven breadcrumbs from
  the launch that uploaded it. The same `beforeSend` corrects this from the dump. The crashed build's
  version is Crashpad's `_version` annotation, which lives in the process-level simple-annotation
  dictionary the SDK does not read (it reads the per-module annotation objects, a disjoint set), so
  it is read directly from the attachment. `release` is rewritten keeping whatever prefix it already
  carries, and `contexts.app` is corrected when its `app_start_time` postdates the dump or its
  version disagrees. Breadcrumbs go entirely: the SDK merges the CURRENT scope's breadcrumbs on top
  of the stored previous-run scope, so the two runs cannot be separated after the fact and reading
  them as the crashed session's is a trap.

  All of that applies only to a dump found at STARTUP, which is the sole SDK path that replays a
  stored previous-run scope. The other two native paths fire from `render-process-gone` and
  `child-process-gone` in the session that is still running: they build the event fresh, so its
  breadcrumbs and app context really are the crashed session's and correcting them would delete a
  good trail. Those two are also the only paths that stamp an `exit.reason` tag, which is what the
  correction is gated on. The ownership check above stays unconditional, since a live crash event
  can still pick up a stray foreign dump sitting in the same directory. What the dump itself says
  lands in a `native_crash` context on every event of ours whose dump PARSED: crash time, crashed
  version, uploading version, the main module's file name, the module count, whether the dump was
  found at startup, and which corrections fired. A dump the reader cannot parse keeps its event
  untouched and carries no context block, so the absence of one is itself a signal when triaging.

  `quit_begun` says whether the crashed run had begun quitting. gpu-health.ts's next-boot recovery
  acts only on a run that ended `abrupt`, and a startup-found dump keeps no breadcrumbs, so without
  it a browser fatal at quit and one mid-run look the same (DESKTOP-W). A live event takes it from
  the running session's shutdown flag. A startup-found dump is judged by the previous run's record
  (`src/main/analytics/run-uptime.ts`), which `src/main/index.ts` reads at module scope before
  `initRunUptimeTracking` overwrites it, and only when the crash time falls inside that run (its
  last `at` less its uptime). A dump left from an earlier run gets no answer. Inside the run:
  `abrupt` gives `false`; `clean` gives `true` when the crash came in or after the second of the
  record's `at`, which is when `performShutdown` began, and `false` before it (the dump's stamp
  holds whole seconds). A `failsafe` record's `at` is when the hard failsafe fired, 6 s
  (`HARD_SHUTDOWN_DEADLINE_MS`, `src/main/shutdown-deadline.ts`) after the quit began at the
  earliest. It gives `true` from the second of `at` less 6 s through the second after `at`'s, and
  leaves the key out otherwise. Before that window the failsafe may have fired late, since a timer
  waits for a busy loop, so the quit may already have begun. Past it the dump may be a later
  launch, such as the one an in-app restart's `app.relaunch()` starts, that died before writing
  its own record and so read this one. DESKTOP-W's 0.71.0 event, an Ubuntu GPU fatal in a
  `failsafe` run, went to the mid-run issue because this branch used to leave the key out
  whatever the crash time. `previous_run_exit` names the exit kind whenever the
  dump was placed in the previous run. An absent `quit_begun` means unknown, never `false`.
  `quit_by` (`update`, `os` or `user`, `src/main/quit-cause.ts`) says what began that quit. It is
  in the run record from the same write as `at`, and sent only for a startup-found dump whose
  `quit_begun` is `true`. Sentry DESKTOP-8C, a pty host that died in `conpty.node` while Node was
  freeing its environment, could not say which of two routes it took: a Windows `session-end`,
  which skips the exit drain on purpose, or a drain that ran out its 1500 ms. `os` is the first
  and `user` or `update` the second. A record from a build before the field gives no `quit_by`.
  A Windows sign-out that lands during a quit the user began still reads `user` on a `clean`
  record: a second write would move `at`, which is what `quit_begun` is judged by.
  A `true` also sets the `quit-begun` fingerprint (see "Native and guest crashes").
  Note the SDK decrements its 10-minidumps-per-session budget at capture time, before `beforeSend`
  runs, so foreign dumps consume it too, even though their dumps never upload.
- **Native debug files** ride the same gate: the Windows release build (`scripts/build.js`) also
  uploads node-pty's shipped Windows PDBs (`node_modules/node-pty/prebuilds/win32-*/`) as Sentry
  debug files, so a native crash inside `conpty.node` symbolicates server-side to function and
  line instead of arriving as raw addresses (the DESKTOP-C investigation had to resolve those
  offline). Only the Windows leg uploads, so the release matrix sends them once. Debug files are
  keyed by build id rather than by release, so this upload is unaffected by the release name above.
- **The upload is not allowed to fail quietly**, because for two releases it did. v0.37.0 and
  v0.38.0 both shipped with zero sourcemaps and zero debug files, which is why DESKTOP-D's stack
  was nothing but `Si`, `b`, `cc` in `react-vendor-*.js`. Two independent causes, both silent:
  - The `KANGENTIC_SENTRY_TOKEN` repository secret did not exist, so `${{ secrets.* }}` expanded
    to the empty string and both gates read false. The `preflight-symbols` job in
    `.github/workflows/release.yml` now fails the release before anything is built or drafted,
    and `/release` checks the same secret before it creates the tag.
  - Both plugins skip the upload when `NODE_ENV === 'development'`, logging only at debug level
    and deleting the sourcemaps anyway. `scripts/build.js` sets `NODE_ENV=production` at module
    load, and both it and `vite.config.mts` refuse to build when an upload is authorized (a token in
    CI, or a token with `KANGENTIC_SENTRY_UPLOAD=1`) and `NODE_ENV` is anything other than
    production, which also catches it being unset.

  On top of that, every build now prints which way the gate went, and with a token present any
  upload failure fails the build rather than warning past it.

  An upload that matches nothing is not a failure to the plugins. They only call `logger.warn`,
  which `errorHandler` never sees, and one bundle with no debug id or no map drops out at debug
  level while the build still logs "Successfully uploaded". So `scripts/sentry-upload-gate.js`
  counts the positive case. Each plugin gets a `sourcemaps.resolveSourceMap` hook that records a
  bundle when the upload reaches it with a map beside it, and a gate plugin after Sentry's fails
  the build on any bundle it did not record, whatever the reason the plugin skipped it. esbuild
  holds every `.js` in each build's metafile to that. Vite holds every entry chunk and every chunk
  the bundler wrote a map for. Worker bundles are assets the plugin skips by design, and rolldown
  writes no map for chunks of only its own generated code (`rolldown-runtime`, `preload-helper`).
  The gate plugin's name starts `sentry-` because `demo/vite.config.mts` drops plugins by that
  prefix, and the web demo has no upload to check.
