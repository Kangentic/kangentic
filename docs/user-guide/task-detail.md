---
type: Guide
title: Task detail and terminal panel
description: The bottom terminal panel (session tabs and indicators, Activity tab, image paste, file drop), the task detail dialog's header pills, kebab menu and Close on Outside Click, the Changes panel (the Pull request section and Send to agent, staging, comments on lines, History graph, scopes, image diffs, per-file windows), the Browser pane, and a completed task's Summary, Changes, Conversation and Usage tabs.
tags: [terminal, dialog, changes, diff, browser]
sources:
  - resource: src/renderer/components/terminal/TerminalPanel.tsx
  - resource: src/renderer/components/dialogs/task-detail/TaskDetailHeader.tsx
  - resource: src/renderer/components/dialogs/task-detail/QueuedPlaceholder.tsx
  - resource: src/renderer/components/dialogs/task-detail/changes/
  - resource: src/renderer/components/PrLink.tsx
  - resource: src/renderer/lib/pr-state.ts
  - resource: src/renderer/hooks/usePrChecks.ts
  - resource: src/main/git/task-changes.ts
  - resource: src/main/git/diff-service.ts
  - resource: src/main/git/remote-presence.ts
  - resource: src/main/changes-comments/
  - resource: src/shared/changes-pick-diff.ts
---
# Task detail and terminal panel

## Terminal Panel

The bottom panel shows terminal output for running sessions.

While the project has no session, the panel folds to a thin strip that reads "No active sessions. Drag a task into a column that starts an agent." The strip has no resize handle. The first session that starts opens the panel at your saved height, or leaves it collapsed if you collapsed it.

### Session Tabs

Each running session gets a tab. Click a tab to switch between sessions. The active tab is highlighted. Double-click a tab to open the corresponding task detail dialog.

Opening a task's detail moves its terminal out of the panel, so that tab disappears while the detail is open - on the board and in the [Agent Monitor](agent-monitor.md#agent-monitor) alike. The other tabs stay where they are. Close the detail and the tab comes back, still selected. When the last tab goes because its detail is open, the panel closes completely and the board takes its space. It comes back when you close the detail.

Each tab shows the same mark as its task's card on the board, so the two always agree:
- **Green ring** - the agent is working. A start with a prompt, such as a card moving into Code Review, opens on it.
- **Envelope** - the agent finished its turn and waits for you.
- **Pennant** - the agent finished its turn and the board stopped the card there.
- **Speech bubble** - the agent asked you a question.
- **Shield** - the agent waits for you to approve a tool or a plan.

The waits are amber. Hover a tab to read what its agent is doing or how long it has waited, with the tab's shell on the line below.

The amber marks replace the previous auto-focus behavior (which switched the panel to the idle session automatically). Auto-focus is still available as an opt-in setting under Behavior > Auto-Focus Idle Sessions, but defaults to off.

### Activity Tab

The leftmost tab shows an activity log - structured events from all sessions. This is a plain list (not a terminal) showing tool calls, idle events, and session state changes.

### Links

Click a URL in a terminal to open it in your default browser. **Ctrl+click** (**Cmd** on macOS, where Ctrl+click is a right click) opens it in the Kangentic browser beside that terminal (the task's, or a Command Terminal's) instead, showing the browser if it is hidden; keyboard focus stays in the terminal. A browser you popped out into its own window takes the link there, and that window comes to the front. Settings > Behavior > Links swaps the two, so a plain click opens the Kangentic browser. A terminal with no Kangentic browser beside it (the bottom panel, the Workflows pane, or a project with the browser switched off) opens the default browser on either click. A PR pill and a task's artifacts open the same way. A plain click opens a link only in the terminal you are already typing in: the click that brings a terminal forward opens nothing, and neither does a drag across a link, which selects text. Ctrl+click on a file path that exists shows it in your file manager, with `:line` read and ignored; a plain click on a path does nothing. A link underlines under the pointer, and after a moment a tip lists what each click does. A link whose text is not its address (Claude's status line "canvas" link) also shows the address it opens. Paths in a session on a remote host do not link, and neither do network shares.

### Clipboard Paste

