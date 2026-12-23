---
paths:
  - "src/renderer/window-manager/**"
  - "src/renderer/components/browser/**"
  - "src/renderer/components/dialogs/task-detail/TaskDetailBody.tsx"
  - "src/renderer/hooks/useProjectSwitchEffect.ts"
---
# Rule: a retained Browser pane must never remount

An Electron `<webview>` guest dies the instant its DOM node is unmounted or moved. That is why a
task-detail window whose Browser pane is open is kept mounted and hidden instead of being
removed, in two cases that share one mechanism and one predicate (`isWindowDormant` in
`window-manager/store/types.ts`):

- RETAINED across a project switch (`ManagedWindow.retainedProjectId`), so the agent in the
  backgrounded project can keep driving its own pane.
- PARKED when the user closes the window while the task's agent session is live and its pane is
  mounted (`ManagedWindow.parked`), so reopening the task re-attaches the SAME guest: its
  `sessionStorage`, in-memory app state, and the agent's surface handle all survive. Before
  parking, a close destroyed the guest and main handed the page off to an offscreen lane, a fresh
  document; reopening built another; an app whose auth lives in `sessionStorage` logged the
  agent out twice per close.

In both cases the window stays in the `windows` map and keeps rendering at its existing position,
invisible and inert. A window can also be BORN parked: an agent's `kangentic_browser_open_pane` on
a task with no window mounts one that way, so the pane has a host and nothing appears
(`openWindow({ parked: true })`, [[agent-driven-focus]]). It has no guest until the page's
`dom-ready`, so `guestPendingUntil` holds the reaper off past main's own wait on the pane, and the
reaper arms a timer for that, since nothing writes to a store when the time passes.

A third case hides the PANE inside a visible window: HELD (`browserHeldTasks` in the session
store) when the user puts the pane away with the Browser pill, its shortcut, or by opening Changes /
the Description peek over it while the agent is live. The pane stays mounted in its own fixed slot
of the split row (`browserSlot`), absolutely positioned at zero opacity behind the full-width
terminal, and showing it again is a style change. Two callers hold: `toggleBrowserOpen`, and
an agent's own-work `open_pane` (`applyAgentPaneOpen`), which mounts the pane that way. An agent's
`close_pane`, hydration, and the user's own Close browser (`components/browser/close-browser.ts`:
the red-tinted "Close browser" button leading the pane's navigation bar and the kebab item of the
same name) call `setBrowserOpen(taskId, false)` without `hold` and DISCARD. A user close tells main FIRST
(`closePaneByUser`, reason `user-closed`) so the hand-off stands no lane up for it. A held pane counts as mounted for
parking and retention, and the park reaper releases the hold when the session stops.

**The reaper releases a TASK's hold only.** A Command Terminal's pane is held in the same set under
its owner key (`command-terminal::<projectId>::<slot>`), and that key names no task. The sweep used
to ask whether a task with that key had a running session, found none, and released the hold in the
tick it was set: an agent's own-work `open_pane` mounted nothing and timed out, and the Globe pill
or Changes lost the page it hid. `sweepHiddenPanes` skips a key `isCommandTerminalBrowserOwner`
matches. Main ends that hold when the terminal ends for good (`command-terminal.md`). Never decide
the release by calling `findLiveCommandTerminalSession`. A branch switch leaves the slot with no
session for a moment, and the page would go in that gap. Any new key kind that joins `browserHeldTasks`
needs the same decision before it ships.

A fourth case hides the whole BODY inside a visible window: the task's edit form. The form used to
replace `TaskDetailBody`, which unmounted a live pane and destroyed its guest, once on opening the
form and again on leaving it. While a guest is registered for the task (`browserGuestTasks`),
`TaskDetailWindow` now keeps the body mounted under the form (`bodyConcealed`), in a wrapper that is
`display: contents` while the body shows and `absolute`, `opacity: 0` and inert under the form. The
terminal comes down as it does in a dormant window, the pane reports `hidden`, and a window closed
from its form leaves the form as it parks, so the next plain open shows its terminal. With no guest
registered the body unmounts for the form as before.

The failure mode is silent. A remounted pane looks identical on screen and in the DOM: same
element, same URL, same everything. What is gone is the guest's identity, and with it the agent's
CDP session.

