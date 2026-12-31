---
type: Reference
title: Workflows page
description: "How the Workflows page is built: the app rail page and its list of every project's workflows, the lazy open workflow that keeps @xyflow/react out of the eager bundle, the page's own task-window layer, the React Flow canvas, inspector and agent pane components, the workflow-store and page store, and how main's move lock is asked on the board so a refused card never slides."
tags: [workflows, renderer, canvas]
sources:
  - resource: src/renderer/components/workflows/
  - resource: src/renderer/stores/workflow-store.ts
  - resource: src/renderer/stores/workflows-page-store.ts
  - resource: src/renderer/components/ProjectsPicker.tsx
  - resource: src/renderer/pop-out/roots/PopOutWorkflowsRoot.tsx
  - resource: src/renderer/pop-out/surfaces/workflows-surface.tsx
  - resource: src/main/workflows/workflow-view-service.ts
  - resource: src/main/workflows/workflow-lanes.ts
  - resource: src/renderer/components/board/WorkflowTaskCardBody.tsx
  - resource: src/renderer/components/board/WorkflowLinksOverlay.tsx
  - resource: src/renderer/utils/board-workflow.ts
  - resource: src/shared/workflows/workflow-lock.ts
  - resource: src/shared/workflows/workflow-shown-state.ts
  - resource: src/renderer/components/layout/AppRail.tsx
  - resource: src/main/workflows/workflow-paused-tasks.ts
  - resource: src/main/workflows/workflow-session-refresh.ts
  - resource: src/main/agent/commands/workflow-commands.ts
  - resource: src/renderer/utils/page-back-registry.ts
---
# Workflows page

