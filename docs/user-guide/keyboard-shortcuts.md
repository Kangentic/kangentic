---
type: Guide
title: Keyboard shortcuts
description: Every default shortcut by area (general toggles, terminal and project cycling, task detail, description editor, window snapping and dragging, terminal copy and paste), which ones are rebindable in Settings > Hotkeys, and which are fixed.
tags: [shortcuts, hotkeys, keybindings]
sources:
  - resource: src/shared/keybindings/keybindings.ts
    title: KEYBINDINGS
  - resource: src/renderer/hooks/useCycleShortcuts.ts
  - resource: src/renderer/utils/cycle-targets.ts
---
# Keyboard shortcuts

Every shortcut is declared in a central registry, and nearly all are **rebindable** under Settings > Hotkeys, where each can be bound to a key chord or a mouse button (middle or side buttons). A click on a link is not a shortcut: it opens the browser chosen under Settings > Behavior > Links, and Ctrl or Cmd click opens the other. Hotkeys also flags conflicts and combos already claimed by the OS or another app. The description-editor keys below are the exception: they are **fixed**, because they are the platform conventions for text formatting. Fixed keys are still listed in Hotkeys for reference, just not editable. `Mod` below is Cmd on macOS and Ctrl on every other platform. `Ctrl` is the Control key everywhere, macOS included. The cycle keys use it because macOS keeps Cmd+Tab and Cmd+\` for itself.

The cycle keys work while a terminal has focus, and the agent loses nothing: the terminal sends Ctrl+Tab as a plain Tab, and Claude Code binds neither Ctrl+Tab nor Ctrl+\`. They do nothing while a dialog, Settings, Quick Find, the Agent Monitor, the Knowledge Graph, Usage Stats, the Workflows page or the Announcements page is open, and a terminal inside one of them, such as an Agent Monitor terminal, never receives them either, so a press there cannot reach the agent as Tab or Shift+Tab. On macOS, the system's automatic window tabbing can claim Ctrl+Tab ("Show Next Tab") before the app sees it. If Ctrl+Tab does nothing there, rebind it in Hotkeys.

General:

- **Mod+Shift+S** - Toggle the settings panel
- **Mod+Shift+U** - Toggle the Usage Stats dashboard
- **Mod+Shift+A** - Toggle the Knowledge Graph (a map of what this project's conversation index has learned)
- **Mod+Shift+M** - Toggle the Agent Monitor (every running agent, across all projects)
- **Mod+Shift+B** - Switch between Board and Backlog view
- **Mod+Shift+L** - Open the Workflows page; pressed there, go to its list
- **Mod+Shift+E** - Toggle the project sidebar
- **Mod+Shift+J** - Toggle the bottom terminal panel. It does nothing while the project has no session
- **Mod+Shift+P** - Toggle the Command Terminal window; does nothing on the Monitor, Graph, Usage and Workflows pages
- **Mod+Shift+B** inside the Command Terminal - Show or hide the focused terminal's Kangentic browser (a separate binding from the task window's, listed under General in Hotkeys, beside Toggle Command Terminal)
- **Mod+Shift+T** inside the Command Terminal - Show or hide the focused terminal's shell pane, starting a shell the first time (a separate binding from the task window's)
- **Ctrl+Tab** - Go to the next terminal in this project: each running agent in the order the bottom panel lists it, then each Command Terminal terminal. A workflow's own agent is skipped, so is an agent whose task window is in the detached Agent Monitor, and so is a project whose Command Terminal is popped out into its own window. From Backlog it switches to the board first. It lands on the agent's task window when one is open, and otherwise on its panel tab. With the panel hidden in Settings, or while a paired phone streams that agent, it opens the agent's window
- **Ctrl+Shift+Tab** - Go to the next terminal in any project, walking projects in sidebar order and switching project when the next terminal is in another. When its card is on another board of the project, that board opens
- **Ctrl+\`** / **Ctrl+Shift+\`** - Open the next / previous project in sidebar order, collapsed groups included. The backtick key is matched by its position, so it is the same key on layouts where it types another character
- Previous terminal in this project / in any project - Listed in Hotkeys as "Not set" for you to bind. Shift already picks the scope on the Tab keys, and Ctrl+Alt+Tab belongs to the Windows task switcher
- **Mod+Shift+F** - Open Quick Find (cross-project search palette)
- **Mod+F** - Find on board (focuses board search; opens Quick Find when not on the board). While a terminal has focus it opens that terminal's find bar instead (see Terminal)
- **Mod+N** - New Task on the board
- **Mod+S** - Save the open form the same way its Save, Create or Done button does: New Task, New Backlog Task, the task edit form, the Column Manager and the dialogs it opens, Rename workflow, the workflow agent prompt, Connect Asana, Connect Jira's token and password steps, Connect Linear's API key step, and Connect GitLab's token step. With one dialog over another, the one on top takes the key. Does nothing while that button is disabled. In the task edit form, a To Do task's window closes and a task with a running session goes back to its terminal
- **Escape** - Close any open dialog or the search palette. A task edit form with unsaved changes asks to save first

Task detail (whichever panel is open):

- **Mod+Shift+M** - Maximize the command terminal, the task detail dialog (view or edit mode), or a create dialog (New Task / New Backlog Task)
- **Mod+Shift+W** - Close the command terminal, the task detail dialog, or a create dialog (New Task / New Backlog Task). Escape also closes any modal. A task edit form with unsaved changes asks to save first (see [Task detail](task-detail.md))
- **Mod+Shift+B** - Toggle the Kangentic browser inside the task detail dialog
- **Mod+Shift+G** - Toggle the changes (diff) panel inside the task detail dialog
- **Mod+Shift+K** - Toggle the description panel inside the task detail dialog
- **Mod+Shift+T** - Show or hide the shell pane inside the task detail dialog, starting a shell in the task's worktree the first time. While the shell has focus, its own keys (Ctrl+C among them) go to the shell
- **Mod+Shift+O** - Toggle Artifacts view: show or hide the Artifacts view over the task window body. It works with the keyboard in the canvas too, but not inside a board that is playing, whose page keeps its own keys
- **1** / **2** in the Artifacts view - Turn Draw or Select on the canvas on, or off when it is already on. They work while a canvas shows and you are not typing
- **Escape** in the Artifacts view - Undoes one thing per press: what is open, a drag, a typed note, the lit Draw or Select tool, then a playing board. In a task's own window, a last press closes the window. [Artifacts](artifacts.md#leave-notes) has the order
- **3** / **4** / **5** in the Artifacts view - Show the canvas at 100%, turn Fit width on, or turn Fit view on. Pressing 4 or 5 again goes back to 100%. The overview takes 3 and 5
- **Enter** in the Artifacts view - At a mark, add the note you typed. Anywhere else, send every note to the agent. **Mod+Enter** sends from a mark too, and **Shift+Enter** starts a new line. Fixed, and not listed in Settings > Hotkeys
- **Alt+Shift+Left** / **Alt+Shift+Right** - Move the open task one column left / right without closing its window. Stops at the first and last board columns; Done is never a target. Column automations and move confirmations apply exactly as they do for the kebab's "Move to"
- **Middle-click the window header** - Close a modeless task-detail window (default `Mouse:Middle`; routes through the same unsaved-edits guard as the close button)

Description editor (mounts in task detail and in the New Task / New Backlog Task dialogs). All four are fixed, not rebindable:

- **Mod+B** - Wrap the selected text in bold markdown
- **Mod+I** - Wrap the selected text in italic markdown
- **Mod+K** - Wrap the selected text in a markdown link
- **Mod+Shift+V** - Paste without converting pasted HTML to markdown. Not listed in Settings > Hotkeys, since no app lets you rebind it

Windows (modeless task-detail windows):

- **Mod+Shift+Left** / **Mod+Shift+Right** - Snap the focused window to the left / right half of the board area
- **Mod+Shift+Up** / **Mod+Shift+Down** - Stateful snap: Up maximizes a floating window and moves a half-snapped one to its top corner; Down restores a maximized window and moves a half-snapped one to its bottom corner
- **Drag by the header** - Wherever your cursor goes decides what happens: run it into the left, right or bottom edge of the board area to snap that half, into the top edge to maximize, or over another window to tile beside it. Over a window, the left and right thirds dock to that side at any height, and the middle third docks above or below depending on which half of the window you point at. Dragging onto another window only tiles once you have moved a fair distance, so a nudge just repositions; the screen edges arm as soon as the cursor reaches them.
- **Escape while dragging** - Abandon the drag: the window returns to where it started and nothing docks

Terminal:

- **Mod+C** / **Mod+Shift+C** - Copy selected text, stripping quote-bar decoration from any decorated lines (with no selection, Ctrl+C cancels the running command)
- **Mod+V** / **Mod+Shift+V** - Paste text or an image into the terminal
- **Click** on a link - Open it in the browser the **Click opens links in** setting names (Settings > Behavior > Links): your default browser, or the Kangentic browser beside the terminal (or in its own window, if you popped it out, which comes to the front). **Ctrl+Click** (Cmd on macOS) opens the other one. The two clicks are fixed, so Hotkeys does not list them. A terminal with no Kangentic browser beside it (the bottom panel, or a project with it switched off) opens the default browser either way
- **Reset terminal** - Clears modes a crashed program left on (mouse tracking, the alternate screen, a scroll region) in the focused terminal and repaints it, while a running agent keeps its screen and input modes. Listed in Hotkeys as "Not set" for you to bind
- **Mod+F** - Find in the focused terminal, or select the query again if the bar is open. The search icon in a task window, Command Terminal or workflow agent header opens the same bar. Enter goes to the next older match and Shift+Enter to the next newer one. Escape closes the bar and never reaches the terminal. In a Claude Code session the bar searches the whole conversation since its last compaction, not just the screen: while it is open the pane shows that conversation as plain text, and closing it puts Claude back
- Standard OS shortcuts for the rest of terminal editing

Mod+F opens the find bar only while focus is in a terminal, so board search and Quick Find keep their keys everywhere else. On Windows and Linux the program in the terminal no longer gets Ctrl+F: readline's forward-char, paging in less and vim, Claude Code's transcript paging and `agents:find`. Rebind Find in terminal in Hotkeys if you need those. On macOS Cmd+F takes nothing from the terminal.
