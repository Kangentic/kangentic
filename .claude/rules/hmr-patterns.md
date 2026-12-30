---
paths:
  - "src/renderer/**"
---
# Rule: HMR dev-mode parity (patterns A-E)

The team dogfoods Kangentic from `npm start` daily, so a Vite Fast Refresh during a real
session must be visually and behaviourally indistinguishable from a fresh production boot. Five
primitives cover every HMR-sensitive surface; mixing them up causes flaky behavior that only
surfaces in dev, the exact failure mode this project cannot tolerate. Pick the right pattern up
front rather than reaching for ad-hoc fixes later.

## The rule

| Pattern | When to reach for it | How to apply | Example sites |
|---|---|---|---|
| **A. Preserve** | Module-scope state (timers, AbortControllers, caches, registries, counters, scroll positions) that must survive a reload | One object from `sharedModuleState(hotData, '<key>', () => ({ ... }))` (`stores/hmr-store-pin.ts`), with every scalar a field on it. Never a dispose stash, and no `let` without a `// hmr-safe:` reason | `project-cache.ts`, `task-slice.ts` (`moveGenerations`), `useTerminal.ts` (scroll positions), `overlay-gate.ts`, `hmr-generation.ts`, `auto-name-scheduler.ts` |
| **B. Re-sync** | Zustand stores whose truth lives in the main process (IPC-backed) | Add a `load*` / `sync*` call inside the `hmrResyncScheduler.schedule` callback of the `vite:afterUpdate` handler in `App.tsx` | `loadBoard()`, `loadBacklog()`, `loadConfig()`, `loadProjects()`, `syncSessions()` |
| **C. Re-key remount** | Stateful third-party React subtrees whose subscriptions go stale across Fast Refresh (every `<DndContext>`) | `const hmrGeneration = useHmrGeneration();` then `<DndContext key={hmrGeneration}>` | Every `<DndContext>` site, among them `KanbanBoard`, `BacklogView`, `PrioritiesPopover`, `ProjectSidebar`, `ShortcutsTab`, and the sidebar's `ProjectBoardList` |
| **D. Cleanup** | Imperative DOM or global state no React component owns | Add the clear to the top of the `vite:afterUpdate` handler | `.drop-highlight` class removal and `clearDropGapDom()` (the cross-column drop gap) in `App.tsx` |
| **E. Pin instance** | A Zustand store whose only runtime export is the non-component hook, so the module is not a Fast Refresh boundary and a re-eval can hand a SECOND store to part of the tree | `const preserved = import.meta.hot?.data?.x; if (preserved) refreshPinnedStore(preserved, xInitializer); export const useX = preserved ?? create<T>(xInitializer);` plus `import.meta.hot.data.x = useX; import.meta.hot.accept(() => import.meta.hot.invalidate())` | `board-store.ts`, `backlog-store.ts`, `announcements-store.ts`, and the rest of `PATTERN_E_STORES` in `tests/unit/hmr-resync.test.ts` (the authoritative list) |

**Decision tree:**

1. New IPC-backed Zustand store, or a new `load*` / `sync*` method on an existing one? Pattern
   B: add a call in `App.tsx`'s `vite:afterUpdate` handler, inside the
   `hmrResyncScheduler.schedule` callback (see "The re-sync runs once per burst" below).
