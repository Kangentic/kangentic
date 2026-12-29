---
paths:
  - "src/main/browser/**"
  - "src/preload/guest-preload.ts"
  - "src/preload/passkey-conditional-shim.ts"
  - "src/main/agent/mcp-http/browser-tools.ts"
  - "src/main/agent/mcp-http/tool-result.ts"
  - "src/devtools/main/cdp.ts"
  - "src/devtools/main/screenshot.ts"
---
# Rule: the browser-automation driver ships; the CDP driver is the single source

The `kangentic_browser_*` MCP tools let an agent drive the user's dev server in a task's embedded
Browser pane (an Electron `<webview>` guest), via Chrome DevTools Protocol attached in-process. This
is a SHIPPED product capability (it targets the user's own app), unlike the dev-only
`kangentic_devtools_*` tools (which debug Kangentic itself over an HTTP bridge and are build-excluded
via `__KANGENTIC_DEV__`). Both surfaces drive CDP through the same helper module. Two risks must stay
closed: the shipped surface accidentally importing dev-only code (dragging it into production), and
the two surfaces forking the CDP driver (so click/type/screenshot semantics drift).

## The rule

- **The CDP driver is shipped and singular.** All `webContents.debugger.*` calls
  (`sendCommand` / `attach` / `detach` / listeners) live in exactly one module:
  `src/main/browser/cdp/cdp.ts`. It operates on a generic `WebContents`. The dev inspection bridge
  consumes it through thin `src/devtools/main/{cdp,screenshot}.ts` BrowserWindow-compat shims; the
  shipped browser-pane driver consumes it directly. Do not add a second `sendCommand` path.
- **Shipped browser-automation code never imports `src/devtools/`.** Files under
  `src/main/browser/**` and the shipped MCP tool files
  (`src/main/agent/mcp-http/browser-tools.ts`, `tool-result.ts`) must not import the dev-only tree.
  Imports flow dev -> shipped only.
- **Every CDP-driving `kangentic_browser_*` tool routes through `browserPaneDriver.withGuest`** and
  declares its capability tier (`observe` / `interact` / `navigate` / `eval`). `withGuest` is the single
  chokepoint that gates the global automation policy, resolves the target pane, attaches CDP, and shapes
  the `{ kind, detail }` error envelope. No tool may attach CDP or read a guest webContents directly.
  There are exactly TWO exceptions, both of which attach no CDP:
  - `kangentic_browser_list_panes`, the discovery tool: it only reads the pane registry (no CDP attach,
    no `sendCommand`) and enumerates every pane rather than resolving one target, so the single-target
    `withGuest` path does not apply. It echoes `automationEnabled` so the agent sees the policy state.
  - `kangentic_browser_close_pane`: closing is renderer state (`browserOpenTasks`), reached by an IPC
    push, so there is no guest to resolve and nothing to drive. It still resolves its single-target
    form through `resolveTarget` and still checks `config.enabled` explicitly, since it never reaches
    `withGuest`'s capability gate. It is annotated MUTATING despite driving no CDP - it changes what is
    on the user's screen.

  `kangentic_browser_open_pane` is NOT an exception: every path that LOADS a URL ends by resolving
  through `withGuest` at the `navigate` tier, which is what makes "the pane is registered AND
  driveable" true rather than merely claimed. Its orchestration lives in
  `src/main/browser/browser-pane-opener.ts`, and the tool passes the tier in explicitly so it sits
  next to the `annotations:` it has to agree with. Its one non-navigating path - the pane is already
  up and no `url` was passed - returns registry status without attaching CDP, so it reports liveness
  (via `resolveLiveGuest`) rather than driveability; do not read the guarantee as covering it.

  Because that tool mutates the screen BEFORE it can reach a guest, it calls the driver's exported
  `capabilityGate` itself, up front. Gating only inside `withGuest` would let a gated-off capability
  open a window and seed a URL and only then refuse. A tool with side effects ahead of its
  `withGuest` call must do the same; the gate stays defined once, in the driver.

  A new tool that drives a pane must still go through `withGuest`.
- **A tool that opens or closes UI is caller-scoped by construction, and says what it did.**
  `open_pane` takes no `sessionId` / `taskId` at all: it targets the caller's own task, so there is no
  argument that could name another project's task. `close_pane` defaults to the caller's project and
  crosses projects only on an explicit `includeOtherProjects`, because a backgrounded project may have
  an agent mid-verification in its pane. Either way the response names the scope it applied and lists
  what it actually closed, so a partial result can never be reported as complete. A detached window
  counts: `close_pane` closes a pane's pop-out window and a bare call closes the caller's own even
  with no pane in it, both reported in `closedWindows`, and `pop_out` closes the window it opened on
  any failure and names the surface left. A window no tool could see or close is what the agent was
  left with when a detach gave up.
- **Every pane target is caller-scoped.** `registerBrowserTools` takes a `BrowserToolDependencies`
  carrying the URL-path `projectId` (always present) and the optional `callerSessionId`, mirroring
  `registerSteeringTools`. `ResolveTargetSelector.projectId` is required and explicitly nullable, so
  every branch of `resolveTarget` refuses a pane outside the caller's project with the
  `foreign-project` kind, and a new call site cannot fall back to process-wide behavior by omission
  (`null` is the deliberate unscoped path: main-process internal callers, plus the ONE opt-in below).
  The family deliberately has NO `project` argument and is deliberately NOT handed the
  `RequestResolver`, so "there is no path to DRIVING another project's pane" is a type-level
  guarantee rather than a convention.

  The single opt-in is `kangentic_browser_close_pane`'s `includeOtherProjects`, which passes
  `projectId: null` for an explicitly named target. It is scoped as narrowly as the feature allows:
  closing is not reading or controlling someone else's page, the flag is off by default, and it
  never widens a DRIVING call. A foreign pane can therefore be seen (`list_panes`) and closed, never
  driven. Any OTHER new `projectId: null` call site on this path is the bug this rule exists to
  catch.
  The `list_panes` exception above is only an exception to `withGuest`: it must still scope to the
  caller's project by default. The pane's registered `projectId` is backfilled in
  `BROWSER_PANE_REGISTER` from the session registry, since the renderer's value is ambient
  `currentProject` and a pop-out window's separate store holds it stale across a project switch.
- **A surface's owner is a task, a Command Terminal or a task's Design agent, and every caller
  with a session resolves only its own.** A Command Terminal's owner key is
  `command-terminal::<projectId>::<slot>` and a Design agent's is `design-agent::<taskId>`
  (`src/shared/browser/browser-owner.ts`). A Command Terminal's rides every field the pipeline already keys by task id: the
  registry entry, the lanes, the URL sidecar, the open and close pushes, the Browser pop-out key,
  and the renderer's sets. A Command Terminal's MCP URL names its session (`transient-sessions.ts`),
  and `resolveMcpCaller` (`mcp-http/caller-task.ts`) resolves it to its slot. It never hands out the
  session's synthetic task id, which names no task row; every task-keyed consumer (the workflow
  lock, dev ports, steering, automations) sees no task, and the browser family gets the owner key
  through `callerBrowserOwner`. The single-pane fall-through below applies only to a connection that
  names no session at all. `pop_out` from a Command Terminal whose panel is already in its own
  window is refused with `pop-out-unavailable`, because that window cannot see a Browser window
  beside it and the page would show twice.
