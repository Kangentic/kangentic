---
type: Reference
title: Artifacts
description: "The links a task keeps to its designs, diagrams, documents and published pages: the platform table, how a link gets onto a task (a person, an agent over MCP, detection), where it shows, how it opens, what opening one saves, and the unrecognised-domain report."
tags: [artifacts, links, detection, mcp]
sources:
  - resource: src/shared/artifacts/artifact-platforms.ts
  - resource: src/shared/artifacts/task-artifacts.ts
  - resource: src/main/artifacts/artifact-linking.ts
  - resource: src/main/db/repositories/task-repository.ts
  - resource: src/main/artifacts/artifact-detection.ts
  - resource: src/main/artifacts/artifact-domain-report.ts
  - resource: src/main/artifacts/local/artifact-originals.ts
  - resource: src/main/artifacts/local/claude-artifact-frame.ts
  - resource: src/main/artifacts/local/claude-canvas-original.ts
  - resource: src/main/artifacts/local/canvas-manifest-file.ts
  - resource: src/main/artifacts/local/page-serializer.ts
  - resource: src/main/agent/commands/artifact-params.ts
  - resource: src/renderer/components/artifacts/ArtifactsChip.tsx
  - resource: src/renderer/components/StackChevron.tsx
  - resource: src/renderer/components/LinkListMenu.tsx
  - resource: src/renderer/components/board/task-card-view.tsx
  - resource: src/renderer/components/artifacts/ArtifactsField.tsx
  - resource: src/renderer/components/artifacts/artifact-draft.ts
  - resource: src/renderer/components/artifacts/useArtifactAccountNames.ts
  - resource: src/renderer/components/artifact-platform-marks.ts
  - resource: src/renderer/hooks/useLinkOpener.ts
  - resource: src/renderer/utils/task-link-browser.ts
---
# Artifacts

A task keeps a list of artifacts: links to what it is built from or has produced. A Figma file, a
requirements document, a diagram, a page an agent published. The list shows on the task's board
card, in the Artifacts view its window's header opens and on a completed task's strip, and every
agent that works the task receives it in its opening message.

