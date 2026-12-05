---
type: Reference
title: App IPC channels
description: "The remaining IPC channels: config, keybindings, mobile bridge, git and diff watching, shell, window, pop-out, Browser pane, clipboard, updater, GPU health, the crash notice, leftover processes, agent accounts, announcements, the MCP connection check, diagnostics, dictation and the dev-only preview channels."
tags: [ipc, channels, config, git, browser]
sources:
  - resource: src/shared/ipc-channels.ts
    title: IPC channel constants
  - resource: src/main/ipc/handlers/git-diff.ts
  - resource: src/main/git/branch-summary.ts
  - resource: src/shared/pop-out.ts
    title: PopOutKind and the pop-out window params
  - resource: src/main/pop-out/pop-out-window-manager.ts
    title: Pop-out window lifecycle
  - resource: src/main/ipc/helpers/task-windows.ts
    title: Closing a task's windows when its work ends
  - resource: src/renderer/pop-out/pop-out-changed.ts
  - resource: src/main/agent/mcp-connection-check.ts
    title: The MCP connection check
  - resource: src/main/ipc/helpers/mcp-connection-watch.ts
---
# App IPC channels

## Dev-only (preview) (8 channels)
Build-excluded from production via `__KANGENTIC_DEV__` (esbuild dead-code elimination); present only in `npm start` and `/preview` builds, never in shipped installers. Registered from `src/devtools/`, so it is not counted in any group's channel count below. The one exception is `app:restart`, which `src/main/index.ts` registers under the same flag and the App group counts.

| Channel | Pattern | Purpose |
|---------|---------|---------|
| `dev:createEphemeralProject` | invoke | Clone the current worktree into an isolated, throwaway preview project (TestHarness "Create Project" button); fills its working tree in the background and returns the usable `Project` |
| `dev:seedGitChanges` | invoke | Seed a realistic all-scopes / all-statuses git changeset (committed, staged, working) into each ephemeral preview repo (active task worktrees plus the project) so the Changes tab has content to exercise; silently skips any path outside the preview-projects root. Returns `DevSeedGitChangesResult` |
| `dev:seedLargeConversation` | invoke | Seed a throwaway task backed by a synthetic multi-thousand-turn Claude JSONL transcript (TestHarness "Seed Large Conversation" button; appends more turns on re-click) and open it in the Conversation viewer, for exercising the viewer's virtualization, in-viewer search, and open-at-position behavior against a realistic long transcript. Returns `DevSeedLargeConversationResult` |
| `dev:simulateLowMemory` | invoke | Read every host memory sample as low memory (`true`) or stop (`false`), so the workflow's memory gate and the `[host-memory]` spell log can be watched in a preview without exhausting the machine (TestHarness "Simulate Low Memory" toggle). Turning it on feeds the last sample to the gate at once; the spell log follows on the sampler's next tick |
| `dev:seedUsageData` | invoke | Seed days of realistic synthetic usage (sessions across several agents/models plus per-turn time series) into every registered project's usage ledgers via the real capture repositories, at descending volume per project (TestHarness "Seed Usage Data" button; appends another batch on re-click), so the usage dashboard has rich charts in a preview. Returns `DevSeedUsageDataResult` |
| `dev:seedKnowledgeGraph` | invoke | Seed a cluster-structured synthetic conversation corpus into the current project, hung off real tasks and session rows so provenance exists: the TestHarness "Seed Knowledge Graph" button's fallback when there is no real index to mirror. Vectors are written DIRECTLY rather than inferred, because real ONNX inference over hundreds of documents would take minutes before the Knowledge Graph showed anything, except for the newest `embeddingBacklog` chunks (1,000 by default), which are left for the embedding drain. Documents are drawn from planted topic clusters, so the map has a ground truth you can check by eye. Returns `DevSeedKnowledgeGraphResult` |
| `dev:seedKnowledgeGraphReal` | invoke | Mirror the real parent project's indexed conversations (chunks, vectors, index state, and the tasks and sessions they hang off) into the open preview project (TestHarness "Seed Knowledge Graph" button), so the Knowledge Graph shows a real corpus in a preview. `documentLimit` keeps only the most recent conversations; `sourceProject` (an id or a name, passed at run time) mirrors a different real project, which is how a second preview project is seeded to check the graph across projects; the newest `embeddingBacklog` chunks (1,000 by default) are copied without their vectors, so the embedding drain has real work the moment the map is built, and a count above the index's size leaves all of it pending, the backlog a model switch creates. The result's `modelTag` is the source's own; the harness then turns semantic search on with that model through the Settings panel's `updateConfig`, since a fresh preview has it off and the drain would otherwise never run. A tag no longer in the registry (vectors from a removed bge model) changes nothing, and semantic search stays off. Answers `{ unavailable }` when this machine has no real index to copy. |
| `dev:seedKnowledgeGraphDemo` | invoke | Register the web demo's sample install in the open preview as real projects, one per sample project at a repository with the History pane's history, writing the dataset's tasks and backlog and pointing each recorded session's row at its agent's own history, so main's indexer, embedding drain, and map pass build the demo's Knowledge Graph fixture. Driven by `scripts/capture-demo-knowledge-graph.mjs`; refuses a second seed into the same preview. Its second driver, `scripts/lib/demo-mcp-capture.mjs`, records an agent calling Kangentic's MCP tools: that plan also places each task in its column (`lane`), names each column's agent (`columnAgents`), and gives the recorded task its branch, base branch and worktree, and the result carries the project's MCP URL and the server's token (`mcpUrl`, `mcpToken`, null when the server is off). |