- **A Design agent's browser is a hidden page of its own, and it never crosses with the task's.**
  A Designer used to resolve to the task, so it opened, navigated and locked the pane the user was
  looking at, and its captures were capped by that pane's size (#1517, decision 56). Its page is
  an offscreen lane under its own key, open only while a turn uses it. Four things keep it apart,
  and a change that drops one puts the bug back:
  - **Reach.** `callerMayReachSurface` (`src/main/browser/surface-reach.ts`) is the one rule: a
    Designer's page answers only its Designer, and a Designer reaches only its own page.
    `resolveTarget` refuses across that line with `foreign-surface` for an explicit `sessionId` or
    `taskId`, and the no-session single-pane rule ignores Designer pages. `list_panes` and the
    server instructions hide a Designer's page from every other caller (`surfaceIsListedFor`), and
    a Designer sees the project's panes with `driveable: false` on all but its own. `close_pane`
    with `all` follows the same rule in both directions. A new reader of the registry that names
    surfaces to an agent asks one of those two functions, never the key's prefix.
  - **Opening.** `open_pane` from a Designer key goes to `openDesignSurface` before anything else
    in `openPaneWithReasonStored`. It never reaches `taskExists`, `browserUrlStore`, the open push,
    `markAgentControl` or the task's pane, and `for-user` shows nothing. With no `url` it opens the
    page its last turn ended on, else the task's ready served build, else the project default. A
    kit or Original capture that opens the page (`forCapture`) takes the served build ahead of an
    address on another site, and opens nothing while that build is still starting
    (`served-build-starting`). `pop_out` answers `pop-out-unavailable`.
  - **Lifetime.** `design-browser.ts` closes the page: at the turn's end and the Designer's end
    (`registerDesignBrowserEnds`, read from `'activity'` going idle, since an interrupted turn
    fires no turn-ended event), when the task leaves its column, in `closeTaskWindows`, and before
    a parked Stop script. A turn or Designer end, and the Stop script, keep the address for the
    next turn (`closeDesignBrowser`); a column move and `closeTaskWindows` drop it
    (`forgetDesignBrowser`). A served build that stops closes the page and drops the address only
    when they are on that server (`closeDesignBrowserOnServer`): a serve command that fails
    seconds into a turn must not close a page the Designer has open on another site. All three are
    synchronous and never throw. A page that closes itself drops its address too, through
    `setLaneClosedItselfListener`, wired in `ipc/handlers/browser.ts`. An end that lands while
    `openLane` is still seeding the jar cancels that open (`openingLanes`), and a cancelled open
    keeps the address. There is no control that closes it, by the owner's decision: the
    Artifacts badge is the sign that the Designer works, and with the view open the canvas's edge and
    the mark in its bar are.
  - **Indicators and passkeys.** `offscreenSurfaces()` leaves Designer keys out of the offscreen push
    and `crashedSurfaces()` out of the crashed one, so the card globe and the Browser button mean
    the task's own browser. The page uses the task's cookie jar ([[cookie-jar-sharing]]), so
    `markAgentControl` skips a Designer key: no person ever presses that page, so nothing would end
    the mark. The lane itself is still armed directly, at its first load and at each drive.