2. Is that store's only runtime export the non-component hook (`export const useXStore =
   create(...)`, no component exports)? Then the module is not a Fast Refresh boundary, so a
   re-eval (a slice edit, or an edit to a store it imports) can construct a second instance while
   the mounted view stays subscribed to the first. Pattern E: pin the instance via
   `import.meta.hot.data` and self-accept with `accept(() => invalidate())`. Pair with Pattern B.
   The self-accept does not reload the page: Vite re-runs the module, then `invalidate()` hands
   the update on to its importers.

   **The pin refreshes.** A preserved instance keeps the actions it was built with, so without
   more an action a merge adds never reaches it until a full reload (#1052's
   `requestBrowserNavigate`, after which Ctrl+R went to the focused terminal). So the
   re-evaluated module calls `refreshPinnedStore(preserved, initializer)`
   (`stores/hmr-store-pin.ts`), which runs the NEW initializer against the preserved store and
   merges one patch. That patch carries every action that is new or whose source text changed,
   plus every key the live store lacks with its initial value. Live data is never touched. An
   unchanged action keeps its identity, so an effect that lists it in its deps does not re-run.
   An edit to a helper alone, at module level or local to the initializer, does not reach the
   actions that call it, since their own text did not change; that waits for a reload or an edit
   to the calling action. A listener an action registered (knowledge-graph's `attach()`) keeps
   the body it was registered with until that action runs again.

   The initializer has to be safe to call again: no I/O, timers or subscriptions. Every
   module-scope mutable value a refreshing store's actions read lives in ONE object shared
   through `import.meta.hot.data` (`sharedModuleState`), never in a `let`. After a refresh, an
   old action still in flight and its replacement both run, and two copies of a `let` (or a
   dispose stash, which copies a primitive) would let them disagree. The same goes for state an
   initializer makes for itself, such as `projectOverrideWrites` in config-store and
   `headRefreshRerun` in the transient-session slice.

   Every pinned store refreshes. State a factory used to hold in its closure moves where both
   versions reach it: `monitor-store` and `knowledge-graph-store` keep theirs (the fetch guards,
   `attach()`'s subscription handles, `closeCount`) in `sharedModuleState`, and `window-store.ts`
   keeps each layer's id counters on the pinned `WindowManager` (`sequences`), so a refreshed
   action never mints a window id an older one already handed out. A store that cannot refresh
   gets `refreshes: false` and a reason in the test rather than a silent gap.

   A pinned instance outlives the module that built it. So a module-scope
   `useXStore.subscribe(...)` in a pinned store gains one more listener on every update unless the
   module keeps its unsubscriber and calls it in `import.meta.hot.dispose`, as `config-store.ts`
   does. Register that dispose ONCE per module. Vite keeps a single dispose callback per module,
   and a later `hot.dispose` call silently replaces an earlier one, so a second registration
   switches the first one off.

   **The self-accept is unsafe inside an import CYCLE.** Vite answers an `invalidate()` raised
   from a module that participates in a cycle by abandoning the hot update:

   ```
   page reload src/renderer/stores/project-store.ts (circular import invalidate)
   ```

   A full page reload destroys every live Browser pane `<webview>` guest AND every
   `import.meta.hot.data` pin, so it is strictly worse than the stale closures the self-accept
   exists to prevent. Two stores hit this. `project-store` <-> `session-store` was broken outright
   (`stores/session-lifecycle-hooks.ts` late-binds the two session actions project-store needed, so
   project-store no longer imports session-store; the `session-store` -> `project-store` edge stays,
   but one direction is not a cycle) and is now guarded by
   `tests/unit/renderer-store-import-cycles.test.ts`. `session-store` sits in a SECOND cycle that
   cannot be designed away - it needs the arrival-focus arbiter, which needs to know which terminal
   the user is looking at, which needs session state - so it PINS WITHOUT SELF-ACCEPTING, and says
   so at the pin. Prefer breaking the cycle; drop the self-accept only when the cycle is intrinsic,
   and write down which one it is.
3. New `<DndContext>` or other React component wrapping a third-party library with internal
   subscription state? Pattern C: pair it with `useHmrGeneration()` and `key={hmrGeneration}`.
4. New module-scope mutable state (Maps, Sets, AbortControllers, counters, registries) anywhere
   in the renderer? Pattern A: hold it in one `sharedModuleState` object, or annotate the
   declaration with `// hmr-safe: <reason>`. The reason has to cover a SPLIT as well as a reset.
   After an update the old copy of the module is still running beside the new one, so "it starts
   empty and refills" is true only when nothing keeps using the old copy (below).
5. Imperatively setting a class, attribute, or global handle React will not tear down? Pattern
   D: add the clear to the `vite:afterUpdate` handler.
6. New or edited custom hook? Nothing to apply. The hook-signature plugin below gives it a Fast
   Refresh signature, so do not hand-roll `$RefreshSig$` calls or a remount key for it.

**Anti-patterns:** do not combine A and C on the same state; do not add an undocumented ad-hoc HMR
workaround (surface the gap and extend this catalog deliberately); do not gate Pattern A behind
`process.env.NODE_ENV` (`import.meta.hot` is `undefined` in production builds, so the guards
already collapse to no-ops).

