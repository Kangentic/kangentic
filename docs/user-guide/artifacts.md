---
type: Guide
title: Artifacts
description: "The Artifacts view from a first canvas to a published one: opening it, starting a canvas or bringing in a link or a file, looking around, leaving notes with Draw and Select, Edit, the Design agent and its design guide, versions and the Timeline, Copy image, Publish, the view in a window of its own, and what to do when a send, a copy or a publish fails."
tags: [artifacts, canvas, design, publish]
sources:
  - resource: src/renderer/components/artifacts/view/
  - resource: src/renderer/components/artifacts/artifact-agent-state.ts
  - resource: src/renderer/components/artifacts/publish-toasts.ts
  - resource: src/renderer/stores/local-artifacts-store.ts
  - resource: src/main/artifacts/design-agent.ts
  - resource: src/main/design-serve/design-serve.ts
  - resource: src/main/artifacts/first-design-agent.ts
  - resource: src/shared/artifacts/design-guide.ts
---
# Artifacts

An artifact is something a task is built from or has made: a design canvas, a web page, a PDF, a
picture, a report. The Artifacts view shows a task's artifacts in its window. You look at a design
there, mark what you want changed, and an agent draws the next version.

Pages and canvases are saved as files in the project, under `.kangentic/artifacts/`. Nothing goes on
the web until you press **Publish**.

## Open the view

Click **Artifacts** in the task window's header, left of Search, or press Ctrl+Shift+O (Cmd+Shift+O
on a Mac). The view rises over the terminal. To go back, click **Agent** at the top right of the
view, press the shortcut again, or click the header button: the view slides down and the terminal
is ready under it, scrollback and all. Agent carries the task agent's own mark in grey, so you can
see whether it is working, waiting for you or idle. A project switch or a reopened window shows the
view without the slide. The artifacts pill on a board card opens a page or a canvas straight in the view, and opens
a link in your default browser. A To Do task opens on its form, and the same button is in the form's
title bar.

