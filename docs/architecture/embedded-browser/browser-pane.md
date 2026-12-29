---
type: Reference
title: Embedded browser pane
description: How the Browser pane hardens its webview and keys cookie jars per task, how numbered annotations (selected elements and drawings, each with a note) are drawn into the page, saved as a draft and sent as one XML-tagged prompt through the paste engine, how agents drive the pane with kangentic_browser_* tools, and its settings, limits and zero-quota preview rig.
tags: [browser, webview, capture, paste-engine, agent-driving]
sources:
  - resource: src/renderer/components/browser/
  - resource: src/main/ipc/handlers/browser.ts
  - resource: src/main/ipc/handlers/browser-payload.ts
  - resource: src/main/ipc/helpers/session-captures.ts
  - resource: src/main/ipc/helpers/paste-error-message.ts
  - resource: src/main/browser/annotation-drafts.ts
  - resource: src/main/pty/paste-engine.ts
  - resource: src/main/pty/terminal-submit.ts
  - resource: src/main/pty/write-queue.ts
  - resource: src/main/agent/mcp-http/browser-tools.ts
  - resource: src/main/window-open-policy.ts
  - resource: src/main/permission-policy.ts
  - resource: src/shared/browser/browser-partition.ts
  - resource: src/shared/browser/browser-guest-owner.ts
  - resource: src/shared/browser/external-url.ts
  - resource: src/shared/browser/browser-pane-guest-shortcuts.ts
  - resource: src/shared/keybindings/keyboard-combo-match.ts
  - resource: src/renderer/window-manager/bridge/useBrowserPaneRequestBridge.ts
  - resource: src/main/index.ts
    title: web-contents-created handler
  - resource: src/shared/types.ts
    title: BrowserCaptureInput, BrowserPickedElement, AppConfig.browser
  - resource: src/main/browser/browser-pane-opener.ts
  - resource: src/main/browser/browser-pane-registry.ts
  - resource: src/main/browser/browser-pane-driver.ts
  - resource: src/main/browser/cdp/
  - resource: src/main/browser/browser-url-store.ts
  - resource: src/main/browser/browser-partition-cleanup.ts
  - resource: src/main/browser/guest-session-policy.ts
  - resource: src/main/browser/browser-user-agent.ts
  - resource: src/main/browser/agent-input-signal.ts
  - resource: src/main/browser/drive-telemetry.ts
  - resource: src/main/browser/viewport-override-store.ts
  - resource: src/main/browser/viewport-override.ts
  - resource: src/main/browser/throttle-store.ts
  - resource: src/main/browser/throttle.ts
  - resource: src/main/browser/browser-lane-manager.ts
  - resource: src/main/browser/idle-browser-sweep.ts
  - resource: src/main/browser/passkey-guard.ts
  - resource: src/main/browser/unregistered-guest.ts
  - resource: src/preload/guest-preload.ts
  - resource: src/preload/passkey-conditional-shim.ts
  - resource: src/main/browser/cdp/drive-tier-context.ts
  - resource: src/main/browser/guest-crash-state.ts
  - resource: src/shared/browser/browser-crash.ts
  - resource: src/main/browser/browser-lane-handoff.ts
  - resource: src/main/browser/browser-pane-detach.ts
  - resource: src/main/browser/pop-out-link-relay.ts
  - resource: src/main/browser/guest-drive-queue.ts
  - resource: src/main/browser/jar-seeder.ts
  - resource: src/main/browser/cookie-seed.ts
  - resource: src/main/browser/loopback-host.ts
  - resource: src/shared/browser/zoom-steps.ts
  - resource: src/main/browser/browser-automation-config.ts
  - resource: src/main/browser/dev-server-error.ts
  - resource: src/main/browser/command-terminal-browser-store.ts
  - resource: src/main/browser/no-caller-refusal.ts
  - resource: src/main/ipc/helpers/command-terminal-browser.ts
  - resource: src/shared/browser/browser-owner.ts
  - resource: src/renderer/hooks/useBrowserMouseNavigation.ts
  - resource: src/renderer/utils/browser-navigation-registry.ts
---
# Embedded browser pane

A side-pane in the modeless task-detail window (`TaskDetailWindow`) that hosts an Electron `<webview>`, captures the rendered frame plus user annotations + DOM context, and submits it to the active agent as a multi-modal prompt.

A "decision N" below is entry N of the [decision log](decision-log.md).

## User-facing flow