**The re-sync runs once per burst of updates, and the rest of the handler runs on each one.** A
fast-forward of the main checkout sends hundreds of updates in a few seconds. With a re-sync on
each, the dogfood app made 8,935 IPC calls in 12.7 s, main stalled for up to 2.8 s, and `ssh -V`
started on main's thread 45 times in 10 s. `utils/hmr-resync-scheduler.ts` holds the re-sync until
500 ms after the last update finishes with no other started: `vite:afterUpdate` arms the timer,
and `vite:beforeUpdate` holds a pending ask while the next update applies. The hold is
load-bearing. Vite's client applies updates one at a time, with the next starting as the last one
ends (no idle gap passed 50 ms), and a single update took up to 1.4 s to apply, so the timer alone
ran the re-sync twice per burst. A held ask runs 10 s after the last update started when none
finishes, because Vite fires no `vite:afterUpdate` for an update whose accept callback throws.
Measured in `/preview` on a replay of a 57-file change: 108 re-syncs and about 4,100 IPC calls per
burst before, 1 and 38 after. The Pattern C bump and the Pattern D cleanups stay per update, in
their order, because each undoes what that one update left behind. A pop-out window's listeners
(`pop-out/usePopOutBootstrap.ts`) coalesce the same way on a scheduler of their own.

**A Vite custom-event listener (`import.meta.hot.on`) is registered at module scope, never in a
React effect.** Each evaluation of a module gets a new hot context, and Vite's client drops every
listener the old context registered. An effect with `[]` deps registered `kangentic:main-stale`
once, the first store edit that re-ran its module removed it, and the dev restart notice never
showed (measured in `/preview`). `utils/dev-restart.ts` registers at module scope, so each
evaluation registers its own, and gates on state in `sharedModuleState`. A pop-out's re-sync
listeners (`pop-out/usePopOutBootstrap.ts`) do the same: the mounted root hands them its re-sync
through `sharedModuleState`, and a main window, which mounts no root, hands them nothing.

**`import.meta.hot.dispose` runs only for the module that accepts the update.** A module Vite
re-evaluates on the way to an importer's Fast Refresh boundary gets no dispose call, so a cleanup
registered there never runs. `monacoConfig.ts` re-evaluates through `ChangesPanel.tsx`, and a
logged dispose callback in it never fired across two edits (measured in `/preview`, Vite 8.3). So
the handler restore it registered there did not run, and an edit wrapped the already-wrapped error
handler again. `import.meta.hot.data` does survive that re-evaluation. So a module that is
neither a Fast Refresh boundary nor self-accepting keeps what its next evaluation must undo in
`import.meta.hot.data` and undoes it at the top of that evaluation, as `monacoConfig.ts` does for
its error handler and its diff editor listener.

A dispose that saves state has the same limit. Vite's client calls a disposer only for the path an
update accepts (`fetchUpdate` in `vite/dist/client/client.mjs`), so the stash is skipped and the
value starts again from its default. About 30 modules saved state that way, and one showed it.
After an update to `project-cache.ts`, a push marked a project dirty in the old copy, the
switch asked the new copy, and the board painted as it was before three automation moves. Even
where a dispose does run, it copies a scalar instead of sharing it. So state goes in
`sharedModuleState`, which writes the object to `import.meta.hot.data` when it is made.

**An old copy of a module keeps running after an update.** Four things hold one, and each reads
and writes that copy's own variables:

