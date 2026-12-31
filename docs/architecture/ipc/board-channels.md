---
type: Reference
title: Board IPC channels
description: Every project, project group, task, attachment, local artifact, backlog, backlog import, workflow, swimlane, automation and board-config IPC channel with its pattern and purpose, including the quiet board-reload pushes (task:movedByAutomation, task:prLinkChanged), spawn-blocked events and Asana, Jira, Linear, Trello and GitLab auth.
tags: [ipc, channels, board, tasks]
sources:
  - resource: src/shared/ipc-channels.ts
    title: IPC channel constants
  - resource: src/main/ipc/helpers/task-delete.ts
    title: The task delete TASK_DELETE and a workflow delete share
  - resource: src/main/artifacts/local/publish-buttons-shown.ts
    title: Each window's Publish buttons, which artifacts:showPublishButtons reports and artifacts:publishEnded reads
  - resource: src/main/ipc/handlers/sessions.ts
    title: Registers the member-session listener that pushes workflow:changed
  - resource: src/main/ipc/handlers/project-paused-tasks.ts
    title: Answers project:pausedTasks and pushes project:pausedTasksChanged
  - resource: src/main/projects/project-paused-tasks.ts
    title: Builds each project's paused cards from the session registry and its rows
  - resource: src/main/ipc/helpers/project-create.ts
    title: The create steps behind project:create and a folder opened for the first time
  - resource: src/main/ipc/helpers/folder-left-delivery.ts
    title: Sends worktree:folderLeft, or holds it until a main window has loaded
  - resource: src/main/ipc/helpers/project-list-changed.ts
    title: notifyProjectListChanged, which pushes project:listChanged
  - resource: src/main/ipc/handlers/local-artifacts.ts
    title: The local artifact channels
  - resource: src/main/artifacts/local/artifact-answer-turns.ts
    title: Which turn end answers a send, behind artifacts:buildEnded
---
# Board IPC channels

## Projects (23 channels)
| Channel | Pattern | Purpose |
|---------|---------|---------|
| `project:list` | invoke | Fetch all projects (ordered by position) |
| `project:create` | invoke | Create new project (inserted at position 0) |
| `project:delete` | invoke | Delete project, close its task windows, reap its tasks' leftover processes, and clean up resources. A second delete of the same project joins the one under way. Answers `{ folderLeft }`: null, or `{ path, reported, blockedPath? }` for a folder that stayed on disk after 30 seconds of retries, where `reported` says the failure went to error reporting and `blockedPath` names the entry inside that would not go, when it is known. The folder is the project's `.kangentic`, or, for an SSH project, Kangentic's own shell folder on this computer. Nothing on the host is touched |
| `project:open` | invoke | Open project (init DB, recover sessions). Refused with `PROJECT_BEING_DELETED_PREFIX` while the project is being deleted |
| `project:getCurrent` | invoke | Get currently loaded project |
| `project:openByPath` | invoke | Open project by filesystem path |
| `project:probePath` | invoke | Inspect a folder before adding it (exists, is a directory, git state, suggested name, already-registered project id) |
| `project:ensureGit` | invoke | Make sure a folder is covered by git, running `git init` when it is not |
| `project:searchEntries` | invoke | Search files and directories within a project for mention autocomplete |
| `project:reorder` | invoke | Reorder projects by ID array |
| `project:setGroup` | invoke | Assign a project to a group (or clear group assignment) |
| `project:rename` | invoke | Rename a project |
| `project:setDefaultAgent` | invoke | Set the default agent CLI for a project |
| `project:setDefaultModel` | invoke | Set the default model for a project (or clear to NULL) |
| `project:setDefaultEffort` | invoke | Set the default reasoning effort for a project (or clear to NULL) |
| `project:relocate` | invoke | Relocate a project: `repoint` mode re-points at a folder already moved outside Kangentic (Locate Folder / Change); `move` mode has Kangentic move the folder itself (one-step Move). Both preserve tasks and history, rewrite stored paths, and call the `onProjectRelocated` adapter hook. Returns `ProjectRelocateResult` (`{ project, warnings }`) |
| `project:moveProgress` | on | Event: progress during a one-step project move (`phase`: `moving`/`copying`, `copiedEntries`, `totalEntries`) |
| `project:autoOpened` | on | Event: project auto-opened on launch |
| `project:pathMissing` | on | Event: a registered project path no longer exists on disk |
| `worktree:folderLeft` | on | Event, main window only: a Done task's worktree folder stays on disk because access to something in it is still refused 30 seconds after the first try. Carries the folder, the entry that would not go when it is known (`blockedPath`), and whether main reported it (`ProjectFolderLeft`). At most once per folder in an app run, raised by `setRemovedWorktreeLeftListener` and held until a main window has loaded (`folder-left-delivery.ts`) ([Worktree lifecycle](../worktrees/worktree-lifecycle.md)) |
| `project:listChanged` | on | Event: the project list changed server-side (a stale project pruned, a recovered global DB, the projects of an SSH host hidden, deleted or shown again, or a project an agent registered with `kangentic_register_project`); tells the renderer to refetch `project:list` and `project:getCurrent` |
| `project:pausedTasks` | invoke | Every project's paused cards (`PausedTasksByProject`) for the sidebar's paused count: each card whose latest session is suspended with no `startBlockedReason`, not archived, in board order |
| `project:pausedTasksChanged` | on | Event: the whole paused-cards map again, pushed 250ms after a session event or a board write changed it, and only when it differs from the last one sent |

## Project Boards (6 channels)

A project's boards. The main window's sidebar reads them for every project, closed ones included. Create, rename, reorder and delete run in `src/main/project-boards/`, which the MCP board tools call too.

| Channel | Pattern | Purpose |
|---------|---------|---------|
| `projectBoards:list` | invoke | Every project's boards (`BoardsByProject`), and the board of each task that has a session, for the sidebar's rows and counts |
| `projectBoards:changed` | on | Event: the whole map again, pushed 250ms after a session event or a board write changed it, and only when it differs from the last one sent |
| `projectBoards:create` | invoke | Create a board with To Do and Done, or duplicate one when `sourceBoardId` is given |
| `projectBoards:rename` | invoke | Rename a board |
| `projectBoards:reorder` | invoke | Put a project's boards in the order given |
| `projectBoards:delete` | invoke | Delete a board and its tasks. Refused for the last board, while an agent works on one of its tasks, and while an unfinished workflow uses it |

## Project Groups (6 channels)
| Channel | Pattern | Purpose |
|---------|---------|---------|
| `projectGroup:list` | invoke | Fetch all project groups (ordered by position) |
| `projectGroup:create` | invoke | Create a new project group |
| `projectGroup:update` | invoke | Rename a project group |
| `projectGroup:delete` | invoke | Delete a group (projects become ungrouped) |
| `projectGroup:reorder` | invoke | Reorder groups by ID array |
| `projectGroup:setCollapsed` | invoke | Toggle group collapsed state |

