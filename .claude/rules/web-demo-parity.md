---
paths:
  - src/shared/types.ts
  - src/preload/**
  - tests/ui/mock-electron-api.js
  - demo/**
  - tests/captures/**
  - tests/demo/**
  - scripts/lib/demo-*.mjs
  - scripts/lib/font-cmap.mjs
  - scripts/cut-demo-fonts.mjs
  - .github/workflows/demo-poster-gate.yml
---

# Rule: the web build is the real renderer, kept at parity by machinery, not by hand

`npm run build:demo` builds the desktop renderer for a plain browser (`dist/demo/`), where the
site and the docs embed it to show the actual app rather than a screenshot or a recreation. It is
the same `src/renderer` bundle the Electron build ships, running against the in-browser mock of
the bridge (`tests/ui/mock-electron-api.js`) and seeded with the sample install
(`tests/captures/helpers/demo-dataset.ts`). Parity with the desktop app is therefore a property of
three things staying in step, and each is enforced rather than remembered.

## The rule

- **Every method on `ElectronAPI` has a mock implementation.** A bridge method the mock lacks is
  a silent runtime failure in the web build. Add the mock method in the same change that adds the
  interface member. An OPTIONAL member (`foo?:`) is exempt from the parity test by construction,
  so the skip list is pinned: adding one is a decision, not a side effect. That list grew silently
  once, which is how the message trail reached the demo with no mock data behind it.
- **Demo behaviour lives outside `src/renderer`.** The URL contract, the config overrides, the
  still and embed styles, and the scene applier are `demo/boot.js` and the scene registry
  (`tests/captures/scenes.ts`); the fixed-size host a direct visit lands on is `demo/stage.html`.
  Renderer code never reads `location`, never checks a demo flag,
  and never branches on being embedded. The renderer's concessions are `data-testid`s the demo
  targets by selector: the window-controls cluster it hides, the `<testId>-confirm` and
  `<testId>-cancel` buttons ConfirmDialog derives, which a scene clicks because their labels
  change with the language, and DiffViewer's `data-diff-state`, which says when a diff has
  finished laying out and which the Changes scenes' `ready` waits on. The in-place language
  switch (`demo/language.ts`) is demo behaviour too: boot.js wraps
  `language.setLanguageAndRestart`, and the renderer is not told.
- **A visitor's browser extensions stay out of the frame, and `demo/boot.js` keeps them out.**
  Every text field carries each vendor's documented opt-out. A sweep hides what an isolated world
  adds: a hyphenated tag the page never defined, or an element under `<html>` or `<body>` that the
  page's own `createElement` never made. The frame and the Browser pane's guest both get it. Our
  own shots are clean because every capture and test launch is Playwright's bundled Chromium with
  its default `--disable-extensions`, and no launch takes that back (`demo/README.md`, Browser
  extensions).
- **A poster and its live frame are one frame, and the demo ships what that takes.**
  kangentic.com shows a poster until the frame reports ready and lifts it, so the two must
  match in face, metrics, wrapping and layout on every OS (kangentic.com #137). The frame draws
  only in faces the build ships (`scripts/lib/demo-fonts.mjs`): Roboto for `--font-sans`,
  Inconsolata for xterm and `--font-mono` at line height 1.17 (a 6 by 14 cell, the grid the
  sessions were recorded at), and a cut of Noto faces for the symbols and native names neither
  covers (`demo/fonts/`, cut by `scripts/cut-demo-fonts.mjs`). They are demo-only family
  names, never `local()`, with `font-synthesis: none`. This is a deliberate exception to "the
  web build is the real renderer": a Windows visitor sees Roboto in the demo and Segoe UI in the
  installed app. The line height reaches xterm through `config.terminal.lineHeight`, an
  ordinary optional setting the renderer honors, not a demo flag. `demo/boot.js` reports ready
  only once the faces are in, and a face that fails is the error card. Every terminal is held at
  the nominal cell at every pixel ratio (the seed's `applyTerminalCellScale`), and every working
  session's clock is held at its opening moment until ready (`__demoBoot.onReady`), so a `loop=1`
  frame starts on the still's frame. The frame keeps its own wall clock too: it opens at a fixed
  instant on every visit and formats dates, times and numbers in UTC and en-US, so a time on a
  poster is the time the live frame shows in every visitor's zone and locale. A scene whose
  subject lays out after it mounts reports ready only once that is done (the Changes scenes wait
  for DiffViewer's generic `data-diff-state="laid-out"`). The posters are shot in the full
  Chromium build with its scrollbars, once the frame stops changing, and the poster gate holds
  every frame to its poster on Windows, macOS and Linux (`demo/README.md`, Fonts and The poster
  gate).
- **A scene is data, and so is how it moves.** Config overrides, task-row patches, session
  activity, `__mock*` seeds, at most a short list of boot steps (a click, a typed query, or a held
  hotkey, each a state with no timing), and how it moves under `loop=1`: a `choreography` (steps
  from a closed vocabulary, the pointer's `hover`, `click`, `dblclick`, `contextmenu`, `drag` and `drop`, the
  keyboard's `type`, an arrow `key` and a held `hotkeyDown`/`hotkeyUp`, a select's `choose`, a `scroll`, one
  `pose`, and one `cut`, with pacing as a number on a step and every effect a step depends on a selector waited
  for; never Escape, never Enter, and never a write a visitor would have to undo, so a dialog's
  Cancel and a draft's revert end a cycle where Save and a promote would not. The one Enter that
  is not a send is an `addNote`, pressed only in a focused Artifacts view mark note field
  (`ADD_NOTE_FIELD`, `demo/add-note.ts`): it puts the note on the unsent list and sends nothing,
  and the cut's click on the note's remove button takes it back. A step points at a selector, a
  point as fractions of the frame, or a point in an element's own pixels on a same-origin frame's
  page, which lands on the same part of an Artifacts board at every frame size. Three presses start
  a recorded agent turn rather than a write: a Browser pane Send, an Artifacts view Send whose
  notes format to the block its recording pasted, and a `send`, the request a
  workflow agent's recording was answering, typed into its terminal and sent with Enter. The seed
  plays the recording's echo key by key and its turn only for that exact text, and takes either
  back as the cut's reset starts, the one thing the seed does on the cut's phase), a
  `timeline` (what main does at a moment on a session's replay clock), or a `motion` sentence saying
  why it moves without either. A cycle shows what a person does next on that screen: looking
  around comes back to rest by itself, and an edit that is the scene's point plays forward and ends
  on a `cut`, whose steps put it back at once behind an opaque veil with no pointer drawn, so a
  visitor never watches an edit undone. No code travels through a scene, and none of the three rides a
  `state=` URL. The page plays a choreography as a visitor's mouse would
  (`demo/choreography.ts`): the events a browser makes, never a renderer hook, with `:hover`
  mirrored under an attribute and the pointer drawn by `demo/`. A point over a same-origin frame
  (the Artifacts viewer page the webview stand-in loads) is hit-tested inside it, as a browser
  does, and its events are built from that frame's window at its own coordinates; a sandboxed
  board inside the viewer is never reached. Every cycle starts and ends on the
  poster's state; a held gesture (a card mid-drag, a menu open) is the `pose`, which a still plays
  up to, unpaced and with no timer, so `still=1` stays deterministic and the capture rig plays
  nothing itself. A visitor's own input stops it, a visitor who prefers reduced motion gets the
  rest held, and a cycle starts only while the frame is on screen.
- **A timeline is what main does, never a show.** Its action changes the mock's state the way
  main's handler would and sends the push main sends for it (an agent's `kangentic_move_task`
  landing is a move with origin `agent` and `TASK_UPDATED_BY_AGENT`; a workflow step or an engine
  start is a move with origin `workflow`, checked against `src/shared/workflows/workflow-route.ts`; a
  workflow agent's `kangentic_save_workflow` landing is a `plan`, the draft main's savePlan stores,
  read back from the plan file the recording saved), on the recording's own
  clock (`at: 'end'`, where the capture cut it), and `loop=1` undoes it as the session starts over.
  A `plan` rides the agent of a workflow the scene makes (`workflowAgent`), and the scene's cut
  takes it back by deleting that workflow, as a visitor would.
  A counter the app does not draw, a transcript nobody recorded, or a push main never sends is not
  a timeline.
- **A surface Electron alone provides is mocked as a surface, never faked as content.** The
  `<webview>` tag has an iframe standing in for it (`demo/webview-shim.js`), loading a bundled
  page at the project's dev URL whose data is the project's own and nothing invented. Its
  `executeJavaScript` runs the renderer's own guest scripts in that page, as Electron runs them in
  the guest's main world, so the annotation layer and Inspect draw for real, and `demo/boot.js`
  counts what the guest's own `createElement` makes as the page's. The Artifacts view's
  `<webview>` loads the real viewer page (`src/artifact-viewer/`), which the build emits beside a
  canvas an agent saved in a recording (`fixtures/demo/artifacts/`, read back by
  `scripts/lib/demo-mcp-capture.mjs` from the save it made against a `/preview`, never written by
  hand). Its times are moved to one minute before the frame's clock as it is read back. Each board
  gets the height reporter the loopback server injects and the demo's own faces baked in, as the
  frame draws only in those, and nothing else of the agent's markup changes (an off-origin font
  link is dropped, and `demo-artifact-seeded.test.ts` fails a recording that has one). The
  shim copies the viewer's `data-viewer-state` onto its iframe as `data-demo-viewer-state`, which
  a scene's `ready` reads from the top document. A guest page's
  presentation, the layout and the styling, is the one authored part: the scaffold's
  `src/App.tsx` renders a bare heading and list, and rebuilding it would invalidate the
  recordings that edit that file (`demo/README.md`, Browser guest). The microphone is a silent
  stream so dictation's real pipeline runs, and no transcript is authored. What the engine "hears"
  is one recorded utterance: `scripts/record-dictation-demo.mjs` runs the dictation worker's own
  engine code, on the models the Dictation tab names, over a synthesized clip, and the seed replays
  its partials and its refined final on the recording's clock. The Dictation tab's model list is
  main's own `buildDictationInfo` over a seeded machine. Git history is a real repository built
  from a commit plan and read with git. The line is the same one the terminal rule draws: mock the bridge, record or
  derive the content, and where content cannot be honest, show the surface without it. Every entry carries the three fields that leave this repo: `alt`, the
  reader-facing text a docs figure carries; `ready`, the selector the frame is built at; and an
  optional `focus`, the element whose rect the ready message reports (a selector list names
  several, and the rect is the box around all of them). The registry has two
  consumers by construction (`demo/boot.js` at `view=`, the rig at
  `tests/captures/features/scenes.capture.ts` against the BUILT demo) and the rig keeps no
  applier of its own, so the two cannot describe one state two ways.
- **The site learns the list from the build, never from a copy.** The build emits `scenes.json`
  unhashed beside `index.html`, generated from `SCENES`: name, reach, alt, description, and the
  app version. A vendored or packaged copy can lag what is deployed; a URL cannot. The poster set
  the site's figures fall back to (`demo/posters.mjs`) is shot by the rig from that same build and
  deployed with it. The deploy writes the set's address, hash and `revision` into `scenes.json`, and
  its `manifest.json` carries that same `version`, so the site can refuse a set that is not the demo's. It
  also carries each poster's `focus` rect, measured through `boot.js`'s own
  `__demoBoot.focusRectOf`, so a poster crop and the live frame's ready message are one measure.
- **The sample install is one dataset.** The marketing captures and the web build both seed
  `demo-dataset.ts`; terminal content comes from recordings in `tests/captures/fixtures/demo/`
  made by `scripts/capture-agent-scrollback.js` and sanitized at record time. There is no
  hand-authored terminal content, and the build refuses to seed a session without a recording.
  A card only one figure needs is a scene-only row (`DEMO_SCENE_TASKS`, named by a scene's
  `rows`), for the reason the workflow seeds are scene data: a new card changes every figure
  already placed. Its session is recorded like any other, and the build refuses one without a
  recording too. Its recorded sessions ship as the row's own script, not in the eager seed, and
  `demo/boot.js` writes that script into the page, parser-inserted ahead of the seed, only on a
  frame whose scene names the row. A project only one scene needs is a scene-only project
  (`DEMO_SCENE_PROJECTS`): the first row a scene names on it brings it in, opens the frame on it,
  and seeds the host it lives on. A session on a Linux host is recorded on Linux
  (`capture-agent-scrollback.js --wsl`, the distro named at run time), so its terminal is a host
  session's, never a Windows recording relabelled.
- **What an agent's `kangentic_*` call prints is real.** A recording whose agent calls
  Kangentic's own MCP tools (a manifest entry marked `mcp`) runs against a `/preview` the capture
  seeds with the board the scene paints, through the desktop's launch shape: an `--mcp-config`
  and a settings file whose one rule allows `mcp__kangentic`. Never the dogfooding app, whose
  server answers from the recording machine's real projects, and never a hand-written result.
- **What a visitor can start is recorded too.** The transition engine is not in a browser, so a
  drag into an auto-spawn column and a new Command Terminal replay boots the matrix records from
  the dataset (one per task and permission mode, one per project), announced through the same
  pushes main sends. Never fake a spawn with generated bytes or a hand-written transcript. A
  Browser pane Send is the same: the matrix resumes the session's conversation and pastes the
  payload main's `buildPromptPayload` writes, the way the paste engine delivers it, and the seed
  plays that recording only for the note it was recorded with, from the frame the session rests
  on. That frame ships as its own script, which `demo/boot.js` writes into the page, as it writes
  a scene-only row's, only on a frame whose scene shows the session finished. The screenshot the
  agent reads is the guest page the matrix rendered; the shim's capture is a blank image the mock
  keeps nothing of. An Artifacts view Send is the same. A scene names one recorded artifact send,
  and its session rests on the frame before the paste. Send plays it only when main's own
  `checkedNotes` and `formatNote` turn the visitor's notes into the block it pasted
  (`demo/artifact-send.ts`). It adds the version the reply saved where the capture cut it, and
  refuses any other notes with the reason, never the mock's "held" answer. The pick a Select click
  or box makes is main's own `pickScript` and `isPicked`, run over a same-origin copy of the board.
  Copy image writes main's own picture of the board, recorded by the stills pass, never a blank
  image, and says so when the demo has none or the browser refuses the clipboard.
- **A session's clock is the recording's, and it runs whether or not a terminal is open.** A
  session the board shows as working opens its recording a fixed span before the end and plays
  that span out; when a recording that ran to the agent's own end reaches it, the session flips to
  needs-you, as main's activity engine does when a turn completes. The card, the sidebar count and
  the Monitor therefore change at the moment a window would show the answer land, not when the
  visitor happens to open one. A still frame paints that same opening moment, so a capture and the
  live frame start from the same place.
- **A card's own text is recorded too, and a mock that answers with nothing is not parity.** Card
  Preview defaults to `agent-latest-message`, so a card prints the agent's newest message rather
  than the description. That prose is in the agent's transcript, never in the terminal bytes. Each
  recording carries a `messageTrail`, derived by importing main's own parsers and
  `assistantMessagePreviews`, on the recording's own clock. It is seeded before the renderer
  mounts, and the rest is scheduled from there.
  Unlike the timelines this cannot be recomputed from a recording, so the
  lines are committed and the guard asserts presence. A trail that is legitimately empty (no
  transcript parser for that agent, a transient Command Terminal, a capture whose prose was all
  thinking blocks) is enumerated with its reason rather than left to read as a gap. This is the
  shape to watch for on every new data-backed card surface: the bridge method existing and
  returning nothing passes every structural check while the feature is invisible.
- **What the Monitor shows moving is recorded too.** A card's output peek changes as the agent
  works, so each recording carries the timeline of those changes (`peekTimeline`), derived from
  its own stream by one shared module and sampled to a readable cadence with no random number in
  it, because the built files are content-hashed. A frame showing only the Monitor still fetches
  no recording. `loop=1` restarts a finished session on its own clock and repaints a mounted
  terminal from the opening frame rather than re-feeding its history; it is off by default, and
  a still frame arms no timer at all.
- **A terminal fills its pane, plays its recording's bytes only on the recording's grid, and is
  never left dead or finished.** A recording's bytes address rows for their own grid, which no
  page can promise: the board's bottom panel is about 14 rows against a session's 37, and a grid moves
  with the host's frame size and the visitor's display scale. Bytes go only to a terminal on the
  recording's grid. Every other grid plays the recording through the page's own emulator
  (`demo/replay-emulator.ts`): the bytes written into a terminal at the RECORDED grid on the
  session's clock, and the visitor's terminal repainted from it as PHYSICAL rows with an absolute
  cursor (`scripts/lib/demo-frame-serializer.js`), with the rows above the screen a taller grid
  shows. A repaint builds on the last one (rows scrolled into the terminal's own scrollback, the
  screen redrawn in place), so a visitor scrolled up through the history stays there. The
  terminal is never letterboxed, since that empty band was on nearly every surface at some scale.
  A pane at least the recording's width, or a column or two short (`NEAR_MISS_COLUMNS`), keeps the
  configured type at its own grid; one further short is HELD at a smaller type
  (`SessionResizeResult.held`, `useTerminal`'s `conformToHeldGrid`) at the grid the WHOLE pane
  takes there (`displayFor`), predicted from the conform's rule, which lands on the largest size
  that fits; below `HOLD_MIN_SCALE` it keeps the configured type and is cut. Rows never set the
  type. The applier fits each row to the grid: cut at the edge, never wrapped; a row ending in a
  vertical border or scrollbar keeps that glyph at the edge; on a WIDER grid, what the CLI drew to
  its own edge (a border or scrollbar, a background band, a rule, a panel's padding, right-aligned
  text after a wide gap) is drawn to the new one, and only from rows that reached the recorded
  edge or its padding; text the CLI filled the width with (a row to the edge itself, a line cut
  with an ellipsis, code after an indentation gap) stays as recorded; a vertical bar is never
  extended sideways and a one-cell gap never grown; a TALLER
  alternate screen grows its rows above its footer. A grid mismatch is also not an ending: main
  routes a geometry-changed session to its parsed frame on the desktop and the agent goes on
  working, so a working session here keeps its clock, its card and its Monitor peeks, and the
  emulator plays on that clock from a spawn's start and through a resize. Never conflate "cannot
  replay these bytes" with "the agent finished", never answer a grid mismatch with a second
  recording at that grid (the grid is not stable enough to record against), and never hand the
  serialize addon's joined rows to a terminal of another width. A tiled LAYOUT is a surface, not
  a mismatch: the matrix records a session at the tiled width too when the manifest names a
  `tiled` sibling, at the grid `node demo/measure.mjs --geometry` measures for that surface at the
  launch the manifest's `geometry` names, and the seed shows whichever of the two the window's
  pane shows better (`layoutFor`). The sibling is a second run of the prompt, so it supplies the
  terminal's bytes only; the session's clock, trail, diff, and peeks stay the single recording's.
  A still a tiled window paints is the sibling's own open frame, cut by the backfill at the moment
  the single's clock opens the session, with the rows above its screen.
- **A floating terminal window that is the subject of its scene is sized to its recording, not
  given a fixed fraction.** The cell's width depends on the display (xterm floors it to device
  pixels) and on the font the visitor has, so no fraction of the frame fits every visitor, and a
  pane of any other width shows the recording widened or scaled rather than as recorded. The scene marks
  the window `fitToRecording` with its session, and the seed sets its width before the renderer
  mounts from the cell and the scrollbar gutter measured the way the renderer measures them. A
  marker naming a session with no recording is a console error, never a quiet fallback.
- **The conversation viewer shows a recorded transcript, or the mock's empty answer, never a
  written one.** A session the manifest marks `transcript` carries the agent's own transcript
  beside its recording (`transcripts/<file>`, main's parsers over the history file the agent
  wrote, sanitized whole, committed because the source lives on the recording machine), and the
  seed serves it through `transcripts.get` when a viewer opens. Every other session falls through
  to the mock's empty response, which is what the desktop shows once a history file is gone.
- **The Knowledge Graph is main's pipeline over the recordings, never placed by hand.** A preview
  indexes, embeds, lays out and names the sample install's recorded conversations, and the
  snapshots are committed (`graph/knowledge-graph.json`). The web build emits them as their own
  file, and the seed fetches it and joins each node's title, cost and times from the dataset's rows
  when a frame first opens the graph. An archived task's Completed Tasks row is its own recorded
  run (`archived/runs.json`). A scene whose subject keeps moving after `ready` names what to wait
  on in `settle`, and the rig refuses a poster of the no-GPU card.
- **One completed task report is partly authored, and says which parts.** The completed task view
  needs a route, several runs, a ledger, calls and commits that no single recorded run holds. The
  `completed-task` scenes seed one whole report (`tests/captures/helpers/demo-task-report.ts`,
  `__mockTaskReports`), assembled by main's `assembleTaskReport`. Its header strip is the row's own
  summary, its runs, tokens and files are that task's recorded run cut at its transcript's own
  phases, and the columns, the second conversation, the time between runs, the moves, the commits,
  the calls and the summary's wording are authored and named as authored. It is a scene seed, never the dataset, and it is the
  only authored report: any other archived task's window shows what the mock derives from its run.
  Its commits being authored, git holds neither, so the view's Changes tab is seeded with main's
  answer for that (`__mockTaskChanges`, not in this clone), derived from the history fixture so a
  commit plan that later carries them fails the build instead of showing a diff nobody committed.
- **Look at a scene playing before its PR merges**, with `/preview-demo <scene>`. A still cannot show
  its motion.
- **A demo change can ship between releases, and only through `/demo-workflow`.** The one exception is
  `/release` repairing its own demo as r1 when the first deploy failed. It goes out from
  `demo/<version>`, the release tag plus demo commits that already landed on `main`, with its own
  posters and the owner's yes. `main` is never deployed (`demo/README.md`, Shipping a demo change
  between releases).
- **The `demo` Playwright tier stays green**, and it runs on the exact bytes that get deployed.

## Enforcement (self-maintaining)

- **Test (mechanical, CI):** `tests/unit/mock-electron-api-parity.test.ts` parses the
  `ElectronAPI` interface with the TypeScript compiler API, evaluates the mock in a `node:vm`
  context, and fails on any declared method the mock does not implement. Runs via
  `npm run test:unit`.
- **Test (mechanical, CI):** `tests/unit/demo-fixtures-sanitized.test.ts` scans every recording
  and the dataset modules for a home directory, a user name, an email address, a temp path, or a
  client name. Runs via `npm run test:unit`.
- **Test (mechanical, CI):** `tests/unit/demo-message-trail-seeded.test.ts` fails when a recording
  carries no `messageTrail` key, when one is empty without a named reason, when a named reason has
  gone stale, when a line sits outside its recording's span, and when the applier or the loader
  stops reading them. It is the answer to the parity test passing on a mock that answers with
  nothing. Runs via `npm run test:unit`.
- **Test (mechanical, CI):** `tests/unit/demo-artifact-seeded.test.ts` fails when a recorded
  artifact is missing a version's folder, its `canvas.json` or a board that lists, belongs to no
  scene-only row or is not on that row's card index, is seeded by no scene or seeded as anything
  but the recording or the recording as of one of its versions (`artifactAsOfVersion`), was saved after the frame's clock or more than a day before it, declares an
  animation, a transition or anything off its origin, or when the build's bake changes more of a
  board than the faces and the height reporter. `demo-fixtures-sanitized.test.ts` reads the
  artifact's text files with the recordings. Runs via `npm run test:unit`.
- **Test (mechanical, CI):** `tests/unit/demo-dictation-info.test.ts` fails when the sample
  install's `dictation.getInfo` answer stops resolving a live and a refinement model, stops offering
  either in its dropdown's list, or stops reporting both as cached. It is the same guard as the
  message trail's, for the Dictation tab: the mock's own answer lists no models, so every structural
  check passed while both model rows read None. Runs via `npm run test:unit`.
- **Test (mechanical, CI):** `tests/unit/demo-dictation-recording-seeded.test.ts` fails when the
  dictation recording is missing, has no partials or no final, streams out of order or after the
  mic closed, was recorded on other models than the Dictation tab names, commits a final that names
  no Dictation setting, or stops reaching the seed (which then answered `stop` with nothing). Runs
  via `npm run test:unit`.
- **Test (mechanical, CI):** `tests/unit/demo-renderer-storage.test.ts` fails on a renderer
  `localStorage` key that does not start with `kng-`, or one it cannot resolve, and when
  `demo/boot.js` stops removing that prefix before the renderer mounts. Every frame shares one
  origin, so a key one frame wrote was read by the next (`artifacts-canvas` failed every other
  boot on its stored canvas tool). Runs via `npm run test:unit`. In the demo tier
  (`npm run test:demo`), `static-demo.spec.ts` boots each Artifacts scene that stores a canvas tool
  twice in one browser.
- **Test (mechanical, CI):** `tests/unit/demo-browser-send-seeded.test.ts` fails when a browser
  send the manifest lists is missing or not whole (no paste, Enter sooner than the paste engine
  sends it, a reply cut short, another grid than the tiled pane's, no trail), when the frame it
  rests on is missing or already carries the payload, when the `browser` scene types another note
  or leaves the session working, when the seed stops playing it or stops taking it back at the
  cut, and when the frame it rests on moves back into the seed every frame loads. `tests/unit/capture-agent-scrollback-args.test.ts` holds the capture's paste packet equal to
  the paste engine's. Runs via `npm run test:unit`.
- **Test (mechanical, CI):** `tests/unit/demo-artifact-send-seeded.test.ts` fails when an
  artifact send the manifest lists is missing or not whole (no paste, a paste that is not main's
  note block for its version, Enter before the paste, a question answered before it, a reply not
  cut on its save or a cut that matches nothing the reply printed, no trail), when a saved
  version's Prompt is not the note its send pasted, it is not one recorded reply after the version
  before it, or a note is left pending, and when a version has no still or `artifacts-timeline` seeds anything
  but the whole recording. It also fails when a board of a version has no picture for Copy image,
  when the send a scene plays is not indexed or does not rest on the frame before its paste, and
  when the Send input the recording keeps does not match its own paste through
  `sendsRecordedNotes`, or a changed note does. Runs via `npm run test:unit`.
  `static-demo.spec.ts` holds `artifacts-canvas` to a box on the search field and status chips at
  1280, 1600, 2000 and 2560 wide, a Select click that marks the element under it, a Send that
  lands v2, another note refused with its notes kept, and Copy writing the board's picture.
- **Test (mechanical, CI):** `tests/unit/demo-workflow-request-seeded.test.ts` fails when the
  workflow agent recording `workflow-create` types to carries no request, or one other than the
  scene's `send`, sent sooner than its keys could be typed, with output still arriving as the first
  key goes in, cut short of the agent's own end, or at another grid than the agent pane's, and when
  the seed stops taking the typed keys, stops forgetting the replay at the cut, or the web build
  stops indexing the request. Runs via `npm run test:unit`.
- **Test (mechanical, CI):** `tests/unit/demo-transcript-seeded.test.ts` fails when the session
  the `conversation` scene opens has no transcript file, when the file is not a whole conversation
  in the parser's shape, when its entries are not the run the card's trail came from (the trail's
  uuids are transcript uuids), when a marked manifest entry has no file or a file no mark, and when
  the build or the seed stops reading them. Runs via `npm run test:unit`.
- **Test (mechanical, CI):** `tests/unit/demo-knowledge-graph-seeded.test.ts` fails when the
  Knowledge Graph fixture lacks a project, draws a conversation the sample install does not record,
  leaves a recorded one neither drawn nor named with a reason, points an edge, neighbour or region
  out of range, leaves a region unnamed, or counts task records or commits other than the dataset's
  rows and the History pane's; `tests/unit/demo-archived-summaries.test.ts` holds each Completed
  Tasks row to its task's recorded run, and the completed-task scenes' report to main's assembly of
  its rows and to that run (runs that add back to the row, runs and a ledger whose tokens add up to
  the run's, as many changed files as the run changed), and
  `tests/unit/archived-run-metrics.test.ts` replays a real
  headless result and a real advisor turn through the recorder's readers. Run via `npm run test:unit`.
- **Test (mechanical, CI):** `tests/unit/demo-launches-no-extensions.test.ts` fails on a launch
  under `demo/`, `tests/captures/`, `tests/demo/` or `scripts/` that lets an extension into a
  shot: a persistent context, a `channel` other than the bundled `chromium`, a `--load-extension`,
  or an `ignoreDefaultArgs` that is `true` or names `--disable-extensions`. It also reads that
  switch out of the installed `playwright-core`. Runs via `npm run test:unit`.
- **Test (mechanical, CI):** `tests/unit/demo-guest-pages.test.ts` reads every `guest_page`
  `DEMO_PROJECTS` names and fails when the file is missing, references anything off-origin, reads
  `prefers-color-scheme`, or declares an animation or transition. Runs via `npm run test:unit`.
- **Test (mechanical, CI):** `tests/unit/demo-frame-format.test.ts` fails when any recording's
  final frame, open frame, or timeline frame is not physical rows with a cursor suffix, or holds a
  row wider than the recording's columns (the "run the backfill" backstop);
  `tests/unit/demo-frame-serializer.test.ts` round-trips the serializer, including the two
  recordings from task #673, and `tests/unit/demo-frame-fit.test.ts` runs the applier lifted out
  of the GENERATED seed over those recordings at the grids that broke (no spill, no stripe, the
  cursor on its row, Copilot's scrollbar one unbroken line at 153 columns), runs EVERY recording
  1, 9 and 64 columns wider and holds it to drawing at the new last column whatever it drew at its
  own (border, scrollbar, rule, background), and grows a taller Copilot frame above its footer;
  `tests/unit/demo-cell-widths.test.ts` pins the applier's width table to
  `wcwidthV11`; `tests/unit/demo-layout-choice.test.ts` lifts `displayFor` and `layoutFor` out of
  the same generated seed with the cell measurement injected (a linear face and one whose heights
  round unevenly) and pins that every held pane lands, under the conform's rule, on the cell the
  seed predicted and fills its pane to within a cell each way at 100, 125, 150 and 200 percent,
  plus which recording a pane takes; `tests/unit/demo-tiled-frames-loaded.test.ts` checks each
  tiled still against an independent replay of the tiled stream and refuses a tiled recording
  whose open frame is missing or cut for another moment. Run via `npm run test:unit`.
- **Test (behavior, CI):** `tests/ui/terminal-held-grid-conform.spec.ts` drives the renderer's
  conform against the mock's held answer: a held grid is taken at a smaller font, at the LARGEST
  quarter-pixel size that still holds it (one step up must not fit), an accepted probe releases
  it, and a plain refusal conforms nothing.
- **Test (mechanical, CI):** `tests/unit/scene-registry.test.ts` runs over the real `SCENES`
  and fails when a reach tag disagrees with the steps (a `state` scene with steps, a `boot` step
  that is not a click, a typed text, or a press), when `alt`, `ready`, or `description` is missing
  or an alt carries a dash or a curly quote (the writing-style scan excludes `tests/`, so this is
  the only check the alts get), when a patched task or session id is not one the sample install
  seeds, when a config key is not an `AppConfig` key (the mock's `Object.assign` accepts any key
  and the renderer never reads it), when the settings scenes stop matching `SETTINGS_TABS` one to
  one or a `setting-row-<id>` marker names a row that is not on that tab, when a `fitToRecording`
  names a session the recordings index does not carry, when a scene's `rows` names a task that is
  not a scene-only row, when a scene-only task is also a dataset row, names a session it does not
  carry, or shares a ticket on its board, when a scene-only task's MCP recording does not take the
  next free ticket or never prints it, when a scene-only project lives on a host the dataset does
  not list or lacks a boot a visitor can start there, when a scene restores windows on a project
  its frame does not open on, when a `__mockTaskReports` key is not an archived task of the open project or the scenes seed
  reports for more than one task, when `boot.js`'s `STATE_KEYS` or `demo/vite.config.mts`'s
  `scenes.json` fields drift from the type, and when
  `boot.js` reads `settle` or a `settle` selector names a testid no renderer file stamps. It also
  holds a `state` scene to no pose and a `boot` scene to boot steps or a pose, each choreography to
  its closed vocabulary (one gesture a step, at most one pose, a held drag followed by the pose, a
  `drop` only after the pose that holds one, at most one `cut`, after the pose with a step on each
  side of it, at most one `send`, before the cut, typing exactly the request its workflow agent's
  recording answered, each `addNote` from a focused `ADD_NOTE_FIELD` and before the cut), each timeline event to a working session with a
  recording and a card and lane the scene holds, each `plan` to the plan file its workflow agent's
  recording saved, on the workflow the scene creates, with a turn the player waits for
  (`SEND_TURN_TIMEOUT_MS`), each workflow-origin move to the column main would
  move it to (`src/shared/workflows/workflow-route.ts`), every scene to a declared motion, and a workflow
  whose agent the matrix recorded to the plan that recording saved (its `workflow-plans/` file),
  shown by a scene that names a Workflow agent. Runs via `npm run test:unit`.
- **Test (behavior, CI):** `tests/demo/static-demo.spec.ts` boots EVERY bootable scene in the
  registry from a static server (the loop iterates `SCENES`, so a new entry is covered with no
  test change, and a stale deep marker for a retired scene fails) and asserts its `ready` element
  visible and, where the scene names a `focus`, that the element exists and covers a real region
  of the frame (not empty, not the whole frame: the Quick Find scenes once named the palette's
  full-frame backdrop, which crops to nothing) and that each selector in it matches exactly one
  element, that no scene's boot or cycle has its extension sweep hide a node (Playwright runs no
  extension), that a script run in an isolated world over CDP, as a content script runs, has
  what it adds hidden in the frame and the Browser guest while the page's own nodes stay and
  every text field carries the opt-outs, that every choreography plays a cycle back to rest under `loop=1` (or holds its pose)
  with a clean console, which is also what fails a choreography selector the renderer no longer
  stamps (the player's rest check compares the lanes' cards, the open layers, the form values and
  selection states, and which text field holds focus, since a field left focused draws a ring the
  poster does not have), that every scene with a `scroll` step, and the Knowledge Graph's orbit,
  plays a cycle that never scrolls a taller page hosting the frame half on screen, and that
  `dictation-field`'s boot click into a field off that page's screen leaves it where it was, both
  run on the full bundled Chromium because its headless shell stops a scroll at a fixed box, that
  every scene with a `cut` makes its reset's changes only under the landed veil with no pointer
  drawn and changes nothing while the frame fades back in (the player's
  `data-demo-cut` phase), that the `browser` scene's Send puts the recorded payload in its agent's
  terminal and turns it to working, and that the cut repaints the frame it rested on and sets it
  needs-you only under the veil, that `workflow-create`'s typed request turns its workflow agent to
  working, lands the plan the recording saved on the canvas, and the cut leaves the list as it was, with a still of it painting that frame and fetching nothing, that
  the frame's own script loads only on that scene and never on a board, and that a frame whose
  script does not load shows the error card naming the session, that `settings-language`'s Restart
  now switches the frame to German in place with no English message left on screen and back again,
  since a page cannot restart, that a frame draws no focus outline for its own synthesized clicks
  until a visitor's first trusted press or key, that a visitor's own click stops it and lets go of a held pose, that a reduced-motion
  visitor gets the rest held with no pointer, that a still with a pose
  draws no pointer and a still without one fetches no player, that a script's Escape never posts,
  that `task-mcp`'s timeline moves its card to Testing and the restart puts it back, that `scenes.json` is served, lists exactly
  the registry, and names the frame's version, that the ready message posted to an iframe host
  carries a dialog scene's focus rect (the same rect `__demoBoot.focusRectOf` hands the poster
  rig) and null for a scene without one, the embed and theme
  parameters, the error card for an
  unknown scene, a clean console, zero off-origin requests, that a still frame fetches no
  recording, that the live frame fetches its session's recording, that a live Monitor's output
  peeks change while a still frame's do not, that `loop=1` brings a finished session back and its
  absence leaves it finished, that the MCP scene's still opens on its first recorded `kangentic_*`
  calls and its live frame plays on to `kangentic_move_task`, that a terminal on a grid its
  recording does not fit plays through the emulator and leaves its session working (including
  the board's bottom panel, where no grid could fit), that every terminal scene fills its panes
  at device scale 1, 1.25 and 2 and as a
  still at 2, and that bytes reach a terminal only on one of its recordings' grids, that a held
  terminal reporting its conformed grid back is read as the conform landing
  rather than a resize, so a session already at its recording's end receives nothing,
  that a board card and a Monitor card draw the agent message trail in place of the
  description and the output peek while a session with no trail still draws its peek, that a
  drag into an
  auto-spawn column and a new Command Terminal each start a session whose bytes arrive through
  the mock's data path, that a still whose terminal is narrower than its recording and not held
  paints its frame cut to the grid rather than raw, that the conversation scene renders the
  recorded transcript from one `transcripts/` fetch and no recording, that the tiled task
  windows take each session's tiled recording and fill their panes, that a fitted floating window
  takes exactly its recording's columns at device scale 1, 1.25, and 2 and in a launch whose
  scrollbars reserve a gutter, that a window built one cell narrower than its fitted width (one
  column short on any font) keeps the configured type with nothing held, that a card opened
  in that launch at 100 percent fills its window, and that Escape posts `kangentic-demo-escape`
  only when the app has nothing of its own to close. A dialog, a task window, and a focused text
  field each keep the first press. A task window whose terminal is under the pointer still closes
  on it. A parked window, a Command Terminal, and a terminal outside every task window keep no
  press, so the first press posts. A scene that names `settle` must settle. The Knowledge Graph
  must draw in a 3D context: no no-GPU card, island labels placed by a drawn frame, and named
  region pills. Its maps are fetched once, by the frame that opens the graph, and never by a board
  frame. A scene-only row's script loads once, on the frame that names the row and never on a
  board, and a frame whose row script fails to load shows the error card naming the row. The tier
  runs as two shards behind the `demo` gate in `.github/workflows/ci.yml` and again, unsharded,
  inside `.github/workflows/deploy-demo.yml` before the Pages deploy. The spec starts its static
  server from a worker fixture and never a file-level `beforeAll`, which would fix the shard cut
  at the file's midpoint (`tests/unit/ui-shard-plan.test.ts`).
- **Test (behavior, CI):** `tests/demo/site-embed.spec.ts` boots every scene with a choreography
  in a frame shaped like kangentic.com's (its `sandbox`, `credentialless`, `referrerpolicy` and
  `allow="focus-without-user-activation"`, on a host on another site, held at opacity 0.01 until
  ready), as an `inert` looping inline figure at 1600 by 1000 and as the full size dialog at 2560
  by 1251, and fails on a frame that does not post `kangentic-demo-ready`. A boot plays the
  choreography up to its pose, and the cycle after ready is `static-demo.spec.ts`'s to check. It
  runs on Playwright's Chromium, ahead of Chrome stable, so a Chrome change that breaks a scene on
  the site fails before a release whatever Chromium the desktop ships. It boots `artifacts-canvas`
  with its board files held 1.5 seconds (v0.73.1's frame-fraction drag fails that), and once
  without the `allow`, which must fail on the unfocused note field. When that case passes, Chrome
  changed the policy and the site can drop the attribute.
  `tests/unit/scene-registry.test.ts` fails a choreography that points at an Artifacts board
  before a step waits for the viewer's `laid-out` (`ARTIFACT_VIEWER_LAID_OUT`).
- **Test (behavior, CI):** `tests/demo/heap-budget.spec.ts` boots one board frame, still and
  looping, on a host page and fails when its JS heap after a forced GC passes a stated budget, the
  number kangentic.com caps its figures by. It reads through `demo/heap.mjs`, the same read
  `node demo/measure.mjs --heap` reports, and the measured values and their causes are in
  `demo/README.md` ("JS heap after a forced GC"). `static-demo.spec.ts` holds lucide's whole icon
  map to a lazy chunk that no board or MCP frame fetches.
- **Type system (mechanical, CI):** `npm run typecheck` runs `tsconfig.demo.json`
  (`npm run typecheck:demo`, its own step in CI's `checks` job) over `tests/demo/`,
  `tests/captures/`, and `demo/*.ts`, none of which the root `tsconfig.json` covers. That program
  fails on a spec that calls a bridge method its own window type does not declare. It also fails
  on a rig call Playwright's types refuse, and on a call to a `demo/*.mjs` helper with an option
  the helper's JSDoc does not declare. The same script then runs `tsconfig.demo-build.json` over
  the web build's Vite config (`demo/vite.config.mts` and the root config it loads), which is an ES
  module that program's CommonJS settings cannot resolve. `tests/unit/typecheck-demo-program.test.ts`
  fails when either program, its scripts, or its CI step drop out.
- **Review:** `/code-review` flags a `location` check or a demo flag inside `src/renderer`, a
  scene entry that carries code instead of data, and a timeline action that does something main
  would not.
- **Test (mechanical, CI):** `tests/unit/demo-fonts.test.ts` reads every recording, the English
  and German catalogs and the renderer and shared source, and fails on a codepoint no shipped
  face covers (naming `node scripts/cut-demo-fonts.mjs`), on a named gap
  (`DEMO_GLYPH_GAPS`) that has gone stale, on a symbol cut whose file does not carry what its
  manifest claims or that two faces claim, on a weight the board draws with no awaited latin
  face, and on boot.js running the terminal outside the shipped stack and line height.
  `tests/unit/poster-gate.test.ts` pins the gate's comparison (a different wrap fails, a box
  moved within the tolerance passes) and its case list (every scene at every scale, the hero
  still and looping). `tests/unit/release-workflow-gates.test.ts` pins the gate in front of the
  deploy and its three-OS matrix. Run via `npm run test:unit`.
- **Gate (every demo deploy):** `.github/workflows/demo-poster-gate.yml`, called by
  `deploy-demo.yml` before it deploys and dispatchable on a branch, boots every poster's scene on Windows,
  macOS and Linux at 1, 1.25, 1.5 and 2x and fails on different text, a different wrap, a
  terminal on another grid, a line box moved at a scale a poster was shot at, or a pixel beyond
  antialiasing: every pixel on Linux, where the posters are shot, and every pixel but the text's
  on Windows and macOS, which rasterize glyphs their own way (`PIXEL_COMPARISON` in
  `tests/captures/helpers/poster-gate.ts`). A case that passes only on its CI retry fails. What it
  reports without failing is named there: clock and counter text, whose own pixels are left out,
  and `GATE_KNOWN_DIFFERENCES`.
- **Gap:** the choreography's Firefox and WebKit behavior is checked by hand
  (`demo/README.md`, Choreography and timelines), not in CI: the demo tier runs Chromium only.
  The poster gate is Chromium only too. Firefox ignores `::-webkit-scrollbar` and draws overlay
  scrollbars on macOS, so a macOS Firefox visitor lays out a 0px gutter where the poster has 8.
  Gemini's `ℹ` is in no shipped face and falls back per OS (`DEMO_GLYPH_GAPS`).

## Scope

The web build (`demo/`), the mock bridge, the scene registry and dataset under `tests/captures/`,
and the `demo` tier. The Electron build and the UI test tier are unaffected: the web build is a
separate Vite invocation and never touches `.vite/build/`.