Workflows is an app rail page (#1351), beside Monitor, Graph and Usage, not a board view: a
workflow's tasks span projects, so the page never belongs to the open one. `WorkflowsPage` mounts
beside the rail like `StatsPage` (`z-[42]`, `data-dismiss-layer="workflows"`), with its own
Escape: on an open workflow it goes back to the list, on the list it closes the page, and it yields
while a page task window is open or focus is in a field or a terminal. Opening another page closes
it, and so does the Projects rail item. It detaches as pop-out kind `'workflows'`, whose params
(`{ homeProjectId?, workflowId? }`) seed the window on the workflow that was open.

`WorkflowsPageBody` shows the list (`WorkflowsListBody`) or one open workflow. Only the open
workflow loads React Flow (`LazyWorkflowsView`), so `@xyflow/react` stays out of the eager bundle;
`scripts/build.js` fails a build where it is reachable by a static import.

- **The list** reads `workflow:listAll` (`listAllWorkflowSummaries`,
  `workflow-view-service.ts`): every workflow on every project, finished ones included, each a
  `WorkflowListEntry` with its home and `projectIds` (the home first, then each board a started or
  planned task is on). A home whose database will not open lists none and is reported
  (`view_list_all`), and so is a workflow that cannot be summarized, which alone is left out
  (`view_list_all_summary`). Each read is a full recompute in main, so `loadAllWorkflows` runs one
  at a time: a call made meanwhile joins one trailing read, and its promise resolves after that
  read, so `createWorkflow` can open a row that is there. Until the first read lands the list is
  the header over one centered spinner (`workflows-loading`, drawn after the shared 200 ms wait), with
  no toolbar or column headings. When that first read fails (`entriesLoadFailed`), the page shows
  "Failed to load the workflows" with Retry, which reads again. Rows sit in four outlined sections by
  the state each is shown in (`workflowShownState`, below): Running, Paused, Draft and Finished,
  each newest first, and a section with no rows is not drawn. Each section's band folds it into
  `AppConfig.workflowsRunningFolded` / `workflowsPausedFolded` / `workflowsDraftFolded` /
  `workflowsFinishedFolded`, and a search shows its matches through a fold without changing it.
  The project filter is the shared `ProjectsPicker` (the Knowledge Graph's, made generic), and
  New workflow's `NewWorkflowMenu` asks which project the workflow agent starts in.
  `WorkflowProgressPill` draws on each row and in the open header from live per-task state:
  `useWorkflowLiveState(summary)` reads each board task's session, activity and reason from the
  session store (three `useShallow` selectors, for sessions, activities and reasons, so one task's
  change re-renders one row), and the pure
  `workflowLiveState` (`workflow-live-tasks.ts`) counts done, working (`isActive`, or an agent
  ending its own call) and waiting on you (`requiresUserInteraction`), and builds each live task's
  `activityLine`. `progressShape` (`workflow-progress.ts`) picks one of three shapes on a fixed
  118px track: `per-task` (a dot per task up to 12), `split` (past 12 tasks with at most 8 live, a
  done bar, a dot per live task, an idle bar) and `share` (past 8 live, a bar per kind by share).
  A working dot carries `.kng-pill-breathe`, anchored to the document timeline.
- **A row** is one 40px line: name, state chip, project chips, progress, Activity, Created,
  Duration and a chevron. Activity is `ActivityCellContent`, the Agent Monitor table's cell, for
  the most urgent live task (a wait first, the oldest first, then a working one), with a tip that
  lists every live task by `WorkflowBoardTask.displayId`; a workflow not shown as running, or with
  no live task, has a faint dash. The whole row opens the workflow, and its name is the button Tab reaches. A project
  chip is a link pill (`CARD_REST_CLASS`) that leaves the page for that project's board
  (`show-project-board.ts`, which Open on board shares), switching projects when another is open.
  In the detached window a chip is a plain tag, since that window has no board. Chips that do not
  fit their column collapse to two and "+N". The columns follow the list's own width, a container
  query on the list, and the order never changes. Progress is 196px, which holds the pill's 118px
  track with a three-digit count. Below 1140px Projects, Created and Duration are hidden. From
  1140px Projects and Duration show and Created stays hidden. Past 1550px Created shows, the gaps
  grow to 24px and each Progress pill stretches to its column (`stretch`).
  The state chip is Running's activity mark, Paused's `CirclePause`, Draft's `PencilSparkles`
  and Finished's `CircleCheckBig`.
- **The shown state.** `workflowShownState` (`src/shared/workflows/workflow-shown-state.ts`) reads a
  stored `running` workflow as Paused when it has working tasks and every one has an agent a
  person or the idle timeout paused (`WorkflowSummary.pausedTasks`, `workflow-paused-tasks.ts`,
  from one session registry scan; a `'system'` pause from a quit or a move is left out). The stored
  state is never rewritten, so card locks, the engine's gates and the phone read it unchanged.
  The list, the header (whose Resume then carries a tip naming what is paused,
  `resumeTipSubject`), the task panel's chip, the rail mark and the MCP workflow reads
  (`shownState`) read the shown state. A member session's status change, a change of who paused
  it, or its removal pushes `workflow:changed` (`workflow-session-refresh.ts`), so the row moves
  live. Duration stops at the latest of the paused tasks' pause times (`WorkflowPausedTask.pausedAt`,
  each read from its session record's `suspended_at`, `workflow-run-span.ts`), and keeps counting
  when one is unknown.
- **The rail item** is always an `ActivityMark`: `workflow-working` in `text-active` while a
  workflow runs (shown state, so one whose every working task is paused does not count),
  `workflow-idle` in `text-attention` when a running or paused one has
  `stalledTasks`, else muted. A click, or `view.toggleWorkflows` (Mod+Shift+L, global), runs
  `toggleFromRail`: from elsewhere it restores the page's last view, on the page it shows the list.
- **Two stores.** `workflows-page-store.ts` (Pattern E) holds whether the page shows and its view
  (`{ kind: 'list' }` or `{ kind: 'workflow', homeProjectId, workflowId }`), which survives
  `close()`. Every entry point (a card's Open workflow, a toast, a refused move, the task panel)
  calls its `openWorkflow`, which never switches the open project. While the page is detached,
  `openWorkflow` in the main window raises the detached window instead and changes nothing here,
  so no page appears unasked when that window closes; the detached window stays on the view it
  has. An open workflow whose row leaves the list (deleted by its agent, an MCP call or the other
  window) takes the page back to the list, once that row has been seen, so a workflow created a
  moment ago is not sent back. `workflow-store.ts` keeps the
  board's `summaries` and `homeSummaries` for card strips and locks, the page's `entries`
  (`loadAllWorkflows`, run at boot for the rail mark and on every `workflow:changed`), and the
  open workflow's `viewProjectId`, `selectedWorkflowId` and `detail`.
- **The page's own task windows.** A canvas card opens through `requestWorkflowsDetail` into
  `workflowsWindowManager` (`idPrefix: 'wf'`, anchored `projectId:taskId`), a fifth window layer
  rendered by `WorkflowsDetailLayer` through the Monitor's per-project host, so a task on any board
  opens over the canvas. `useWorkflowsDetailOwnership` reports the layer as host `'workflows'`, so
  opening a task here closes its board window and the reverse, through main's displacement. The
  windows live only while their workflow stays open: `closeAllWorkflowWindows` drops them on the way back to the list,
  on another workflow, on `close()` and on a detach, so the layer has no workspace persistence and
  never parks. A late open that lands after the page left its workflow mounts nothing. Open on
  board closes the page and opens the task on its board; a detached page has none. Light dismiss
  (`useClickOutsideToClose('workflows')`) reads empty canvas as dead space: the canvas wrapper
  carries no `data-no-dismiss`, so a clean click on `.react-flow__pane` closes the windows per
  `windowLightDismiss`, and the same click's `onPaneClick` clears the inspector's task. A pan never
  closes one, because the canvas passes the hook's `CLICK_DRAG_THRESHOLD_PX` to React Flow as
  `paneDragThreshold` and `nodeDragThreshold`, and both measure a press the same way (straight-line
  travel, latched once crossed). The card root (`WorkflowTaskNode`) carries `data-no-dismiss`,
  because its ports show a crosshair rather than a pointer cursor.
- **The open header** (`WorkflowHeader`): a breadcrumb (#1401), the lifecycle button, the
  progress pill, Find a task (`workflow-find`, which narrows the canvas by title or number in place
  of the board's filters), and Open in new window. The one rule between the name and the lifecycle
  button has 12px on each side.
- **The breadcrumb** (`WorkflowBreadcrumb`) is a `nav` with an `ol`: the origin crumb when there is
  one (`workflow-crumb-origin`, below), then Workflows (`workflows-back`, the rail's `workflow-idle`
  mark at the 16 floor, untoned), and the name with its chevron menu (Rename, Delete workflow, after which the page shows the list) as the current
  page. Each crumb is a quiet button (medium weight, muted, a fill on hover). The first crumb's 16px
  icon sits in the list title's 18px icon slot and its word at the list title's x, so the step from
  list to workflow moves nothing (task #1376). Which crumb comes first is `resolveFirstCrumb`
  (`workflow-breadcrumb.ts`), from the page store's `origin`:
  - **Opened from a board** (a card's Open workflow, a refused move's toast, task detail's
    Workflow panel over the board): that project (`Folder`), which leaves the page through
    `showProjectBoard`, so the board's task windows are where they were.
  - **Opened from task detail over the Agent Monitor**: the Agent Monitor (`SquareActivity`), which
    closes the page and reopens the Monitor, or raises its own window when it is detached. Monitor
    task windows survive its close, so the window it came from is there. A task window over the
    Knowledge Graph records the open project's board: the Graph is not an origin, so its crumb
    goes to that board.
  - **No origin** (the list, the rail, New workflow): the open project when the workflow has a
    task on its board (the board store's tasks, else the list entry's `projectIds`), otherwise
    the home project.
  - **Detached**: none, so the window reads Workflows and the name.

  `currentWorkflowOrigin()` (`workflow-origin.ts`) reads the origin at the click, before the
  caller closes the Monitor. It lives beside the components, not in the store, so a Pattern E
  store does not import another. `showList()`, `close()` and an origin-less `openWorkflow` clear
  it, so the page forgets where it came from at the first step off the workflow.

  When the row runs short, `useBreadcrumbCollapse` measures the crumbs at each step with the name
  out of the count, and `chooseCollapseStep` (the board toolbar's) picks the first step that leaves
  the name its own width up to 120px (`breadcrumbNameRoom`). Step 1 hides the first crumb's word,
  step 2 the Workflows word too, each through a `data-collapse-*` attribute on the `nav`. The
  project word also caps at 220px. A crumb's Tooltip names it only while its word is cut or hidden.
- **The mouse back button** on an open workflow goes where the first crumb goes, or to the list
  when there is no origin, the origin's project is gone, or the page is detached (`pageBackTarget`). `WorkflowsView` registers it
  in `utils/page-back-registry.ts`, and `navigateFromMouse` takes one back step: a Browser pane
  that can go back first, then the page. It refuses where Escape does (`workflowsPageBackBlocked`:
  the settings panel, a page task window, or a registered overlay such as the Delete confirm).

```
src/renderer/components/workflows/
  WorkflowsView.tsx        # header, agent pane, canvas, inspector, dialogs, the canvas card menu
  WorkflowAgentPane.tsx    # the workflow agent's terminal, Pause / Resume, and the plan hold while it works
  WorkflowsPage.tsx        # the in-app page beside the rail: its Escape, its detail layer
  WorkflowsPageHeader.tsx  # the 51px header, detachable in the app, plain in the pop-out
  WorkflowsPageBody.tsx    # the list, or one workflow through LazyWorkflowsView
  WorkflowsListBody.tsx    # toolbar, Running, Paused, Draft and Finished sections, rows
  NewWorkflowMenu.tsx      # New workflow's "Pick a project" menu
  WorkflowProgressPill.tsx # the progress dots and bars, breathing working dots, done/total count
  workflow-progress.ts     # pure: the pill's shape (per-task, split, share)
  useWorkflowLiveState.ts  # a workflow's tasks' live sessions, read from the session store
  workflow-live-tasks.ts   # pure: live counts and each live task's activity line, most urgent first
  WorkflowStateChip.tsx    # Draft, Running, Paused, Finished
  WorkflowsDetailLayer.tsx # the page's task-window layer
  useWorkflowsDetailOwnership.ts # the layer's ownership host, mounted at renderer lifetime
  WorkflowHeader.tsx       # the breadcrumb, Start / Running / Resume, progress, Find a task
  WorkflowBreadcrumb.tsx   # where you came from, Workflows, and the name menu (Rename, Delete)
  workflow-breadcrumb.ts   # pure: the first crumb, the mouse back target, the collapse steps
  useBreadcrumbCollapse.ts # measures the crumbs and picks the step
  workflow-origin.ts       # where a workflow is being opened from, read at the click
  workflow-back.ts         # goes to a crumb's target; the guard Escape and the mouse back share
  WorkflowCanvas.tsx       # React Flow: nodes, lane-routed edges, tools, Find a task hiding
  WorkflowTaskNode.tsx     # one card: ports, the full-card link target, the drop hint
  WorkflowCanvasCard.tsx   # the board's card body under the workflow strip, as tall as its content
  canvas-card-heights.ts   # each card's measured height for the layout; an estimate until measured
  canvas-arrange.ts        # what Auto layout moved, so those cards slide and their links hide meanwhile
  WorkflowInspector.tsx    # run order, route rail with Run and Wait (a plan step's Wait is its plan approval), links, Add blocker, footer (canvas and task detail)
  plan-step-wait.ts        # what a plan step's Wait shows, why it locks, and which plan step sets the task's one value
  WorkflowCardMenu.tsx     # the board's TaskContextMenu with Open on board
  TaskWorkflowPanel.tsx    # task detail's workflow panel: the inspector for the task's own workflow
  WorkflowDialogs.tsx      # Start, Delete, Remove and Rename confirms
  WorkflowStrip.tsx        # the strip on a card (canvas and board) and its step track
  workflow-track.ts        # pure: the track's stops, the board's To Do, the route, the board's Done
  WorkflowEdge.tsx         # a link through the lanes between columns; a selected task's links flow
  workflow-canvas-context.ts # the workflow a node reads for its link hint
  workflow-graph.ts        # pure: waiting, link and route guards, run order
  workflow-layout.ts       # pure: the layered auto layout
  workflow-text.ts         # pure: count and progress sentences, each a whole translated message
  workflow-aria-labels.ts  # the canvas's screen-reader labels, in the session's language
src/renderer/components/board/
  WorkflowTaskCardBody.tsx # a workflow task's board card: the strip, and the To Do footer
  card-links-preview.ts    # a 400ms rest on a workflow card previews its links; a press on it holds them through the drag and after the drop while the pointer stays on it
  WorkflowLinksOverlay.tsx # a card's links: the canvas's flowing lines and title-row ports, clipped below the header row, re-measured on scroll, resize, card height and every frame of its card's drag; trimmed, ringed and bordered as the canvas draws a selected card's, faded in and out
  workflow-menu-items.tsx  # Open workflow, in the card menu's navigationItem slot
  DeleteTaskDialog.tsx     # the Delete task confirm, shared by the board card and the canvas menu
src/renderer/utils/
  board-workflow.ts        # a card's workflow facts from the summaries, and the lock asked on the board
  motion-reduced.ts        # the Animations setting (or the web build's reduced motion), read when a motion starts
  workflow-refusal.ts      # a refused move: the refusal sentence in the session's language, a click that opens the workflow, the links overlay
```

- **One store** (`workflow-store.ts`): the project's summaries (each carries `boardTasks`, every
  card's waiting-for, the next route column of a stopped card and whether it has links), other projects' summaries for cards on this board, the
  selected workflow's detail, task panels' watched details, and the links overlay. Edits address a
  workflow by home project and id (`setRouteIn`, `setWaitIn`, `setLinkIn`, `removeTaskIn`), so task
  detail acts on the task's own workflow whatever the view shows. A reload keeps unchanged objects
  (`shareUnchanged`, `shareSummaries`), so a move re-renders only the cards it changed. A window
  that shows a workflow has its own store and follows `workflow:changed` itself: the detached
  Workflows page, Agent Monitor and task windows each declare the channel, subscribe `handleChanged`
  at bootstrap, and reload the watched details after a Fast Refresh (`loadWatchedDetails`). The
  Agent Monitor and task windows show a workflow only in a task's workflow panel, so they act on a
  push only for a workflow a panel watches, and the panel reads the list (`loadAllWorkflows`) when it
  opens there. That read covers every project, on main's thread.
- **The inspector's route has a Run column and a Wait column** (#1333). One header row
  (`workflow-route-columns`) carries the section's ROUTE heading on its left
  (`workflow-route-heading`; #1352 moved it there, so the section has no heading line of its own)
  and labels the two columns "Run" and "Wait" on its right, each with an `InfoTip` ("Off skips
  this column." and "When its agent is done, the card waits for you."). Each route step row has its Run switch and,
  24px to its right, a Wait checkbox (`workflow-route-wait-<swimlaneId>`, with `data-wait` set to
  `asked`, `board`, `plan` for a checked plan step, or `none`; `waitMarker`, `plan-step-wait.ts`). The To Do and Done rows have no checkbox: a card waits in To Do
  until it starts, and Done ends it. The checkbox reads `WorkflowRouteStep.wait`
  (`'asked' | 'board' | null`), which `routeSteps` and `plannedRouteSteps`
  (`src/shared/workflows/workflow-route.ts`) fill only when they are given waits; the board card and the
  Monitor pass none, so it is null there. A Board Wait shows checked and disabled with the tip
  "Only a person moves a card out of {column}.", a skipped step shows a disabled checkbox with
  "Turn on Run for {column} to wait there.", and a step the task has reached is locked with the
  route's existing reason. The checkbox takes its own click, so it never flips the row's Run
  switch. A toggle sends the task's complete list of Asked Waits through `setWait(key, ids)` (the
  selected workflow) or `setWaitIn(homeProjectId, workflowId, key, ids)` (task detail), never a
  Board Wait, to `workflow:setWait`. Main refuses it while the workflow agent works
  (`requireWorkflowAgentIdle`), and `setViewWait` (`workflow-view-service.ts`) edits the plan of
  a workflow not started or goes through `setTaskWaitsByIds` for a started one. A refusal shows the
  toast "Couldn't change where the task waits". Turning Run off clears that step's Wait, since a
  route change keeps only the waits still on the route.
- **A plan step's Wait is the task's plan approval** (#1352). Main stamps `WorkflowRouteStep.plan`
  (`{ canApprove, agentName }`) on every column of the task's track that runs in plan mode once
  its Board Profile is folded in, skipped ones included (`readTaskPlan` and
  `readPlannedTaskPlan`, `workflow-plan-approval.ts`, which read the task's plan approval in the
  same pass), and never reports an Asked Wait there.
  The checkbox (`data-plan-step="true"`) is checked for Manual and clear for Automatic, with the
  tips "You approve the plan. Approving moves the card on." and "Kangentic approves the plan, and
  the card moves on." A click calls `onSetTaskPlanApproval` with the value through
  `normalizeTaskPlanApproval`, never `setWait`. A task has one value, so the first plan step on
  the route that it has not passed, that is no Board Wait and whose agent can approve plans sets
  it (`controllingPlanStep`, `plan-step-wait.ts`). Every other plan step shows the same value
  locked with "Follows {column}. A task has one plan approval." In order, a skipped plan step is
  clear and locked with the Run reason, a Board Wait one checked and locked with the board's, one
  whose agent cannot approve plans checked and locked with "Kangentic can't approve {agent}'s
  plans, so they wait for you.", and a passed one locked with "It has passed {column}, so it can no
  longer change." Run off therefore adds no row and moves nothing below. There is no Plan
  approval section above the route any more, in the inspector or in task detail's panel.
- A step name the row cuts short has a
  Tooltip with the full name. When the workflow spans boards, the board name (a Folder icon,
  `workflow-route-board`) sits on a line above the task's title in the inspector header, and above
  the workflow row in task detail's Workflow panel.
- **The lock on the board** is main's own predicate (`src/shared/workflows/workflow-lock.ts`), asked by the
  drop and by `moveTask` before the card moves, so a refused card never slides and snaps back.
  A card only its workflow moves (`isLockedOnBoard`) is held to its column for the whole drag
  (`useBoardDragDrop`: its collisions see only that column's cards, and a modifier keeps it from
  moving sideways), so it can be reordered there and never reaches another column. Main still
  refuses on its own for every other path.
- **An ordinary card pays nothing:** only a task with `workflow_id` mounts `WorkflowTaskCardBody`,
  which holds the workflow subscriptions.