A page or canvas an agent saves with `kangentic_artifact_save` is a local artifact, not a link. It
lives as files under `<project>/.kangentic/artifacts/<taskId>/`, indexed in `tasks.local_artifacts`.
See [Artifact tools](mcp-server/artifact-tools.md), which also covers
[the design guide](mcp-server/artifact-tools.md#the-design-guide), and
[Artifact viewer security](artifact-viewer-security.md)
for how the view keeps such a page contained. The rest of this page is about linked artifacts.

A linked artifact is a link and nothing more. Kangentic stores the URL, an optional name, who added it
and when, plus `name_from` when the name is a publish title, borrowed from another task or read from link text, and
`account_id` on a publish (`TaskArtifact`, in the `tasks.artifacts` JSON column). The platform, its
logo and its display name are read from the URL each time, so a platform added in a later release
lights up links saved before it.

`account_id` is the agent account the publishing session ran on (task #1248), set by
`linkArtifacts` from the session's `accountId`. It is an id, never an email, since task data can
leave this computer. A re-publish fills a missing one and never moves it, a task moved to another
project carries it, and the task window's handlers strip it from what a person sends.

## How a link gets onto a task

| Source | Recorded as | What it adds |
|---|---|---|
| The task's edit form, under Pull Request | `user` | Any http or https link |
| An agent over MCP (`kangentic_create_task` `artifacts`, `kangentic_update_task` `addArtifacts`, `removeArtifacts` and `renameArtifacts`) | `agent` | Any http or https link |
| An agent's publish (Claude's Artifact tool) | `publish` | The published link, when it is a recognised platform |
| The task description | `detected` | Recognised links, documents included |
| The agent's own messages | `detected` | Recognised links, documents left out |
| Terminal output, only for an agent with no transcript reader | `detected` | Recognised links, documents left out |

The rules that hold for all of them (`applyArtifactChanges` in `src/shared/artifacts/task-artifacts.ts`):

- The list stays in the order added, and holds at most 50 links. The edit form and
  `kangentic_update_task` refuse a link past that and say so. A detected link past it is left off.
- Only an http or https link with no whitespace or control character in it is kept.
- The same link is one row. Links are compared with `artifactKey`: host case, `www.` and a
  trailing slash do not matter, and the query does, since for Figma it names the frame. The
  fragment counts too, because for Excalidraw, draw.io and Mermaid it is the document. A platform
  whose fragment only points inside the page sets `fragmentIsAnchor`, and its fragment is left out
  of the key. Claude is the one that does: a canvas links each board as `#page-...` or
  `#artboard-...`, and every board of one canvas is one row.
- Adding a link the task already holds never moves it and never takes its name away (see
  [Names](#names)).
- A link someone removes is dismissed, and detection never adds it back. A person or an agent
  adding it by hand does. Dismissed links are compared by key too. A task remembers its newest 200
  removed links, and they move with it to another project.
- A detected link is written without bumping the task's `updated_at`, so an agent publishing
  mid-run does not reorder the board. An edit a person or an agent asks for is an update like any
  other.

Detection writes through one function, `linkArtifacts` (`src/main/artifacts/artifact-linking.ts`),
which resolves the task from a session, skips a Command Terminal (it has no task), and tells the
board on the quiet `TASK_PR_LINK_CHANGED` channel, so a detected link raises no toast.

### Publish detection

Claude's PostToolUse hook carries an `extractToolUrls` directive
(`src/main/agent/adapters/claude/hook-manager.ts`). When the Artifact tool finishes a publish
(`action: "publish"`, or no action), the event bridge reads the first link out of the tool's result
into `SessionEvent.urls`, and the call's `title` into `urlsTitle`. Only the first link: a publish
from an Artifact type answers with the new artifact and then the type it was made from. A read, a
list, a delete and a quickstart add nothing. A publish whose result holds no link sets
`urlsMissing`, so a Publish that then fails can report what the tool did
([error reporting](../telemetry/error-reporting.md)).

### Message and terminal detection

The message trail read (`src/main/agent/message-trail-read.ts`, in the retrieval worker) returns
the artifact links in the agent's own text blocks. A link in a tool result or in what the user
typed is not read. The tracker announces each link once per session.

A link found in text loses the punctuation after it (`trimLinkTail`). An underscore
after a letter, a digit or a dash goes only when it closes emphasis opened earlier in the paragraph
(`_see https://..._`), because a Drive folder id can end in one. Inside a Markdown link's
parentheses it always stays.

Two agents have no transcript reader. For those, `registerArtifactDetection` scans the newest
256 KB of the session's own output at each turn end.

## Platforms

`src/shared/artifacts/artifact-platforms.ts` is the one list. Each platform has a detection class:

- **messages**: picked up wherever the link appears.
- **description**: picked up from the task description and from a publish only. Agents cite
  documents constantly, so a document link in a message would flood the list.
- **manual**: recognised (logo and name), never detected. Agents name issues in every message, and
  the task's own PR and source issue have their own places.

| Platform | Detection | Matches |
|---|---|---|
| Figma | messages | `figma.com/<word>/<key>` (design, file, proto, board, slides, deck, buzz, site, make), `*.figma.site` |
| Penpot | messages | `design.penpot.app/#/view` and `#/workspace` |
| Sketch | messages | `sketch.com/s/` and `/preview/` |
| Framer | messages | `framer.com/projects/` and `/share/`, `*.framer.app`, `*.framer.website` |
| Zeplin | messages | `app.zeplin.io/project/` and `/styleguide/`, `zpl.io/<code>` |
| Canva | messages | `canva.com/design/<id>`, `canva.link/<id>` |
| UXPin | messages | `preview.uxpin.com/<id>` |
| Axure | messages | `*.axshare.com`, `app.axure.cloud` |
| ProtoPie | messages | `cloud.protopie.io/p/` |
| Balsamiq | messages | `balsamiq.cloud` |
| Uizard | messages | `app.uizard.io/p/` |
| Stitch | messages | `stitch.withgoogle.com/projects/` and `/preview/` |
| Adobe XD | messages | `xd.adobe.com/view/` |
| Claude | messages | `claude.ai/artifact/`, `/public/artifacts/`, `/code/artifact/`, `claude.site/artifacts/` |
| ChatGPT | messages | `chatgpt.com/canvas/shared/` |
| Gemini | messages | `g.co/gemini/share/`, `gemini.google.com/share/` |
| v0 | messages | `v0.app/chat/`, `v0.dev/chat/` and `/t/` |
| Lovable | messages | `lovable.dev/projects/`, `*.lovable.app` |
| Bolt | messages | `bolt.new/~/`, `*.bolt.host` |
| Miro | messages | `miro.com/app/board/` and `/app/live-embed/` |
| Excalidraw | messages | `excalidraw.com/#json=` and `#room=`, `link.excalidraw.com/p/readonly/` |
| tldraw | messages | `tldraw.com/(f, p, r, ro, v, s)/<id>` |
| Whimsical | messages | `whimsical.com/<name>-<22-character id>` |
| Lucid | messages | `lucid.app/lucidchart/` and `/publicSegments/`, `lucidchart.com` |
| draw.io | messages | `app.diagrams.net/#G...` (and W, H, A, U, R), `app.draw.io`, `viewer.diagrams.net` |
| Mermaid | messages | `mermaid.live/edit#pako:` and `/view#base64:` |
| Storybook | messages | `*.chromatic.com` |
| zeroheight | messages | `zeroheight.com/<id>/v/` and `/p/` |
| Google Docs | description | `docs.google.com/document/d/` and `/document/u/<n>/d/` |
| Google Slides | description | `docs.google.com/presentation/d/` and `/presentation/u/<n>/d/` |
| Google Sheets | description | `docs.google.com/spreadsheets/d/` and `/spreadsheets/u/<n>/d/` |
| Google Forms | description | `docs.google.com/forms/d/` |
| Google Drawings | description | `docs.google.com/drawings/d/` and `/drawings/u/<n>/d/` |
| Google Drive | description | `drive.google.com/file/d/`, `/drive/folders/<id>` and `/drive/u/<n>/folders/<id>`, `/open?id=<id>` |
| Notion | description | `app.notion.com/p/`, `notion.so/`, `*.notion.site/` |
| Confluence | description | `<site>.atlassian.net/wiki/` |
| Outline | description | `<team>.getoutline.com/doc/<slug>-<10-character id>`, `<team>.getoutline.com/s/<share>` |
| Microsoft 365 | description | `*.sharepoint.com/:w:/` (and x, p, b, f), `1drv.ms` |
| Loom | description | `loom.com/share/` and `/embed/` |
| YouTube | description | `youtube.com/watch` and `/playlist`, `/shorts/`, `/live/` and `/embed/<id>`, the same on `m.youtube.com`, `youtu.be/<id>` |
| Coda | description | `coda.io/d/`, `docs.superhuman.com/d/` |
| Obsidian | description | `publish.obsidian.md/<site>/` |
| Granola | description | `notes.granola.ai/d/<id>` |
| Substack | description | `<publication>.substack.com/p/<slug>`, `open.substack.com/pub/<publication>/p/<slug>` |
| GitHub | manual | `github.com/<owner>/<repo>/` then `issues/<n>`, `pull/<n>`, `discussions/<n>`, `blob/`, `tree/`, `wiki`, `releases/tag/<tag>` or `releases/latest`; `github.com/(orgs or users)/<name>/projects/<n>`, `gist.github.com/<user>/<id>`, `*.github.io`. A bare repository root is left out |
| Azure DevOps | manual | `dev.azure.com/.../_workitems/`, `/_boards/`, `/_wiki/` |
| Jira | manual | `<site>.atlassian.net/browse/<KEY-1>` |
| Linear | manual | `linear.app/<team>/issue/` and `/project/` |
| Sentry | manual | `<org>.sentry.io/issues/<id>`, `sentry.io/organizations/<org>/issues/<id>` and the older `sentry.io/<org>/issues/<id>` and `sentry.io/<org>/<project>/issues/<id>`, the id a number or a short id such as `WEB-7R` |
| Trello | manual | `trello.com/b/` (a board) and `trello.com/c/` (a card) |
| GitLab | manual | `gitlab.com/<path>/-/issues/<n>`, `/-/work_items/<n>`, `/-/boards/<n>` and `/-/merge_requests/<n>` |
| Bitbucket | manual | `bitbucket.org/<workspace>/<repo>/pull-requests/<n>` |

Not matched, because no share link shape could be confirmed: Cursor shared canvases, Mural,
Microsoft Loop's own links, Lucidspark paths and a Google Forms link with an account number
(`/forms/u/<n>/d/`). InVision and Abstract have shut down.

Any other link can still be added by hand or by an agent. It shows the plain link icon and its host
where a tool's logo and name would be.

### Logos

`src/renderer/components/artifact-platform-marks.ts` holds one mark per platform, drawn by
`ArtifactPlatformLogo` (`VendorMark.tsx`) in `currentColor`. 38 platforms have one, from Simple
Icons and lobehub/lobe-icons. Zeplin, Canva, UXPin, Axure, ProtoPie, Balsamiq, Uizard, Stitch,
Bolt, Whimsical, zeroheight, Google Drawings, Granola and Azure DevOps have none in either set and
draw the link icon.

### Adding a platform

Add one entry to `ARTIFACT_PLATFORMS`, a mark keyed by its `id` in `artifact-platform-marks.ts`,
and its row in the table above. `tests/unit/artifact-platforms.test.ts` fails when a platform has
no sample link in the test or no row in that table.

## Names

An artifact shows the first of these that exists (`artifactDisplayName`): its stored name, then a
name read from the link (Figma's file name, a Notion, Whimsical, Substack or Outline slug, a GitHub issue,
pull request or discussion as `owner/repo #12`, a Jira key), then the link cut down to host and
path. A platform that names the page in the query lists that parameter in `identityParameters`, and
the short link keeps it (`drive.google.com/open?id=<id>`, `youtube.com/watch?v=<id>`). Two links
that share a name, such as two frames of one Figma file, are told apart in a list: the second adds
its `node-id`, or its place (`listArtifacts`).

The stored name comes from one of four places, and the row records the last three in `name_from`:

- **A chosen name.** A person typed it in the edit form, or an agent set it with `name` on an add
  or with `renameArtifacts`. It carries no `name_from`, and so does every name stored before the
  field existed.
- **A publish title** (`name_from: 'publish'`), from the publish that linked the page.
- **Link text** (`name_from: 'link'`). A detected link written as Markdown, `[Checkout flow](https://...)`, takes its text as its name (`findNamedArtifactLinks`). Text that names nothing is skipped: a generic word ("here", "this link"), only the platform's name ("Figma", "the Miro board"), which its logo already shows, the address written out, a bare `host/path`, or anything past 120 characters. A reference link counts too: full `[Checkout flow][1]`, collapsed `[Checkout flow][]` and shortcut `[Checkout flow]`, each with a `[label]: https://...` definition, matched as CommonMark matches labels (case and spacing ignored, the first definition wins). The first named mention of a link, by position, gives its name. A link an agent first wrote bare takes the name a later message gives it: the message trail announces it again once it is named (`MessageTrailTracker`), and the merge fills the empty name.

  The scan follows CommonMark where a name depends on it. Link text keeps one level of balanced
  brackets (`[Checkout [v2] flow]`). A link in code gives no name, in an inline span or a fenced
  block, since both are blanked before the scan. Neither does an image (`![...]`) or a link after
  an escaped `\[`. Each agent message is read as its own document. A fence that never closes is
  read as text, because a cut message is not a whole document. A terminal's tail that starts
  inside a code block still reads that block's closing fence as an opening one, so the links up to
  the next block lose their names. They still attach. An indented code block is not blanked,
  since a nested list's lines are indented the same way. The scan is linear on purpose. A
  description and a terminal's tail are read on main, and micromark took about 4 s on 80 KB of
  repeated `[a](`.
- **A borrowed name** (`name_from: 'borrowed'`). A link that arrives with no name, from any source,
  takes the name another task in the project already gives it (`TaskRepository.withBorrowedNames`).
  The oldest task that named it wins. So a canvas one task calls "Jira import design" is not a bare
  link on the next task that mentions it.

What an add does to a link the task already holds, by source (`applyArtifactChanges`):

| Source | An empty name | A name the row already has |
|---|---|---|
| `user` (the edit form) | Filled | Replaced, and becomes a chosen name |
| `publish` | Filled | Replaced only when it was a publish title, borrowed or link text |
| `agent` (an MCP add) | Filled | Kept |
| `detected` | Filled | Kept |

So a page an agent republishes under a new title takes that title, but a name a person typed
outlives every later publish. An agent's MCP re-add of its own publish leaves the title alone, and
`kangentic_update_task` tells the agent what the link is already called. A rename (the edit form,
`renameArtifacts`) always applies and makes the name a chosen one.

Rows stored before these rules were folded once per database by a migration
(`foldStoredArtifacts`, flag `artifacts_folded_at` in `schema_meta`). Each Claude canvas's deep-link
rows became its first row, named by the first name in the group, dismissed links were re-keyed, and
nameless rows borrowed the project's name for their link.

## What opening a link saves

Opening a link in the Artifacts view saves a copy of it as a local artifact's Original, taken in a
hidden page that shares the task's browser sign-in. Until the artifact has a version, the overview
takes the copy again each time it opens, and the new copy replaces the old one's files whole. Play
opens the real page whatever the copy holds, and leaving it copies the page again.

The one copy the overview leaves alone is an error or sign-in page an older build saved in a link's
place (`standIn`, with no version). It counts as never copied: the card draws no picture, and a
click tries the link again.

Main judges the page before it saves anything (`judgePage`, #1470):

| What loaded | What happens |
|---|---|
| An error answer (status 400 or above) | Nothing is saved |
| Another address that carries the link to come back to (`?next=/report`) | Nothing is saved |
| Another address with a password field | Nothing is saved, or a `provisional` copy when the link is a site's front page |
| A claude.ai page with no artifact in it | Nothing is saved |
| The link's own address with a password field | A copy marked `provisional`, which never replaces a copy known to be the link's own page |
| Anything else | A copy |

An address that keeps the link's path as whole parts is still the link's own, so `/en/report` is
`/report` and `/report-login` is not. A sign-in that none of these tell apart is copied as a page.
When nothing is saved, an earlier copy stays, and a link being opened shows its live page instead.
Leaving that page goes straight to the overview when neither it nor a frame inside it moved after it
loaded. When one did, as a sign-in makes it do, the link is copied once more and its artifact opens. A
sign-in that moves neither, such as a popup whose opener only redraws itself, is not seen, and the
next click on the card copies the link. The mouse's back button in the page goes through the page's own
history first, then leaves it as Escape does.

| Link | What is saved |
|---|---|
| A claude.ai Design canvas | A canvas: one HTML file per board and a `canvas.json` that lists them in claude.ai's order, with its titles and widths |
| Any other claude.ai artifact, or a web page | One HTML page: scripts dropped, styles inlined, images inside the file |
| Figma | The link and a picture of what the page showed, or a `provisional` page naming the link when there is no picture |

**An artifact made in a chat** (`claude-artifact-frame.ts`). claude.ai draws it inside a page of its own.
A React artifact is copied from that page. An HTML one is the single frame that fills it, so that frame
is copied instead. The copy takes the artifact's own page title, or the name claude.ai shows when it has none.
claude.ai draws a Markdown one with no frame on its content host, so it counts as a page with no artifact
in it: nothing is saved and the live page shows.

**A Design canvas** (`claude-canvas-original.ts`). claude.ai draws each board in a frame of its own,
so each board's frame is read, and claude.ai's toolbar is not in the copy. claude.ai keeps only some
of a large canvas's boards up, and one canvas page at a time, so a board that is not up is opened by
its `#artboard-` address in the hidden page. A board that could not be read says so in its place,
and so does one past 25 MB or past the 80 MB a copy may hold. A copy holds 59 boards, and on a larger
canvas its 60th place says how many were left out. claude.ai's sticky notes are not copied. When no
board at all could be read, nothing is saved and an earlier copy stays. One board read is enough to
replace it.

claude.ai turns its own editor on in the first board of a canvas, which makes that board as tall as
its frame, on white, with its animations and text selection off. The copy leaves the editor's marks
and overlays out, so every board is saved as a reader sees it. The live canvas is not changed.

The reader depends on claude.ai's own markup, which can change without notice. A canvas it does not
recognize is saved as one page, with a labeled box where each board was.

**Embedded frames.** A page's copy leaves out what its frames embed. Each frame a person could see
becomes a box its size that reads "Embedded content was not copied", in the app's language, and names
the site. A frame nobody could see is dropped: a hidden one, a transparent one, one placed off the
page's top or left, and a 1-pixel one. A page `kangentic_artifact_original` captures is saved the
same way.

**Fonts.** The artifact server lets a page load nothing from another site, so a font from Google
Fonts is not in the copy. The text uses the next font the board names, usually the system's.

## Where it shows

| Place | One artifact | Several |
|---|---|---|
| Board card | The Wallpaper mark and the name; a click opens a link in the default browser, and a local page or canvas in the task's window on the Artifacts view | One stacked pill with the Wallpaper mark and the first artifact's name, then a chevron; a click opens a menu of the artifacts, newest first, then Edit artifacts |
| Task window header | The Artifacts button opens the Artifacts view, a card per link and per saved page or canvas; a link card opens its link there as its Original, and Ctrl+click opens the default browser | The same |
| Completed task strip | The count; a click opens the Artifacts view, on the artifact when it is a local one | The count; a click opens the Artifacts view |
| Task window actions menu | Show artifacts opens the Artifacts view | The same |

The card's body opens a To Do task on its edit form whatever the task's saved window state says, as
search, the Agent Monitor, a notification and a restored window do. The flag that keeps the view
open cannot say who set it, so only the artifacts pill asks for the view
(`setDetailTaskId(taskId, { artifactsView: true })`, read by `TaskDetailWindow`), and the window's
Artifacts button shows it from the form. No agent switches a To Do task to it: a first save there
sends no `opens`, and `kangentic_artifact_open` refuses a task in To Do or Done.

Moving a task between two columns that both run an agent puts its Artifacts view away in every
window showing it and shows the task's own terminal. A move from To Do or into a column with no
agent leaves the view as it is. What was typed in the message box is kept.

A board card's link row has one order on every card: issue, artifacts, PR, so it reads as the why,
the design and the result (#1342, `task-card-view.tsx`). A missing kind leaves no gap. The row is
filled end to end (#1330). Its pills share it equally, at most two to a row, so two pills split it
in halves and one takes it whole. A card with an issue, an artifact and a PR puts the issue and the
artifact on the first row and the PR alone on a second, one 22px row taller.

Every pill centers its content when it fits. A name that does not fit shrinks to the room, so the
cut name starts at the pill's left and ends in an ellipsis at its right. The issue pill shows the
tracker's logo and the issue's title, drawn like the artifact pill's logo and name, or the id while
it has no title. The id is in its tip, so it never sits beside the card's own number. The PR pill
chooses its form from its own share (`choosePrPillForm`). Its state word shows whenever it fits
whole, beside an artifact too. No text on these pills is trimmed to its cap height, so the PR's
number lines up with its icons and with the text in the pill beside it.

Every pill on the card, labels included, is the `card` Pill size: 22px tall with 6px ends, set 6px
apart. The artifacts pill (`ArtifactsCardChip`, #1370) counts local pages and canvases and linked
artifacts together, local ones first as the overview lists them. It shows the Wallpaper mark and
the first artifact's name, a link named the way the overview names it (`listArtifacts`, so a Figma
URL reads as its file name). Several add a chevron (`StackChevron`, #1349) and no count. With one
artifact that is a link, a click opens the link in the default browser and the pill has no tip,
whether or not the link has a copy here (#1452). With one local page or canvas, a click opens the
task's window on the Artifacts view, straight onto that artifact, and the tip says "Show
artifacts". With several the click opens `LinkListMenu`
(`wide`, 300px growing to 400px) and the tip gives the count. Each row is one artifact, newest
first by `updatedAt` (a link with no copy by `added_at`): its mark, its name (cut with an ellipsis,
whole in a tip only when cut), its latest version on a soft tint, a share icon when it is on the
web (`published` on its summary, or on the copy a link pairs with), and its age. Only the name gives
way, so the version, the icon and the age always show. The mark is the
tool's logo for a link and Kangentic's one-color brandmark (`brandmark-mono.svg` through
`BrandMark mono`) for a page or canvas made here, so no row carries the title bar's amber tip. A
version beside a name is always the soft-tinted `VersionTag`: on these rows and on the overview
cards. The version chip and the version menu's own list stay plain, since there the version is the
whole label. A local page or canvas row opens that artifact in the view (`onSelect`). A link row
opens the link in the default browser and has no tip, copy or not. "Edit artifacts" under a rule
opens the view, where a link's copy is. The issue pill marks a stack the same way,
and its click opens the same menu. Settings > Task > Cards has a switch for each kind (`showTaskArtifacts`,
`showTaskIssues`, `showTaskPullRequests`, all on by default), and a card with nothing to show
draws no row.

Compact card density hides the chip, as it hides the PR pill. A task with no artifacts shows
nothing in any of these places. The completed strip counts what the Artifacts view's overview shows
(`taskArtifactCount`), local pages and canvases and links together.

### Links from two accounts

A session moved to another agent account can publish a page again under the same title, and only
one account can open each copy (task #1248). When a task's links carry two or more different
`account_id`s (`artifactsSpanAccounts`), `listArtifacts` changes three things:

- A row with an account gets a second line under its name: the account as Settings > Accounts names
  it, and the publish's clock time ("5:12 PM" today, "Nov 28, 5:08 PM" before, `formatPublishTime`).
  A time ago would read the same for two publishes minutes apart once an hour has passed.
- Publishes of one title from two accounts sort newest first, at the place the group's first row
  held. There is no Replaced mark. A renamed row keeps its place.
- A row that names its account gets no place suffix: the account tells it apart.

The name comes from the accounts store (`artifactAccountNameFor`), and for an account removed since,
from `AgentAccountsList.removedNames` ([accounts](accounts.md)). An id neither knows shows no line.
A link with no account (added by hand, detected, published before this) shows no line and does not
count toward two. The board card's pill, the Artifacts view and the edit form
all list through `useArtifactAccountNames`, so they agree.

The edit form shows every row on two lines: the name over a line with the account and time, when
they show, then the link. A link with no name of its own shows once, as the name, over its account and time when they show.

The edit form holds changes, not a copy of the list (`artifact-draft.ts`): an artifact an agent
adds while the form is open stays when the form saves.

## How a link opens

On a board card, a link always opens in the default browser: the task is not open yet, so a
Kangentic browser there would open a window the person did not ask for (#1452). The card ignores
**Click opens links in**, offers no Ctrl click alternative, and shows no tip for a link.

Everywhere else an artifact opens the way a PR pill and a terminal link do (`useLinkOpener`): a
click opens the browser the **Click opens links in** setting names (Settings > Behavior > Links,
the default browser unless changed), and Ctrl click (Cmd on a Mac) opens the other. In a menu,
Enter and Ctrl+Enter do the same.

The Kangentic browser is the Browser pane of the task's own window. It is offered while the task's
agent is running and the project's Browser pane is on. A pane popped out into a window of its own
takes the link there, and that window comes to the front. A whole task in its own window (**Open
in new window** in the task's header) keeps its Browser pane in that window. Otherwise, with the task's window
closed, the link opens the task first and the pane loads it once the window is showing
(`task-link-browser.ts`). If the window comes up without a pane, the link opens in the
default browser after four seconds, so the click is never lost. Everywhere else both clicks open
the default browser, and the tip shows one row.

## What agents receive

- `{{task_xml}}` carries an `<artifacts>` section, one `<artifact name="..." platform="...">`
  per link, omitted when the task has none. The default prompt template includes `{{task_xml}}`.
- `{{artifacts}}` is the same list as plain lines, `name: link`, for a custom template.
- `kangentic_find_task` and `kangentic_get_current_task` print an Artifacts block with each link's
  name, platform and source.

## The unrecognised-domain report

When a person or an agent adds a link that no row in the table matches, Kangentic reports that
link's domain to Sentry, once per install, so the table grows from what is used. A page on a listed
site that no pattern covers reports too, such as a YouTube channel or a bare GitHub repository
root, and goes as that site's domain. Only the domain
and who added it are sent, never a private host, and nothing with error reporting off. The details
are in [Error reporting](../telemetry/error-reporting.md).