- **A surface handle names one tab for its lifetime, and a task-bound caller resolves only its own
  task's surfaces.** The registry (`browser-pane-registry.ts`) keys an entry by a handle bound to the
  guest webContents (`pane_<8hex>` minted by main, `lane_<8hex>` by the lane manager), never by the
  agent session id: re-registering the same guest updates its owner in place and keeps the handle,
  and a different guest always gets a new one. It used to key by session id and overwrite on
  register, so one id was observed bound to nine guests in a single agent session and an agent
  holding it silently addressed a different tab (fresh `sessionStorage`) on consecutive calls. A
  handle whose guest is gone is remembered and answers `surface-gone`, naming the replacement; a
  value that was never a handle answers `no-pane-open` with the same pointer. The implicit default
  for a caller with a task resolves that task's ONE surface (its visible pane, else the offscreen
  form of it) and never falls through to another task's pane; that fall-through was observed
  navigating a sibling task's logged-in app to an identity-provider URL. Only a connection that
  names no session uses the project-wide single-pane rule; a Command Terminal resolves its own
  owner key exactly as a task's agent does. The renderer unregisters by the guest id it registered
  (`BROWSER_PANE_UNREGISTER` takes a `webContentsId`), which is what makes an out-of-order unmount
  structurally unable to clobber a newer registration.
- **A task has exactly ONE browser surface, and no tool argument can create a second.** Its Design
  agent's hidden page (above) is that agent's surface, not a second one of the task's: no caller
  chooses it, and the task's agent can neither see nor drive it. The task's surface is the
  `<webview>` pane, shown or parked, or - when no pane can mount, which is only ever a backgrounded
  project - the OFFSCREEN form of the same surface. A live offscreen surface stays one until a detail
  is open to reclaim it into: reclaiming into a parked window would reload the page for nothing. A
  Command Terminal's has no detail to wait for, so its `open_pane` always reclaims.
  `openLane` refuses a second for a task (`surface-exists`, or `surface-opening` while the first is
  still seeding its jar), so the invariant is structural rather than a convention the callers keep.

  `open_pane` had an `isolated: true` argument until 2026-09-21 and it came out. An offscreen
  surface sets no entry in `browserGuestTasks` (written only in `BrowserPane.tsx` on the guest's
  `dom-ready`), so nothing in the UI said one existed, the user could not close it, and every
  supervision guard from [[agent-driven-focus]] - the veil, the ring, the label, the pointer block -
  lives on the pane and reached none of it. An agent completed a whole verification run in one with
  no browser on screen. Do not reintroduce an agent-chosen offscreen surface.

  Three things keep the remaining fallback honest, and a change that drops any of them puts the bug
  back: main pushes the offscreen set to the renderer (`BROWSER_OFFSCREEN_SURFACES`, the whole set
  per change, each with whether an agent is driving it) and the card globe and Browser pill read it
  alongside `browserGuestTasks`; the task
  menu's Close destroys it (`BROWSER_OFFSCREEN_CLOSE`, since the ordinary close path retires a guest
  id and clears a pane flag and an offscreen surface has neither); and a pane registering for the
  task reclaims it. The reclaim's URL comes from the LIVE guest, never `browserUrlStore` - that
  sidecar is written by the pane on its own `did-navigate`, and main's guest-side bridge is gated on
  `getType() === 'webview'`, so nothing writes it for an offscreen surface.
- **A page nobody can see closes after 30 idle minutes, and "used" is decided in one place.**
  `idle-browser-sweep.ts` closes a hidden, parked or offscreen page once its registry entry's
  `lastUsedAt` is that old and no drive is running or queued (decision 57). `withGuest` marks every
  drive with `browserPaneRegistry.touch`, so a tool that drove a guest any other way would have its
  page closed under it. The close reason is `idle-closed`, which stays out of `HANDOFF_REASONS`, or the
  page would come straight back offscreen. An offscreen page's live address is saved before it is
  destroyed, and a Design agent's page closes only through `closeDesignBrowser`.
