---
type: Reference
title: Artifact tools
description: "MCP tools for local artifacts: kangentic_artifact_save writes an HTML page, any single file, or a canvas.json canvas as a version (one per agent turn) under the project's .kangentic/artifacts folder (on the host for an SSH project), kangentic_artifact_original saves the app's page from the agent's browser as the Original a design starts from, kangentic_artifact_kit keeps that page's stylesheet and markup in the project's design kit for the agent to draw from, kangentic_artifact_list and kangentic_artifact_read name its versions and the folder they are in, kangentic_artifact_picture writes a PNG of a board or a part of one, or runs steps to check a prototype's motion, kangentic_artifact_rename and kangentic_artifact_delete change or remove one, kangentic_artifact_open switches the task window's Artifacts view to it, kangentic_artifact_notes relays the owner's pick or notes on a version to the task's Design agent, and kangentic_design_guide keeps the owner's words about how designs are presented as a rule in the design guide."
tags: [mcp, artifacts, canvas]
sources:
  - resource: src/main/agent/mcp-http/artifact-tools.ts
  - resource: src/main/agent/commands/artifact-commands.ts
  - resource: src/main/artifacts/artifacts-view-state.ts
  - resource: src/main/artifacts/local/local-artifact-store.ts
  - resource: src/main/artifacts/local/artifact-publish.ts
  - resource: src/main/artifacts/local/artifact-publish-wiring.ts
  - resource: src/main/artifacts/local/publish-build.ts
  - resource: src/main/artifacts/local/drawn-boards.ts
  - resource: src/main/artifacts/local/board-frames.ts
  - resource: src/main/artifacts/local/shown-picture.ts
  - resource: src/main/artifacts/local/image-png.ts
  - resource: src/main/artifacts/local/picture/picture-thread-client.ts
  - resource: src/main/artifacts/local/picture/picture-thread-entry.ts
  - resource: src/main/artifacts/local/picture/picture-decode.ts
  - resource: src/main/artifacts/local/artifact-fs.ts
  - resource: src/shared/artifacts/local-artifacts.ts
  - resource: src/main/artifacts/local/motion-steps.ts
  - resource: src/main/artifacts/local/flat-board.ts
  - resource: src/main/artifacts/local/stacked-page.ts
  - resource: src/main/agent/shared/artifact-publishing.ts
  - resource: src/main/agent/shared/css-pieces.ts
  - resource: src/main/agent/adapters/claude/artifact-publishing.ts
  - resource: src/main/agent/adapters/claude/design-canvas.ts
  - resource: src/main/artifacts/local/artifact-source-files.ts
  - resource: src/main/artifacts/local/pane-original.ts
  - resource: src/main/artifacts/local/artifact-originals.ts
  - resource: src/main/artifacts/local/claude-canvas-original.ts
  - resource: src/main/artifacts/local/page-serializer.ts
  - resource: src/main/artifacts/local/canvas-manifest-file.ts
  - resource: src/main/artifacts/local/canvas-sheet.ts
  - resource: src/main/artifacts/local/design-kit.ts
  - resource: src/main/artifacts/local/host-artifact-fs.ts
  - resource: src/main/artifacts/local/kit-folders.ts
  - resource: src/main/artifacts/local/markup-lines.ts
  - resource: src/main/artifacts/design-roles.ts
  - resource: src/main/artifacts/drawing-folder.ts
  - resource: src/shared/artifacts/design-guide.ts
  - resource: src/shared/artifacts/design-guide-changes.ts
  - resource: src/main/artifacts/design-guide-version.ts
  - resource: src/main/artifacts/design-guide-block.ts
  - resource: src/main/artifacts/design-guide-store.ts
  - resource: src/main/artifacts/design-guide-source.ts
  - resource: src/main/artifacts/design-note-id.ts
  - resource: src/main/agent/commands/design-guide-commands.ts
  - resource: src/main/config/legacy-design-guide.ts
  - resource: src/main/config/shipped-design-guides.ts
  - resource: src/main/artifacts/local/artifact-delivery.ts
  - resource: src/main/artifacts/local/artifact-notes-relay.ts
  - resource: src/main/artifacts/local/artifact-messages.ts
  - resource: src/main/artifacts/local/file-originals.ts
  - resource: src/main/artifacts/local/office-originals.ts
  - resource: src/main/artifacts/local/convert-file-reporting.ts
  - resource: src/main/artifacts/local/artifact-server.ts
  - resource: src/main/artifacts/local/local-artifact-service.ts
  - resource: src/shared/artifacts/canvas-manifest.ts
  - resource: src/artifact-viewer/viewer.ts
  - resource: src/artifact-viewer/board-height-reporter.ts
  - resource: src/artifact-viewer/board-reuse.ts
  - resource: src/artifact-viewer/view-math.ts
  - resource: src/artifact-viewer/mark-math.ts
  - resource: src/shared/artifacts/artifact-viewer-protocol.ts
  - resource: src/shared/artifacts/artifact-marks.ts
  - resource: src/main/artifacts/local/board-pick.ts
  - resource: src/main/artifacts/local/board-pick-script.ts
  - resource: src/main/artifacts/local/artifact-note-input.ts
  - resource: src/main/artifacts/local/artifact-actions.ts
  - resource: src/main/artifacts/local/artifact-still.ts
  - resource: src/main/artifacts/local/picture-size.ts
  - resource: src/renderer/components/artifacts/artifacts-first-save.ts
  - resource: src/renderer/components/artifacts/view/artifact-notes-model.ts
---
# Artifact tools

Every agent gets these eleven tools, so a page or a design canvas any of them draws lands in the
task's Artifacts view without a publish. They write to the project and put nothing on the web. A
claude.ai artifact publish counts toward an account's daily cap of 200, and a design canvas
republishes every round, which is why the Design column saves here instead.

Files live under `<project>/.kangentic/artifacts/<taskId>/<artifactId>/`: `artifact.json`, an
`original/` folder when the artifact started from the app's own page (`kangentic_artifact_original`) or from a link or a file the owner added, and one `v<N>/`
folder per build. One agent turn is one build: its first save of an artifact makes the version, and
each later save in that turn replaces it whole (`artifact-builds.ts` names the turn by the calling
session and the time its turn began). Notes or Edit sent from the Artifacts view also fix the
version (`closeArtifactBuild`), because an agent can take a message inside the turn it is in, and
its next save must not overwrite the version the notes were written on. Once the turn ends or notes
arrive, the version never changes, and its number
is never reused: delete v3 and the next save is still v5. A replaced version gets a new revision in
its served address (`v3.r<revision>`), so the view and the browser load its new files. For a project on an SSH host the folder is on the host, and every path a
tool takes or returns is the host's.

A refusal says what to fix: a missing `name`, an unknown `artifactId`, a canvas that lists a board
its folder does not hold, or a save past the limits (400 files, 25 MB a file, 80 MB a version, 50
artifacts a task). The byte limits apply to what Kangentic reads into memory. A single file of any
size, and a file over 25 MB inside a folder, is copied from where it is instead, so a long video
saves whole: on the same disk for a local project, and on the host with `cp` for a host's. The copy
runs before the save takes its turn, so the task's other saves never wait for it.

Where Settings > Artifacts names a Design agent, the tools read differently to a task's own agent
than to its Design agent: `kangentic_artifact_save`, `kangentic_artifact_original`,
`kangentic_artifact_list` and `kangentic_artifact_read` are described as tools for filing its own
work, `kangentic_artifact_kit` opens with a line sending the drawing to the Design agent, and every
answer ends on the line that sends a design there. No tool is refused to either. [Design routing](design-routing.md) has the rule, the text and how it was measured.

## kangentic_artifact_save

Save a page or a canvas as a new version.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `path` | string | Yes | Absolute path where the agent runs: an `.html` file, one file of any other type, or a folder holding a `canvas.json` or an `index.html` |
| `name` | string | For a new artifact | A short title a person finds it by on the card, not the page's heading: two to four words, 40 characters at most. A longer one is refused with that reason. Renames an existing artifact when given |
| `artifactId` | string | No | The artifact to save the next version of. Omit to make a new one |
| `taskId` | string | No | Task id or `#number`. Defaults to the caller's own task |