Press **Ctrl+V** (Cmd+V on macOS) in the terminal to paste. Text on the clipboard is pasted directly. If the clipboard contains an image (and no text), the image is saved to a temporary PNG, capped at a 2000px long edge so a 4K or 5K grab does not land on disk at full size. The cap costs no detail - it sits at the point above which the extra pixels are discarded before an agent ever sees them. Saved pastes are pruned by age and count, so the temp directory no longer grows for the life of the install. The saved file's path is then pasted into the terminal the way a native terminal delivers a dropped file: as a bracketed paste when the program in the terminal asked for one, as plain text otherwise. With Claude Code in the foreground, the pasted path becomes an `[Image #1]` chip and the image lands in your next message directly, with no `Read` tool call and no extra model round trip; Claude still knows the file's path on disk. Kangentic's own capture is more reliable than the CLI's clipboard reader, which can silently miss a Windows Snipping Tool image. Gemini CLI and OpenCode attach the pasted capture the same way. Agents that do not attach from a pasted path receive the quoted path as text. At a plain shell prompt the quoted path is inserted as text and nothing runs. Paths are automatically quoted for the active shell (PowerShell, bash, cmd, WSL, etc.).

### File Drop to Terminal

Drag files from your file manager onto the terminal to insert their file paths into the active session. Every dropped path is delivered as a paste, the same way a native terminal delivers a drop. With Claude Code in the foreground, a PNG, JPEG, GIF, or WebP file becomes an `[Image #N]` chip, one per file, and the images land in your next message directly. Gemini CLI and OpenCode attach PNG, JPEG, and GIF drops the same way. An image in a format the agent does not attach from a path (a BMP, an ICO) is converted to a PNG copy first, saved next to the clipboard captures, and that copy is what gets pasted, so it attaches too. An SVG, or a file whose bytes are not an image, gets an explicit "Read this image: ..." instruction under Claude Code (Claude reads SVG markup with its Read tool) and the bare path under other agents. Any other file is inserted as its bare file path. Paths containing spaces are automatically quoted. Dropping several files inserts them separated by spaces. A visual overlay appears when files are dragged over the terminal area.

A drop while the agent is waiting at a permission prompt or a question inserts nothing, because the prompt would take the path as its answer. A "File not sent" toast says so. An approved tool call keeps that state until it ends, so a drop during a long approved command is refused too: drop the file again afterwards.