- **A capture works with Kangentic out of sight, and a capture that cannot must fail fast, never
  hang.** Chromium stops compositing a window that is minimized, hidden or fully occluded, and
  `Page.captureScreenshot` then never resolves. Two layers:
  1. `holdGuestRendering` (`cdp/guest-capture-hold.ts`) runs around every capture of a guest. CDP's
     own capturer count passes `stay_hidden=true`, which never shows a hidden guest, so overlapping
     1x1 `capturePage` calls span the capture on BOTH surfaces: the guest with `stayHidden: false`,
     so it draws, and the host with `stayHidden: true`, so its compositor runs. The real app needs
     both: with the renderer reporting hidden, the guest's call alone ended in the 5 s bound, though a
     bare probe window passed on it. Never set the host's to `false`: that works, and flips
     Kangentic's own `visibilityState` four times inside one capture. Measured on Electron 45 from a
     live agent on fresh parked panes: covered and minimized captures in under 200 ms, on a plain
     capture, a full page, png, jpeg and an element, with no visibility change. A minimized Browser
     pop-out captured too, for 12 minutes and after a navigation, so no capture is refused for
     one (decision 44). It must overlap: one
     call fired first hung every shape but the plain one on a minimized host. It stays off a host
     hidden outright (`win.hide()`, so the quit path and macOS Cmd+H), where `capturePage` itself never
     settles and its count would leak. On Linux a born-parked pane captured in under 40 ms on X11
     (xvfb) and Wayland (headless Weston), visible and after the app's own `minimize()`. Neither
     venue has a desktop compositor, and on Wayland a window the USER minimized still reads
     visible while the compositor may stop drawing it, which no hold can undo (decision 44).
     macOS is unmeasured.
  2. `captureScreenshot` races the command against `SCREENSHOT_TIMEOUT_MS` (`cdp/cdp.ts`). This is
     the backstop for whatever the hold does not reach. Do not remove it on the strength of the hold.
     A timeout on a visible host or a lane while the OS holds the CPU below half speed tells the
     agent so, and `withGuest` counts it (`browser_capture_unavailable`) instead of reporting it.
     Efficiency mode on Kangentic's own processes did not reproduce it on NVIDIA and AMD graphics
     (every capture under 120 ms), and Chromium lifts the guest out of efficiency mode itself once
     the hold shows it. The Intel graphics the visible-host events ran on is untested (decision 44).
     Any armed capture, or any lane capture, that times out in a background app whose main holds its
     App Nap activity (macOS) is counted too (`not_scheduled`), whatever its hold sides read. A lane
     never arms, since its offscreen window is never minimized, and it needs no hold: an idle lane
     captured on Electron 45.6.1 in a minimized app. Also counted is a timeout inside which the pty
     host's watchdog says the OS did not run it, read once the host runs again, since it writes that
     line only then. A focused app still reports (decision 44, macOS).
     A timeout of a page still loading is counted last (`page_loading`), so the shapes above keep
     naming the machine. It still reports when the hold armed and the host side never answered,
     which no page can cause. Never key it on the guest side, which reads `none` or `settled` for a
     loading page depending on the window (decision 44).
     A capture in flight when the page commits a new document (a reload, a cross-site load, a
     redirect) never answers, on a lane or a pane, and no hold cures it: the page paints on. So
     `captureScreenshot` sends the capture again at each `did-navigate`, up to
     `MAX_CAPTURE_RESTARTS`, inside the one bound, and a timeout says whether a commit happened
     (`document_commits`). A same-document `pushState` does not hang and does not restart. Keep the
     listener whatever the hold does (decision 44, Windows lanes).
     The reads BEFORE a capture need their own limit, since a page busy in its own code answers none
     of them and the capture's bound never starts. Each goes through `answeredBefore`
     (`cdp/page-read.ts`), and a miss is `page-not-answering`, never reported. Limit each read where
     it is made, not the whole function from outside: `readSettledPageState` holds the guest drawing,
     and abandoning it leaves that hold running until the page answers.
     The hold cannot help a subtree that is not drawn, so nothing that hides a pane uses
     `visibility: hidden`: the Backlog view hides the board's overlay with `opacity-0` and `inert`.
  No drive is refused for a minimized host: `withGuest` used to, at every tier, and that stopped
  `open_pane` itself in a minimized app. Non-pixel tools land there (`MOUSE_MOVE_ACK_TIMEOUT_MS`).
  The same physics is why a retained background pane must be hidden with `opacity: 0` rather than
  `visibility: hidden` or offscreen positioning: those stop compositing, an `opacity: 0` subtree
  does not.
- **A capture of a `<webview>` guest never asks for more pixels than the guest's pane holds.**
  Chromium sizes a capture from the emulated view, the scale factors and the clip, then grows the
  view to match. A guest's view cannot grow, and `CreateTiledBitmap` fills the gap by REPEATING
  the pane, so the agent gets the page tiled in a grid and no error. Every capture is planned by
  `planCapture` (`src/main/browser/cdp/capture-bounds.ts`), which scales anything past
  `widget x display scale` down to fit. `ScreenshotCaptureOptions.surface` is required and
  nullable: a guest caller passes `captureSurfaceAtCaptureTime(webContents, entry)`, and so does
  anything that describes a capture (an image-space click's density, `set_viewport`'s note),
  so the description and the screenshot plan from the same pane. Only a surface
  Chromium can grow (a lane's own window, Kangentic's window under the dev bridge) passes `null`.
  The bound is only as current as its inputs. The pane's size is the renderer's report, which
  trails the pane and stops arriving while the host window draws no frame, and the display scale
  is looked up from the window's bounds (Sentry DESKTOP-48). So with no viewport override
  `planCapture` caps the recorded bound with the page's own `innerWidth x devicePixelRatio`,
  which tracks the pane's real pixel count there to within 2 px (measured at display scales 1 to
  2). That count can read past the surface, 937.5 rows for 936 at scale 1.25, so the cap takes a
  CSS pixel and a device pixel off it. Do not use the page's count as the bound unadjusted. Under
  an override the page's viewport is the emulated one and says nothing about the pane. So a
  screenshot builds its surface with `captureSurfaceAtCaptureTime` (`viewport-override.ts`),
  which reads the pane's box from the host renderer when the capture is taken
  (`GuestCaptureSurface.current`), and the planner lowers the recorded bound to it on each axis,
  never above the record. A read that times out or finds no box leaves the record standing, and
  the refusal below is the backstop (Sentry DESKTOP-48 on 0.64.0). Never write that read back
  into the registry, whose one writer is the renderer.
  `captureScreenshotWithBudget` also refuses, rather than returns, an image larger than the pane,
  but only from a request that carried a size: a clip, a full page, or a viewport override it
  could not rule out. A full page with no clip counts, because Chromium builds a clip of the
  whole page for it (`CaptureFullPageScreenshot`). A viewport request with none of the three asks
  Chromium for no size and cannot tile, so its image is returned and the recorded pane size was
  the thing that was wrong. All three have to be known: no clip, not beyond the viewport, and an
  attached CDP session that records no override. With no session attached the override cannot be
  ruled out, so that request is refused too. Key the return on the plan's own `clip === null`
  and `captureBeyondViewport`, and on the CDP session's own record of an override, never on the
  planner's inputs, which are missing when the page cannot describe itself. The refusal is the
  backstop if Chromium's sizing ever changes under the planner.
  The page's state is read with `readSettledPageState`, never `readPageCaptureState` alone. A clip
  multiplies the page's CSS size by MAIN's zoom, and the page can trail it: after a pane resize
  Chromium holds a zoom change back until a frame is drawn, so a pane nobody can see keeps the old
  one. Main ahead tiled the image (Sentry DESKTOP-48 on 0.72.0). Main behind cropped it inside the
  bound, which nothing refuses, so only the wait covers that direction. The wait holds the guest
  drawing until `pageHasZoom`, for at most 800 ms. A CLIPPED capture still past the pane is read,
  planned and taken once more, once per call, an element's box included, and every number in the
  response comes from that second reading. Do not "restore resolution" by
  raising the emulated scale factor: that is exactly what shipped the tiling.