A single `.html` file is saved as the page's `index.html`. A single file of any other type is kept
as it is, beside an `index.html` that shows it, the same way a file dropped on the Artifacts view
becomes an Original (`src/main/artifacts/local/file-originals.ts`):

| File | Shown as |
|------|----------|
| PDF | The PDF viewer |
| PNG, JPEG, GIF, WebP, AVIF, SVG, BMP, ICO, JPEG XL | The picture |
| HEIC, HEIF | A PNG of its first image, made when it is added, at most 4096 pixels on the longer side |
| MP4, M4V, WebM, MOV, OGV | A video player that seeks (the server answers range requests) |
| MP3, M4A, AAC, WAV, FLAC, Ogg, Opus | An audio player |
| Markdown | Drawn with GitHub tables, task lists and footnotes. Raw HTML in it shows as text |
| Jupyter notebook | Its cells as Jupyter shows them: Markdown drawn, code with its prompt, and each output (text, pictures, HTML tables, tracebacks) |
| CSV, TSV | A table of its first 2,000 rows |
| Word (`.docx`) | Its headings, paragraphs, lists, tables and pictures. Deleted tracked changes and field codes are left out, and so are headers, footers, footnotes and comments |
| Excel (`.xlsx`) | Each visible sheet in workbook order, as a table of its first 2,000 rows. A cell shows the value Excel last computed, and a date shows as the serial number Excel stores |
| PowerPoint (`.pptx`) | Each slide in presentation order: its title, text, tables, pictures and speaker notes |
| Any other UTF-8 text (code, JSON, YAML, logs) | Text. JSON is indented |
| Anything else, a TIFF included, or a picture or video the app cannot decode | A card with its type, name and size |
| A text, table, notebook or Office file over 25 MB, or an HEIC over 200 MB or 64 megapixels | The same card: drawing it would hold it all in memory. The file is kept whole beside it |

A PDF takes no marks and its card has no picture. Publish is not offered on one, because a published
page runs no PDF viewer and would be empty.

An agent cannot read a Word, Excel or PowerPoint file, so each also gets `readable.md` beside it: the
same headings, text, tables and notes as Markdown. Its pictures are files in `pictures/`, which the
page and `readable.md` both link, so a picture-heavy deck never makes a page past the 25 MB a file
holds. The Original's record names the copy (`readable`), and
`kangentic_artifact_read` and the Edit message point the agent at it. The file is read in main with
no network (`office-originals.ts`), and one that does not open as its format shows as its card.

No browser draws an HEIC, so it is turned into a PNG named after the file
(`IMG_0042.heic` gets `IMG_0042.png`) when it is added. The page shows the PNG, and the record names
it as the `readable` copy an agent reads. The decode runs on a worker thread in main, one picture at a
time, and the thread ends after each one (`src/main/artifacts/local/picture/`).
libheif-js, a WebAssembly build of libheif under LGPL-3.0, reads it. It ships as its own
unmodified package, unpacked beside the app and never bundled into Kangentic's code, so it can be
replaced. A larger picture is scaled down for the PNG, and the Original keeps every pixel. A file
it cannot read shows as its card, and so does every TIFF, since Kangentic ships no TIFF decoder.