Two shell-specific limits apply to a dropped or pasted image on Windows. Under Git Bash the path is converted to `/c/...`, which Claude Code (a Windows process) cannot open, so the image arrives as text; WSL's `/mnt/c/...` form reads fine. Under a Unix-style shell a file name containing an apostrophe is quoted with `'\''`, which the path scan cannot undo, so that file also arrives as text.

### Resize

Drag the panel divider to resize. The terminal resizes to match. Resize events are debounced to prevent output corruption.

## Task Detail Dialog

Click a task card to open the detail dialog. From here you can:

- View the task's **display ID** (e.g., `#42`) in the header - click it to copy to clipboard
- See the task's **priority** as a level meter at the start of the row under the description, ahead of its label pills, when a priority is set. The header carries no priority badge. The board card draws the meter in its title row instead, and the Task tab's Priority and Labels settings, which hide them on cards, do not change this row
- View **Markdown-rendered descriptions** with full GitHub Flavored Markdown support (tables, task lists, strikethrough, links)
- Edit the task title, description, priority, and labels (type `@` in the description field for file path autocomplete)
- View and manage attachments of any file type (drag-and-drop files onto the dialog, or paste from clipboard)
- Right-click an attachment thumbnail to copy the image to clipboard
- Click any attachment thumbnail to open a full-size preview modal (press Escape to close)
- See the full terminal output (takes the terminal from the bottom panel, whose tab for this task disappears while the detail is open)
- View session status, usage stats, and model info
- Pause or resume the agent session using the circular play/pause button in the header. Pausing also closes the detail window, so you do not have to dismiss it separately; the session stays paused and resumable from the board
- Run shortcuts from the header bar (configurable pills that launch external tools)
- Open the **Commands & Skills** popover to browse and run Claude Code commands (`.claude/commands/`) and skills (`.claude/skills/`) from the project directory. Search by name, navigate with arrow keys, press Enter to invoke.
- Open the task's transcript in the read-only [conversation viewer](knowledge-graph.md#the-conversation-viewer) via the **View conversation** pill (speech-bubble icon). Muted until the task has session history, live or historical. A task opened from the Agent Monitor has no View conversation, since the viewer opens on the board.
- Open the linked **pull request** from the Changes panel's **Pull request** section: the icon at the right end of its header opens the PR, and its tooltip names the PR's number and state. The task window draws no pull request pill. The task card does: its number, one glyph for its state, and the state's tint. Green is ready (clicking Merge right now would succeed, a stronger claim than "no conflicts") or open; sky is checks queued or running, with a slow pulse on its edge; amber is blocked by a review or branch rule; red is a failed check or a conflict, the two things an agent can fix; grey is draft or closed; purple is merged. The pill's tooltip names the state. See [PR connector model](../integrations/pull-requests/connector-model.md#merge-readiness) for what each verdict promises and which Git settings change it.
- A badge on the **Changes** button shows what its checkout needs next: a red cross for a problem on the PR (a failed check or a conflict), a commit mark for uncommitted files, or an up arrow for commits that are not pushed (none for a branch whose changes are already in its base). One badge shows, the first of those that is true, with the panel open or closed. The button's tooltip lists each one with its count. A playing mark on the **Browser** button means its page is live.
- Access the kebab menu (three-dot icon) for additional actions:
  - **Edit** - switch to edit mode for title and description
  - **Open worktree** / **Open project folder** - open the task's directory in your file manager; the label names which one it is
  - **View conversation** - same as the header pill
  - **Pull from** the base branch - fetch it and fast-forward the task's branch to it
  - **Commit...**, **Push** (**Publish branch** the first time) and **Create pull request...** - see [Commit, push and create a pull request](#commit-push-and-create-a-pull-request). Each shows when there is something for it to do.
  - **Refresh pull request** and **View pull request** - read the linked pull request's state again, or open it. Both show once a PR is linked. PR URLs are populated automatically when an agent runs `gh pr create` or `gh pr view` (GitHub), explicitly via the `kangentic_create_task` / `kangentic_update_task` MCP tools (any platform), or manually through the PR URL field in edit mode. Those, and Create pull request, are the only ways to link a PR: writing a PR URL into the task description does not link it, so you can cite another task's PR as background without it being mistaken for this task's own. Also a clickable badge on the task card.
  - **Commands & Skills** - submenu of available Claude Code commands and skills (same as the header popover)
  - **Pause / Resume session** - manually suspend or resume the agent (pausing closes the detail window, same as the header button)
  - **Move to** - submenu listing all other columns as move targets
  - **Archive** - move the task to Done and archive it
  - **Delete** - permanently delete the task, session, and worktree

**Closing by clicking outside.** Task-detail windows are modeless, so clicking empty space outside one closes it. The rule is a denylist, not an allowlist: a control, a task card, or a running terminal still acts on your first click, so clicking outside never costs you a click you meant for something else, and overlays mounted outside the window shell (the settings panel, palettes, dialogs) never dismiss it either. Set the policy at **Settings > Behavior > Windows > Close on Outside Click**: `Off`, `Single Window` (only when one is open), `Focused Window` (the default), or `All Windows`. Closing a window never kills its session; the agent keeps running and reattaches when you reopen the task.

**Closing with unsaved edits.** Closing a window while its edit form has unsaved changes (the X, Escape, Mod+Shift+W, a middle-click on the header, or a click outside) asks first. **Save** writes the edits and closes the window, even when the task's agent is running. **Discard** drops them and closes. **Keep editing** returns to the form. Enter picks the focused button, and focus starts on Save. When the custom branch name is invalid the form cannot save, so the prompt offers only Discard and Keep editing. Mod+S in the form saves the same way its Save button does.

### Queued task

A task waiting for an agent slot has no terminal yet, so its window shows its place in line. The heading says **Next in line**, or how many tasks go first ("2 tasks ahead"), with a count of the waiting tasks beside it ("1 of 2"). Under it, one line says why the task waits and leads to the setting: "Merge runs one agent at a time" opens the Column Manager on that column, and "Up to 8 agents run at a time" opens Settings. In an Agent Monitor window the Column Manager cannot open, so that line is plain text.

The line itself is one connected track. The running task comes first, with its activity mark in its row, and its row turns amber when the agent is waiting on you, since everything behind it waits too. This task is lit in blue and numbered, and the tasks behind it follow. A row opens its task. The Max concurrent sessions line starts at the first waiting task and leaves out tasks a full column holds back, since those cannot take a free slot.

The **Changes** pill works while a task waits and opens beside the line. The bottom bar shows the agent, model and effort the task will start with, read only: pause the task to change them. A model or effort change made another way, such as an agent's `kangentic_update_task`, reaches the waiting start, so the task starts with it.

### Changes Panel

The Changes tab in the task detail dialog is where you review the task's work, stage it, and tell the agent about lines. It is split horizontally: a left rail (the changed-file list, with collapsible **Pull request** and **History** sections pinned at its bottom) and the diff pane on the right, divided by a resizable divider. The rail sizes itself proportionally, so expanding the panel widens filenames instead of leaving a narrow rail stranded in a wide window; drag the divider to override that, and double-click it to go back to the default. In a narrow panel the rail gives up width first, so the diff pane keeps at least 240px until the rail reaches its 160px floor.

#### Commit, push and create a pull request

Under the panel's header, one line names the next step and has its button: **Commit** with changed files, **Publish branch** for a branch that was never pushed, **Push** with commits that are not pushed, and **Create pull request** for a pushed branch with no PR. With nothing to do, the line is not there. The window's menu has the same actions.

**Commit** opens a dialog with the message. Nothing staged commits every change; with files staged, only those. With an Automation agent set up, it drafts the message as the dialog opens, and the sparkle drafts another. **Push after committing** keeps its last position. **Create pull request** opens on the task's title and its base branch. The branch it goes into is the picker in the subtitle, the sparkle drafts a description, and **Draft PR** keeps its last position.

#### Stage, unstage and discard

The **Working** view lists **Staged Changes** above **Changes**, each with a count. A file with edits in both shows in both, and opening it from one group shows that group's diff: Staged Changes against the last commit, Changes against what is staged. The icon on each group's header stages or unstages the whole group.

On the commit line, **Stage file** sits left of Commit and stages the open file; with a Staged Changes file open it reads **Unstage file**. Ctrl-click (Cmd-click on macOS) picks more rows in one group and Shift-click picks a run, and the button then reads **Stage 3 files**. Once something is staged, the line says how much ("2 of 5 files staged"), and Commit commits only that.

Right-click a file for the same Stage or Unstage, and in Changes for **Discard changes...** at the bottom of the menu. Discard asks first, and says where the file goes back to: its staged version, the last commit, or, for a new file, nowhere (it is deleted). If the file changed after the confirm opened, the discard is refused and the file stays as it is. Staging works while the agent is mid-turn, and is off only while a commit or push runs. The Branch view and a selected commit have no groups and no staging.

#### Comment on lines for the agent

Click a line number in the diff to pick that line, drag down the numbers or Shift-click to pick a range, and a field opens under the last picked line. Type what you want and press Enter (Shift+Enter adds a line, Escape closes it). The agent gets your comment with the picked lines as a small diff, the file, the branch and the view. A pick longer than 800 characters goes to a file the message @-mentions instead. With an agent running, the comment appears in its terminal. With none, it is held for the task's next agent and a toast says so. Dictation works in the field like any other text box. Comments are not offered on a Done or archived task, or in a Command Terminal.

Kangentic runs git itself, with your hooks, and never force pushes. When a step fails in a way an agent can fix (a hook, a rejected push), the failure goes to the task's agent with your message, so it can fix the cause and finish. With no agent running, it is held for the next one. A failure only you can fix (the network, a sign-in, a missing `gh` or `az`) is a toast, and the dialog stays open with what you wrote. The actions are off while an agent is mid-turn, and Commit is off while files have conflicts.

The panel's header names the branch and how far it is ahead of and behind its base. A branch whose changes are already in its base, such as one whose pull request was squash-merged, shows only how far it is behind, and offers no Push, Publish branch or Create pull request. The last commit is not repeated there: History lists every commit. The linked pull request is not there either: it has a section of its own in the rail.

A live task with no worktree of its own shows the project folder, on whatever branch it has checked out. Its header then starts with a **Project folder** chip, so a branch you see there is not mistaken for the task's own.

The rail's **Pull request** section, above History, is the task's linked PR: what needs fixing on it, and its CI checks, on GitHub and on Azure DevOps (its build and status policies). Its header shows one count. While the PR has something to fix, that is a red count of them: each failed check, plus one for a conflict. Otherwise it reads passed of total, skipped checks counted in neither: a grey spinner while checks run and a green check when all passed. While the section is open, a clock stands in for the spinner, because the running rows spin below it. The icon at the right end of the header opens the PR in your browser, and its tooltip names the PR's number and state.

Open, the section lists one level of rows: a **Conflicts with main** row when the branch conflicts, each failed check (named "CI / UI Test (10/11)" with its workflow faint), **Send to agent**, the checks still running, and the passed ones as one line. Every row opens its check in your browser, and shows an open icon while the pointer or keyboard focus is on it; the passed line opens the PR's checks page. A PR whose repository runs no checks, and which has no conflict, shows the header alone. A task with no PR has no section.

**Send to agent** hands the task's agent every failed check, with the tail of each one's log, and the conflict: a lead line saying what to fix, then each check with its link and its log cut to the last error. Logs come from `gh` for a GitHub Actions job and from `az` for an Azure Pipelines build; a check with no readable log (a status from an outside service) goes as its link and "No log". With an agent running, the message appears in its terminal, which is the confirmation, so no toast shows. With none running, the message is held for the task's next agent and a toast says so.

**Pull request** and **History** start collapsed, because open together they push the file list out of the rail. Opening or collapsing either is one choice remembered for every task, not per task. The exception is a PR with something to fix: Pull request is then open without being asked, so the mark on the Changes button leads to the rows it stands for. That is not saved as the remembered choice. Collapse it and it stays collapsed until you close the panel or the fixes are gone, and with nothing to fix the section follows the remembered choice again. History's header row keeps a live commit count while collapsed.

The **History** section lists the branch's commits as a graph (a visual DAG: commit nodes down a vertical axis, lane columns for parallel branches, and edges to each commit's parents). Each commit row shows the short SHA, subject, author, and relative time; the branch tip is marked `HEAD`, and the base branch and a linked pull request's head commit are marked with tone dots (hover for the full label). A commit the repository's remote already has carries its short SHA as a link: click it to open the commit on GitHub or Azure DevOps, and click anywhere else on the row to select it. The graph reads git directly (no session required), refreshes live as you commit or the branch's refs change, and is capped at the most recent 200 commits with a note when older commits are trimmed. A history with several parallel lanes is cramped at rail width; pop the whole panel out into its own window to read it comfortably.

With no commit selected the rail shows the branch's changes: it lists changed files with insertion/deletion counts in an aligned column and a checkbox to mark each one **viewed** (a viewed row dims, and the header keeps a running viewed/total count with a progress fill under it), a scope selector picks which changes to diff (**Working**, the uncommitted edits in their Staged Changes and Changes groups, or **Branch**, the whole branch against its base), and a base-branch label shows whether the branch diverged from the default base or a custom one. Sort the list by name, status, size, or extension from the sort menu, and switch between the tree and a flat list; sorting a flat list by status groups it under status headings, except in the Working view, whose groups already split it. Click a file to view a side-by-side or inline diff on the right. Toggle between split and inline view modes using the button in the toolbar. When there is nothing to review, the diff pane says so and names the scope it searched, so an empty **Working** view reads as "No uncommitted changes" rather than looking broken next to a History section full of commits.

**Selecting a commit** in the History section scopes the detail pane to that commit's own diff (`<oid>^..<oid>`) instead. A bar the height of the scope selector takes its place, so nothing below it moves: it names the commit's hash and subject, tinted like the selected row. Its x, or Escape, goes back to the scope you were on. Escape yields to whatever is nearer: an open menu closes first, and a focused text field such as the file filter keeps the key.

Right-click a file for its menu, in four groups: open it (in your editor, or its diff in a new window), stage or unstage it and its history, copy its path or show it in Explorer, Finder or the file manager, and last, Discard. **View history** opens a popover listing the commits that touched that file (`git log --follow`); selecting one jumps the detail pane to that commit.

The diff toolbar's **View options** menu collects the rendering choices as named, checkable items rather than icons you have to hover to identify: ignore whitespace, collapse unchanged regions, wrap long lines, and render inline when the pane is narrow. All four are app-wide preferences shared with **Settings > Changes**, and the menu's **Open settings** item jumps straight there. The same menu carries the **blame** toggle (off by default, per file, never remembered), which annotates each line of the modified editor with its short hash and author via a left-gutter column, with the full hash/author/date on hover. Blame reflects the file's current working-tree content, so it is unavailable while browsing a historical commit and for a file open from **Staged Changes**, and for binary or deleted files, which have no current content to annotate. The menu stays reachable even with no file selected, so you can set up how diffs render before there is anything to review.

A markdown file opens on its text diff, and the eye button renders it the way GitHub shows the file. The HTML a README carries renders too: centered headers, badges, `<picture>` screenshots. Anything GitHub strips (scripts, styles, event handlers) is stripped here, and HTML comments are hidden. A `<picture>` written for light and dark follows the app's theme rather than the system's. Images named by a relative path load from the same revision as the diff. A relative link to a file in the list opens that file, on its rendered view when it is markdown or an SVG, and a `#section` link scrolls to that heading. In a file's own window, such a link opens the linked file in a window of its own, on its diff. A link to a file the list does not hold is plain text, and its tooltip says the file has no changes in this view. Links to websites open in your browser. GitHub alerts (`> [!NOTE]`, `> [!WARNING]` and the rest) render as alerts, and fenced code is highlighted in the language its fence names.

Images open as pictures. A changed PNG, JPEG, GIF, WebP, BMP, ICO, or AVIF shows its old and new versions. An SVG opens on its text diff, and the eye button in the toolbar previews both versions as images; an SVG that `.gitattributes` marks binary opens straight into the images. A row under the images picks how to compare them: **Side by side** (it reads **Stacked** when the layout toggle is set to inline), **Slider** to drag a divider across the two, **Overlay** to fade one into the other, and **Diff** to paint the changed pixels over a faded copy of the new image and report what share of pixels changed. The choice holds while you step through files, and the next-change keys roll from one image to the next. A bar above that row lists each version's dimensions and file size, and dimensions that changed are highlighted. An added or deleted image shows its one version. A version over 10 MB shows its size instead of the picture, and a Git LFS pointer or data that is not an image is labeled as such. A version that could not be read says so, and Diff reports that it could not compare when the combined canvas holds more pixels than a 4096 by 4096 one (about 16.8 million).

**Double-click a file** (or pick **Open in new window** from its right-click menu) to detach that one file's diff into its own OS window - read it full-screen or on a second monitor, and open several files side by side to compare them (one window per file; double-clicking the same file again focuses its existing window). The window opens maximized by default; un-maximize for a floating window, and once you resize, move, or maximize one, that becomes how every later diff window opens. Up to 8 file windows can be open at once; opening a 9th shows a toast asking you to close one first. The window is read-only, follows your diff view options (split/inline, whitespace, collapse-unchanged, wrap long lines, inline-when-narrow), live-updates as the file changes, shows an empty state if the change is reverted while it is open, and closes with its own window controls or **Escape**. Available in every file list (both Working groups, Branch, and a commit's files) except the Command Terminal's Changes view, which has no task to scope the window to.