- **`eval` is gated off by default.** `kangentic_browser_eval` uses the `eval` capability, which the
  driver blocks unless `AppConfig.browserAutomation.allowEval` is on. Do not ship an ungated
  arbitrary-JS path.

  A scoped DOM operation on ONE resolved node is not an eval path and does not take that gate.
  `selectOptionOnSelector` sets a `<select>`'s value through `Runtime.callFunctionOn` against the
  node's objectId, exactly as `typeText` writes characters: the caller supplies a selector and a
  value, never code. `Runtime.evaluate` with a caller-supplied expression is the line, and it stays
  behind `allowEval`.
- **Every JavaScript dialog is ANSWERED, and that is what makes `Page.enable` safe.** Enabling the
  `Page` domain moves `alert` / `confirm` / `prompt` / `beforeunload` off Chromium's own UI and onto
  the debugger. From that moment the driver owns them: a dialog nobody answers leaves the renderer
  blocked with nothing on screen for the user to dismiss, every later CDP command queues behind it,
  and the pane is wedged until the drive lock times out - the same unrecoverable shape as the
  non-composited capture above, with no backstop.

  So `attachDebugger`'s message listener responds to every `Page.javascriptDialogOpening`, records
  it in a ring, and defaults to DISMISS (the safe direction for all four types). Never enable `Page`
  without that handler, and never add an early return that could skip it.

  The response is ARMED AHEAD of the action rather than chosen after it, and that is forced rather
  than stylistic: a pending dialog blocks the renderer, so the tool call that would answer it could
  not run. `kangentic_browser_handle_dialog` sets the response for the next dialog (or persistently);
  the agent arms, then clicks. Do not redesign this as a reactive prompt.

  **A `beforeunload` is answered twice.** Measured on a live guest: the default dismiss keeps the
  page and `loadURL` rejects with a bare `ERR_FAILED (-2)`, and an accept armed through CDP alone
  lets the page leave while `loadURL` still rejects with `ERR_ABORTED (-3)`, because Electron
  answers it too. So `navigateGuest` gives an armed accept to `will-prevent-unload` as well, and
  reports a dismissed one as `navigation-refused-by-page`. Keep the dismiss default.

  **A drive must not outrun `Page.enable`.** `attachDebugger` is synchronous and its other domain
  enables are fire-and-forget, so the FIRST drive on a guest used to run while `Page.enable` was
  still in flight - and a click that opened a `confirm()` in that window raced ahead of the
  interceptor. `withGuest` therefore awaits `waitForDialogInterception` before running any tool
  body. Every later call on that attachment finds it already settled. A page busy in its own code
  answers late, so the wait ends at the call's own bound with `page-not-answering` and the body never
  runs. Do not move the enable back to fire-and-forget, and do not add a drive path that skips the
  await.

  **Electron draws its OWN dialog too, so the guest is created with `disableDialogs: true`.**
  Measured on Electron 41, and it is not what the CDP docs imply: enabling `Page` and answering
  `javascriptDialogOpening` does NOT stop Electron's delegate. Both fired. The page took our CDP
  answer and carried on while a native "Really delete?" box stayed on screen whose OK and Cancel
  then did nothing, because the answer had already been given - so the box was not redundant, it
  was a lie about what the page would do, and the user had to dismiss one per dialog. The
  suppression lives in `will-attach-webview` (`src/main/index.ts`), where the guest's
  webPreferences are already hardened, because Electron's delegate is not something the CDP path
  sits in front of. Verified after the change that `accept: true` and the default dismiss both
  still work, so suppressing the box costs no control.

  **`prompt()` never reaches any of this on Electron**: it is unimplemented and throws in the page
  rather than opening a dialog, so `promptText` is unreachable for a `<webview>` guest. It stays in
  the API because the CDP path handles it correctly and a future runtime may deliver one.
- **Passkeys go to a virtual authenticator while an agent controls a surface, and it is in place
  before the page's first load.** A sign-in page asks for a passkey as it loads, and Electron hands
  that to the OS, which drew Windows' "Choose a passkey" on an agent's surface with nobody to answer
  it. Chromium never moves a request it already handed to the OS, so arming inside `withGuest`
  alone misses the first load of a lane and of a pane `open_pane` mounts. `passkey-guard.ts` arms at
  three points: a lane before its first `loadURL`, every `withGuest` call at a tier that takes the
  pane (interact, navigate, eval) before the tool body, and a new guest whose owner is marked at
  `web-contents-created`. An observe call arms nothing (decision 50): it leaves the pane to the
  user, so the OS passkey dialog can open for the user while an agent only watches, which is
  right. It comes off at the person's first trusted mouse press or key on the guest outside a
  drive, never on a timer, and in the same tick as the press, ahead of the click that asks for a
  passkey. `ensureVirtualAuthenticator` is never called from `attachDebugger`, for the same reason
  as focus emulation: the dev bridge attaches through it against Kangentic's own window. Measured,
  and the rejected alternatives, in decision 47 of
  `docs/architecture/embedded-browser/decision-log.md`.