## Tasks (41 channels)
| Channel | Pattern | Purpose |
|---------|---------|---------|
| `task:list` | invoke | Fetch tasks, optionally by swimlane |
| `task:create` | invoke | Create task with title, description, swimlane |
| `task:update` | invoke | Update task properties |
| `task:delete` | invoke | Delete task and clean up session/worktree (`deleteTaskWithCleanup`, which a workflow delete also runs for its tasks that never started) |
| `task:move` | invoke | Move task between swimlanes (triggers transitions) |
| `task:list-archived` | invoke | Fetch archived tasks |
| `task:list-archived-preview` | invoke | Fetch the newest N archived tasks, the total archived count, and the label counts of the archived tasks left out (`BoardArchivedPreview`; cheap hydration payload, the full list loads lazily via `task:list-archived`) |
| `task:unarchive` | invoke | Restore archived task, last in the target column, or at an optional `position` inside it (the board passes the slot a card dragged out of Done opened) |
| `task:bulk-delete` | invoke | Delete multiple archived tasks by ID array |
| `task:bulk-delete-progress` | on | Event: progress payload during bulk task delete (completed/total/failures) |
| `task:bulk-unarchive` | invoke | Restore multiple archived tasks to a target swimlane |
| `task:switchBranch` | invoke | Switch base branch or enable worktree for a task. Enabling a worktree the folder cannot have rejects with a `RefusalError` naming the reason, and puts the task's worktree choice back |
| `task:updateFromBase` | invoke | One-click "Pull from <base>": fetch the task's effective base and fast-forward its worktree from `origin/<base>`. Refuses while a session is running; returns a discriminated `TaskUpdateFromBaseResult` (updated / already-up-to-date / cannot-ff / dirty-tree / fetch-failed / no-remote / fixed-base) rather than throwing for expected outcomes. `fixed-base` is a tag or commit base, which does not move: nothing is fetched or merged |
| `task:setRuntimeOverride` | invoke | Set per-task model/effort override; restarts a live session (suspend + `--resume` with the new flags) on a change to a concrete value, otherwise persists it for the next spawn (or because the session already runs at the pick). A queued session is not restarted: its waiting command is rebuilt with the new settings and keeps its place in line (the reply is `persisted`), and a command that cannot be rebuilt keeps its old settings until the next spawn |
| `task:resolvePr` | invoke | Authoritatively resolve and link a task's PR through the repository's PR connector (GitHub via `gh`, Azure DevOps via `az`, GitLab over REST with the Import sign-in), walking the confidence ladder in [PR linking](../../integrations/pull-requests/pr-linking.md#the-confidence-ladder) (number, worktree branch, commit, stored branch, pushed branch, remote tip); refreshes `pr_state`, `pr_merge_readiness`, `pr_url`, `pr_number`. Returns `no-anchor` only when the task has nothing to search by |
| `task:sendBoardPrompt` | invoke | Send a saved prompt to a task's agent: `(taskId, promptId, projectId)`. A live, writable session gets the text pasted (`sent`); any other task holds it for its next agent (`held`). Refuses a prompt no longer saved in the project. Stamped with the interaction-time `projectId` |
| `task:resolveIssueLink` | invoke | Parse an issue or pull request link, or `#n` (resolved against the project's GitHub or Azure DevOps remote), and look it up through its board adapter's `getIssue`, for the edit form's Issues field (#1317). Writes nothing: the form's Save sends the result as `issueLinkChanges` on `task:update`. Takes `(text, projectId, taskId)`: the task's `pr_url` is read so its own pull request is refused (#1369). Returns `{ ok: true, link }`, with `title` null when the tracker could not be asked, or `{ ok: false, refusal, message }` with a refusal of `empty`, `own-pull-request`, `not-an-issue`, `no-remote` or `not-found`. A read, so it carries the project but is not a stamped mutation |
| `task:prChecks` | invoke | The linked PR's CI checks (`PRChecks`) from the owning connector's `listChecks`, for the Changes panel's Pull request section and the Changes button's badge. A read, so it carries the project but is not a stamped mutation. Null when the task has no PR or its host lists no checks. A host with no sign-in for the server answers `{ checks: [], checksPageUrl: null, signInRequired: { host } }`, and the section names where to connect it |
| `task:prSendChecks` | invoke | Send to agent: re-lists the checks in main, fetches each failed check's log tail (`fetchCheckLog`), and pastes one message into the task's running agent, or holds it for the next one. Returns `{ outcome: 'sent' \| 'held', count }`; throws when nothing needs fixing. Forwards the interaction-time `projectId` ([project-scoped IPC](../../../.claude/rules/project-scoped-ipc.md)) |
| `task:changesComment` | invoke | A comment on lines picked in the Changes panel's diff: the comment, then a `<changes_context>` naming the branch, the view and the picked lines as a small diff. Pasted into the task's running agent (a long diff goes to a captures file the message names), or held for the next one. Returns `{ outcome: 'sent' \| 'held' }`; refused for a Done or archived task. Forwards the interaction-time `projectId` |
| `task:autoMoved` | on | Event: task was auto-moved by transition engine. Sent once, when the move settles, with its toast. The move's commit point sends the quiet `task:sessionResync` instead |
| `task:createdByAgent` | on | Event: task was created by an agent via MCP tool call |
| `task:updatedByAgent` | on | Event: task was updated by an agent via MCP tool call. An agent's move sends it once, when the move settles, with its toast. The move's commit point sends the quiet `task:sessionResync` instead |
| `task:deletedByAgent` | on | Event: task was deleted by an agent via MCP tool call |
| `task:sessionResync` | on | Event: quiet (toast-free) board re-sync after a session restart or respawn that cleared `task.session_id`, so the board store's stale `task.session_id` reloads. A task an agent creates over MCP sends it once the spawn its create started has settled, since the create's own push reloads the board before that spawn writes the task's agent, worktree and session. A move with origin `agent` or `auto-move` sends it at the move's commit point too, so the card leaves its column before a Done move's suspend, reap and worktree removal. That move's toasting push (`task:updatedByAgent`, `task:autoMoved`) waits for the move to settle and fires once |
| `task:prLinkChanged` | on | Event: quiet (toast-free) board re-sync after the APP reconciled a task's PR link or state - the refresh sweep, the session-idle auto-link, the `pr-candidate` resolve after an agent's PR command, the forced re-resolve that follows a link write, the task-detail "Refresh pull request" control, or a move to To Do that dropped the task's PR link. It also follows an artifact the app linked and an issue link's title that a project open filled in. Distinct from `task:updatedByAgent` because no agent made the change: an agent's own `update_task` / `link_pr` still goes out on that channel and still toasts. Payload is the bare `projectId` |
| `task:movedByMobile` | on | Event: quiet (toast-free) board reload after a task was moved from the paired mobile app. A third provenance, distinct from both siblings above: `task:updatedByAgent` would announce "Task updated by agent" for a card the user dragged on their own phone, and this is not the app reconciling itself either. Sent at the move's commit point and again when it settles. Payload is the bare `projectId` |
| `task:movedByAutomation` | on | Event: quiet (toast-free) board reload after Kangentic moved a task on its own, as a Move to column automation does at a turn end (move origins `automation` and `workflow`). The run log records why, so nothing toasts. Sent at the move's commit point and again when it settles, so the card moves before a Done move's cleanup finishes. Renderer subscribes via `onMovedByAutomation`. Payload is the bare `projectId` |
| `task:changedInOtherWindow` | on | Event: quiet (toast-free) board reload after the user changed a task from a window other than the main one: the detached Agent Monitor's row menu or a task detail it hosts. That window has its own stores, so main sends this to the main window once each renderer task mutation (and `backlog:demote`) whose sender is not the main window settles, whether it succeeded or not. A `task:move` sends it at the move's commit point too, so the board is current before a Done move's worktree removal. `task:setDetailViewState` is the one task mutation left out, since the board never shows the layout it saves; the main window reloads its board and backlog for the open project or invalidates the named project's warm cache. The in-app monitor, the Workflows canvas menu and the board card's session row send nothing, since main cannot tell their writes from the board's; each resyncs the board itself (`resyncBoardAfterMonitorWrite`) when its write settles, and the in-app monitor resyncs it again as it closes. Renderer subscribes via `onChangedInOtherWindow`. Payload is the bare `projectId` |
| `workflow:completed` | on | Event: every task in a workflow reached Done (`WorkflowCompletedEvent`: id, title, task count, home project). The renderer raises the Workflow Complete toast and desktop notification, each behind its `notifications.*.onWorkflowComplete` switch. Renderer subscribes via `tasks.onWorkflowCompleted` |
| `workflow:reopenNotice` | on | Event: a person's move out of Done paused a running workflow, or the reopened tasks are back in Done and the engine resumed it (`WorkflowReopenNoticeEvent`: the workflow's home project and id, `kind` `paused` or `resumed`, the reopened tasks' display numbers). Sent by `workflow-reopen.ts`. The renderer raises a timed "Workflow paused" or "Workflow resumed" toast whichever project is on screen, since the person did the reopen, and a click opens the workflow. Renderer subscribes via `tasks.onWorkflowReopenNotice` |
| `workflow:stalled` | on | Event: a running workflow stalled on a task (`WorkflowStalledEvent`: workflow id, the task's project and id, its title, why). The renderer raises the Workflow Stalled toast behind `notifications.toasts.onWorkflowStalled`, for the project on screen; main raises the desktop notification itself, so it reaches a user with no window. Renderer subscribes via `tasks.onWorkflowStalled` |
| `task:spawnBlocked` | on | Event: the task's agent could not start. Fires for three steps, and the entry points differ per step. WORKTREE and CHECKOUT: only on create, promote, unarchive, MCP auto-spawn, or the phone's `start-session`, which deliberately keep the task (a move instead rejects the invoke, which the renderer already toasts). A phone Start reaches them through `autoSpawnForTask`; a phone Resume of a paused task reports its worktree and agent steps through `resumeTaskSession`'s `onFailed` hook, because the phone was answered at acceptance and no rejection reaches a toast (the desktop Resume button still rejects instead). Any git failure at those two steps fires this, not only the case where another task holds the checkout. AGENT (the spawn itself, most often a CLI that is not installed or not on PATH): every board-driven entry point including a drag move, because `spawnAgent`'s catch swallows that error and resolves the invoke, so this event is the only user-visible notice on that path. Without it the result is indistinguishable from a healthy spawn |
| `task:spawnWarning` | on | Event: non-blocking spawn anomaly - the agent still started. The trailing `kind` argument (`SpawnWarningKind`) is `base-not-refreshed` (its base branch could not be freshened, a network or credential fetch failure, so it may run from a stale base) or `setup-script-failed` (a Post-Worktree Script failed after the agent started, with `git.holdPromptForInitScript` off; see [Worktree creation](../worktrees/worktree-creation.md#the-agent-starts-while-the-script-runs)). The message is composed in main and toasted verbatim, cooldown-guarded per project and reason class so a bulk unarchive while offline produces one toast, not one per task |
| `task:stopScriptFailed` | on | Event: a project's Stop script failed for a task (`StopScriptFailedEvent`: project, task, title, and a `StopScriptFailure`: exit code and last line, timeout, or raw error). Nothing else changed: the pause stands and the reap goes on. Main sends at most one a minute per project, and the renderer words it, for the project on screen. Renderer subscribes via `tasks.onStopScriptFailed` |
| `task:autoCommandResult` | on | Event: the outcome of a task's auto_command injection (`AutoCommandResultNotice`: state, command, reason, discardedDraft, interruptedTurn, escalated). Rationed by `shouldNotify` so a routine delivery stays silent and only a failure, an escalation, or a discarded draft reaches the user |
| `task:conversationExpired` | on | Event: a resume found the agent had deleted the task's conversation, so the spawn started a new one from a recap (`ConversationExpiredNotice`: projectId, taskId, taskTitle, lastActiveAt). Sent once the new session exists, from the board spawn and from startup recovery alike, after main queues the notice. A signal: for the current project the renderer takes the queue with `task:takeConversationExpired` and toasts what it returns. Renderer subscribes via `tasks.onConversationExpired` |
| `task:takeConversationExpired` | invoke | Returns and removes a project's queued `ConversationExpiredNotice`s, oldest first (`projectId`), leaving out any whose task was deleted or archived while it waited. Called on the push above and whenever a project becomes current, which is what delivers a startup notice the push could not. Each notice toasts on its own as one sentence with the task's title and date ("its previous one" when the date is unknown). Renderer calls `tasks.takeConversationExpired` |
| `task:spawnProgress` | on | Event: spawn progress phase label during any board-driven spawn (move, create into a spawning column, backlog promote, MCP auto-spawn, restore from Done). A staleness note may trail the label, e.g. `Starting agent... (base 3 behind)` |
| `task:getSpawnProgress` | invoke | Fetch the queryable in-flight spawn-progress map (taskId -> phase label) so `syncSessions` can reconcile after HMR / project switch |
| `task:setDetailViewState` | invoke | Persist the task-detail dialog's layout blob (debounced from the renderer) so it restores across restarts. Pass null to clear. Does not bump `updated_at`. Opens only an existing project database, so a save that arrives after a project delete is dropped instead of recreating the deleted project's database. |

## Attachments (5 channels)
| Channel | Pattern | Purpose |
|---------|---------|---------|
| `attachment:list` | invoke | Fetch task attachments |
| `attachment:add` | invoke | Add attachment (base64 data). Announces the change on the board bus, and to the main window when another window made it |
| `attachment:remove` | invoke | Delete attachment. Announces as `attachment:add` does |
| `attachment:getDataUrl` | invoke | Get data URL for display |
| `attachment:open` | invoke | Open attachment in the system default application. Resolves to `''` on success or an error string the renderer surfaces as a toast; races a timeout so the invoke is always answered, and reveals the file in the file manager when no default app handles it |

## Local artifacts (28 channels)
A task's local artifacts (#1370), read from and deleted on the machine the project's files live on (the host for an SSH project). An invoke that reads or changes a task's artifacts names the project it was made in as its last argument. Handlers in `src/main/ipc/handlers/local-artifacts.ts`; see [Artifact tools](../../integrations/mcp-server/artifact-tools.md).

| Channel | Pattern | Purpose |
|---------|---------|---------|
| `artifacts:list` | invoke | The task's artifacts, read from disk, oldest first. Rewrites the task's `local_artifacts` index from what it read, and announces the board change when the index changed |
| `artifacts:urls` | invoke | Where the Artifacts view loads one artifact from: the viewer page's URL on the loopback server (`viewerUrl`), which carries this launch's token. The viewer reads the artifact's files from the same origin |
| `artifacts:deleteVersion` | invoke | Delete one version, under the task lock. Refused with a `RefusalError` when the artifact or the version is gone |
| `artifacts:deletePreviousVersions` | invoke | Delete every version older than the one named, under the task lock. Refused when the named version is not one the artifact holds, so a number past the newest never takes every version |
| `artifacts:delete` | invoke | Delete the whole artifact, its Original included, under the task lock, and drop its server token |
| `artifacts:send` | invoke | Send a message from the Artifacts view (Edit, or the notes on a version) to the task's agent, or to the Design agent's session when one is set. A message may carry the owner's pasted images, copied where that session opens them (to the host for an SSH session). Returns `{ outcome, sessionId, imagesNotSent? }`, the numbers of the images that did not go. A held message carries none, so it lists them all |
| `artifacts:warmAgent` | invoke | Start the task's Design agent ahead of its first message, as the view opens an artifact. Answers before it has started, and does nothing with none set, low memory, or the task in To Do or Done or without the worktree it is to get |
| `artifacts:publish` | invoke | Ask the Design agent to publish one version to the web with its adapter's publish tool (`artifactPublishing`). Main writes the files to upload first, a canvas as one canvas or one page. A fixed English request, queued behind the task's earlier sends and never saved as a version's prompt. Resolves once the request is in the agent's terminal; the outcome is `artifacts:publishEnded`. Refused with a `RefusalError` when the Design agent cannot publish or none is set, when that artifact is already publishing, when the agent is publishing another, or when the version is gone. A republish passes the artifact's own published page to update, never the link its Original came from |
| `artifacts:publishing` | invoke | The task's Publishes still running, `{ artifactId, version }[]`. Main holds them, so a window opened later or reloaded shows the spinner |
| `artifacts:showPublishButtons` | invoke | A window reports the Publish buttons it shows, as `projectId:taskId:artifactId:version` keys (`publishButtonKey`), the whole set each time (`src/main/artifacts/local/publish-buttons-shown.ts`). Main reads it when a Publish ends. A reload, crash or close clears the window's set |
| `artifacts:publishEnded` | on | Event: a Publish ended. `{ projectId, taskId, artifactId, version, artifactName, taskTitle, buttonShown, outcome, url?, failure? }`, with `taskTitle` null when the task is gone, `buttonShown` true when a visible, unminimized window shows that version's Publish button (a task popped out to its own window counts, so a page that lands there raises no toast), with `failure` one of `no-link` (the turn that read the request ended with no link), `agent-exited`, `timed-out` or `not-saved`. Sent to every window, and only the main window toasts it (`publish-toasts.ts`). On `published` the link is already in `artifact.json` as `published` and `artifacts:changed` follows |
| `artifacts:buildEnded` | on | Event: the turn that read a send's notes or Edit ended, or its session ended first, `{ projectId, taskId, artifactId, sessionId }`, saved or not (`src/main/artifacts/local/artifact-answer-turns.ts`). Main reads it off the agent's own hook events, because Claude takes a paste with the running turn's next tool result, or runs it as the next turn when no tool call is left, so the first Stop after a send is not always its answer. The view ends its building state only when the session and artifact match, and says nothing when no new version came, since a question is a send too. Sent to every window |
| `artifacts:newCanvas` | invoke | Make an artifact with one blank board as its v1, for the overview's New canvas card, and return it |
| `artifacts:still` | invoke | The picture an artifact's card shows, or one version's for the Timeline, as a JPEG data URL, or null for one with nothing to draw (a PDF, a sound, a plain file). Drawn once per save in a page nobody sees and kept in memory, never on disk |
| `artifacts:copy-picture` | invoke | Copy image, from the right-click menu of a card, a Timeline card or a selection on the canvas, or a board's Copy button: one board of a version or of the Original, drawn out of sight at the board's own width (a page at 1280) and put on the clipboard as a PNG in main. An optional crop, a selection's box in board pixels, cuts the copy to that part with a 16px margin. Kept nowhere. Returns false when there is nothing to draw or the page did not finish |
| `artifacts:importFile` | invoke | Make a new artifact whose Original is a dropped file, copied into `original/`: `{ fileName, sourcePath, importId? }` for a file on disk, at any size, or `{ fileName, dataBase64 }` for one with no path, up to 25 MB. A Cancel that lands after the copy but before the artifact is made throws the copy away |
| `artifacts:cancelImport` | invoke | Stop the copy of the dropped file `importId` names. A copy to a host stops at its next piece, its staging file is removed, and its `artifacts:importFile` rejects with a `RefusalError`. Ignored when no such copy runs in the project named |
| `artifacts:importProgress` | on | Event: a dropped file's copy to a host moved on. Payload `{ importId, sentBytes, totalBytes }`, at most four a second plus the last. Sent only to the window that dropped the file. A copy on this computer sends none |
| `artifacts:snapshotOriginal` | invoke | Make a new artifact whose Original is a link: the page loads in the task's browser jar and is saved into `original/` (a Figma link saves a picture). The load runs outside the task lock. One copy per task and link: a request while that link is being copied gets the same copy, and one for a link the task already holds a copy of gets that copy and loads nothing. Answers `{ outcome: 'saved', artifact }`, or `{ outcome: 'unopened' }` for a page this person can't open (an error answer, a sign-in elsewhere, a claude.ai page with no content frame), which saves nothing. A copy an older build marked `standIn` counts as none: the link loads again, and the copy fills that artifact in place. The copy is named after the link's name on the task, else the page's title |
| `artifacts:retakeOriginal` | invoke | Copy a link's Original again while the artifact has no version yet. The view asks on each overview open and each time a live link board is left; a frozen Original (v1 exists), one that is not a link, or one whose page can't be opened now comes back unchanged. A `provisional` copy (a page with a password field at its own address, a Figma link with no picture) never replaces one without that mark. A copy whose name nobody chose takes the link's name on the task, else the new page's title. A canvas link none of whose boards could be read is refused, and the copy it holds stays. Announces `artifacts:changed` only when it wrote |
| `artifacts:liveLinkGuest` | invoke | Tell main which webview guest shows a link's live board, so an Escape typed into that site can leave live. Refused unless the id names a webview guest of the calling window. The guest is never added to the Browser pane registry, so no `kangentic_browser_*` tool can find it |
| `artifacts:pickElement` | invoke | Name the element under a click on a board: `{ selector, text, rect }` in the board's own pixels, or null on empty space. With a width and height, the point is the corner of a Select drag's box and the answer names the outermost elements the box holds whole (90% of each), as one selector list with their texts joined and the box fitted around them, or null when it holds none. The board is a sandboxed frame the viewer cannot reach, so main finds it in the viewer guest by URL and runs `elementFromPoint` there. Refused unless the id names a webview guest of the calling window. Takes no project, since it reads a page and writes nothing |
| `artifacts:saveDesignGuide` | invoke | Save the owner's changes to the design guide from Settings > Artifacts: `{ opened, changes }`, the changes the guide held when it was opened and the ones to keep. A rule an agent added in between stays. An edit of any other shape is refused. Returns `{ persisted }`, and sends `config:changed`. Takes no project, since the guide is global |
| `artifacts:designGuideChanged` | on | Event: an agent changed the design guide with `kangentic_design_guide`. Payload `{ summary, taskId? }`, with the task when the change came from a note on its designs and none from a Command Terminal. Sent to the main window, which reads its config again and shows the summary in a toast, and to every task window, where only that task's shows it |
| `artifacts:openSettings` | invoke | A popped-out view's Choose agent: bring the main window forward and open Settings > Artifacts there |
| `artifacts:settingsRequested` | on | Event: the main window opens Settings > Artifacts |
| `artifacts:liveLinkEscape` | on | Event: Escape was typed into a live link guest. Payload is the guest's webContents id. Main swallows the key at the guest's `before-input-event` and sends this to the guest's host window |
| `artifacts:changed` | on | Event: an artifact was saved (by an agent's `kangentic_artifact_save`), renamed, deleted, or asked to be shown, once the task's index is written, or the task moved between two columns that run an agent. Payload `{ projectId, taskId, artifactId, version, opens?, shows?, closes? }` (`version` null for a delete; `opens` true when an agent made the task's first artifact, so its window opens the Artifacts view, never for a task in To Do; `shows: { version }` from `kangentic_artifact_open`, so the window shows that artifact at that version, null for its newest, even with the view already open, never for a task in To Do or Done, where the tool refuses; `closes` true, with a null `artifactId`, from `handleTaskMove` when both columns run an agent under the task's Board Profile (`isMoveBetweenAgentColumns`), so each window puts the Artifacts view away at once and shows the task's terminal). Sent to the main window, the detached Agent Monitor, which can host a task window, and a task's own window; each re-lists only a task it shows |

## Backlog (13 channels)
| Channel | Pattern | Purpose |
|---------|---------|---------|
| `backlog:list` | invoke | Fetch all backlog items (ordered by position) |
| `backlog:create` | invoke | Create a new backlog item |
| `backlog:update` | invoke | Update a backlog item |
| `backlog:delete` | invoke | Delete a backlog item |
| `backlog:reorder` | invoke | Reorder backlog items by ID array. An optional `movedId`, the dragged item, also has its `updated_at` stamped |
| `backlog:bulk-delete` | invoke | Delete multiple backlog items by ID array |
| `backlog:promote` | invoke | Promote backlog items to board tasks (move to a swimlane) |
| `backlog:demote` | invoke | Demote a board task back to the backlog. Takes a trailing `projectId` (the task's project, which the Agent Monitor names for a task of a project the board is not on) |
| `backlog:renameLabel` | invoke | Rename a label on every backlog item and board card, Done cards included |
| `backlog:deleteLabel` | invoke | Remove a label from every backlog item and board card, Done cards included |
| `backlog:remapPriorities` | invoke | Remap priority values across backlog items, board tasks, each automation row's `filter` levels, and each column's first message `filter` levels |
| `backlog:changedByAgent` | on | Event: backlog was modified by an agent via MCP tool call |
| `backlog:labelColorsChanged` | on | Event: label color mappings changed by agent via MCP tool call |

## Backlog Import (8 channels)
| Channel | Pattern | Purpose |
|---------|---------|---------|
| `backlog:importCheckCli` | invoke | Check that a source can be read: its CLI and sign-in, or for a folder source (Obsidian) that the folder exists and is inside a vault. An optional saved `repository` scopes the check for a per-site provider (Jira) and lets a folder source report a folder that moved; `authenticated: false` from a provider whose sign-in Kangentic holds makes the Import dialog's banner offer that provider's Connect |
| `backlog:importGetCached` | invoke | Read the persistent remote-item cache for a source (no network), for an instant dialog paint |
| `backlog:importReconcile` | invoke | Fetch items changed since the cache high-water mark, merge and prune, and return the merged set |
| `backlog:importExecute` | invoke | Import selected items into the backlog, hydrating deferred per-item detail (e.g. Azure DevOps comments) and downloading attachments. The Label the dialog held (`taskLabel`) is added to every item, once; `sourceId` is the fallback when the dialog did not send one |
| `backlog:importSourcesList` | invoke | List saved import sources for the current project |
| `backlog:importSourcesAdd` | invoke | Add a new import source (persisted in project config). A provider with a `prepareSource` hook (Jira, GitLab) checks the source against the remote first and refuses it with the popover's error line; others with an optional `resolveLabel` hook (e.g. Asana) enrich the stored label with a human-readable name. An optional `name` (a Script source, which no tracker names) is the source's name, at most 100 characters, and no `resolveLabel` replaces it. |
| `backlog:importSourcesRemove` | invoke | Remove a saved import source |
| `backlog:importSourcesUpdate` | invoke | Set or clear a saved source's Label (`{ id, taskLabel, name? }`), from Edit source in the row's menu. A non-blank `name` renames a source whose name was typed (a Script source); its imported items are matched by its command, so a rename imports nothing again |

## Board Auth - Asana (3 channels)
| Channel | Pattern | Purpose |
|---------|---------|---------|
| `boards:asana:authStatus` | invoke | Report Asana connection state: `{connected, email?}` |
| `boards:asana:setPat` | invoke | Validate a Personal Access Token via `/users/me` and persist it encrypted; returns `{ok, email?, error?}` |
| `boards:asana:clearCredential` | invoke | Remove the stored Personal Access Token |

## Board Auth - Jira (6 channels)
| Channel | Pattern | Purpose |
|---------|---------|---------|
| `boards:jira:authStatus` | invoke | Whether a sign-in is saved for the site `target` names (a pasted link, typed JQL or a saved repository): `{connected, account?, reason?, site?, prefill?, signInAvailable}`. With no `target`, whether any site has a sign-in, which Add Source asks when Jira is picked. `reason: 'ambiguous-site'` when typed JQL names no site and several are connected; `prefill` holds the site, method and email or username for Connect, never a secret; `signInAvailable` is false in a build with no Atlassian OAuth client id |
| `boards:jira:detectSite` | invoke | Normalize a site or link to its base URL and ask its anonymous `serverInfo` whether it runs Cloud or Data Center (falling back to the host name); returns `{site, deployment}` |
| `boards:jira:connect` | invoke | Check an API token, personal access token or password against `/myself` (retrying a scoped Cloud token through Atlassian's gateway) and persist it encrypted per site; returns `{ok: true, site, account}` or `{ok: false, code, site?, detail?}`. `method: 'oauth'` is refused here (`code: 'invalid'`): a browser sign-in goes through `boards:jira:signIn` |
| `boards:jira:signIn` | invoke | Sign in with Atlassian for `{site}`: open the consent page, wait for kangentic.com to hand the sealed tokens to the loopback listener, check the grant can open the site, and persist it encrypted for that site; resolves `{ok: true, site, account}`, `{ok: false, cancelled: true}` or `{ok: false, cancelled: false, error}` |
| `boards:jira:reopenSignIn` | invoke | Open the pending sign-in's consent page in the browser again |
| `boards:jira:cancelSignIn` | invoke | Stop waiting for the browser; the pending `signIn` resolves as cancelled |

## Board Auth - Linear (6 channels)
| Channel | Pattern | Purpose |
|---------|---------|---------|
| `boards:linear:authStatus` | invoke | Report Linear connection state: `{connected, kind?, userName?, signInAvailable}` |
| `boards:linear:setApiKey` | invoke | Validate a personal API key against Linear's `viewer` and persist it encrypted; returns `{ok, error?}` with Linear's own message |
| `boards:linear:signIn` | invoke | Run the browser OAuth sign-in (PKCE, loopback redirect) and persist the token pair; resolves `{ok, cancelled?, error?}` once Linear hands back |
| `boards:linear:reopenSignIn` | invoke | Open the pending sign-in's approval page in the browser again |
| `boards:linear:cancelSignIn` | invoke | Stop waiting for the browser; the pending `signIn` resolves as cancelled |
| `boards:linear:listTeams` | invoke | List the teams the saved credential can see, each with the team URL a picked team is saved under; `{teams, error?}` |

## Board Auth - Trello (8 channels)
| Channel | Pattern | Purpose |
|---------|---------|---------|
| `boards:trello:authStatus` | invoke | Report Trello connection state: `{connected, kind?, signInAvailable}`; `signInAvailable` is false in a build with no Kangentic Trello key |
| `boards:trello:connect` | invoke | Check an API key and token against Trello's board list and persist them encrypted. The Connect dialog sends only `kind: 'own-key'`, since Kangentic's key signs in through `signIn`; `kind: 'kangentic-key'` uses the key main holds and ignores one the renderer sends. Returns `{ok, field?, error?}` with Trello's own text and the field it blames |
| `boards:trello:openApproval` | invoke | Open Trello's read-only approval page, where Trello shows the token to paste. The Connect dialog opens it for the user's own key; `kind: 'kangentic-key'` opens it for Kangentic's |
| `boards:trello:signIn` | invoke | Sign in with Trello on Kangentic's key: open the approval page, wait for kangentic.com's return page to hand the sealed token to the loopback listener, check it with Trello, and persist it; resolves `{ok: true}`, `{ok: false, cancelled: true}` or `{ok: false, cancelled: false, error}` |
| `boards:trello:reopenSignIn` | invoke | Open the pending sign-in's approval page in the browser again |
| `boards:trello:cancelSignIn` | invoke | Stop waiting for the browser; the pending `signIn` resolves as cancelled |
| `boards:trello:listBoards` | invoke | List the open boards the saved token can see, each with its Workspace and the board URL a picked board is saved under; `{boards, error?}` |
| `boards:trello:clearCredential` | invoke | Remove the stored key and token |

## Board Auth - GitLab (6 channels)
| Channel | Pattern | Purpose |
|---------|---------|---------|
| `boards:gitlab:authStatus` | invoke | Whether a sign-in is saved for the server `target` names (a pasted link or a saved repository): `{connected, account?, reason?, site?, prefill?, readOnly?}`. `readOnly` is true when the saved sign-in lacks the `api` scope: it imports, but cannot create merge requests, and Reconnect GitLab says so. With no `target`, whether any server has a sign-in, which Add Source asks when GitLab is picked. A server with no saved sign-in is first asked whether it runs GitLab; one that is not GitLab rejects with "<host> is not a GitLab instance.", the popover's error line |
| `boards:gitlab:detectServer` | invoke | Normalize a server address (prefix kept) and ask its `/api/v4/version` whether it runs GitLab; returns `{ok: true, site, isGitLabCom, signInAvailable}` or `{ok: false, code, site?, detail?}` |
| `boards:gitlab:connectToken` | invoke | Check a personal access token against `/api/v4/user` and persist it encrypted per server; returns `{ok: true, site, account}` or `{ok: false, code, message?, site?, detail?}`, with GitLab's own text in `message` |
| `boards:gitlab:signIn` | invoke | Run the gitlab.com browser OAuth sign-in (PKCE, loopback redirect on a free port) and persist the token pair; resolves with the same result shape, `code: 'cancelled'` for a cancel |
| `boards:gitlab:reopenSignIn` | invoke | Open the pending sign-in's approval page in the browser again |
| `boards:gitlab:cancelSignIn` | invoke | Stop waiting for the browser; the pending `signIn` resolves as cancelled |

## Board Auth - Bitbucket (6 channels)
| Channel | Pattern | Purpose |
|---------|---------|---------|
| `boards:bitbucket:authStatus` | invoke | Whether a sign-in is saved for the server `target` names (a pasted link or a saved repository): `{connected, account?, reason?, site?, deployment?, prefill?}`. With no `target`, whether any server has a sign-in, which Add Source asks when Bitbucket is picked |
| `boards:bitbucket:detectServer` | invoke | Normalize a server address (context path kept) and ask whether it is Bitbucket; bitbucket.org is not asked. Returns `{ok: true, site, deployment, signInAvailable}` (`deployment` is `cloud` or `datacenter`) or `{ok: false, code, site?, detail?}` |
| `boards:bitbucket:connectToken` | invoke | Check an Atlassian API token with its email (Cloud) or an HTTP access token (Data Center) and persist it encrypted per server; returns `{ok: true, site, account}` or `{ok: false, code, message?, site?, detail?}`, with Bitbucket's own text in `message` |
| `boards:bitbucket:signIn` | invoke | Run the bitbucket.org browser OAuth sign-in (through kangentic.com, which holds the client secret) and persist the token pair; resolves with the same result shape, `code: 'cancelled'` for a cancel |
| `boards:bitbucket:reopenSignIn` | invoke | Open the pending sign-in's approval page in the browser again |
| `boards:bitbucket:cancelSignIn` | invoke | Stop waiting for the browser; the pending `signIn` resolves as cancelled |

## Backlog Attachments (5 channels)
| Channel | Pattern | Purpose |
|---------|---------|---------|
| `backlogAttachment:list` | invoke | Fetch backlog item attachments |
| `backlogAttachment:add` | invoke | Add attachment to a backlog item (base64 data). Announces `backlog-changed` on the board bus |
| `backlogAttachment:remove` | invoke | Delete backlog item attachment. Announces `backlog-changed` on the board bus |
| `backlogAttachment:getDataUrl` | invoke | Get data URL for display |
| `backlogAttachment:open` | invoke | Open attachment in the system default application. Same answer-or-timeout contract and file-manager fallback as `attachment:open` |

## Workflows (24 channels)

The Workflows page and the board's workflow cards. Every call but `workflow:listAll` names the workflow's home project; a task is addressed by its view key (its draft key before Start, its task id after). The handler routes reads and plan edits (list, supersessions, get, create, add, update and remove a task, link, route, wait, positions) through `src/main/workflows/workflow-view-service.ts`, which shapes the read model and edits a planned workflow by key; every rule a started workflow has is enforced once, in `workflow-service.ts`, which the view service calls and the MCP tools reach directly (start, pause, resume, rename and delete go there straight).

| Channel | Pattern | Purpose |
|---------|---------|---------|
| `workflow:listAll` | invoke | The Workflows page's list: every workflow on every project, finished ones included, each a `WorkflowListEntry` with its home project, the projects its tasks are on (home first) and its summary. A home whose database will not open lists none, and a workflow that cannot be summarized is left out; each is reported and the rest still list (`listAllWorkflowSummaries`). The renderer reads it one call at a time and joins a call made meanwhile to one trailing read (`loadAllWorkflows`) |
| `workflow:list` | invoke | One project's rows, for the board's card strips and locks: every unfinished workflow with its done, in progress, queued and blocked counts, and how many of its To Do tasks never started (`neverStartedCount`, for the Delete confirm) |
| `workflow:listSupersessions` | invoke | Every task of the project a workflow replaced at Start, by the workflow's current title and color, finished workflows included: the Done row's "Superseded by" line (`WorkflowRepository.listSupersessions`) |
| `workflow:get` | invoke | One workflow as the view draws it (`WorkflowDetail`): tasks with their route steps, links, card positions, each board's name and To Do and Done columns, and each task's plan approval (`WorkflowViewTask.planApproval`, a `TaskPlanApproval`: its own value, the value that applies, the plan columns' own, whether any plan column on its route runs an agent whose plans Kangentic can approve, the agent that cannot, or with a capable one on the route the agent whose plans still wait, the deciding column and whether the task has passed it; null with no plan column on its route), and the started tasks a draft makes wait (`startedWaiters`, which Start resets) |
| `workflow:create` | invoke | New workflow, from a To Do task (its brief) or from nothing |
| `workflow:rename` | invoke | Rename a workflow |
| `workflow:setTaskPlanApproval` | invoke | A task's own Plan approval, from the inspector or task detail's Workflow panel, by task key: `automatic`, `manual`, or null to follow the plan columns on its route (`setViewPlanApproval`). The columns' own value is stored as null, except while the workflow still holds a legacy whole-workflow value, when the pick is stored as given. Before Start it edits the draft task; after, it writes the task row (`TaskRepository.setPlanApproval`), bumps the revision and announces the task's board. Refused for a task past its plan column or in Done, and any other value is refused |
| `workflow:delete` | invoke | Delete a workflow; once started, its unfinished tasks stay as ordinary tasks. With `{ deleteNeverStarted: true }`, the ones that never started are then deleted through the task delete (`deleteNeverStartedTasks`). Answers a `WorkflowDeleteReport` (`deleted`, `failed`); the renderer toasts the tasks it could not delete |
| `workflow:start` | invoke | Create the planned tasks in To Do and their links. `resetTaskIds` names the started tasks the plan makes wait (`WorkflowDetail.startedWaiters`): Start resets each to To Do first, and a missing id refuses the start with nothing reset. Answers a `WorkflowStartReport` (`countedFinished`); the renderer toasts the take-ins already in Done that it counted as finished |
| `workflow:pause` | invoke | Pause every task's agent, a held task's included. Answers a `WorkflowPauseReport` (`paused`, `notLive`, `failed`); the renderer toasts the tasks it could not pause |
| `workflow:resume` | invoke | Resume every paused agent in its task's current column, and start one for an agent-column task with none (not a held task). A task waiting in a column that starts no agent stays as it is, unless a pause stopped its agent. Answers a `WorkflowResumeReport` (`resumed`, `started`, `alreadyRunning`, `failed`) |
| `workflow:addTask` | invoke | Add task: a planned task before Start, a task in To Do after. `boardId` names the board of its project; omitted is the project's home board |
| `workflow:updateTask` | invoke | Edit a planned task before Start. A changed `projectId` or `boardId` resets its route |
| `workflow:removeTask` | invoke | Remove a task from the workflow (a planned one is gone; a created one stays on its board) |
| `workflow:setLink` | invoke | Link or unlink two tasks (one waits for the other to reach Done) |
| `workflow:listJoinCandidates` | invoke | A board's tasks that can join the workflow (not in Done, not archived, in no workflow), for Add blocker |
| `workflow:addCardBlocker` | invoke | Make a task wait for a board task outside the workflow, which joins it where it is |
| `workflow:setRoute` | invoke | A task's route, as the column ids it visits |
| `workflow:setWait` | invoke | A task's Asked Waits, as the complete list of column ids where its card stops for the user (`setWait(projectId, workflowId, key, swimlaneIds)`). Refused while the workflow agent works; a plan not started is edited in place, a started task goes through `setTaskWaitsByIds`, which refuses a column it has reached |
| `workflow:setPositions` | invoke | Where hands placed cards, or null for the automatic layout; any other payload is refused; changes no plan revision |
| `workflow:agentOpen` | invoke | The pane shows the workflow agent: an existing session as it is (a paused one stays paused), else a start that resumes its conversation by id, or continues from the saved plan when one is saved (`buildWorkflowAgentContinueMessage`), or sends the first message (`src/main/workflows/workflow-agent.ts`). A workflow with tasks and no agent ever recorded is checked first, before the setting. A start with the Workflow agent setting incomplete spawns nothing and answers `setupNeeded`, and the pane asks for the setting. A workflow with tasks and no agent ever recorded (another session created it over MCP) spawns nothing and answers `startsOnRequest`, and the pane offers Ask for changes |
| `workflow:agentResume` | invoke | The pane's Resume: start the paused agent again on its own conversation, on the Workflow agent's current model and effort, for a conversation on the chosen agent (`setupNeeded` as for an open). Also the pane's Ask for changes, which starts the agent on a saved plan no agent has seen |
| `workflow:agentPause` | invoke | The pane's Pause: suspend the agent, keeping its conversation (its spend is captured first) |
| `workflow:changed` | on | A workflow or its tasks changed, whoever changed it, or a member task's session changed status or pauser, or went away (`workflow-session-refresh.ts`); an open view reloads it. Fanned to the main window and to each open Workflows, Agent Monitor and task window, so a task detail's workflow panel follows its task wherever it is open |

## Swimlanes (6 channels)

The four column writes act on the open project. An optional `projectId` names the board the edit was made on, and the write is refused once another project is open.

| Channel | Pattern | Purpose |
|---------|---------|---------|
| `swimlane:list` | invoke | Fetch the swimlanes of every board. An optional `projectId` reads another registered project's board (a workflow's planned task on it) |
| `swimlane:create` | invoke | Create swimlane with name, color, icon, role |
| `swimlane:update` | invoke | Update swimlane properties |
| `swimlane:delete` | invoke | Delete swimlane (blocked if has tasks) |
| `swimlane:reorder` | invoke | Reorder swimlanes by ID array |
| `swimlane:updatedByAgent` | on | Push event when an MCP agent changes a project's columns: a column create, update, or delete, or (reusing the same deliberately kind-agnostic signal) a same-column task reorder via `kangentic_reorder_tasks` / `kangentic_move_task`'s `position`, where no swimlane field itself changed |

## Automations (6 channels)

Replaced the `action:*` and `transition:*` channels, which had no renderer callers.

| Channel | Pattern | Purpose |
|---------|---------|---------|
| `automation:list` | invoke | Fetch every column's automations. An optional `projectId` reads another registered project's board, and an unregistered one reads as empty |
| `automation:replaceForColumn` | invoke | Replace one column's whole list (the Column Manager's Save). An optional `projectId` names the board, whose `kangentic.json` is written back |
| `automation:runsForTask` | invoke | Run history for a task, newest first |
| `automation:runAgain` | invoke | Re-run ONE automation against the task's current state, writing a fresh run row |
| `automation:runFailed` | on | Push event when a run failed or was interrupted, rationed per automation |
| `automation:runsInterrupted` | on | Push event after the project-open sweep, one summary per open |

## Board Config (17 channels)
| Channel | Pattern | Purpose |
|---------|---------|---------|
| `boardConfig:exists` | invoke | Check if `kangentic.json` exists for the active project |
| `boardConfig:export` | invoke | Export current board state to `kangentic.json` (auto-runs on project open, AFTER the open-time apply below) |
| `boardConfig:apply` | invoke | Apply pending config file changes (reconcile file into DB). The same apply also runs unprompted on project open when the file exists, before the export - see [Board Config Sync](../../settings/board-config.md#board-config-sync-kangenticjson) |
| `boardConfig:changed` | on | Event: `kangentic.json` or `kangentic.local.json` changed on disk, or an SSH host's `kangentic.json` changed (polled, not watched) |
| `boardConfig:warnings` | on | Event: the project-open reconcile's warnings for the board's warning banner, sent on every open (an empty list clears it) |
| `boardConfig:getLastWarnings` | invoke | The warnings of a project's last apply. The renderer fetches them each time a project becomes current, for the push it drops when it lands first (a launch restore, an open by folder path) |
| `boardConfig:getBoardProfiles` | invoke | Get the board's Board Profiles (see [Board config files](../../settings/board-config.md#board-profiles)). An optional `projectId` reads another registered project's board |
| `boardConfig:setBoardProfiles` | invoke | Replace a board's whole list of Board Profiles (team-scoped). An optional `projectId` names the board the list was edited for, and an unknown one is refused; omitted, the open project's. A board that is not open gets the file write and a plan approval refresh, with no change to its live sessions. A failed write rejects |
| `boardConfig:boardProfilesChanged` | on | Event: an agent (MCP) rewrote this project's Board Profiles |
| `boardConfig:getShortcuts` | invoke | Get task detail dialog shortcuts |
| `boardConfig:setShortcuts` | invoke | Update task detail dialog shortcuts |
| `boardConfig:localApplied` | on | Event: a `kangentic.local.json` change, or a remote project's open-time apply, reached the board; reload the board and shortcuts |
| `boardConfig:getPrompts` | invoke | Get a project's saved prompt entries from both board files: `(projectPath)` -> `{ team, local }` |
| `boardConfig:applyPromptChange` | invoke | Apply one saved prompt change (create, update, delete, reorder, add-starter): `(projectPath, change)` -> `{ ok: true, files }` or a refusal (`invalid`, `duplicate-name`, `stale`) |
| `boardConfig:promptsChanged` | on | Event: a project's saved prompts changed (a Settings save or a prompt tool); carries the project path |
| `boardConfig:setDefaultBaseBranch` | invoke | Set the team-shared default base branch in `kangentic.json` |
| `boardConfig:setStopScript` | invoke | Set a project's Stop script, named by project id, in `kangentic.json`, or in `kangentic.local.json` when that holds the key. Null or blank removes the team key or leaves an empty local value. Rejects on an unknown project, a file that exists but cannot be read, and a failed write |
