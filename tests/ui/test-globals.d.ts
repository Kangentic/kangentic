/**
 * Test-only ambient declarations for window globals exposed by the headless
 * UI mock (`tests/ui/mock-electron-api.js`) and by individual specs.
 *
 * Centralised here so individual specs don't need ad-hoc
 * `as unknown as { __mockBrowser: ... }` casts.
 */
declare global {
  interface Window {
    /**
     * Renderer modules a spec reads or drives directly, as the instances the app itself loaded.
     * src/renderer/App.tsx sets it in a development build, beside `__zustandStores`. Read a module
     * from here rather than with `import('/src/renderer/...')` in the page: only the Vite dev
     * server answers a source path, and CI serves the UI tier a static bundle (tests/ui/dev-server.ts).
     */
    __kangenticTestModules?: {
      managerResizeGate: typeof import('../../src/renderer/window-manager/terminal/manager-resize-gate');
      terminalWebgl: typeof import('../../src/renderer/utils/terminal-webgl');
      imageCompress: typeof import('../../src/renderer/components/dialogs/image-compress');
      projectCache: typeof import('../../src/renderer/stores/project-cache');
      iconRegistry: typeof import('../../src/renderer/utils/icon-registry');
      afterSignInSaved: typeof import('../../src/renderer/utils/after-sign-in-saved');
    };
    /** PR links whose host has no sign-in, mapped to the host's name (mock `git.prSignInsMissing`). */
    __mockPrSignInsMissing?: Record<string, string>;
    /** Every `tasks.resolvePr` call the mock took. */
    __mockResolvePrCalls?: Array<{ taskId: string; projectId: string | null }>;
    /** Override `window.electronAPI.platform` per-spec. Set in addInitScript. */
    __mockPlatform?: 'win32' | 'darwin' | 'linux';
    /** Override `window.electronAPI.arch` per-spec (default 'x64'). Set in addInitScript. */
    __mockArch?: 'x64' | 'arm64';

    /** Browser-pane mock state hooks. See mock-electron-api.js. */
    __mockBrowser?: {
      reset: () => void;
      getCaptureCalls: () => unknown[];
      /** Make every later Send reject with this message, until set to null. */
      failCaptureWith: (message: string | null) => void;
      /** Make every later Send log its call and then wait, until releaseCapture(). */
      holdCaptureUntilReleased: () => void;
      /** Let a held Send land and stop holding. */
      releaseCapture: () => void;
      /** The task's saved annotation draft, as main would read it back. */
      getAnnotationDraft: (taskId: string) => { annotations: Array<{ note: string; items: unknown[] }> } | null;
      seedAnnotationDraft: (taskId: string, draft: unknown) => void;
      getPaneCalls: () => Array<
        | { type: 'register'; input: { sessionId: string; taskId: string; projectId: string | null; webContentsId: number; url: string | null; visibility?: string } }
        | { type: 'unregister'; webContentsId: number }
        | { type: 'user-close'; webContentsId: number }
        | { type: 'visibility'; webContentsId: number; visibility: string }
        | { type: 'widget-size'; webContentsId: number; width: number; height: number }
        | { type: 'viewport-clear'; webContentsId: number }
        | { type: 'offscreen-close'; taskId: string; projectId: string | null }
        | { type: 'command-terminal-state'; projectId: string; slot: string; state: { open?: boolean } & Record<string, unknown> }
      >;
      seedTaskUrl: (taskId: string, url: string) => void;
      /** Seed a Command Terminal Browser layout, as main's command-terminal-browser-store holds it. */
      seedCommandTerminalState: (projectId: string, slot: string, state: { open?: boolean } & Record<string, unknown>) => void;
      /** Every saved Command Terminal Browser layout, keyed `<projectId>::<slot>`. */
      getCommandTerminalStates: () => Record<string, { open?: boolean } & Record<string, unknown>>;
      /** The project a task URL was last saved against (null if never saved). */
      getTaskUrlProject: (taskId: string) => string | null;
      /** Fire the main-process zoom broadcast at one specific guest. */
      emitZoomChanged: (factor: number, webContentsId: number) => void;
      /** Fire main's open push, as kangentic_browser_open_pane does. Omitted purpose reads as for-user. */
      emitPaneOpenRequest: (projectId: string, taskId: string, purpose?: 'for-user' | 'own-work') => void;
      /** Fire main's close push, as kangentic_browser_close_pane does. */
      emitPaneCloseRequest: (projectId: string, taskIds: string[]) => void;
      /** Main's relay of a link clicked in the main window, as a Browser pop-out receives it. */
      emitNavigateRequest: (ownerKey: string, url: string) => void;
      /** Fire main's agent-input push for one guest (an agent is / is no longer driving it).
       *  `reason` rides the active edge, for the drive label. */
      emitAgentInput: (webContentsId: number, active: boolean, reason?: string | null) => void;
      /** Fire main's push for a Browser pane tool shortcut typed into one guest. */
      emitPaneShortcut: (
        webContentsId: number,
        actionId: import('../../src/shared/browser/browser-pane-guest-shortcuts').GuestBrowserShortcut,
      ) => void;
      /** Fire main's "these tasks hold their browser surface offscreen" push.
       *  Takes the WHOLE set, as main does. */
      emitOffscreenSurfaces: (surfaces: import('../../src/shared/types').BrowserOffscreenSurface[]) => void;
      /** Seed the set a renderer reads on mount, for a surface that already
       *  existed before this renderer did. */
      seedOffscreenSurfaces: (surfaces: import('../../src/shared/types').BrowserOffscreenSurface[]) => void;
      /** Fire main's "these owners' pages have stopped" push. Takes the WHOLE map, as main does. */
      emitCrashedSurfaces: (surfaces: Record<string, 'out-of-memory' | 'crashed'>) => void;
    };

    /** The `window.electronAPI.window.*` call log (minimize, maximize, close). See mock-electron-api.js. */
    __mockWindowControls: {
      reset: () => void;
      getCalls: () => string[];
    };

    /** Captures the URL most recently submitted by BrowserEmptyState mounts. */
    __lastEmptyStateUrl?: string | null;

    /** Records URLs passed to a spec-patched `shell.openExternal`. */
    __openedExternalUrls?: string[];

    /** Updater mock hooks (task #1264). See mock-electron-api.js. */
    /** Records `installUpdate()` calls (Restart to update button). */
    __mockInstallUpdateCalls?: unknown[];
    /** What `installUpdate()` answers; 'restarting' when unset. */
    __mockInstallUpdateAnswer?: import('../../src/shared/types').UpdateInstallAnswer;
    /** When set, `installUpdate()` records the call and then rejects with this message. */
    __mockInstallUpdateError?: string;
    /** Records `checkForUpdate()` calls (Check for updates button, the online event). */
    __mockCheckForUpdateCalls?: unknown[];
    /** Records `cancelInstall()` calls (Cancel while waiting for agents). */
    __mockCancelInstallCalls?: unknown[];
    /** What `updater.getStatus()` answers; every `__mockFireUpdateStatus` updates it. */
    __mockUpdateStatus?: import('../../src/shared/types').UpdateStatus;
    /** Subscribers registered via `updater.onStatus`; fired by `__mockFireUpdateStatus`. */
    __mockUpdateStatusListeners?: Array<(status: import('../../src/shared/types').UpdateStatus) => void>;
    /** Pushes an updater status to every subscriber. Installed eagerly at mock-bootstrap time. */
    __mockFireUpdateStatus?: (status: import('../../src/shared/types').UpdateStatus) => void;
    /** What `updater.getReleaseHistory()` answers. */
    __mockReleaseHistory?: import('../../src/shared/types').ReleaseHistoryResult;

    /** Subscribers registered via `notifications.onClicked`; fired by `__mockFireNotificationClicked`. */
    __mockNotificationClickListeners?: Array<(projectId: string, taskId: string) => void>;
    /** Fires the notification-clicked push to every registered subscriber. Installed eagerly at mock-bootstrap time; throws if no subscriber has registered yet. */
    __mockFireNotificationClicked?: (projectId: string, taskId: string) => void;

    /** Pushes a session's agent message trail (`session:messageTrail`) the way main does; also records it for `sessions.getMessageTrails()`. Installed once `onMessageTrail` has a subscriber. */
    __mockFireMessageTrail?: (sessionId: string, entries: Array<{ uuid: string; ts: number; text: string }>, projectId?: string) => void;

    /** The monitor rows the mock serves; replaced wholesale by `__mockFireMonitorChanged`. Rows are loosely typed: specs author them as literals. */
    __mockMonitorRows?: Array<Record<string, unknown> & { sessionId: string }>;
    /** Replaces the monitor rows and pushes a `monitor:changed` snapshot to every subscriber. Installed once `monitor.onChanged` has a subscriber. */
    __mockFireMonitorChanged?: (rows: Array<Record<string, unknown> & { sessionId: string }>) => void;

    /** Pushes `automation:runFailed` (main's "an automation did not do what the board says") to every `automations.onRunFailed` subscriber. Installed once the subscription exists; throws if every subscriber has gone. */
    __mockFireAutomationRunFailed?: (failure: import('../../src/shared/types').AutomationRunFailure) => void;
    /** Pushes `workflow:completed` (every task of a workflow reached Done) to every `tasks.onWorkflowCompleted` subscriber. Installed once the subscription exists. */
    __mockFireWorkflowCompleted?: (completed: import('../../src/shared/types').WorkflowCompletedEvent) => void;
    /** Why a running workflow is stalled on a task, by task id: the mock's stand-in for main's run-log read (`listStalledTasks`). */
    __mockWorkflowStalls?: Record<string, string>;
    /** Pushes `workflow:stalled` (a running workflow stalled on a task) to every `tasks.onWorkflowStalled` subscriber. Installed once the subscription exists. */
    __mockFireWorkflowStalled?: (stalled: import('../../src/shared/types').WorkflowStalledEvent) => void;
    /** Pushes `workflow:reopenNotice` (a reopen paused a workflow, or its reopened tasks are back in Done and it resumed) to every `tasks.onWorkflowReopenNotice` subscriber. Installed once the subscription exists. */
    __mockFireWorkflowReopenNotice?: (notice: import('../../src/shared/types').WorkflowReopenNoticeEvent) => void;
    /** Pushes `session:idleTimeout` (a session auto-suspended after N idle minutes) to every `sessions.onIdleTimeout` subscriber. Installed once the subscription exists. `projectId` may be omitted by main for a session with no project. */
    __mockFireIdleTimeout?: (sessionId: string, taskId: string, minutes: number, projectId?: string) => void;

    /** Pushes `config:writeFailed`, which App.tsx toasts verbatim as the body under its title, at variant 'error', durationMs 12000. Installed once `config.onWriteFailed` has a subscriber, so wait for the app to mount. */
    __mockFireConfigWriteFailed?: (message: string) => void;

    /** Pushes `worktree:folderLeft`, which App.tsx turns into the "Couldn't delete worktree folder" toast. Installed once `projects.onWorktreeFolderLeft` has a subscriber, so wait for the app to mount. */
    __mockFireWorktreeFolderLeft?: (folderLeft: import('../../src/shared/types').ProjectFolderLeft) => void;

    /** Pushes `leftoverProcesses:report`, which App.tsx turns into the leftover-process toast. Installed once `leftoverProcesses.onReport` has a subscriber, so wait for the app to mount. */
    __mockFireLeftoverReport?: (report: import('../../src/shared/types').LeftoverProcessReport) => void;
    /** Pushes `leftoverProcesses:stopSettled`: the outcome of a Stop the host finished after main stopped waiting. Installed once `leftoverProcesses.onStopSettled` has a subscriber. */
    __mockFireLeftoverStopSettled?: (settled: import('../../src/shared/types').LeftoverStopSettled) => void;
    /** Subscribers of `leftoverProcesses.onStopSettled`. Internal to the mock. */
    __mockLeftoverStopSettledListeners?: Array<(settled: import('../../src/shared/types').LeftoverStopSettled) => void>;
    /** Per process id, what `leftoverProcesses.stop` answers; unlisted ids answer 'stopped'. Read per call. */
    __mockLeftoverStopOutcomes?: Record<string, import('../../src/shared/types').LeftoverStopOutcome>;
    /** Every process id `leftoverProcesses.stop` was called with, in order. */
    __mockLeftoverStopCalls?: string[];
    /** When set to a promise, `leftoverProcesses.stop` awaits it before answering, so a spec can observe the row's Stopping state. Unset by default: the answer comes at once. Read per call. */
    __mockLeftoverStopGate?: Promise<void>;
    /** Settles `__mockLeftoverStopGate`. Set by the spec that creates the gate; the mock never reads it. */
    __mockReleaseLeftoverStopGate?: () => void;
    /** Process ids `leftoverProcesses.check` answers as ended; every other id is still running. Read per call. */
    __mockLeftoverEndedIds?: string[];
    /** The ids of every `leftoverProcesses.check` call, one array per call, in order. */
    __mockLeftoverCheckCalls?: string[][];
    /** When set to a promise, `leftoverProcesses.check` awaits it (after recording the call) before answering, so a spec can hold a recheck in flight. Unset by default: the answer comes at once. Read per call. */
    __mockLeftoverCheckGate?: Promise<void>;
    /** Settles `__mockLeftoverCheckGate`. Set by the spec that creates the gate; the mock never reads it. */
    __mockReleaseLeftoverCheckGate?: () => void;

    /** Forces `config.set` / `setProjectOverrides` / `setProjectOverridesByPath` to resolve `{ persisted: false }`, the "write did not reach disk" path the settings panel toasts. Read per call, so it can be flipped mid-test. Set in addInitScript or at runtime. */
    __mockConfigSetPersisted?: boolean;
    /** Makes those same three config setters REJECT with this message, the separate failure the real project-scoped handlers raise for an unknown or unopened project. Set in addInitScript or at runtime. */
    __mockConfigSetRejects?: string;

    /** Pre-seeds each project's saved prompts, as main keeps them in the Team and Personal board files, keyed by project path. A project nobody seeded lists the four starters as shipped. Set in addInitScript BEFORE the mock script runs. */
    __mockBoardPromptFiles?: Record<string, { team: Array<Record<string, unknown>>; local: Array<Record<string, unknown>> }>;
    /** Every change `boardConfig.applyPromptChange` applied, in order. */
    __mockPromptChanges?: Array<{ projectPath: string; change: { kind: string; id?: string; ids?: string[]; starterId?: string; scope?: string; prompt?: { id: string; name: string; body: string; icon: string } } }>;
    /** Makes `boardConfig.applyPromptChange` REJECT with this message, the board file that could not be written. Read per call. */
    __mockPromptChangeRejects?: string;

    /** Pre-seeds the Board Profiles the mock serves from `boardConfig.getBoardProfiles()` for the open board. Set in addInitScript. */
    __mockBoardProfiles?: import('../../src/shared/types').BoardProfile[];
    /** Pre-seeds Board Profiles by project id, for a spec with more than one board. Set in addInitScript. */
    __mockBoardProfilesByProject?: Record<string, import('../../src/shared/types').BoardProfile[]>;
    /** While true, every `boardConfig.getBoardProfiles()` waits for `__mockReleaseBoardProfileReads`. Read per call. */
    __mockHoldBoardProfileReads?: boolean;
    /** Answers every held profile read and ends the hold. Defined once a read is held. */
    __mockReleaseBoardProfileReads?: () => void;
    /** Makes `boardConfig.setBoardProfiles()` reject with this message, leaving the seeded list intact so the store's reload still answers. Set in addInitScript or at runtime. */
    __mockBoardProfilesSaveError?: string;

    /** Set by a toast action's onClick in toast-click-through.spec.ts, to prove a real click reached it. */
    __toastActionClicked?: boolean;
    /** Counts calls to a spec-overridden `navigator.clipboard.writeText` in toast-click-through.spec.ts. */
    __clipboardRejectCalls?: number;

    /** Per-agent patches merged over the mock's `agents.list()` entries (`found: false` for a CLI that is not installed). Read on every call, so a spec can change it mid-test. */
    __mockAgentListOverrides?: Record<string, Record<string, unknown>>;
    /** When true, every `agents.list()` the renderer makes rejects, so the config store's agent list never loads. Main's own read (the mock's start check) still answers. Set in addInitScript. */
    __mockAgentListRejects?: boolean;
    /** How many times the workflow agent pane has called `workflows.agentOpen` (resumes are not counted). */
    __mockWorkflowAgentOpenCount?: number;
    /** When true, the next `workflows.agentOpen` answers `setupNeeded: true` whatever the setting says, then clears itself. Set in addInitScript. */
    __mockWorkflowAgentSetupNeededOnce?: boolean;

    /** When true, the next `tasks.move` hangs until `__mockTaskMoveResolve` runs, then clears itself. Set at runtime. */
    __mockTaskMoveDeferred?: boolean;
    /** Settles the move `__mockTaskMoveDeferred` held. Installed by the mock when it holds one. */
    __mockTaskMoveResolve?: () => void;
    /** Makes the next `tasks.move` commit and then reject with this message, then clears itself. Set at runtime. */
    __mockMoveRejectAfterCommit?: string | null;
    /** Zeroes the mock's IPC call counter. Installed eagerly at mock-bootstrap time, so it is not optional: a missing counter must throw, not skip the reset. */
    __resetIpcCallCounts: () => void;
    /** The mock's watched IPC calls since the last reset, keyed `namespace.method` (`tasks.list`). Installed eagerly at mock-bootstrap time. */
    __getIpcCallCounts: () => Record<string, number>;
    /** Set by a spec's `sessions.suspend` hold once the held call arrives. */
    __suspendHeld?: boolean;
    /** Releases the `sessions.suspend` call a spec is holding. */
    __releaseSuspend?: () => void;
  }
}

export {};
