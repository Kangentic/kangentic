---
paths:
  - "src/main/pop-out/**"
  - "src/shared/pop-out/pop-out.ts"
  - "src/main/index.ts"
  - "src/renderer/pop-out/**"
---
# Rule: pop-out surfaces go through the registry

The pop-out window engine lets a registered UI surface (usage stats, git changes, the task
Browser pane) detach into its own OS-level `BrowserWindow`. It stays a small, declarative system
only if every surface and every window-creation site funnels through the same two registries -
otherwise each new detachable surface becomes a bespoke multi-window rewrite, and a stray
`new BrowserWindow` bypasses the bounds persistence, broadcast fan-out, and synchronous-shutdown
teardown the engine already handles centrally.

This is distinct from `src/renderer/window-manager/` (movable DOM windows inside the single
`BrowserWindow` - task-detail and Command Terminal). Do not extend that system to cover OS-level
pop-outs, and do not conflate the two layers.

## The rule

- **Every OS `BrowserWindow` is created in exactly one of three places:** the main window in
  `createWindow()` (`src/main/index.ts`), a pop-out window in
  `src/main/pop-out/pop-out-window-manager.ts`, or an offscreen browser LANE in
  `src/main/browser/browser-lane-manager.ts` (a headless surface an agent drives; see
  [[browser-automation-driver]]). No other file may call `new BrowserWindow(`.
- **Every such site is also torn down when the MAIN window goes away.** Creation parity is not
  the property that matters on its own: Electron fires `window-all-closed` only at window-count
  zero, so any surviving window silently prevents `app.quit()`, which means `before-quit` never
  fires and `syncShutdownCleanup` never runs - PTYs unkilled, session records unsuspended, DBs
  unclosed, and on Windows the invisible orphan keeps the single-instance lock so the next launch
  exits at once. Pop-outs are swept in the main window's `close` handler and again in `closed`;
  lanes in its `closed` handler, because destroying the window tears down its `<webview>` guests,
  which can trigger the lane hand-off and construct a NEW lane after `close` handlers have already
  returned. The second pop-out sweep is for the warm window below: the main window's renderer is
  still alive between `close` and `closed`, and an ask from it in that gap could have one built
  after the first sweep. A fourth construction site needs a teardown of its own, in whichever of
  the two the same reasoning picks.
- **A window learns which pop-out it is in one of two ways, and the renderer reads it one way.**
  A cold window is built with its descriptor on the command line (`POPOUT_ARG_PREFIX`). A warm
  window is built with only its kind (`POPOUT_WARM_ARG_PREFIX`) and gets its descriptor when an
  open adopts it, through `popOut:adopt`. The preload holds the current one, so the answer
  changes during a warm window's life. Renderer code reads it only through
  `src/renderer/pop-out/read-descriptor.ts`: `readPopOutDescriptor()`, `readWarmPopOutKind()`, and
  `isPopOutWindow()` for "am I the main window". Read it when it is needed. A descriptor latched
  at boot is null for an adopted window's whole life; only the entry may read once, to pick which
  root to mount.
