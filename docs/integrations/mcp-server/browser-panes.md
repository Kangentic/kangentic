---
type: Reference
title: Browser panes
description: "How agents open, list, close, pop out and resize the embedded Browser pane over MCP: the policy that makes it the only browser an agent drives, surface handles and surface-gone, the one-surface-per-task rule with its offscreen lane fallback and hand-off, Command Terminal panes, a Design agent's hidden page, Browser automation gating, passkeys going to a virtual authenticator while an agent drives, set_viewport's zoom-to-fit emulation, and throttle's network, CPU and per-URL slowdowns."
tags: [mcp, browser, panes]
sources:
  - resource: src/main/agent/mcp-http/browser-tools.ts
  - resource: src/main/browser/browser-pane-opener.ts
  - resource: src/main/browser/browser-pane-reason.ts
  - resource: src/main/browser/browser-engine.ts
  - resource: src/renderer/utils/agent-pane-open.ts
  - resource: src/main/browser/browser-pane-registry.ts
  - resource: src/main/browser/browser-lane-manager.ts
  - resource: src/main/browser/browser-lane-handoff.ts
  - resource: src/main/browser/browser-pane-detach.ts
  - resource: src/main/browser/cdp/guest-capture-hold.ts
  - resource: src/renderer/window-manager/bridge/pane-open-action.ts
  - resource: src/renderer/window-manager/bridge/useBrowserPaneRequestBridge.ts
  - resource: src/main/browser/viewport-override.ts
  - resource: src/main/browser/throttle.ts
  - resource: src/main/browser/throttle-store.ts
  - resource: src/main/browser/browser-automation-config.ts
  - resource: src/main/agent/mcp-http/server-instructions.ts
  - resource: src/main/agent/shared/browser-policy-hook.ts
  - resource: src/main/browser/no-caller-refusal.ts
  - resource: src/main/agent/mcp-http/caller-task.ts
  - resource: src/shared/browser/browser-owner.ts
  - resource: src/main/browser/design-browser.ts
  - resource: src/main/browser/surface-reach.ts
  - resource: src/main/browser/passkey-guard.ts
  - resource: src/main/browser/driver-note.ts
  - resource: src/main/browser/browser-pane-driver.ts
  - resource: src/main/browser/cdp/drive-tier-context.ts
---
# Browser panes

## Browser automation tool surface (`kangentic_browser_*`)