**A dev-mode save was a third remount path, and the worst of them**, because it fired on every
edit rather than on a user action: a `use`-prefixed LOCAL (`const useStore = useLayerStore()`) in
five window-manager components made react-refresh set `forceReset`, remounting the whole
task-detail subtree on any Fast Refresh of its import chain. See [[hmr-patterns]]; guarded by
`tests/unit/hook-shaped-locals.test.ts` and measurable with `scripts/hmr-guest-probe.mjs`.

Two more causes were found by live testing, neither visible to any DOM-presence assertion:

- The pane resolved its task URL against the OPEN board's project instead of its own, found
  nothing, fell back to the empty state, and unmounted itself.
- A URL refetch flipped `useBrowserUrl` back to `loading` for one commit. Child effects run
  before parent effects, so this happened BEFORE the window was marked retained, and the pane
  was torn down and rebuilt with a new `webContentsId`.

## The rule

- **Never re-parent a pane.** `WindowLayer` renders windows in stable insertion order and stacks
  purely by `zIndex`. Do not "tidy" retained windows into a separate container, list, or portal;
  leaving the entry in the map is the entire mechanism.
- **A dormant window's render tree must not change shape.** Style changes are free. Adding,
  removing, or reordering an element ABOVE `BrowserPane` is not: React matches the fixed JSX
  children of `TaskDetailBody`'s split row by index, so a shifted index remounts the pane. The
  terminal is dropped by swapping the CHILD (`{dormant ? null : <TerminalTab/>}`), never by
  dropping its wrapping elements. The Browser pane has its OWN slot in that row (`browserSlot`),
  distinct from the slot Changes and the Description peek share, so hiding the pane or opening
  another panel over it restyles the slot and never moves `BrowserPane` between children.
- **The store is the mechanism; the board layer is the policy.** `parkWindow` / `unparkWindow`
  hide and revive; `closeWindow` is the unconditional DROP. Every USER close (the X, Escape, light
  dismiss, middle-click) converges on `WindowFrame`'s exit-animation `onClose`, which asks the
  layer's `shouldParkOnClose` (`bridge/window-parking.ts`: a Browser pane that is showing or held,
  on a task with a running session, AND with a `<webview>` guest actually registered for it in
  `browserGuestTasks`). The guest is what parking preserves, so pane-open state alone must never
  park: a pane with no URL renders the empty state and attaches no guest, and parking on the flag
  hid a window indefinitely with nothing inside it to save. A direct `closeWindow` caller is declaring a deliberate drop (displacement to
  another host, the task leaving the board, the reaper that ends a park when the pane closes or
  the session stops), and must be listed in `tests/unit/window-parking-close-paths.test.ts`.
- **A parked window is closed as far as everything but the guest is concerned.** It leaves
  `order`, cannot be focused (`focusWindow` refuses), holds no terminal claim, registers no
  closer, does not own its detail, and the board's `detailTaskId` mirror treats it as gone (so a
  second click on the same card un-parks it instead of being swallowed as "no change"). Not owning
  its detail means main never tells it to let go, so the reaper drops it when the mounted Agent
  Monitor takes the task: the Monitor's pane would otherwise be a second guest beside it.
  `applyWorkspace` never adopts it: a restored copy of a parked anchor is dropped, and
  `releaseRetainedWindows` on return clears the retention a parked window picked up on the way
  out.
- **A pane's project is the TASK's, not the open board's.** Use `retainedProjectId ?? projectId`
  wherever the pane's project is needed (registry registration, the task-URL sidecar, the pop-out
  instance key). The host context supplies whichever board is currently open, which is wrong for
  every retained window.
- **A refetch never tears down a live pane.** Once a URL has resolved, `useBrowserUrl` must not
  return to `loading`, and a refetch that finds nothing must not blank an already-showing pane.
- **Retention is invisible, not absent.** Hide with `opacity: 0`; NEVER `visibility: hidden` and
  never offscreen positioning. Both stop the guest compositing, which makes
  `Page.captureScreenshot` hang until its timeout (measured on Electron 41 and 45; an `opacity: 0`
  subtree composites normally). On Electron 41 the hung capture also wedged the guest's CDP queue;
  on 45 the next command still answers. See [[browser-automation-driver]]. The Backlog view hides
  the board's overlay the same way, `opacity-0` and `inert` (`WindowLayer`), never `invisible`: a
  live agent's screenshot of a pane under it failed until it did.