- **The warm window is one hidden window, kept only while an open is likely.** A kind marked
  `prewarm` in `POP_OUT_SURFACES` has one window built ahead of its open, and `open()` adopts it
  (GitHub #1087). The rules that keep it safe:
  - It is built at the same `new BrowserWindow(` site as every pop-out (`constructWindow`), and
    it is not an open window until adopted: no instance key, no `popOut:changed`, no count toward
    `maxInstances`, and of the pop-out fan-out it hears `config:changed` only. A push sent to
    every window (`BrowserWindow.getAllWindows()`) still reaches it.
  - Only `reconcileWarm()` decides to build or destroy it. It builds while a renderer's
    `popOut:prewarm` ask is outstanding, the kind is under its cap, and `canPrewarm()` holds (the
    main window is alive and the app is not shutting down). Never build one from anywhere else.
  - A renderer reports its ask with `usePopOutPrewarm(kind, wanted)`, passing the same condition
    that makes the open possible on screen. Main counts asks per sender and drops a sender's asks
    when its page navigates, its renderer dies or it is destroyed, since a reload runs no effect
    cleanup.
  - A warm window whose renderer died or whose page failed to load is destroyed, not forgotten: a
    `BrowserWindow` outlives its renderer. `PREWARM_FAILURE_LIMIT` failures in a row stop the
    rebuilds until demand starts over.
  - `destroyAll()` destroys it with the open windows.
  - A `prewarm` kind has `needsWebview: false`, because the webview switch is fixed when a window
    is built, and its renderer `SurfaceDescriptor` has a `prewarm` step, the work its hidden page
    does while it waits. That step keeps Monaco behind a dynamic import, as `bootstrap` does.
  - An open may carry a seed: content the opener already shows, for the adopted window to draw
    before its own read answers (`PopOutAdoption`). Main relays it unread to every ask of the page
    that was loading at adoption, and a reload gets none. A root that takes one checks its shape, treats it as a first paint
    only, and still does its own read. Never make a seed the window's source of truth, and never
    put one on a cold window's command line.
  - What a `prewarm` step loads, the adopted root renders on its first commit. A root never puts
    that chunk behind `React.lazy` and a Suspense boundary: a lazy component suspends once even
    when its chunk is loaded, and React holds the content up to 300 ms behind the fallback it
    committed. The step and the root share one loader (`changes-file-diff-pane-loader.ts`), and
    the root keeps the loaded component in state.
  - Bounds, maximize, cascade, title, background color and focus are decided at the open, for a
    warm window as for a cold one. A window is shown once it has been asked to show and its page
    has loaded, whichever comes second.
- **A task-scoped window closes when its task's work ends.** Done, a To Do reset, a backlog demote,
  a delete (single, bulk, MCP, `move_task_to_project`) and a project delete call
  `closeTaskWindows` (`src/main/ipc/helpers/task-windows.ts`). It closes the task's windows through
  `PopOutWindowManager.closeForTask`, which goes through `close()`, so a close from main looks
  exactly like a user close: the bounds timer is dropped and `popOut:changed` carries the new set,
  and the renderer's close effects below run unchanged. It also destroys the task's offscreen lane,
  which a Done move's suspend would otherwise leave behind. Call it after the task's sessions have
  ended and before the reap and the worktree removal. A Browser pop-out closing destroys its guest,
  and the lane hand-off stands a lane up for a pane whose task still has a live agent. A mid-board
  suspend (Pause, Stop, a column that starts no agent) closes nothing, because the user may still
  be testing in those windows. A new terminal transition calls it too.
- **Every `PopOutKind` has a shared metadata entry** in `POP_OUT_SURFACES`
  (`src/shared/pop-out/pop-out.ts`): title, default bounds/min size, `needsWebview`, and the push
  `channels` fanned to that surface's open windows, plus optionally `resolveTitle` (a
  per-instance OS/taskbar title derived from params, read via `resolveSurfaceTitle` by both
  processes), `maxInstances` (a kind-wide window cap, enforced in
  `PopOutWindowManager.open()`, which returns null at the cap and whose IPC handler resolves
  `false`), and `openMaximized` (with no saved bounds yet, open maximized; a user
  resize/move/maximize persists via `popOutBounds` and wins from then on). This is the single
  source both processes read - the main-side window manager for bounds/webview config, the
  renderer for its fan-out declaration.
- **Every `PopOutKind` has a matching renderer registry entry** (`SurfaceDescriptor` in
  `src/renderer/pop-out/surface-registry.ts`, registered via `registerSurface()` in
  `src/renderer/pop-out/surfaces/index.ts`): a root component, a minimal `bootstrap()` (load only
  what the surface consumes, not the full `App.tsx` bootstrap), an `hmrResync()`, and the in-app
  surface it is mutually exclusive with (`inAppSurface`, or `null` for an additive surface - see
  the carve-out below).
- **Every declared fan-out channel is a real `IPC` constant.** A typo silently drops that push
  instead of erroring.
- **Strict mutual exclusivity - for surfaces that HAVE an in-app counterpart.** When such a
  surface's pop-out window is open (`usePopOut(kind, params).isOpen`), the in-app form (overlay /
  dialog / embedded pane) must not also be mounted. Guard the in-app mount site and add a
  `<PopOutButton kind=... params=.../>` to its header/toolbar.

  **Guarding the mount site only SUPPRESSES the render; it does not decide what happens when the
  window closes.** The in-app open flag survives detachment, so by default the surface RECLAIMS
  its in-app slot the moment the window closes. Whether that is right is per-surface, and either
  answer needs a deliberate choice:
  - `stats` and `monitor` clear their in-app store when the pop-out OPENS
    (`AppLayout.tsx`), so reopening later starts from a clean closed state.
  - `changes` clears on CLOSE instead (`renderer/pop-out/pop-out-changed.ts`), because its trigger
    is a stateful pill reading the same flag: clearing on open would leave the pill inactive over
    a live detached window.

  A close-driven effect belongs on the `popOut:changed` PUSH, never in `pop-out-store.setOpen()` -
  `loadOpen()` also calls that on mount and on every HMR `vite:afterUpdate`, so an effect placed
  there rides a re-sync path and a Fast Refresh could close a user's panel. The push carries the
  whole open-key set with no per-key close event, so derive the disappearance by diffing the sets
  and read the vanished key back with `parsePopOutInstanceKey`.

  **Carve-out: an ADDITIVE surface declares `inAppSurface: null`.** `changes-file` is a detached
  read of ONE file's diff, opened FROM the inline diff pane - suppressing that pane would defeat
  the surface, so it has no exclusive in-app counterpart and its origin stays mounted while its
  windows are open. Because an additive surface can hold many windows at once (its instance key
  carries a `filePath` segment), it must declare a main-side `maxInstances` cap instead of
  relying on singleton-per-key behavior; the cap lives in `PopOutWindowManager.open()` because a
  pop-out renderer never receives `popOut:changed` and cannot count its siblings.