- **A page only a person uses has no debugger attached** (decision 58). The mark that arms a new
  guest is keyed by the surface's OWNER (project and task id, or a Command Terminal's owner key),
  never by its cookie jar, which a project's Command Terminals share. `BrowserPane` names the owner on
  its `<webview>` (`src/shared/browser/browser-guest-owner.ts`), and `index.ts` binds it to the guest
  before it asks whether to arm. `BROWSER_PANE_REGISTER` binds it again under the registry's project,
  which is the one a drive marks. The person's press detaches the debugger, and so does the end of the
  last queued call on a page the person has, so an observe call leaves nothing behind
  (`letGoOfPersonsPage`). Five things hold it:
  - A pane is handed to a lane only while an agent controls it. A new path that opens a lane or marks
    an owner for a page no agent used puts the bug back.
  - The press is read from `before-mouse-event`. `input-event` never reports one inside a cross-origin
    iframe, where a CAPTCHA's checkbox and many sign-in forms are.
  - `withGuest` attaches and arms the guest only once it holds the drive lock and has raised the
    agent-input signal (`prepareGuest`). The call ahead of it may detach at its end, and a press
    after the signal is ignored. A prepare ahead of either loses the mark or the debugger.
  - Every way a surface ends drops the mark (`forgetAgentControl`), or the next pane the person opens
    there is armed at construction. So does an open that produced no page: a lane that failed to
    load, or a pane that never mounted. A lane reclaimed into a pane is the exception: the agent has
    it, so a failed reclaim keeps the mark too.
  - What a detach resets is told to the agent on its next call (`pageControlNote`), once. A caller of
    `withGuest` that builds its own answer, an error included, passes the note on (`noteOf`,
    `src/main/browser/driver-note.ts`). New state kept on the CDP session joins that sentence.
  A pane under an emulated viewport stays attached until Reset, which then detaches. Never "simplify"
  that away: the page would lay out again between the person's press and release. A press during a
  running call, a `wait` of up to 45 s included, detaches only when that call ends.
- **A passkey AUTOFILL request never reaches the browser, on any surface, a person's included.**
  The load-time request is `mediation: 'conditional'`. Chrome keeps it silent, and Electron hands
  it to Windows, which drew "Choose a passkey" on every sign-in page a person opened. The guest
  preload (`src/preload/guest-preload.ts`) holds that request pending until the page aborts it and
  reports the capability as off. An explicit request still reaches Windows Hello and the phone,
  which is why the arm above still exists. `installEmbeddedBrowserSessionPolicy` registers the
  preload on the guest Session (`registerPreloadScript`, `type: 'frame'`), so a pane, a pop-out, a
  lane and an OAuth popup all run it. The guest, the popup and the lane set
  `nodeIntegrationInSubFrames: true` and stay sandboxed, so iframes run it too. The preload exposes
  nothing to the page: no `exposeInMainWorld`, no `ipcRenderer`. Its main-world function is sent
  as source text, so it imports nothing. Never set a renderer preload on a guest instead;
  `will-attach-webview` keeps stripping one. Decision 51.
- **A page can close at any wait inside `withGuest`, and that is `surface-gone`, never a report.**
  The guest is asked `isDestroyed()` again after each wait, on lock entry, and first in the catch,
  through the one `goneAnswer` helper. A new `await` before the body gets the same check after it.
  Every method of a destroyed guest throws a `TypeError`, so without it a closed tab reads as our
  defect (Sentry DESKTOP-8J). `browser-pane-driver.test.ts` pins each wait, and that a `TypeError`
  from an open page still reports.
- **Detach is synchronous on shutdown.** `browserPaneRegistry.detachAll()` runs in the synchronous
  `before-quit` path (see [[synchronous-shutdown]]); never make it async.

## Enforcement (self-maintaining)

- **Test:** `tests/unit/browser-automation-invariants.test.ts` scans `src/` and fails if a
  `webContents.debugger.*` call appears outside `src/main/browser/cdp/cdp.ts`, or if shipped
  browser-automation code imports `src/devtools/`. `tests/unit/browser-pane-registry.test.ts` and
  `browser-pane-driver.test.ts` lock target resolution, self-healing eviction, capability gating, and
  the navigation-URL policy. `tests/unit/mcp-browser-tools-project-scope.test.ts` is the
  caller-scoping guard: it enumerates the REGISTERED tools at runtime and fails when one has no
  entry in its args map, so a newly added browser tool cannot ship unscoped even though this rule
  may not be loaded when it is written. Run in CI via `npm run test:unit`.
- **Test (one surface per task):** `tests/unit/browser-lane-manager.test.ts` pins that `openLane`
  refuses a second surface for a task and names the one that exists, that a pane's return reclaims
  it, and that every change announces the offscreen set, a drive's two edges included.
  `tests/unit/browser-pane-opener.test.ts` pins the routing either side of it: a task's own
  agent never starts an offscreen surface while the project is open, an existing one is returned
  rather than duplicated, stays put with no open detail, gives way to a pane with one, and the
  reclaim resolves the LIVE guest's URL over the saved sidecar (red-green: deleting that preference fails the case).
  `tests/unit/mcp-server-instructions-browser.test.ts` fails if `isolated: true` reappears in the
  server instructions, where it would send an agent to a zod schema error instead of a browser.