- **An effect whose deps all kept their identity, `[]` included.** Fast Refresh does NOT re-run it
  under `StrictMode`, which `index.tsx` mounts. Measured on `useAgentDrivenInvalidation` (`[]`)
  with React 19: one edit re-subscribed it 0 times with StrictMode and once without. React clears
  the flag that ignores deps before StrictMode's second render pass
  ([react/react#29915](https://github.com/react/react/issues/29915), which the React team calls
  intended). `useMemo` and `useCallback` do refresh, so an effect that lists one of their results
  re-runs. So a registry that a mount effect fills is never "refilled by the effect", and an
  effect must be right whether or not a save re-runs it.
- **A pinned store's unchanged action**, which `refreshPinnedStore` keeps on purpose.
- **A live instance**: an xterm, an editor, an observer, or a class built by the old copy.
- **A timer, a listener on `window`, or a promise** the old copy started.

A module that starts a timer or a `window` listener shares the handle too, and the next
evaluation clears it as it loads and starts its own (`terminal-typing.ts`, `tab-focus.ts`). Otherwise
listeners stack, or an edit to the handler waits for a reload.

**An object a factory built, held in a component's ref, outlives an edit of the factory's
module.** Fast Refresh keeps the ref, so the live component goes on calling the old instance,
whose methods the edit may have renamed or removed. None of A to E reaches it. Where a stale
instance can leave state held (a hold that only the instance's answer ends), bound the hold
instead of trusting the answer: `useTerminal`'s `FRAME_HOLD_WATCHDOG_MS` ends a frame hold that
a throw from the repaint wait (`terminal-repaint-wait.ts`) left open.

**A custom hook's hook list reaches its callers only through `scripts/vite-refresh-hook-signatures.mjs`.**
Fast Refresh remounts a component when its signature changes, and a caller's signature includes
each custom hook's own. With Vite 8 and plugin-react 6, a hook outside a component module had
none. Vite runs the refresh transform only on a `.tsx` file or one that imports the JSX runtime.
The refresh wrapper also defines `$RefreshSig$` only in a module that registers a component, so
everywhere else the call hits the preamble's no-op. A hook that gained a React hook therefore left
its caller's state in place, and every later hook read the wrong slot. In task #912, one selector
added to `useDictation` threw "Cannot read properties of null (reading 'getSnapshot')" in
AppLayout, the root boundary took the window down, and an agent stalled behind it. The plugin
marks each `.ts` hook module and defines `$RefreshSig$` where the wrapper did not. Every renderer
dev server registers it: `vite.config.mts`, `scripts/worktree-vite-config.js` and the probe. A
hook-list change now remounts the caller. So does renaming a hook's result variable, because a
signature is keyed on each call and its binding, as for a component's own hooks. For a hook
AppLayout calls, that is a whole-window remount and every Browser pane guest goes with it. A
comment-only edit still refreshes in place. Replay a commit's edit with
`node scripts/hmr-guest-probe.mjs --file <hook> --edit-from <commit>~1`, and add
`--no-hook-signatures` to see it land without the plugin.

**An edit to the renderer entry, or to a plain module the entry imports, reloads the page.**
`src/renderer/index.tsx` has no importer and accepts nothing, so Vite answers an edit to it with
`page reload src/renderer/index.tsx`, and every live Browser pane guest goes with the page. A
module the entry imports that is neither a Fast Refresh boundary nor self-accepting has the same
fate, because its update reaches the entry with nothing in between to take it. `lib/ipc-error.ts`
reloaded the page on every edit while the entry imported `rejectionMessage` from it (both
measured with the probe). That function now lives in the leaf `src/shared/error-reporting/reported-failure-marker.ts`,
which the entry imports, and `ipc-error.ts` re-exports it. In a burst the reload comes last, since
Vite's client applies its messages one at a time and the reload waits behind every update queued
ahead of it. The number of re-syncs has no part in it. Keep the entry's own imports few, and
import a small leaf module there before a widely edited one.

**A class component's module is the same hazard one level down.** Fast Refresh remounts a class
whenever its module is re-evaluated, and the whole-window `ErrorBoundary` is a class that wraps
everything: a comment-only edit to `ErrorBoundary.tsx` destroys the guest, and so does an edit to
any plain module it imports. It imported `lib/ipc-error.ts` until the same change; the restart
failure line is now `RootRestartFailure`, a function component in its own module. It imported
`utils/focused-terminals.ts` too, whose edits cost the guest the same way (measured). The registry now
registers its release with `utils/terminal-focus-release.ts`, and the boundary calls that. Keep a class
boundary's imports to leaves and function-component modules.

**Still open.** An edit to `lib/ipc-error.ts` no longer reloads the page or re-evaluates a class
boundary, yet the board's window layer still remounts (the probe reports `window-overlay` removed
from `#window-layer-root`). It re-evaluates 131 modules in one batch, and 23 of the modules that
import it keep the guest when edited alone, so the cause is in how that batch refreshes the layer
and is not yet found. `--list-updates` on the probe prints the batch.

## Enforcement (self-maintaining)

- **Test:** `tests/unit/hmr-resync.test.ts` enforces four things: every IPC-backed store's
  `load*` / `sync*` is called in `App.tsx`'s `vite:afterUpdate`, and none sits above the
  `hmrResyncScheduler.schedule` call, where it would run on every update (B); module state is
  kept in `import.meta.hot.data` or carries `// hmr-safe:` (A, next bullet); every `<DndContext>` has `key={hmrGeneration}` (C); and each instance-pinned store
  (the test's `PATTERN_E_STORES` array - extend it whenever a store adopts the pin) reads and
  writes its instance in `import.meta.hot.data`, self-accepts, registers at most one
  `dispose`, and calls every module-scope `subscribe` unsubscriber inside it (E). A store marked
  `refreshes` must call `refreshPinnedStore` with its preserved binding and may have no
  module-scope `let` in its file or its slice folder; one that does not refresh carries its
  reason. It also fails a pop-out surface whose `hmrResync` does not load every store its push
  listeners write, since a pop-out runs no `App.tsx` and misses the pushes sent during an update.
  Runs in CI via `npm run test:unit`.
- **Test (module state):** the same file parses every module under `src/renderer/**` and
  `src/devtools/renderer` with `tests/unit/helpers/hmr-module-state-scan.ts`. It fails a module that
  calls `hot.dispose` without `hot.accept`, a value built from `hot.data` with a fallback that is
  never written back (`const x = preservedX ?? new Map()`), and, in the `.ts` files of `stores/`,
  `utils/`, `window-manager/` and `pop-out/`, a module-scope `let`. It drives the detector over
  known-bad source first. **Gaps, both review's:** a `const` collection in a module that never
  touches `hot.data` is not flagged, because the scan cannot tell a registry from a constant lookup
  table, and neither is a `let` that starts as `null`, `undefined` or a boolean, a `let` with no
  initializer, or a destructured declaration.
- **Test (double evaluation):** `tests/unit/helpers/hot-module.ts` runs a real module twice against
  one `import.meta.hot` and calls no dispose, as Vite does for a module that is not accepted.
  `project-cache.test.ts` and `hmr-shared-registries.test.ts` write through the first copy and read
  through the second. Reach for it when a module's state is worth a test of its own.
- **Test (entry and class boundary imports):** the same file lists what `src/renderer/index.tsx`
  and `components/ErrorBoundary.tsx` may import and fails on an import outside the list, so a
  widely edited module cannot join either without a decision. It reads their own imports only; a
  module reached through one of them is measured with the probe.
- **Test (re-sync scheduler):** `tests/unit/hmr-resync-scheduler.test.ts` drives the scheduler on
  fake timers: a burst runs once, an update that takes longer to apply than the quiet period does
  not run it early, a held ask runs at the ceiling, and a run that throws leaves it usable. Runs in
  CI via `npm run test:unit`.
- **Test (refresh):** `tests/unit/hmr-store-pin.test.ts` refreshes a real store with a new
  initializer and asserts the new and changed actions arrive, an unchanged one keeps its
  identity, a new key takes its initial value, and live data is untouched. Runs in CI via
  `npm run test:unit`.
- **Test (cycles):** `tests/unit/renderer-store-import-cycles.test.ts` fails on any value-import
  cycle under `src/renderer/stores/**`, naming the loop. This is the mechanical guard for the
  circular-import reload above; it follows value imports only, since `import type` is erased and
  cannot create a runtime edge. Runs in CI via `npm run test:unit`.
- **Review:** the `hmr-parity` agent audits all five patterns; `hmr-integrity` is the narrow
  Pattern B store-registration check. A Vite custom-event listener registered in a React effect
  instead of at module scope is review-only: no test drives a Vite custom event, since the UI tier
  runs a plain dev server with no `scripts/dev.js` behind it. Whether an `hmr-safe:` reason holds
  for a split is review-only too.

- **Test (hook signatures):** `tests/unit/vite-refresh-hook-signatures.test.ts` runs a `.ts` hook
  module, a hook-only `.tsx` module and a component module through a real dev server with and
  without the plugin. Without it, the first gets no signature and the second gets only the no-op.
  With it, each defines exactly one `$RefreshSig$`. The test also fails on a renderer `.ts` module
  that exports a hook the plugin does not mark, and on a renderer dev config that does not
  register the plugin. Runs in CI via `npm run test:unit`.

- **Test (hook-shaped locals):** `tests/unit/hook-shaped-locals.test.ts` fails on any INDENTED
  `const`/`let` whose name starts with `use` + an uppercase letter, under `src/renderer/**`.
  react-refresh's Babel transform reads such a call as a custom hook, cannot put a local binding
  in the component's refresh signature, and falls back to `forceReset: true` - so React REMOUNTS
  the component on every Fast Refresh of its module instead of preserving state. Five window-manager
  components had `const useStore = useLayerStore()`, which is why every task-detail window was
  rebuilt (and every live pane guest destroyed) whenever anything in its import chain refreshed,
  with no page reload and no bailout to point at. Opt out with `// hook-local-ok: <reason>` on the
  declaration or in the comment block directly above it (`tests/unit/helpers/opt-out-marker.ts` is
  the shared reader; it requires the reason, and the marker has to open a comment, so prose that
  quotes one does not count). Runs in CI via `npm run test:unit`.

**The `use` prefix is load-bearing on locals, not stylistic.** This is the third and subtlest of the
three ways a dev-mode save killed a Browser pane guest, and the only one with no visible symptom in
the HMR log at all - the pane simply came back as a new element. Bisecting it needed the probe:
editing `AppLayout.tsx` did NOT remount (the memoized frame skipped the render entirely), editing
`WindowFrame.tsx` did, and renaming one local fixed it.

## Scope

Renderer code under `src/renderer/`. Main-process state is not subject to HMR (esbuild does not
Fast-Refresh the main process).

`config-store.ts` IS pinned and self-accepts. It sits in no cycle: its only store import is
`project-cache`, which does not import it back. Before the pin, any update
that re-evaluated it (an edit to it or to anything it imports) built a second store whose
`appVersion` was never loaded. The status bar lost its version pill, and the devtools mirror plus
the pinned stores that import it kept reading the first instance. Its session-only values (the
last settings tab, the ticked onboarding steps) and its write chain live in `configModuleState`.
`loadAppVersion` is in the `vite:afterUpdate` re-sync as a backstop for an update
that finds no pinned instance and builds a store with no version, and `hmr-resync.test.ts`
requires the call. Its one `dispose` releases the two
module-scope `subscribe` calls and the `matchMedia` listener (see the decision tree's step 2).

`session-store.ts` IS pinned and refreshes, and is the one store that pins without
self-accepting (see the decision tree's step 2). It has no dispose: Vite would never call one, and
the pin already carries every value. `syncController` is module state and lives in
`sessionModuleState`.

A module Playwright loads directly (`tests/ui` importing from `src/renderer`) cannot touch
`import.meta`: Playwright compiles it as CommonJS, where that is a syntax error that stops every
spec importing it. Put what the spec needs in a small file of its own, as
`monaco-error-log-tag.ts` does.

## Measuring it

Do not reason about whether an HMR change preserves a live Browser pane - measure:

```
node scripts/hmr-guest-probe.mjs
```

It boots a headless Vite dev server on the real renderer config, mounts a task's Browser pane
against the UI-tier mock, registers a guest, hides it (the held state), makes a comment-only edit
to a target file, and reports whether the page reloaded, whether the guest's `webContentsId`
survived, whether the pane REMOUNTED (a new element, which a DOM-presence check cannot see), and
Vite's own reload reason. It exits non-zero when the guest dies. `--file <path>` targets a
different module, which is how a remount is bisected to the module that causes it. Each removed
node is named with the element it left (`window-overlay from #window-layer-root`). That tells a
window-layer remount from a pane's own. `--list-updates` prints every module the edit
re-evaluated. For the refresh, `--edit-with <file>` writes an edited copy over the target (a
throwaway action added to a slice) and `--expect-store-key session.<action>` fails unless the
live store has it afterwards.

Two traps it exists to avoid. Vite's reload reason prints only to the DEV SERVER terminal, so a
`/preview` session cannot show it; the probe captures it with a `customLogger`. And
`vite.config.mts` ignores the RELATIVE glob `**/.kangentic/**`, so in a worktree checkout (which
lives at `<repo>/.kangentic/worktrees/<n>`) that glob swallows the whole source tree and the
watcher never fires - the probe uses the absolute-path ignores of the worktree config
(`scripts/worktree-vite-config.js`) instead, which is the config `scripts/dev.js` uses for any
checkout under `.kangentic/worktrees/`. The main checkout's `npm start` still loads `vite.config.mts`.