These **shipped** tools let an agent drive the embedded **Browser pane** of a task (an Electron `<webview>` showing the user's own dev server, e.g. `ng serve` on `http://localhost:4200`). They are distinct from the dev-only `kangentic_devtools_*` tools in [Dev-only inspection tools](devtools.md), which debug Kangentic itself. They attach Chrome DevTools Protocol to the pane's guest webContents in-process (no HTTP bridge, no lockfile). Implementation: `src/main/agent/mcp-http/browser-tools.ts` plus `src/main/browser/` (pane registry, driver, shared CDP driver).

Targeting is scoped to the connection's own project (the `<projectId>` segment of the MCP URL). Every **driving** tool (navigate, observe, interact, eval) takes an optional `sessionId` or `taskId`. `sessionId` is a **browser surface handle** (`pane_<8hex>` for a visible pane, `lane_<8hex>` for an offscreen lane), as returned by `kangentic_browser_open_pane` and `kangentic_browser_list_panes`; it is not a Kangentic agent session id. A handle names exactly one guest webContents (one tab) for its whole life: registering the same guest again (a `/clear` rotates the owning session) keeps it, and a new guest always gets a new one, so a handle can never silently retarget to a different tab. When the tab behind a handle is gone, the call fails with `surface-gone`, which says why it went (the task window was closed, the lane was closed, the tab was destroyed), how long ago, that per-tab state (`sessionStorage`, in-memory app state) did not carry over while cookies and `localStorage` did, and names the task's current surface to use instead. A value that was never a handle (an agent session id, say) is refused as `no-pane-open` with the same pointer. Either target must name a surface in the caller's project; one in another project is refused with the `foreign-project` error kind.

Omit both and the implicit default is **own-task-only** for a caller bound to a task: it resolves among that task's surfaces, ranked visible pane first, then the offscreen form of it, and refuses `multiple-panes` (with candidates) when two share the best rank or `no-pane-open` when the task has none. It never falls through to another task's pane, however many are open in the project; that fall-through was observed navigating a sibling task's logged-in app to an identity-provider URL. A Command Terminal's agent gets the same rule for its own pane (see [Command Terminal panes](#command-terminal-panes)). Only a connection that names no session (a human-driven client, or the two-segment `.kangentic/mcp-config.json` URL) uses the project-wide rule: a surface its own session owns, then the single pane open in the project, else `multiple-panes` with candidates. An explicit `taskId` ranks the same way. `kangentic_browser_list_panes` lists the surfaces you can drive.

No tool in the family takes a `project` argument, so there is no way to *drive* another project's pane. Two tools sit outside the driving rule above, both deliberately:

- `kangentic_browser_open_pane` takes neither `sessionId` nor `taskId`, because it always targets the caller's own task.
- `kangentic_browser_close_pane` reaches other projects only on an explicit `includeOtherProjects`, which widens `all` and also lets an explicitly named foreign `sessionId` / `taskId` resolve. That is a deliberate carve-out for "close all browsers": closing a pane is not reading or controlling someone else's page, and retention keeps a backgrounded project's panes alive, so those are exactly what such a request should reach. Without the flag it stays scoped like everything else. Note the asymmetry - a foreign pane can be *seen* (`list_panes` with `includeOtherProjects`) and *closed*, never driven.

Gating: the global **Browser automation** settings tab controls the family, read live per request. `browserAutomation.enabled` is the master switch: when off, the entire `kangentic_browser_*` family is not registered, so the tools never appear in `tools/list` and the instructions omit their guidance section (they would be unusable anyway, and advertising them is wasted context). When `enabled` is on, the sub-capability gates apply: `allowInteraction` gates click/type/keypress/drag (off = observe-only); `allowNavigation` gates navigate; `allowEval` gates eval (off by default); `restrictNavigationToLocalhost` confines navigation to localhost/private hosts (off by default). With `enabled` on, each tool returns an actionable `{ kind, detail }` error when one of those sub-capabilities is gated off, when no driveable pane exists (`no-pane-open`), or when the named pane belongs to another project (`foreign-project`). Every tool works with Kangentic covered or minimized, screenshots included: a capture holds the guest and Kangentic's compositor running for its own length, so nothing has to come to the front. That holds under the Backlog view too. A window hidden outright (macOS Cmd+H) composites nothing the hold can reach, so a capture there fails after a short bound with a `driver-error`, and non-pixel tools (`query_dom`, `click`, `type`, and the rest) keep working. Those results are from Windows: macOS and Linux have not been measured, and a capture there that gets no frame fails in the same bound.

### The only browser an agent drives

While `browserAutomation.enabled` is on, the Kangentic browser is the only browser an agent drives, for any page (localhost, staging, production, a third-party site) and any purpose: checking the app, screenshots or DOM for its own work or an artifact, comparing production with a local build, scraping. This came from a session that drove a project's own Playwright MCP server for a whole task, capturing a production page for an artifact, while these tools sat in its tool list (task #977). The old guidance named Claude in Chrome by prefix but Playwright only as "a script", scoped the pane to verifying the running app, and said not to drive a browser proactively, so the agent judged its capture work out of scope. Three layers say it now:

- **The MCP instructions** (`server-instructions.ts`, every agent): a short `BROWSER` section that states the policy, names `mcp__playwright__*`, `mcp__claude-in-chrome__*`, chrome-devtools and puppeteer servers, computer use and hand-written scripts, and says "open a browser only when the work needs one". Claude Code cuts a server's instructions at 4,096 characters, so the builder keeps under `MCP_INSTRUCTIONS_CHARACTER_CAP`: a pane URL is cut at 80 characters and the project list is shortened, ending in the `kangentic_list_projects` pointer, when the rest would pass it. `tests/unit/mcp-server-instructions-cap.test.ts` fails when the fixed text leaves too little room for a typical list.
- **System prompt text** (Claude and Droid): `--append-system-prompt` with `BROWSER_POLICY_PROMPT` at spawn while the switch is on, and for Claude `--no-chrome`. A resumed conversation keeps the system prompt it started with until it compacts, and a subagent never gets it, so this is guidance, not the guarantee (see [Claude Code](../agents/claude-code.md#new-session)).
- **A PreToolUse deny hook** (Claude and Droid, the guarantee): `browser-policy-bridge.js` denies a browser server's tool with a reason that names `kangentic_browser_open_pane`, reading the switch live, so it holds for subagents and resumed sessions and lets go the moment the switch goes off. Servers are found by package in the configs each CLI loads, whatever the user named them. Droid's half was built from Factory's hooks reference and not run against its CLI (see [Droid](../agents/droid.md#browser-policy)). See [`browser-policy-bridge.js`](../agents/bridge-scripts.md#browser-policy-bridgejs).

There is no switch to allow another browser while this one is on: turn Browser automation off to use one. The hook cannot see whether the user named another browser, so "unless the user names it" is gone from the instructions too. Bash is left alone: running a project's own `npx playwright test` is not driving a browser.

Large output no longer forces another browser: `kangentic_browser_screenshot`, `_screenshot_element`, `_query_dom` and `_eval` take `saveToFile` (see [Browser actions](browser-actions.md#kangentic_browser_screenshot)). `_query_dom` is the one for page HTML, since it needs no `allowEval`.

Tool categories (27 tools):
- **Discovery:** `kangentic_browser_list_panes` - list the Browser panes open in your project and their URLs. Each entry carries `sameProject` and `driveable`, and the response reports `otherProjectPaneCount` / `unknownProjectPaneCount` so an empty list is never mistaken for an idle machine. Pass `includeOtherProjects: true` to also list other projects' panes, which are visible but not driveable
- **Lifecycle:** `kangentic_browser_open_pane`, `kangentic_browser_close_pane` - open and put away panes (below)
- **Navigate:** `kangentic_browser_navigate` - point the pane at an http(s) URL; `kangentic_browser_history` - go back or forward
- **Observe:** `kangentic_browser_screenshot`, `kangentic_browser_screenshot_element`, `kangentic_browser_query_dom`, `kangentic_browser_query_all`, `kangentic_browser_bounding_box`, `kangentic_browser_console`, `kangentic_browser_network`, `kangentic_browser_wait`
- **Interact:** `kangentic_browser_click`, `kangentic_browser_hover`, `kangentic_browser_type`, `kangentic_browser_keypress`, `kangentic_browser_scroll`, `kangentic_browser_drag`, `kangentic_browser_select_option`, `kangentic_browser_drop_files`, `kangentic_browser_handle_dialog`
- **Viewport:** `kangentic_browser_set_viewport` - render at a chosen width and height; `kangentic_browser_pop_out`, `kangentic_browser_dock` - move the pane between the task window and its own OS window. See [Choosing a viewport](#choosing-a-viewport)
- **Throttle:** `kangentic_browser_throttle` - slow the network or CPU, or hold chosen requests, to reproduce a slow visitor. See [kangentic_browser_throttle](#kangentic_browser_throttle)
- **Eval:** `kangentic_browser_eval` - evaluate a JavaScript expression in the loaded page; gated by `browserAutomation.allowEval`

### Which tools lock the pane

A tool that acts on the page takes the pane from the user while it runs and for about 5 s after. During that lock the pane shows a veil and the "Agent is ..." label, the user's clicks do not reach the page, the keys they type go to their terminal instead, and the page's passkey requests go to the virtual authenticator below. A tool that only reads takes none of that: the user keeps clicking and typing in the page while it runs. Every tool's description ends with the sentence that says which kind it is.

- **Lock the pane.** `kangentic_browser_open_pane`, `kangentic_browser_navigate`, `kangentic_browser_history`, `kangentic_browser_click`, `kangentic_browser_hover`, `kangentic_browser_type`, `kangentic_browser_keypress`, `kangentic_browser_scroll`, `kangentic_browser_drag`, `kangentic_browser_select_option`, `kangentic_browser_drop_files`, `kangentic_browser_handle_dialog`, `kangentic_browser_set_viewport`, `kangentic_browser_throttle`, `kangentic_browser_pop_out`, `kangentic_browser_dock`, `kangentic_browser_eval`
- **Leave the pane to the user.** `kangentic_browser_list_panes`, `kangentic_browser_close_pane`, `kangentic_browser_screenshot`, `kangentic_browser_screenshot_element`, `kangentic_browser_query_dom`, `kangentic_browser_query_all`, `kangentic_browser_bounding_box`, `kangentic_browser_console`, `kangentic_browser_network`, `kangentic_browser_wait`

The split follows each tool's capability tier: `observe` tools and the two that attach no CDP leave the pane alone, and `interact`, `navigate` and `eval` tools lock it (`capabilityTakesPane` in `browser-pane-driver.ts`). A runtime guard keeps an observe tool honest: the CDP primitives that send input or scroll the page throw `ObserveTierInputError` when an observe tool's body reaches them, so a read can never type into a page the user is using. `tests/unit/mcp-tool-list-parity.test.ts` checks that the two lists above and each description match the tiers.

This matters when the agent needs the user in the pane. To have the user sign in, the agent opens the pane `for-user`, asks the user to sign in, and then makes only calls that leave the pane alone until the user says they are done. `kangentic_browser_wait` is the call for noticing it, polling for an element the signed-in page shows. The MCP instructions and the Claude system prompt say this in one line each. Before task #1290 every call locked the pane, so an agent that polled `wait` at 250 ms after asking for a sign-in held the user out of the very page they were signing in to. One lock remains in that flow: `open_pane` navigates, so the pane is veiled for about 5 s after it opens, while the user is reading the agent's message.

`kangentic_browser_wait` runs at most 45 s per call. Claude Code ends an MCP call it has waited 60 s on with "The operation timed out." and the tool's own answer is lost, so the cap sits under that, and an agent that needs to wait longer calls it again.

### Passkeys while an agent drives

A sign-in page often asks for a passkey as it loads (passkey autofill), so a saved one can show in its email field. A preload in every guest frame holds that request on every surface, an agent's or a person's, so it never opens the operating system's passkey dialog (decision 51). An explicit request, from a person pressing "Sign in with a passkey" or from a page script, still reaches the OS (Windows' "Choose a passkey"), and on an agent's surface nobody is there to answer it. So while an agent controls a surface, its explicit passkey (WebAuthn) requests go to an empty virtual authenticator instead (`src/main/browser/passkey-guard.ts`, decision 47 in the [decision log](../../architecture/embedded-browser/decision-log.md)). No OS dialog opens. A passkey sign-in fails at once with `NotAllowedError` or `OperationError`, so an agent reads a failure rather than waiting on a prompt, and the `open_pane` and `navigate` tool descriptions say so. The agent signs in another way, or asks the user to sign in in the pane. A passkey the page creates while the agent drives works when the page asks for it by credential id, and is gone when the user takes the pane back.

The authenticator is in place before the page's first load, because a request already handed to the OS never moves: a lane is armed before it loads, every call to a tool that locks the pane arms the surface it drives, and a pane `open_pane` mounts (or a pop-out, dock or lane reclaim builds) is armed as its guest is created. It comes off at the user's first mouse press or key in the page outside a drive, and the debugger with it, so their own passkey sign-ins reach Windows Hello and their phone as before. The agent's next locking call puts both back. A read (a screenshot, `wait`) does not put the authenticator back, because the user has the pane, so the OS passkey dialog can open for the user while the agent only watches. A page that only offers passkeys through autofill needs no reload after the user takes the pane back, because its request is still pending. A pane only the user has used is never armed. The arm does not cover an explicit request from an OAuth popup a pane opens; the popup's autofill request is held like any other.

### When the user takes the page back

A page only the user has used has no debugger attached, whichever tasks or Command Terminals have an agent running (decision 58). An agent that locks the pane holds the page until the user next presses or types in it. That press takes the debugger off, once any call still running on the page has ended. A read of a page the user has attaches for the length of the call and comes off again.

Coming off resets what lived on it: the console and network history, any throttle, request delay or armed dialog answer. The agent's next call says so, in `pageControlNote` beside its result or its error, and so does each later read while the user has the page. A pane rendered at a `kangentic_browser_set_viewport` size stays attached until the size is reset, by the agent or by the pane's Reset chip, so the page does not move under the user's click. A popped-out window sized the same way does not wait, because its size is the window's own.

Attaching waits for the page to answer, and a page busy in its own code answers only when that code ends. A call that runs out of time there gets `page-not-answering`, and nothing was sent to the page. `kangentic_browser_wait` counts it as a poll that found nothing and keeps waiting.

### kangentic_browser_open_pane

`kangentic_browser_open_pane` opens the Browser pane for the **caller's own task** (or its own Command Terminal) and loads a URL, so an agent that hits `no-pane-open` can get itself unstuck instead of stopping to ask the user. It takes no `sessionId` / `taskId`: naming another task is exactly the cross-project hole the caller-scoping work closed, so the target is always the caller's own task and there is no argument that can widen it.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `url` | string | No | Absolute http(s) URL to load. Falls back to the task's saved Browser URL, then the project default. |
| `purpose` | `"for-user"` \| `"own-work"` | Yes | Why the agent opens the pane. `for-user`: a page the user should look at, so the pane opens beside the terminal. `own-work`: a page the agent uses itself (measuring, capturing, checking its own files), so the pane opens behind the terminal. |
| `reason` | string | Yes | One line, up to 80 characters, written to follow "Agent is", for example `measuring canvas board heights`. The pane's label reads "Agent is <reason>" while the agent drives the page. |

A task has exactly one browser surface, so there is no surface to choose: see
[One browser surface per task](#one-browser-surface-per-task) for the `isolated` argument that
used to be here and why it was removed.

`purpose` and `reason` are decision 46 in the [decision log](../../architecture/embedded-browser/decision-log.md). A call without them, with another purpose, or with a reason that is empty or over 80 characters is refused before anything opens: the tool's input schema fails, and the agent gets a tool error naming each field and what to send. The reason is kept per owner (`src/main/browser/browser-pane-reason.ts`): the next call replaces it, and the agent's `close_pane`, the user's Close browser, or the session ending clears it. Nothing is inferred from turns.

The URL is part of the same call by necessity: a pane with no URL renders the empty state and registers no `<webview>` guest, so it is invisible to `list_panes`, `navigate`, `screenshot`, and every other tool in the family. An open-without-navigate would strand the agent in a state nothing can act on. When no `url` is passed and neither fallback exists, the tool fails with `no-url` rather than opening an unusable pane.

Behavior worth knowing:

- **It never opens, raises or focuses a window.** With the task's window closed, the pane mounts in a window born parked: hidden, driveable, screenshots included, and reported as `visibility: parked`. The user opening the task shows that same guest. This reversed an earlier decision, that opening the window was the price of avoiding a dead end (decision 44 in the [decision log](../../architecture/embedded-browser/decision-log.md)). Parked gives the agent the pane without the window.
- **It returns only once the pane is registered and driveable**, resolved through the same `withGuest` chokepoint every driving tool uses, so the agent's very next call cannot race it. The wait is bounded (10s), after which it fails with `pane-open-timeout`. The detail says which half probably failed. Either a page was still loading (a guest exists that has not registered, which a pane does at `dom-ready`), or no loading page was found, so the pane probably did not mount and the address is probably not the cause. The one exception is a call that navigates nothing (the pane is already open and no `url` was passed): that returns the pane's registry status directly, having confirmed the guest is live but not that it is driveable.
- **It is idempotent.** Called again with a different `url`, it navigates the existing pane rather than reopening it; the response's `opened` / `navigated` flags say which happened.
- **The purpose decides what the user sees.** A `for-user` call shows a pane the user hid with the Browser pill (held) in a window the user has open: the same guest and tab, nothing reloads. An `own-work` call never changes what is on screen: a pane not yet open mounts HELD behind the terminal (the Browser button's badge lights, and the user can open it to watch), a held pane stays held, and a showing pane stays showing. On the warm path an own-work call sends the renderer nothing; on the cold path the open push carries the purpose. A Command Terminal's pane follows the same rule with its panel showing. Either way a window the user closed (parked) stays closed however often the agent calls, and the agent goes on driving the page in it. Only `close_pane` discards.
- **The drive label says why.** While the agent drives the page, the pane's existing "Agent is driving" label reads "Agent is <reason>", centred on the page's bottom edge and held clear of the annotation bar in either bottom corner. It comes and goes with the veil and the ring, so it is never on screen after the agent's work in the pane is done. The reason rides the agent-input push (`BROWSER_AGENT_INPUT`), looked up by the guest's owner when a drive starts.
- **The pane it returns carries `visibility`**, the same field [`kangentic_browser_list_panes`](#kangentic_browser_list_panes) reports (`showing` / `hidden` / `parked`, or `offscreen` for a lane). Every value is driveable; it tells you whether the user can currently see what you are doing. On a warm `for-user` call this is a snapshot taken BEFORE the push is applied, so a held pane can still report `hidden` here even though it is being shown. Call `list_panes` afterwards if you need the settled value.
- **It names the pane's engine.** A successful response carries `engine`, the same object [`kangentic_browser_list_panes`](#kangentic_browser_list_panes) returns. See [The pane's engine](#the-panes-engine).
- **It carries the `navigate` capability tier**, since it always loads a URL. Turning off "Allow navigation" in the Browser automation settings therefore disables this tool too. The tier is checked before anything happens, so a gated-off call never mounts a pane or seeds a URL first.
- **A backgrounded project gets the surface OFFSCREEN rather than a refusal.** The board window layer renders only the open project's tasks, so no pane can mount for a backgrounded one. The response then carries `offscreen: true` and a `laneId`; the surface is fully driveable, the user sees it exists on the task card, and it becomes a real pane the moment one can mount. This replaced a `project-not-open` refusal that composed with the `no-pane-open` hint into a loop.
- Refusals it can return besides the shared ones: `no-caller-task` (the connection names no Kangentic session, a manually configured client; its text tells the agent to say so to the user and names no other browser), `command-terminal-not-running` (the caller's Command Terminal has ended), `browser-pane-disabled` (the project has the Browser pane turned off), `task-not-found`, `no-url` (no `url` passed and no fallback readable - for a backgrounded project only the saved URL can be read, not the project default, so pass one), `surface-opening` (the task's surface is still loading its first page; retry), `surface-exists` (a second surface for one task, which the callers prevent), `app-not-ready` (Kangentic is still starting, or its window is gone - also reachable from `close_pane`), and `url-seed-failed` (the URL could not be persisted before the pane was opened).

### kangentic_browser_close_pane

`kangentic_browser_close_pane` discards panes exactly as the user's Close browser control does (the Browser pill only hides, keeping the guest alive for you). It closes the pane, never the task-detail window hosting it. A pane detached into its own OS window by `pop_out` is closed by closing that window.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `sessionId` | string | No | Close the pane for this session. |
| `taskId` | string | No | Close the pane for this task. |
| `all` | boolean | No | Close every pane in scope instead of a single target. Use for "close all browsers". Takes precedence over `sessionId` / `taskId`, which are ignored when set. |
| `includeOtherProjects` | boolean | No | Also close panes belonging to other projects. Widens `all` and an explicitly named target; it does not widen a bare no-argument call, which always means "my own pane". Default false. |

With no arguments it resolves the caller's own pane through the same precedence chain the driving tools use, and it also closes the caller's own detached window when one is open, even if no pane is registered in it. A detach that never mounted its pane used to leave exactly that: a window on screen and only the hand-off lane in the registry, so this call reported the lane closed and the window stayed open. `all` and a named target reach a detached window only through a pane registered in it. Unlike opening, it does **not** require the caller's project to be the one currently open: retention keeps a backgrounded project's panes alive, and those are exactly what a "close everything" request should reach.

Closing a detached window on its own is a dock, because the in-app pane reclaims its slot while the task's open flag is set. So the tool clears the flag first (the same push that puts an in-app pane away) and only then closes the window.

Scope is the caller's project by default, and the response always names the scope it applied (`this-project` / `all-projects`, or `own-surface` for a Design agent's `all`) plus `otherProjectPaneCount` for what it left alone, so a partial close is never reported as complete. `includeOtherProjects: true` is the explicit opt-in for a genuinely global close; it is off by default because another project may have an agent mid-verification in its pane. The response's `closed` and `skipped` arrays report what actually happened rather than what was attempted, and `closedWindows` lists the detached windows it closed as `{ taskId, projectId }`, apart from the panes, since a window can hold none.

Cookie isolation is per task (`persist:kng-<projectId>-<taskId>`) so concurrent tasks' dev environments never share a `localhost` cookie jar, while the per-project identity jar (`persist:kng-<projectId>-identity`) shares non-localhost (IdP) logins across tasks. A project's Command Terminals share one jar of their own, `persist:kng-<projectId>-terminals`, seeded from the same identity jar. See [Embedded browser pane](../../architecture/embedded-browser/browser-pane.md#security-model).

### Command Terminal panes

Every Command Terminal has its own Browser pane, the task window's pane at parity, and its agent drives it with the same tools. Its MCP URL names its session, as a task's agent's does, and `resolveMcpCaller` (`src/main/agent/mcp-http/caller-task.ts`) resolves that session to its Command Terminal slot. It never hands out the session's synthetic task id, so the task-keyed tools (the workflow lock, dev ports, steering, automations) see no task. The browser tools key the terminal's surface by its owner key, `command-terminal::<projectId>::<slot>` (`src/shared/browser/browser-owner.ts`), which rides every field a task id rides: the registry entry, the lane, the saved URL, the pop-out window key. `list_panes` reports `owner` (`task`, `command-terminal` or `design-agent`), `commandTerminalSlot` and `commandTerminalName` (the name its header shows), so that `taskId` value is never read as a task.

- **It resolves only its own surface.** A bare call from a Command Terminal never takes the single pane open in the project, which it used to whenever exactly one task had a pane. An explicit `taskId` or handle from `list_panes` still reaches a task's pane in the same project.
- **`open_pane` shows nothing.** With the panel hidden, it stays hidden: the pane mounts out of sight and the user opening the panel shows it. With the project backgrounded, the surface comes up offscreen as a task's does. The terminal must be running, or the call answers `command-terminal-not-running`.
- **Hiding the panel never reloads the page.** The pane lives outside the panel, so Ctrl+Shift+P, a project switch, Expand, a swap and a branch switch keep the same guest, handle and `sessionStorage`.
- **`pop_out` and `dock` work**, with one refusal: `pop-out-unavailable` when the terminal's panel is already in a window of its own, since the page would show in both.
- **The browser ends with the terminal.** Stop, a phone's end and the agent exiting close the pane, its pop-out and any offscreen lane, and clear the saved URL and layout. A branch switch and a resume in place do not.

### A Design agent's hidden page

A task's Design agent does not use the task's Browser pane. Its browser is a hidden page of its own,
an offscreen lane filed under the owner key `design-agent::<taskId>`
(`src/shared/browser/browser-owner.ts`), so the user, the task's agent and the Design agent can each
use a browser at the same time (#1517, decision 56 in the
[decision log](../../architecture/embedded-browser/decision-log.md)). Its caller task is still the
task it designs for, so the artifact tools, dev ports and the workflow lock read that task. Only
the browser tools get the other key (`callerBrowserOwner`).

- **Nothing it does reaches the task's pane.** Its `open_pane` opens, shows, navigates, resizes and
  locks nothing of the task's, writes no saved URL, and answers `offscreen: true` with a `laneId`
  whatever the `purpose`. `for-user` shows nothing, since there is nothing to show. `pop_out`
  answers `pop-out-unavailable`: `set_viewport` gives it any size, because a lane's window resizes
  for real.
- **Each side is refused the other's surface.** A Design agent that passes the task's `taskId` or a
  task pane's handle gets `foreign-surface`, and so does any other caller that names a Design
  agent's handle. The text says to omit `sessionId` and `taskId`. The rule is one function,
  `callerMayReachSurface` (`src/main/browser/surface-reach.ts`).
- **Only its Design agent sees it.** `list_panes` and the server instructions leave the page out for
  every other caller. A Design agent's own listing has the project's panes with `driveable: false`
  on all but its page, and `owner: 'design-agent'` on that one. `close_pane` with `all` closes only
  its own page (`scope: 'own-surface'`), and another caller's `all` skips it. The card globe and
  the Browser button never light for it.
- **With no `url` it knows where to go.** `open_pane` loads the page its last turn ended on, else
  the task's ready served build (`serve` in [board config](../../settings/board-config.md#serve)),
  else the project's default URL (read only while that project is the open one), else answers
  `no-url`. A page reopened from the last turn carries
  a `note` that it was loaded fresh, so the agent redoes the clicks that led to its view.
  `kangentic_artifact_kit` and `kangentic_artifact_original` make that open themselves when a Design
  agent has no page. Their open puts the served build first: it goes back to the last turn's page
  only when that page is a screen of the same build, or when the task has no build, so a kit is never
  built from another site the last turn happened to end on. While the build is still starting
  their open is refused with `served-build-starting` and no page opens, and the tool says to call
  it again.
- **It is open only while a turn uses it.** The page closes when the Design agent's turn ends (an
  interrupted one included), when the Design agent ends, when the task leaves its column, and before
  a parked task's Stop script runs. A served build that stops closes it too, when the page is on that
  server: a page on another site stays, so a serve command that fails mid-turn costs the Design agent
  nothing it was reading. A column move forgets the address, and a stopped build forgets an address on
  its server. Closing loses in-page state, `sessionStorage` and the viewport size. Cookies and
  `localStorage` stay.
- **It uses the task's cookie jar.** Nobody can sign in on a hidden page, so its instructions tell
  it to stop at a sign-in page and ask the owner to sign in at that address in the task's Browser
  pane, then try again. Its drives never mark the task's pane as the agent's, so the pane the user
  signs in with still reaches the OS passkey dialog.

Its `BROWSER` section in the MCP instructions is its own: the policy line, then that its browser is
a hidden page that closes at the turn's end, then the sign-in line. It is told nothing about a pane
the user acts in.

### An agent's browser survives the window closing

A browser an agent is using belongs to the agent, not to a piece of UI. The user is free to close the
task detail, move around the board, and switch projects without disconnecting an agent midway through
verifying something.

An Electron `<webview>` guest dies the instant its DOM node unmounts, so a visible pane that
genuinely unmounts (a hard reload, the pane detaching into a pop-out, a task-detail window that had
to be dropped) is destroyed. When that happens to a pane the agent controls, and the task still has
a live agent session, main hands the page off to an offscreen lane at the same URL, registered under a NEW `lane_` handle for
the same task. An agent that omits `sessionId` resolves to it through the own-task rule, which ranks
a hand-off lane right behind the visible pane. An agent holding the old `pane_` handle is told the
truth rather than retargeted: that handle now returns `surface-gone`, naming the lane and saying
that per-tab state did not carry over (the lane is a fresh document in the same cookie jar).
Reopening the task's Browser pane stands the hand-off lane down, because the visible pane is the
better answer whenever it exists and two surfaces for one task would make every implicit call
ambiguous. `open_pane` does the same only when the task's detail is open: with it closed, a pane
would be just as hidden as the lane and cost a reload, so the lane stays and the call returns it. A
pane the agent put away with `close_pane` is never handed off, and neither is a page that closed
itself (below), a pane no agent has used, or one the user has taken back since the agent's last
locking call (above).

This is distinct from retention (`.claude/rules/retained-pane-never-remounts.md`), which keeps the
guest mounted, hidden, so it never unmounts at all: across a project switch, when the user closes a
task window whose agent is still live (the window is parked and reopening re-attaches the same tab),
and when the user hides the pane with the Browser pill or opens Changes over it (the pane is held
behind the full-width terminal and showing it again is a style change). In every one of those the
handle, the CDP session, `sessionStorage`, and in-memory state are intact, and the tools keep working
on the hidden page. Retention covers the guest surviving; the hand-off covers the guest genuinely
going away. Four things discard a pane: `close_pane`, the session ending, a page that closes itself
(below), and the user's own Close browser (the red button at the far left of the pane's navigation
bar, or the same item in the task menu, which is how a hidden or parked pane is closed). The user's
hide never does. A user stop retires the handle with reason
`user-closed` and deliberately stands up NO hand-off lane, since the user closed it to get the
guest's memory back; the agent's next call gets `surface-gone: the user closed the browser` with
the `open_pane` hint, and reopening is allowed.

A page that closes itself (`window.close()`, as a mail compose window does after Send) is a closed
tab. Its surface retires with reason `page-closed`, no hand-off lane is stood up, and the pane
closes wherever it is shown: the task window, a Command Terminal, or a Browser pop-out. The task's
saved URL is forgotten, because loading it again can rebuild a form the page already sent. The
agent's next call with the old handle gets `surface-gone: the page closed itself`, and `open_pane`
mounts a fresh pane that registers as the task's own. A page that closes itself while still loading
never got a handle, and its pane closes the same way (decision 49 in
`docs/architecture/embedded-browser/decision-log.md`).

### One browser surface per task

A task has exactly ONE browser surface. It is normally the visible `<webview>` pane; when no pane
can be mounted it comes up OFFSCREEN instead, as a main-process `BrowserWindow` whose handle is a
`lane_` id. Both forms answer to the same tools and the same handle rules. There is no argument for
a second surface, and none for choosing the offscreen form.

`kangentic_browser_open_pane` took an `isolated: true` argument until 2026-09-21, and it is gone.
The case for it was concurrency: several agents under one task would otherwise resolve to the same
pane and interleave navigations, clicks and screenshots while each believed it had exclusive
control. That concurrency was never real - parallel callers already contend for a single guest and
are serialized by the drive queue, so four lanes bought a queue with four heads rather than four
workers. The cost was real. An offscreen surface sets no entry in the renderer map the card globe
and the Browser pill read (written only on a `<webview>`'s `dom-ready`), so nothing in the UI said
one existed, the user could not close it, and every supervision guard built for the pane - the
veil, the accent ring, the label, the pointer block - reached none of it. Reported from live use: a
user closed the Browser pane, and the agent completed a whole verification run in a lane with no
browser anywhere on screen.

What replaces it:

- **The offscreen form is a FALLBACK, not a choice.** `open_pane` opens a pane whenever one can
  mount, shown or parked, unless the task already holds a live offscreen surface and its task window
  is closed: then the call returns that surface, since mounting a pane would reload the page for
  nothing. For a task or a Command Terminal it starts an offscreen surface in one case: the caller's
  project is not the one currently open in Kangentic. A Design agent's page is always offscreen
  ([A Design agent's hidden page](#a-design-agents-hidden-page)). The board window layer renders only the open project's tasks, so no window can
  be mounted for a backgrounded one. The response then carries `offscreen: true` and a
  `laneId`, so an agent can say the user is not watching rather than reporting a browser they
  cannot see. The fallback stays because removing it recreates a dead end: every drive returns
  `no-pane-open`, whose hint says to call `open_pane`, which used to refuse `project-not-open`.
- **The offscreen surface is visible in the UI.** Main pushes the set of tasks holding one to the
  renderer, so the task card's globe and the task-detail Browser pill light up for it exactly as
  they do for a pane, and the task menu's "Close browser" destroys it.
- **Opening the Browser pill RECLAIMS it.** The pane mounts at the offscreen surface's current URL
  (read from the live guest, not from the saved sidecar, which an offscreen page writes only when it closes for being idle), and the
  pane's registration destroys the offscreen one. Mechanically a re-create rather than a move: a
  `webContents` cannot migrate from a `BrowserWindow` into a `<webview>` tag, so the page reloads
  and `sessionStorage` is lost. Cookies and localStorage survive (same partition). The agent's old
  handle answers `surface-gone` naming the replacement, which is the same compromise `pop_out` and
  `dock` already make.
- **A second surface for one task is refused** (`surface-exists`, naming the one that exists).
  Both callers check first, so this is a structural guarantee rather than a path an agent reaches.
  The reachable neighbour is `surface-opening`: a surface enters its bookkeeping before it loads
  its first URL and registers only after, so for up to the load deadline it is neither driveable
  nor absent. That answer says to retry, rather than naming a handle whose every drive would
  answer `no-pane-open`.

The rest of the offscreen surface's behaviour is unchanged. It shares the task's cookie jar, so it
inherits whatever the user is already signed into. One whose first URL does not load within the
load deadline returns `lane-load-failed` and is destroyed rather than left half-open, so a dev
server that is still starting reads as a retryable failure instead of a hang. It is destroyed when
the session that opened it ends, when its task's work ends (a move to Done, a reset to To Do, a
backlog demote, an unarchive into To Do, a delete, a move to another project, or a project delete),
when it goes 30 minutes unused, when the app's main window closes, and on app quit, so forgetting about
one leaks nothing. A pane the user cannot see (hidden behind the terminal, or in a closed task window) closes
after 30 minutes unused too. The agent's next call then says so, as `surface-gone` on the old handle or
`no-pane-open` with none, and `open_pane` opens the page again. With no `url` it goes
back to the address the page was on, in a backgrounded project too. Both follow the user's Idle
browsers setting, which is on by default. A teardown from the list above that lands while the offscreen
surface is still opening cancels it. The task's-work-ends case is there because a Done move suspends the session
rather than ending it, and only an ending session destroys its lanes. A hand-off lane whose agent
is paused while the lane is still opening is destroyed as soon as it opens, because a pause ends
neither the session nor the task's work. An `open_pane` that races one of those teardowns, or whose
page closes itself while it loads, returns `lane-swept` rather than a handle: retry once, but a
quitting app keeps refusing.

`kangentic_browser_list_panes` reports each surface's `kind` (`pane` or `lane`) so an agent can tell
which form its task's surface is currently in.

### kangentic_browser_list_panes

List the Browser surfaces open in your project, so you can discover a surface handle (`sessionId`) or `taskId` to drive or confirm the user has a dev server loaded. Returns an empty list when no pane is open. Not a driving tool: it takes no target pair.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `includeOtherProjects` | boolean | No | Also list panes in other projects. They are listed for visibility only and cannot be driven from this connection. Default false. |

Returns `{ automationEnabled, projectId, location, panes, otherProjectPaneCount, unknownProjectPaneCount, engine }`. `engine` is the pane's engine, below. Each surface carries its handle (`sessionId`, the value to pass back), `ownerSessionId` (the agent session it serves), `taskId` (an owner key for a Command Terminal's or a Design agent's surface), `owner` (`task`, `command-terminal` or `design-agent`, the last listed only to that Design agent), `commandTerminalSlot` and `commandTerminalName` (both null for any other owner), `kind` (`pane` for the visible pane, `lane` for the offscreen form of the same one surface), `visibility` (`showing`: the user can see it; `hidden`: the user hid it behind the terminal with the Browser pill; `parked`: the task's window is closed, whether the user closed it or nobody opened it; `offscreen`: a lane. Every value is still driveable; this says whether the user can see what you do, not whether you may act), `webContentsId`, current URL, liveness / debugger-attached state, plus `sameProject` and `driveable`. The two counts are why an empty `panes` list is never mistaken for an idle machine. A pane the user CLOSED (the pane's red "Close browser" button or the task menu's item of the same name) is not listed at all: its handle answers `surface-gone` saying the user closed the browser, and `open_pane` opens a fresh one.

### The pane's engine

The pane is a `<webview>` in Kangentic's own Electron, and Electron's Chromium trails Chrome
stable. In December 2026, Electron 45 was on Chromium 156 while Chrome stable had
reached 159, and Chrome 158 had started blocking script `focus()` in a sandboxed frame. A page
checked in the pane passed where it failed for every visitor on current Chrome.

So `open_pane` and `list_panes` both return `engine`
(`src/main/browser/browser-engine.ts`): `chromium` (the full version), `chromiumMajor`, `electron`,
`location: 'local'`, and a `note` telling the agent what to do with it. When a result depends on
recent browser behavior (focus, sandboxed frames, permissions, a new CSS or API feature), the agent
says which Chromium it checked on and asks the user to confirm in their own browser. Main and every
guest run one binary, so the value is main's `process.versions`, read with no eval and no guest.

### Choosing a viewport

A docked pane is only as wide as the task window's split leaves it, which in practice is a few hundred CSS pixels below every desktop breakpoint. An agent verifying a responsive layout there measures the mobile rendering and reports it as the desktop one, so three tools exist to choose the viewport deliberately. They are not interchangeable, and the difference that matters is what each costs the page:

| Mechanism | Viewport control | Page state | Surface handle |
|-----------|------------------|------------|----------------|
| `set_viewport` on a docked pane (device emulation) | Exact width and height, any value, including larger than the physical screen | Preserved. No reload; `sessionStorage`, in-memory state, scroll and auth all survive | Unchanged |
| `set_viewport`'s `zoom`, on any surface | Renders larger or smaller. Does not change the requested layout size: the override is scaled to compensate | Preserved | Unchanged |
| `set_viewport` on an offscreen surface or an already-detached window | Real pixels, capped by the display for a window, uncapped offscreen | Preserved, because nothing moves | Unchanged |
| `pop_out` / `dock` (the move itself) | Not a viewport control, a relocation | **Lost.** Fresh `<webview>`, the page reloads, `sessionStorage` gone. Cookies and localStorage survive, since the jar is keyed by task | **New.** The old handle answers `surface-gone` naming the replacement |

So the context-preserving route to any resolution is `set_viewport` on the surface you already hold, and it is the one to reach for mid-flow. `pop_out` buys real OS pixels and a window the user can drag, and charges the page's in-memory state for it.

**Asking for a size zooms the pane to fit it.** Emulation changes the layout viewport without changing the widget, so a 1920px layout in a 740px pane would show only its left third while the pane's chip claimed 1920 - the number and the picture disagreeing. So a docked pane is zoomed out to fit, and the user sees the whole layout. Pass `zoom: 1` to opt out and get the 1:1 crop instead.

**A width-only request fills the pane.** The fit zooms to whichever axis is tighter, so a short height draws a thin strip. One agent asked for 1900x200, and the page drew as a 740x78 strip with 90% of the 749px pane blank. So on a docked pane that has reported its size, an omitted height is the pane's height divided by the zoom the width gets, which fills the pane at any width, and this wins over a height an earlier call asked for. A call that names no width keeps the size last asked for. Every reply carries `paneHeightFill`, the share of the pane's height the layout covers, and when an explicit height leaves it under half, `note` says to omit the height or reset.

Three measured facts make that work, and none is obvious:

- **Zoom multiplies an override.** A page lays out at override divided by zoom, so a 1920px override at zoom 0.4 produced a 4800px layout. The override is therefore pre-scaled by the zoom, which puts the requested number back in `innerWidth`.
- **A screenshot is the pane's pixels, whatever the layout.** A fitted 1600x1000 layout in a 740x749 pane comes back 740x463 on a 100% display, and about 1480x926 at 200%. The override is sent at the display's own scale factor, so the page's `devicePixelRatio` is that factor times the zoom, the same as any page zoomed out that far. The first version sent `deviceScaleFactor = 1/zoom` to keep screenshots at the requested resolution, and that is what made every capture come back tiled: a guest capture cannot hold more pixels than its pane (see [`kangentic_browser_screenshot`](browser-actions.md#kangentic_browser_screenshot)). The "came back at 1920x1079" that justified it checked the image's decoded size and never its pixels. For detail, `kangentic_browser_screenshot_element` captures a region at up to 1:1 even on a fitted page, and `pop_out` gives a real window whose viewport screenshots are 1:1. A popped-out pane is still a `<webview>`, so a full page or an element larger than that window is scaled to fit it the same way.
- **`scale` is deliberately never sent.** Chromium's own fit-to-widget scaling is the one configuration where CDP mouse coordinates stop matching `DOM.getBoxModel`: measured at `scale: 0.385`, a click on a box-model centroid landed on `<html>` instead of the target and still reported success. The zoom-based fit above is what replaces it, and a click still lands under it.

Two smaller behaviours worth knowing:

- **A maximized window is un-maximized before it is resized.** `setContentSize` is silently ignored while a window is maximized or full screen, so an agent that popped out maximized and then asked for half the size got the same bounds back twice. Asking for a specific size is taken as a request to leave that state.
- **A window resize CONVERGES rather than correcting once.** Measured live: a 1280x720 request came back 1203x601, and the next request came back 1203x601 again, because `unmaximize()` animates and discards a same-tick `setContentSize`. The resize now measures, asks for the shortfall and measures again, up to three passes, and reports whatever it reached.
- **A window is kept on its display, and can be placed on it.** `setContentSize` keeps the top-left and grows right and down, so a window part-way across a multi-monitor desktop and sized to the full work area runs onto the next screen. It is pulled back inside after every resize, and `position` places it deliberately. The bound is `getDisplayMatching(...).workArea`, re-read per call, so an ultrawide gets its real width, a laptop beside an external is bounded by whichever screen holds the window, and different scale factors are handled.
- **The measurement is `innerWidth`, not the content box.** `Page.getLayoutMetrics` reports `clientWidth`, which has the scrollbar removed, so a 1920 request measured 1905 on any scrolling page and `exact` went false for a reason that was not a clamp.

### kangentic_browser_set_viewport

Set the viewport a Browser surface lays out against, and report the one it actually got. Capability tier: `interact`.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `sessionId` | string | No | Target a surface by its handle. |
| `taskId` | string | No | Target a surface by task. |
| `width` | number | No | Viewport width in CSS pixels, 128 to 8192. Omit to keep the width last asked for, or the current one if none was. |
| `height` | number | No | Viewport height in CSS pixels, 128 to 8192. Omit on a docked pane that has reported its size to fill the user's pane at this width; otherwise, and on a detached window or a lane, omit to keep the height last asked for, or the current one if none was. |
| `deviceScaleFactor` | number | No | The `devicePixelRatio` the page sees, 0 to 4, for testing hidpi assets. Default 0, meaning the display's own, scaled by the zoom like any zoomed page. Docked panes only; a window renders at its display's own factor, and the response says the value was ignored. It changes which assets the page loads, and a screenshot's density follows it only as far as the pane's pixels allow: a small viewport at a high ratio can come back denser, while a fitted desktop layout stays at the pane's resolution. Leave it out otherwise: a ratio the display does not have is emulated, and a canvas sized from device pixels can draw blank under it. Measured on the web demo, xterm's WebGL terminals went black at `deviceScaleFactor: 1` on a fitted pane and rendered normally at the default. |
| `zoom` | number | No | Page zoom factor, the same one the pane's zoom pill shows. Omitted, a docked pane is zoomed to fit the requested size. Pass 1 to show the user a 1:1 crop instead. Screenshots are the whole viewport either way. |
| `position` | string | No | Where to put a DETACHED window on its display: `top-left`, `top`, `top-right`, `left`, `center`, `right`, `bottom-left`, `bottom`, `bottom-right`. With `width` and `height` this is a window snap: half the display width plus `left` docks it to the left half. Ignored with an explanation on a docked pane and on a lane. |
| `reset` | boolean | No | Drop the override, restore the zoom the fit changed, and return the surface to its natural size. Ignores `width` and `height`. |

Returns `{ mechanism, requested, viewport, deviceScaleFactor, zoom, display, maxWindowViewport, exact, visibleFraction, paneHeightFill, note }`. On a docked pane, `visibleFraction` is the share of the layout the user's pane shows, on either axis, and `paneHeightFill` the share of the pane's height the layout covers. Both are 1 on the other paths, and `paneHeightFill` is also 1 until the docked pane has reported its size. `display` is the work area of the display the surface is on, and `maxWindowViewport` the largest viewport a real window there can reach (null except on the window path). `viewport` is **measured from the page** after the change settles, never the request echoed back, and `exact` is false when the two differ: a window loses its frame and the pane's own chrome to the viewport and is capped by the display, a lane can be clamped, and an override composes with whatever zoom is set. `mechanism` names which of the three paths ran (`device-emulation`, `window-resize`, `lane-resize`), chosen from the surface rather than from an argument. `deviceScaleFactor` is likewise measured: the page's own `devicePixelRatio`, never the factor sent to Chromium, which on a fitted pane is the requested ratio divided by the zoom. On a docked pane, `note` also says what size a screenshot of the viewport will come back at when that is below 1:1.

Behavior worth knowing:

- **An override outlives the call.** It is CDP-session scoped, not document scoped, so it survives a navigation. It ends on `reset: true`, when the agent's session ends, when the user clears it from the pane's viewport chip, or when the pane closes.
- **`reset` restores the zoom the fit changed, and only that.** The value is captured on the first override, so a pane the agent never sized keeps the user's zoom untouched and a user who re-zoomed mid-drive is not overridden by a stale reading.
- Error modes beyond the shared set: `invalid-viewport` for a dimension outside the range. A window that closes mid-call (a lane reclaimed, a detached window closed) answers `surface-gone`, or `driver-error` while its page is still open.

### kangentic_browser_throttle

Slow a Browser surface down the way a slow visitor's machine would: the network, the CPU, and chosen requests. Capability tier: `interact`. It exists for a bug that only shows when a page loads late. kangentic.com #192 was one: the web demo's artifacts-canvas scene failed in the owner's Chrome and passed in the pane, because the scene's drag raced the viewer's layout and the pane won by 30 ms. Nothing here could slow a page, so the agent built a local proxy that held the board files 1.5 s. A `delays` entry is that proxy.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `sessionId` | string | No | Target a surface by its handle. |
| `taskId` | string | No | Target a surface by task. |
| `network` | string | No | A DevTools preset: `fast-4g`, `slow-4g`, `3g`, `offline`, or `none` to lift network throttling. |
| `latencyMs` | number | No | Added round trip per request, 0 to 60000 ms. Adjusts the named preset, or the profile in force when none is named. |
| `downloadKbps` | number | No | Download limit in kilobits per second, above 0 and at most 1,000,000. |
| `uploadKbps` | number | No | Upload limit in kilobits per second, above 0 and at most 1,000,000. |
| `cpuSlowdown` | number | No | How many times slower the renderer runs, 1 to 20. DevTools offers 4 and 6; 1 lifts it. |
| `delays` | array | No | Up to 10 `{ urlContains, delayMs }` entries. Each request whose URL contains `urlContains` is held `delayMs` (1 to 60000) before it is sent; the first matching entry wins. Replaces the list in force, and `[]` lifts every hold and sends any held request on at once. |
| `reset` | boolean | No | Lift all three. Ignores the other fields. |

Returns `{ inForce: { network, cpuSlowdown, delays }, held: { now, total }, frames, note }`. `network` is null when the network is not throttled, and otherwise `{ preset, offline, latencyMs, downloadKbps, uploadKbps }`, where `preset` is `custom` for numbers that match no preset and a null throughput has no limit. `held.now` counts requests held right now, and `held.total` those held since the current delays were first set. `frames` counts the out-of-process iframes the throttle reaches. A call that names no axis reports the state and changes nothing.

The presets are DevTools' own numbers (`front_end/core/sdk/NetworkManager.ts`):

| Preset | Latency | Download | Upload |
|---|---|---|---|
| `fast-4g` | 165 ms | 8100 kbps | 1350 kbps |
| `slow-4g` | 562.5 ms | 1440 kbps | 675 kbps |
| `3g` | 2000 ms | 400 kbps | 400 kbps |
| `offline` | 0 ms | none | none |

Behavior worth knowing:

- **Each axis is independent and lasts until lifted.** An omitted axis keeps what is in force, so two calls stack. All three are CDP-session scoped, so they survive navigation and reloads. They end on `reset: true`, when the agent's session ends (`releaseThrottlesForSession`, beside the viewport release), when the pane closes, when the user takes the page back (above), or when the user opens DevTools on the pane, which detaches the debugger. `pop_out` and `dock` move the page into a new guest, which starts with none. A session's end lifts only what that session set last, and a bare call never takes a throttle over. `reset` lifts it for any caller that can reach the pane. A network profile with no latency and no limit is a lift too.
- **A delay holds the request, not the response.** `Fetch.enable` at the Request stage, with one `*<text>*` pattern per entry (`*`, `?` and `\` escaped). To the page the two read the same: the response arrives `delayMs` late. One side of a race arrives late, where a network profile makes every request late and can shift both sides together.
- **Every paused request is sent on.** A request no current entry matches goes on at once, a held one when its timer fires, and a lift sends every held request on before it disables `Fetch`. A request nothing answers would hang the user's page, so the listener in `cdp.ts` holds to this the way the dialog handler answers every dialog.
- **The page and its iframes, cross-site ones included.** A cross-site iframe runs in its own renderer and is its own CDP target, so a command sent to the page never reaches it. While any axis is in force, `Target.setAutoAttach` (iframes only, `flatten`, `waitForDebuggerOnStart`) attaches each frame as a child session. A frame that attaches gets every axis in force, `Network.enable` and `Console.enable`, then is always resumed with `Runtime.runIfWaitingForDebugger`. Every command and the resume are sent in one pass before any answer is awaited: CDP runs them in order, and a setting refused or never answered cannot hold the frame, or the page's load, paused. That pass runs one task after `Target.attachedToTarget`, never inside it: on Electron 45, with the commands sent from inside the event that announces the frame, every frame stayed paused. A frame inside a frame attaches through its parent's session and is forgotten with its parent, since Chromium sends no detach of its own for it. Every later change goes to each frame after the page and waits at most 2 s for a frame's answer, so a frame that never answers cannot hold the call or a session's release. A held frame request is continued on the frame's own session, and once nothing is in force the frames are detached. Because the frames enable `Network` and `Console`, `kangentic_browser_network` lists their requests and `kangentic_browser_console` their messages while a throttle is on. A worker's own fetches are not held. `frames` can trail by a moment after the call that turned the throttle on, since frames attach as Chromium reports them.
- **A delay on the page's own URL delays its load too**, and `kangentic_browser_navigate` can time out waiting for it.
- **No pane indicator, by the owner's decision.** It is an agent capability: the response, and `kangentic_browser_network`'s `throttle` field, say what is in force. The user sees their pane slowed, so the description asks the agent to reset when done.
- Error modes beyond the shared set: `invalid-throttle` for a value outside its range, and `driver-error` when Chromium refuses a throttle. The axes before the refused one stay applied, and the message says to read the state back with a bare call.

### kangentic_browser_pop_out

Detach the **caller's own** task Browser pane into its own OS window, optionally at a given size. Capability tier: `navigate`, since the move reloads the page at its URL. Takes no `sessionId` / `taskId`, for the same reason `open_pane` does not.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `width` | number | No | Requested viewport width in CSS pixels. Capped by the physical display; the response reports what the page got. |
| `height` | number | No | Requested viewport height in CSS pixels. Same capping and reporting. |
| `maximized` | boolean | No | Open the window maximized instead of at a given size. |
| `position` | string | No | Where to place the window on its display, as the nine-point anchor `set_viewport` takes. |

Returns `{ moved, pane, sessionId, viewport?, note }`. **Use the returned `sessionId` from then on:** the window mounts a fresh `<webview>`, so the previous handle is dead and answers `surface-gone`. Like `open_pane`, it returns only once the new pane is registered and driveable, bounded at 20s (`detach-timeout` past that).

**A detach that cannot finish closes its window.** Opening the window has already unmounted the in-app pane, so every failure after that point closes the window again, which docks the pane back into the task window. The error keeps its own kind (`detach-timeout`, `pane-destroyed`, or the sizing failure), and its detail says the window was closed and names the surface the task has now: the pane back in the task window, or the offscreen surface the opener brought up when the pane did not come back. Use that handle from then on. When no surface came back at all, the detail says so and points at `open_pane`.

The detached window resolves its task and project path from its own window params, never from the board, which holds only the open project's tasks. That is what lets a backgrounded project's pane pop out, and it is the fix for a window that once rendered "No active session for this task" with no page in it: its first board load started before its project arrived and published nothing.

Called when a window is already open, it resizes that window rather than opening a second one, and reports `moved: false`.

Two behaviors worth knowing:

- **It does not take the user's keyboard focus.** The window is shown inactive, per `.claude/rules/agent-driven-focus.md`: an agent action never moves focus.
- **A size it applies is not saved as the user's.** Pop-out bounds persist per surface KIND rather than per task, so persisting an agent's testing viewport would overwrite the window size the user chose, for every task. A later resize by the user persists normally.

Other refusals: `no-caller-task`, `pop-out-unavailable` (a Command Terminal whose panel is already in its own window, or a Design agent, whose hidden page is in no window), `no-pane-open` (open a pane first), `detach-failed`, and `pane-destroyed` when a detached window is already open but holds no page (call `dock` to close it and bring the pane back).

### kangentic_browser_dock

Put the caller's detached Browser window back into the task, undoing `kangentic_browser_pop_out`. Capability tier: `navigate`. Takes no parameters.

Returns the same shape as `pop_out`. Docking moves the page too, so it reloads and mints another new handle: use the `sessionId` this returns. Error mode beyond the shared set: `not-detached` when the pane is already in the task window, and for a Design agent, whose hidden page is in no window.