1. Open a task with an active agent session. Click the **Browser** pill in the dialog header (mutually exclusive with **Changes**). The pill only shows and hides: a hidden pane's page is kept alive for the agent. Editing the task covers the pane with the edit form and keeps its page alive the same way, so the page is as it was when the form closes. A badge on the Browser pill, and a green globe at the right end of the task card's title row, both say a page is on for the task (showing, hidden, parked, or offscreen). The badge is a pulsing green Play while an agent drives the page and a still green clock while none does, and the pill's tip says so in words. The pane shows the drive too. A page nobody can see closes by itself after 30 minutes unused (decision 57). **Close browser** (the red-tinted button at the far left of the pane's navigation bar, ahead of Back, or the item of the same name in the task menu) is the discard: it ends the page and frees its renderer process; Show then opens the saved URL fresh. A page that closes itself (`window.close()`) closes the pane the same way, like a closed tab, and its URL is forgotten, so Show opens the project default or the empty state (decision 49).
2. First time in a project: the empty-state prompt asks for a URL. Pick a quick-pick (`localhost:3000`, `5173`, `4321`, `8080`) or type one. Submitting auto-saves it as the project default.
3. URL bar supports back/forward/reload, pin to project default, pin to task override. The mouse back and forward buttons go back and forward too, in the main window and in a popped-out one, whether dictation is on or off (`useBrowserMouseNavigation`, mounted in `AppLayout` and in every pop-out root). A press inside the page reaches the host only as main's forwarded `browser:guestMouseButton` (decision 25), which goes to the window hosting that guest and names it, so the pane is found by its guest id. A button push-to-talk holds in the main window is left to `useDictation`, where a tap navigates and a hold dictates. Both paths take the step through `navigateFromMouse` (`utils/page-back-registry.ts`): a pane that can go back goes back, and only a pane at the start of its history (or no pane) hands Back to the page, such as an open workflow's way back.
4. **Annotations.** A small bar floats over the page with **Mark** (`Ctrl/Cmd+Shift+C`) and **Undo**. It can be dragged to any corner, and the corner is kept per project. Mark is one mode (task #1370): a press that moves 4px or more (`CLICK_SLOP_PX`, `src/shared/artifacts/artifact-marks.ts`, the split the Artifacts view uses too) draws a stroke, and a press under that is a click that picks the element under it. It stays on until `Esc` or its button again. While it is on, a canvas covers the page and the guest's `pointerEvents` is `none`, so the page sees no press at all and a menu or popover it has open stays open to be marked. A click asks the page what is under the point (`pickAtPointScript`, through the pane's own `executeJavaScript`, never the CDP driver), a moving pointer outlines that element (`hoverAtPointScript`, one call in flight at a time), and the wheel and a middle-button drag go on to the page as wheel input (`webview.sendInputEvent`), so the page scrolls under the pointer as it would without the mode. Ctrl+wheel zooms the pane. Turning Mark on sends the page nothing, and a press on a badge stops inside the layer. Turning Mark on moves keyboard focus to the note, which blurs the page's window. A page menu that closes on window blur still closes. A bits-ui menu does not: it closes on an outside press, an outside `focusin` or Escape. Every element selected and every stroke drawn joins the ACTIVE annotation: an annotation is a layer of any number of elements and drawings under one note. Selecting an element the active annotation already holds takes it out. A stroke that touches one of the annotation's drawings joins it, so an arrow's head and shaft are one drawing. Numbered badges are drawn into the page, so they scroll with it: an element's on its top-left corner, a drawing's on the first point drawn (decision 45, and `annotation-layout.ts` for the four cases that move one).
5. **The composer.** With nothing marked the pane keeps its single note row. The first mark turns it into the composer: an **Annotations** header with the count (it folds the list; folded with a mode on, only the active row shows), one row per annotation (number, note, a summary that opens the annotation's items so one can be removed, and an X), a dashed **New annotation** row, and a fixed bottom row with **Clear** and **Send**. Text typed in the single row becomes annotation 1's note, and a push-to-talk hold writing there follows it (`dictationPopupActions.detachInput`, then `moveToInput`). `Enter` in a note starts the next annotation, `Ctrl/Cmd+Enter` in any note sends, and `Ctrl/Cmd+Z` in an EMPTY note takes back the last mark. At 20 annotations the New annotation row is gone. The page keeps its own Enter: composer keys act only inside a note. The list grows to four rows and gives way before the page does (annotationRowsMaxHeight): the page keeps 120px or 40% of the pane, down to a list of one row, which is what the 964x600 window floor leaves (a pane of about 275px).
6. **Send** (the Send button, `Ctrl/Cmd+Enter` in a note, or `Enter` in the single row): captures the page with its badges, captures any text selection, builds an XML-tagged prompt, and submits it to the agent's PTY through the paste engine. A failed Send keeps every annotation. One that lands clears them back to the single row. Turning Mark on or starting a stroke puts focus on the note being written, so typing and dictation go with the marks; the canvas and the composer are excluded from `WindowFrame`'s press-to-focus-the-terminal rule (`KEEPS_PANE_FOCUS_ATTRIBUTE`). A click into the terminal still moves focus.
7. **A page that stops says so** (decision 48). When the page's renderer process is gone (out of memory, or a crash), an opaque cover over the page reads "This page stopped" with the reason, "It ran out of memory." or "It crashed.", and a **Reload** button (`BrowserCrashedState`). It stacks over the annotation bar, which has nothing to act on. The next successful `dom-ready` lifts it, whoever reloaded. While the page is stopped, the Browser pill's badge turns to the red problems badge and its tip names the reason, and the card globe (the board's, the Agent Monitor's, a Command Terminal's Running row) turns red with a tip, so a hidden or parked pane's crash still shows. Main pushes those marks (`browser:crashedSurfaces`), so a page that stops in an offscreen lane or a Browser pop-out marks the main window too.
8. **Nothing is lost.** The session is saved per task as it changes (`browser:annotationsSave`), with one capture of the visible page per annotation, taken when an item joins it. An annotation that later scrolls out of the screenshot, or was made on another page, is sent with that capture. A page load keeps the list: each mark is redrawn where its selector, or else its test id or tag and accessible name, still finds exactly one element, and the row reads **Not on page** otherwise. A restart restores the draft when the pane opens. While an agent drives the pane, the layer hides.

## Architecture

### Security model

The webview is hardened in `src/main/index.ts`:

- `webviewTag: true` on the host `BrowserWindow`.
- `app.on('web-contents-created', ...)` runs `will-attach-webview` to strip `preload`, force `nodeIntegration: false`, `contextIsolation: true`, `sandbox: true`, `webSecurity: true`, `nodeIntegrationInSubFrames: true`. The last one only lets the guest Session's own preload run in iframes; the sandbox keeps Node out of every frame. That preload (`src/preload/guest-preload.ts`) is main's, registered on the Session by `installEmbeddedBrowserSessionPolicy`, so the pane, its popups and an offscreen lane all run it. It exposes nothing to the page. It hides passkey autofill (`mediation: 'conditional'`) from the page and holds such a request pending, so a sign-in page no longer opens Windows' "Choose a passkey" dialog as it loads (decision 51). Non-`http(s):` `src` URLs are rewritten to `about:blank`. It also reads and removes `kangenticOwner`, the project and owner key `BrowserPane` puts in the element's `webpreferences`, so main knows whose guest is about to be built (`src/shared/browser/browser-guest-owner.ts`). A guest whose owner an agent controls is attached and armed at construction, and any other has no debugger (decision 58). It sets `disableDialogs: true`, so Electron does not draw its own JavaScript dialog beside the one the CDP driver already answers (see `kangentic_browser_handle_dialog` in [Browser actions](../../integrations/mcp-server/browser-actions.md)). It also sets `zoomMode: 'isolated'`, so a pane's zoom is its own: in Electron's default mode zoom is stored per origin within the partition, which let one pane's zoom (or an agent's viewport fit) reach every pane, pop-out and lane on the same dev server, and dropped the zoom on a cross-origin navigation while the toolbar still showed it.
- `dropElectronTokenAppWide` drops the `Electron/<version>` token from the app's user agent before
  the app is ready, keeping `Kangentic/<version>`, because some firewalls reject the token as a bot.
  It is never set on a guest or its `Session`: a shared or service worker would still report the
  token, and Cloudflare Turnstile refused a person's click over that (decision 41).
- The same handler also sets per-webview policies on the guest's webContents:
  - `setWindowOpenHandler` allows an http(s) `window.open` / `target=_blank` into a chromed popup
    window on the guest's own session, and denies every other scheme. See decisions 10 to 12.
    It also denies a `background-tab` request while an agent drives the guest, which is what a
    middle-click on a link asks for, so an agent's click opens no window (decision 53).
    The popup is a plain `'window'`, so this handler's guest setup never reaches it.
    `hardenWebviewPopupWindow` gives it its own `zoom-changed` handler (the guest's wheel step,
    `wheelZoomTarget` in `src/shared/browser/zoom-steps.ts`), Ctrl/Cmd `=` `-` `0` and F5 / Ctrl+R, and
    `zoomMode: 'isolated'` like the guest.
  - `installEmbeddedBrowserSessionPolicy` (`browser/guest-session-policy.ts`) sets
    `setPermissionRequestHandler` AND `setPermissionCheckHandler`, both reading
    `isEmbeddedBrowserPermissionAllowed` (decision 14), and installs the `will-download` policy
    that saves to the OS Downloads folder, once per `Session` (decision 13). The same call
    registers the guest preload on the Session (decision 51). The offscreen lane
    calls it for its own session too. A lane is a BrowserWindow that never reaches this handler,
    so until it did, a lane opened before any pane had used its task's partition ran with
    Electron's default, which grants every permission request.
  - `will-navigate` rejects non-`http(s):` schemes.
  - `before-input-event` binds F5 / Ctrl+R / Cmd+R to `webContents.reload`, EXCEPT while an
    agent is driving the pane. During a drive every keystroke that reaches this handler is the
    user's (CDP input does not fire it), so it is `preventDefault`ed and routed to their
    terminal instead; `encodeTerminalKey` maps no Ctrl chord and no `F5`, so a reload chord is
    swallowed rather than reloading the page or reaching the terminal. A key mid-composition (an
    IME or a dead key) is left to the page, because `preventDefault` on it corrupts the
    composition. The guard spans the
    whole burst including its quiet tail, so a back-to-back agent run holds it continuously.
    Outside a drive it also takes Mark's key (`guestShortcutFor`,
    `src/shared/browser/browser-pane-guest-shortcuts.ts`): a key typed into the guest never reaches the
    host document, so the pane's own bindings cannot see one, and right after a click in the
    page the tools would not answer their keys. The page never gets the key, and the pane hosting
    the guest runs the action (`browser:paneShortcut`). That costs a page its own use of the two
    keys: a web terminal that copies on `Ctrl+Shift+C` does not get it while its page has focus.
    Undo and Send stay with the page, whose text fields use `Ctrl/Cmd+Z` and `Ctrl/Cmd+Enter`.
    The match is the renderer's own (`keyStateMatchesCombo`, `src/shared/keybindings/keyboard-combo-match.ts`),
    plus one rule: the other primary modifier must be up.
- Non-webview contents (the main window, and any pop-out window) get a `setWindowOpenHandler`
  too: always deny the popup, and route an allowed URL (`src/shared/browser/external-url.ts`'s
  `EXTERNAL_OPEN_SCHEMES`) out to the OS default browser instead. This is what stops a
  `window.open()` call - including the one xterm's OSC-8 link fallback used to trigger - from
  spawning a bare, chrome-less `BrowserWindow`.

The webview runs in its own renderer process. The host renderer cannot reach into it; the only channel is `webview.executeJavaScript()` (used by Mark's pick and hover scripts and the annotation layer) and the navigation/capture APIs.

**Cookie isolation:** the webview partition is keyed PER TASK via `browserPartitionForTask(projectId, taskId)` in `src/shared/browser/browser-partition.ts` (returns `persist:kng-<projectId>-<taskId>`, ids hyphen-stripped). Keyed by the TASK, not the worktree path, so the jar follows the task through any relocate/rename/Done round-trip - the path can change, the id cannot. Browser cookies are scoped to HOST not port, so two tasks running dev servers on `localhost:4200` and `:4300` would clobber each other's `localhost` session under one shared jar - therefore each task gets its own persistent jar for loopback hosts (`localhost`, `*.localhost`, `127.0.0.0/8`, `::1`), while a per-project identity jar (`persist:kng-<projectId>-identity`) shares the non-loopback (IdP) login across tasks (decision 33). The names are self-describing so the sweep and the clear-storage pass parse a jar back to its project + task. The renderer (`<webview partition>`) and the main process (lane, seeder, clear-storage) derive the same name from the same ids. The legacy single jar `BROWSER_PARTITION` (`persist:kangentic-browser`) remains for the no-project fallback and is also wiped by **Clear browser data**. A project's Command Terminals share one jar, `persist:kng-<projectId>-terminals` (decision 43): every jar consumer asks `browserPartitionForOwner(projectId, ownerKey)`, which maps a Command Terminal owner key to it and a task id to the task's own.

### Capture and prompt payload

`src/main/ipc/handlers/browser.ts` (`BROWSER_CAPTURE_SEND`):

1. Validates `sessionId` is a UUID (defense-in-depth against malformed IPC), and refuses while the session's agent is still starting (`agentStartPending`), before it writes a file: the shell would swallow the paste ([Held messages](../sessions/held-messages.md)).
2. Writes the PNG to `<projectRoot>/.kangentic/sessions/<sessionId>/captures/capture-<timestamp>.png` via `fs.promises.writeFile` (async so libuv flushes before the agent's Read tool opens the file - avoids Windows AV sharing-violation races). `projectRoot` is the TASK's project (`input.projectId`), so a pane in a backgrounded project writes into its own. The folder and the agent-relative path come from `ipc/helpers/session-captures.ts`, which a Changes panel comment's long diff shares.
3. Computes the @-mention path with `path.relative(cwd, absolutePngPath)`, where `cwd` is the folder main recorded for the session's agent (`getSessionCommandCwd`), and the pane's own value only for a session main does not know. Worktree-cwd tasks see `../../sessions/<sid>/captures/foo.png`; project-cwd tasks see the in-tree relative path. Cross-drive on Windows falls back to the absolute path with a console warning.
4. With no annotations, builds today's prompt (`buildPromptPayload`): the note, a top-level `Screenshot: @<path>` for bare-token @-parsers (Claude Code, Gemini CLI), then a `<browser_context>` envelope with `<url>` and optional `<selected_text>`.
5. With annotations (`buildAnnotationsPayload`): two plain sentences (each number matches a badge in the screenshot; coordinates are CSS px of the whole page), the screenshot, one `@` line per capture of an annotation the screenshot does not show (copied from the draft folder next to the screenshot; annotations sharing a capture are named together), then one block:

   ```
   <annotations url="..." viewport="1280x720" scroll="0,640" scale="1.5">
     <annotation n="1">
       <note>...</note>
       <element role="button" name="Save" tag="button" testid="save" rect="32,256,118,34">
         <selector>...</selector>
         <classes>...</classes>
         <styles>...</styles>
         <ancestors>...</ancestors>
         <outer_html>...</outer_html>
       </element>
       <drawing strokes="3" box="250,270,220,62" start="470,332" />
     </annotation>
     <annotation n="3" url="..." on_page="false">...</annotation>
   </annotations>
   ```

   The note comes before the evidence it points at. Identity (role, accessible name, tag, test id, id, rect) is attributes, because those are what the agent searches the code for; the selector is text, because selectors carry quotes. An annotation repeats `url` only when it was made on another page. A drawing is its stroke count, box and first point: nothing about which element it means is guessed. `scale` is read from the PNG header against the viewport width. Past `ANNOTATIONS_INLINE_LIMIT` (6,000 characters) each element's `styles`, `ancestors` and `outer_html` move to `annotations-<stamp>.xml` beside the screenshot, named on a plain-path line; notes, identity and selectors never move.
6. Submits via `TerminalSubmit.submitContent` with `bracketed: true, source: 'browser-capture'`.

Captures live under the session directory so they're cleaned up by existing lifecycle: `removeSessionFolders` (a move to To Do, a Backlog demote, a task delete, an agent's delete or move to another project, the cold-open To Do pass) removes the session dir recursively, except one whose session is still running or queued, and `pruneOrphanedDirectories` sweeps stragglers on next project open.

### Annotation drafts

`src/main/browser/annotation-drafts.ts` keeps a task's unsent annotations at `<projectRoot>/.kangentic/browser-annotations/<taskId>/`: `draft.json` (notes, items, the capture each annotation keeps) and `capture-<id>.png`. The renderer saves on every change, debounced 500ms (`browser:annotationsSave`), and saves each capture as it is taken (`browser:annotationsSaveCapture`). A save prunes captures the draft no longer names. Clear and a Send that landed discard the folder (`browser:annotationsDiscard`), and so does `cleanupTaskResources` when the task is reset, demoted or deleted, and a Command Terminal's end for its own owner key. Every write is async with temp + rename. A Command Terminal's owner key has its colons replaced to make one folder segment.

### Paste engine

`src/main/pty/paste-engine.ts` is the deterministic paste-and-submit primitive driven by `TerminalSubmit.submitContent`. The full algorithm is documented in the file; key reliability properties:

1. **Chunked atomic write** with `setImmediate` yields between 1KB chunks, sized so Windows ConPTY's child-side ReadFile reliably gets the whole chunk in one read.
2. **Output settle** with a 250ms idle window after first data, capped per-byte, floored at 1000ms for React's commit cycle.
3. **`\r` through the queue** (not `writeRaw`). Routing through `sessionManager.write` matches user keystroke delivery, which empirically lands on Claude Code's TUI; `writeRaw` skips the queue and gets misrouted.
4. **Submission verification** - after `\r`, wait up to 3s for any of three signals racing in parallel: the adapter's `getSubmissionVerifier('paste')` callback resolves `true`, an `activity` event with non-idle state fires, or post-`\r` data bytes cross a 50-byte cursor-blip floor. The signals OR-combine - a verifier resolving `false` does NOT short-circuit the activity / data fallbacks. The data floor sits out the first window on an idle session whose agent reports activity only through hooks (`SessionManager.expectsTurnAfterSubmit`), because the agent can repaint the paste after the `\r` and that repaint is not a submit. A pasted slash command, a session mid-turn and the retry window always count it. On timeout, retry `\r` once with a 2s window. Both windows timing out → `PasteSubmitError('no-submission-evidence')` → toast, unless the first window saw at least 50 bytes after the `\r`: that send counts as submitted (`evidence=first-window-data` in the log), so a session whose hooks never fire does not fail a send that worked. An agent that exits during any of these waits ends the send at once, with no retry `\r`, and the send fails as held with the reason `the session exited`. The toast text for each failure is in `src/main/ipc/helpers/paste-error-message.ts`.
5. **Bracketed-paste-mode tracking** - if the agent emits `\e[?2004l` (mode off, indicating a permission prompt or modal took focus) during the call, the retry path is skipped to avoid `\r` confirming a destructive action. Surfaced as a different toast: "Agent has a permission prompt or modal open."
6. **Packets for dropped files** - `PasteOptions.leadingPackets` writes packets ahead of the text, each its own packet with a `setImmediate` yield between, with one settle and one `\r` after the text; with no text the `\r` submits them alone. `PasteEngine.paste` (through `TerminalSubmit.pasteContent`) writes packets the same way and stops after the settle, pressing no `\r`, the way a file drop lands in the prompt. A phone's uploads use both ([Scope](../../integrations/mobile-bridge/scope.md), protocol 0.32.0). `SessionManager.bracketedPasteMode` mirrors the mode 2004 the pty host reports (`pasteMode`, null until reported). The phone's paste brackets always, and refuses to write anything while the mirror reads off, because raw bytes then reach whatever prompt took focus. It refuses the same way while the session is at a permission prompt (`SessionManager.permissionPromptOpen`), which can be open with the mirror still on.

Per-adapter verification is exposed via each `AgentAdapter`'s `getSubmissionVerifier(contextType: 'paste' | 'command-injection')` method. `BROWSER_CAPTURE_SEND` calls `TerminalSubmit.submitContent` (paste path) which looks up the session's adapter via `agentRegistry.get(sessionManager.getSessionAgentName(sessionId))` and passes `getSubmissionVerifier('paste')` to `pasteAndSubmit` as the optional `verifier` callback. Slash-command bursts route through `TerminalSubmit.submitKeystrokes` and use `getSubmissionVerifier('command-injection')` for the JSONL polling path. Adapters may return `null` to fall back to the activity/data-byte signals. Engine code itself never branches on agent name.

**No subscription requirement:** the engine observes PTY output through `SessionManager`'s unconditional `data-tap` event (settle, submission evidence, and the paste-mode monitor alike), so it behaves identically for focused and background sessions. The old caller contract (session must be in `focusedSessionIds`) is gone: MCP session-send and mobile-bridge messages routinely target sessions no renderer is subscribed to, and under the renderer-gated `data` event those callers silently degraded to the wall-clock cap with a dead paste-mode guard.

### Capture and Drawing

- `src/renderer/components/browser/captureComposite.ts` - calls `webview.capturePage()` (returns NativeImage; macOS includes alpha, Windows/Linux are RGB), draws onto an offscreen canvas with any stroke still being drawn, returns base64 PNG. Finished strokes and badges are already in the page, so the capture shows them.
- `src/renderer/components/browser/guest-capture.ts` - the bounds on every wait on the guest. A capture that does not settle in 3s, or holds no pixels, is tried again: three times for Send, which then fails with "The page gave no screenshot", and four for an annotation's own picture. Send's selection read and annotation status are bounded the same way and go on without an answer.
- `src/renderer/components/browser/useDrawingOverlay.ts` - the canvas holds a stroke only while it is drawn. Captures the stroke array at schedule time to avoid a fast-drag race where `pointerLeave`/`pointerUp` reset the ref between schedule and flush, blanking the visible drawing. On release it hands the stroke to `onStrokeEnd`, which turns overlay px into page px (divided by the pane's zoom, plus the page's scroll) and adds it to the active annotation; the canvas keeps the ink until the page has drawn it. A left press or release with another button held, such as push-to-talk, arrives as a `pointermove`, so `chordedStrokeChange` starts and ends the stroke there.
- `src/renderer/utils/pane-focus.ts` - `KEEPS_PANE_FOCUS_ATTRIBUTE` (`data-keeps-pane-focus`). Turning Mark on, or starting a stroke, moves keyboard focus to the note being written, and a running dictation hold moves there too. The canvas and, while Mark is on, the composer carry the attribute, so `WindowFrame` does not send a press on them to the task window's terminal; the floating bar prevents its own `mousedown`. A click into the terminal still moves focus there.
- `src/renderer/components/browser/inspectScript.ts` - Mark's page scripts: `pickAtPointScript` answers the element at a point as a fingerprint, and `hoverAtPointScript` / `MARK_HOVER_CLEAR_SCRIPT` move and remove the outline. Each is one `webview.executeJavaScript` call that dispatches nothing and leaves no listener. It makes each selector unique at pick time, adding `:nth-of-type` from the leaf up until the page has one match, and reports rects in page coordinates. A press on a badge reads as the layer's host, so it hit-tests the element beneath with `elementsFromPoint`.
- `src/renderer/components/browser/annotations/` - the annotations feature:
  - `annotation-model.ts`: the session as pure data and every edit as a function (join, toggle, undo, remove one item, the 20 cap, capture reuse).
  - `annotationLayerScript.ts`: the page layer. One host element at the document origin with a CLOSED shadow root, so the page's CSS never styles the badges and no DOM lookup (the page's, or an agent's `kangentic_browser_query_*`) sees them. The renderer hands it the whole state on every change; it redraws on scroll, resize and a debounced `MutationObserver` by itself. A badge click is answered through a long-lived `nextBadgeClick()` call the renderer keeps armed, because a press in the guest never reaches the host window. Its click listener sits on the shadow root: a closed root hides its nodes from `composedPath()` for any listener outside it. The `pointerdown` and `mousedown` before a badge click stop there too, so a page menu that closes on an outside press stays open.
  - `annotation-layout.ts`: badge placement as SOURCE TEXT, embedded in the layer and run by its unit test through `new Function`, so the test and the guest run the same text.
  - `useBrowserAnnotations.ts`: the draft load and save, the captures, the layer rendering, the badge-click call.
  - `AnnotationComposer.tsx`, `AnnotationBar.tsx`: the composer and the floating bar.

### URL persistence

`src/main/browser/browser-url-store.ts`:

- Per-surface overrides: `<projectPath>/.kangentic/browser-urls.json`, flat `{ [ownerKey]: url }` map, where the owner key is a task id or a Command Terminal's `command-terminal::<projectId>::<slot>`. Atomic write via tmp + rename.
- Project default: `AppConfig.browser.defaultUrl`, persisted via the existing `ConfigManager.saveProjectOverrides()` (writes `<projectPath>/.kangentic/config.json`).

Both are read and written against an EXPLICIT `projectId` (the task's own, threaded from the pane),
not the ambient current project: a popped-out pane and a retained pane both outlive a project
switch, so resolving ambiently wrote one project's task URL into another project's sidecar.

Resolution rule: `taskOverride > projectDefault > null` (caller renders empty state). Once a URL
has resolved, a later refetch never returns the hook to `loading` and never blanks an
already-showing pane: `BrowserPane` mounts its active subtree only while an effective URL exists,
so either would unmount the `<webview>` and destroy the guest. Auto-save: every successful navigation silently updates the task URL. The project default is never set automatically - only by the pane's explicit "Save as project default" action or Settings -> Browser -> Default URL. A task navigation used to seed it on the first navigation in a project, so every sibling task inherited that task's URL on first open - and once parallel tasks each run their own dev server, that inheritance points a sibling at the wrong one.

The pane deliberately does NOT default to a Kangentic-chosen dev-server port. A port the app picked is a number the user never configured, and projects pin their own (often several) in `angular.json`, a vite config, a compose file. So the pane opens on what the user or the agent actually navigated to, and the port ledger stays a question an agent asks (`kangentic_reserve_dev_ports`), never an assignment the pane acts on.

### Agent automation (`kangentic_browser_*`)

Shipped MCP tools let an agent drive THIS pane: screenshot, click, type, keypress, query DOM, read console, wait, navigate, and (opt-in) eval against the dev server the user has loaded. This closes the verify loop without a Kangentic-managed preview.

- **Opening and closing the pane:** an agent opens its OWN task's pane (or its own Command Terminal's) with `kangentic_browser_open_pane` and puts panes away with `kangentic_browser_close_pane`, so hitting `no-pane-open` is no longer a dead end that forces it to stop and ask the user. Pane open state is renderer-owned (`browserOpenTasks`) while the MCP server is main-process, so this crosses the process boundary: `src/main/browser/browser-pane-opener.ts` validates every precondition in main (the open project, the per-project `browser.enabled` gate, the task row, the URL), pushes `BROWSER_PANE_OPEN_REQUEST` / `BROWSER_PANE_CLOSE_REQUEST` fire-and-forget, and then awaits the PANE REGISTRY rather than an acknowledgement. A close also closes the task's detached Browser window, if one is open, after that push: closing the window docks it back, so the flag has to be cleared first. A window that is itself closing, the main window included, ignores that push and its guest's `destroyed`, because a `<webview>` removed then throws ([why](../renderer/command-terminal.md#browser-pane)). Main waits on the registry rather than a reply on purpose: a reply saying "I set the flag" would not mean the pane is driveable, whereas a registered live guest does. The renderer half is `useBrowserPaneRequestBridge` (mounted by `WindowLayer`'s `BoardBridges`), which sets the pane's open flag first (for an `own-work` call on a pane not yet open, the HOLD instead, so the pane mounts behind the terminal; `applyAgentPaneOpen`, decision 46) and then, when nothing hosts the pane, mounts the task's detail window born parked (`openWindow({ parked: true })`), so the pane mounts with its host rather than changing tree shape one commit later. The push carries the call's `purpose`, and on the warm path an `own-work` call sends none. It never shows, raises or focuses a window and never reaches `setDetailTaskId` or `requestOpen`: a user's own click on the card later un-parks that window with the same guest. A task that has not reached the board yet is waited for, for as long as main waits on the pane. Opening seeds the task's URL sidecar first, because a pane with no URL renders the empty state and registers no guest at all. See [Browser panes](../../integrations/mcp-server/browser-panes.md#browser-automation-tool-surface-kangentic_browser_) for the tools' arguments and scoping.
- **Registration:** the renderer registers each open pane's guest webContents id (`webview.getWebContentsId()`) with the main process on `dom-ready`, via `BROWSER_PANE_REGISTER` / `BROWSER_PANE_UNREGISTER` IPC, and unregisters that same guest id on unmount. The main-process pane registry (`src/main/browser/browser-pane-registry.ts`) mints a surface HANDLE per guest (`pane_<8hex>`; a lane's is `lane_<8hex>`) and records the guest's taskId and owning agent session beside it, so the tools target one tab per handle for that tab's whole life: re-registering the same guest (a `/clear` rotates the owning session) updates the owner in place and keeps the handle, a different guest always gets a new one, and a handle whose guest is gone answers `surface-gone` naming the replacement (see decision 34). Main also tracks the guest's own `destroyed` / `did-navigate` so the registry stays honest across a hard reload. The tracked URL is a fallback, not the reported value: `kangentic_browser_list_panes` reads each pane's URL live from the guest, because `did-navigate` never fires for same-document navigation and a dev server's SPA routing, `pushState`, and fragment changes would otherwise leave the cache reporting a URL the pane had left. The cache is used only when the guest is gone or has no URL to report yet.
- **Driving (in-process):** the driver (`src/main/browser/browser-pane-driver.ts`) resolves the target, attaches Chrome DevTools Protocol to the guest webContents, and runs the shared CDP helpers in `src/main/browser/cdp/` (the same content-agnostic driver the dev inspection bridge uses through a compat shim). No HTTP bridge, no lockfile: the pane is in the same process as the MCP server. Only the `interact`, `navigate` and `eval` tiers take the pane: they raise the agent-input signal, mark the surface as the agent's and arm the passkey guard. The debugger stays on only while the agent controls the surface: the person's first press or key in the page takes it off, and an `observe` call on a page the person has takes it off again when it ends (`letGoOfPersonsPage` in `passkey-guard.ts`, decision 58). A pane under a `set_viewport` size keeps it until Reset. An `observe` call takes no veil, pointer block, key routing or arm, and `assertMayActOnPage` refuses an input or scroll send inside one (decision 50, and [which tools lock the pane](../../integrations/mcp-server/browser-panes.md#which-tools-lock-the-pane)). Debuggers detach synchronously on `before-quit`.
- **Command Terminals:** each one has this pane too, keyed by its owner key `command-terminal::<projectId>::<slot>` (`src/shared/browser/browser-owner.ts`) in every place a task id keys a task's, except that the hidden pane sweep leaves its hold alone, since the key names no task. Its agent's MCP URL names its session, which resolves to its slot (`resolveMcpCaller`), so it drives its own pane and never a task's by default. The pane never renders inside the Command Terminal panel, which unmounts on every hide: `CommandTerminalBrowserHost` keeps it mounted and lays it over the slot the window draws, hiding it at `opacity: 0` while no slot shows it (decision 43). Its layout is saved per project and slot (`command-terminal-browser-store.ts`), and main closes its pane, pop-out and lane when the terminal ends (`ipc/helpers/command-terminal-browser.ts`). See [Command Terminal](../renderer/command-terminal.md#browser-pane).
- **A task's Design agent:** it never drives this pane. Its browser is a hidden page of its own, an offscreen lane under the owner key `design-agent::<taskId>`, in the task's cookie jar, open only while one of its turns uses it (`src/main/browser/design-browser.ts`). Neither side can list or drive the other's surface (`src/main/browser/surface-reach.ts`), and the card globe and the Browser button stay with the task's own browser (decision 56). See [A Design agent's hidden page](../../integrations/mcp-server/browser-panes.md#a-design-agents-hidden-page).
- **Gating:** the global **Browser automation** settings tab (master enable + per-capability switches: interaction, navigation, eval, restrict-to-localhost) is read live per tool call. `eval` is off by default. See [Browser panes](../../integrations/mcp-server/browser-panes.md#browser-automation-tool-surface-kangentic_browser_) and `.claude/rules/browser-automation-driver.md`.

## Cross-platform notes

| Platform | Concern | Status |
|---|---|---|
| Windows | Long paths past MAX_PATH | Handled by Node/libuv internally via `\\?\` prefix |
| Windows | ConPTY per-write latency (1-5ms) | Adds ~500ms-1s of write latency on 100KB+ pastes; not a bug, just a perceived-speed floor |
| Windows | AV scanner sharing violations on capture write | Mitigated by `fs.promises.writeFile` (async flush before agent Read) |
| Windows | Cross-drive `path.relative` returns absolute | Guard added; falls back to absolute path with console warning |
| Windows | WSL-localhost not reachable from Windows host | Empty-state surfaces a hint with `wsl hostname -I` workaround |
| macOS | NativeImage alpha channel | Handled by `ctx.drawImage`; documented for future `getImageData` usage |
| Linux | Super (Meta) key shortcuts | Standard `ctrlKey \|\| metaKey` covers Ctrl on Linux |
| macOS / Linux | Guest mouse back/forward reported as `button: 'back'` | Unverified: every measurement behind decision 25 was Windows. The code fails SAFE where a platform never reports those values - nothing is held, no synthetic release fires, and the renderer subscription is inert - so the gesture is simply absent rather than broken |
| All | Self-signed HTTPS dev server | Webview shows Chromium interstitial; users must accept manually or use HTTP |

## HMR and dev servers

The webview is a regular Chromium browser context. WebSocket, ES modules, fetch all work. HMR through `vite dev` and similar patches in place silently; full reloads trigger `did-navigate` once, which keeps the annotations: each is redrawn where its selector still matches, and one made on the previous page keeps its own capture. No special plumbing needed.

## Settings

- `AppConfig.browser.defaultUrl` (project-overridable) - fallback URL when the task has no override.
- `AppConfig.browser.enabled` (project-overridable) - when `false`, the Browser pill in `TaskDetailHeader` is hidden AND `kangentic_browser_open_pane` refuses with `browser-pane-disabled`. The MCP side is enforced in main rather than left to the UI: `TaskDetailBody` renders the pane on its open (or held) flag alone, so a pane opened while this gate is off would show with no pill beside it, and the pill is the user's only way to hide it. Default `true`.
- **Clear browser data** - destructive action backed by `IPC.BROWSER_CLEAR_STORAGE` (`src/main/ipc/handlers/browser.ts`). The pane is isolated per task (decision 1), so a project has one jar per task, its identity jar and one jar its Command Terminals share (`kng-<projectId>-terminals`); the handler enumerates all of them via `enumerateProjectPartitions` (`src/main/browser/browser-partition-cleanup.ts`), which prefix-scans `<userData>/Partitions` for `kng-<thisProjectId>-*` (plus the identity jar and the legacy shared jar) - no DB touched. For each it calls `clearStorageData(...)` for cookies, localStorage, IndexedDB, shadercache, cachestorage, and serviceworkers, then `clearCache()` and `clearAuthCache()`, clearing the jars concurrently. Wrapped in a danger-variant `ConfirmDialog` with `showDontAskAgain: false` (a one-shot destructive action should not be suppressible). Per-task URL overrides (`.kangentic/browser-urls.json`) and the project default URL are intentionally left alone. Those are workflow state, not browsing identity. The success toast prompts the user to reload any open browser pane to apply the cleared state, since `clearStorageData` does not refresh in-flight documents. Jars for deleted tasks or projects are reclaimed automatically by the startup sweep (see decision 32).

The Browser tab in `AppSettingsPanel` (per-project, above the separator) exposes all three. Future additions (per-task draw color, capture history) belong here.

- **Browser automation** (global, below the separator) - a separate tab (`AppConfig.browserAutomation`) gating the `kangentic_browser_*` agent tools: `enabled` (master), `allowInteraction`, `allowNavigation`, `allowEval` (default off), `restrictNavigationToLocalhost` (default off). This is a cross-project security policy, hence global, whereas the per-project Browser tab is pane workflow.

## Limitations and future work

| Item | Status | Tracked |
|---|---|---|
| Per-adapter submission verification (replace heuristic data-byte fallback) | Done | `getSubmissionVerifier(contextType)` declared on every adapter; engine consumes via `PasteOptions.verifier` |
| Clear browser data action in settings | Done | `IPC.BROWSER_CLEAR_STORAGE`; see Settings above |
| Orphaned cookie jars from deleted tasks and projects | Done | reclaimed by a startup sweep over `<userData>/Partitions`; see decision 32 |
| Carrying an IdP login across a project's tasks so sign-in is not repeated | Done | non-loopback (IdP) cookies shared project-wide via the identity jar, loopback hosts isolated; empirically confirmed a copied Google session authenticates; see decision 33 |
| Pop-out window for second-monitor workflow | Done | child `BrowserWindow` via the pop-out surface registry; see decision 7. Dictation works in it, into the note input and into a field in the page: each pop-out mounts its own push-to-talk and main sends a session's text to the window that started it. Mouse Back and Forward navigate a popped-out pane, with dictation on or off ([Dictation](../dictation.md#every-window-dictates)) |
| DOM tree picker (vs free-form `getSelection()`) | Future | nice-to-have |
| File downloads from embedded webview | Done | saved to the OS Downloads folder with a toast; see decision 13 |
| Permission requests (camera, mic, geo) from embedded webview | Done | deny-by-default request AND check handlers on the guest session; see decisions 5 and 14 |
| `window.open` / `target=_blank` popups | Done | chromed popup on the guest's own session; see decisions 10 to 12 |
| First-party Google sign-in inside the pane (navigate to `accounts.google.com`) | Works | empirically confirmed 2026-08-26: completes and yields a full authenticated session; see decisions 15 and 33 |
| Google OAuth "Sign in with Google" popup (third-party federated) | Unverified | Google returned `disallowed_useragent` to the popup while it sent the `Electron/` token (decision 15). The token is gone since decision 41 and the popup has not been re-tested; the refusal detector stays either way |
| An agent's open putting a window over the user's work | Done | The pane mounts in a window born parked and no agent path shows one; see decision 44 |
| Focus moving into the pane while an agent drives it | Accepted, and SHOWN | unavoidable: driving a page means clicking it, and a click focuses the guest. The pane is marked (veil, accent border, and an "Agent is ..." label), the terminal stays bright, and stray keystrokes are still routed to the terminal. Three attempts to eliminate it were built, measured, and reverted; see decisions 18 and 19 |
| Selector-less `type` / `keypress` | Refused unless the pane holds focus | a key sent while focus is elsewhere lands there, the user's terminal included, so every key is checked first and refused with `pane-not-focused`. Both tools take a `selector` to click first in the same call; see decision 18 |
| A navigation the page's `beforeunload` refuses | Reported | the default dismiss keeps the page, and the load fails with `navigation-refused-by-page` instead of a bare `ERR_FAILED (-2)`. `kangentic_browser_handle_dialog` with `accept: true`, then navigating again, gets through. `navigateGuest` gives that armed accept to `will-prevent-unload` too, or the page leaves and the load still rejects with `ERR_ABORTED (-3)` |
| Dictation into the pane's note input | Done | a focused text field wins over every terminal tier, and the transcript is written with the native value setter; see decision 21 |
| Dictation in the rest of the app | Done | allow-by-default: any focused text field is a target, so no surface has to opt in; see decision 21 |
| Auto-submit committing a half-written form | Done | release presses Enter only where Enter commits ONE field; a form with two or more text inputs inserts without submitting; see decision 21 |
| Dictation into a text field inside the GUEST PAGE | Done | `<webview>.executeJavaScript` reaches the guest's focused field directly; password fields refuse, and dictation fills but never submits. A cross-origin iframe stays unreachable (top frame only); see decision 24 |
| An intercepted keystroke aimed at the note input | Done | delivered to the field (printable characters and Backspace only, Enter still dropped) instead of being lost; see decision 21 |
| The dictation chip landing on the split seam and covering pane controls | Done | it anchors to the target itself (the field, or the terminal's own pane) rather than to the window, whose centre IS the seam; see decision 22 |
| Scroll primitive | Done | `kangentic_browser_scroll` dispatches a real `mouseWheel`, optionally centred on a selector; see decision 40. Note that the KEYS which normally scroll (PageUp / PageDown / Home / End) are delivered without their default action, so `keypress` is not a scroll path |
| `keypress` chord on a digit or punctuation key | Done | the event names the real key: `Digit1` for `Ctrl+1`, `Backquote` (virtual key 192) for Ctrl plus a backtick, from `chordKeyIdentity` in `cdp/key-combo.ts`. It used to send `Key1` and the character code, so a page matching `event.code` never fired. A character with no key of its own on a US keyboard carries no `code` |
| Modifier-click (Ctrl/Shift+click) | Future | no way to send a modified click; `click` takes no modifier argument |
| Cross-platform verification of the focus behavior | Unverified | every measurement was Windows; the out-of-process guest focus path is exactly what differs on macOS/Linux. CI's Linux tiers exercise the code paths, not this behavior |
| Google refusal signature (`/signin/oauth/error`) | Unverified | written from documented behavior, never captured from a live `disallowed_useragent` bounce. Benign if wrong (no prompt appears, which is today's behavior); the unit tests pin the matching logic, not the signature |
| Devtools exposure on the webview | Future | UX vs. security tradeoff |
| Capture history / thumbnails | Future | feature polish |
| E2E test coverage of Send → paste-engine → submission | Done on POSIX | `tests/e2e/browser-send-roundtrip.spec.ts`, `test.fixme` on Windows because ConPTY does not echo paste content into scrollback; the wiring is covered at unit tier |

## Driving the browser tools in a `/preview` (zero quota)

The `kangentic_browser_*` family is the one MCP surface that cannot be exercised from an ordinary
MCP client, which makes it easy to assume a preview is missing something. It is not: a preview's
MCP server is at full parity with the dogfooding instance. What the family needs is a CALLER
SESSION, and that requirement is identical in both.

Two facts make the difference, and both bite silently:

1. **`kangentic_browser_open_pane` refuses a connection with no caller session** (`no-caller-task`).
   That is deliberate - the tool takes no `taskId` argument at all, so it can only ever target the
   caller's own task (`.claude/rules/browser-automation-driver.md`). Connecting to `/mcp/<projectId>` gets the
   refusal on a preview AND on the dogfooding app; connecting to
   `/mcp/<projectId>/<callerSessionId>` works on both.
2. **A Browser pane needs a live session to exist**, because the session is recorded as the
   owner of its registry entry (the entry itself is keyed by a per-guest surface handle) and keys
   its capture directory and its paste target.

So the rig is: give the task a real PTY session backed by a MOCK CLI (zero quota, see
`tests/fixtures/mock-claude.js`), then talk to the session-scoped MCP URL.

```js
// 1. In the preview's renderer (kangentic_devtools_eval). A raw `command` skips
//    agent resolution entirely, so nothing bills a subscription.
await window.electronAPI.sessions.spawn({
  taskId, projectId,
  command: `node "<repo>/tests/fixtures/mock-claude.js"`,
  cwd: projectPath,
  env: { MOCK_CLAUDE_TUI_REPAINT: '1' },
});
```

```
# 2. URL and token, written per project once it is open:
#    <projectPath>/.kangentic/mcp-config.json
#    For an EPHEMERAL preview that projectPath is NOT the worktree - it is
#    <worktree>/.kangentic/data/preview-projects/project-N.
POST http://127.0.0.1:<port>/mcp/<projectId>/<sessionId>
  X-Kangentic-Token: <token>
  Accept: application/json, text/event-stream
  {"jsonrpc":"2.0","id":1,"method":"tools/call",
   "params":{"name":"kangentic_browser_open_pane","arguments":{"url":"..."}}}
```

Two things that cost real time when forgotten:

- **A preview does not pick up main-process edits without a restart.** `.vite/build/index.js` is
  rebuilt at launch, so a `cdp.ts` change made while a preview runs is simply not in it. Check the
  bundle's mtime against the edit before believing a result, or a fixed bug will look unfixed.
- **A focus measurement against an unfocused preview window is VOID, not a pass.**
  `document.hasFocus()` false means Chromium has no embedder focus to move, so a focus steal cannot
  reproduce and the fix appears to work when nothing was tested. Assert `hasFocus === true` as a
  precondition of every trial.

## Test coverage

- **Unit** - `tests/unit/terminal-submit.test.ts` covers the byte-level engine for both `submitContent` (paste) and `submitKeystrokes` (slash-command burst), including settle/cap/floor, verifier + retry, bracketed-paste-mode tracking, abort, timeout, and per-adapter verifier paths. `tests/unit/write-queue.test.ts` (17 cases) covers bracketed-paste-aware chunking. `tests/unit/terminal-submit-scheduler.test.ts` covers task-keyed scheduling: drag-burst coalesce, freshlySpawned waits, cancel/cancelAll. `tests/unit/agent-submission-verifier-shape.test.ts` confirms each adapter implements `getSubmissionVerifier`.
- **Unit (browser policy)** - `window-open-policy.test.ts` (both handlers: the app window's deny-and-route-out, and the pane's popup allow plus `hardenWebviewPopupWindow`), `embedded-signin-refusal.test.ts`, `webview-download-policy.test.ts`, `browser-user-agent.test.ts` (the string, its one app-wide call in `index.ts`, and a scan that fails any `setUserAgent` call in main), `browser-lane-manager.test.ts`, `browser-partition.test.ts`, `browser-pane-driver.test.ts`, `browser-pane-registry.test.ts`, `browser-pane-opener.test.ts`, `browser-automation-config.test.ts`, `browser-automation-invariants.test.ts`. The cookie-jar mechanisms behind decisions 32 and 33 have their own four: `browser-partition-cleanup.test.ts` (the orphan sweep and its abstain rules), `cookie-seed.test.ts` (the copy primitive's edge table), `jar-seeder.test.ts` (load-boundary sync + write-back mirror), and `cookie-jar-sharing.test.ts` (the `.claude/rules/cookie-jar-sharing.md` chokepoint scan).
- **Unit (input and focus)** - `browser-input-focus-emulation.test.ts` drives the REAL `cdp.ts` through a spying fake debugger and pins the mouse/key payloads, the scroll-into-view ordering, and the focus-emulation lifecycle; `agent-input-focus-guard.test.ts` pins the guard's three pure decisions, including that a text target arms even inside the pane while a non-text element there still does not; `pane-open-action.test.ts` and `window-store-parked-open.test.ts` pin that an agent's open shows nothing; `agent-input-burst.test.ts` pins the burst debounce behind decision 20 (one begin for a run of back-to-back calls, the end waiting for the quiet window, and `isAgentDriving` covering the tail); `browser-keyboard-focus.test.ts` pins `keyboardFocusIsInHost` over host, host-subframe, guest, cross-site-iframe and null focused frames (failing closed when the frame cannot be read) and drives the real `cdp.ts` through the decision 18 refusals; `browser-tools-drive-bodies.test.ts` pins `keypress`'s click-then-press order and its pre-click `unknown-key` refusal, and that `wait` polls at the observe tier and returns at its deadline. An observe call raises no drive signal and arms no passkey guard (decision 50): `browser-pane-driver.test.ts` pins that and the `ObserveTierInputError` refusal, and `browser-automation-invariants.test.ts` fails an input send in `cdp.ts` that skips `assertMayActOnPage`. A page only a person uses has no debugger (decision 58): `browser-passkey-guard.test.ts` pins the detach on a press, its waits (a call still running, a viewport size) and that one Command Terminal's agent never arms another's pane, `browser-pane-driver.test.ts` that an observe call ends detached and a queued call attaches again, `browser-lane-handoff.test.ts` that a pane no agent controls is not handed off, and `passkey-guard-wiring.test.ts` that `index.ts` binds the owner before it arms and reads the press from `before-mouse-event`.
- **Unit (chip placement, decision 22)** - `dictation-anchor.test.ts` pins the placement arithmetic against rects measured from a REAL split window, so its cases are the actual failure rather than an invented one: the chip stays inside its own pane, centres on the pane, rests above the agent's input box for the whole utterance, clears the five rows that box occupies, survives a pane shorter than the reserve, moves only when the PANE does, and flips above at the exact boundary. The DOM half - that `resolveDictationAnchor` finds the right elements at all, and that the chip does NOT move when the xterm caret does - is covered by three cases in `dictation-note-input.spec.ts`.
- **Unit (text targets, decision 21)** - `text-target.test.ts` pins eligibility (allow-by-default: enabled, text-shaped, never `password`, never xterm's helper textarea, and an explicit `data-no-text-target` opt-out), that a revised transcript replaces its anchored span rather than appending, and that the byte decoder drops Enter, Tab, Escape, and the CSI sequences. `dictation-target.test.ts` pins that a focused text input outranks even a visible, focused Command Terminal, and that an excluded one falls through unchanged.
- **Unit (tool shortcuts in the page)** - `browser-pane-guest-shortcuts.test.ts` pins which keys typed into the page main takes for Mark, per platform, and that Undo, Send, a key release and a key mid-composition stay with the page.
- **UI (the page is left alone)** - `browser-annotations.spec.ts`'s "run in a real page" block runs the real guest scripts in a real Chromium page and counts what reaches the page's own `document` listeners: a badge press reaches nothing, a Mark pick dispatches nothing, and a pick under a badge or the hover outline finds the page element beneath. `browser-pane-shortcuts.spec.ts` pins that the `browser:paneShortcut` push toggles Mark only on the pane hosting that guest, and that turning it on sends the page nothing.
- **UI** - `browser-empty-state`, `browser-pane-active`, `browser-pane-refetch-guard`, `browser-pane-registration` (the guest-identity spec), `browser-pane-request-bridge`, `browser-pane-shortcuts`, `browser-pill-gate`, `browser-settings`, plus `agent-open-pane-focus` and `browser-pane-agent-input-focus` for the focus work, and `dictation-note-input` for decision 21 (the only spec in the tree that needs a microphone, so it launches its own browser with Chromium's fake media device; no assertion depends on the audio content).
- **E2E** - `browser-send-roundtrip.spec.ts`, `browser-ctrl-enter-pty.spec.ts`, `browser-evidence-retry.spec.ts`, `browser-popup-window.spec.ts` (the only tier with a real guest, so the only place the popup's origin title, its shared `Session`, its opener link, the absence of the `Electron/` token from the guest's and the popup's user agent, and that a page's dedicated, shared and service workers report the page's own, can be checked at all), and `browser-agent-key-focus.spec.ts` (drives the real MCP tools against a live guest on CI's Linux: a selector-less key with the terminal focused is refused and reaches neither the host document nor the page, a selector delivers it, and `type` submits a form on a newline while respecting a keydown filter).
- **Not mechanically testable, and deliberately left to the live rig above:** whether Chromium's real
  focus propagation is suppressed (no tier has a live `<webview>` guest), whether a popup's
  `postMessage` reaches the pane's page (the E2E pins the opener link itself: the handle, `closed`
  and the main-side `opener`), and whether Google's refusal URL still matches.

## Files

```
src/main/
  index.ts                                  webview hardening, webviewTag, user agent + popup +
                                            permission + download wiring, mid-drive keystroke
                                            interception
  window-open-policy.ts                     app-window deny handler + webview popup allow handler,
                                            popup title, zoom and reload keys
  permission-policy.ts                      first-party and embedded-browser permission predicates
  browser/guest-session-policy.ts           permission + download policy for a pane or lane session
  ipc/handlers/browser.ts                   BROWSER_CAPTURE_SEND, URL persistence
  pty/paste-engine.ts                       paste-and-submit primitive
  pty/write-queue.ts                        bracketed-paste-aware chunking
  browser/browser-url-store.ts              per-task URL overrides
  browser/browser-pane-registry.ts          open surfaces by per-guest handle; caller-scoped,
                                            own-task-only target resolution; retired-handle memory
  browser/browser-pane-opener.ts            open/close a pane for the caller's task (MCP lifecycle tools)
  browser/unregistered-guest.ts             whether an owner's guest exists and has not registered, so a timed-out
                                            open says the page is loading or the pane never mounted
  browser/browser-pane-driver.ts            withGuest: gate, resolve, live guest, last-used mark, CDP attach,
                                            dialog interception, focus emulation, passkey arm and drive signal (locking tiers only, `capabilityTakesPane`), per-guest
                                            drive queue, drive signal, error envelope
  browser/passkey-guard.ts                  who controls a surface: an agent's passkey requests go to a
                                            virtual authenticator, and the person's press takes the
                                            debugger off (decisions 47 and 58)
  browser/browser-automation-config.ts      resolved Browser automation policy
  browser/agent-input-signal.ts             refcounted "an agent is driving guest N" burst edges
  browser/embedded-signin-refusal.ts        detects a provider refusing an embedded browser
  browser/webview-download-policy.ts        one will-download handler per guest Session
  browser/browser-user-agent.ts             drops the Electron/ token app-wide (decision 41)
  browser/guest-drive-queue.ts              per-guest FIFO so concurrent agents cannot interleave
  browser/browser-lane-manager.ts           the OFFSCREEN form of a task's one surface (decision 39)
  browser/idle-browser-sweep.ts             once a minute, closes a page that is out of sight and 30 minutes
                                            unused (IDLE_BROWSER_LIMIT_MS, decision 57)
  browser/design-browser.ts                 closes a Design agent's hidden page at each end (decision 56)
  browser/surface-reach.ts                  who may reach a Design agent's page, and what it may reach
  browser/browser-lane-handoff.ts           keeps a pane an agent controls alive offscreen when its
                                            window closes, reclaims it when the pane returns, and destroys
                                            one whose agent ended while it was still opening
  browser/viewport-override.ts              the three viewport mechanisms + measure-and-report (decision 38)
  browser/viewport-override-store.ts        which surface is under which override (importable anywhere)
  browser/throttle.ts                       network, CPU and request-hold throttles (browser-panes.md)
  browser/throttle-store.ts                 which session set each throttle, so its end lifts it
  browser/browser-pane-detach.ts            pop the caller's pane into its own window, and dock it back
  browser/drive-telemetry.ts                per-drive record: caller, pane, queue wait, outcome
  browser/dev-server-error.ts               reads a Vite error overlay as a real dev-server-error
  browser/browser-partition-cleanup.ts      enumerate (clear-storage) + sweep orphaned task jars (decision 32)
  browser/cookie-seed.ts                    shared cookie-copy primitive (rig + seeding)
  browser/loopback-host.ts                  the one loopback definition (cookie exclusion, popup title)
  browser/jar-seeder.ts                     share IdP login across a project's tasks, isolate localhost (decision 33)
  browser/cdp/                              the single shared CDP driver (+ bounded screenshot, + the observe-tier input guard in `drive-tier-context.ts`)
  browser/command-terminal-browser-store.ts a Command Terminal slot's saved layout (open, split)
  browser/no-caller-refusal.ts              the no-caller-task text open, pop out and dock share
  ipc/helpers/command-terminal-browser.ts   a Command Terminal's browser ends with the terminal

src/shared/
  browser-partition.ts                      task-keyed partition names + self-describing dir parsing
  browser-guest-owner.ts                    whose page a pane is, carried on the <webview> (decision 58)
  browser-owner.ts                          the Command Terminal owner key a surface is keyed by

src/renderer/components/command-bar/
  CommandTerminalBrowserHost.tsx            keeps each terminal's pane mounted, laid over its slot
  command-terminal-browser.ts               toggles, saved layout, and the open/close request bridge

src/devtools/main/
  cookie-jar-routes.ts                      dev-only cookie experiment rig (list/copy jars)

src/main/dev-ports/
  dev-port-allocator.ts                     reserve N free ports; bind probe is the authority
src/main/db/repositories/
  dev-port-repository.ts                    the global dev_ports ledger
src/main/agent/commands/
  dev-port-commands.ts                      kangentic_reserve_dev_ports / kangentic_check_dev_ports

src/main/browser/
  annotation-drafts.ts                      a task's unsent annotations and their captures, on disk

src/main/agent/mcp-http/
  browser-tools.ts                          the 27 kangentic_browser_* tools

src/renderer/components/browser/
  BrowserPane.tsx                           top-level component (loading/empty/active)
  BrowserEmptyState.tsx                     URL prompt + quick picks + WSL hint
  close-browser.ts                          the user's Close discard (retire the handle, then unmount)
  captureComposite.ts                       PNG compositor
  useDrawingOverlay.ts                      stroke capture (the live stroke only; the page draws finished ones)
  useBrowserUrl.ts                          URL resolution hook
  browser-url-resolution.ts                 the pure half: which tier supplies the URL
  inspectScript.ts                          Mark's pick and hover scripts (unique selectors, page coordinates)
  annotations/                              the annotation model, page layer, badge layout, composer and floating bar
  webview-types.ts                          structural types for <webview>

src/renderer/window-manager/
  bridge/retained-task-snapshots.ts         frozen task rows a retained window renders from
  bridge/window-parking.ts                  park-on-close policy + the reaper that ends a park (decisions 35, 36)
  bridge/useBrowserPaneRequestBridge.ts     applies main's open/close pane pushes to browserOpenTasks
  bridge/useBrowserDownloadToast.ts         the download-finished toast; a click shows the file in its folder (decision 13)
  components/
  TaskDetailWindow.tsx                      browser/changes mutually exclusive (task detail is now a modeless window)
src/renderer/components/dialogs/
  task-detail/TaskDetailBody.tsx            2-col layout when Browser is on; owns the drive-visible
                                            treatment - never dims the terminal, accents the pane border
  task-detail/TaskDetailHeader.tsx          Browser pill

src/renderer/stores/
  agent-drive-store.ts                      which sessions have an agent driving their pane, and the
                                            reason each gave (`driveReasons`), so the pane's label can
                                            read "Agent is <reason>" (HMR-pinned, Pattern E)
  session-store.ts                          owns browserOpenTasks / browserHeldTasks /
                                            browserGuestTasks via its task-changes-panel slice.
                                            HMR-pinned (Pattern E) but deliberately NOT
                                            self-accepting: it sits in an import cycle, and Vite
                                            answers a circular-import invalidate with a full page
                                            reload, which kills every guest
  session-lifecycle-hooks.ts                late-bound session actions for project-store, so
                                            project-store no longer imports session-store (that
                                            cycle was reloading the page on every store-slice save;
                                            the session-store -> project-store edge remains, but
                                            one direction is not a cycle)

scripts/
  hmr-guest-probe.mjs                       measures whether an edit destroys a live pane guest:
                                            reload? same webContentsId? pane remounted? plus Vite's
                                            own reload reason. Exits non-zero when the guest dies.
                                            Names each removed node with the element it left, and
                                            --list-updates prints every module the edit re-evaluated

src/renderer/utils/
  agent-input-focus-guard.ts                restores the user's focus after a drive; routes an
                                            intercepted keystroke to their terminal, or to the
                                            pane's note input
  text-target.ts                            writing text into a React-controlled input without a
                                            keyboard: the eligibility rule, the native-setter write,
                                            the contenteditable write, and the intercepted-byte
                                            decoder
  guest-text-target.ts                      the same, one process away: the three scripts injected
                                            into a guest page (probe / write / submit)
  browser-navigation-registry.ts            which pane a mouse back/forward gesture acts on: the
                                            guest that sent it, else a hovered or focused pane
                                            whose guest has not registered yet
  page-back-registry.ts                     the page's own back (an open workflow), and the one
                                            back or forward step both mouse paths take
  push-to-talk-buttons.ts                   which mouse buttons push-to-talk holds in this window;
                                            navigation owns every other back/forward press
  dictation-target.ts                       which terminal OR text input dictation writes to
  dictation-sink.ts                         how it writes there (PTY bytes vs a DOM write)
  dictation-anchor.ts                       WHERE the dictation chip sits: the anchor for each
                                            target kind, and the pure below/above placement
  terminal-anchor-registry.ts               sessionId -> the element drawing that terminal, so the
                                            chip can anchor to that pane

src/shared/
  ipc-channels.ts                           BROWSER_*
  types.ts                                  BrowserCaptureInput, BrowserPickedElement, AppConfig.browser
  external-url.ts                           EMBEDDED_BROWSER_SCHEMES (pane + popup)
  terminal-key-encoding.ts                  keystroke -> terminal bytes, for intercepted input

tests/unit/
  terminal-submit.test.ts
  terminal-submit-scheduler.test.ts
  write-queue.test.ts
  window-open-policy.test.ts                both handlers + the index.ts wiring scans
  browser-input-focus-emulation.test.ts     the REAL cdp.ts input payloads and focus emulation
  agent-input-focus-guard.test.ts           the guard's three pure decisions
  agent-driven-focus-sites.test.ts          the rule's static scan
  text-target.test.ts                       eligibility, span replacement, and the byte decoder
  dictation-target.test.ts                  the resolver's tiers, including the text-input tier
  terminal-key-encoding.test.ts
  embedded-signin-refusal.test.ts
  webview-download-policy.test.ts
  browser-user-agent.test.ts                the stripped string, set once app-wide and nowhere else
  window-store-parked-open.test.ts          a parked open moves nothing and never persists
  pane-open-action.test.ts                  one case per place a pane can already live
  window-parking-sweep.test.ts              the reaper: its grace, its timer, the Monitor taking a task,
                                            a Command Terminal's hold left alone
  browser-unregistered-guest.test.ts        which guests count as a page still loading for an owner
  browser-pane-board-wait.test.ts           a push that beats its task to the board

tests/ui/
  agent-open-pane-focus.spec.ts             an agent open never moves focus; a user open still does
  agent-open-pane-hosting.spec.ts           where a pushed pane lands, and that onboarding ignores it
  browser-pane-agent-input-focus.spec.ts    the guard restores, and routes intercepted keys
  dictation-note-input.spec.ts              push-to-talk into the note input, driven through the
                                            real hotkey (the only spec needing a fake microphone)

tests/e2e/
  browser-popup-window.spec.ts              real guest: popup exists, origin title, shared Session,
                                            no Electron/ token in the guest or popup user agent
```