## Config (11 channels)
| Channel | Pattern | Purpose |
|---------|---------|---------|
| `config:get` | invoke | Fetch effective AppConfig (global merged with project overrides, and the board's team-shared default base branch). An optional `projectId` reads another registered project's |
| `config:getGlobal` | invoke | Fetch global-only AppConfig (no project overrides) |
| `config:set` | invoke | Update global config (partial merge). Resolves `ConfigSetResult` (`{ persisted }`), which says whether the write reached disk. Only the settings panel acts on it: this channel also carries window layouts, model caches and announcement dismissals, so a failure here is not necessarily something a user asked for (Sentry DESKTOP-1C) |
| `config:setSync` | sendSync | Update global config synchronously (blocks the renderer until the fs write completes); used on window close to persist the workspace layout before the renderer tears down. Puts the same boolean on `event.returnValue`, which the preload bridge discards: there is no renderer left to tell |
| `config:getProject` | invoke | Fetch project-level config overrides |
| `config:setProject` | invoke | Update project-level overrides; resolves `ConfigSetResult` |
| `config:getProjectByPath` | invoke | Fetch project overrides by filesystem path |
| `config:setProjectByPath` | invoke | Update project overrides by filesystem path; resolves `ConfigSetResult` for a background project as well as the current one |
| `config:syncDefaultToProjects` | invoke | Sync default config values to all project configs. Returns a bare count rather than `ConfigSetResult`: one click writes one file per project, and the count already excludes the ones that failed |
| `config:changed` | on | Bare-signal event fanned to every window (main + open pop-outs) after any `config:set` is applied; subscribers re-fetch via `config:get` so theme/settings sync live across windows |
| `config:writeFailed` | on | Push to the main window only, not broadcast to pop-outs (they show toasts too, but this reports one app-wide condition once, and a broadcast would raise it in every open window): a synchronous write to the data directory failed, so the change applies to this session but will not persist. Carries the user-facing message, which names the cause when the errno gives one (disk full, no permission, read-only volume, drive unavailable). Latched per failing source in `src/main/config/write-failure-notice.ts`, so it fires at most once until a later write to that source succeeds (Sentry DESKTOP-14/DESKTOP-13, DESKTOP-1C) |

## Keybindings (1 channel)
| Channel | Pattern | Purpose |
|---------|---------|---------|
| `keybindings:probeGlobal` | invoke | Probe whether each canonical combo can be claimed as a system-wide global shortcut (via Electron `globalShortcut`); returns `Record<combo, 'available' \| 'taken' \| 'unsupported'>`. Used by the Hotkeys settings tab to warn when a combo is already owned by the OS or another app. |

## Mobile Bridge (14 channels)
Machine-global (like Config), not project-scoped - backs the Mobile Devices settings tab. See [Mobile bridge overview](../../integrations/mobile-bridge/overview.md) for the pairing ceremony, roster, capability verbs, and relay transport this group fronts.
| Channel | Pattern | Purpose |
|---------|---------|---------|
| `mobile:getStatus` | invoke | Report bridge status: enabled, secure-storage availability, identity fingerprint, relay URL, relay transport state, paired device count, pairing-in-progress |
| `mobile:startPairing` | invoke | Mint a pairing token, connect the pairing relay slot, and return the QR payload URI. Supersedes a stale in-progress ceremony rather than throwing |
| `mobile:cancelPairing` | invoke | Cancel an in-progress pairing ceremony |
| `mobile:listDevices` | invoke | List paired devices (id, display name, capabilities, paired-at, live connection state and the time it last changed) |
| `mobile:revokeDevice` | invoke | Revoke a paired device: drop it from the signed roster and tear down its session |
| `mobile:renameDevice` | invoke | Rename a paired device (re-signs the roster entry, preserves paired-at) |
| `mobile:setDeviceCapabilities` | invoke | Update a paired device's granted capability verbs (re-signs the roster entry); no longer surfaced as settings-tab UI, kept as the enforcement/future-preset seam |
| `mobile:testRelay` | invoke | Reachability probe for a candidate relay URL ("Test connection"); validates server-side and never throws |
| `mobile:pairingSas` | on | Event: the SAS digits to display for the current pairing ceremony (no emoji) |
| `mobile:pairingConfirmed` | on | Event: the phone's sealed confirm frame opened and the device was auto-enrolled, with its deviceId and phone-supplied display name |
| `mobile:pairingEnded` | on | Event: pairing ended with a reason and a `kind` (`'cancelled'` \| `'failed'`); the desktop only surfaces a message for `'failed'` (mismatch, timeout, handshake error) - a plain cancel is already obvious from the UI returning to idle |
| `mobile:stateChanged` | on | Event: status or device list changed (pairing confirmed/revoke/capability update) |
| `mobile:getTerminalStreams` | invoke | The set of session ids a phone is streaming a terminal for - the set the bottom panel suspends its own terminals for. Seeds a renderer that mounts after the phone already subscribed (app start with a connected phone, window reload) |
| `mobile:terminalStreamsChanged` | on | Event: the phone-streamed session id set changed; keeps the renderer's copy current between seeds |

## SSH hosts (16 channels)
Machine-global like the mobile bridge, so none takes a trailing `projectId`: a host serves every project and must be addable with no project open. Backs the SSH settings tab and the Add project chooser. See [SSH remote hosts](../../platforms/ssh-remote.md).

| Channel | Pattern | Purpose |
|---------|---------|---------|
| `ssh:detectClient` | invoke | The `ssh` program on this computer: found, its version line, or the raw error. Main runs `ssh -V` once and answers later calls from that check; `{ refresh: true }`, which the SSH settings tab passes when it opens, runs it again |
| `ssh:listHosts` | invoke | Every host with its connection state, the link's own words about it, when the state last changed, and how many projects live on it |
| `ssh:probeHostKey` | invoke | Learn the key a host presents (type and fingerprint) without trusting it. Rejects with ssh's words when the host cannot be reached |
| `ssh:addHost` | invoke | Add a host: re-verify the fingerprint the user saw, set up how Kangentic signs in (SSH config, key file copy, or a created key installed with a password used once), install the host program, connect. Undoes its steps on a failure |
| `ssh:removeHost` | invoke | Remove a host: hide its projects and suspend their agents, delete the key Kangentic made and take it off the host when reachable. Deletes no project data, and the same address added again restores them |
| `ssh:clearHostData` | invoke | Delete Kangentic's boards, tasks, history, shell folders and transcript copy for a host's projects. Local only, the host stays |
| `ssh:updateHost` | invoke | Change a host's name, address or sign-in in place. A new address needs the fingerprint the user was shown. Refused while terminals run on the host, and a failed sign-in leaves the old keys and row |
| `ssh:listConfigHosts` | invoke | The `Host` names in this computer's `~/.ssh/config` (wildcards skipped, `Include` followed), for the address field's suggestions |
| `ssh:listDirectories` | invoke | The folders directly inside a directory on a host, with a git flag, for the Directory field's suggestions and Browse list. A missing directory reads as not existing, a host that cannot answer rejects |
| `ssh:reconnectHost` | invoke | Connect again now, installing the host program first if it is missing |
| `ssh:hostProgram` | invoke | What the Kangentic program on a connected host reports: its version, this app's version, when it started, how many terminals it holds and which versions are installed. Rejects with the reason when the host cannot answer |
| `ssh:checkKeyFile` | invoke | Whether a key file the user chose can be used. Rejects with the reason (not a private key, or a passphrase Kangentic never asks for), so the Add host form refuses it when it is chosen. Copies nothing |
| `ssh:probeChangedKey` | invoke | The key a host whose key changed presents now (type, fingerprint) and the fingerprint recorded before when it can be read. Trusts nothing |
| `ssh:trustNewKey` | invoke | Trust the fingerprint the user was shown for a host whose key changed: read the key again and require it to match, forget the old entry, record the new one, connect |
| `ssh:probeRemoteFolder` | invoke | Whether a folder exists on a host, and whether it is a git repository, as the host's own program says. Rejects with the reason when it cannot say |
| `ssh:hostsChanged` | on | Event: a host was added or removed, or its connection state moved |

## Notifications (5 channels)
| Channel | Pattern | Purpose |
|---------|---------|---------|
| `notification:show` | send | Show native OS notification (task name + project name) |
| `notification:clicked` | on | User clicked a notification (includes projectId, taskId) |
| `notification:pickSound` | invoke | Choose a custom sound for an event: main shows the file dialog, checks the file and keeps its own copy, and answers picked, cancelled or refused with the reason |
| `notification:readSound` | invoke | The bytes of an event's custom sound, by event key and never by path, or null |
| `notification:playSound` | on | Event, to the main window only: a desktop notification went out and left its sound to this window (includes the event key) |

## Shell (2 channels)
| Channel | Pattern | Purpose |
|---------|---------|---------|
| `shell:getAvailable` | invoke | List available shells |
| `shell:getDefault` | invoke | Get default shell |

## Shell utilities (4 channels)
| Channel | Pattern | Purpose |
|---------|---------|---------|
| `shell:openPath` | invoke | Open directory in file explorer |
| `shell:openExternal` | invoke | Open URL in default browser (http/https/mailto only; other schemes are rejected) |
| `shell:showItemInFolder` | invoke | Reveal a file or directory in the native file manager (Explorer on Windows, Finder on macOS); the path is normalized to platform separators before dispatch |
| `shell:exec` | invoke | Run a shortcut command in a folder. It starts in the pty host, detached and shown, and the app never stops it. Answers `{ pid }` once the start is confirmed, and `{ pid: undefined }`, never a rejection, for a command that could not start. An empty command or a folder that does not exist is refused |

## Fonts (no channel)
The Terminal tab's Font Family picker has no channel. `font.getAvailable` on the bridge reads Chromium's own font list in the window (`window.queryLocalFonts()`, in `src/preload/local-fonts.ts`) and keeps the families that measure fixed width, so listing fonts never reaches main and starts no process. The default session grants the app window the `local-fonts` permission for it (`src/main/permission-policy.ts`), and the Browser pane's session does not.

## Git (25 channels)
| Channel | Pattern | Purpose |
|---------|---------|---------|
| `git:detect` | invoke | Detect git installation (path, version, minimum version check) |
| `git:listBranches` | invoke | List branches for a repository, as `{ name, local }` rows: origin's newest first, then the local branches origin does not have, newest first and marked `local`. A local branch shaped like a task's own (`<slug>-<8 hex>` with at least one letter among the eight, `hasAutoBranchShape`) is left out, since every task leaves one. The open project's, or another registered project's by an optional `projectId`. In a folder git refuses as another user's (dubious ownership), it rejects with git's own refusal as a `RefusalError`, which the base branch picker shows in place of the list |
| `git:resolveRef` | invoke | What a base typed into the base picker names (`resolveRefForDisplay` in `src/main/git/base-ref.ts`): `{ ok: true, kind, sha }` for a branch, tag or commit SHA, or `{ ok: false, reason, error }`. `reason` is `git` when `error` is git's own stderr from `rev-parse --verify <ref>^{commit}`, else `empty`, `option-shaped`, `not-a-repo` or `not-a-base` (an expression such as `HEAD~1`), which the renderer words. Reads local refs only, unless the third argument is `{ fetchTag: true }` (the picker's typed Use row): then a value that resolves to nothing is first fetched from origin as `refs/tags/<value>`, in the project's git queue. An option-shaped value is refused before git runs. Same optional `projectId` as `git:listBranches` |
| `git:diffFiles` | invoke | List changed files with status and stats for a scope (working / staged / branch), for a single commit (`<oid>^..<oid>`) when `commitOid` is set, or for a completed task's whole change when `range` (`{ base, head }`, two full object ids) is set. Precedence is `commitOid`, then `range`, then `scope`. A `commitOid` or range end that is not a hex object id is refused before git runs |
| `git:fileContent` | invoke | Fetch original and modified file content for diff display (per scope, for a single commit when `commitOid` is set, or between the two commits of `range`, reading `base:<path>` and `head:<path>` with no working tree involved). A `filePath` or rename `oldPath` that is absolute, drive-relative, or holds a `..` segment, or a `commitOid` or range end that is not a hex object id, is refused before any read and returns empty text, as `git:fileImage` refuses it with unreadable sides |
| `git:taskChanges` | invoke | What a completed task changed, read from git alone (`src/main/git/task-changes.ts`), for the completed view's Changes tab, its Summary's commit and file rows, and its header strip. Takes `{ projectId, taskId }` and reads the task row (archived included). Resolves, in order: the task's linked commits when they form one run on the base's first-parent history (a range `oldest^..newest`, tried first because a rebase merge leaves the branch on pre-rebase hashes); the linked commits on their own with the union of their files when they do not; the task's unmerged branch (head `refs/heads/<branch>` else `head_sha`, start the newest of the merge-base, `fork_point_sha` and the reflog's creation point). Returns the range, up to 300 commits newest first with `webUrl` stamped as `git:commitGraph` does, the files biggest change first (each carrying `newestCommitSha` when there is no range), totals when a range resolves, and an `emptyReason` (`no-commits`, `indexing-off`, `not-in-clone`) when there is nothing to show. Linked commits come from the retrieval worker's `task.knowledge`; a worker that is down with nothing else to show throws, so the tab offers Retry |
| `git:fileImage` | invoke | Fetch both sides of a changed raster image or SVG as bytes for the Changes panel's image view, with the same per-scope revisions as `git:fileContent`. Each side is fingerprinted and sized before its bytes are read: a side from git from the header of one `git cat-file --batch` process (`src/main/git/git-object-reader.ts`), a working-tree side from `stat`. A side whose fingerprint (its blob id, or a working-tree file's size and modified time) matches one the caller passes in `knownFingerprints` answers `unchanged` without bytes, so a diff refresh does not resend an image that did not change. A working-tree side read within 2 seconds of its last write gets a fingerprint marked racy, which never matches, so the next refresh reads it again. A side over 10 MB returns its size alone. A Git LFS pointer answers `lfs-pointer`, and a side that cannot be read (a refused path, a missing object or file, a failed read) answers `unreadable`; a refused or missing path is quiet and any other failure is logged. A separate channel because the mobile bridge forwards `git:fileContent`'s result to the phone as JSON |
| `git:diffSubscribe` | send | Subscribe to file-system watcher for live diff updates on a worktree (working tree plus git metadata). Refcounted per sender window, so N windows (the in-app panel, the detached Changes window, per-file diff windows) can watch one path; the underlying watch arms once |
| `git:diffUnsubscribe` | send | Release THIS window's subscription for a worktree; the watcher and merge-base cache are torn down only when the path's last subscriber leaves (a destroyed window releases its subscriptions automatically) |
| `git:diffChanged` | on | Debounced event fired when watched worktree files or git metadata change on disk. Carries the watched folder's path, so a reader of one checkout (`useGitWorkState`) ignores every other |
| `git:checkPendingChanges` | invoke | Check whether a path has uncommitted or unpushed changes |
| `git:prefetchRemotes` | invoke | Warm the throttled all-remotes fetch for a worktree (fire-and-forget, non-interactive) so a following `checkPendingChanges` skips or joins it rather than starting its own; the board calls it when a worktree-backed card drag begins, and main skips it when the `git.autoFetch` switch is off |
| `git:branchSummary` | invoke | Lightweight branch summary for the Changes panel header: current branch and ahead/behind commit counts vs the base branch, and `addsNothing` when the commits ahead are already in the base (`branchAddsNothing`, asked only with commits ahead, four more git calls on a branch's first read and none on a repeat). It also returns the HEAD tip commit (hash, subject, timestamp), which the header no longer draws (History lists every commit). Cheap enough to run on every panel open and watcher fire. An optional `refreshRemote` flag makes the handler run the throttled all-remotes fetch first so `behind` reflects the actual remote; the panel passes it once per mount, never on watcher fires |
| `git:worktreeHead` | invoke | A checkout's live HEAD (`branch`, `sha`): two rev-parse calls, no fetch. `branch` is null on a detached HEAD or a git error and `sha` is null only on a git error, so the pair tells the two apart. The Command Terminal layer re-derives every window's branch pill from it on reattach and on every `git:diffChanged`. Unqueued, like `git:branchSummary` |
| `git:commitGraph` | invoke | Topo-ordered commit history (commits with parent links plus resolved tip / base / merge-base anchors) for the Changes panel's commit-history browser. Each commit the primary remote has (one bounded `git rev-list ... --not --remotes`) carries a `webUrl` built by the PR connector that claims that remote (`commitWebUrl`, GitHub or Azure DevOps), and the result names the host in `webProviderName`; a commit only this clone has gets none. Local-only and fail-safe, like `git:branchSummary` |
| `git:fileHistory` | invoke | Commits touching a single file (`git log --follow`), newest first, for the Changes panel's per-file history popover. Local-only and fail-safe |
| `git:blame` | invoke | Per-line blame (`git blame --line-porcelain`) - short hash, author, date per line of the file's current content - for the DiffViewer blame gutter. Local-only and fail-safe |
| `git:workState` | invoke | A checkout's `GitWorkState` (`src/main/git/work-state.ts`): its branch, the uncommitted, staged and conflicted file counts, commits no remote has, commits ahead of the base, whether those add anything to the base (`addsNothingToBase`), where a push goes, and whether a pull request can be created. Null when git could not answer. Read by the Changes button's badge, the Changes panel's line and the window menus through `useGitWorkState` |
| `git:commit` | invoke | Commit a checkout, and push it with `pushAfter`. Takes a `GitActionTarget` (a task id or a Command Terminal's slot, never a folder), the message, and a trailing `projectId`. Returns a `GitActionResult`. See [Git actions](../worktrees/git-actions.md) |
| `git:push` | invoke | Push a checkout's commits to its branch on the remote, with `-u` on the first push. Same target, result and `projectId` |
| `git:createPullRequest` | invoke | Push when needed, then create the pull request through the PR connector and link it to the task. Same target, result and `projectId` |
| `git:stageFiles` | invoke | Stage (`staged: true`) or unstage whole files, named or `'all'`, in a checkout. Same target and `projectId`. Runs while the agent works; refused when the folder is gone or on another branch |
| `git:fileSnapshot` | invoke | A file's `git hash-object` id (or none for a missing file), taken when the Discard confirm opens. A read, not a stamped mutation |
| `git:discardFile` | invoke | Discard one file's unstaged changes, checked against the snapshot id first: a file that changed since is refused. A tracked file goes back to its staged or committed version, an untracked one is deleted. Same target and `projectId` |
| `git:draftText` | invoke | A commit message or pull request description drafted by the Automation agent, or the stand-in with `drafted: false` |

## Dialog (2 channels)
| Channel | Pattern | Purpose |
|---------|---------|---------|
| `dialog:selectFolder` | invoke | OS folder picker. With options (Add project) it offers New folder and starts at `options.defaultPath`, else home. Without (relocate, locate) it starts at the parent of the last folder it returned, else home, because Electron 43 otherwise opens in Downloads. Returns the path, or null on cancel |
| `dialog:selectFile` | invoke | OS file picker for one file (the Add host key file). Opens in `options.defaultPath`, where a leading `~` is the home folder, and falls back to home when that folder is not there. Returns the path, or null on cancel |

## Window (6 channels)
| Channel | Pattern | Purpose |
|---------|---------|---------|
| `window:minimize` | send | Minimize the sending window (resolved via `BrowserWindow.fromWebContents(event.sender)`, so this operates on whichever window - main or a pop-out - actually called it) |
| `window:maximize` | send | Maximize/restore the sending window |
| `window:close` | send | Close the sending window |
| `window:flashFrame` | send | Flash the sending window's taskbar icon to attract attention |
| `window:isFocused` | invoke | Check if the sending window has focus (for the renderer's spawn-stall/plan-complete notification gating; the idle/crash desktop notifier resolves focus synchronously in main instead - see `src/main/notifications/desktop-notifier.ts`) |
| `window:captureRegion` | invoke | A JPEG data URL of a rect of the sending window (CSS pixels, scaled by its zoom factor for `capturePage`), or null. The Command Terminal's swap drag floats it under the pointer as the picture of the dragged terminal |

## Pop-out Windows (6 channels)
Detach a registered UI surface (`stats` for usage stats, `changes` for git changes, `changes-file` for a single changed file's diff, `browser` for the task Browser pane, `monitor` for the Agent Monitor, `knowledge-graph` for the Knowledge Graph, `command-terminal` for a project's Command Terminal panel) into its own OS-level `BrowserWindow`. A surface's scope is global, task or project: `command-terminal` is the one project-scoped kind, keyed `command-terminal:<projectId>` and read back by `parseProjectPopOutInstanceKey`, with the project name in its params only as a boot seed for the window title. See `src/shared/pop-out.ts` for the surface registry (`PopOutKind`, params, per-surface push fan-out) and `src/main/pop-out/` for the window manager + broadcast helper. Distinct from the in-app DOM window manager (`src/renderer/window-manager/`), which tiles movable panes inside the single main `BrowserWindow`. Most kinds are singletons per instance key; `changes-file` is additive (one window per file, opened by double-clicking a Changes file row) with a main-side `maxInstances` cap and a cascade offset for each additional window of the kind. It opens maximized until the user resizes, moves, or maximizes one (that preference then persists per kind, like every pop-out; un-maximizing restores the default float). A task's windows (`changes`, `changes-file`, `browser`) also close when the task's work ends: a move to Done, a reset to To Do, a backlog demote, an unarchive into To Do, a delete (single, bulk, MCP, or a move to another project) and a project delete. Main closes them with `PopOutWindowManager.closeForTask`, through the same `close()` a user close runs, so `popOut:changed` and its close effects are identical. It runs after the task's sessions have ended, so a closing Browser window is never handed off to an offscreen lane, and before the process reap and the worktree removal. The same call destroys the task's offscreen lane (`closeTaskWindows` in `src/main/ipc/helpers/task-windows.ts`). A parked task keeps its windows: Pause, Stop and a column that starts no agent close nothing. A `browser` window's task can be a Command Terminal's owner key (`command-terminal::<projectId>::<slot>`), whose own colons `parsePopOutInstanceKey` keeps by reading the rest of a `browser` key as the task. The `command-terminal` window declares `needsWebview` and fans out the Browser pane's open, close, offscreen and stopped-page pushes, since it hosts its terminals' panes. The `monitor` window fans out the offscreen and stopped-page pushes too, for the task details it hosts.
| Channel | Pattern | Purpose |
|---------|---------|---------|
| `popOut:open` | invoke | Open a surface's pop-out window (kind + params), or focus it if already open; resolves `false` when the kind's `maxInstances` cap refused the open (currently only `changes-file`) |
| `popOut:close` | invoke | Close a surface's pop-out window |
| `popOut:focus` | invoke | Focus (and restore if minimized) a surface's pop-out window |
| `popOut:isOpen` | invoke | Whether a surface's pop-out window is currently open |
| `popOut:listOpen` | invoke | List the instance keys of every currently-open pop-out window |
| `popOut:changed` | on | Event: the set of open pop-out windows changed; pushed to the main window only. Handled by `renderer/pop-out/pop-out-changed.ts`, which mirrors the set into `pop-out-store.ts` (so in-app triggers - app rail, title bar, headers - flip between "open" and "focus") and then applies the effects a window OPENING or CLOSING implies: a closed `changes` window leaves its task's inline Changes panel CLOSED rather than reclaiming the split; a `command-terminal` window opening hides that project's in-app panel, and closing it arms the pending-open flag so the panel comes back, but only while that project is current and still has a Command Terminal running. Those effects hang off this push and NOT off `pop-out-store.setOpen()`, which `popOut:listOpen` also drives on mount and on every HMR re-sync; `browser` masks its pane the same way but deliberately still reclaims on close |

## Analytics (3 channels)
| Channel | Pattern | Purpose |
|---------|---------|---------|
| `analytics:trackRendererError` | send | Report a renderer-side error to main, with a `RendererErrorContext` (`boundary`, `panel?`) saying where it came from. See [Error reporting (Sentry)](../../telemetry/error-reporting.md). |
| `analytics:getClientId` | invoke | The analytics ID every usage event carries, or null before startup resolves it; Settings > Privacy shows it with a Copy button. See [Usage analytics](../../telemetry/usage-analytics.md). |
| `analytics:trackFeatureUsed` | send | Report one use of a curated adoption feature; main re-validates against `ANALYTICS_FEATURES` and dedups to once per feature per day. See [Usage analytics](../../telemetry/usage-analytics.md). |

## App (2 channels)
| Channel | Pattern | Purpose |
|---------|---------|---------|
| `app:getVersion` | invoke | Get Electron app version string |
| `app:restart` | invoke | Dev only: restart through the normal quit, which under `npm start` rebuilds main, preload and the workers first. Main registers it only in a dev build. Never renamed or removed, because it is called when main is older than the renderer. |

## Clipboard (3 channels)
| Channel | Pattern | Purpose |
|---------|---------|---------|
| `clipboard:readImage` | invoke | Read the native clipboard image through the async `clipboard.read()` (Electron 44 removed `readImage()`), cap its long edge at `IMAGE_LONG_EDGE_CAP`, prune stale `pasted-image-*` files from the temp directory (24h age limit, 40-file cap), save it to a temp file, returns file path, or null when the clipboard holds no image or the read fails |
| `clipboard:saveImage` | invoke | Save PNG bytes the renderer decoded from a dropped image (a format the agent CLI cannot attach from a path, such as bmp) into the same temp directory under the same cap and prune; returns the file path, or null when the bytes are not a decodable image or the write failed |
| `clipboard:writeText` | invoke | Write text to the native clipboard (focus-independent; used by terminal copy and the OSC 52 handler) |

## Browser pane (35 channels)
| Channel | Pattern | Purpose |
|---------|---------|---------|
| `browser:captureSend` | invoke | Write the page capture to the session captures dir and submit a structured prompt to the agent's PTY via PasteEngine: the note, or the numbered `annotations` (each annotation out of the screenshot with its own capture copied beside it, and element detail moved to an XML file past 6,000 characters). Carries the TASK's `projectId` in its input |
| `browser:annotationsLoad` | invoke | A task's saved annotation draft, or null. Takes a trailing `projectId` (the TASK's project) |
| `browser:annotationsSave` | invoke | Replace a task's annotation draft and delete the captures it no longer names. Same trailing `projectId` |
| `browser:annotationsSaveCapture` | invoke | Save one capture of the visible page for a task's draft; resolves its id. Same trailing `projectId` |
| `browser:annotationsDiscard` | invoke | Delete a task's draft and its captures (Clear, or a Send that landed). Same trailing `projectId` |
| `browser:urlGet` | invoke | Get the project default URL and per-task URL override for a given task. Takes a trailing `projectId` (the TASK's project, not the open board's) resolved via `resolveProjectContext`: a popped-out or retained pane outlives a project switch, so the ambient current project would route it to the wrong sidecar |
| `browser:urlSetTask` | invoke | Persist a per-task URL override. Same trailing `projectId` |
| `browser:urlClearTask` | invoke | Remove the per-task URL override (falls back to project default). Same trailing `projectId` |
| `browser:clearStorage` | invoke | Wipe cookies, localStorage, IndexedDB, service workers, and HTTP/auth caches across the project's task-keyed embedded browser partitions, its identity jar, and the legacy shared jar. Saved URLs are kept. |
| `browser:jarEnsure` | invoke | Sync a task's cookie jar with the project identity jar before the pane's guest attaches, so it opens already signed into shared non-localhost (IdP) sessions. Takes the pane's own `projectId` (no ambient fallback, since the pane's partition is computed from that same value) and never rejects; the renderer caps the wait at 3s |
| `browser:zoomChanged` | push | Broadcast the new zoom factor after Ctrl+wheel is applied in the main process (the webview's `zoom-changed` event lives on WebContents, not the DOM tag, so the renderer learns about wheel zoom only via this push). Carries the guest's `webContentsId` alongside the factor: one window can host several panes, and a factor-only broadcast made all of them adopt a zoom applied to just one |
| `browser:paneRegister` | invoke | Register an open Browser pane's guest webContents (taskId, sessionId, webContentsId, url) with the main-process pane registry so the `kangentic_browser_*` MCP tools can target it. The handler backfills `projectId` from the session registry rather than trusting the renderer's ambient current project, since that is the field cross-project scoping is enforced on. A guest that is already gone or destroyed is refused quietly: the handler returns without registering and throws nothing, so the dead id of a page that closed itself cannot bind again |
| `browser:paneUnregister` | invoke | Unregister a Browser pane on unmount, keyed on the `webContentsId` that instance registered with. The registry is keyed on the guest, so this removes only that guest's entry: an out-of-order unmount between the in-app pane and its pop-out cannot clobber a newer registration for the same task, and a malformed id is a harmless no-op. The guest's own `destroyed` event is the backstop |
| `browser:paneUserClose` | invoke | The user's Close browser control, sent BEFORE the pane unmounts so the guest's surface handle retires with reason `user-closed`. That reason is deliberately outside the hand-off allowlist (`HANDOFF_REASONS`), so no offscreen lane is stood up to re-spend the memory the user just reclaimed; the agent's next call on the old handle gets `surface-gone` saying the user closed it. The unmount that follows unregisters a guest the registry no longer knows, which is a no-op |
| `browser:paneVisibility` | invoke | Renderer to main: where a registered pane currently sits on screen (`showing` / `hidden` / `parked`; lanes are `offscreen`). Only the renderer knows, since a pane can be held behind the terminal or parked with its window closed while its guest stays mounted and driveable. Surfaced to agents through `kangentic_browser_list_panes` and `kangentic_browser_open_pane` so a tool call can tell whether the user can see what it is doing |
| `browser:paneOpenRequest` | push | Main asking the renderer to open a task's Browser pane, behind `kangentic_browser_open_pane`. Pane open state is renderer-owned (`browserOpenTasks`), so main cannot set it directly. Fire-and-forget: main validates every precondition itself (the open project, the per-project `browser.enabled` gate, the task row, the URL it seeds first) and then awaits the pane REGISTRY rather than a reply, because only a registered live guest proves the pane is driveable. Carries the agent's `purpose` as a third argument (`for-user` or `own-work`, absent reads as `for-user`): the renderer mounts an `own-work` pane held behind the terminal and a `for-user` pane showing, and on the warm path main sends an `own-work` call no push at all (decision 46) |
| `browser:paneCloseRequest` | push | Main asking the renderer to close Browser panes, behind `kangentic_browser_close_pane`, and when a pane's page calls `window.close()` (decision 49 in `docs/architecture/embedded-browser/decision-log.md`). Carries the taskIds main computed: each target pane's task, plus the task of every detached Browser window being closed, including one with no pane registered in it. Main sends it before closing any window, because closing a detached window docks it back and would re-mount the in-app pane. The renderer must not re-derive them, since `browserOpenTasks` is not project-keyed and the board store holds only the open project's tasks, so a retained backgrounded pane would be invisible to a board lookup |
| `browser:popOutNavigate` | invoke | Renderer to main: a user's click on a link asks for the Kangentic browser, and the owner's pane (a task's, or a Command Terminal slot's) is in a Browser window of its own. Main sends the URL to that one window on `browser:navigateRequest` and raises it. Resolves false when no such window is open or the URL is not http(s), and the renderer opens the default browser instead |
| `browser:navigateRequest` | push | Main to one Browser pop-out window, never a broadcast: load this link in the owner's pane. The window keeps its own session store, so it puts the URL in its own `browserNavigateRequests`, the entry a docked pane takes a link click through. Never routed through the CDP driver, which would veil the pane as agent-driven |
| `browser:agentInput` | push | An agent has started or stopped driving a guest, carrying the guest's `webContentsId` (one window hosts several panes). Debounced to the whole BURST rather than each tool call: announcing every call made the pane hand focus back between consecutive calls, measured at 810 focus events in one drive against 11 debounced. Drives the visible state - the pane gets a veil, an accent border and a label, and the terminal stays bright - and arms the focus guard. The active edge carries a third argument, `reason`: the line the owner's agent gave in its last `kangentic_browser_open_pane` (or null), which the pane's drive label shows as "Agent is <reason>". The end edge carries none. See `.claude/rules/agent-driven-focus.md` |
| `browser:viewportOverride` | push | Main to renderer: the emulated viewport a guest is now laying out against. The pane cannot see this for itself, because an override is a CDP-session property main owns and the guest's own widget size never changes, so without the push the page silently renders at a width nothing on screen accounts for. Drawn as a chip with a reset control, which is also the user's escape hatch once the agent that set it is gone |
| `browser:viewportClear` | invoke | The user clearing a pane's viewport override from that chip. Separate from the agent's own `reset`, so the user is never waiting on an agent to give their pane back |
| `browser:paneWidgetSize` | invoke | Renderer to main: the `<webview>` element's own size in CSS pixels. Main cannot measure it (its window is the whole app, several times the pane) and it is what a requested viewport is fitted against, so without this report a fit computes a zoom of 1 and leaves the page cropped. Under a viewport override a capture also reads the element's box from the host renderer when it is taken (`captureSurfaceAtCaptureTime`) and only lowers this recorded size to it. This report stays the one value written to the registry |
| `browser:viewportGet` | invoke | Which override, if any, this guest is already under. A pane that mounts AFTER the override was set, a pop-out or a re-register, missed the push, so it asks once on registration rather than showing nothing |
| `browser:offscreenSurfaces` | push | Main to renderer: which tasks currently hold their one browser surface in its OFFSCREEN form. The whole set on every change, never a delta, because a renderer that missed one push would stay wrong forever. This is what makes an offscreen surface visible at all: the card globe and the task-detail Browser pill both read `browserGuestTasks`, written in exactly one place (`BrowserPane.tsx`, on the guest's `dom-ready`), so a main-process offscreen window set nothing and the user had no way to know one existed, let alone close it |
| `browser:offscreenSurfacesGet` | invoke | The same set, asked for once on mount and after an HMR update. A push-only channel leaves a reloaded renderer blank until the next change, and an offscreen surface can sit unchanged for a whole session |
| `browser:crashedSurfaces` | push | Main to renderer: which browser owners' pages have stopped (their renderer process is gone), keyed by owner key with why (`out-of-memory` or `crashed`). The whole map on every change. The Browser pill's badge and the card globes turn red from it. Main is the one writer because a page can stop where no renderer of the window showing the mark runs: an offscreen lane, or a pane in a Browser pop-out |
| `browser:crashedSurfacesGet` | invoke | The same map, asked for on mount and after an HMR update |
| `browser:offscreenClose` | invoke | The user's "Close browser" on a task whose surface is offscreen. There is no guest in `browserGuestTasks` to retire and no pane to unmount, so the ordinary close path is a silent no-op for it, which would leave a control that says Close and does nothing. Main destroys the offscreen window directly |
| `browser:commandTerminalStateGet` | invoke | A Command Terminal slot's saved Browser layout (`{ open, ratio }`) for a project and slot, or null. A task keeps the same two facts on its row (`detail_view_state`); a terminal has none, so main keeps them per project and slot in `.kangentic/command-terminal-browser.json` (`command-terminal-browser-store.ts`). Read once per renderer per slot, which is how the pane reopens after a restart restore and in the detached Command Terminal window, whose store starts empty. Routed by the explicit project id |
| `browser:commandTerminalStateSet` | invoke | Save a Command Terminal slot's Browser layout as it changes. Written only while the slot runs a terminal; a terminal's final end clears the entry in main |
| `browser:userKeyDuringDrive` | push | A keystroke the user made while an agent held the guest's focus, already encoded as terminal bytes (`src/shared/terminal-key-encoding.ts`). Main intercepts it at `before-input-event` so it never reaches the page, and the pane writes it to the terminal the user was typing in. CDP input does not travel that path, so an event arriving mid-drive is the user's |
| `browser:paneShortcut` | push | A Browser pane tool shortcut (`browser.inspect`, `browser.draw`) the user typed while the guest held keyboard focus, with the guest's webContents id. A guest key never reaches the host document, so main matches it at `before-input-event` (`src/shared/browser-pane-guest-shortcuts.ts`), keeps it from the page, and the pane hosting that guest runs the action |
| `browser:downloadDone` | push | A download from a guest finished, carrying `{ fileName, filePath, state }` for the toast, whose card shows the file in its folder on a click (reusing the existing `shell:showItemInFolder`). Sent to the INITIATING guest's host window, resolved per download rather than captured at install time, since one `Session` serves every pane in a worktree |
| `browser:guestMouseButton` | push | A guest page's mouse BACK / FORWARD button went down or up, carrying the guest's `webContentsId` and a MAIN-stamped `at`. A guest consumes the mouse outright - measured, one real back press produced 31 events inside the page and ZERO on the host window - so no renderer listener can see the button that push-to-talk and back-navigation both live on. `webContents.on('input-event')` does see it, and reports a true down/up PAIR, which is what makes push-to-HOLD possible rather than a one-shot toggle. The timestamp is stamped in main because the renderer's own clock is congested by the work a press starts (mic permission, engine start, AudioWorklet load: an 80ms timer measured 414ms), which would misfile a tap as a hold |

## Updater (6 channels)
| Channel | Pattern | Purpose |
|---------|---------|---------|
| `updater:getStatus` | invoke | The updater's current `UpdateStatus` (phase, version, notes, release date, waiting count, blocked reason, `passwordRequired`, `supported`), read by the renderer at boot and on an HMR re-sync. A dev or no-manifest build answers `supported: false` |
| `updater:check` | invoke | Check now. Resolves once the check settles; the outcome arrives on `updater:status`. A check the user asks for always runs; a wake, unlock or network check within a minute of the last one does not |
| `updater:install` | invoke | Restart into the downloaded update: at once when no local agent works, else status `waiting` until every one is at a safe point through a short settle |
| `updater:cancelInstall` | invoke | Stop a waiting Restart to update; the status goes back to `ready` |
| `updater:releaseHistory` | invoke | Published releases for the Updates page's Earlier releases, newest first, from GitHub's releases list, fetched once per run and again only when a newer version appears. A failure answers `{ ok: false }` and is not cached, so a later call fetches again |
| `updater:status` | push | Every `UpdateStatus` change, to the main window. A blocked install (below) arrives as phase `blocked` with main's message and, where one applies, an install command or a download link, which the Updates page header shows. Every OTHER updater failure stays silent by design; see the "counted, not reported" family in `docs/telemetry/error-reporting.md` |

A blocked install is one that cannot update itself until the user acts: the macOS read-only volume (Sentry DESKTOP-1A), a denied macOS administrator prompt (DESKTOP-4M), a macOS copy whose signature no release satisfies (DESKTOP-2R, set only once the copy's own signing is read, and not for a copy signed by our team, since downloading it again would fetch the same release), a `.deb` install with no package manager (DESKTOP-R), or a Linux host whose only elevator is a sudo that cannot prompt from a GUI app (DESKTOP-44, set once `sudo -n true` confirms it). It is state, not a notice, so a condition the updater keeps rediscovering only sets the same state again.

## Leftover processes (4 channels)
| Channel | Pattern | Purpose |
|---------|---------|---------|
| `leftoverProcesses:report` | push | What a burst of terminal transitions stopped, could not stop, and left running (`LeftoverProcessReport`), one report per burst so a bulk delete is one toast, stamped with when it was sent (`reportedAt`, UTC) for the age the sticky toast and the list header show. Main window only. Never sent when nothing was left running. See `src/main/ipc/helpers/leftover-process-reports.ts` |
| `leftoverProcesses:stop` | invoke | Stop one reported process, with everything under it, by the id its report minted (never a pid). Resolves `'stopped'`, `'ended'` or `'failed'`. Not project-scoped: the id carries its own identity |
| `leftoverProcesses:stopSettled` | push | The real outcome of a Stop that `stop` answered `'failed'` because main stopped waiting for the pty host, which finished it anyway (`LeftoverStopSettled`). The row takes it only while it still reads failed; no toast. Main window only |
| `leftoverProcesses:check` | invoke | Which reported processes, named by their report ids, have ended since the report. The pty host checks each by pid and start key, never a scan (`isRunning` on the reader), and an id main no longer knows, or a process it cannot read, is left out. Asked by `useLeftoverRecheck` while a row that claims a live process is on screen, through its toast or its open list; an ended one retries its Done task's worktree removal, as a Stop does |

## Agent accounts (18 channels)
Machine-global (like Config), never project-scoped. Backs Settings > Accounts and the toasts of the continuation at a usage limit, through `ElectronAPI.accounts`. Handlers live in `src/main/ipc/handlers/accounts.ts`. See [Agent accounts](../../integrations/accounts.md) for the account model, the sign-in and the continuation.
| Channel | Pattern | Purpose |
|---------|---------|---------|
| `accounts:list` | invoke | Resolves `AgentAccountsList`: one card (`AgentAccountsCard`) per installed agent that declares accounts, its accounts in run order, `checked`, and `removedNames` (each removed account's name by id, for artifact links). Until this run's CLI check lands the cards are the saved ones and `checked` is false |
| `accounts:startLogin` | invoke | Run the CLI's own sign-in in a terminal of its own, for a new folder account of an agent or again for a signed-out or `replaced` account. Resolves `AgentAccountLoginStart`: the `loginId` and `accountId`, or a refusal (`unsupported`, `no-cli`, `failed`) |
| `accounts:loginBacklog` | invoke | What a sign-in printed before its terminal mounted, by `loginId` |
| `accounts:loginInput` | send | Keys typed into a sign-in's terminal (a pasted code, Enter) |
| `accounts:loginResize` | send | Resize a sign-in's terminal |
| `accounts:cancelLogin` | invoke | End a sign-in the user closed. `accounts:loginEnded` still fires |
| `accounts:loginOutput` | on | Event: a sign-in's screen output, by `loginId`. Sent straight to the main window and kept out of the IPC log, because the screen carries the provider's sign-in address |
| `accounts:loginEnded` | on | Event: a sign-in ended (`AgentAccountLoginEnded`): who signed in, the existing account an email duplicates, and whether it was cancelled |
| `accounts:addKeyFile` | invoke | Show a file picker and add the picked file as a key-file account of an agent. Resolves `AgentAccountKeyFileResult`, or null when the picker was closed |
| `accounts:remove` | invoke | Delete an account's row. Its folder and sign-in stay on disk. The agent's own login (`default`) is hidden instead (`hidden_at`), and resolves false while it is the agent's only listed account or is already hidden |
| `accounts:reorder` | invoke | A drag: the agent's list takes the given order, and for an agent that reports usage the run order becomes Manual. New sessions only |
| `accounts:switchTo` | invoke | Make an account the one new sessions start on, leaving Order alone (task #1279): under Automatic, for an agent that reports usage, it is held first while it has room; under Manual, or for an agent that reports no usage, it moves to the top of the saved order. Then move the agent's running sessions (task sessions, Command Terminals, workflow agents) to it, each at its first safe point, one at a time. Resolves an `AgentAccountSwitchResult` once each was looked at once (how many moved, how many wait for a safe point, how many could not), which the renderer turns into one toast. A refused switch (the account is gone, cannot run, or is at its usage limit) resolves `ok: false` with nothing moved |
| `accounts:refreshUsage` | invoke | Ask the CLI who is signed in on each account that is not a key file, then read every account's usage. Resolves once the reads are done. Calls that overlap share one batch |
| `accounts:checkPlan` | invoke | Try again on an account with no subscription (task #1278): one short check turn on it. Answers `{ outcome: 'answered' \| 'refused', agent, accountName }`; an answered turn clears the refusal mark. Rejects when the turn gave no answer either way. Calls for one account that overlap share one turn |
| `accounts:changed` | on | Event with no payload: something the tab shows changed, so it re-lists. Main sends it for a service change, when the tab's first CLI check of a run lands, and when `config:set` saves the accounts settings, and rechecks waiting continuations on it |
| `accounts:switched` | on | Event: a task's session reached its account's limit, or its account has no subscription the provider takes, and continues on another account (`AgentAccountSwitched`, its `reason` `limit` or `no-subscription`) |
| `accounts:allFull` | on | Event: every account of an agent is at its limit and a session waits for the first reset (`AgentAccountsAllFull`, `reason` `limit`), or one refused task session waits for an account that can take it (`reason` `no-subscription`, with its `projectId` and `taskId`) |
| `accounts:following` | on | Event: Automatic order put another account first and the agent's running sessions move to it, each at its next safe point (`AgentAccountsFollowing`). One per order change |

## GPU health (2 channels)
| Channel | Pattern | Purpose |
|---------|---------|---------|
| `gpuHealth:status` | invoke | How this launch is rendering, and whether the user still needs telling. Returns `GpuGraphicsStatus` (`{ softwareRendering, webglAvailable, webglFeatureStatus, noticePending }`) via `ElectronAPI.gpuHealth.readStatus()`. A PULL, not a push: both facts are decided during boot, before the renderer can have registered a listener, and the escalation record behind them is already cleared by then, so a dropped push would lose the notice for good. The main window's read consumes `noticePending`, so a renderer reload cannot re-toast; a pop-out reads the status for its terminals and always gets `noticePending: false`. `webglAvailable` is false where Chromium reports WebGL off with no fallback (DESKTOP-32) and in software mode; the handler waits up to 3 s for the GPU process's first `gpu-info-update` before answering it, because the status before that reads a preliminary `disabled_off` on every platform, and answers `true` with `webglFeatureStatus: 'pending'` on a timeout. See `src/main/diagnostics/gpu-health.ts` (Sentry DESKTOP-18 / DESKTOP-W / DESKTOP-32) |
| `gpuHealth:setAccelerationAndRestart` | invoke | Save `graphicsAccelerationEnabled` (and `graphicsAccelerationOffBy`) and restart Kangentic, via `ElectronAPI.gpuHealth.setAccelerationAndRestart(enabled)`. One call because the graphics mode is chosen before `app.whenReady()`: a save without the restart would leave the saved value disagreeing with how the app renders. Restarts through `app.quit()`, so `before-quit` runs and the run records `clean`. Under `npm start` it asks `scripts/dev.js` to respawn Electron instead of calling `app.relaunch()`, and with an update already downloaded it installs it and relaunches into it, since a plain quit would run the installer without relaunching. See `src/main/app-relaunch.ts` |

## Crash notice (2 channels)
| Channel | Pattern | Purpose |
|---------|---------|---------|
| `crashNotice:take` | invoke | The main window's read of the one notice after a crash whose report Sentry accepted (`src/main/analytics/crash-notice.ts`): `{ kind: 'app' \| 'window', crashedAt }` or null. Clears it, so a reload never shows it twice; a pop-out gets null. |
| `crashNotice:ready` | main -> renderer | A notice is waiting. Carries nothing: the window takes it, so a ping that reaches a page not yet subscribed loses nothing (the mount's take finds it). |

## Display language (2 channels)
| Channel | Pattern | Purpose |
|---------|---------|---------|
| `language:getInfo` | invoke | The session's language, the languages the picker offers (`SHIPPED_LOCALES`), and the OS language to offer once in the first-launch toast or null, via `ElectronAPI.language.getInfo()`. The suggestion is computed from config on every call (`computeLanguageSuggestion`), so a renderer reload after the user answered does not bring the toast back. The session's language also reaches each window synchronously on its command line (`--kangentic-locale=`, read by `language.getBootLocale()`), since the renderer loads its catalog before the first render. See [Display language and i18n](../i18n.md) |
| `language:setAndRestart` | invoke | Save `displayLanguage`, mark the suggestion answered, and restart Kangentic, via `ElectronAPI.language.setLanguageAndRestart(locale)`. One call for the reason Graphics acceleration's is one: the language is loaded once at startup, so a save without the restart would leave the setting disagreeing with the UI. Rejects, and keeps the app up, when the language does not ship or the save does not reach disk. Restarts through the same path as `gpuHealth:setAccelerationAndRestart`. See `src/main/i18n/language-handlers.ts` |

## Announcements (4 channels)
| Channel | Pattern | Purpose |
|---------|---------|---------|
| `announcements:get` | invoke | Current active announcements (remote feed, already filtered for this client's version/platform in main) |
| `announcements:getHistory` | invoke | The local announcement archive (every announcement ever active for this client, plus read-state) |
| `announcements:markRead` | invoke | Stamp `readAt` on one archive entry, clearing it from the unread badge on the app rail's News item |
| `announcements:changed` | on | Event: the filtered active announcement list changed since the last poll. Carries `{ active, history }`, since both derive from the same poll |

## MCP server (2 channels)
| Channel | Pattern | Purpose |
|---------|---------|---------|
| `mcpServer:checkConnection` | invoke | Whether agents can reach the MCP server (Settings > MCP Server's MCP connection row), via `ElectronAPI.mcpServer.checkConnection({ explicit })`. An authenticated loopback `initialize`, then one check from each WSL distro the open project's CLI paths point into: through the stdio bridge on NAT networking, a connect to the loopback port on mirrored. `explicit` (Test connection) checks a stopped distro too, which starts it; the check on arrival skips one. Returns `McpConnectionCheck` (`{ connected: true }` or `{ connected: false, error }`, the error as the check hit it). Never throws. See `src/main/agent/mcp-connection-check.ts` |
| `mcpServer:connectionFailed` | on | Event: an agent session started and the same check failed. Sent at most once per run, by `McpConnectionWatch` at the session's first output. Carries `McpConnectionFailure` (`{ error }`); the renderer raises the persistent "Couldn't reach the MCP server" toast, whose Open settings lands on the MCP Server tab |

## Diagnostics (1 channel)

Renderer console output has no channel. The main-side log mirror reads it off each app window's `console-message` event (`mirrorRendererConsole` in `src/main/diagnostics/log-mirror.ts`), which the main window and every pop-out window register for. It persists `error` and `warn` lines unconditionally and `info` and `debug` lines when `developer.persistConsoleLogs` is on, as NDJSON in `<projectRoot>/.kangentic/logs/<YYYY-MM-DD>.log`, falling back to `<configDir>/logs/` while no project is open. Chromium reports `console.log` and `console.info` alike as `info`, and hands over the formatted text. A preload patch of `console.*` did this job until it was measured keeping nothing the renderer app printed: under context isolation the patch sat in the preload's own world.

| Channel | Pattern | Purpose |
|---------|---------|---------|
| `diagnostics:crashReport` | invoke | Renderer forwards a `CrashRecord` (window.onerror, unhandledrejection) to the main process. Crash capture writes one JSON file per record to `<projectRoot>/.kangentic/logs/crashes/<ts>.json`, falling back to the app's own config directory when no project is open (a crash must never be silently dropped for that reason). Always-on - no toggle. |

## Dictation (16 channels)
By-session-id, not task-scoped (no `projectId`), in the same category as `session:resize`.
| Channel | Pattern | Purpose |
|---------|---------|---------|
| `transcribe:start` | invoke | Begin a dictation session; resolves the engine + model from config + hardware. Returns `{ dictationSessionId, engineId, modelId, needsDownload, sentenceCaseFinal }`; `sentenceCaseFinal` is true when the live model writes all caps (the Zipformer), since the committed text can be its own (no refinement, or a refinement that fell back to the live text); the renderer then sentence-cases a final in that all-caps shape, and with any other live model types the final as written. Returns `{ refused: 'other-window' }` instead, starting nothing, while another window's session is still recording or finalizing: every window runs its own push-to-talk on one engine. `transcribe:partial` and `transcribe:final` go to the window that started the session |
| `transcribe:stop` | invoke | Finalize and return the committed text. Passes the renderer's sent-frame count so the decode drains all in-flight audio first (the tail is never clipped) |
| `transcribe:cancel` | invoke | Abort a session without committing |
| `transcribe:commit` | invoke | Inject finalized text into the focused terminal WITHOUT submitting (no Enter) |
| `transcribe:submit` | invoke | Auto-submit: erase the live preview (the agent's `promptEndKeys` lead the DEL run in one write, even with nothing to erase), then paste + submit the refined text via the paste engine (settle -> separate Enter -> submission evidence with retry) |
| `transcribe:getInfo` | invoke | Hardware profile + engines + installed models + per-slot model lists (settings panel) |
| `transcribe:partial` | on | Push: live revising hypothesis to the renderer |
| `transcribe:final` | on | Push: finalized text to the renderer |
| `transcribe:audioChunk` | on | Stream one PCM frame into the funnel (fire-and-forget, no round-trip) |
| `transcribe:requestMic` | invoke | Ensure microphone access (macOS TCC prompt on first use) |
| `transcribe:modelProgress` | on | Push: first-use model download progress, as aggregate bytes across the set plus the downloading model's own pair (`modelDownloadedBytes`, `modelTotalBytes`) for its line in the Dictation tab. An `error` carries the id of the model whose download failed |
| `transcribe:downloadModel` | invoke | Pre-download the selected model from settings |
| `transcribe:liveWrite` | on | Live experience: write raw bytes (text + backspaces) straight into the focused terminal as the user speaks, behind the agent's `promptEndKeys` (fire-and-forget) |
| `transcribe:holdTrace` | on | Log a push-to-talk press, a refused press, or how a hold ended, as a `[dictation-hold]` line with no spoken text (fire-and-forget) |
| `transcribe:windowBlur` | push | A window lost OS focus, so its `useDictation` ends a hold no release can reach. Sent only to the window that lost focus: the main window from `index.ts`, a pop-out from `pop-out-window-manager.ts` |
| `transcribe:prewarm` | on | Pre-load the selected engine's live (streaming) model so the next press streams partials at once; the refinement model loads on the first press itself, overlapped with the utterance. `null` (dictation disabled) releases the worker outright (fire-and-forget) |