- **Task-scoped surfaces resolve their own data from `params`** (`{ taskId, projectId }`), never
  from ambient ` currentProject`/`currentTask` state - a pop-out window is a separate renderer
  process with its own stores.

## Enforcement (self-maintaining)

- **Test:** `tests/unit/pop-out-surface-registry.test.ts` scans `src/main` for `new BrowserWindow(`
  outside the two sanctioned files, asserts the shared-meta `PopOutKind` set matches the renderer
  registry's registered set, asserts every declared `channels` entry is a member of
  `Object.values(IPC)`, and asserts every creation site but the offscreen lane calls
  `applyDevTaskbarIdentity` before its first show. Runs in CI via `npm run test:unit`.
- **Test:** `tests/unit/hmr-resync.test.ts` covers the renderer half of Pattern B/E for
  `pop-out-store.ts` (the store mirroring which windows are open).
- **Test:** `tests/unit/pop-out-changed.test.ts` pins the push-vs-`setOpen` split above: it
  asserts a raw `setOpen([])` (the shape `loadOpen()` and the HMR re-sync take) leaves the
  panel open, while the same disappearance arriving through the push closes it. Folding the
  close effect back into `setOpen` turns it red.
- **Test:** `tests/unit/pop-out.test.ts` round-trips `popOutInstanceKey` against
  `parsePopOutInstanceKey` for every task-scoped kind, so the key a close path reads back
  cannot drift from the one the open path wrote.
- **Test (warm window):** `tests/unit/pop-out-window-manager.test.ts` drives the real manager on
  fake timers: the build delay and a demand flap inside it, the ask count per sender, the warm
  window's absence from the open set and the cap, adoption without a second construction, the
  show that waits for a page still loading, the `popOut:adopt` answers before and after adoption
  and after a reload, the seed reaching every pending ask once and no cold window, the linger and
  its cancel, a failed warm window destroyed and the failure
  limit, `canPrewarm`, and `destroyAll`. `tests/unit/pop-out-surface-registry.test.ts` fails when
  the main window's `closed` handler stops calling `destroyAll()`, when `configure()` loses
  `canPrewarm`, and when a `prewarm` kind needs a webview or has no renderer `prewarm` step.
  `tests/unit/pop-out-read-descriptor.test.ts` pins the live read and fails a renderer file
  outside `read-descriptor.ts` that asks the preload which window it is.
  `tests/ui/changes-file-popout.spec.ts` boots a page as a warm shell, adopts it and sees the
  diff, pins the Changes panel's ask and its withdrawal, and holds a seeded window's own read to
  see the seed drawn first and replaced after. That case also fails when the adopted window
  commits its loading spinner before the pane. `tests/unit/diff-content.test.ts` pins what the
  panel sends as a seed and what the window refuses.
- **Test:** `tests/unit/pop-out-window-manager.test.ts` pins `closeForTask`: every task-scoped
  window of that task in that project closes through `close()`, and nothing else does.
  `tests/unit/task-windows.test.ts` pins the helper. `tests/unit/session-leftover-reap-wiring.test.ts`
  and `tests/unit/mcp-project-context.test.ts` pin each call site's order (after the sessions,
  before the reap) and that a parked task keeps its windows.
- **Review:** `/code-review` flags a new `new BrowserWindow(` outside the manager, a new
  in-app surface added without its mutual-exclusivity guard, or a new terminal transition that
  does not call `closeTaskWindows`.

## Scope

The pop-out window engine: `src/main/pop-out/**`, `src/shared/pop-out/pop-out.ts`,
`src/renderer/pop-out/**`, and the pop-out-specific edits to `src/main/index.ts`
(`createWindow()`'s `configure()` call and the main-window `close` and `closed` handlers). Does not cover the
in-app DOM window manager (`src/renderer/window-manager/`), which is a separate, unrelated system.
