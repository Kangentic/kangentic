export const IPC = {
  // Projects
  PROJECT_LIST: 'project:list',
  PROJECT_CREATE: 'project:create',
  PROJECT_DELETE: 'project:delete',
  PROJECT_OPEN: 'project:open',
  PROJECT_GET_CURRENT: 'project:getCurrent',
  PROJECT_OPEN_BY_PATH: 'project:openByPath',
  PROJECT_PROBE_PATH: 'project:probePath',
  PROJECT_ENSURE_GIT: 'project:ensureGit',
  PROJECT_SEARCH_ENTRIES: 'project:searchEntries',
  PROJECT_REORDER: 'project:reorder',
  PROJECT_SET_GROUP: 'project:setGroup',
  PROJECT_RENAME: 'project:rename',
  PROJECT_SET_DEFAULT_AGENT: 'project:setDefaultAgent',
  PROJECT_SET_DEFAULT_MODEL: 'project:setDefaultModel',
  PROJECT_SET_DEFAULT_EFFORT: 'project:setDefaultEffort',
  PROJECT_AUTO_OPENED: 'project:autoOpened',
  PROJECT_RELOCATE: 'project:relocate',
  PROJECT_MOVE_PROGRESS: 'project:moveProgress',
  PROJECT_PATH_MISSING: 'project:pathMissing',
  // A Done task's worktree folder stays on disk because access to something in
  // it is refused (`ProjectFolderLeft`). Main window only, once per folder a run.
  WORKTREE_FOLDER_LEFT: 'worktree:folderLeft',
  PROJECT_LIST_CHANGED: 'project:listChanged',
  /** Every project's paused cards, for the project sidebar's paused count. */
  PROJECT_PAUSED_TASKS: 'project:pausedTasks',
  PROJECT_PAUSED_TASKS_CHANGED: 'project:pausedTasksChanged',
  // A project's boards. Every write takes the project it is for.
  PROJECT_BOARDS_LIST: 'projectBoards:list',
  PROJECT_BOARDS_CHANGED: 'projectBoards:changed',
  PROJECT_BOARDS_CREATE: 'projectBoards:create',
  PROJECT_BOARDS_RENAME: 'projectBoards:rename',
  PROJECT_BOARDS_REORDER: 'projectBoards:reorder',
  PROJECT_BOARDS_DELETE: 'projectBoards:delete',

  // Dev-only (preview): build-excluded from production via __KANGENTIC_DEV__.
  DEV_CREATE_EPHEMERAL_PROJECT: 'dev:createEphemeralProject',
  DEV_SEED_GIT_CHANGES: 'dev:seedGitChanges',
  DEV_SEED_LARGE_CONVERSATION: 'dev:seedLargeConversation',
  DEV_SEED_USAGE_DATA: 'dev:seedUsageData',
  DEV_SEED_ARTIFACTS: 'dev:seedArtifacts',
  DEV_SIMULATE_LOW_MEMORY: 'dev:simulateLowMemory',
  DEV_SEED_KNOWLEDGE_GRAPH: 'dev:seedKnowledgeGraph',
  DEV_SEED_KNOWLEDGE_GRAPH_REAL: 'dev:seedKnowledgeGraphReal',
  DEV_SEED_KNOWLEDGE_GRAPH_DEMO: 'dev:seedKnowledgeGraphDemo',

  // Project Groups
  PROJECT_GROUP_LIST: 'projectGroup:list',
  PROJECT_GROUP_CREATE: 'projectGroup:create',
  PROJECT_GROUP_UPDATE: 'projectGroup:update',
  PROJECT_GROUP_DELETE: 'projectGroup:delete',
  PROJECT_GROUP_REORDER: 'projectGroup:reorder',
  PROJECT_GROUP_SET_COLLAPSED: 'projectGroup:setCollapsed',

  // Tasks
  TASK_LIST: 'task:list',
  TASK_CREATE: 'task:create',
  TASK_UPDATE: 'task:update',
  TASK_DELETE: 'task:delete',
  TASK_MOVE: 'task:move',
  TASK_LIST_ARCHIVED: 'task:list-archived',
  TASK_LIST_ARCHIVED_PREVIEW: 'task:list-archived-preview',
  TASK_UNARCHIVE: 'task:unarchive',
  TASK_BULK_DELETE: 'task:bulk-delete',
  TASK_BULK_DELETE_PROGRESS: 'task:bulk-delete-progress',
  TASK_BULK_UNARCHIVE: 'task:bulk-unarchive',
  TASK_SWITCH_BRANCH: 'task:switchBranch',
  TASK_AUTO_MOVED: 'task:autoMoved',
  TASK_CREATED_BY_AGENT: 'task:createdByAgent',
  TASK_UPDATED_BY_AGENT: 'task:updatedByAgent',
  TASK_DELETED_BY_AGENT: 'task:deletedByAgent',
  TASK_SESSION_RESYNC: 'task:sessionResync',
  TASK_PR_LINK_CHANGED: 'task:prLinkChanged',
  // Local artifacts (#1370)
  ARTIFACTS_LIST: 'artifacts:list',
  ARTIFACTS_URLS: 'artifacts:urls',
  ARTIFACTS_DELETE_VERSION: 'artifacts:deleteVersion',
  ARTIFACTS_DELETE_PREVIOUS_VERSIONS: 'artifacts:deletePreviousVersions',
  ARTIFACTS_DELETE: 'artifacts:delete',
  ARTIFACTS_SEND: 'artifacts:send',
  ARTIFACTS_WARM_AGENT: 'artifacts:warmAgent',
  // Publish (#1370 [85]): ask the Design agent, list what runs, and the push that ends one.
  ARTIFACTS_PUBLISH: 'artifacts:publish',
  ARTIFACTS_PUBLISHING: 'artifacts:publishing',
  ARTIFACTS_SHOW_PUBLISH_BUTTONS: 'artifacts:showPublishButtons',
  ARTIFACTS_PUBLISH_ENDED: 'artifacts:publishEnded',
  ARTIFACTS_BUILD_ENDED: 'artifacts:buildEnded',
  ARTIFACTS_NEW_CANVAS: 'artifacts:newCanvas',
  ARTIFACTS_STILL: 'artifacts:still',
  ARTIFACTS_COPY_PICTURE: 'artifacts:copy-picture',
  ARTIFACTS_IMPORT_FILE: 'artifacts:importFile',
  // A dropped file sent to a host: what has crossed, to the window that dropped
  // it, and the Cancel that stops it.
  ARTIFACTS_IMPORT_PROGRESS: 'artifacts:importProgress',
  ARTIFACTS_CANCEL_IMPORT: 'artifacts:cancelImport',
  ARTIFACTS_SNAPSHOT_ORIGINAL: 'artifacts:snapshotOriginal',
  ARTIFACTS_RETAKE_ORIGINAL: 'artifacts:retakeOriginal',
  ARTIFACTS_CHANGED: 'artifacts:changed',
  // A link's board made live shows the real site in a webview of its own; main
  // learns its guest so an Escape typed into the site leaves live.
  ARTIFACTS_LIVE_LINK_GUEST: 'artifacts:liveLinkGuest',
  ARTIFACTS_PICK_ELEMENT: 'artifacts:pickElement',
  ARTIFACTS_LIVE_LINK_ESCAPE: 'artifacts:liveLinkEscape',
  // A popped-out view's Choose agent: Settings > Artifacts, in the main window.
  ARTIFACTS_OPEN_SETTINGS: 'artifacts:openSettings',
  ARTIFACTS_SETTINGS_REQUESTED: 'artifacts:settingsRequested',
  // The design guide (#1510): the owner's save, and the push when an agent changed a rule.
  ARTIFACTS_SAVE_DESIGN_GUIDE: 'artifacts:saveDesignGuide',
  ARTIFACTS_DESIGN_GUIDE_CHANGED: 'artifacts:designGuideChanged',
  TASK_MOVED_BY_MOBILE: 'task:movedByMobile',
  // A move Kangentic made on its own: a Move to column automation at a turn
  // end, or a workflow starting or advancing a task. Quiet: the board reloads,
  // and the run log (or the workflow) says why.
  TASK_MOVED_BY_AUTOMATION: 'task:movedByAutomation',
  // A task write the user made from a window other than the main one (the
  // pop-out Agent Monitor and the task details it hosts). Quiet: the main
  // window's board reloads, or that project's warm cache is invalidated.
  TASK_CHANGED_IN_OTHER_WINDOW: 'task:changedInOtherWindow',
  // Every task in a workflow reached Done: the Workflow Complete toast and
  // desktop notification (`WorkflowCompletedEvent`).
  WORKFLOW_COMPLETED: 'workflow:completed',
  // A running workflow stalled on a task: its recovery ran out, or a pause
  // stopped it. The Workflow Stalled toast (`WorkflowStalledEvent`); main
  // raises the desktop notification itself.
  WORKFLOW_STALLED: 'workflow:stalled',
  // A person reopened a done task, which paused its workflow, or the reopened
  // tasks are back in Done and it resumed: the "Workflow paused" and "Workflow
  // resumed" toasts (`WorkflowReopenNoticeEvent`).
  WORKFLOW_REOPEN_NOTICE: 'workflow:reopenNotice',
  TASK_SPAWN_BLOCKED: 'task:spawnBlocked',
  // A project's Stop script failed for a task. Nothing else changed.
  STOP_SCRIPT_FAILED: 'task:stopScriptFailed',
  // Non-blocking spawn anomaly: the agent still started, but from a base that
  // could not be freshened (network/credential fetch failure).
  TASK_SPAWN_WARNING: 'task:spawnWarning',
  TASK_AUTO_COMMAND_RESULT: 'task:autoCommandResult',
  // A resume found the agent had deleted the conversation, so the task started
  // a new one with a recap (`ConversationExpiredNotice`). Main queues the notice
  // and pushes it as a signal; the renderer shows what TAKE returns, both on the
  // push and whenever a project becomes current, because startup recovery
  // reports before the renderer could take a push (pending-conversation-expired.ts).
  TASK_CONVERSATION_EXPIRED: 'task:conversationExpired',
  TASK_TAKE_CONVERSATION_EXPIRED: 'task:takeConversationExpired',
  TASK_SPAWN_PROGRESS: 'task:spawnProgress',
  TASK_GET_SPAWN_PROGRESS: 'task:getSpawnProgress',
  TASK_UPDATE_FROM_BASE: 'task:updateFromBase',
  TASK_SET_RUNTIME_OVERRIDE: 'task:setRuntimeOverride',
  TASK_RESOLVE_PR: 'task:resolvePr',
  TASK_RESOLVE_ISSUE_LINK: 'task:resolveIssueLink',
  TASK_PR_CHECKS: 'task:prChecks',
  TASK_PR_SEND_CHECKS: 'task:prSendChecks',
  TASK_SEND_BOARD_PROMPT: 'task:sendBoardPrompt',
  TASK_CHANGES_COMMENT: 'task:changesComment',
  TASK_SET_DETAIL_VIEW_STATE: 'task:setDetailViewState',

  // Attachments
  ATTACHMENT_LIST: 'attachment:list',
  ATTACHMENT_ADD: 'attachment:add',
  ATTACHMENT_REMOVE: 'attachment:remove',
  ATTACHMENT_GET_DATA_URL: 'attachment:getDataUrl',
  ATTACHMENT_OPEN: 'attachment:open',

  // Swimlanes
  SWIMLANE_LIST: 'swimlane:list',
  SWIMLANE_CREATE: 'swimlane:create',
  SWIMLANE_UPDATE: 'swimlane:update',
  SWIMLANE_DELETE: 'swimlane:delete',
  SWIMLANE_REORDER: 'swimlane:reorder',
  SWIMLANE_UPDATED_BY_AGENT: 'swimlane:updatedByAgent',

  // Column automations. Replaced the ACTION_* and TRANSITION_* channels, which
  // had no renderer callers: named actions and `from -> to` transitions were
  // never editable in the app.
  AUTOMATION_LIST: 'automation:list',
  AUTOMATION_REPLACE_FOR_COLUMN: 'automation:replaceForColumn',
  AUTOMATION_RUNS_FOR_TASK: 'automation:runsForTask',
  /**
   * Re-run ONE automation against the task's CURRENT state, writing a fresh run
   * row. Reached from the failure toast's Run again action and from MCP.
   */
  AUTOMATION_RUN_AGAIN: 'automation:runAgain',
  /** Main -> renderer: one automation failed or was interrupted. */
  AUTOMATION_RUN_FAILED: 'automation:runFailed',
  /**
   * Main -> renderer: runs left `running` by a quit were marked interrupted on
   * project open. One summary per open, never one per row.
   */
  AUTOMATION_RUNS_INTERRUPTED: 'automation:runsInterrupted',

  // Sessions
  SESSION_SPAWN: 'session:spawn',
  SESSION_KILL: 'session:kill',
  SESSION_RESIZE: 'session:resize',
  /** The Reset terminal action: clear stuck terminal modes in place. */
  SESSION_RESET_TERMINAL: 'session:resetTerminal',
  /** The find bar's history view: an agent's whole conversation as terminal text, and back. */
  SESSION_OPEN_HISTORY_VIEW: 'session:openHistoryView',
  SESSION_CLOSE_HISTORY_VIEW: 'session:closeHistoryView',
  SESSION_LIST: 'session:list',
  SESSION_RESOLVE_LINK_PATHS: 'session:resolveLinkPaths',
  SESSION_REVEAL_LINK_PATH: 'session:revealLinkPath',
  SESSION_COPY_FILE_TO_HOST: 'session:copyFileToHost',
  SESSION_GET_SCROLLBACK: 'session:getScrollback',
  /**
   * Renderer -> main (send): a renderer asks for its direct port to the pty
   * host, at preload start. Main brokers a `MessageChannelMain`, hands one end
   * to the host and posts the other back on PTY_PORT. A terminal's keystrokes,
   * output and acks travel on that port and never through main
   * (`src/shared/pty/pty-port-protocol.ts`). Preload-internal: no ElectronAPI method.
   */
  PTY_PORT_REQUEST: 'pty:portRequest',
  /** Main -> renderer (`webContents.postMessage`, the port in `event.ports`): the
   *  renderer's port to the pty host, again after a host restart. */
  PTY_PORT: 'pty:port',
  SESSION_PTY_RESIZED: 'session:ptyResized',
  SESSION_FIRST_OUTPUT: 'session:firstOutput',
  SESSION_GET_FIRST_OUTPUT: 'session:getFirstOutput',
  SESSION_EXIT: 'session:exit',
  SESSION_USAGE: 'session:usage',
  SESSION_GET_USAGE: 'session:getUsage',
  SESSION_ACTIVITY: 'session:activity',
  SESSION_GET_ACTIVITY: 'session:getActivity',
  SESSION_GET_ACTIVITY_REASON: 'session:getActivityReason',
  SESSION_GET_ACTIVITY_REASONS: 'session:getActivityReasons',
  SESSION_GET_ACTIVITY_STATS: 'session:getActivityStats',
  SESSION_EVENT: 'session:event',
  SESSION_GET_EVENTS: 'session:getEvents',
  SESSION_GET_EVENTS_CACHE: 'session:getEventsCache',
  SESSION_MESSAGE_TRAIL: 'session:messageTrail',
  SESSION_GET_MESSAGE_TRAILS: 'session:getMessageTrails',
  SESSION_STATUS: 'session:status',
  SESSION_REMOVED: 'session:removed',
  SESSION_QUEUE_SNAPSHOT: 'session:queueSnapshot',
  SESSION_QUEUE_CHANGED: 'session:queueChanged',
  SESSION_SUSPEND: 'session:suspend',
  SESSION_RESUME: 'session:resume',
  SESSION_RESUME_ON_OPEN: 'session:resumeOnOpen',
  SESSION_RECONCILE: 'session:reconcile',
  SESSION_RESET: 'session:reset',
  SESSION_IDLE_TIMEOUT: 'session:idleTimeout',
  SESSION_GET_SUMMARY: 'session:getSummary',
  SESSION_LIST_SUMMARIES: 'session:listSummaries',
  SESSION_GET_TASK_REPORT: 'session:getTaskReport',
  SESSION_GET_TASK_ROUTE: 'session:getTaskRoute',
  SESSION_GET_TASK_LAST_MESSAGE: 'session:getTaskLastMessage',
  SESSION_GET_TOOL_BREAKDOWN: 'session:getToolBreakdown',
  SESSION_GET_TOOL_RESULT_TOKENS: 'session:getToolResultTokens',
  SESSION_SPAWN_TRANSIENT: 'session:spawnTransient',
  SESSION_KILL_TRANSIENT: 'session:killTransient',
  SESSION_SET_TRANSIENT_BRANCH: 'session:setTransientBranch',
  SESSION_RENAME_TRANSIENT: 'session:renameTransient',
  SESSION_SEND_BOARD_PROMPT: 'session:sendBoardPrompt',
  SESSION_SHELL_START: 'session:shellStart',
  COMMAND_TERMINAL_HISTORY_LIST: 'commandTerminalHistory:list',
  COMMAND_TERMINAL_HISTORY_RENAME: 'commandTerminalHistory:rename',
  COMMAND_TERMINAL_HISTORY_REMOVE: 'commandTerminalHistory:remove',
  COMMAND_TERMINAL_HISTORY_SEARCH: 'commandTerminalHistory:search',
  COMMAND_TERMINAL_HISTORY_CHANGED: 'commandTerminalHistory:changed',
  COMMAND_TERMINAL_RESTORE_WAIT: 'commandTerminalRestore:wait',
  SESSION_SET_FOCUSED: 'session:setFocused',
  SESSION_SET_MOUNTED: 'session:setMounted',
  SESSION_NOTIFY_USER_INTERRUPT: 'session:notifyUserInterrupt',
  SESSION_INJECT_SETTINGS: 'session:injectSettings',

  // Usage stats (dashboard)
  USAGE_GET_DASHBOARD_STATS: 'usage:getDashboardStats',

  // Config
  CONFIG_GET: 'config:get',
  CONFIG_GET_GLOBAL: 'config:getGlobal',
  CONFIG_SET: 'config:set',
  CONFIG_SET_SYNC: 'config:setSync',
  CONFIG_GET_PROJECT: 'config:getProject',
  CONFIG_SET_PROJECT: 'config:setProject',
  CONFIG_GET_PROJECT_BY_PATH: 'config:getProjectByPath',
  CONFIG_SET_PROJECT_BY_PATH: 'config:setProjectByPath',
  CONFIG_SYNC_DEFAULT_TO_PROJECTS: 'config:syncDefaultToProjects',
  // Bare-signal push: fired after any config:set persists, fanned to every window
  // (main + pop-outs) so live theme/settings changes sync across windows. Carries
  // no payload; subscribers re-fetch via config:get.
  CONFIG_CHANGED: 'config:changed',
  // Push: a sync write to the data directory (config or one of the other small
  // per-machine/per-project state files) failed - DESKTOP-14/DESKTOP-13. Carries
  // the user-facing message to toast. Latched once per failing source in
  // src/main/config/write-failure-notice.ts, so this fires at most once until a
  // later write to that same source succeeds.
  // Main window only (sendToRenderer, not broadcast), unlike CONFIG_CHANGED
  // above. Pop-out windows show toasts too now, but this reports one app-wide
  // condition once, and a broadcast would raise the same toast in every open
  // window. Keep it off POP_OUT_SURFACES for that reason.
  CONFIG_WRITE_FAILED: 'config:writeFailed',

  // Keybindings
  KEYBINDINGS_PROBE_GLOBAL: 'keybindings:probeGlobal',

  // Agent
  AGENT_LIST_COMMANDS: 'agent:listCommands',
  AGENT_SUMMARIZE: 'agent:summarize',

  // Agents
  AGENT_LIST: 'agent:list',
  /** Push: an agent in use was read from its CLI, and differs from what the list showed. */
  AGENT_LIST_CHANGED: 'agent:listChanged',
  AGENT_PROBE_EXECUTION_SERVER: 'agent:probeExecutionServer',

  // Handoffs
  HANDOFF_LIST: 'handoff:list',

  // Shell
  SHELL_GET_AVAILABLE: 'shell:getAvailable',
  SHELL_GET_DEFAULT: 'shell:getDefault',

  // Shell utilities
  SHELL_OPEN_PATH: 'shell:openPath',
  SHELL_OPEN_EXTERNAL: 'shell:openExternal',
  SHELL_SHOW_ITEM_IN_FOLDER: 'shell:showItemInFolder',
  SHELL_EXEC: 'shell:exec',

  // Git
  GIT_DETECT: 'git:detect',
  GIT_LIST_BRANCHES: 'git:listBranches',
  GIT_RESOLVE_REF: 'git:resolveRef',
  GIT_DIFF_FILES: 'git:diffFiles',
  GIT_FILE_CONTENT: 'git:fileContent',
  GIT_FILE_IMAGE: 'git:fileImage',
  GIT_DIFF_SUBSCRIBE: 'git:diffSubscribe',
  GIT_DIFF_UNSUBSCRIBE: 'git:diffUnsubscribe',
  GIT_DIFF_CHANGED: 'git:diffChanged',
  GIT_CHECK_PENDING_CHANGES: 'git:checkPendingChanges',
  GIT_PREFETCH_REMOTES: 'git:prefetchRemotes',
  GIT_BRANCH_SUMMARY: 'git:branchSummary',
  GIT_WORK_STATE: 'git:workState',
  GIT_PR_SIGN_INS_MISSING: 'git:prSignInsMissing',
  GIT_WORKTREE_HEAD: 'git:worktreeHead',
  GIT_COMMIT_GRAPH: 'git:commitGraph',
  GIT_TASK_CHANGES: 'git:taskChanges',
  GIT_FILE_HISTORY: 'git:fileHistory',
  GIT_BLAME: 'git:blame',
  GIT_COMMIT: 'git:commit',
  GIT_PUSH: 'git:push',
  GIT_PULL_PULL_REQUEST: 'git:pullPullRequest',
  GIT_CREATE_PULL_REQUEST: 'git:createPullRequest',
  GIT_DRAFT_TEXT: 'git:draftText',
  GIT_STAGE_FILES: 'git:stageFiles',
  GIT_FILE_SNAPSHOT: 'git:fileSnapshot',
  GIT_DISCARD_FILE: 'git:discardFile',

  // Dialog
  DIALOG_SELECT_FOLDER: 'dialog:selectFolder',
  DIALOG_SELECT_FILE: 'dialog:selectFile',

  // Window
  WINDOW_MINIMIZE: 'window:minimize',
  WINDOW_MAXIMIZE: 'window:maximize',
  WINDOW_CLOSE: 'window:close',
  WINDOW_FLASH_FRAME: 'window:flashFrame',
  WINDOW_IS_FOCUSED: 'window:isFocused',
  WINDOW_CAPTURE_REGION: 'window:captureRegion',

  // Pop-out windows: detach a registered UI surface (stats, changes, browser) into its
  // own OS-level BrowserWindow. See src/shared/pop-out/pop-out.ts for the surface registry.
  POPOUT_OPEN: 'popOut:open',
  POPOUT_CLOSE: 'popOut:close',
  POPOUT_FOCUS: 'popOut:focus',
  POPOUT_COMMAND_TERMINAL_REVEAL: 'popOut:commandTerminalReveal',
  POPOUT_IS_OPEN: 'popOut:isOpen',
  POPOUT_LIST_OPEN: 'popOut:listOpen',
  POPOUT_CHANGED: 'popOut:changed',
  // A warm (pre-built, hidden) pop-out asks for its descriptor and is answered
  // when main adopts it for an open; a renderer says an open of a kind is likely.
  POPOUT_ADOPT: 'popOut:adopt',
  POPOUT_PREWARM: 'popOut:prewarm',

  // Analytics
  TRACK_RENDERER_ERROR: 'analytics:trackRendererError',
  TRACK_FEATURE_USED: 'analytics:trackFeatureUsed',
  ANALYTICS_GET_CLIENT_ID: 'analytics:getClientId',

  // App
  APP_GET_VERSION: 'app:getVersion',
  // Dev only: restart Kangentic under `npm start`, which rebuilds main and
  // preload first (scripts/dev.js restartElectron). Never rename or remove it:
  // the renderer calls it exactly when main or preload is OLDER than the
  // renderer, so a running main has to recognise it from every earlier build.
  APP_RESTART: 'app:restart',

  // Notifications
  NOTIFICATION_SHOW: 'notification:show',
  NOTIFICATION_CLICKED: 'notification:clicked',
  NOTIFICATION_PICK_SOUND: 'notification:pickSound',
  NOTIFICATION_READ_SOUND: 'notification:readSound',
  NOTIFICATION_PLAY_SOUND: 'notification:playSound',

  // Board Config
  BOARD_CONFIG_EXISTS: 'boardConfig:exists',
  BOARD_CONFIG_EXPORT: 'boardConfig:export',
  BOARD_CONFIG_APPLY: 'boardConfig:apply',
  BOARD_CONFIG_CHANGED: 'boardConfig:changed',
  BOARD_CONFIG_WARNINGS: 'boardConfig:warnings',
  BOARD_CONFIG_GET_LAST_WARNINGS: 'boardConfig:getLastWarnings',
  BOARD_CONFIG_GET_BOARD_PROFILES: 'boardConfig:getBoardProfiles',
  BOARD_CONFIG_SET_BOARD_PROFILES: 'boardConfig:setBoardProfiles',
  BOARD_CONFIG_BOARD_PROFILES_CHANGED: 'boardConfig:boardProfilesChanged',
  BOARD_CONFIG_GET_SHORTCUTS: 'boardConfig:getShortcuts',
  BOARD_CONFIG_SET_SHORTCUTS: 'boardConfig:setShortcuts',
  BOARD_CONFIG_GET_PROMPTS: 'boardConfig:getPrompts',
  BOARD_CONFIG_APPLY_PROMPT_CHANGE: 'boardConfig:applyPromptChange',
  BOARD_CONFIG_PROMPTS_CHANGED: 'boardConfig:promptsChanged',
  BOARD_CONFIG_LOCAL_APPLIED: 'boardConfig:localApplied',
  BOARD_CONFIG_SET_DEFAULT_BASE_BRANCH: 'boardConfig:setDefaultBaseBranch',
  BOARD_CONFIG_SET_STOP_SCRIPT: 'boardConfig:setStopScript',

  // Mobile Bridge -- machine-global (like config), not project-scoped.
  MOBILE_GET_STATUS: 'mobile:getStatus',
  MOBILE_START_PAIRING: 'mobile:startPairing',
  MOBILE_CANCEL_PAIRING: 'mobile:cancelPairing',
  MOBILE_LIST_DEVICES: 'mobile:listDevices',
  MOBILE_REVOKE_DEVICE: 'mobile:revokeDevice',
  MOBILE_RENAME_DEVICE: 'mobile:renameDevice',
  MOBILE_SET_DEVICE_CAPABILITIES: 'mobile:setDeviceCapabilities',
  MOBILE_TEST_RELAY: 'mobile:testRelay',
  MOBILE_PAIRING_SAS: 'mobile:pairingSas',
  MOBILE_PAIRING_CONFIRMED: 'mobile:pairingConfirmed',
  MOBILE_PAIRING_ENDED: 'mobile:pairingEnded',
  MOBILE_STATE_CHANGED: 'mobile:stateChanged',
  MOBILE_GET_TERMINAL_STREAMS: 'mobile:getTerminalStreams',
  MOBILE_TERMINAL_STREAMS_CHANGED: 'mobile:terminalStreamsChanged',

  // SSH hosts (#913) - machine-global (like mobile), not project-scoped.
  SSH_DETECT_CLIENT: 'ssh:detectClient',
  SSH_LIST_HOSTS: 'ssh:listHosts',
  SSH_PROBE_HOST_KEY: 'ssh:probeHostKey',
  SSH_LIST_CONFIG_HOSTS: 'ssh:listConfigHosts',
  SSH_ADD_HOST: 'ssh:addHost',
  SSH_REMOVE_HOST: 'ssh:removeHost',
  SSH_CLEAR_HOST_DATA: 'ssh:clearHostData',
  SSH_UPDATE_HOST: 'ssh:updateHost',
  SSH_RECONNECT_HOST: 'ssh:reconnectHost',
  SSH_HOST_PROGRAM: 'ssh:hostProgram',
  SSH_CHECK_KEY_FILE: 'ssh:checkKeyFile',
  SSH_PROBE_CHANGED_KEY: 'ssh:probeChangedKey',
  SSH_TRUST_NEW_KEY: 'ssh:trustNewKey',
  SSH_PROBE_REMOTE_FOLDER: 'ssh:probeRemoteFolder',
  SSH_LIST_DIRECTORIES: 'ssh:listDirectories',
  SSH_HOSTS_CHANGED: 'ssh:hostsChanged',

  // Agent Monitor - machine-global (like mobile bridge), NOT project-scoped. The monitor
  // aggregates live sessions across EVERY registered project, so these channels deliberately
  // take no trailing projectId and are outside the project-scoped-ipc mutation set. They are
  // also deliberately named outside the TASK_/SESSION_ prefixes so the parity test's channel
  // classification does not claim them. See src/main/monitor/monitor-aggregator.ts.
  // The view preference itself is NOT a monitor channel: it rides the existing global
  // config merge (`config.set`), so there is one persistence path, not two.
  MONITOR_GET_SNAPSHOT: 'monitor:getSnapshot',
  MONITOR_CHANGED: 'monitor:changed',
  // Subscription handshake for MONITOR_CHANGED. Main builds and pushes the
  // cross-project snapshot only while at least one renderer is subscribed;
  // with no monitor mounted anywhere, every session event skips the snapshot
  // build entirely. Subscribe returns a fresh snapshot so mounting is one
  // round trip, not subscribe-then-fetch.
  MONITOR_SUBSCRIBE: 'monitor:subscribe',
  MONITOR_UNSUBSCRIBE: 'monitor:unsubscribe',
  // Reveal a task in the MAIN window. Needed because the detached monitor is its
  // own renderer with its own stores, so it cannot open a task by setting local
  // state - the request has to travel through main.
  MONITOR_REVEAL_TASK: 'monitor:revealTask',
  // Everything the task-detail surface needs about a task's OWN project, for a
  // host that is not that project's board. One bundle rather than stamping five
  // read channels with a projectId - see src/main/monitor/task-detail-bundle.ts.
  MONITOR_GET_TASK_DETAIL: 'monitor:getTaskDetail',
  // Live "recent output peek": the last few rendered terminal lines per session,
  // patched onto rows in place. Deliberately NOT part of the snapshot - terminal
  // output is not one of the DB-resident changes that rebuilds it, so a peek
  // carried there would sit frozen. See src/main/monitor/monitor-peek-tracker.ts.
  MONITOR_PEEK: 'monitor:peek',
  // Explicit subscribe, because the peek is the one monitor stream with a real
  // standing cost. Main attaches its PTY output listener only while at least one
  // monitor surface is subscribed, so a closed monitor costs nothing.
  MONITOR_SET_PEEK_SUBSCRIBED: 'monitor:setPeekSubscribed',

  // Task-detail ownership - machine-global, and deliberately outside the TASK_ prefix
  // so the project-scoped-ipc parity test does not classify these as task mutations.
  // They mutate no task; they arbitrate WHICH RENDERER hosts a task's detail, which is
  // knowledge only main has (a pop-out is a separate renderer with its own stores).
  // See src/main/task-detail/detail-owner-registry.ts for the two rules.
  /** Ask main where this task's detail should open. Main focuses or routes. */
  DETAIL_REQUEST_OPEN: 'detail:requestOpen',
  /** Main tells a surface to mount this task's detail. */
  DETAIL_OPEN_HERE: 'detail:openHere',
  /** Main tells the PREVIOUS holder to let go, because another surface took it. */
  DETAIL_CLOSE_HERE: 'detail:closeHere',
  /**
   * A host reports the COMPLETE set of task details it currently has mounted.
   *
   * Replaces a claim/release pair. Ownership is derived from what a surface
   * actually has, so a lost or out-of-order message cannot strand a claim - which
   * used to make a task permanently unopenable (`focused-existing` for a window
   * that no longer existed). Main reconciles per `(webContentsId, host)`; see
   * `DetailOwnerRegistry.syncOwned`.
   */
  DETAIL_SYNC_OWNED: 'detail:syncOwned',
  /**
   * Main tells each renderer which task details are held by a DIFFERENT renderer.
   *
   * Terminal ownership ("one xterm per PTY") was renderer-local: a renderer knew
   * about its own detail windows and nothing else. A detail hosted in the detached
   * Agent Monitor is a separate renderer, so the main window's bottom panel could
   * not tell the session was already on screen elsewhere and mounted a second
   * xterm on the same PTY. Only main knows both sides, so it publishes.
   */
  DETAIL_REMOTE_OWNERS: 'detail:remoteOwners',

  // Backlog
  BACKLOG_LIST: 'backlog:list',
  BACKLOG_CREATE: 'backlog:create',
  BACKLOG_UPDATE: 'backlog:update',
  BACKLOG_DELETE: 'backlog:delete',
  BACKLOG_REORDER: 'backlog:reorder',
  BACKLOG_BULK_DELETE: 'backlog:bulk-delete',
  BACKLOG_PROMOTE: 'backlog:promote',
  BACKLOG_DEMOTE: 'backlog:demote',
  BACKLOG_RENAME_LABEL: 'backlog:renameLabel',
  BACKLOG_DELETE_LABEL: 'backlog:deleteLabel',
  BACKLOG_REMAP_PRIORITIES: 'backlog:remapPriorities',
  BACKLOG_CHANGED_BY_AGENT: 'backlog:changedByAgent',
  BACKLOG_LABEL_COLORS_CHANGED: 'backlog:labelColorsChanged',

  // Backlog Import
  BACKLOG_IMPORT_CHECK_CLI: 'backlog:importCheckCli',
  BACKLOG_IMPORT_GET_CACHED: 'backlog:importGetCached',
  BACKLOG_IMPORT_RECONCILE: 'backlog:importReconcile',
  BACKLOG_IMPORT_EXECUTE: 'backlog:importExecute',
  BACKLOG_IMPORT_SOURCES_LIST: 'backlog:importSourcesList',
  BACKLOG_IMPORT_SOURCES_ADD: 'backlog:importSourcesAdd',
  BACKLOG_IMPORT_SOURCES_REMOVE: 'backlog:importSourcesRemove',
  BACKLOG_IMPORT_SOURCES_UPDATE: 'backlog:importSourcesUpdate',

  // Board Auth - Jira
  BOARDS_JIRA_AUTH_STATUS: 'boards:jira:authStatus',
  BOARDS_JIRA_DETECT_SITE: 'boards:jira:detectSite',
  BOARDS_JIRA_CONNECT: 'boards:jira:connect',
  BOARDS_JIRA_SIGN_IN: 'boards:jira:signIn',
  BOARDS_JIRA_REOPEN_SIGN_IN: 'boards:jira:reopenSignIn',
  BOARDS_JIRA_CANCEL_SIGN_IN: 'boards:jira:cancelSignIn',

  // Board Auth - Asana
  BOARDS_ASANA_AUTH_STATUS: 'boards:asana:authStatus',
  BOARDS_ASANA_SET_PAT: 'boards:asana:setPat',
  BOARDS_ASANA_CLEAR_CREDENTIAL: 'boards:asana:clearCredential',

  // Board Auth - Linear
  BOARDS_LINEAR_AUTH_STATUS: 'boards:linear:authStatus',
  BOARDS_LINEAR_SET_API_KEY: 'boards:linear:setApiKey',
  BOARDS_LINEAR_SIGN_IN: 'boards:linear:signIn',
  BOARDS_LINEAR_REOPEN_SIGN_IN: 'boards:linear:reopenSignIn',
  BOARDS_LINEAR_CANCEL_SIGN_IN: 'boards:linear:cancelSignIn',
  BOARDS_LINEAR_LIST_TEAMS: 'boards:linear:listTeams',

  // Board Auth - Trello
  BOARDS_TRELLO_AUTH_STATUS: 'boards:trello:authStatus',
  BOARDS_TRELLO_CONNECT: 'boards:trello:connect',
  BOARDS_TRELLO_OPEN_APPROVAL: 'boards:trello:openApproval',
  BOARDS_TRELLO_SIGN_IN: 'boards:trello:signIn',
  BOARDS_TRELLO_REOPEN_SIGN_IN: 'boards:trello:reopenSignIn',
  BOARDS_TRELLO_CANCEL_SIGN_IN: 'boards:trello:cancelSignIn',
  BOARDS_TRELLO_LIST_BOARDS: 'boards:trello:listBoards',
  BOARDS_TRELLO_CLEAR_CREDENTIAL: 'boards:trello:clearCredential',

  // Board Auth - GitLab
  BOARDS_GITLAB_AUTH_STATUS: 'boards:gitlab:authStatus',
  BOARDS_GITLAB_DETECT_SERVER: 'boards:gitlab:detectServer',
  BOARDS_GITLAB_CONNECT_TOKEN: 'boards:gitlab:connectToken',
  BOARDS_GITLAB_SIGN_IN: 'boards:gitlab:signIn',
  BOARDS_GITLAB_REOPEN_SIGN_IN: 'boards:gitlab:reopenSignIn',
  BOARDS_GITLAB_CANCEL_SIGN_IN: 'boards:gitlab:cancelSignIn',

  // Board Auth - Bitbucket
  BOARDS_BITBUCKET_AUTH_STATUS: 'boards:bitbucket:authStatus',
  BOARDS_BITBUCKET_DETECT_SERVER: 'boards:bitbucket:detectServer',
  BOARDS_BITBUCKET_CONNECT_TOKEN: 'boards:bitbucket:connectToken',
  BOARDS_BITBUCKET_SIGN_IN: 'boards:bitbucket:signIn',
  BOARDS_BITBUCKET_REOPEN_SIGN_IN: 'boards:bitbucket:reopenSignIn',
  BOARDS_BITBUCKET_CANCEL_SIGN_IN: 'boards:bitbucket:cancelSignIn',

  // Backlog Attachments
  BACKLOG_ATTACHMENT_LIST: 'backlogAttachment:list',
  BACKLOG_ATTACHMENT_ADD: 'backlogAttachment:add',
  BACKLOG_ATTACHMENT_REMOVE: 'backlogAttachment:remove',
  BACKLOG_ATTACHMENT_GET_DATA_URL: 'backlogAttachment:getDataUrl',
  BACKLOG_ATTACHMENT_OPEN: 'backlogAttachment:open',

  // Workflows (the Workflows view). Every call names the workflow's HOME
  // project; a task is addressed by its view key (draft key, or task id once
  // started). The MCP tools reach the same operations through
  // src/main/workflows/workflow-service.ts.
  WORKFLOW_LIST: 'workflow:list',
  WORKFLOW_LIST_ALL: 'workflow:listAll',
  WORKFLOW_LIST_SUPERSESSIONS: 'workflow:listSupersessions',
  WORKFLOW_GET: 'workflow:get',
  WORKFLOW_CREATE: 'workflow:create',
  WORKFLOW_RENAME: 'workflow:rename',
  WORKFLOW_SET_TASK_PLAN_APPROVAL: 'workflow:setTaskPlanApproval',
  WORKFLOW_DELETE: 'workflow:delete',
  WORKFLOW_START: 'workflow:start',
  WORKFLOW_PAUSE: 'workflow:pause',
  WORKFLOW_RESUME: 'workflow:resume',
  WORKFLOW_ADD_TASK: 'workflow:addTask',
  WORKFLOW_UPDATE_TASK: 'workflow:updateTask',
  WORKFLOW_REMOVE_TASK: 'workflow:removeTask',
  WORKFLOW_SET_LINK: 'workflow:setLink',
  WORKFLOW_LIST_JOIN_CANDIDATES: 'workflow:listJoinCandidates',
  WORKFLOW_ADD_CARD_BLOCKER: 'workflow:addCardBlocker',
  WORKFLOW_SET_ROUTE: 'workflow:setRoute',
  WORKFLOW_SET_WAIT: 'workflow:setWait',
  WORKFLOW_SET_POSITIONS: 'workflow:setPositions',
  // The workflow's own agent, in the view's left pane (src/main/workflows/workflow-agent.ts).
  WORKFLOW_AGENT_OPEN: 'workflow:agentOpen',
  WORKFLOW_AGENT_RESUME: 'workflow:agentResume',
  WORKFLOW_AGENT_PAUSE: 'workflow:agentPause',
  // A workflow or its tasks changed (any source: the view, an agent, the
  // engine), so every window that shows it reloads it (`WorkflowChangedEvent`).
  WORKFLOW_CHANGED: 'workflow:changed',

  // Clipboard (and the pasted-image temp directory it shares with the drop path)
  CLIPBOARD_READ_IMAGE: 'clipboard:readImage',
  CLIPBOARD_SAVE_IMAGE: 'clipboard:saveImage',
  CLIPBOARD_READ_SAVED_IMAGE: 'clipboard:readSavedImage',
  CLIPBOARD_WRITE_TEXT: 'clipboard:writeText',

  // Browser pane: embedded webview capture-and-send
  BROWSER_CAPTURE_SEND: 'browser:captureSend',
  // A task's annotation draft (notes, items, page captures), saved as it changes.
  BROWSER_ANNOTATIONS_LOAD: 'browser:annotationsLoad',
  BROWSER_ANNOTATIONS_SAVE: 'browser:annotationsSave',
  BROWSER_ANNOTATIONS_SAVE_CAPTURE: 'browser:annotationsSaveCapture',
  BROWSER_ANNOTATIONS_DISCARD: 'browser:annotationsDiscard',
  BROWSER_URL_GET: 'browser:urlGet',
  BROWSER_URL_SET_TASK: 'browser:urlSetTask',
  BROWSER_URL_CLEAR_TASK: 'browser:urlClearTask',
  BROWSER_CLEAR_STORAGE: 'browser:clearStorage',
  // Sync a task's jar with the project identity jar before its guest attaches,
  // so the pane opens already signed into shared (non-localhost) sessions.
  BROWSER_JAR_ENSURE: 'browser:jarEnsure',
  BROWSER_ZOOM_CHANGED: 'browser:zoomChanged',
  // Register/unregister an open Browser pane's guest webContents so the
  // kangentic_browser_* MCP tools can target it. The renderer is the only
  // place that knows taskId + sessionId + the guest's getWebContentsId().
  BROWSER_PANE_REGISTER: 'browser:paneRegister',
  BROWSER_PANE_UNREGISTER: 'browser:paneUnregister',
  // The user's Close control: retires the guest's handle with reason
  // `user-closed` ahead of the unmount, so no hand-off lane is stood up.
  BROWSER_PANE_USER_CLOSE: 'browser:paneUserClose',
  // Renderer -> main: where a registered pane is on screen (showing / hidden /
  // parked), reported through kangentic_browser_list_panes.
  BROWSER_PANE_VISIBILITY: 'browser:paneVisibility',
  // Main -> renderer: open / close a task's Browser pane on behalf of the
  // kangentic_browser_open_pane / _close_pane MCP tools. Pane open state is
  // renderer-owned (`browserOpenTasks`), so main cannot set it directly.
  //
  // Fire-and-forget by design. Main validates every precondition itself
  // (current project, per-project browser.enabled, the task row, the resolved
  // URL) before pushing, and then awaits the PANE REGISTRY rather than an
  // acknowledgement - a registered live guest is the only proof the pane is
  // actually driveable, which a reply could not give. See
  // `src/main/browser/browser-pane-opener.ts`.
  BROWSER_PANE_OPEN_REQUEST: 'browser:paneOpenRequest',
  BROWSER_PANE_CLOSE_REQUEST: 'browser:paneCloseRequest',
  // Renderer -> main: the user's click on a link asks for the Kangentic
  // browser, and the owner's pane is in a Browser window of its own. That
  // window's renderer keeps its own session store, so main relays the URL to it
  // (BROWSER_NAVIGATE_REQUEST, sent to that one window) and raises the window.
  // Resolves false when no such window is open, and the caller opens the
  // default browser instead.
  BROWSER_POP_OUT_NAVIGATE: 'browser:popOutNavigate',
  // Main -> one Browser pop-out window: load this URL in the owner's pane. The
  // pop-out puts it in its own `browserNavigateRequests`, the entry the docked
  // pane takes a link click through. Never through the CDP driver, which would
  // veil the pane as agent-driven.
  BROWSER_NAVIGATE_REQUEST: 'browser:navigateRequest',
  // Main -> renderer: an agent is dispatching CDP input into this guest right
  // now (active=true), or has finished (active=false). Carries the guest's own
  // webContents id, because one window can host several panes.
  //
  // A synthesized mousedown makes Chromium focus the guest, which blurs whatever
  // the user was typing into. Main is the ONLY caller of `Input.*`, so it is the
  // only side that knows the interval exactly; the renderer cannot tell an agent
  // click from a user one, because clicking into a <webview> produces no mousedown
  // on the host. The pane restores the user's focus if it moved.
  // See `.claude/rules/agent-driven-focus.md`.
  BROWSER_AGENT_INPUT: 'browser:agentInput',
  // Renderer -> main: the window has handled an agent-input push with
  // active=true. The preload sends it, and main sends no input to that guest
  // until it arrives (see `beginAgentInput`).
  BROWSER_AGENT_INPUT_ARMED: 'browser:agentInputArmed',
  // Main -> renderer: an agent set (or cleared) the viewport a Browser pane
  // lays out against. The pane cannot see this for itself - an override is a
  // CDP-session property main owns, and the guest's own size never changes -
  // so without the push the user's page silently renders at a width nothing on
  // screen accounts for. The pane shows it as a chip with a reset control,
  // which is also the user's escape hatch when the agent that set it is gone.
  BROWSER_VIEWPORT_OVERRIDE: 'browser:viewportOverride',
  // Renderer -> main: the user cleared a pane's viewport override from that
  // chip. Separate from the agent's own reset so the user is never waiting on
  // an agent to give their pane back.
  BROWSER_VIEWPORT_CLEAR: 'browser:viewportClear',
  // Renderer -> main: the `<webview>` element's own size in CSS pixels.
  // Main cannot measure it (its window is the whole app, several times the
  // pane), and it is what a requested viewport is fitted against, so without
  // this report a fit computes a zoom of 1 and leaves the page cropped.
  BROWSER_PANE_WIDGET_SIZE: 'browser:paneWidgetSize',
  // Renderer -> main: what override (if any) this guest is already under.
  // A pane that mounts AFTER the override was set - a pop-out, or a re-register
  // - missed the push, so it asks once on registration rather than showing
  // nothing.
  BROWSER_VIEWPORT_GET: 'browser:viewportGet',
  // Main -> renderer: which tasks currently hold their one browser surface in
  // its OFFSCREEN form, and whether an agent is driving each. The whole set on
  // every change, not a delta, because a renderer that missed one push would
  // otherwise stay wrong forever. A drive's two edges are changes too: the pane
  // that reports a drive for a visible page does not exist for this one.
  //
  // This is what makes an offscreen surface visible at all. The card globe and
  // the task-detail Browser pill both read `browserGuestTasks`, which is
  // written in exactly one place - `BrowserPane.tsx`, on the `<webview>`'s
  // `dom-ready` - so a main-process offscreen `BrowserWindow` set nothing and
  // the user had no way to know one existed, let alone close it. An agent
  // completed a whole verification run in one with no browser anywhere on
  // screen, which is what ended agent-requested lanes entirely.
  BROWSER_OFFSCREEN_SURFACES: 'browser:offscreenSurfaces',
  // Renderer -> main: the same set, asked for once on mount and after an HMR
  // update. A push-only channel leaves a reloaded renderer blank until the next
  // change, and an offscreen surface can sit unchanged for the whole session.
  BROWSER_OFFSCREEN_SURFACES_GET: 'browser:offscreenSurfacesGet',
  // Main -> renderer: which browser owners' pages have stopped (their renderer
  // process is gone), keyed by owner key with why, the whole map on every
  // change. The Browser pill's badge and the card globes turn red from it. Main
  // is the one writer because a page can stop where no renderer of this window
  // runs: an offscreen lane, or a pane in a Browser pop-out (task #1226).
  BROWSER_CRASHED_SURFACES: 'browser:crashedSurfaces',
  // Renderer -> main: the same map, asked for on mount and after an HMR update.
  BROWSER_CRASHED_SURFACES_GET: 'browser:crashedSurfacesGet',
  // Renderer -> main: the user's "Close browser" on a task whose surface is
  // OFFSCREEN. There is no guest in `browserGuestTasks` to retire and no pane
  // to unmount, so the ordinary close path is a silent no-op for it - which
  // would leave a control that says Close and does nothing. Main destroys the
  // offscreen window directly.
  BROWSER_OFFSCREEN_CLOSE: 'browser:offscreenClose',
  // Renderer -> main: a Command Terminal slot's saved Browser layout (open, and
  // the split), per project and slot. A task keeps these on its own row; a
  // terminal has none (`command-terminal-browser-store.ts`).
  BROWSER_COMMAND_TERMINAL_STATE_GET: 'browser:commandTerminalStateGet',
  BROWSER_COMMAND_TERMINAL_STATE_SET: 'browser:commandTerminalStateSet',
  // Main -> renderer: a file download started from a Browser pane has finished.
  // The pane saves silently to the OS Downloads folder (Chrome's default), so
  // this is what stops an agent-triggered download being invisible.
  BROWSER_DOWNLOAD_DONE: 'browser:downloadDone',
  // Main -> renderer: the user typed into a Browser pane's guest WHILE an agent
  // was driving it. Main intercepted the keystroke before the page could see it
  // (CDP input does not fire `before-input-event`, so anything that does during
  // a drive is the user), already encoded as terminal bytes. The renderer routes
  // it to the terminal the user was typing in.
  BROWSER_USER_KEY_DURING_DRIVE: 'browser:userKeyDuringDrive',
  // Main -> renderer: the user pressed a Browser pane tool shortcut (Select
  // element, Draw) while the pane's guest held keyboard focus. A key typed into
  // a guest never reaches the app's document, so main matched it at the guest,
  // kept it from the page, and names the action (`browser-pane-guest-shortcuts.ts`).
  BROWSER_PANE_SHORTCUT: 'browser:paneShortcut',
  // Main -> renderer: the user pressed or released a mouse BACK / FORWARD button
  // while a Browser pane's guest held focus.
  //
  // This channel exists because those presses are otherwise unreachable. A guest
  // is an out-of-process frame, so it consumes the mouse entirely: measured on a
  // live guest, one real back-button press produced 31 events in the page and
  // ZERO on the host window, which means no renderer listener can ever see it.
  // Push-to-talk and back-navigation both live on that button, so both were dead
  // whenever the page had focus.
  //
  // `webContents.on('input-event')` is the one hook that does see it, and it
  // reports `button: 'back'` with a real mouseDown/mouseUp PAIR (measured: a
  // 1534ms hold), which is what makes push-to-HOLD possible rather than just a
  // one-shot. Note the Electron docs list only left/middle/right for
  // `MouseInputEvent.button`; the runtime payload carries `back` and `forward`
  // too, so do not "correct" this against the documentation.
  BROWSER_GUEST_MOUSE_BUTTON: 'browser:guestMouseButton',

  // Updater (src/main/updater.ts; the renderer's updater-store and Updates page)
  UPDATE_GET_STATUS: 'updater:getStatus',
  UPDATE_CHECK: 'updater:check',
  // Restart into the downloaded update, waiting first for working agents.
  UPDATE_INSTALL: 'updater:install',
  // Stop a waiting Restart to update.
  UPDATE_CANCEL_INSTALL: 'updater:cancelInstall',
  // Published releases for the Updates page's Earlier releases, fetched once per run.
  UPDATE_RELEASE_HISTORY: 'updater:releaseHistory',
  // Push: every UpdateStatus change, including a blocked install - the macOS
  // read-only volume (DESKTOP-1A), a macOS copy whose signature no release
  // satisfies (DESKTOP-2R), a .deb install with no package manager (DESKTOP-R),
  // a Linux host whose only elevator is a sudo that cannot prompt from a GUI app
  // (DESKTOP-44), or a denied macOS administrator prompt (DESKTOP-4M). The
  // Updates page header shows the blocked message; nothing toasts it.
  // Main window only (the updater's own window reference, not broadcast): the
  // main window hosts the rail and the page.
  UPDATE_STATUS: 'updater:status',

  // Leftover processes (src/main/pty/process-tag/; the toast and list in the
  // renderer's leftover-processes store). REPORT is a push: what a terminal
  // transition stopped, could not stop, and left running, one report per burst
  // (a bulk delete is one). Main window only, like CONFIG_WRITE_FAILED: its
  // toast and list live in the main window. STOP is an invoke naming one reported
  // process by its report id; main never stops a pid it did not report.
  // STOP_SETTLED is a push: the real outcome of a Stop that STOP answered
  // `failed` because main stopped waiting for the pty host, which finished it.
  // CHECK is an invoke naming reported processes by their report ids; it
  // answers the ids whose process has since ended (pid and start key), so a
  // row the list still shows as running catches up with a process that exited
  // on its own.
  LEFTOVER_PROCESSES_REPORT: 'leftoverProcesses:report',
  LEFTOVER_PROCESSES_STOP: 'leftoverProcesses:stop',
  LEFTOVER_PROCESSES_STOP_SETTLED: 'leftoverProcesses:stopSettled',
  LEFTOVER_PROCESSES_CHECK: 'leftoverProcesses:check',

  // Agent accounts (task #1057, Settings > Accounts). LIST answers one card per
  // installed agent that declares accounts. START_LOGIN runs the CLI's own
  // sign-in in a terminal of its own (never an agent session): LOGIN_OUTPUT
  // pushes its screen, LOGIN_INPUT and LOGIN_RESIZE reach it, CANCEL_LOGIN ends
  // it, and LOGIN_ENDED pushes who signed in. CHANGED is a push with no payload:
  // the tab re-lists. Global, never project-scoped.
  ACCOUNTS_LIST: 'accounts:list',
  ACCOUNTS_START_LOGIN: 'accounts:startLogin',
  ACCOUNTS_LOGIN_BACKLOG: 'accounts:loginBacklog',
  ACCOUNTS_LOGIN_INPUT: 'accounts:loginInput',
  ACCOUNTS_LOGIN_RESIZE: 'accounts:loginResize',
  ACCOUNTS_CANCEL_LOGIN: 'accounts:cancelLogin',
  ACCOUNTS_LOGIN_OUTPUT: 'accounts:loginOutput',
  ACCOUNTS_LOGIN_ENDED: 'accounts:loginEnded',
  ACCOUNTS_ADD_KEY_FILE: 'accounts:addKeyFile',
  ACCOUNTS_REMOVE: 'accounts:remove',
  ACCOUNTS_REORDER: 'accounts:reorder',
  ACCOUNTS_SWITCH_TO: 'accounts:switchTo',
  ACCOUNTS_REFRESH_USAGE: 'accounts:refreshUsage',
  // Try again on an account with no subscription: one short check turn (task #1278).
  ACCOUNTS_CHECK_PLAN: 'accounts:checkPlan',
  ACCOUNTS_CHANGED: 'accounts:changed',
  // Pushes for the continuation at a usage limit or a refused account (task #1278): a task's
  // session moved to another account, or it waits for one that can take it.
  ACCOUNTS_SWITCHED: 'accounts:switched',
  ACCOUNTS_ALL_FULL: 'accounts:allFull',
  // Automatic order put another account first and running sessions are moving to it (task #1200).
  ACCOUNTS_FOLLOWING: 'accounts:following',

  // How this launch is rendering, and whether the user still needs telling
  // (Sentry DESKTOP-18/DESKTOP-W; src/main/diagnostics/gpu-health.ts)
  //
  // An invoke, not a push. This is decided once, while the renderer may still
  // be parsing its bundle, and a send with no listener registered is dropped
  // silently - with the escalation record already cleared, so nothing would
  // ever resend it. The renderer pulls instead.
  GPU_HEALTH_STATUS: 'gpuHealth:status',
  // Save Graphics acceleration and restart. One main-side call rather than a
  // config:set followed by a relaunch: the graphics mode is chosen before
  // app.whenReady, so a save that lands without the restart leaves the saved
  // value disagreeing with how the app is actually rendering.
  GPU_HEALTH_SET_ACCELERATION: 'gpuHealth:setAccelerationAndRestart',

  // The one notice after a crash whose report Sentry accepted
  // (src/main/analytics/crash-notice.ts). The report uploads seconds after
  // startup, before or after the window loads, so the main window takes it on
  // mount and on each READY ping, which carries nothing (a ping that reaches a
  // page not yet subscribed loses nothing). Main window only; the take clears
  // it, so a reload never shows it twice.
  CRASH_NOTICE_TAKE: 'crashNotice:take',
  CRASH_NOTICE_READY: 'crashNotice:ready',

  // Display language (Settings > Language and the first-launch suggestion).
  // The session's language and the languages that ship, plus the OS language to
  // offer, read fresh from config on each call.
  LANGUAGE_GET_INFO: 'language:getInfo',
  // Save the display language and restart, one main-side call for the same reason
  // as Graphics acceleration: the language is loaded once at startup, so a save
  // without the restart would leave the setting disagreeing with the UI.
  LANGUAGE_SET_AND_RESTART: 'language:setAndRestart',

  // Announcements (remote feed poll; see src/main/announcements.ts)
  ANNOUNCEMENTS_GET_HISTORY: 'announcements:getHistory',
  ANNOUNCEMENTS_MARK_READ: 'announcements:markRead',
  ANNOUNCEMENTS_CHANGED: 'announcements:changed',

  // MCP server: whether agents can reach it (Settings > MCP Server's MCP
  // connection row), and the push an agent session's start sends once per run
  // when they cannot (see src/main/agent/mcp-connection-check.ts).
  MCP_SERVER_CHECK_CONNECTION: 'mcpServer:checkConnection',
  MCP_SERVER_CONNECTION_FAILED: 'mcpServer:connectionFailed',

  // Search
  SEARCH_EVERYTHING: 'search:everything',

  // Conversation viewer (structured transcripts). Read-only; prefer the
  // explicit projectId but fall back to the ambient current project.
  TRANSCRIPT_GET: 'transcript:get',
  TRANSCRIPT_LIST_SESSIONS: 'transcript:listSessions',
  // History paging: one page of a conversation's history, the page holding a
  // turn, and a position-to-time map for the scrollbar. Read one at a time in
  // the retrieval worker.
  TRANSCRIPT_PAGE: 'transcript:page',
  TRANSCRIPT_LOCATE: 'transcript:locate',
  TRANSCRIPT_TIMELINE: 'transcript:timeline',

  // Conversation-memory semantic-layer status (the Knowledge Graph settings tab).
  KNOWLEDGE_GRAPH_STATUS: 'knowledgeGraph:status',
  // Spawn + init the embedding worker ahead of the first question (Knowledge
  // Graph open); fire-and-forget, embeds nothing. With a chat, also starts the
  // answering agent's warm session.
  KNOWLEDGE_GRAPH_PREWARM: 'knowledgeGraph:prewarm',
  /** Fire-and-forget: a chat's warm answering session is no longer needed. */
  KNOWLEDGE_GRAPH_END_CHAT: 'knowledgeGraph:graphEndChat',
  // The Index card's Rebuild: read every source again in every project,
  // keeping what is indexed, and rewrite the task summaries written with
  // another agent or model.
  KNOWLEDGE_GRAPH_REBUILD_INDEX: 'knowledgeGraph:rebuildIndex',
  // What that Rebuild would spend (summaries to rewrite), read before it asks.
  KNOWLEDGE_GRAPH_REBUILD_PLAN: 'knowledgeGraph:rebuildPlan',
  // One task's summary, for the Knowledge Graph's selected conversation. Null
  // while summaries are switched off or the task has none.
  KNOWLEDGE_GRAPH_TASK_SUMMARY: 'knowledgeGraph:taskSummary',
  /** Cheap read of the cached Knowledge Graph projection plus its coverage and
   *  index counts. Never runs the projection pass - see graph-service. */
  KNOWLEDGE_GRAPH_SNAPSHOT: 'knowledgeGraph:graphSnapshot',
  /** Every project with its indexed conversation count, for the Knowledge
   *  Graph's Projects picker. An index-only count per project, so it stays in
   *  single-digit milliseconds across a machine's projects. */
  KNOWLEDGE_GRAPH_PROJECTS: 'knowledgeGraph:graphProjects',
  /** Ask for a background refresh of one project's projection. Returns
   *  immediately, with a first build's progress when one runs; completion
   *  arrives via KNOWLEDGE_GRAPH_CHANGED. */
  KNOWLEDGE_GRAPH_REFRESH: 'knowledgeGraph:graphRefresh',
  /** Push: a projection pass finished for a project. Declared in that surface's
   *  POP_OUT_SURFACES `channels` too, or a detached window never updates. */
  KNOWLEDGE_GRAPH_CHANGED: 'knowledgeGraph:graphChanged',
  /** Push: a first build's progress, `(projectId, KnowledgeGraphBuildProgress)`,
   *  throttled. Carries the figure, so the bar moves without a snapshot read.
   *  Declared in the surface's `channels` too, or a detached window's bar stalls. */
  KNOWLEDGE_GRAPH_BUILD_PROGRESS: 'knowledgeGraph:graphBuildProgress',
  KNOWLEDGE_GRAPH_ANSWER: 'knowledgeGraph:graphAnswer',
  /** Push: progress on an answer in flight - text as the agent writes it, a
   *  tool call as it starts, and a terminal `done`. Keyed by the renderer's
   *  `requestId` so a late delta from an abandoned question is dropped.
   *  Declared in the surface's POP_OUT_SURFACES `channels` too, or a detached
   *  window never sees a word. */
  KNOWLEDGE_GRAPH_ANSWER_STREAM: 'knowledgeGraph:graphAnswerStream',

  // Diagnostics (product, all builds): window error forwarding to main, where
  // each is persisted to .kangentic/logs/crashes/. See src/main/diagnostics/
  // for the consumer. Renderer console output needs no channel: main reads it
  // off each window's `console-message` event (log-mirror.ts).
  CRASH_REPORT: 'diagnostics:crashReport',

  // Dictation (voice-to-text). By-session-id, not task-scoped (no projectId).
  TRANSCRIBE_START: 'transcribe:start',
  TRANSCRIBE_STOP: 'transcribe:stop',
  TRANSCRIBE_CANCEL: 'transcribe:cancel',
  TRANSCRIBE_COMMIT: 'transcribe:commit',
  TRANSCRIBE_SUBMIT: 'transcribe:submit',
  TRANSCRIBE_GET_INFO: 'transcribe:getInfo',
  TRANSCRIBE_PARTIAL: 'transcribe:partial',
  TRANSCRIBE_FINAL: 'transcribe:final',
  TRANSCRIBE_AUDIO_CHUNK: 'transcribe:audioChunk',
  TRANSCRIBE_REQUEST_MIC: 'transcribe:requestMic',
  TRANSCRIBE_MODEL_PROGRESS: 'transcribe:modelProgress',
  TRANSCRIBE_DOWNLOAD_MODEL: 'transcribe:downloadModel',
  TRANSCRIBE_LIVE_WRITE: 'transcribe:liveWrite',
  TRANSCRIBE_PREWARM: 'transcribe:prewarm',
  TRANSCRIBE_HOLD_TRACE: 'transcribe:holdTrace',
  TRANSCRIBE_WINDOW_BLUR: 'transcribe:windowBlur',
} as const;