A folder is copied whole, skipping
links and any `.git`, `node_modules`, `.kangentic` or `kit-markup` folder in it (the last is the
design kit's markup, which a drawing is built from and never links). A folder with a `canvas.json`
is a canvas:

```json
{ "boards": [{ "file": "pricing.html", "title": "Pricing", "width": 1280,
  "options": [{ "label": "A1" }, { "label": "A2", "recommended": true }] },
  { "file": "layout.html", "title": "One board or several", "width": 1280,
  "fidelity": "wireframe" }] }
```

Each board is its own HTML file drawn at `width` pixels (240 to 3840). The view stacks them top to
bottom and measures their heights. At most one option per board is recommended, and at most one is
`"picked": true`, the owner's pick on a settled board (#1495). The view says Open on the title row of
a board with options and no pick, and Resolved on one with a pick. A board's `fidelity`
is `"wireframe"` or `"real"` (#1488). Real is the default and is not written back, so a manifest has
one spelling; any other value is refused with a sentence naming the board's place in `boards`. The view draws a small dashed Wireframe chip after a wireframe board's
title, never inside the drawing. When the owner sends notes on a version with wireframe boards, the
message names them by letter and title and asks that a pick on one be drawn real in the next version,
with every board that follows from it (`wireframeLine` in `artifact-messages.ts`), so carrying the
pick forward does not rest on the agent remembering the guide.

A board can link `kangentic-canvas.css`, the canvas framing Kangentic keeps in the drawing folder
(`src/main/artifacts/local/canvas-sheet.ts`): the row of Current and its options, headings, wells that
share one height, the Recommended badge, and the wireframe look (`kng-wf-*`). Its first comment names
every class. `kangentic_artifact_original`, `kangentic_artifact_kit` and a Design agent's start write
it into the drawing folder, rewriting it only when the copy there differs. A save or a picture adds it
wherever a board links it and the folder holds none (`withCanvasSheet`), so an agent that links it
without capturing anything still gets it, and a save that files a report leaves no stray sheet. A
saved version keeps the copy it was saved with, so a later change to the sheet restyles no old version.

A board's letter is its place in `boards` (A, B ... Z, AA), and an option's code is that letter and its
place (A1, A2), so every choice on a canvas has a code of its own (`boardLetter` and `optionCode`
in `src/shared/artifacts/canvas-manifest.ts`). The design guide has the agent head each column
with its code and label the option with it. The view draws only the board's `title` over it, on
a canvas of one board too, and a page has none: no letter and no option chips, since the board's
own headings carry the codes. A note names its board by its letter. Pages and boards
are served sandboxed, with a content security policy that refuses every fetch, connection and
form post to another origin and opens no window. So styles, scripts and images are inlined or kept
in the folder. A link can still take its own frame to another page, since CSP does not govern that.

The view is a page of Kangentic's own, `src/artifact-viewer/`, built beside the main bundle by
`scripts/build-artifact-viewer.js` (from both `npm run build` and `npm start`) and served at
`/viewer/`. Each board is a frame with `sandbox="allow-scripts"` and no `allow-same-origin`, so the
viewer cannot read its height. Instead the server adds a short script to every HTML file it serves
from an artifact, which posts the bottom of its content to the server's origin, and the viewer takes
a report only from that board's own frame. A board starts at 16 by 10 of its width, then takes the
height its content reports, taller or shorter, so a card drawn on a wide board leaves no empty frame
under it. The script reads every element's bottom rather than `scrollHeight`, which is never less
than the frame. An element counts only as far down as the boxes around it let it show, so a
screenshot cropped by an `overflow: hidden` box adds no empty space under the board. Content sized in
viewport units changes with its frame, so a growth that repeats the last one, a shrink after a
shrink, or the eighth change stops the sizing: a board with a `100vh` section keeps the height it
reached, and scrolls once it is made live.

The same script posts the color that fills the page, and the viewer gives it to the box behind the
board. Chromium draws a board in a process of its own and paints little more than the part in view,
so a fast scroll shows that box until the page catches up, and a white one flashed behind a dark
board (#1467). The color is the opaque background of the last element, in the page's order, that
covers the whole page, else the page's own. A page with neither keeps a white box: a dark card with a
margin around it, a gradient with no color set under it, or sections that fill the page only
together. It is read when the script measures the height, so a live board that changes its color
without changing size keeps the first one. A card's picture and Copy always draw on white.

A board is a still the pointer pans across until Play or a double click makes it live; Esc, a click
outside it, or a second press on its lit Play puts it back. With Draw or Select on, the first
Esc turns the tool off and the board stays live. While one is on, a shield over
the live board keeps drags for marks. The viewer hands a click to the board's own script
(`board-height-reporter.ts`), which presses the button, link or field there and answers what it found.
It answers before it presses, so a slow handler never turns a taken click into a pick. For a field the
viewer focuses the board first, so text from an IME or the emoji panel reaches it. With nothing to
press, or no answer in 1.25 seconds, Select picks and Draw does nothing. A script's press opens no
native dropdown list and starts no sound, since Chromium does not count it as the user's. The canvas has an edge: a pan stops where the boards
and their padding end (`clampPan` in `view-math.ts`), so no empty space opens past them. Along an
axis where the boards fit, the view does not move at all: centered across, at the top, and centered
when only the padding is cut off, so no pan shows padding alone. Every board starts at the canvas's
one left edge, whatever its width. Fit width zooms the widest board to the view, up to 100%. Fit
view zooms until every board shows, under the usual 10% floor when that takes it, and that zoom is
then the lowest the canvas goes. A view the renderer restores is taken again as the boards grow, so
it lands where the user left it once the boards are tall enough, unless the user moves the view
first. Fit on a board's tab zooms to that board alone (`fitBoard` in `view-math.ts`), up to 400%. A board
taller than it is wide that would come out under 50% fits the view's width from its top instead, up to
100%. The fit is saved with the view by the board's file. It can place a board past the edge, so the pan limit
reaches out to where the last fitted board was put. A pan or a zoom ends the fit, and the view keeps
naming the board (`restBoard`), so a reopened canvas is not pulled back to the edge. Pressing the lit
Fit again goes back to the place and the `restBoard` from before it.

A canvas opens in a fit once, for its first version. After that only the user moves it. Every later
show (a new version, a revision, the end of v1's build beside the Original) keeps x, y and zoom, and
the renderer sends a view only with the first show and after a reload of the page. The viewer keeps
the place the same way it keeps a restored one, so it waits for the new boards to grow into it. It
holds on the board that fills most of the view, by its file, so a board added, removed or resized above
it does not move what the user was reading. When that board was settled and went to the end, or is gone,
the next board takes its spot (`boardToHold`), and x and y are kept when none of the boards is left. A
board's own Fit ends when its board moved that way. A fit that
is on fits the new version again from the kept place, holding its top: Fit width keeps its spot,
and Fit view still shows every board. Before a send's picture, `showMarks` moves the view so every
mark shows whole, and `returnFromMarks` puts it back once the picture is taken, unless the user
moved it in between. A version that shows while the picture is taken keeps the place from before
the marks moved it. A resize under a fit still refits.

A version change keeps the boards it did not change (#1527). Beside `canvas.json` the viewer reads
the version's digest, a SHA-256 of every file in it (`/d/<token>/<version>`,
[Artifact viewer security](../artifact-viewer-security.md)), and `boardsToKeep`
(`src/artifact-viewer/board-reuse.ts`) keeps a mounted frame when the board's `canvas.json` entry is
the same, its page hashes the same, and every file that is not a board page or `canvas.json` hashes
the same in both versions. A changed stylesheet or image therefore reloads every board, since any
board may link it. A board that was made live since it loaded reloads too, so a page the user
played with still resets, and so does one whose page had not finished loading or never came. Beside
the Original the boards are kept and only the Original's own frame loads again. Nothing is kept in a
card's still, when the app's language changed the labels, or when a digest cannot be read. A show
waits for the two digests only when a board on screen could be kept, and for 500 ms at most, so a
first open waits for none. On a remote project the host hashes the version's files in one command
(`ArtifactFs.hashTree`), and only the hashes cross the link. A kept board stays where the version
before drew it, with that version's marks and header, until the new boards have drawn, so the screen
shows one version whole and then the next. It then takes its new place, and `Element.moveBefore`
puts the boards in `canvas.json` order without reloading a frame.

### What a large canvas costs

Measured with `scripts/probe-artifact-canvas.js` on a canvas of 17 versions, seven boards and about
26,600 elements, in a 1400 by 900 view on a 144 Hz display, Electron 45. The window is off every
display with native occlusion switched off, because a hidden or parked pane throttles frames and
its timings mean nothing. Before is the viewer and reporter of the commit before these changes, shown
by the same probe with `--keep=0` in the same session. Its picture figure is Chromium's encoder on
main. The counts and timings in the text below the table that the probe does not print were read once
while the work was done.

| Measure | Before | After |
|---------|--------|-------|
| Open the newest version until it is drawn, mean of six | 1.04 s | 0.97 s |
| Boards process CPU for an open, to 2.5 s after it is drawn, mean of three | 1.98 s | 1.45 s |
| Step between two versions that differ in one board, mean of six | 0.79 s, 7 board loads | 0.17 s, 1 board load |
| Board frames alive during that step | 14 | 8 |
| Boards process CPU to draw that step | 0.9 to 1.4 s | 0.04 to 0.16 s |
| Boards process memory, peak over eight steps | 669 MB | 213 MB |
| Main held by one picture of a 2954 by 2089 board | 202 to 207 ms | 27 to 38 ms |

Three changes made the difference, each chosen by what the numbers gave:

- **Boards are kept across a version change**, as above. Across this canvas's 16 version steps, 42 of
  the 90 board loads were of a page and linked files that had not changed.
- **The height reporter measures once for the animations that start together.** A board with 29
  looping animations measured itself 35 times as it loaded, 30 of them from `animationstart`, 656 ms
  in one burst. It now measures once per burst, and not a second time at `load` when no animation
  arrived. An open costs the boards about half a second less CPU, most of it after they are drawn,
  so the time until they are drawn barely moves. Every board's height, place and fill color came out
  the same on all 17 versions.
- **A picture's PNG is encoded off main's thread** (`imagePng`,
  `src/main/artifacts/local/image-png.ts`). `nativeImage` does not load in a worker thread, where
  `require('electron')` is a path string, but `toBitmap()` takes 2.6 ms, so main hands the pixels to
  the picture thread and awaits the PNG. The pixels come back the same as Chromium's own encoder
  gives. The picture itself arrives about 50 ms later than it did, since each PNG starts a thread.
  The thread loads the HEIC decoder only when it decodes one, which is 30 ms a thread it no longer
  pays to encode.

Measured and left alone, with the reason:

- **Zoom is bound by the GPU.** 60 Ctrl+wheel steps from Fit width ran at 67 to 95 frames a second
  of 144 across runs, with the GPU process busy redrawing every visible tile at each scale. A `will-change:
  transform` hint on the layer changed nothing. Scaling the tiles already drawn would blur the
  canvas while it zooms. Pan runs at the display's rate, and one `applyView` takes 0.05 ms for a
  pan and 0.5 ms for a zoom.
- **A spinner in a close-up restyles its board every frame.** An SVG that spins inside any box
  with `zoom` other than 1, which is what `.kng-closeup-cut` is, falls off the compositor: 144 style
  recalculations a second and about 30% of a core on a small board, and on the largest board 13 a
  second with more than a core busy. The same SVG in a `transform: scale(2)` box, a `div` spinner in the same
  `zoom` box, and the app's spinner anywhere else cost nothing. No style on the SVG changes this
  (`will-change`, `contain`, the `rotate` property). Only a wrapper that spins a still SVG does, and
  that is the app's own markup, which a drawing copies. A board out of view costs nothing either
  way, since Chromium throttles it.
- **The kit stylesheet's size costs little.** A version with a 647 KB kit sheet and one with a
  202 KB sheet differ by 43 to 48 ms of style work per board and about 10 MB.
- **Off-screen boards are not unloaded.** They take no frames while out of view, and a board that
  is unloaded has to load again when it scrolls in.

The Artifacts view hosts the viewer in a `<webview>` on its own in-memory partition,
`ARTIFACT_VIEWER_PARTITION`. Main tells that guest from a Browser pane by its session, so two
things meant for a pane leave it alone: the Mark shortcut, and Ctrl+wheel
zoom, which on a live board would otherwise scale the whole viewer page.

Marks are drawn by the viewer in a layer inside each board's transformed box, so they pan and zoom
with the board and a capture of the board shows them. A drag on a still board sends its points to the
renderer as a stroke, in the board's own pixels. A click, a press that moved under 4 px, becomes a
pick 300 ms later unless a double click made the board live first. A board is a sandboxed frame the
viewer page cannot reach, so the renderer asks main (`artifacts:pickElement`) to find that frame in
the viewer guest and name the element under the point. A drag in Select sends its rectangle the same way,
and main names the outermost elements it holds whole. The renderer keeps the notes
(`artifact-notes-model.ts`), one waiting mark at a time, and hands the viewer the marks of the
version on screen. Drafts persist in the task's view state per artifact.

A file name is refused when Windows could not hold it (one of `< > " | ? *`, a device name such as
`nul.html`, or a name ending in a dot or a space), and two names that differ only in case are one
file, in a canvas's board list too, so the same save
opens on every computer.

The version is written into a staging folder and renamed in whole, then `artifact.json` is
updated, so a reader never sees half a version. Saves of one artifact run one at a time, and a
task's new artifacts are made one at a time, so the 50-artifact count holds. The answer
names the artifact id, the version and its folder where the agent runs. When every file is the same
as in the version before it, the answer says so, so an agent that saved the wrong folder finds out.
The task's `local_artifacts` index is rewritten so the card and an open Artifacts view update. When that index
write fails after the version is on disk, the save still answers success (a retry would make a
second version), and the next list rewrites the index from disk.

Notes sent from the Artifacts view are kept in `artifact.json` as `pendingPrompt` before they are
delivered, and taken back when the delivery fails. The next new version takes them as its `prompt`,
which the view's Timeline shows. A save that replaces a version leaves its prompt alone. Notes that
could not be written never stop the send. Who sent each note rides beside it as a parallel array,
`pendingPromptFrom` and then the version's `promptFrom`, of `owner` or `task_agent` (a relay through
`kangentic_artifact_notes`). Both are left out when the owner sent every note, a failed relay takes
back only its own copy, and an array whose length or values do not fit its notes reads as the
owner's. Each version also keeps `savedInLane`, the column the task was in when it was saved.

A version published from the Artifacts view is kept in `artifact.json` as `published`: the page's
link, the version on it, the account the Design agent ran on, when, its `form` (`page` or `canvas`)
and the files it holds. Kangentic writes every file to upload into
`.kangentic/drawings/<taskId>-publish/<artifactId>-v<N>/` where the Design agent runs, on the host for an
SSH project, and clears `<taskId>-publish/` first (`publish-build.ts`). The request then lists the exact calls of the agent's publish tool, from its
adapter's `artifactPublishing`, so the agent uploads and draws nothing. The request is fixed
English, makes no version and is never a `pendingPrompt`. What goes up depends on the artifact:

- **A page** goes up as its own files.
- **A canvas goes up as one canvas** when the adapter can draw one (`canvasFiles`). Claude's uses
  claude.ai's Design canvas, so every board is there in order with its title and background. Each
  board is read out of a hidden viewer page after its scripts have run, and its styles, pictures and
  fonts become files beside it (`drawn-boards.ts`, `flat-board.ts`). Claude's adapter writes the fonts
  into the board instead, because claude.ai refuses a font file beside one.
- **Any other canvas goes up as one page** with every board under its title, each in its own frame
  (`stacked-page.ts`), which follows the board's height as the view does. One board is enough to send the whole canvas there: one whose script reacts
  or keeps moving (a listener, a timer, an animation), one with an inline handler, a frame, a
  `<canvas>`, a video or a sound, one under 40 or over 8000 pixels on a side, or a file past 16 MB.

A republish updates the same page, so the link stays the same, and takes away files the new version
no longer holds. claude.ai cannot turn a page into a canvas or back. So a canvas that once went up as
one page stays one page, on its link, whatever its boards hold later. One that went up as a canvas
and gains a board that needs the page gets a new link, and the earlier canvas stays as it was. So does
a canvas published before it had a `form`, when a canvas was a page of links. Publish never passes the link an Original was copied
from: it always makes a page of its own. The link the agent answers with is bound to that artifact,
matched to the request by its session, and is never added to the task's links. It counts once every
upload has answered with it. When some did not, the Publish fails, and the next try fills that same
page. Writes that save a version or delete one keep `published`, and setting it leaves `updatedAt`
alone. One Publish runs per Design agent at a time. It fails when the turn that read the request ends
short of that (after a 5 second grace), when the agent's session ends, or after 10 minutes.

A task's artifacts are removed when the task is deleted (from the board, in bulk, by an agent's
`kangentic_delete_task`) and when it is sent back to the Backlog. A move to Done removes them only
when Settings > Artifacts > When moved to Done says Delete (`artifacts.onDone`, default Keep). That
removal runs after the move's reap, deletes whatever is on disk for the task rather than what its
index names, empties the archived row's index, and announces the change with `artifactId: null`,
which tells an open view to read the whole task again. An archived task otherwise keeps its
artifacts. A folder under `.kangentic/artifacts/` whose task row is gone is an orphan: an owner's
startup sweep moves it to `.kangentic/set-aside/artifacts/`, where it is deleted after 14 days.
`kangentic_move_task_to_project` refuses a task that has local artifacts, because they stay in this
project's folder under this task's id.

**A save after the task moved on (#1495).** Each version records the column the task was in when it
was saved (`savedInLane` in `artifact.json`). When the Design agent saves a new version, neither a
replace nor a v1, and the task is no longer in the column v1 was saved in, the task's own agent gets
a note through the same path as an edit by another session (`notifyTaskAgentOfEdit`): which version
was saved, the column the task is in now, the owner's notes behind it in an `<owner_note>` block,
and to read it with `kangentic_artifact_read`. A sign-off moves the card on, and the task's agent
planned from the version it read then. A v1 saved before columns were recorded sends nothing, and a
failed note is reported and never fails the save.

## kangentic_artifact_original

Save the app as it is now as a new artifact's Original, the page a design starts from. With
`artifactId`, add the page in the agent's browser to an artifact the agent is already drawing.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `path` | string | No | Absolute path where the agent runs, of a screenshot of the app (`.png`, `.jpg`, `.jpeg`, `.webp` or `.gif`). Omit to save the page in the agent's browser |
| `name` | string | No | A short title for the card, as for `kangentic_artifact_save`. Omit to use the page's title, or the screenshot's file name, when that fits in 40 characters. A longer one is refused and asks for `name`. With `artifactId` it is the board's title |
| `artifactId` | string | No | An artifact of this task. The page in the agent's browser is written into the task's drawing folder as one more board file, and no artifact is made. Takes no `path` |
| `taskId` | string | No | Task id or `#number`. Defaults to the caller's own task |

With no `path` it reads the page open in the caller's own browser
(`src/main/artifacts/local/pane-original.ts`), through `withGuest` at the observe tier, so the page is
not loaded again and the user keeps the pane. For a task's agent that browser is the task's Browser
pane. For a task's Design agent it is a hidden page of its own
([A Design agent's hidden page](browser-panes.md#a-design-agents-hidden-page)), which is closed when
every turn ends, so a read that finds none opens it first (`readOwnPage`): on the screen of
the task's served build its last turn left, else on the served build, else on a page its last turn
left on another site, else on the project's default URL. While the served build is still starting it
opens nothing and says to call the tool again. A capture that opened the page says so in its answer,
since it reads the page as soon as it loads: the agent checks that it did not catch a loading state. A task's agent with no pane open is never opened
one: it is told to call `kangentic_browser_open_pane`. The saved page is a still: scripts are
dropped, styles are inlined, images become data URLs, and a visible embedded frame becomes a box its
size that says its content was not copied. It is the same script a link's Original runs
([What opening a link saves](../artifacts.md#what-opening-a-link-saves)). Its board is as wide as
the page was. With the Agent Browser off, with no page open, or past 25 MB, the tool refuses. An app
with no web page passes `path` instead. A picture the owner pasted is a reference for what they
want, never the Original.

The answer names the Original's folder and a drawing folder, `.kangentic/drawings/<task id>` in the
task's worktree, or in the project folder for a task with none. The agent copies the Original there,
changes the copy and saves it with this `artifactId`. A worktree takes its drawings with it, and the
ones in the project folder go with the task's artifacts. The Original is marked `captured`, so the
Artifacts view never loads its address again over it.

A canvas that redraws two screens needs the second one captured too, and a second call would make
a second artifact. With `artifactId` the same capture is written into the drawing folder as
`<title in lowercase with dashes>.html` (`screen.html` for a title with no letter or digit, `captureBoardInto`), on the host for an SSH project. Nothing is saved, no
artifact is made and no view is told. The answer names the file, the folder, and the `canvas.json`
entry to add (`file`, `title`, and the page's `width`), and the agent then saves the folder with
`kangentic_artifact_save` and that `artifactId`. A file name the folder already holds when the call
reads it is refused and asks for another `name`, so a screen the agent already changed is not
overwritten. The check and the write are two steps, so two calls with one title at the same moment
can still both write. A `path` is refused: a screenshot is a file the agent can copy itself.

## kangentic_artifact_kit

Capture the page in the caller's browser into the project's design kit (#1488): the app's own
stylesheet and markup, as files an agent searches, so a real drawing is built from the app's styles
and never from styles typed by hand. A task's own agent, where the task has a Design agent, reads a
lead that sends the drawing to it instead (`TASK_AGENT_KIT_LEAD`), and a session with no task of its
own reads one that sends it to the task's own agent (`OUTSIDE_KIT_LEAD`). A Design agent has the
tool loaded from the start.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `fragments` | object | No | Parts of the page to keep as files, by name to CSS selector (`{"task-card": "[data-testid=task-card]"}`). Each takes the first element its selector matches. Names are lowercase letters, digits and dashes. At most 20 |
| `taskId` | string | No | Task id or `#number`. Defaults to the caller's own task |
| `project` | string | No | Project selector (name or UUID). Defaults to the URL-path project |

It reads the page the way `kangentic_artifact_original` does, at the observe tier
(`kitFromPane`, `src/main/artifacts/local/pane-original.ts`), opening a Design agent's hidden page
first when it has none and saying so in its answer, and runs the same page script with a
kit's additions (`serializeKitScript`): each selector is matched in the copy before anything is
taken out of it, two picks of one element each get it, and a `data-*` or `aria-*` attribute that no
stylesheet names is dropped, while one a sheet names stays (Tailwind and Radix style on `data-state`
and `aria-selected`). While the page has a sheet of another site, which the script cannot read, every
attribute stays. Main
fetches the same sheets, fonts and pictures an Original fetches, and writes them as files instead of
inlining them (`kitFromPage`, `src/main/artifacts/local/page-serializer.ts`): the page's own sheets
as separate sheets, one rule per line, and each fetched file by the hash of its bytes. The markup gets
a line break inside each tag, before its `>` (`markup-lines.ts`), where HTML reads whitespace as
nothing, so a search returns a tag and never the whole page, and the markup draws exactly as it did.

Before it reads the page, the script waits up to 3 seconds (`LOAD_WAIT_MS`) for `document.fonts.ready`
and every picture still loading that is not lazy, so an icon or a face that was mid-load when the call
came is kept as a file instead of a `data:,` stand-in. A sheet whose element carries
`data-kangentic-harness` (`src/shared/artifacts/harness-marker.ts`) is a test harness's, not the app's:
the script neither reads nor hashes it, and takes the element out of the copied markup. The web demo
marks every sheet it injects (`demo/boot.js`), so the `still=1` sheet that stops every animation never
reaches a kit, and a board built from the kit keeps the app's own motion.

The project keeps one kit per build of the app, in `.kangentic/design-kit/builds/<key>/`
(`src/main/artifacts/local/design-kit.ts`): `styles.css`, `assets/`, `pages/<slug>.html`,
`fragments/<name>.html` and `kit.json`, which records the key, the page's address, when it was
captured, the build (its full commit and whether the worktree had uncommitted changes), each sheet's
sha256 and the page it was first seen on, and each page and fragment. The key of a page Kangentic
serves for the task (the project's `serve` command, `src/main/design-serve/`) is that server's build
key, set once when it started: `<sha7>` for a clean worktree, `<sha7>-<hash8>` for one with changes.
Every screen of one build therefore lands in one kit, dirty or not. A page another task's server
serves is filed under that build, and the answer says it is not this task's branch. A page Kangentic
did not serve is keyed by its origin (`origin-<host>-<port>`), since nothing says which build it came
from, and the answer points to `serve` in kangentic.json.

Within a key a capture only adds: each of the page's own sheets whose hash the kit does not hold yet
is appended to `styles.css`, a sheet two screens share is kept once, and the pages and fragments of
other screens stay. The stylesheet a board links therefore only grows, and a second screen's capture
never restyles a board drawn from the first. The known limit is a rebuild on the same origin with no
serve command: its changed sheets are appended after the old ones, so the newest rules win and the old
ones stay in the file. A capture never touches another key's folder. The six newest kits by capture
time are kept, and an older one is removed on the next capture. The single kit #1488 kept at the
folder's root is removed on the first capture by build, and the answer asks for each screen again. A
file past an artifact's 25 MB limit, the merged stylesheet included, refuses the capture before
anything is written. Captures of one project's kits run one at a time (`withKitLock`), so two tasks
capturing at once never copy half of the other's. A page slug or fragment name that is a Windows
device name (`con`, `nul`) is refused as a fragment name and gets `-page` after it as a page slug.
For an SSH project the kits are on the host, and the host script accepts `.kangentic/design-kit` as a
root.

With no page to capture (a task's agent with no pane open, or a Design agent whose page has no
address to open), the call copies a saved kit as it is instead of refusing
(`chooseKitToCopy`): the kit of the build Kangentic serves for the task now, else the newest kit of a
commit that is the task's HEAD or an ancestor of it (`git merge-base` in the task's worktree), else
the newest kit of any build and then of any origin, with a line that it is not from this task's
branch. The answer says how old the copy is, when and from where it was captured, and which build. A
call while the task's server is still starting is refused with a line to call again once the page
loads. With no kit at all, the refusal names the missing serve command, or asks for the page.

The agent runs in its worktree and cannot read the project folder without asking, so each capture
copies the kit into the task's drawing folder in two parts: `kit/` holds `styles.css` and `assets/`,
which a board links and a saved version keeps, and `kit-markup/` holds the pages and fragments,
which a save leaves out. The copy takes only the pages and fragments `kit.json` names, and replaces
`kit-markup/` whole. An asset is named by its bytes, so one already in `kit/assets/` is not copied
again. `kit/assets/` holds every file the captured pages loaded, a person's picture among them, and a
publish to a page uploads every file of a version. So a save and a picture keep `kit/` only when a
board links its stylesheet, and each of its files only when a board or that stylesheet names it
(`withoutUnusedKit`). A save lists `kit/assets/` and copies the files it keeps from where they are,
never reading them first. Boards sit at the top of the drawing folder, where
`kit/styles.css` and the markup's `kit/assets/` paths resolve. The answer is an index: each file written and its size, the count of
fonts and pictures, what earlier captures kept, the selectors that matched nothing, and a line that
the markup holds the page's real data, so a drawing uses sample text. Once a project has a kit, the Design
agent's brief and every notes message carry one line naming where, when and from which build the
newest kit was captured, and that the tool copies it with or without a page open
(`designKitLineFor`).

## kangentic_artifact_list

List a task's local artifacts: each one's id, name, kind (`page` or `canvas`), its versions with
their sizes and save times, and its Original when there is one. An artifact with only its Original is
listed as what that is: a canvas, a page, or the file's own kind, such as `image` or `pdf`. A
version made from the owner's notes lists them cut to about 80 characters, each relayed one marked
"(from the task's agent)".

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `taskId` | string | No | Defaults to the caller's own task |

## kangentic_artifact_read

Find one version of an artifact: the folder its files are in where the agent runs, and for a
canvas the boards its `canvas.json` lists. An Original copied from a claude.ai Design canvas lists
its boards too, and `kangentic_artifact_picture` takes their places.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `artifactId` | string | Yes | From `kangentic_artifact_list` |
| `version` | number or `"original"` | No | Defaults to the newest version, else the Original |
| `taskId` | string | No | Defaults to the caller's own task |

The agent reads the files from that folder, copies them to change them, and saves the result with
`kangentic_artifact_save`. A note the owner sends from the Artifacts view names the version it was
made on.

Each board with options ends its line with its decision state (#1495): `Board B, open:` and each
option by its own label, the recommended one marked, or `Board A, settled: picked "A1 Tabs"`. The
guide moves a settled board to the end of the canvas and it keeps its letter, so the letter comes
from the code its options' labels start with ("A1", "B2"), and from the board's place only when they
carry none. The task's agent takes the owner's picks from these lines, as the Design column's
Signed off message tells it to, never by reading the drawing. A read of a numbered version then
prints the owner's notes behind it whole, numbered, each relayed one marked "(from the task's
agent)".

## kangentic_artifact_picture

Save a PNG of one board, the way the owner's Copy image grabs one: drawn off screen at the board's
own width (`artifactPicture`, `artifact-still.ts`), with a 16px margin around a cut. It is for an
agent checking its own drawing, and for a PR, an issue or a review that needs a picture of the
design.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `artifactId` | string | One of the two | A saved artifact, from `kangentic_artifact_list` |
| `path` | string | One of the two | A file or folder that is not saved yet, where the agent works: the shapes `kangentic_artifact_save` takes |
| `version` | number or `"original"` | No | With `artifactId`. Defaults to the newest version, else the Original |
| `board` | number | No | A canvas board, counted from 0 in `canvas.json` order. Defaults to 0 |
| `file` | string | No | An `.html` file inside the version or folder, drawn as a board of its own. Not with `board` |
| `width` | number | No | With `file`: the width it is drawn at, 240 to 3840. Defaults to the width `canvas.json` gives the file, else 1280 |
| `selector` | string | No | Cuts the picture to the first element this CSS selector finds on the board |
| `crop` | object | No | `x`, `y`, `width` and `height` in the board's own pixels. Not with `selector` |
| `steps` | array | No | A motion check: steps run in order on the board, each one of `{ "click": selector }`, `{ "wheel": { "deltaY", "deltaX"?, "selector"?, "shiftKey"? } }`, `{ "wait": ms }` and `{ "picture": label }`. `selector` or `crop` cuts every picture |
| `taskId` | string | No | With `artifactId`. Defaults to the caller's own task |

**A motion check (#1508).** A still cannot show a transition, so the design guide has the Design
agent draw a motion decision as a live prototype, and `steps` is how it checks one without a
Browser pane or a server of its own. The steps run in the same hidden still page a picture uses,
one page per call, in the same one-at-a-time queue, and the page is destroyed after
(`runSteps`, `artifact-still.ts`). The board's loops keep playing: `HOLD_LOOPS_SCRIPT` is skipped.
A click is a pointer, mouse and click event at the element's center, and a wheel is a wheel event
that scrolls the nearest box that scrolls unless a listener took it, both dispatched by a script in
the board's own frame (`motion-steps.ts`). Each `picture` step waits for one drawn frame, finds the
selector again and writes one PNG through the captures folder. The answer lists every label with
its file, and shows one strip of all the pictures side by side, built from frames scaled to fit
2000px (`motionStrip`), so six moments cost the agent one image. A step of the wrong shape is
refused by its number before anything is drawn. A selector that is not CSS or finds nothing, or a
board gone after an earlier click, stops the run at that step and names it.

The limits keep one call to a few seconds of the queue a card's picture waits in: 24 steps, a wait
of up to 3000 ms, 8000 ms of waits in all, and 6 pictures. A picture's label is up to 60
characters, and a wheel turn up to 5000 px either way. Time is real time at the still page's own
frame rate. CDP's virtual time (`Emulation.setVirtualTimePolicy`) was the alternative: it would make the
same frame repeat exactly, but CDP marks it experimental, it needs a debugger attached to every
hidden page, and a prototype the owner plays runs in real time anyway, so a picture of it at real
time is what the owner sees. Input dispatched by a script was chosen over CDP's
`Input.dispatchMouseEvent` for the same reason: no debugger. A prototype that checks
`event.isTrusted` will not answer it.

**A picture of what is not saved.** With `path`, main reads the files where the agent runs, as a
save does (the host for an SSH project), and runs a save's checks on them. It serves them from
memory under a one-off address (`withOneOffViewerUrl`, `artifact-actions.ts`), draws the board
(`draftPicture`), and drops the address whether or not the picture drew. Nothing is saved, no
artifact is made and no view hears of it, so a session with no task can call it. The first local
canvas run saved 15 scratch frames as boards only to look at them (#1449).

**One file as a board.** With `file`, the one-off address answers `canvas.json` with a manifest
whose only board is that file, so an HTML file the canvas does not list draws like one it does. A
saved version's own address is untouched. A folder of loose HTML files, with no `canvas.json` and
no `index.html`, is pictured only this way, and a call that names no `file` is answered with the
folder's HTML files.

**Frames that did not load.** A board is sandboxed, so it cannot frame another file of its artifact
or a site: the file's `frame-ancestors` and the board's own policy refuse it, and the frame stays
blank. The still page collects each subframe's failed load (`withArtifactStillPage`), and the reply
names them and says to put the frame's markup in the board itself. `data.failedFrames` lists them.

**The answer shows the picture.** An agent that draws gets the PNG's path and the picture itself
(`shownPicture`, `src/main/artifacts/local/shown-picture.ts`), scaled down when it is large, so the
agent does not spend a second call reading the file. A task's own agent whose Design agent draws gets
the path alone, since it only passes the picture on. Both PNGs, the file's and the scaled one's, are
encoded on the picture thread (`imagePng`), so a picture holds main for the resize and the pixel
copies only. Encodes wait in a line of their own, never behind an HEIC decode. If the thread fails or
takes over 5 s, Chromium encodes the picture on main and the failure is reported
(`artifact_picture_png`), so no picture is lost to the thread.

**Taken as soon as the board is drawn.** The hidden page loads only the board it pictures. Main asks
that board's own frame when its fonts, images and entrance animations are done (`boardDrawn`,
`artifact-still.ts`), and takes the picture then. A board with scripts, frames or videos of its own
cannot say when it is done, so it gets the full 700 ms. An animation that loops for good, a CSS or
Web Animations loop or an SVG's SMIL clock, is held at its start first (`HOLD_LOOPS_SCRIPT`,
`board-frames.ts`), so a picture of a spinner is the same each time; a publish keeps it playing.
Measured on the same 44 artifacts,
all their card pictures went from 38.7 s to about 11 s, and a plain board from about 1 s to 0.15 s.

**One at a time.** Every picture, a card's and the Timeline's included, is drawn in one queue
(`inCaptureOrder`), each in a hidden page of its own. Ten drawn at once made Chromium fail one
with a bare compositor error. A picture that never ends holds the queue for 60 s from when it
started (`CAPTURE_QUEUE_RELEASE_MS`), so a long line still draws one at a time. A capture Chromium
fails is tried up to four more times, after 100, 200, 400 and 800 ms. The first retry always
happens, and after it no new try starts later than 2 s after the first ask
(`CAPTURE_RETRY_WAITS_MS`, `CAPTURE_RETRY_BOUND_MS`). It used to be asked for once more at once, and
both asks could land in one short stall (Sentry DESKTOP-8E). The next picture waits behind the
tries. A motion check's frame taken on a later try is late, so the answer says by how many ms
(`lateMs` in `data.frames`) and that the frames after it are late too. When every try fails the
answer is "The picture could not be drawn this time. Call kangentic_artifact_picture again for this
board.", and the report (`picture_capture`) names Chromium's reason as a fixed word
(`capture_cause`).

The board is a sandboxed frame no page can read, so main asks the frame itself for the element's
box and places it where the frame is drawn. The file goes to the caller's captures folder inside its
working directory, named `artifact-<time>-<random>.png` under the same rolling prune as the
Browser pane's `saveToFile` captures (`browser-capture-file.ts`). For an SSH project it is copied
to the same place on the host, and the answer names the host's path with `location: 'host'`. The
owner's clipboard is never touched. A PDF, audio, a plain file, a page that did not draw, or a
selector that finds nothing is refused with the reason.

## kangentic_artifact_rename

Rename an artifact. Its versions and its place in the card list do not change.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `artifactId` | string | Yes | From `kangentic_artifact_list` |
| `name` | string | Yes | The card's title, up to 40 characters, as `kangentic_artifact_save` holds a new name to |
| `taskId` | string | No | Defaults to the caller's own task |

A rename, and a `kangentic_artifact_save` that passes `name` for an existing artifact, mark the
name as chosen (`nameChosen` in `artifact.json`). A link's copy without that mark is named after
the link's own name on the task, else the page's title, and takes the name again each time the
Artifacts view copies the link's page anew (#1452). A chosen name is never replaced that way. A
record saved before the mark existed has none, so a copy renamed then takes the link's name on its
next new copy.

## kangentic_artifact_delete

Delete what the owner asked for, which cannot be undone. With `version`, that one version; with
`olderThan`, every version before that one, which stays; with neither, the whole artifact and its
Original. The only version of an artifact that has no Original is refused, with the whole delete
named instead, so no empty card is left. It runs the Artifacts view's own delete (`removeArtifactParts`,
`artifact-actions.ts`): the task's lock, the server forgetting what went, and every open view
told. Deleted numbers are never used again.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `artifactId` | string | Yes | From `kangentic_artifact_list` |
| `version` | number | No | The one version to delete. Not with `olderThan` |
| `olderThan` | number | No | Deletes every version before this one. Not with `version` |
| `taskId` | string | No | Defaults to the caller's own task |

## kangentic_artifact_open

Show an artifact, at `version` when one is named, in the task's Artifacts view, for when the owner
asks to see it. Main writes the view onto the task's saved window state and sends the change event
with `shows`. The task's window switches to it now when the owner has the task open, after the
same pause in their typing a first save waits for, or the next time they open it. A view already
open on another artifact moves to this one, which a first save never does. It never opens a window,
raises one, or brings Kangentic forward, since showing a task is the owner's.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `artifactId` | string | Yes | From `kangentic_artifact_list` |
| `version` | number or `"original"` | No | The version to show |
| `taskId` | string | No | Defaults to the caller's own task |

It is refused for a task in To Do or Done, the columns that run no agent, and writes nothing. A To
Do task's window opens on its edit form, and only the owner switches either to the Artifacts view,
from the window's Artifacts button or the card's Artifacts chip, where a link opens in the browser
instead. A first save in a To Do task opens nothing for the same reason, now or on the next open.

## kangentic_artifact_notes

Relay what the owner said about one saved version (the option they picked, or notes on it) to the
task's Design agent (#1495). The task's own agent calls it when the owner answers in its terminal
instead of the Artifacts view. The words go through the Artifacts view's own Send
(`sendArtifactMessage` with kind `notes`, through `relayArtifactNotes` in
`artifact-notes-relay.ts`), so the Design agent gets the same notes message, with the version's
files and the next version to save, and one more line: the owner's words came from the task's
agent. The note waits on the artifact like any other and lands on the next version, where the
Timeline shows "Sent by the task's agent" under it and `promptFrom` in `artifact.json` records
`task_agent` for it. A relayed note is not the owner's typing, so it goes in without the owner's
`origin`.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `artifactId` | string | Yes | From `kangentic_artifact_list` |
| `version` | number | No | The version the owner spoke about. Defaults to the newest |
| `notes` | string | Yes | The owner's words as they wrote them, up to 4,000 characters |
| `taskId` | string | No | Defaults to the caller's own task |
| `forEvaluation` | boolean | No | For evaluation runs only: lets a session outside the task, or another task's agent, relay. Each use is logged |

Who may relay is decided in the design send's order: a Design agent is refused, a project with no
Design agent is refused, a session outside the task is refused without `taskId`, and then it and an
agent naming another task are refused without `forEvaluation`. The relay itself refuses a task in To
Do or Done. When the Design agent is running the answer says the notes arrived. When it has to start,
the answer says so at once and the notes are delivered once it is at its input box, with a failure
then reported (`artifact_notes_relay`). The tool's description names the Design agent only to a
task's own agent and a session outside the task. A Design agent, and any agent where none is set,
read one line saying the tool is not theirs, so the tools they draw with read as before.

## kangentic_design_guide

Keep what the owner said about how designs are presented as a rule in the design guide (#1510), so the
next design follows it without being told again. A rule is worded for presenting any design ("Put the
recommended option first after Current"), even when the note that made it was about one canvas. It is
never worded about one screen or the project ("The sidebar is 240px wide").

The agent judges each note itself and never asks the owner about it. A note about how the canvas is
presented (its order, its size, how much detail it holds, how options compare) makes a rule, even when it
is about that one canvas. A pick, feedback on the app being designed and a request for one design make
none, and when unsure the agent saves nothing. The message that brings the notes says when, and the tool's
description says how a rule is written. Both texts were picked by measurement:
[Design guide rules](design-guide-rules.md).

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `action` | `read` \| `add` \| `replace` \| `drop` | Yes | `read` prints the guide in effect, to any caller. A Command Terminal is never sent the guide, so it reads it here before it changes a rule |
| `rule` | string | For `add` and `replace` | The whole rule, as one paragraph of at most 1,200 characters |
| `target` | string | For `replace` and `drop` | The opening words of the rule to change. They have to match exactly one rule |
| `summary` | string | For every change | What the change says, in at most 60 characters. The owner reads it in a notification |
| `noteId` | string | From a task | The id of the owner's note the change comes from |
| `guideVersion` | string | For every change | The version of the guide the agent compared its change with |

Only the owner's words make a rule, and main checks it (`design-guide-commands.ts`):

| Caller | What it needs |
|--------|---------------|
| A Design agent, or a task's agent where none is set | `noteId` of a note the owner sent on an artifact of that task |
| A Command Terminal | A message the owner typed in the newest turn of its conversation |
| A task's agent beside a Design agent | Refused: the owner sends the note in the Artifacts view |
| A client with no session, a workflow agent | Refused |

A note's id is the first 8 hex digits of a SHA-256 over the artifact's id and the note's text
(`design-note-id.ts`), so nothing new is stored. The message that brings the owner's notes to an agent
names each one's id, on a line of its own after the owner's words. Main looks the id up in the notes the
task's artifacts keep, in `artifact.json` on the machine the project is on. A note the task's agent
relayed (`promptFrom`) has no id in the message and is refused. So is one from a record whose sender list
does not fit its notes, which is marked `promptFromUnknown` when it is read, since a rewrite of the record
would otherwise drop the list and read as the owner.

For a Command Terminal, `design-guide-source.ts` reads the newest turn in the retrieval worker
(`transcript.latestTurnMessages`) and leaves out every text Kangentic typed there. The check proves the
owner spoke in this turn, not that they asked for this rule. The notification and Undo cover the rest. A
conversation that cannot be read is refused.

Two more checks keep the guide right, because nobody approves a rule:

- **A rule is not the note copied.** A rule that shares 90% of its wording with the note (`sharedWording`)
  is refused, and the refusal says to write the lasting preference in it or save nothing. A Command Terminal
  has no note to compare with. An option code or a name left in a rule is not caught here.
- **A change is made from the current guide.** An agent is sent the guide once per conversation, so its copy
  can be old. The guide block and the `read` answer carry a version, the first 8 hex digits of a SHA-256
  over the guide's text (`design-guide-version.ts`), and a change passes it back as `guideVersion`. An older
  or missing version is refused with the current guide and its version, so the agent compares again and
  retries in the same turn. A change that goes in answers with the new version, for the next one.

The owner's changes hold at most 12,000 characters together, and the default's own length does not count.
Past that a call that would add text is refused until rules are merged or dropped. A hand edit in Settings
is not capped. A rule with a blank line in it, one that holds a `<design_guide>` tag, and a change the
guide already says are refused too. Every refusal says how to correct the call.

A change is saved at once. The main window shows "Design guide updated" over the summary, and so does the
task's own window when it is popped out and the change came from a note there. A click on it opens
Settings > Artifacts in the main window, where the change is listed with Undo.

## The design guide

How an agent lays out a canvas is the design guide: the built-in `DEFAULT_DESIGN_GUIDE_RULES`
(`src/shared/artifacts/design-guide.ts`), one paragraph per rule, with the owner's changes on top. It
reaches an agent
inside a `<design_guide>` block that opens by saying it replaces any earlier guide, then names its version
(`designGuideBlock`, `src/main/artifacts/design-guide-block.ts`), three ways:

- **With the first notes or Edit** an agent conversation gets from the Artifacts view.
- **With the first brief the task's own agent sends its Design agent**
  (`kangentic_send_session_message` with `agent: "design"`), ahead of the brief. This repo's own
  Design column works this way (`kangentic.json`): its message has the task's agent brief the
  Design agent, so the agent that draws has the guide before its first drawing.
- **In a column's own message**, when that message holds the `{{design_guide}}` template variable,
  for a board whose own agent draws.

All three are counted in one record, the
[`design_guide_deliveries` table](../../database/session-tables.md#design_guide_deliveries-table),
so a conversation gets the guide once however it arrived. An agent that has the guide keeps the one it has:
a new rule, an edit in Settings and a new default reach new conversations, and an old one after a
compaction or a `/clear`. Sending the whole guide again after each learned rule would cost an agent's
context more than the rule is worth, and the agent that added the rule already knows it.

The owner's changes are stored, never a copy of the guide (`artifacts.designGuideChanges`,
`src/shared/artifacts/design-guide-changes.ts`, #1510). Each one names a default rule by its key, or is a
rule the owner added, with the rule it follows. So every new default applies by itself with the changes
back on top. Where both changed a rule the owner's wording wins, and a change the default has caught up
with drops off the list. An edit of the guide as one text is read back into changes, one per paragraph
that differs. Every write goes through `design-guide-store.ts`, so a rule an agent adds while the Settings
dialog is open survives its Save. 0.73.0 and 0.73.1 stored a full copy, which kept later defaults from its
owner. `legacy-design-guide.ts` turns one into changes once, read against the release it was edited from
(`shipped-design-guides.ts`), and those changes carry no time.

The default guide covers boards with no screen (an architecture diagram, a flow or a data model is
drawn as labeled boxes and arrows, with no kit; options that differ in code are code samples, and
behavior that depends on several conditions is one table), a board of every state for a screen with more
than three that matter, apps with no web page (Current is a screenshot added
with `kangentic_artifact_original` and `path`, the options wireframes beside it), a close-up row at
2x for a change too small to see at fit size (the canvas sheet's `kng-closeups` classes), and settled
decisions: once the owner picks, the next version keeps Current beside the pick, marks it
`"picked": true` in `canvas.json`, and moves the board to the end of the canvas with its letter and
codes unchanged.

Every text Kangentic gives a task's
session passes one point (`recordKangenticTypedInProject`), and a block found there is recorded
(`noteGuideGiven`). The record is made before the text goes in, so a typed text that never went in
takes it back (`TerminalSubmit` reports it through `recordKangenticTypedFailed`): a column's message
or an Edit whose paste failed. The next note then carries the guide again.

The built-in guide names the tools by their real names, and
`tests/unit/agent-text-tool-names.test.ts` fails on a `kangentic_*` name in the guide, the Design
agent's prompt, the server instructions or a `kangentic.json` message that no tool is registered
under.

It draws every board at one of two fidelities (#1488). A board whose options all sit on the same
screen with the same parts is about how the screen looks and works, and is drawn real: captured
with `kangentic_artifact_kit`, built from the kit's markup, with no style typed by hand. A board
whose options differ in which screens, boards, steps or places exist is about shape, and is drawn as
a wireframe and marked `"fidelity": "wireframe"`. When unsure, the board is drawn real. A screen that
cannot be captured is a wireframe, and an app with no web page is captured as a screenshot. The
framing comes from `kangentic-canvas.css`. Text in a drawing is sample text, never data read off a
captured page. The design canvas on #1307 measured why: a medium-fidelity canvas with typed colors
and stand-in icons cost about what a real one did and was worth less.

It asks for a canvas built in passes. The first save is a sketch made after one look at the
screen: every board's headings, wells and options as plain boxes. The long reading comes after it,
then a save after each pass that changes what the owner sees. Each pass builds on the files the last one saved. Saves in one turn replace that turn's
version, so the owner watches one version improve. The first local canvas run (#1447) saved first
after 19 minutes and took 26 pictures, which is what the paragraph answers.

Its review paragraph (#1508) asks for a check with `kangentic_artifact_picture` at the end of every
version, v1 and each revision, where it used to ask for one on the last pass: each option's changed
area at full size beside Current and its other states, one line naming the difference from Current,
and on a revision, the asked-for change on every board it touches. A version that went to the owner
with a change too small to see is what moved it from once to every version, and why the close-up
row became required for such a change. Two motion paragraphs follow: a decision about motion or a
change between states is drawn as a live prototype, and a prototype's options are a toggle group
whose every button looks like one, picked or not, with `aria-pressed`. The agent checks one with
`steps`, never in a Browser pane.

The same brief, measured again on 2026-12-14 with the paragraph in place and the task's Design agent
drawing (Opus 5.5, one run at each effort, times counted from the card entering the Design column):

| | #1447, the task's agent drew, high | Design agent, high | Design agent, medium |
|---|---|---|---|
| Brief sent by the task's agent | none | 41 s | 40 s |
| Design agent at its input box | none | 3.3 s after the send | 3.3 s after the send |
| First save | 19 min | 1.3 min | 5.5 min |
| Last save | not recorded | 15.2 min | 6.4 min |
| Turn end | 25 min | 15.6 min | 6.5 min |
| Tool calls, both agents | 252 | 104 | 61 |
| Picture calls | 26 | 8 | 5 |
| Saves | 7 | 7 | 4 |
| Context at the end, drawing agent | 305k tokens | 363k tokens | 241k tokens |
| Cost, both agents | $16.56 | $11.16 | $4.34 |
| Designs the task's agent drew | all of it | none | none |

No picture call failed in either run, and both checked unsaved boards by `path`. At high effort the
first save was the plain-box pass the guide asks for. At medium the agent drew for five minutes
before its first save. Both canvases have four boards. The high run drew each window at full
width with Current and three options per decision. The medium run drew its windows narrower, gave
one decision a fourth option, and left one board unchecked after its last change. One run at each
effort is an indication, not a ranking. High was the default from these two until the speed measurement below.

**Measured again for speed (2026-12-16).** Three prompts went to three fresh tasks at each
level, all on Opus 5.5: draw a one-decision canvas, change a button from a note, and add a second
option to a board. Times are the means of three runs, from the send to the end of the turn:

| | Before, medium | Now, low | Now, medium | Now, high |
|---|---|---|---|---|
| First sketch of a canvas | 57 s | 54 s | 42 s | 43 s |
| Canvas finished | 142 s | 129 s | 149 s | 178 s |
| Small note | 16.5 s | 15.0 s | 12.7 s | 23.0 s |
| Second option | 30.5 s | 25.0 s | 27.6 s | 32.0 s |

Runs vary a lot: the three finished canvases at medium took 115, 120 and 210 s. "Now" is three
changes together. The tools a Design agent draws with were loaded from the start (`anthropic/alwaysLoad`,
today save, kit, read and picture), a message
names the drawing folder and the board files and asks for the copy, the edits and the save in one
response (`AgentAdapter.runsCallsInOrder`), and the guide asks for the sketch first. The finished
canvases at the three levels were not visibly different, and medium sketches as soon as high,
finishes sooner and answers a note in about half the time. A four-board brief at medium was
sketched in 32 s and finished in 3 min 44 s, each screen at full width.

Medium became the default on these numbers. After using it, the owner judged that Opus at high
is the better Design agent and worth the wait, so high is the default again
(`AgentAdapter.designEffort` on the Claude adapter). `artifacts.designAgent.effort` still sets
any other level, and a user who set one keeps it.

Each Design agent session's cost is now kept in the
[`design_agent_usage` table](../../database/session-tables.md#design_agent_usage-table) and in
`usage_history`. The task's cost includes it, split out on the Usage tab's Agents card, the header
strip's Cost tip and `kangentic_get_task_stats`, and the Usage page counts it with a Designers
card of its own (#1453).