- **Dormant windows stay out of shared state that belongs to the open project:** the serialized
  workspace (or they persist into another project's layout blob, or a parked window restores
  visible), the tile tree (or a leaf outlives the tree `applyWorkspace` replaces), the reported
  detail-ownership set, the terminal claim set (`dialogSessionIds`), light-dismiss targets, focus
  reconcile, and the dictation target. Read `isWindowDormant` for all of these; never spell the
  two flags out separately.
- **A dormant window is never a dock partner or a drop target.** It keeps floating, invisibly,
  at its old geometry (after a 2-up dock, a full-height half: exactly the shape the edge-dock
  partner search and the drop-zone resolver look for), so `collectCandidatePanes`, `dockWindow`'s
  partner search, and `dockIntoWindow` all skip dormant windows, and `findWindowTreeViolations`
  reports a leaf that points at one. Shipped once: dragging a window across the half a parked
  window used to occupy docked it INTO the ghost, and the survivor came out tiled beside a
  partner it could neither see nor drag away from.

## Enforcement (self-maintaining)

- **Test (identity, load-bearing):** `tests/ui/browser-pane-registration.spec.ts` asserts the
  registered `webContentsId` is unchanged and that no unregister carries it (across a zoom
  broadcast and a session rotation), and `tests/ui/browser-pane-park-on-close.spec.ts` asserts
  the same across a close and reopen: the parked window keeps its id, its webview element, and
  its guest, and un-parks in place. It also pins that a guest computes `visible` under the Backlog
  view, parked or in a window left open, and that the edit form keeps a live pane's guest: no
  unregister going into the form or coming back, a full-size hidden slot, and a window closed from
  its form reopening on its view with the same guest. `tests/ui/browser-pane-hold-on-hide.spec.ts` asserts it
  across a pill hide and show, across Changes opening over the pane, and that the hold parks on
  close, ends when the session stops, and yields to an agent's `close_pane`. These are the only
  assertions that separate "survived" from "silently replaced"; a DOM-presence check passes
  against a brand-new guest.
- **Test:** `tests/unit/window-retention.test.ts` pins the store contract: retention and parking
  are markings that keep the window's id, `applyWorkspace` ADOPTS a retained window rather than
  duplicating or replacing it and never adopts a parked one, dormant windows are excluded from
  serialization and from ownership, and retaining or parking untiles.
- **Test:** `tests/unit/window-parking-close-paths.test.ts` pins that every direct `closeWindow`
  caller is a listed deliberate drop, that `WindowFrame` consults `shouldParkOnClose`, and that the
  board layer supplies the policy and mounts the reaper.
- **Test (hold release):** `tests/unit/window-parking-sweep.test.ts` pins that a held Command
  Terminal key survives the sweep and the reaper's own wake, and that a held task key with no
  running session is still released beside it. `tests/ui/command-terminal-browser.spec.ts` drives
  it in the main window, the one renderer that mounts the reaper.
- **Test:** `tests/unit/browser-screenshot-timeout.test.ts` bounds the non-composited capture, so
  a mis-hidden pane degrades to an actionable error instead of a hung tool call.
- **Review:** `/code-review` should flag any new conditional ABOVE `BrowserPane` in the
  task-detail tree, and any new consumer of the host `projectId` on the pane path.

The tree-shape rule is the one part with no mechanical guard, because "this conditional shifts a
sibling index" is not statically detectable. The identity assertion above is its backstop: it
fails the moment a remount is introduced, whatever caused it.

## Scope

The dormant-window path: the board window manager, `BrowserPane` and its URL hook, the
task-detail split row, the project-switch effect that applies retention, and the board-layer
park policy and reaper. Command Terminal and Monitor layers never set `retainedProjectId` or
`parked`; retention and parking are board-layer only. A Command Terminal's Browser pane is kept
another way: it never mounts inside the panel, but in `CommandTerminalBrowserHost`, which outlives
the panel and hides a pane no slot shows at `opacity: 0` (`command-terminal.md`). The same physics
holds there: never `visibility: hidden`, never offscreen, never a remount. Its hold shares
`browserHeldTasks` with the tasks, and the board's reaper leaves it alone (above).
