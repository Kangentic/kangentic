---
type: Reference
title: Artifact viewer security
description: "How the Artifacts view keeps a page an agent wrote, or a web page snapshot, contained: the loopback server's path tokens and Host check, the content security policy on every file, sandboxed board frames, and the viewer's own webview partition."
tags: [artifacts, security, csp, sandbox, loopback]
sources:
  - resource: src/main/artifacts/local/artifact-server.ts
  - resource: src/shared/artifacts/artifact-viewer-protocol.ts
  - resource: src/artifact-viewer/viewer.ts
  - resource: src/renderer/components/artifacts/view/ArtifactViewerFrame.tsx
  - resource: src/main/index.ts
---
# Artifact viewer security

A local artifact is HTML that Kangentic did not write. An agent wrote it, or it is a snapshot of a
web page someone pasted a link to. The Artifacts view shows it without letting it reach the
network, another artifact, the app, or the user's sign-ins. Four layers do that, and each holds on
its own. What an agent can save is in [Artifact tools](mcp-server/artifact-tools.md).

## The loopback server

`ArtifactServer` (`src/main/artifacts/local/artifact-server.ts`) is a Node HTTP server of its own,
separate from the MCP server. It shares no token and no origin with it.

- It binds `127.0.0.1` on a free port the first time a view asks for a URL, so a launch that opens
  no artifact never starts it. The quit path closes it synchronously with `closeAllConnections()`.
- Every artifact is reached through a 48-character hex token from `randomBytes(24)`, registered in
  memory for this launch and keyed by project, task and artifact. A path is
  `/a/<token>/<v3|v3.r<revision>|original>/<file>`. Nothing answers without a token but the viewer page itself
  (`/viewer/...`). A delete drops the token and its cached files.
- `/d/<token>/<v3|v3.r<revision>>` answers a version's digest: `{ "files": { "<path>": "<SHA-256>" } }`, with
  `null` for a file that could not be read. The viewer page reads it to tell which boards a version
  change left alone ([Artifact tools](mcp-server/artifact-tools.md)). It names files and hashes and
  no content, needs the same token, never answers for the Original, and is sent `no-store` with no
  CORS header. A version that is gone or lists more than 400 files (`MAX_ARTIFACT_FILES`) answers 404,
  and the viewer loads every board again. A board cannot read it: its origin is opaque and its
  policy allows no `fetch`.
- `parseArtifactRequestPath` decodes the path once and answers an unsafe file with a 404:
  `isSafeRelativeFile` (`src/shared/artifacts/canvas-manifest.ts`) refuses a `.` or `..` segment, a leading
  slash, a backslash or colon, and a Windows device name. A malformed path or a bad percent escape
  is a 404 too.
- `isAllowedHost` accepts only `127.0.0.1:<port>` and `localhost:<port>` in the `Host` header and
  answers anything else with 403, so a page on another site that rebinds its DNS name to
  `127.0.0.1` cannot read through it.
- Every response carries `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`. The
  server sends no CORS headers.

## The policy on every file

An artifact's HTML is served with `artifactFileCsp`:

```
default-src <origin> 'unsafe-inline' data: blob:
script-src <origin> 'unsafe-inline' 'unsafe-eval' data: blob:
connect-src 'none'
form-action 'none'
frame-ancestors <origin>
sandbox allow-scripts
```

- `connect-src 'none'` blocks `fetch`, XHR, WebSocket and EventSource to anywhere, this server
  included. Images, styles and scripts load only from this server's origin, so a page can use the
  files an agent kept beside it and nothing from the web.
- `sandbox allow-scripts` gives the document an opaque origin. Its scripts run, but it cannot read
  another artifact, the viewer, or anything else the port serves, and it cannot open a window.
- `frame-ancestors` lets only the viewer frame it.
- The server is named by its origin, never `'self'`: a sandboxed document's origin is opaque, and
  engines differ on what `'self'` matches there.

A PDF gets `artifactPdfCsp` instead, with no `sandbox` directive, because Chromium's PDF viewer is a
plugin and `sandbox` blocks plugins. It is still sent as `application/pdf` under `nosniff`, so it
never runs as HTML, and only the viewer may frame it.

The viewer page itself is Kangentic's (`src/artifact-viewer/`) and gets `VIEWER_CSP`: everything
from its own origin, and `frame-ancestors 'none'`.

What CSP does not govern still applies: a frame can navigate itself to a link it holds. The
webview's own navigation rules below cover that.

## Board frames

The viewer lays each board out as an `<iframe sandbox="allow-scripts">` with no `allow-same-origin`,
inside one transformed layer. Because the board's origin is opaque, the viewer cannot read its
height. The server adds a short script to every HTML file it serves (`boardHeightReporter`) that
posts the document's height (flagged when it changed while the frame's height stayed), the color that fills it, that
its load has drawn (`kngBoardPainted`), and the canvas gestures a live board takes over (middle-drag
pan, Ctrl+wheel zoom, Escape, the mouse back button), to the server's origin only. The
viewer matches each message to the frame that sent it and takes a gesture only from the board that is
live. A board that forges a pan, a zoom or a back moves only the view. One that forges Escape can do
what Escape does there: drop a drag, close the Timeline or an open menu or dialog, clear a note typed
at a waiting mark, turn the lit tool off, and leave the board. An Escape the viewer passes on from a
board is marked `fromBoard`. The view ignores that one while a field in the app has the keyboard, and
it never closes a window. A color must be one `CSS.supports` accepts, at most 80 characters, and is
set as the background color of that board's own box and nothing else.
Opened on its own, with no parent, the script does nothing.

The viewer sends a live board one kind of message. While Draw or Select is on, a click on the live
board goes to its script as a point, a click count, a deadline and an id (`kngPress`), with `focused`
set when it asks again after the viewer focused the frame for a field. The script takes it only from
the page around it and only before the deadline. It answers whether a control is there and whether it
is a field (`kngPressed`), then presses that control. A field in a board without the focus is answered
but not pressed until the second ask. The viewer takes an answer only from the board it asked, and
only for a click still waiting. A board that lies about one can keep a click on itself from being
picked, or get the keyboard focus that click would have given a field. A published page has none of
this (`gestures: false`).

Marking a board runs in main, through `WebFrameMain.executeJavaScript` on the board's frame
(`board-pick.ts`), because the viewer page cannot reach into a sandboxed board either.

## The viewer's webview

The Artifacts view loads the viewer in a `<webview>` on its own partition, `ARTIFACT_VIEWER_PARTITION`
(`kng-artifacts`). It is never a task's browser partition, so a board shares no cookie or sign-in
with the task's Browser pane, and no `kangentic_browser_*` tool or pane shortcut treats it as a
Browser pane (`src/main/index.ts` tells the two apart by Session identity). The partition is
in-memory: a board in a sandbox has no storage to keep.

Every webview passes through the `will-attach-webview` hook in `src/main/index.ts`, which strips any
preload the renderer asked for and forces `nodeIntegration: false`, `contextIsolation: true`,
`sandbox: true` and `webSecurity: true`.

The renderer and the viewer talk through `webview.executeJavaScript` into the viewer's main frame
(`window.__kngViewer`), with events returned through a long poll (`__kngViewer.next()`). A guest's
`postMessage` never reaches the embedder, and there is no `sendToHost`, so no board can send the app
a message of its own.

A link shown live is the one exception to all of the above, on purpose: it is the real site, in the
task's own browser partition, so a sign-in works. It is a separate guest (`LiveLinkPage`), shown only
while live: when someone presses Play on a link Original, or opens a link that can't be copied as
they are signed in.