/**
 * Sentinel prefix for "registered project path no longer exists on disk".
 * Electron wraps handler errors in its own Error, so the renderer detects
 * this case via `error.message.includes(PROJECT_PATH_MISSING_PREFIX)` and
 * offers the "Locate Folder..." relocation flow instead of a generic error.
 */
export const PROJECT_PATH_MISSING_PREFIX = 'PROJECT_PATH_MISSING:';

/**
 * Sentinel prefix for "no project with this id in the global index DB".
 * Electron wraps handler errors in its own Error, so the renderer detects
 * this case via `error.message.includes(PROJECT_NOT_FOUND_PREFIX)` and
 * refetches the project list instead of surfacing a raw IPC error. See
 * Sentry DESKTOP-V: a renderer holding a stale list clicked a row main
 * could no longer resolve, and the failure had nowhere to go.
 */
export const PROJECT_NOT_FOUND_PREFIX = 'PROJECT_NOT_FOUND:';

/**
 * Sentinel prefix for "this project is being deleted". Its row stays until the
 * delete ends, so the project list still has it and `PROJECT_NOT_FOUND_PREFIX`
 * would read as main disagreeing with its own list.
 */
export const PROJECT_BEING_DELETED_PREFIX = 'PROJECT_BEING_DELETED:';

/**
 * Sentinel prefix for "a folder being added cannot hold `.kangentic`". Nothing
 * is registered, since a project there could not run. Electron wraps handler
 * errors in its own Error, so the renderer detects this case via
 * `error.message.includes(PROJECT_FOLDER_NOT_WRITABLE_PREFIX)` and shows its
 * own translated sentence. The English text after the prefix is for the log.
 * See Sentry DESKTOP-28.
 */
export const PROJECT_FOLDER_NOT_WRITABLE_PREFIX = 'PROJECT_FOLDER_NOT_WRITABLE:';