While the task's Designer runs and the view is closed, the button has a small badge. A pulsing green
play mark means the Designer is working. A still amber clock means it waits for you: its turn is done,
it asks something, its start stopped at a sign-in or trust prompt, or nobody has sent it a message
yet. No badge means none is running. With the view open, the canvas shows when the Designer works, and
the bar under it shows both states once the Designer has had a message ([The Design agent](#the-design-agent)).

The first time you open the view on a computer, a card names its six features. **Got it**, Escape or
a click outside puts it away for good.

The view also opens by itself the first time an agent saves an artifact for a task, except in To Do.
If you are typing in the terminal, it waits until you have paused for three seconds, and the terminal
keeps the keyboard. If the task is closed, the view is there when you open it next. Hide the view once
and no later save opens it. You can still ask the agent to show you an artifact, and it switches the
view to it.

The view goes away when the task moves from one column that runs an agent to another, such as Design
to Planning, so you see the agent start work. Your notes and what you were typing are there when you
open it again.

Opening Changes, Browser, the description, the shell or the Workflow panel puts the view away, and
opening the view puts those away. In the main window, Escape closes neither the view nor the task
window while it shows. In a task's own window, Escape closes that window once there is nothing left to
undo.

## Start or bring something in

The overview has a card for each artifact, newest change first, then the task's links. A task with
none shows the same three ways to start:

- **New canvas.** Opens a blank board. Write what you want drawn and send it.
- **A file.** Drop one or more files anywhere on the view. Any type and any size works. A file dragged
  out of a web page can be at most 25 MB.
- **A link.** Paste it with Ctrl+V. Kangentic copies the page, so you can mark it up.

A link opens as soon as you click its card, paste it or drop it, and its copy appears when it is
ready. You can go back or open something else while it loads. The copy is then kept on its card, and
the view stays where you are. If the copy fails, the view says why and has **Try again**.

What you bring in is kept as the **Original**. Later versions are built from it, and it never changes
once there is a v1.

| You bring in | What you see |
|---|---|
| A claude.ai Design canvas | Each of its boards, in its own place |
| A web page, or a claude.ai artifact made in a chat | A copy of the page as one board. A Markdown artifact cannot be copied |
| A picture, PDF, video or sound | The file, shown or played in the view |
| Markdown, CSV or TSV | A page, or a table |
| Other text | The text |
| Anything else | A card with its name, type and size. The agent can still read the file |

On an SSH project the file is sent to the host. Its card shows how much has crossed, with a
**Cancel** that keeps nothing.

### A page behind a sign-in

When a link can't be opened, the view shows the real page instead of a copy, so you can sign in or
switch accounts there. That covers an error page, a page that sends you elsewhere to sign in, and a
claude.ai page with no artifact in it. Nothing is saved yet. The sign-in is the one the task's
[Browser pane](task-detail.md#browser-pane) uses. To leave the page, press Escape, click outside, click
the **Live** chip or press the mouse's back button, which goes back through the page's own history
first. When a sign-in has moved the page on, Kangentic copies it and shows the copy. If you only looked,
or it still can't be opened, you are back at the overview. If you signed in and the page stayed where it
was, click the link's card again to copy it.

A page that asks for a password at the link's own address is copied as it is. Press **Play** on that
copy, or on any other, to open the real page, and leaving it copies the page again. Until there is a
v1, opening the overview copies the page again too. An error page or a sign-in page never replaces a
good copy. No agent's browser tools can reach the real page.

## Look around

A canvas is a column of boards that share one left edge.

| To | Do this |
|---|---|
| Pan | Scroll, or hold Space and drag, or drag with the middle button |
| Zoom | Ctrl and scroll, or Ctrl+Plus and Ctrl+Minus |
| Go to 100% | Press 3 or Ctrl+0, or click the percentage |
| Fill the view with the widest board | Press 4, or click **Fit width** |
| See every board at once | Press 5, or click **Fit view** |
| Zoom to one board | **Fit** on the board's tab |
| Use a board: click its buttons, play its video | **Play** on the board's tab, or double-click it |
| Go back to the overview | The button at the left of the artifact's name, or the mouse's back button |

On a Mac, use Cmd for Ctrl. Fit width and Fit view stay on as the window changes size, until you pan or zoom.
Press the key of the one that is on to go back to 100%. The overview pans and zooms the same way, except that it
has no Fit width. You can change the keys in Settings > Hotkeys. A fitted canvas keeps clear of the controls at the top and bottom, which
have a thin edge in the faint text color so they stand off any board.

**Fit** shows the whole board, grown up to 400%. A board taller than it is wide that would show under
50% fills the view's width from its top instead, up to 100%. Fit stays lit, and fits again as the
window or the board changes size, until you pan or zoom. Press it again to go back to the zoom and
place you came from. A board that is playing keeps playing.

Where Fit, Copy and Play sit depends on the board's shape. A board taller than it is wide keeps them in a
tab at its right edge, which follows you down as you scroll the board and stops at its bottom. Zoom in
until the canvas beside the board is out of view and the tab hides; zoom back out and it returns. Any
other board keeps them on a tab above its top right. On a board wider than the view, its title and that
tab stay inside the part you can see. Scrolled past a board's top, its title scrolls away with it and
nothing covers the page. When a title row is too narrow for everything, the buttons drop their words
first, then the title is cut short, then the Open or Resolved chip keeps its mark alone.

Play is lit on the board that is playing, and that board has an outline. Press it again or click
outside the board to stop. Escape stops it too, once no tool is on. A board keeps its own motion, a spinner or a pulse, before and
after Play.

Every board with options says **Open** or **Resolved** beside its title, at the same size at any
zoom. Resolved, with a check, means you picked one of its options and the agent marked the pick; Open
means the decision is still yours to make. A settled board sits at the end of the canvas, Current
beside your pick, so what is left to decide is at the top.

Click the artifact's name for **Open in default browser** and **Delete**. Delete removes the Original
and every version.

## Leave notes

The toolbar at the bottom left has two tools. Press 1 or 2 to switch between them.

- **Draw** is on when a canvas opens. Drag to draw a line or a circle around what you mean.
- **Select** picks the element you click. Drag a box to pick several elements as one mark, or an empty
  spot.

Each mark gets a number and a field beside it. Type the note and press Enter to add it. Shift+Enter
starts a new line, and Escape in that field drops the mark and the text typed in it. Click a number to open its note again. Click the lit
tool or press Escape to turn it off, and dragging moves the canvas. Turning a tool off, or switching to
the other one, drops a mark you have not typed a note for. A mark with a note typed stays.

Each press of Escape undoes one thing. In the middle of a drag it drops that line or box, and the tool
stays on. If you typed a note and then clicked back on the canvas, the first press clears the text and
the second drops the mark and turns the tool off.

Play turns the lit tool off, so the board takes your clicks, and drops a mark you have not typed a
note for. Turn Draw or Select back on to mark the
playing board where it is, without leaving it. A click on the page's own button, link or field still
works, and you can type in a field you clicked. A drag marks, and in Select a click on anything else
picks it. Turn the tool off to hover, scroll or drag inside the page, to open a dropdown list, or
to start sound.
With a tool on, Escape turns the tool off and the board plays on. The next press stops the board.

The field at the bottom is for the artifact as a whole. Paste or drop pictures into it, and each
becomes a note of its own. Your notes stack above the field, and a click on one moves the view to its
mark. While a mark's field is open with nothing typed in it, text you send from the bottom field
becomes that mark's note.

**Send**, Enter or Ctrl+Enter sends everything in one message, with a picture of the board and its
marks. The fields clear at once, so you can write the next note while the agent works. Several sends
reach it in order. Notes you have not sent are kept when you close the task or restart Kangentic.

If the agent is paused, your notes wait until it resumes. If it is still starting, it gets them once
it is up. The Designer can refuse them until its shell is ready (see
[The Design agent](#the-design-agent)). Notes sent while the agent is busy reach it in the turn it is in, or start its next turn.
The version menu shows the version on its way until the turn that read them ends.

## Edit

An artifact with only its Original shows **Edit** beside its name. Edit asks the agent to build v1: a
copy of the Original it can change, with your notes as its first changes. v1 draws beside the faded
Original while it is built.

## The Design agent

The app calls it the **Designer**: the settings card, the bar under the message field and the
toasts all use that name. Agents still read it as the Design agent.

Without a Design agent, your notes go to the task's own agent. With one, they go to a second agent
that only draws, so the task's agent keeps coding. Pick it in **Settings > Artifacts > Designer**,
or with **Choose agent** in the view when the task has no agent at all. A new install starts with Claude
here if Claude Code is installed when you add your first project. For a project on an SSH host, it must be
installed on that host. Pick **Task's agent** there to have the task's own agent draw.

- It starts when you open an artifact and runs in the background. It does not count toward Max
  concurrent sessions.
- It only draws. A note that asks for a code change gets a drawing of the change. Claude and Droid are
  refused when they try to edit a file outside their drawing folder.
- The task's own agent sends it work too. Ask that agent for a mockup, and it passes the request on.
- The bar under the message field names it, with its model, effort and permissions, and how long its
  turn took. The time counts up while it works, then stays until its next turn. Click the bar to
  see its terminal or answer a question it asks. Drag the drawer's top edge to resize it.
- It remembers its conversation across a pause and a restart. It ends when you close the task and its
  turn is done, and starts again when you come back. It forgets the conversation when the task moves
  to Done or To Do or is deleted.
- A task in To Do or Done takes no notes for it. The send is refused and your notes stay, so move the
  task first.
- If its shell is slow to start, a send can be refused because the agent is still starting. Your notes
  stay, so send them again.

While it works, the canvas has a line in your theme's accent color all the way around it, its dots take
that color too, and the message box says "Designer is working. Send a message". The bar shows a green
ring beside its name. The line and the dots breathe slowly, and stand still with Animations off. A
PDF shows the line alone. You can draw, pan and send as usual.

When its turn ends the line goes, and the mark in the bar turns amber: an envelope when it is done, and
a speech bubble or a shield when it asks something. None of this follows the task's own agent. With the
view closed, the badge on the **Artifacts** button is green while the Designer works. The task's card
shows the Designer working once the task's own agent has ended its turn. The window's Pause button
stops the task's agent, so it stays gray while only the Designer is busy.

### A served build for the Design agent

A project can name a serve command in `kangentic.json` (`serve`, in
[board config](../settings/board-config.md#serve)). When a task's Design agent starts, Kangentic runs
that command in the task's worktree on a port it reserves for the task and waits up to 5 minutes for
the port to listen. The Design agent then captures the real page with `kangentic_artifact_kit`, and
the build the capture comes from is keyed by the worktree's commit, plus a hash of its uncommitted
changes when it has any.

The Design agent looks at that page in a hidden browser of its own, never in the task's Browser
pane. Your pane keeps its page, its size and its address while a design is drawn, the task's own
agent can use it at the same time, and the Browser button and the card's globe light only for the
task's own browser. The hidden page opens when the Design agent first needs it and closes when its
turn ends. It shares the task's sign-ins: when the app asks the Design agent to sign in, it stops
and asks you to sign in at that address in the task's Browser pane, then tries again.

- The command runs in a hidden shell. It takes no agent slot, and it never makes the task read as
  working or holds an On agent turn end automation. Its processes carry the task's tag, so moving the
  task to Done stops what it left running.
- It stops when the task leaves the column it started in, when the Design agent ends, and when
  Kangentic quits. The next message to the Design agent starts it again.
- When the command exits before the port listens, the next brief tells the Design agent its exit code
  and last 20 lines of output at once, without waiting out the 5 minutes, and asks it to draw Current
  from a screenshot. The next message to the Design agent runs the command again, so a fix to
  `kangentic.json` takes effect without a restart. A project with no serve command gets that
  screenshot line in every brief.

### How it lays out a canvas

**Settings > Artifacts > Design guide** holds the text every drawing agent gets. The default asks for:

- the real screen, with each change drawn in place
- each board drawn real, from the app's own styles, unless its options differ in which screens or steps exist: then it is a gray wireframe, marked with a **Wireframe** chip beside its title, and the option you pick is drawn real in the next version
- one board per decision, with today's screen headed Current and its options beside it: one when the answer is clear, two or three when there are real alternatives, up to five
- a code for every option: A1, A2, A3 on the first board, B1, B2 on the next, so you can answer "A2"
- one option marked **Recommended**
- a quick sketch first, then a save after each pass, so you watch the canvas come together
- a check of every version against what it shows before the turn ends, with a close-up row for a change too small to see at fit size
- a code sample for each option when options differ in code, one table when behavior depends on several conditions, and one board of every state for a screen with more than three
- a live prototype for a decision about motion, which you run with Play. Its options are buttons above the view, and the agent checks it in a hidden page, never in your Browser pane

The guide learns from your notes. When a note is about how the canvas is presented, such as its order,
its size or how much detail it holds, the agent that draws also saves the preference as a rule for every
later design. It writes the rule in its own words and never asks you about it. A rule your note
disagrees with is rewritten, so the latest preference wins. Picks, notes on the app itself and requests
for one design ("show 5 options here") make no rule.

A notification says what changed, in the main window. When the change came from a note on a task, the
task's own window shows it too while popped out. Click it to see the rule in Settings. A note the task's
agent passes on for you never makes a rule. You can also ask for one in a Command Terminal: "add this to
the design guide".

Settings lists each change against Kangentic's own guide, with **Undo** beside it, and **Full text** is
the whole guide to edit by hand. When an update brings a new default guide, your changes stay on top of it.
An agent that already has the guide keeps the one it has. New conversations get the changed one.

A column can give its agent the guide before
the first drawing, with `{{design_guide}}` in the column's message.

## Versions

Each turn of the agent makes one version. Its first save in a turn makes v3, and its later saves that
turn replace v3. A new save shows in place of the one before, and the board that fills most of the view
stays where it is on screen. If that board was settled and moved to the end, or is gone, the next board
takes its spot at the same zoom. With Fit width or Fit view on, the new version is fitted again from the
same spot. A board's own Fit stays on unless that board moved or is gone.

Click the version beside the name to pick another one, or to delete one. **Delete previous versions**
removes every version older than the one showing. A share icon marks the version that is on the web.

**Timeline**, at the top right, steps through the versions with a slider, the pictures, or the Left
and Right arrows. The zoom and the spot hold, so you can see what changed. **Prompt** shows the notes
that asked for that version. Enter keeps the version you are on, and Escape goes back to the one you
started from.

A note sent from an older version starts from that version's files. The result is still saved as the
newest.

You can also give your pick or notes to the task's own agent in its terminal. It passes your words to
the Design agent as a note on the version you mean, and **Prompt** shows "Sent by the task's agent"
under each note it passed on.

## Copy a picture

**Copy** on a board's tab puts that board on the clipboard as a picture, at its own size. To
copy part of one, pick it with Select, right-click it and choose **Copy image**. A card in the
overview and a card in the Timeline have Copy image on a right-click too.

## Publish

**Publish** puts the version on screen on the web, through the Designer. It shows only when the
Designer is one that can publish, which today is Claude. A PDF version has no Publish, because a
published page cannot show a PDF.

It reads **Publishing v4** while the agent works, which can take half a minute, and you can leave
meanwhile. Then it reads **Published v4**. Click it to open the page. The tip names the account it was
published from. The page is private to that account until you share it on claude.ai. If you are
somewhere else when it ends, a toast tells you, and a click on the toast opens the page.

A canvas goes up as one canvas, with every board in order under its title. The whole canvas goes up as
one page with every board on it instead when a board reacts to clicks, keeps moving, plays a video or a
sound, uses a frame or a `<canvas>`, or is very small or very large. Those boards still work there.

Publish another version, newer or older, and the same link shows it. A canvas that went up as one page
stays one page on that link. The link changes only when a published canvas gains a board that needs the
one-page form. The earlier canvas then stays as it was. The Original is never published, and a page you
linked never changes.

## In a window of its own

**Open in new window**, left of Maximize in the task's header, moves the whole task into its own
window, on the same artifact, version and spot. The Artifacts button there switches between the view
and the agent. Closing that window closes the task.

## When something goes wrong

| What you see | What to do |
|---|---|
| A send fails | Your notes come back to the list. Read the reason in the toast, then send again |
| A picture stays in the message box | It could not reach the host, or the agent has not started. Send again once it runs |
| "Publish" fails | The toast gives the reason and has **Retry**. The bar at the bottom opens the agent's terminal, where it may have said more |
| No Publish button | Set the Designer to Claude in Settings > Artifacts |
| A link opens the real page instead of a copy | You can't open it as you are signed in. Sign in or switch accounts there, then press Escape |
| A copied page shows a sign-in page | Press Play, sign in, and press Escape |
| claude.ai did not show its boards in time | The earlier copy stays. Open the overview to copy it again |
| A Markdown artifact from claude.ai opens the real page and saves no copy | That kind cannot be copied. Save its text as a `.md` file and drop the file in |
| The Designer has stopped to ask something (a speech bubble or a shield in its bar) | Click the bar under the message field and answer in its terminal |

## More

- [Settings > Artifacts](settings.md#artifacts) covers the Design agent, the design guide and what
  happens to artifacts when a task is done.
- [Linked artifacts](../integrations/artifacts.md) covers links on a task: how they get there, how
  they open, and the sites Kangentic recognizes.
- [Artifact tools](../integrations/mcp-server/artifact-tools.md) covers what agents save and how.