The panel persists its expanded/collapsed state, selected file, selected commit, the diff scope, which files you have marked viewed, History's height, and the divider positions across dialog reopens. Those are per-task; whether Pull request and History are open, and the View options above, are app-wide.

Each file also remembers where you had scrolled it. Open a file for the first time and it opens centred on its first change; leave it and come back and it returns to where you left off. That memory is per task and per diff scope, and it is held in memory rather than in the database, so it lasts as long as the app is running and a restart puts every file back on its first change.

The whole panel can also detach into its own OS window - click the pop-out icon in its header - not just a single file's diff. Unlike the properties above, this is not preserved through a close: while the window is open the header pill still reads **Hide changes**, but closing the window leaves the panel closed instead of restoring it inline; click **Show changes** again to reopen it.

A task's detached windows close on their own when the task's work ends. Moving it to Done, resetting it to To Do, sending it back to the backlog, unarchiving it into To Do, deleting it, or deleting its project closes its Changes window, its file diff windows and its Browser window. Pausing a task, or moving it to a column that does not start an agent, leaves them open.

The Changes panel is available for all tasks, whether or not worktrees are enabled. It uses `git merge-base` to show only branch-specific changes, excluding upstream commits. When the commit git recorded as the branch's starting point is newer, the panel diffs from that instead. That keeps a branch cut before the base branch's history was rewritten from showing the rewritten history as its own changes. The same fork point measures the lines and files a task changed. A repository with no commits yet has no fork point at all, so the panel diffs against the empty tree and lists every staged and untracked file, until the first commit.