- **Test (idle pages):** `tests/unit/idle-browser-sweep.test.ts` pins which pages the sweep closes and
  which it leaves. `browser-pane-opener.test.ts` ("closeIdleBrowser") pins that the address is kept
  and that a Designer's never reaches the saved URLs, and ("openPaneForCallerTask") that a url-less
  open reads it back in a backgrounded project. `browser-lane-handoff.test.ts` pins that no lane
  replaces the page, and `idle-browser-wiring.test.ts` that the app starts the sweep.
- **Test (passkeys):** `tests/unit/browser-passkey-guard.test.ts` drives the real `cdp.ts` and pins
  that `attachDebugger` sends no `WebAuthn.*`, the install's exact commands once per session, the
  re-arm after a detach, and that a press outside a drive disarms while one during a drive does not.
  It also pins decision 58: a press detaches in the same tick, waits for a call still running and for
  a viewport override, never touches a lane or Kangentic's own window, and one Command Terminal's
  agent never arms another's pane. `browser-lane-handoff.test.ts` pins that a pane no agent controls
  is not handed off, and `browser-pane-driver.test.ts` ("a page the person has") that an observe call
  ends detached, a queued call attaches again, and the agent is told once per detach.
  `browser-lane-manager.test.ts` pins that a lane's load waits for the arm (red-green: arming after
  the load fails it), and `browser-pane-driver.test.ts` that `withGuest` installs before the body
  and never when the gate refuses. The marks that arm a new guest at construction are pinned where
  they are set: `browser-pane-opener.test.ts` (before the open push), `browser-pane-detach.test.ts`
  (before a pop-out opens and before a dock closes), and `task-windows.test.ts` (dropped when a
  task's work ends). `passkey-guard-wiring.test.ts` reads `src/main/index.ts` and pins the arm in
  the webview branch of `web-contents-created`, after the owner is bound, and the release in the
  `before-mouse-event` and key handlers.
  `tests/e2e/browser-agent-key-focus.spec.ts` reads the debugger on a live guest: off on a page only
  a person opened, on after an agent's click, off at the person's press.
  Whether Chromium honours the arm is Windows-only: re-run `node scripts/probe-passkey-dialog.js`
  on an Electron upgrade.
- **Test (passkey autofill):** `tests/unit/passkey-conditional-shim.test.ts` runs the shim rebuilt
  from its own text and from the minified guest preload bundle in a `vm` world. It pins that a
  conditional get or create never reaches the browser and holds until its signal aborts, that an
  explicit request passes through with the same receiver and arguments, and that the capabilities
  read false. `tests/unit/guest-preload-wiring.test.ts` pins the registration once per Session, a
  preload that exposes nothing and imports only the shim, both `build.js` and `dev.js` building
  it, and the guest's subframe opt-in. The popup's and the lane's opt-ins are pinned in
  `window-open-policy.test.ts` and `browser-lane-manager.test.ts`. Whether the preload runs before
  a page's first script is the probe's `person-*` modes, Windows only.
- **Test (Command Terminal caller):** `tests/unit/mcp-caller-command-terminal.test.ts` pins that a
  Command Terminal session resolves to its slot and never to its synthetic task id, and that its
  bare drive call never reaches a task's pane.
- **Test (Design agent's page):** `mcp-caller-command-terminal.test.ts` and
  `mcp-http-server-browser-scope.test.ts` pin that a Designer's calls carry its own key while its
  caller task stays the designed one. `browser-pane-registry.test.ts` pins both refusals and the
  no-session rule, and `mcp-browser-tools-project-scope.test.ts` and
  `mcp-server-instructions-browser.test.ts` the listing in each direction.
  `browser-pane-opener.test.ts` pins that a Designer's open sends no push, writes no saved URL and
  sets no mark with the task's pane live, the order its address comes from, and `all` in both
  directions. `design-browser.test.ts` pins what a close keeps and a forget drops, and that
  neither throws. `design-agent.test.ts` pins the turn end (idle only, never a permission prompt)
  and the Designer's end; `task-move-clear-archived.test.ts`, `design-serve.test.ts`,
  `task-windows.test.ts` and `stop-script-parked.test.ts` the other ends.
  `browser-lane-manager.test.ts` pins that the two lanes coexist, that the push leaves the key
  out, that an end during the seed or the first load builds or leaves no window, and that a page
  closing itself is announced once,
  `browser-crashed-surfaces-push.test.ts` that a crash of the page is never pushed,
  `browser-passkey-guard.test.ts` that no mark is set, `pane-original.test.ts` that a capture
  opens the page for a Designer and never for a task's agent, and
  `tests/ui/browser-offscreen-surface.spec.ts` that the globe and the Browser button stay dark for
  the key.
- **Test (detached window):** `tests/unit/browser-pane-detach.test.ts` pins that every failure
  after the window opens closes it, before waiting for the pane to come back, and names the surface
  left (red-green: returning the failure as is fails every case in its "cannot finish" block).
  `tests/unit/browser-pane-opener.test.ts` pins that `close_pane` clears the open flag before it
  closes a window, so the close cannot turn into a dock. `tests/ui/browser-pop-out-pane.spec.ts`
  boots a real Browser pop-out and pins that it mounts and registers its pane.
- **Test (capture out of sight):** `tests/unit/guest-capture-hold.test.ts` pins that the hold repeats
  for the length of the capture, ends with it on a timeout too, never asks to stay awake, stays off a
  host hidden outright, and stops stacking calls that do not settle. It also pins that a document
  commit mid-capture sends the capture again and answers with it, that a replaced attempt's failure
  does not end the capture, that a page committing past the cap ends at the bound with no listener
  or timer left (`over_cap`), and that a lane's timeout makes no claim about a window.
  `devtools-screenshot-budget.test.ts` pins that a viewport and an element capture each end at the
  read limit whichever read never answers, with no capture sent and no timer left, and that the
  zoom wait's hold ends with it. Verified
  red-green: against the shipped capture the restart case hangs to the test's own timeout. No
  unit tier has a composited guest, so whether Chromium still draws is the probe's to answer:
  re-run it on an Electron upgrade.
  `tests/unit/error-reporting-mcp-browser-behavior.test.ts` times out a real capture and pins that
  the report names the surface, the host window, the hold, whether the hold's calls on each side
  returned (`host_hold`, `guest_hold`), the time since the last wake, the display server
  (`display_server`, from `--ozone-platform`, never an env value), and the latest CPU speed limit
  (`cpu_speed_limit`, bucketed, `unknown` with none recorded), and whether a document committed
  while it waited (`document_commits`), whether the page was still loading (`page_loading`) and
  whether it answered the capture's newest question (`page_answered`, asked after each attempt and
  again halfway, since the reads before a capture mean the page has just answered when it starts).
  It also pins that a visible host or a lane under a limit
  below half is counted once per surface per run and not reported, that a minimized host and one
  whose window cannot be read still report under the same limit, that an armed timeout in a
  background app with App Nap activity held counts as `not_scheduled` whichever hold sides settled
  while the same timeout in a focused app reports, that a lane timeout there counts the same way
  and reports in a focused app or with no activity held, and that a host hidden outright in the
  background counts when a pty host gap line lands after the timeout and reports with `host_gap`
  when none does. A page still loading counts as `page_loading` with the guest side either way, and
  reports once it had finished loading, with the host side `none`, or behind a hidden host.
  `tests/e2e/browser-parked-capture.spec.ts` opens a pane through `open_pane` as the task's own
  agent, so its window is born parked, asserts `list_panes` reads `parked`, and captures it, then
  captures again once the user's click un-parks it. On CI that is the X11 measurement under xvfb,
  which has no compositor; it cannot speak for Wayland.
- **Test (pane-bounded capture):** `tests/unit/browser-capture-bounds.test.ts` holds its own
  statement of Chromium's `requested_image_size` rule, checks it reproduces the shipped bug, and
  asserts no planned capture exceeds its pane across display scales 1 to 2, four pane sizes, and
  every zoom, ratio and target shape. It also asserts a recorded pane larger than the real one is
  capped by the page's own pixels with no override, and by the pane read at capture time under
  one, and that the record stands under an override when there was no read.
  `tests/unit/browser-viewport-override.test.ts` pins that read: none without an override, the
  host's zoom applied, and the record kept on a missing host, a throw, no match, a collapsed box
  or a timeout. `tests/unit/browser-tools-drive-bodies.test.ts` pins that both screenshot tools
  and an image-space click go through it.
  `tests/unit/devtools-screenshot-budget.test.ts` pins both directions of the refusal: a clip-free
  viewport capture with no override is returned past a stale bound, and a clipped one, a full
  page with no clip, one under an override, and one whose override cannot be read are refused.
  Its "a page still at the zoom before the last change" block pins the wait in both directions, the
  second plan and the numbers that come from it, a refusal after exactly two captures, and one
  capture for a clip-free refusal. `browser-viewport-override.test.ts` pins that `set_viewport` and
  its reset draw a hidden pane before they describe it.
  `tests/unit/error-reporting-mcp-browser-behavior.test.ts` runs a refused capture through the
  driver and pins the tags its report carries, and that `capture_overshoot` and `capture_replan`
  stay out of the latch key. The required `surface` field makes a new call site
  decide at typecheck.
- **Test (visible in the UI):** `tests/ui/browser-offscreen-surface.spec.ts` drives the real board
  and task detail: the card globe and the Browser button's badge light for an offscreen surface and go
  dark when it closes, only the holding task lights, the set is read on mount as well as pushed,
  and the task menu's Close reaches it with this task's project. Each case carries its converse,
  because both indicators render on a boolean OR and a one-sided test passes against a component
  that ignores the new half.
- **Review:** `/code-review` flags a new `kangentic_browser_*` tool that bypasses `withGuest`, an
  ungated eval path, a shipped import of `src/devtools/`, or a `resolveTarget` / `withGuest` call
  site that passes `projectId: null` without being a main-process internal caller.

## Drift over time

New `kangentic_browser_*` tools and new CDP helpers get added as the surface grows, and the
read-trigger gap means this rule may not be loaded when that happens. The single-driver and
no-devtools-import scans are the mechanical backstop: a forked `sendCommand` or a prod->dev import
fails CI the first time it runs, independent of whether this rule was in context. When the tool list
grows, keep each new tool's body going through `withGuest`; when a new CDP primitive is needed, add it
to `src/main/browser/cdp/cdp.ts`, never a second module.

## Scope

The shipped browser-pane automation surface: `src/main/browser/**`, the `kangentic_browser_*` tools,
and the shared CDP driver. The dev-only inspection bridge and `kangentic_devtools_*` tools under
`src/devtools/` are governed by [[dev-tooling-build-exclusion]].