When the dialog is open, it claims the terminal session and the bottom panel drops that task's tab. Any other running session keeps its tab and its live terminal; the panel only collapses once nothing is left in it. Closing the dialog returns the tab, still selected.

### Browser Pane

Tasks can host an embedded browser inside the task detail dialog. Use it to preview your dev server, capture screenshots with annotations, and submit framed prompts back to the agent without leaving Kangentic. Each task gets its own persistent webview partition (cookie jar), so two tasks logged into dev servers on the same localhost host don't clobber each other's sessions. Non-localhost logins are shared: signing into an identity provider (Google, GitHub, your SSO) in one task's pane carries to the project's other tasks through a per-project identity jar, so you sign in once per project rather than once per task. Holding two different accounts at the same provider across tasks at the same time is unsupported; the Clear Browser Data action wipes every jar, identity included.

Settings > Browser turns the pane on or off for a project and holds the project's default URL, which is saved the first time you navigate the pane. Clear browser data is there too.

Agents can drive the pane themselves through the `kangentic_browser_*` MCP tools (navigate, screenshot, DOM queries, click, type, eval), governed by the [Browser automation](settings.md#browser-automation) settings tab. An agent can also open and close its own task's pane rather than waiting for you to do it. It never shows, raises or focuses a window to do so: with the task's window closed, the pane runs out of sight, and opening the task shows it on the same page.

**Hiding the pane is not the same as closing it.** The Browser pill only hides: the page stays loaded so you get it back exactly as you left it, which also means the agent driving it is never interrupted by you reclaiming the space. Closing the task's window while its agent is still running keeps it the same way. A loaded page costs real memory (roughly 120 MB, more for a heavy app), so when you are genuinely finished with a task's browser, use **Close browser** in the pane's toolbar, or the same item in the task menu when the pane is hidden. That ends the page and frees the memory. The task's URL is remembered either way, so showing the pane again reopens the same address on a fresh page. While a task's browser is loaded, its Browser pill shows a green dot and a green globe appears on the task's card. If the page stops (it ran out of memory, or crashed), the pane covers it with **This page stopped**, the reason, and a **Reload** button. While it is stopped the pill's dot is a red X and the card's globe is red, so you see it even with the pane hidden. A successful load clears both.

| Action | Shortcut |
|--------|----------|
| Zoom in | **Ctrl+=** / **Ctrl++** (or **Ctrl+wheel up** inside the page) |
| Zoom out | **Ctrl+-** (or **Ctrl+wheel down** inside the page) |
| Reset zoom to 100% | **Ctrl+0** |
| Reload page | **F5** or **Ctrl+R** (outside the embedded page) |
| Select element | **Ctrl+Shift+C** (**Cmd+Shift+C** on macOS), also while a note has focus |
| Draw on the page | **Ctrl+Shift+D** (**Cmd+Shift+D** on macOS), also while a note has focus |
| End Select element or Draw | **Esc** |
| Undo the last mark | **Ctrl+Z** in an empty note, or with focus outside the notes |
| Start the next annotation | **Enter** in an annotation's note |
| Send every annotation | **Ctrl+Enter** in any note |
| Send the capture to the agent | **Enter** in the note field, while nothing is annotated |

Zoom snaps to a Chrome-compatible ladder (25%, 33%, 50%, 67%, 75%, 80%, 90%, 100%, 110%, 125%, 150%, ... up to 500%). Ctrl+wheel zoom inside the webview uses a smoother multiplicative step but stays clamped to the same range. The toolbar shows a zoom pill with the current factor, plus dedicated zoom-out / reset / zoom-in buttons.

#### Annotations

To point the agent at several things at once, annotate the page. A small bar floats over it with **Select element**, **Draw** and **Undo**; drag it by its grip to any corner, and the corner is kept for the project. A mode stays on until you press Esc or its button again.

An annotation is one note and everything it points at: any number of selected elements and drawings. Every element you select and every stroke you draw goes into the active annotation, and a number badge marks each one on the page. Selecting an element the annotation already holds takes it out again. Strokes that touch, such as an arrow's shaft and head, are one drawing with one badge.

The first mark turns the note row into a list of annotations, and anything you had typed becomes the first one's note. Write or dictate the note for each annotation, then press Enter or click **New annotation** to start the next. Click a row, or a badge on the page, to go back to an annotation. A row's summary opens what it holds, so one element or drawing can be removed while the rest stay. The header folds the list. You can make up to 20 annotations per send.

**Send** sends every annotation in one prompt, numbered to match the badges, with a screenshot. An annotation that has scrolled out of view, or that you made on another page, goes with a picture taken when you made it. Annotations are saved as you work, so a failed send, a page load or a restart loses nothing; a send that lands clears them.

While Draw is on, keyboard focus stays in the note you are writing, so what you type or dictate while you annotate goes with the marks. Clicking into the terminal still moves focus there.

Keyboard shortcuts are scoped to the browser pane: they fire when the mouse is over the pane or focus is inside it, so Ctrl+0 from elsewhere in the app does not interfere with anything else. Enter and Ctrl+Enter act only inside a note, so the page keeps its own Enter.

## Completed task view

Clicking a completed task opens the completed task view. A strip under the title reads when the task started (its first move out of To Do) and ended (its move into Done), the elapsed time between them, Active (how long an agent was working) and Waiting (how long an agent waited on you, approvals and questions included), the lines and files it changed, its pull request, and its cost, then Completed, or Exited with the code when the agent's last run ended with an error. Waiting's tooltip says how much of the wait was on an approval. A task from before activity tracking (2026-07-23) shows Agent runtime, how long an agent ran summed over every conversation, in place of Active and Waiting. The strip stays on one row: on a narrow window the dates drop their time first, then the status keeps only its icon, and at the narrowest the three spans read in a short form, with the full value in each tooltip. Under it are five tabs, Summary, Changes, Conversation, Usage and Description; the arrow keys, Home and End move between tabs.

- **Summary** shows the task summary when the Knowledge Graph has written one. Otherwise it says why, with an Open Settings button where a setting is the reason: pending, what summaries still need (an agent, or its model), Task summaries off, or indexing off. The agent's last message shows in its place. Route draws each column the task worked in, in board order and sized to its time there, and a column it came back to with two or more stays of a minute or more lists each stay with its date. With activity tracking, a timeline above the columns shows the task's whole span on one lane: the agent working, waiting on you, waiting on an approval (hatched), or no agent running, over a strip in each column's color. Hover the lane for the column, time and length of the stretch under the pointer. A gap under 90 seconds draws in the color of the stretch before it, but its length counts toward neither, so the tip and the legend agree. A wait or a stretch with no agent longer than two hours folds to a short break marked with its real length. The legend beside the card's title totals each kind, and a column's tooltip adds its active and waiting time. Click a column to open the Conversation tab on that column's part of the conversation, or a stay to open it at that stay. Commits lists the commits the Knowledge Graph linked to the task; click one this clone has to open the Changes tab on it. Files changed is read from git: each file with its status and lines, biggest change first, in two columns that scroll past about eight rows. Click a file to open the Changes tab on it. When git has none of the task's commits, Files changed falls back to the files the agent's tools wrote, as text.
- **Changes** is the [Changes panel](#changes-panel) over the task's commits, read from git rather than a checkout, so it works after Done removed the worktree. When the commits landed one after another on the base branch (or the branch was never merged), the rail lists the files of the whole change and History lists the commits; select one to narrow the list to it, and its x or Escape goes back to all changes. When the commits are scattered among other work, there is no single diff of them: the rail lists every file they touched, the diff area asks you to select a commit, and clicking a file opens it in the newest commit that touched it. A task with nothing to show says why in one line: no commits for the task, indexing off (so no commits are linked), or commits this clone does not have.
- **Conversation** is the [conversation viewer](knowledge-graph.md#the-conversation-viewer)'s own body: the same column tabs, search and messages, inside the window. It works wherever the window is open, the Agent Monitor included.
- **Usage** has three cards. Runs lists each run of an agent in the order they started, with the columns it ran in, its conversation as a short ID, when it started, its model, effort and permission mode, its compactions, its own active and waiting time, and its cost. A task from before activity tracking shows each run's runtime instead, and a run with no recorded activity in a tracked task shows its runtime under Active, with a tooltip saying so. The Total's Active and Waiting are the task's own, the strip's figures, so they can differ from the rows' sum. Two runs with the same ID continue one conversation, and an isolated column such as Code Review has its own, its ID led by the split icon that marks an isolated session everywhere; click an ID to copy it in full. A resumed conversation reports a running total, so each run shows only what it added and the Total matches the strip. A run whose agent exited with an error is marked beside its start time, since the strip's status reads only the last run. Models and tokens lists each model's turns and its fresh input, cache write, cache read and output tokens, with subagent work on its own row; with indexing off it falls back to each model's input and output from the session totals. Background calls lists each automation a condition check was asked about, one row per automation, and each call with no automation behind it (a title, a task summary, a terminal name), with its column, model, effort, runtime, cost and tokens, ten rows at a time. Its Outcome reads Ran when the automation ran, Skipped when its condition was not met or a later gate stopped it, and Error when the automation failed or was interrupted, or the check never answered; hover the Outcome for the reason. One check can answer several automations, so the Total counts each call once. A failed check that repeats later in the same visit adds no row. Click a header in any of the three cards to sort by it: a right-aligned number starts highest first, and text or a date starts A to Z or oldest first, a second click flips it, and a third returns the card's own order. Shift+Click adds a tie-break. A row with no value sorts last, and the Total stays at the bottom.
- **Description** is the task's description, labels and attachments.

Each run's tool call count opens a table that breaks its calls down per tool name, and the Total's opens the same table for the whole task, so its rows add up to the tool call count: Calls, then Time and Avg when durations were measured, Tokens when the agent can estimate them from its transcript, and a Failed column when any tool was interrupted. Time is each tool's own run time. Calls that waited for your answer or approval are left out of Time and Avg, and the Time header's tooltip says how many. Tokens estimates how much of the conversation each tool's output took up; it is not billed usage, and today only Claude provides it. Every column except Failed sorts on click, and the default is Calls, most first. The tool-call count in a running task's context bar opens the same table for that session. It counts every run of the session, so it does not drop to 0 when the session resumes after an app restart or a pause. A Code Review column that runs in its own session keeps its own count. Tokens for a run that ended when the app quit are filled in from the agent's transcript after the session resumes. Cost / input / output columns appear only for adapters that emit per-tool telemetry. The Done column also supports searching completed tasks by title and sorting by date, cost, tokens, or agent runtime.

Changes come from git on your machine, with or without a pull request: each time a session ends, Kangentic measures the task's branch against where it left its base. Once the pull request is merged, or the task is archived with a measurement already stored, it keeps that measurement, so a branch reset after the work landed does not overwrite it. When the completed task's commits resolve to one range, the strip shows that range's lines and files instead, the same numbers the Changes tab lists.
