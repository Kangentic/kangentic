import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { IPC } from '../shared/ipc-channels';
import type { ArtifactBuildEndedEvent, ArtifactImportProgress, ArtifactPublishEndedEvent, BrowserOffscreenSurface, BrowserPaneOpenPurpose, DesignGuideChangedEvent, LocalArtifactsChangedEvent, ProjectFolderLeft, QueueSnapshot, StopScriptFailedEvent } from '../shared/types';
import type { ElectronAPI, WorkflowChangedEvent, WorkflowCompletedEvent, WorkflowStalledEvent, WorkflowReopenNoticeEvent, LeftoverProcessReport, LeftoverStopSettled, AutomationInterruptedSummary, AutomationRunFailure, NotificationEventKey, NotificationInput, Project, PtyResizeOrigin, Session, SessionUsage, ActivityState, ActivityReason, AssistantMessageTrailEntry, SessionEvent, UpdateStatus, UsageTimePeriod, UsageStatsScope, UsageDayDrill, UsageCustomWindow, TaskBulkDeleteProgress, ProjectMoveProgress, DictationModelProgress, MobilePairingSasPayload, MobilePairingConfirmedPayload, MobilePairingEndedPayload, MonitorSnapshot, TaskDetailHost, TaskDetailRemoteOwner, AutoCommandResultNotice, ConversationExpiredNotice, BrowserDownloadDone, BrowserViewportOverride, GuestMouseButtonEvent, RendererErrorContext, KnowledgeGraphAnswerStreamPush, KnowledgeGraphBuildProgress, KnowledgeGraphAnswerContext, DevSeedKnowledgeGraphDemoPlan, McpConnectionFailure, SpawnWarningKind, PausedTasksByProject, BoardsByProject } from '../shared/types';
import type { AnnouncementsChangedPayload } from '../shared/release/announcements';
import type { BrowserCrashKind } from '../shared/browser/browser-crash';
import { POPOUT_ARG_PREFIX, POPOUT_WARM_ARG_PREFIX } from '../shared/pop-out/pop-out-arg';
import { readLocaleArgument, type AppLocale } from '../shared/i18n/locales';
import type { PopOutAdoption, PopOutDescriptor, PopOutKind, PopOutParamsByKind } from '../shared/pop-out/pop-out';
import { installRendererCrashCapture, reportPushCallbackFailure } from './diagnostics/renderer-crash-capture';
import { guardPushCallbacks } from './push-callback-guard';
import { createBufferedPush } from './buffered-push';
import { PtyPortClient } from './pty-port-client';
import { createLocalFontList } from './local-fonts';
import type { ScrollbackInvokeResult } from '../shared/pty/pty-port-protocol';
import { installDevtoolsPreloadHooks } from '../devtools/preload/install-globals';
import type { AgentAccountLoginEnded, AgentAccountSwitched, AgentAccountsAllFull, AgentAccountsFollowing } from '../shared/agent/agent-accounts';
import type { GuestBrowserShortcut } from '../shared/browser/browser-pane-guest-shortcuts';

// Decodes the standard base64 main writes with `Buffer.from(text, 'utf-8').toString('base64')`.
// Web APIs only, never `Buffer`: this preload is sandboxed, and Electron 45 removes `Buffer`,
// `setImmediate` and the `events` / `timers` / `url` shims from sandboxed preloads. A `Buffer`
// here would throw inside the descriptor read's try and silently boot every pop-out as the full
// app. tests/unit/preload-web-apis-only.test.ts keeps Node globals out of src/preload.
function decodeBase64Utf8(encoded: string): string {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return new TextDecoder().decode(bytes);
}

// Pop-out descriptor: `--kangentic-popout=<base64 JSON>` is appended to a pop-out window's
// additionalArguments by the main process (pop-out-window-manager.ts). Read once at preload
// time; null for the main window, which never carries this flag. Malformed input degrades to
// null rather than throwing, so a bad descriptor falls back to booting the full app.
function readPopOutDescriptor(): PopOutDescriptor | null {
  const arg = process.argv.find((value) => value.startsWith(POPOUT_ARG_PREFIX));
  if (!arg) return null;
  try {
    return JSON.parse(decodeBase64Utf8(arg.slice(POPOUT_ARG_PREFIX.length))) as PopOutDescriptor;
  } catch {
    return null;
  }
}
const popOutDescriptor = readPopOutDescriptor();

// A WARM pop-out is built hidden, ahead of the open it will serve, so its
// command line names its kind (`--kangentic-popout-warm=<kind>`) and no
// descriptor. The kind is passed on as written; the renderer validates it.
const warmPopOutArgument = process.argv.find((value) => value.startsWith(POPOUT_WARM_ARG_PREFIX));
const warmPopOutKind = warmPopOutArgument ? warmPopOutArgument.slice(POPOUT_WARM_ARG_PREFIX.length) : null;

// What `popOut.getDescriptor()` answers: the boot descriptor, or the one a
// warm window was adopted with. Kept here, not in the page, so a Fast Refresh
// of the renderer cannot turn an adopted window back into one with no
// identity. A page reload runs this file again, and the page asks again.
let currentPopOutDescriptor = popOutDescriptor;

// The session's display language: `--kangentic-locale=<code>` is appended by both
// window factories (createWindow in index.ts, pop-out-window-manager.ts) from the
// language main loaded at startup. Read once, synchronously, so the renderer can
// load its catalog before the first render. Anything missing or unknown is English.
const bootLocale = readLocaleArgument(process.argv);

// The Terminal Font Family picker's list, asked for when Settings first opens.
const listLocalFonts = createLocalFontList();

// This renderer's direct port to the pty host: a terminal's keystrokes and
// output travel on it and never wait on main's event loop. Asked for once per
// page load, before any terminal mounts; main sends it again after a pty host
// restart, and the client takes the new one.
const ptyPortClient = new PtyPortClient((sessionId, requestId) =>
  ipcRenderer.invoke(IPC.SESSION_GET_SCROLLBACK, sessionId, requestId) as Promise<ScrollbackInvokeResult | string>);
ipcRenderer.on(IPC.PTY_PORT, (event) => {
  const port = event.ports[0];
  if (port) ptyPortClient.attachPort(port);
});
ipcRenderer.send(IPC.PTY_PORT_REQUEST);

// A Browser pop-out takes links the user clicked in the main window, which
// main relays here (`src/main/browser/pop-out-link-relay.ts`). Main sends one
// as soon as the page has loaded, which can be before React mounts the pane's
// subscriber, so the listener is registered now and the link waits for it.
const navigateRequests = createBufferedPush<[ownerKey: string, url: string]>();
if (popOutDescriptor?.kind === 'browser') {
  ipcRenderer.on(IPC.BROWSER_NAVIGATE_REQUEST, (_event, ownerKey: string, url: string) => {
    navigateRequests.deliver(ownerKey, url);
  });
}

// A detached Command Terminal panel subscribes to its reveal in an effect, after
// its first commit, and main sends a reveal for a page still loading on its
// did-finish-load, which can come first. Held here, it waits for that subscriber.
const commandTerminalReveals = createBufferedPush<[session: Session]>();
if (popOutDescriptor?.kind === 'command-terminal' || warmPopOutKind === 'command-terminal') {
  ipcRenderer.on(IPC.POPOUT_COMMAND_TERMINAL_REVEAL, (_event, session: Session) => {
    commandTerminalReveals.deliver(session);
  });
}

// Forward window error events to the main-process diagnostics subsystem as
// crash records, which are always captured. Runs at preload time so it
// survives even if `index.tsx` throws on boot. Console output is not
// forwarded from here: main reads it off the window's `console-message`
// event (mirrorRendererConsole).
installRendererCrashCapture();

// Dev-only: install window.__kangenticPreviewMutations and
// __kangenticPreviewReact globals so the localhost inspection bridge
// can read DOM mutations + React fiber state via Runtime.evaluate.
// Production builds drop the import + call via `__KANGENTIC_DEV__`.
if (__KANGENTIC_DEV__) {
  installDevtoolsPreloadHooks();
}

const api: ElectronAPI = {
  projects: {
    list: () => ipcRenderer.invoke(IPC.PROJECT_LIST),
    create: (input) => ipcRenderer.invoke(IPC.PROJECT_CREATE, input),
    delete: (id) => ipcRenderer.invoke(IPC.PROJECT_DELETE, id),
    open: (id) => ipcRenderer.invoke(IPC.PROJECT_OPEN, id),
    getCurrent: () => ipcRenderer.invoke(IPC.PROJECT_GET_CURRENT),
    openByPath: (path: string, overrides) => ipcRenderer.invoke(IPC.PROJECT_OPEN_BY_PATH, path, overrides),
    probePath: (path: string) => ipcRenderer.invoke(IPC.PROJECT_PROBE_PATH, path),
    ensureGit: (path: string) => ipcRenderer.invoke(IPC.PROJECT_ENSURE_GIT, path),
    searchEntries: (input) => ipcRenderer.invoke(IPC.PROJECT_SEARCH_ENTRIES, input),
    rename: (id: string, name: string) => ipcRenderer.invoke(IPC.PROJECT_RENAME, id, name),
    setDefaultAgent: (id: string, agentName: string) => ipcRenderer.invoke(IPC.PROJECT_SET_DEFAULT_AGENT, id, agentName),
    setDefaultModel: (id: string, model: string | null) => ipcRenderer.invoke(IPC.PROJECT_SET_DEFAULT_MODEL, id, model),
    setDefaultEffort: (id: string, effort: string | null) => ipcRenderer.invoke(IPC.PROJECT_SET_DEFAULT_EFFORT, id, effort),
    reorder: (ids: string[]) => ipcRenderer.invoke(IPC.PROJECT_REORDER, ids),
    setGroup: (projectId: string, groupId: string | null) => ipcRenderer.invoke(IPC.PROJECT_SET_GROUP, projectId, groupId),
    relocate: (id: string, newPath: string, options) => ipcRenderer.invoke(IPC.PROJECT_RELOCATE, id, newPath, options),
    onMoveProgress: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, progress: ProjectMoveProgress) => callback(progress);
      ipcRenderer.on(IPC.PROJECT_MOVE_PROGRESS, handler);
      return () => ipcRenderer.removeListener(IPC.PROJECT_MOVE_PROGRESS, handler);
    },
    onAutoOpened: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, project: Project) => callback(project);
      ipcRenderer.on(IPC.PROJECT_AUTO_OPENED, handler);
      return () => ipcRenderer.removeListener(IPC.PROJECT_AUTO_OPENED, handler);
    },
    onPathMissing: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, project: Project) => callback(project);
      ipcRenderer.on(IPC.PROJECT_PATH_MISSING, handler);
      return () => ipcRenderer.removeListener(IPC.PROJECT_PATH_MISSING, handler);
    },
    onWorktreeFolderLeft: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, folderLeft: ProjectFolderLeft) => callback(folderLeft);
      ipcRenderer.on(IPC.WORKTREE_FOLDER_LEFT, handler);
      return () => ipcRenderer.removeListener(IPC.WORKTREE_FOLDER_LEFT, handler);
    },
    onListChanged: (callback) => {
      const handler = () => callback();
      ipcRenderer.on(IPC.PROJECT_LIST_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC.PROJECT_LIST_CHANGED, handler);
    },
    pausedTasks: () => ipcRenderer.invoke(IPC.PROJECT_PAUSED_TASKS),
    onPausedTasksChanged: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, pausedTasks: PausedTasksByProject) => callback(pausedTasks);
      ipcRenderer.on(IPC.PROJECT_PAUSED_TASKS_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC.PROJECT_PAUSED_TASKS_CHANGED, handler);
    },
  },

  projectBoards: {
    list: () => ipcRenderer.invoke(IPC.PROJECT_BOARDS_LIST),
    onChanged: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, boards: BoardsByProject) => callback(boards);
      ipcRenderer.on(IPC.PROJECT_BOARDS_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC.PROJECT_BOARDS_CHANGED, handler);
    },
    create: (projectId, input) => ipcRenderer.invoke(IPC.PROJECT_BOARDS_CREATE, projectId, input),
    rename: (projectId, boardId, name) => ipcRenderer.invoke(IPC.PROJECT_BOARDS_RENAME, projectId, boardId, name),
    reorder: (projectId, boardIds) => ipcRenderer.invoke(IPC.PROJECT_BOARDS_REORDER, projectId, boardIds),
    delete: (projectId, boardId) => ipcRenderer.invoke(IPC.PROJECT_BOARDS_DELETE, projectId, boardId),
  },

  projectGroups: {
    list: () => ipcRenderer.invoke(IPC.PROJECT_GROUP_LIST),
    create: (input: { name: string }) => ipcRenderer.invoke(IPC.PROJECT_GROUP_CREATE, input),
    update: (id: string, name: string) => ipcRenderer.invoke(IPC.PROJECT_GROUP_UPDATE, id, name),
    delete: (id: string) => ipcRenderer.invoke(IPC.PROJECT_GROUP_DELETE, id),
    reorder: (ids: string[]) => ipcRenderer.invoke(IPC.PROJECT_GROUP_REORDER, ids),
    setCollapsed: (id: string, collapsed: boolean) => ipcRenderer.invoke(IPC.PROJECT_GROUP_SET_COLLAPSED, id, collapsed),
  },

  tasks: {
    list: (swimlaneId?) => ipcRenderer.invoke(IPC.TASK_LIST, swimlaneId),
    create: (input, projectId) => ipcRenderer.invoke(IPC.TASK_CREATE, input, projectId),
    update: (input, projectId) => ipcRenderer.invoke(IPC.TASK_UPDATE, input, projectId),
    delete: (id, projectId) => ipcRenderer.invoke(IPC.TASK_DELETE, id, projectId),
    move: (input, projectId) => ipcRenderer.invoke(IPC.TASK_MOVE, input, projectId),
    listArchived: () => ipcRenderer.invoke(IPC.TASK_LIST_ARCHIVED),
    listArchivedPreview: (limit) => ipcRenderer.invoke(IPC.TASK_LIST_ARCHIVED_PREVIEW, limit),
    unarchive: (input, projectId) => ipcRenderer.invoke(IPC.TASK_UNARCHIVE, input, projectId),
    bulkDelete: (ids, projectId) => ipcRenderer.invoke(IPC.TASK_BULK_DELETE, ids, projectId),
    bulkUnarchive: (ids, targetSwimlaneId, projectId) => ipcRenderer.invoke(IPC.TASK_BULK_UNARCHIVE, ids, targetSwimlaneId, projectId),
    switchBranch: (input, projectId) => ipcRenderer.invoke(IPC.TASK_SWITCH_BRANCH, input, projectId),
    updateFromBase: (input, projectId) => ipcRenderer.invoke(IPC.TASK_UPDATE_FROM_BASE, input, projectId),
    setRuntimeOverride: (input, projectId) => ipcRenderer.invoke(IPC.TASK_SET_RUNTIME_OVERRIDE, input, projectId),
    resolvePr: (taskId, projectId) => ipcRenderer.invoke(IPC.TASK_RESOLVE_PR, taskId, projectId),
    resolveIssueLink: (text, projectId, taskId) => ipcRenderer.invoke(IPC.TASK_RESOLVE_ISSUE_LINK, text, projectId, taskId),
    listPrChecks: (taskId, projectId) => ipcRenderer.invoke(IPC.TASK_PR_CHECKS, taskId, projectId),
    sendPrChecks: (taskId, projectId) => ipcRenderer.invoke(IPC.TASK_PR_SEND_CHECKS, taskId, projectId),
    sendBoardPrompt: (taskId, promptId, projectId) => ipcRenderer.invoke(IPC.TASK_SEND_BOARD_PROMPT, taskId, promptId, projectId),
    sendChangesComment: (taskId, input, projectId) => ipcRenderer.invoke(IPC.TASK_CHANGES_COMMENT, taskId, input, projectId),
    setDetailViewState: (taskId, state, projectId) => ipcRenderer.invoke(IPC.TASK_SET_DETAIL_VIEW_STATE, taskId, state, projectId),
    onAutoMoved: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, taskId: string, targetSwimlaneId: string, taskTitle: string, projectId?: string) =>
        callback(taskId, targetSwimlaneId, taskTitle, projectId);
      ipcRenderer.on(IPC.TASK_AUTO_MOVED, handler);
      return () => ipcRenderer.removeListener(IPC.TASK_AUTO_MOVED, handler);
    },
    onSpawnBlocked: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, taskId: string, taskTitle: string, message: string, projectId?: string) =>
        callback(taskId, taskTitle, message, projectId);
      ipcRenderer.on(IPC.TASK_SPAWN_BLOCKED, handler);
      return () => ipcRenderer.removeListener(IPC.TASK_SPAWN_BLOCKED, handler);
    },
    onStopScriptFailed: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, failedEvent: StopScriptFailedEvent) => callback(failedEvent);
      ipcRenderer.on(IPC.STOP_SCRIPT_FAILED, handler);
      return () => ipcRenderer.removeListener(IPC.STOP_SCRIPT_FAILED, handler);
    },
    onSpawnWarning: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, taskId: string, message: string, projectId?: string, kind?: SpawnWarningKind) =>
        callback(taskId, message, projectId, kind);
      ipcRenderer.on(IPC.TASK_SPAWN_WARNING, handler);
      return () => ipcRenderer.removeListener(IPC.TASK_SPAWN_WARNING, handler);
    },
    onAutoCommandResult: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, result: AutoCommandResultNotice) => callback(result);
      ipcRenderer.on(IPC.TASK_AUTO_COMMAND_RESULT, handler);
      return () => ipcRenderer.removeListener(IPC.TASK_AUTO_COMMAND_RESULT, handler);
    },
    onConversationExpired: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, notice: ConversationExpiredNotice) => callback(notice);
      ipcRenderer.on(IPC.TASK_CONVERSATION_EXPIRED, handler);
      return () => ipcRenderer.removeListener(IPC.TASK_CONVERSATION_EXPIRED, handler);
    },
    takeConversationExpired: (projectId: string) => ipcRenderer.invoke(IPC.TASK_TAKE_CONVERSATION_EXPIRED, projectId),
    onCreatedByAgent: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, taskId: string, taskTitle: string, columnName: string, projectId?: string) =>
        callback(taskId, taskTitle, columnName, projectId);
      ipcRenderer.on(IPC.TASK_CREATED_BY_AGENT, handler);
      return () => ipcRenderer.removeListener(IPC.TASK_CREATED_BY_AGENT, handler);
    },
    onUpdatedByAgent: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, taskId: string, taskTitle: string, projectId?: string) =>
        callback(taskId, taskTitle, projectId);
      ipcRenderer.on(IPC.TASK_UPDATED_BY_AGENT, handler);
      return () => ipcRenderer.removeListener(IPC.TASK_UPDATED_BY_AGENT, handler);
    },
    onDeletedByAgent: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, taskId: string, taskTitle: string, projectId?: string) =>
        callback(taskId, taskTitle, projectId);
      ipcRenderer.on(IPC.TASK_DELETED_BY_AGENT, handler);
      return () => ipcRenderer.removeListener(IPC.TASK_DELETED_BY_AGENT, handler);
    },
    onSessionResync: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, projectId?: string) =>
        callback(projectId);
      ipcRenderer.on(IPC.TASK_SESSION_RESYNC, handler);
      return () => ipcRenderer.removeListener(IPC.TASK_SESSION_RESYNC, handler);
    },
    onPrLinkChanged: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, projectId?: string) =>
        callback(projectId);
      ipcRenderer.on(IPC.TASK_PR_LINK_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC.TASK_PR_LINK_CHANGED, handler);
    },
    onMovedByMobile: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, projectId?: string) =>
        callback(projectId);
      ipcRenderer.on(IPC.TASK_MOVED_BY_MOBILE, handler);
      return () => ipcRenderer.removeListener(IPC.TASK_MOVED_BY_MOBILE, handler);
    },
    onMovedByAutomation: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, projectId?: string) =>
        callback(projectId);
      ipcRenderer.on(IPC.TASK_MOVED_BY_AUTOMATION, handler);
      return () => ipcRenderer.removeListener(IPC.TASK_MOVED_BY_AUTOMATION, handler);
    },
    onChangedInOtherWindow: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, projectId?: string) =>
        callback(projectId);
      ipcRenderer.on(IPC.TASK_CHANGED_IN_OTHER_WINDOW, handler);
      return () => ipcRenderer.removeListener(IPC.TASK_CHANGED_IN_OTHER_WINDOW, handler);
    },
    onWorkflowCompleted: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, completed: WorkflowCompletedEvent) => callback(completed);
      ipcRenderer.on(IPC.WORKFLOW_COMPLETED, handler);
      return () => ipcRenderer.removeListener(IPC.WORKFLOW_COMPLETED, handler);
    },
    onWorkflowStalled: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, stalled: WorkflowStalledEvent) => callback(stalled);
      ipcRenderer.on(IPC.WORKFLOW_STALLED, handler);
      return () => ipcRenderer.removeListener(IPC.WORKFLOW_STALLED, handler);
    },
    onWorkflowReopenNotice: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, notice: WorkflowReopenNoticeEvent) => callback(notice);
      ipcRenderer.on(IPC.WORKFLOW_REOPEN_NOTICE, handler);
      return () => ipcRenderer.removeListener(IPC.WORKFLOW_REOPEN_NOTICE, handler);
    },
    onSpawnProgress: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, taskId: string, label: string | null) =>
        callback(taskId, label);
      ipcRenderer.on(IPC.TASK_SPAWN_PROGRESS, handler);
      return () => ipcRenderer.removeListener(IPC.TASK_SPAWN_PROGRESS, handler);
    },
    getSpawnProgress: () => ipcRenderer.invoke(IPC.TASK_GET_SPAWN_PROGRESS),
    onBulkDeleteProgress: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, progress: TaskBulkDeleteProgress) =>
        callback(progress);
      ipcRenderer.on(IPC.TASK_BULK_DELETE_PROGRESS, handler);
      return () => ipcRenderer.removeListener(IPC.TASK_BULK_DELETE_PROGRESS, handler);
    },
  },

  localArtifacts: {
    list: (taskId, projectId) => ipcRenderer.invoke(IPC.ARTIFACTS_LIST, taskId, projectId),
    urls: (taskId, artifactId, projectId) => ipcRenderer.invoke(IPC.ARTIFACTS_URLS, taskId, artifactId, projectId),
    deleteVersion: (taskId, artifactId, version, projectId) => ipcRenderer.invoke(IPC.ARTIFACTS_DELETE_VERSION, taskId, artifactId, version, projectId),
    deletePreviousVersions: (taskId, artifactId, version, projectId) => ipcRenderer.invoke(IPC.ARTIFACTS_DELETE_PREVIOUS_VERSIONS, taskId, artifactId, version, projectId),
    delete: (taskId, artifactId, projectId) => ipcRenderer.invoke(IPC.ARTIFACTS_DELETE, taskId, artifactId, projectId),
    newCanvas: (taskId, projectId) => ipcRenderer.invoke(IPC.ARTIFACTS_NEW_CANVAS, taskId, projectId),
    still: (taskId, artifactId, projectId, version) => ipcRenderer.invoke(IPC.ARTIFACTS_STILL, taskId, artifactId, projectId, version),
    copyPicture: (taskId, artifactId, projectId, version, board, crop) => ipcRenderer.invoke(IPC.ARTIFACTS_COPY_PICTURE, taskId, artifactId, projectId, version, board, crop),
    send: (taskId, input, projectId) => ipcRenderer.invoke(IPC.ARTIFACTS_SEND, taskId, input, projectId),
    warmAgent: (taskId, projectId) => ipcRenderer.invoke(IPC.ARTIFACTS_WARM_AGENT, taskId, projectId),
    publish: (taskId, artifactId, version, projectId) => ipcRenderer.invoke(IPC.ARTIFACTS_PUBLISH, taskId, artifactId, version, projectId),
    publishing: (taskId, projectId) => ipcRenderer.invoke(IPC.ARTIFACTS_PUBLISHING, taskId, projectId),
    showPublishButtons: (keys) => ipcRenderer.invoke(IPC.ARTIFACTS_SHOW_PUBLISH_BUTTONS, keys),
    onPublishEnded: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, ended: ArtifactPublishEndedEvent) => callback(ended);
      ipcRenderer.on(IPC.ARTIFACTS_PUBLISH_ENDED, handler);
      return () => ipcRenderer.removeListener(IPC.ARTIFACTS_PUBLISH_ENDED, handler);
    },
    onBuildEnded: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, ended: ArtifactBuildEndedEvent) => callback(ended);
      ipcRenderer.on(IPC.ARTIFACTS_BUILD_ENDED, handler);
      return () => ipcRenderer.removeListener(IPC.ARTIFACTS_BUILD_ENDED, handler);
    },
    importFile: (taskId, input, projectId) => ipcRenderer.invoke(IPC.ARTIFACTS_IMPORT_FILE, taskId, input, projectId),
    cancelImport: (importId, projectId) => ipcRenderer.invoke(IPC.ARTIFACTS_CANCEL_IMPORT, importId, projectId),
    onImportProgress: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, progress: ArtifactImportProgress) => callback(progress);
      ipcRenderer.on(IPC.ARTIFACTS_IMPORT_PROGRESS, handler);
      return () => ipcRenderer.removeListener(IPC.ARTIFACTS_IMPORT_PROGRESS, handler);
    },
    snapshotOriginal: (taskId, url, projectId) => ipcRenderer.invoke(IPC.ARTIFACTS_SNAPSHOT_ORIGINAL, taskId, url, projectId),
    retakeOriginal: (taskId, artifactId, projectId) => ipcRenderer.invoke(IPC.ARTIFACTS_RETAKE_ORIGINAL, taskId, artifactId, projectId),
    markLiveLinkGuest: (webContentsId) => ipcRenderer.invoke(IPC.ARTIFACTS_LIVE_LINK_GUEST, webContentsId),
    pickElement: (webContentsId, frameUrl, x, y, width, height) => ipcRenderer.invoke(IPC.ARTIFACTS_PICK_ELEMENT, webContentsId, frameUrl, x, y, width, height),
    openSettings: () => ipcRenderer.invoke(IPC.ARTIFACTS_OPEN_SETTINGS),
    onSettingsRequested: (callback) => {
      const handler = () => callback();
      ipcRenderer.on(IPC.ARTIFACTS_SETTINGS_REQUESTED, handler);
      return () => ipcRenderer.removeListener(IPC.ARTIFACTS_SETTINGS_REQUESTED, handler);
    },
    saveDesignGuide: (edit) => ipcRenderer.invoke(IPC.ARTIFACTS_SAVE_DESIGN_GUIDE, edit),
    onDesignGuideChanged: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, changed: DesignGuideChangedEvent) => callback(changed);
      ipcRenderer.on(IPC.ARTIFACTS_DESIGN_GUIDE_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC.ARTIFACTS_DESIGN_GUIDE_CHANGED, handler);
    },
    onLiveLinkEscape: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, webContentsId: number) => callback(webContentsId);
      ipcRenderer.on(IPC.ARTIFACTS_LIVE_LINK_ESCAPE, handler);
      return () => ipcRenderer.removeListener(IPC.ARTIFACTS_LIVE_LINK_ESCAPE, handler);
    },
    onChanged: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, changed: LocalArtifactsChangedEvent) => callback(changed);
      ipcRenderer.on(IPC.ARTIFACTS_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC.ARTIFACTS_CHANGED, handler);
    },
  },
  attachments: {
    list: (taskId: string) => ipcRenderer.invoke(IPC.ATTACHMENT_LIST, taskId),
    add: (input: { task_id: string; filename: string; data: string; media_type: string }) => ipcRenderer.invoke(IPC.ATTACHMENT_ADD, input),
    remove: (id: string) => ipcRenderer.invoke(IPC.ATTACHMENT_REMOVE, id),
    getDataUrl: (id: string) => ipcRenderer.invoke(IPC.ATTACHMENT_GET_DATA_URL, id),
    open: (id: string) => ipcRenderer.invoke(IPC.ATTACHMENT_OPEN, id),
  },

  swimlanes: {
    list: (projectId) => ipcRenderer.invoke(IPC.SWIMLANE_LIST, projectId ?? null),
    create: (input, projectId) => ipcRenderer.invoke(IPC.SWIMLANE_CREATE, input, projectId ?? null),
    update: (input, projectId) => ipcRenderer.invoke(IPC.SWIMLANE_UPDATE, input, projectId ?? null),
    delete: (id, projectId) => ipcRenderer.invoke(IPC.SWIMLANE_DELETE, id, projectId ?? null),
    reorder: (ids, projectId) => ipcRenderer.invoke(IPC.SWIMLANE_REORDER, ids, projectId ?? null),
    onUpdatedByAgent: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, swimlaneId: string, swimlaneName: string, projectId?: string) =>
        callback(swimlaneId, swimlaneName, projectId);
      ipcRenderer.on(IPC.SWIMLANE_UPDATED_BY_AGENT, handler);
      return () => ipcRenderer.removeListener(IPC.SWIMLANE_UPDATED_BY_AGENT, handler);
    },
  },

  automations: {
    list: (projectId) => ipcRenderer.invoke(IPC.AUTOMATION_LIST, projectId),
    // projectId is stamped at interaction time per project-scoped-ipc.md: this
    // mutates a column's rows, and a project switch between the click and the
    // handler would otherwise write them into the wrong project's database.
    replaceForColumn: (swimlaneId, rows, projectId) =>
      ipcRenderer.invoke(IPC.AUTOMATION_REPLACE_FOR_COLUMN, swimlaneId, rows, projectId),
    runsForTask: (taskId, projectId) => ipcRenderer.invoke(IPC.AUTOMATION_RUNS_FOR_TASK, taskId, projectId),
    // Mutating, so it carries the interaction-time projectId too: the toast
    // outlives a project switch, and Run again must not fire against the board
    // the user has since moved to.
    runAgain: (automationId, taskId, projectId) =>
      ipcRenderer.invoke(IPC.AUTOMATION_RUN_AGAIN, automationId, taskId, projectId),
    onRunFailed: (callback) => {
      const handler = (_: unknown, notice: AutomationRunFailure) => callback(notice);
      ipcRenderer.on(IPC.AUTOMATION_RUN_FAILED, handler);
      return () => ipcRenderer.removeListener(IPC.AUTOMATION_RUN_FAILED, handler);
    },
    onRunsInterrupted: (callback) => {
      const handler = (_: unknown, summary: AutomationInterruptedSummary) => callback(summary);
      ipcRenderer.on(IPC.AUTOMATION_RUNS_INTERRUPTED, handler);
      return () => ipcRenderer.removeListener(IPC.AUTOMATION_RUNS_INTERRUPTED, handler);
    },
  },

  sessions: {
    spawn: (input, projectId) => ipcRenderer.invoke(IPC.SESSION_SPAWN, input, projectId),
    kill: (id) => ipcRenderer.invoke(IPC.SESSION_KILL, id),
    suspend: (taskId, projectId) => ipcRenderer.invoke(IPC.SESSION_SUSPEND, taskId, projectId),
    resume: (taskId, resumePrompt?, projectId?) => ipcRenderer.invoke(IPC.SESSION_RESUME, taskId, resumePrompt, projectId),
    resumeOnOpen: (taskId, projectId) => ipcRenderer.invoke(IPC.SESSION_RESUME_ON_OPEN, taskId, projectId),
    reconcile: (taskId, projectId) => ipcRenderer.invoke(IPC.SESSION_RECONCILE, taskId, projectId),
    reset: (taskId, projectId) => ipcRenderer.invoke(IPC.SESSION_RESET, taskId, projectId),
    // Keystrokes, output, acks and the replay's answer ride this renderer's
    // own port to the pty host (pty-port-client.ts), never main.
    write: (id, data) => {
      ptyPortClient.write(id, data);
      return Promise.resolve();
    },
    resize: (id, cols, rows) => ipcRenderer.invoke(IPC.SESSION_RESIZE, id, cols, rows),
    resetTerminal: (id) => ipcRenderer.invoke(IPC.SESSION_RESET_TERMINAL, id),
    openHistoryView: (id) => ipcRenderer.invoke(IPC.SESSION_OPEN_HISTORY_VIEW, id),
    closeHistoryView: (id) => ipcRenderer.invoke(IPC.SESSION_CLOSE_HISTORY_VIEW, id),
    list: () => ipcRenderer.invoke(IPC.SESSION_LIST),
    resolveLinkPaths: (id, printedPaths) => ipcRenderer.invoke(IPC.SESSION_RESOLVE_LINK_PATHS, id, printedPaths),
    revealLinkPath: (id, printedPath) => ipcRenderer.invoke(IPC.SESSION_REVEAL_LINK_PATH, id, printedPath),
    copyFileToHost: (id, localPath) => ipcRenderer.invoke(IPC.SESSION_COPY_FILE_TO_HOST, id, localPath),
    getScrollback: (id) => ptyPortClient.getScrollback(id),
    getFirstOutput: () => ipcRenderer.invoke(IPC.SESSION_GET_FIRST_OUTPUT),
    getUsage: (projectId?) => ipcRenderer.invoke(IPC.SESSION_GET_USAGE, projectId),
    onData: (callback) => ptyPortClient.onData((sessionId, data) => callback(sessionId, data)),
    ackData: (id, bytes) => ptyPortClient.ack(id, bytes),
    onPtyResized: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, sessionId: string, cols: number, rows: number, origin: PtyResizeOrigin) => callback(sessionId, cols, rows, origin);
      ipcRenderer.on(IPC.SESSION_PTY_RESIZED, handler);
      return () => ipcRenderer.removeListener(IPC.SESSION_PTY_RESIZED, handler);
    },
    onFirstOutput: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, sessionId: string, projectId?: string) => callback(sessionId, projectId);
      ipcRenderer.on(IPC.SESSION_FIRST_OUTPUT, handler);
      return () => ipcRenderer.removeListener(IPC.SESSION_FIRST_OUTPUT, handler);
    },
    onExit: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, sessionId: string, exitCode: number, projectId?: string, intentional?: boolean) => callback(sessionId, exitCode, projectId, intentional);
      ipcRenderer.on(IPC.SESSION_EXIT, handler);
      return () => ipcRenderer.removeListener(IPC.SESSION_EXIT, handler);
    },
    onStatus: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, sessionId: string, session: Session, projectId?: string) => callback(sessionId, session, projectId);
      ipcRenderer.on(IPC.SESSION_STATUS, handler);
      return () => ipcRenderer.removeListener(IPC.SESSION_STATUS, handler);
    },
    onRemoved: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, sessionId: string, session: Session, projectId?: string) => callback(sessionId, session, projectId);
      ipcRenderer.on(IPC.SESSION_REMOVED, handler);
      return () => ipcRenderer.removeListener(IPC.SESSION_REMOVED, handler);
    },
    getQueueSnapshot: () => ipcRenderer.invoke(IPC.SESSION_QUEUE_SNAPSHOT),
    onQueueChanged: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, snapshot: QueueSnapshot) => callback(snapshot);
      ipcRenderer.on(IPC.SESSION_QUEUE_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC.SESSION_QUEUE_CHANGED, handler);
    },
    onUsage: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, sessionId: string, data: SessionUsage, projectId?: string) => callback(sessionId, data, projectId);
      ipcRenderer.on(IPC.SESSION_USAGE, handler);
      return () => ipcRenderer.removeListener(IPC.SESSION_USAGE, handler);
    },
    getActivity: (projectId?) => ipcRenderer.invoke(IPC.SESSION_GET_ACTIVITY, projectId),
    getActivityReason: (sessionId: string) => ipcRenderer.invoke(IPC.SESSION_GET_ACTIVITY_REASON, sessionId),
    getActivityReasons: (projectId?: string) => ipcRenderer.invoke(IPC.SESSION_GET_ACTIVITY_REASONS, projectId),
    getActivityStats: (sessionId: string) => ipcRenderer.invoke(IPC.SESSION_GET_ACTIVITY_STATS, sessionId),
    onActivity: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, sessionId: string, state: ActivityState, reason: ActivityReason, projectId?: string, taskId?: string) => callback(sessionId, state, reason, projectId, taskId);
      ipcRenderer.on(IPC.SESSION_ACTIVITY, handler);
      return () => ipcRenderer.removeListener(IPC.SESSION_ACTIVITY, handler);
    },
    getMessageTrails: () => ipcRenderer.invoke(IPC.SESSION_GET_MESSAGE_TRAILS),
    onMessageTrail: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, sessionId: string, entries: AssistantMessageTrailEntry[], projectId?: string) => callback(sessionId, entries, projectId);
      ipcRenderer.on(IPC.SESSION_MESSAGE_TRAIL, handler);
      return () => ipcRenderer.removeListener(IPC.SESSION_MESSAGE_TRAIL, handler);
    },
    getEvents: (sessionId) => ipcRenderer.invoke(IPC.SESSION_GET_EVENTS, sessionId),
    getEventsCache: (projectId?) => ipcRenderer.invoke(IPC.SESSION_GET_EVENTS_CACHE, projectId),
    onEvent: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, sessionId: string, event: SessionEvent, projectId?: string) => callback(sessionId, event, projectId);
      ipcRenderer.on(IPC.SESSION_EVENT, handler);
      return () => ipcRenderer.removeListener(IPC.SESSION_EVENT, handler);
    },
    onIdleTimeout: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, sessionId: string, taskId: string, timeoutMinutes: number, projectId?: string) => callback(sessionId, taskId, timeoutMinutes, projectId);
      ipcRenderer.on(IPC.SESSION_IDLE_TIMEOUT, handler);
      return () => ipcRenderer.removeListener(IPC.SESSION_IDLE_TIMEOUT, handler);
    },
    getSummary: (taskId: string) => ipcRenderer.invoke(IPC.SESSION_GET_SUMMARY, taskId),
    listSummaries: () => ipcRenderer.invoke(IPC.SESSION_LIST_SUMMARIES),
    getTaskReport: (projectId: string, taskId: string) => ipcRenderer.invoke(IPC.SESSION_GET_TASK_REPORT, projectId, taskId),
    getTaskRoute: (projectId: string, taskId: string) => ipcRenderer.invoke(IPC.SESSION_GET_TASK_ROUTE, projectId, taskId),
    getTaskLastMessage: (projectId: string, taskId: string) => ipcRenderer.invoke(IPC.SESSION_GET_TASK_LAST_MESSAGE, projectId, taskId),
    getToolBreakdown: (sessionId: string) => ipcRenderer.invoke(IPC.SESSION_GET_TOOL_BREAKDOWN, sessionId),
    getToolResultTokens: (sessionId: string) => ipcRenderer.invoke(IPC.SESSION_GET_TOOL_RESULT_TOKENS, sessionId),
    spawnTransient: (input) => ipcRenderer.invoke(IPC.SESSION_SPAWN_TRANSIENT, input),
    killTransient: (id, options) => ipcRenderer.invoke(IPC.SESSION_KILL_TRANSIENT, id, options),
    setTransientBranch: (sessionId: string, branch: string) => ipcRenderer.invoke(IPC.SESSION_SET_TRANSIENT_BRANCH, sessionId, branch),
    renameTransient: (sessionId: string, name: string | null) => ipcRenderer.invoke(IPC.SESSION_RENAME_TRANSIENT, sessionId, name),
    sendBoardPrompt: (sessionId: string, promptId: string) => ipcRenderer.invoke(IPC.SESSION_SEND_BOARD_PROMPT, sessionId, promptId),
    startShell: (projectId, owner) => ipcRenderer.invoke(IPC.SESSION_SHELL_START, projectId, owner),
    listCommandTerminalHistory: (projectId: string) => ipcRenderer.invoke(IPC.COMMAND_TERMINAL_HISTORY_LIST, projectId),
    waitForCommandTerminalRestore: (projectId: string) => ipcRenderer.invoke(IPC.COMMAND_TERMINAL_RESTORE_WAIT, projectId),
    renameCommandTerminalHistory: (projectId: string, agentSessionId: string, name: string | null) =>
      ipcRenderer.invoke(IPC.COMMAND_TERMINAL_HISTORY_RENAME, projectId, agentSessionId, name),
    removeCommandTerminalHistory: (projectId: string, agentSessionId: string) =>
      ipcRenderer.invoke(IPC.COMMAND_TERMINAL_HISTORY_REMOVE, projectId, agentSessionId),
    searchCommandTerminalHistory: (projectId: string, query: string) =>
      ipcRenderer.invoke(IPC.COMMAND_TERMINAL_HISTORY_SEARCH, projectId, query),
    onCommandTerminalHistoryChanged: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, projectId: string) => callback(projectId);
      ipcRenderer.on(IPC.COMMAND_TERMINAL_HISTORY_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC.COMMAND_TERMINAL_HISTORY_CHANGED, handler);
    },
    setFocused: (sessionIds: string[]) => ipcRenderer.invoke(IPC.SESSION_SET_FOCUSED, sessionIds),
    setMounted: (sessionIds: string[]) => ipcRenderer.invoke(IPC.SESSION_SET_MOUNTED, sessionIds),
    notifyUserInterrupt: (sessionId: string) => ipcRenderer.invoke(IPC.SESSION_NOTIFY_USER_INTERRUPT, sessionId),
    injectSettings: (input) => ipcRenderer.invoke(IPC.SESSION_INJECT_SETTINGS, input),
  },

  usage: {
    getDashboardStats: (scope: UsageStatsScope, period: UsageTimePeriod, drill?: UsageDayDrill | null, customWindow?: UsageCustomWindow | null) =>
      ipcRenderer.invoke(IPC.USAGE_GET_DASHBOARD_STATS, scope, period, drill ?? null, customWindow ?? null),
  },

  dictation: {
    start: (options) => ipcRenderer.invoke(IPC.TRANSCRIBE_START, options),
    stop: (dictationSessionId, expectedFrames) => ipcRenderer.invoke(IPC.TRANSCRIBE_STOP, dictationSessionId, expectedFrames),
    cancel: (dictationSessionId) => ipcRenderer.invoke(IPC.TRANSCRIBE_CANCEL, dictationSessionId),
    commit: (sessionId, text) => ipcRenderer.invoke(IPC.TRANSCRIBE_COMMIT, sessionId, text),
    submit: (sessionId, text, eraseCount) => ipcRenderer.invoke(IPC.TRANSCRIBE_SUBMIT, sessionId, text, eraseCount),
    getInfo: (config) => ipcRenderer.invoke(IPC.TRANSCRIBE_GET_INFO, config),
    onPartial: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, dictationSessionId: string, text: string) => callback(dictationSessionId, text);
      ipcRenderer.on(IPC.TRANSCRIBE_PARTIAL, handler);
      return () => ipcRenderer.removeListener(IPC.TRANSCRIBE_PARTIAL, handler);
    },
    onFinal: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, dictationSessionId: string, text: string) => callback(dictationSessionId, text);
      ipcRenderer.on(IPC.TRANSCRIBE_FINAL, handler);
      return () => ipcRenderer.removeListener(IPC.TRANSCRIBE_FINAL, handler);
    },
    sendAudioChunk: (chunk) => ipcRenderer.send(IPC.TRANSCRIBE_AUDIO_CHUNK, chunk),
    requestMic: () => ipcRenderer.invoke(IPC.TRANSCRIBE_REQUEST_MIC),
    onModelProgress: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, progress: DictationModelProgress) => callback(progress);
      ipcRenderer.on(IPC.TRANSCRIBE_MODEL_PROGRESS, handler);
      return () => ipcRenderer.removeListener(IPC.TRANSCRIBE_MODEL_PROGRESS, handler);
    },
    downloadModel: (config) => ipcRenderer.invoke(IPC.TRANSCRIBE_DOWNLOAD_MODEL, config),
    liveWrite: (sessionId, payload) => ipcRenderer.send(IPC.TRANSCRIBE_LIVE_WRITE, sessionId, payload),
    prewarm: (config) => ipcRenderer.send(IPC.TRANSCRIBE_PREWARM, config),
    holdTrace: (trace) => ipcRenderer.send(IPC.TRANSCRIBE_HOLD_TRACE, trace),
    onWindowBlur: (callback) => {
      const handler = () => callback();
      ipcRenderer.on(IPC.TRANSCRIBE_WINDOW_BLUR, handler);
      return () => ipcRenderer.removeListener(IPC.TRANSCRIBE_WINDOW_BLUR, handler);
    },
  },

  config: {
    get: (projectId) => ipcRenderer.invoke(IPC.CONFIG_GET, projectId ?? null),
    getGlobal: () => ipcRenderer.invoke(IPC.CONFIG_GET_GLOBAL),
    set: (config) => ipcRenderer.invoke(IPC.CONFIG_SET, config),
    setSync: (config) => { ipcRenderer.sendSync(IPC.CONFIG_SET_SYNC, config); },
    getProjectOverrides: () => ipcRenderer.invoke(IPC.CONFIG_GET_PROJECT),
    setProjectOverrides: (overrides) => ipcRenderer.invoke(IPC.CONFIG_SET_PROJECT, overrides),
    getProjectOverridesByPath: (projectPath) => ipcRenderer.invoke(IPC.CONFIG_GET_PROJECT_BY_PATH, projectPath),
    setProjectOverridesByPath: (projectPath, overrides) => ipcRenderer.invoke(IPC.CONFIG_SET_PROJECT_BY_PATH, projectPath, overrides),
    syncDefaultToProjects: (partial) => ipcRenderer.invoke(IPC.CONFIG_SYNC_DEFAULT_TO_PROJECTS, partial),
    onChanged: (callback) => {
      const handler = () => callback();
      ipcRenderer.on(IPC.CONFIG_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC.CONFIG_CHANGED, handler);
    },
    onWriteFailed: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, message: string) => callback(message);
      ipcRenderer.on(IPC.CONFIG_WRITE_FAILED, handler);
      return () => ipcRenderer.removeListener(IPC.CONFIG_WRITE_FAILED, handler);
    },
  },

  leftoverProcesses: {
    onReport: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, report: LeftoverProcessReport) => callback(report);
      ipcRenderer.on(IPC.LEFTOVER_PROCESSES_REPORT, handler);
      return () => ipcRenderer.removeListener(IPC.LEFTOVER_PROCESSES_REPORT, handler);
    },
    stop: (processId) => ipcRenderer.invoke(IPC.LEFTOVER_PROCESSES_STOP, processId),
    onStopSettled: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, settled: LeftoverStopSettled) => callback(settled);
      ipcRenderer.on(IPC.LEFTOVER_PROCESSES_STOP_SETTLED, handler);
      return () => ipcRenderer.removeListener(IPC.LEFTOVER_PROCESSES_STOP_SETTLED, handler);
    },
    check: (processIds) => ipcRenderer.invoke(IPC.LEFTOVER_PROCESSES_CHECK, processIds),
  },

  accounts: {
    list: () => ipcRenderer.invoke(IPC.ACCOUNTS_LIST),
    startLogin: (request) => ipcRenderer.invoke(IPC.ACCOUNTS_START_LOGIN, request),
    loginBacklog: (loginId) => ipcRenderer.invoke(IPC.ACCOUNTS_LOGIN_BACKLOG, loginId),
    loginInput: (loginId, data) => ipcRenderer.send(IPC.ACCOUNTS_LOGIN_INPUT, loginId, data),
    loginResize: (loginId, cols, rows) => ipcRenderer.send(IPC.ACCOUNTS_LOGIN_RESIZE, loginId, cols, rows),
    cancelLogin: (loginId) => ipcRenderer.invoke(IPC.ACCOUNTS_CANCEL_LOGIN, loginId),
    onLoginOutput: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, loginId: string, data: string) => callback(loginId, data);
      ipcRenderer.on(IPC.ACCOUNTS_LOGIN_OUTPUT, handler);
      return () => ipcRenderer.removeListener(IPC.ACCOUNTS_LOGIN_OUTPUT, handler);
    },
    onLoginEnded: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, ended: AgentAccountLoginEnded) => callback(ended);
      ipcRenderer.on(IPC.ACCOUNTS_LOGIN_ENDED, handler);
      return () => ipcRenderer.removeListener(IPC.ACCOUNTS_LOGIN_ENDED, handler);
    },
    addKeyFile: (agent) => ipcRenderer.invoke(IPC.ACCOUNTS_ADD_KEY_FILE, agent),
    remove: (accountId) => ipcRenderer.invoke(IPC.ACCOUNTS_REMOVE, accountId),
    reorder: (agent, orderedIds) => ipcRenderer.invoke(IPC.ACCOUNTS_REORDER, agent, orderedIds),
    switchTo: (accountId) => ipcRenderer.invoke(IPC.ACCOUNTS_SWITCH_TO, accountId),
    refreshUsage: () => ipcRenderer.invoke(IPC.ACCOUNTS_REFRESH_USAGE),
    checkPlan: (accountId) => ipcRenderer.invoke(IPC.ACCOUNTS_CHECK_PLAN, accountId),
    onChanged: (callback) => {
      const handler = () => callback();
      ipcRenderer.on(IPC.ACCOUNTS_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC.ACCOUNTS_CHANGED, handler);
    },
    onSwitched: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, switched: AgentAccountSwitched) => callback(switched);
      ipcRenderer.on(IPC.ACCOUNTS_SWITCHED, handler);
      return () => ipcRenderer.removeListener(IPC.ACCOUNTS_SWITCHED, handler);
    },
    onAllFull: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, allFull: AgentAccountsAllFull) => callback(allFull);
      ipcRenderer.on(IPC.ACCOUNTS_ALL_FULL, handler);
      return () => ipcRenderer.removeListener(IPC.ACCOUNTS_ALL_FULL, handler);
    },
    onFollowing: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, following: AgentAccountsFollowing) => callback(following);
      ipcRenderer.on(IPC.ACCOUNTS_FOLLOWING, handler);
      return () => ipcRenderer.removeListener(IPC.ACCOUNTS_FOLLOWING, handler);
    },
  },

  keybindings: {
    probeGlobal: (combos: string[]) => ipcRenderer.invoke(IPC.KEYBINDINGS_PROBE_GLOBAL, combos),
  },

  agent: {
    listCommands: (cwd?) => ipcRenderer.invoke(IPC.AGENT_LIST_COMMANDS, cwd),
    summarize: (input) => ipcRenderer.invoke(IPC.AGENT_SUMMARIZE, input),
  },

  agents: {
    list: (forceRefresh?: boolean, projectPath?: string) => ipcRenderer.invoke(IPC.AGENT_LIST, forceRefresh, projectPath),
    onListChanged: (callback) => {
      const handler = () => callback();
      ipcRenderer.on(IPC.AGENT_LIST_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC.AGENT_LIST_CHANGED, handler);
    },
    probeExecutionServer: (agentName: string) => ipcRenderer.invoke(IPC.AGENT_PROBE_EXECUTION_SERVER, agentName),
  },

  handoffs: {
    list: (taskId: string) => ipcRenderer.invoke(IPC.HANDOFF_LIST, taskId),
  },

  shell: {
    getAvailable: () => ipcRenderer.invoke(IPC.SHELL_GET_AVAILABLE),
    getDefault: () => ipcRenderer.invoke(IPC.SHELL_GET_DEFAULT),
    openPath: (dirPath: string) => ipcRenderer.invoke(IPC.SHELL_OPEN_PATH, dirPath),
    openExternal: (url: string) => ipcRenderer.invoke(IPC.SHELL_OPEN_EXTERNAL, url),
    showItemInFolder: (fullPath: string) => ipcRenderer.invoke(IPC.SHELL_SHOW_ITEM_IN_FOLDER, fullPath),
    exec: (command: string, cwd: string) => ipcRenderer.invoke(IPC.SHELL_EXEC, command, cwd),
  },

  font: {
    // Chromium's own font list, read in this window: no IPC and no process (local-fonts.ts).
    getAvailable: () => listLocalFonts(),
  },

  git: {
    detect: (forceRefresh?: boolean) => ipcRenderer.invoke(IPC.GIT_DETECT, forceRefresh),
    listBranches: (projectId) => ipcRenderer.invoke(IPC.GIT_LIST_BRANCHES, projectId ?? null),
    resolveRef: (ref, projectId, options) => ipcRenderer.invoke(IPC.GIT_RESOLVE_REF, ref, projectId ?? null, options ?? null),
    diffFiles: (input) => ipcRenderer.invoke(IPC.GIT_DIFF_FILES, input),
    fileContent: (input) => ipcRenderer.invoke(IPC.GIT_FILE_CONTENT, input),
    fileImage: (input) => ipcRenderer.invoke(IPC.GIT_FILE_IMAGE, input),
    subscribeDiff: (worktreePath) => ipcRenderer.send(IPC.GIT_DIFF_SUBSCRIBE, worktreePath),
    unsubscribeDiff: (worktreePath) => ipcRenderer.send(IPC.GIT_DIFF_UNSUBSCRIBE, worktreePath),
    checkPendingChanges: (input) => ipcRenderer.invoke(IPC.GIT_CHECK_PENDING_CHANGES, input),
    prefetchRemotes: (checkPath) => ipcRenderer.invoke(IPC.GIT_PREFETCH_REMOTES, checkPath),
    branchSummary: (input) => ipcRenderer.invoke(IPC.GIT_BRANCH_SUMMARY, input),
    workState: (input) => ipcRenderer.invoke(IPC.GIT_WORK_STATE, input),
    prSignInsMissing: (prUrls) => ipcRenderer.invoke(IPC.GIT_PR_SIGN_INS_MISSING, prUrls),
    worktreeHead: (input) => ipcRenderer.invoke(IPC.GIT_WORKTREE_HEAD, input),
    commitGraph: (input) => ipcRenderer.invoke(IPC.GIT_COMMIT_GRAPH, input),
    taskChanges: (input) => ipcRenderer.invoke(IPC.GIT_TASK_CHANGES, input),
    fileHistory: (input) => ipcRenderer.invoke(IPC.GIT_FILE_HISTORY, input),
    blame: (input) => ipcRenderer.invoke(IPC.GIT_BLAME, input),
    commit: (target, input, projectId) => ipcRenderer.invoke(IPC.GIT_COMMIT, target, input, projectId ?? null),
    push: (target, projectId) => ipcRenderer.invoke(IPC.GIT_PUSH, target, projectId ?? null),
    pullPullRequest: (target, projectId) => ipcRenderer.invoke(IPC.GIT_PULL_PULL_REQUEST, target, projectId ?? null),
    createPullRequest: (target, input, projectId) => ipcRenderer.invoke(IPC.GIT_CREATE_PULL_REQUEST, target, input, projectId ?? null),
    draftText: (target, input, projectId) => ipcRenderer.invoke(IPC.GIT_DRAFT_TEXT, target, input, projectId ?? null),
    stageFiles: (target, input, projectId) => ipcRenderer.invoke(IPC.GIT_STAGE_FILES, target, input, projectId ?? null),
    fileSnapshot: (target, path, projectId) => ipcRenderer.invoke(IPC.GIT_FILE_SNAPSHOT, target, path, projectId ?? null),
    discardFile: (target, input, projectId) => ipcRenderer.invoke(IPC.GIT_DISCARD_FILE, target, input, projectId ?? null),
    onDiffChanged: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, worktreePath: string) => callback(worktreePath);
      ipcRenderer.on(IPC.GIT_DIFF_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC.GIT_DIFF_CHANGED, handler);
    },
  },

  dialog: {
    selectFolder: (options) => ipcRenderer.invoke(IPC.DIALOG_SELECT_FOLDER, options),
    selectFile: (options) => ipcRenderer.invoke(IPC.DIALOG_SELECT_FILE, options),
  },

  notifications: {
    show: (input: NotificationInput) => ipcRenderer.send(IPC.NOTIFICATION_SHOW, input),
    onClicked: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, projectId: string, taskId: string) => callback(projectId, taskId);
      ipcRenderer.on(IPC.NOTIFICATION_CLICKED, handler);
      return () => ipcRenderer.removeListener(IPC.NOTIFICATION_CLICKED, handler);
    },
    pickSound: (eventKey) => ipcRenderer.invoke(IPC.NOTIFICATION_PICK_SOUND, eventKey),
    readSound: (eventKey) => ipcRenderer.invoke(IPC.NOTIFICATION_READ_SOUND, eventKey),
    onPlaySound: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, eventKey: NotificationEventKey) => callback(eventKey);
      ipcRenderer.on(IPC.NOTIFICATION_PLAY_SOUND, handler);
      return () => ipcRenderer.removeListener(IPC.NOTIFICATION_PLAY_SOUND, handler);
    },
  },

  window: {
    minimize: () => ipcRenderer.send(IPC.WINDOW_MINIMIZE),
    maximize: () => ipcRenderer.send(IPC.WINDOW_MAXIMIZE),
    close: () => ipcRenderer.send(IPC.WINDOW_CLOSE),
    flashFrame: (flash: boolean) => ipcRenderer.send(IPC.WINDOW_FLASH_FRAME, flash),
    isFocused: () => ipcRenderer.invoke(IPC.WINDOW_IS_FOCUSED),
    captureRegion: (rect: { x: number; y: number; width: number; height: number }) => ipcRenderer.invoke(IPC.WINDOW_CAPTURE_REGION, rect),
  },

  popOut: {
    open: <K extends PopOutKind>(kind: K, params: PopOutParamsByKind[K], seed?: unknown) =>
      ipcRenderer.invoke(IPC.POPOUT_OPEN, kind, params, seed),
    close: <K extends PopOutKind>(kind: K, params: PopOutParamsByKind[K]) =>
      ipcRenderer.invoke(IPC.POPOUT_CLOSE, kind, params),
    focus: <K extends PopOutKind>(kind: K, params: PopOutParamsByKind[K]) =>
      ipcRenderer.invoke(IPC.POPOUT_FOCUS, kind, params),
    onCommandTerminalReveal: (callback) => commandTerminalReveals.subscribe(callback),
    isOpen: <K extends PopOutKind>(kind: K, params: PopOutParamsByKind[K]) =>
      ipcRenderer.invoke(IPC.POPOUT_IS_OPEN, kind, params),
    listOpen: () => ipcRenderer.invoke(IPC.POPOUT_LIST_OPEN),
    onChanged: (callback: (openInstanceKeys: string[]) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, keys: string[]) => callback(keys);
      ipcRenderer.on(IPC.POPOUT_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC.POPOUT_CHANGED, handler);
    },
    getDescriptor: () => currentPopOutDescriptor,
    warmKind: warmPopOutKind,
    awaitAdoption: async () => {
      const adoption = await ipcRenderer.invoke(IPC.POPOUT_ADOPT) as PopOutAdoption | null;
      // Stored before the caller hears, so everything that asks who this
      // window is after the adoption gets the same answer.
      if (adoption) currentPopOutDescriptor = adoption.descriptor;
      return adoption;
    },
    setPrewarmDemand: (kind: PopOutKind, wanted: boolean) =>
      ipcRenderer.invoke(IPC.POPOUT_PREWARM, kind, wanted),
  },

  // Agent Monitor. Machine-global: no projectId is forwarded, because the snapshot
  // spans every registered project by design.
  monitor: {
    getSnapshot: () => ipcRenderer.invoke(IPC.MONITOR_GET_SNAPSHOT),
    subscribe: () => ipcRenderer.invoke(IPC.MONITOR_SUBSCRIBE),
    unsubscribe: () => ipcRenderer.invoke(IPC.MONITOR_UNSUBSCRIBE),
    revealTask: (projectId, taskId) => ipcRenderer.invoke(IPC.MONITOR_REVEAL_TASK, projectId, taskId),
    // Explicit projectId, unlike the rest of this group: this one read IS
    // project-scoped (it is the monitor asking about ONE row's own project).
    getTaskDetail: (projectId, taskId) =>
      ipcRenderer.invoke(IPC.MONITOR_GET_TASK_DETAIL, projectId, taskId),
    onChanged: (callback: (snapshot: MonitorSnapshot) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, snapshot: MonitorSnapshot) => callback(snapshot);
      ipcRenderer.on(IPC.MONITOR_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC.MONITOR_CHANGED, handler);
    },
    setPeekSubscribed: (subscribed: boolean, sessionIds?: string[]) =>
      ipcRenderer.invoke(IPC.MONITOR_SET_PEEK_SUBSCRIBED, subscribed, sessionIds),
    onPeek: (callback: (peeks: Record<string, string[]>) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, peeks: Record<string, string[]>) => callback(peeks);
      ipcRenderer.on(IPC.MONITOR_PEEK, handler);
      return () => ipcRenderer.removeListener(IPC.MONITOR_PEEK, handler);
    },
  },

  // Task-detail ownership. Machine-global arbitration of WHICH RENDERER hosts a
  // task's detail; mutates no task, so it is outside the project-scoped mutation set.
  taskDetailOwnership: {
    requestOpen: (projectId, taskId, host) =>
      ipcRenderer.invoke(IPC.DETAIL_REQUEST_OPEN, projectId, taskId, host),
    syncOwned: (host, entries) => ipcRenderer.send(IPC.DETAIL_SYNC_OWNED, host, entries),
    onOpenHere: (callback) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        projectId: string,
        taskId: string,
        host: TaskDetailHost,
      ) => callback(projectId, taskId, host);
      ipcRenderer.on(IPC.DETAIL_OPEN_HERE, handler);
      return () => ipcRenderer.removeListener(IPC.DETAIL_OPEN_HERE, handler);
    },
    onCloseHere: (callback) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        projectId: string,
        taskId: string,
        host: TaskDetailHost,
      ) => callback(projectId, taskId, host);
      ipcRenderer.on(IPC.DETAIL_CLOSE_HERE, handler);
      return () => ipcRenderer.removeListener(IPC.DETAIL_CLOSE_HERE, handler);
    },
    onRemoteOwnersChanged: (callback) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        owners: TaskDetailRemoteOwner[],
      ) => callback(owners);
      ipcRenderer.on(IPC.DETAIL_REMOTE_OWNERS, handler);
      return () => ipcRenderer.removeListener(IPC.DETAIL_REMOTE_OWNERS, handler);
    },
  },

  analytics: {
    trackRendererError: (message: string, context?: RendererErrorContext) =>
      ipcRenderer.send(IPC.TRACK_RENDERER_ERROR, message, context),
    trackFeatureUsed: (feature: string) =>
      ipcRenderer.send(IPC.TRACK_FEATURE_USED, feature),
    getClientId: () => ipcRenderer.invoke(IPC.ANALYTICS_GET_CLIENT_ID),
    // Appended to additionalArguments by main only when Sentry actually
    // initialized there (isErrorReportingActive), so the renderer-side
    // Sentry.init() follows main's single decision.
    errorReportingEnabled: process.argv.includes('--kangentic-error-reporting'),
  },

  app: {
    getVersion: () => ipcRenderer.invoke(IPC.APP_GET_VERSION),
    restart: () => ipcRenderer.invoke(IPC.APP_RESTART),
  },

  updater: {
    getStatus: () => ipcRenderer.invoke(IPC.UPDATE_GET_STATUS),
    checkForUpdate: (reason) => ipcRenderer.invoke(IPC.UPDATE_CHECK, reason ?? 'manual'),
    installUpdate: () => ipcRenderer.invoke(IPC.UPDATE_INSTALL),
    cancelInstall: () => ipcRenderer.invoke(IPC.UPDATE_CANCEL_INSTALL),
    getReleaseHistory: () => ipcRenderer.invoke(IPC.UPDATE_RELEASE_HISTORY),
    onStatus: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, status: UpdateStatus) => callback(status);
      ipcRenderer.on(IPC.UPDATE_STATUS, handler);
      return () => ipcRenderer.removeListener(IPC.UPDATE_STATUS, handler);
    },
  },

  gpuHealth: {
    readStatus: () => ipcRenderer.invoke(IPC.GPU_HEALTH_STATUS),
    setAccelerationAndRestart: (enabled: boolean) => ipcRenderer.invoke(IPC.GPU_HEALTH_SET_ACCELERATION, enabled),
  },

  crashNotice: {
    take: () => ipcRenderer.invoke(IPC.CRASH_NOTICE_TAKE),
    onReady: (callback) => {
      const handler = () => callback();
      ipcRenderer.on(IPC.CRASH_NOTICE_READY, handler);
      return () => ipcRenderer.removeListener(IPC.CRASH_NOTICE_READY, handler);
    },
  },

  language: {
    getBootLocale: () => bootLocale,
    getInfo: () => ipcRenderer.invoke(IPC.LANGUAGE_GET_INFO),
    setLanguageAndRestart: (locale: AppLocale) => ipcRenderer.invoke(IPC.LANGUAGE_SET_AND_RESTART, locale),
  },

  announcements: {
    getHistory: () => ipcRenderer.invoke(IPC.ANNOUNCEMENTS_GET_HISTORY),
    markRead: (announcementId: string) => ipcRenderer.invoke(IPC.ANNOUNCEMENTS_MARK_READ, announcementId),
    onChanged: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, payload: AnnouncementsChangedPayload) => callback(payload);
      ipcRenderer.on(IPC.ANNOUNCEMENTS_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC.ANNOUNCEMENTS_CHANGED, handler);
    },
  },

  mcpServer: {
    checkConnection: (options?: { explicit?: boolean }) => ipcRenderer.invoke(IPC.MCP_SERVER_CHECK_CONNECTION, options),
    onConnectionFailed: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, payload: McpConnectionFailure) => callback(payload);
      ipcRenderer.on(IPC.MCP_SERVER_CONNECTION_FAILED, handler);
      return () => ipcRenderer.removeListener(IPC.MCP_SERVER_CONNECTION_FAILED, handler);
    },
  },

  backlogAttachments: {
    list: (backlogTaskId: string) => ipcRenderer.invoke(IPC.BACKLOG_ATTACHMENT_LIST, backlogTaskId),
    add: (input: { backlog_task_id: string; filename: string; data: string; media_type: string }) => ipcRenderer.invoke(IPC.BACKLOG_ATTACHMENT_ADD, input),
    remove: (id: string) => ipcRenderer.invoke(IPC.BACKLOG_ATTACHMENT_REMOVE, id),
    getDataUrl: (id: string) => ipcRenderer.invoke(IPC.BACKLOG_ATTACHMENT_GET_DATA_URL, id),
    open: (id: string) => ipcRenderer.invoke(IPC.BACKLOG_ATTACHMENT_OPEN, id),
  },

  backlog: {
    list: () => ipcRenderer.invoke(IPC.BACKLOG_LIST),
    create: (input) => ipcRenderer.invoke(IPC.BACKLOG_CREATE, input),
    update: (input) => ipcRenderer.invoke(IPC.BACKLOG_UPDATE, input),
    delete: (id) => ipcRenderer.invoke(IPC.BACKLOG_DELETE, id),
    reorder: (ids, movedId) => ipcRenderer.invoke(IPC.BACKLOG_REORDER, ids, movedId),
    bulkDelete: (ids) => ipcRenderer.invoke(IPC.BACKLOG_BULK_DELETE, ids),
    promote: (input) => ipcRenderer.invoke(IPC.BACKLOG_PROMOTE, input),
    demote: (input, projectId) => ipcRenderer.invoke(IPC.BACKLOG_DEMOTE, input, projectId),
    renameLabel: (oldName, newName) => ipcRenderer.invoke(IPC.BACKLOG_RENAME_LABEL, oldName, newName),
    deleteLabel: (name) => ipcRenderer.invoke(IPC.BACKLOG_DELETE_LABEL, name),
    remapPriorities: (mapping) => ipcRenderer.invoke(IPC.BACKLOG_REMAP_PRIORITIES, mapping),
    onChangedByAgent: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, projectId?: string) => callback(projectId);
      ipcRenderer.on(IPC.BACKLOG_CHANGED_BY_AGENT, handler);
      return () => ipcRenderer.removeListener(IPC.BACKLOG_CHANGED_BY_AGENT, handler);
    },
    onLabelColorsChanged: (callback) => {
      const handler = () => callback();
      ipcRenderer.on(IPC.BACKLOG_LABEL_COLORS_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC.BACKLOG_LABEL_COLORS_CHANGED, handler);
    },
    importCheckCli: (source, repository) => ipcRenderer.invoke(IPC.BACKLOG_IMPORT_CHECK_CLI, source, repository),
    importGetCached: (input) => ipcRenderer.invoke(IPC.BACKLOG_IMPORT_GET_CACHED, input),
    importReconcile: (input) => ipcRenderer.invoke(IPC.BACKLOG_IMPORT_RECONCILE, input),
    importExecute: (input) => ipcRenderer.invoke(IPC.BACKLOG_IMPORT_EXECUTE, input),
    importSourcesList: () => ipcRenderer.invoke(IPC.BACKLOG_IMPORT_SOURCES_LIST),
    importSourcesAdd: (input) => ipcRenderer.invoke(IPC.BACKLOG_IMPORT_SOURCES_ADD, input),
    importSourcesUpdate: (input) => ipcRenderer.invoke(IPC.BACKLOG_IMPORT_SOURCES_UPDATE, input),
    importSourcesRemove: (id) => ipcRenderer.invoke(IPC.BACKLOG_IMPORT_SOURCES_REMOVE, id),
    jira: {
      authStatus: (target) => ipcRenderer.invoke(IPC.BOARDS_JIRA_AUTH_STATUS, target),
      detectSite: (siteOrUrl) => ipcRenderer.invoke(IPC.BOARDS_JIRA_DETECT_SITE, siteOrUrl),
      connect: (input) => ipcRenderer.invoke(IPC.BOARDS_JIRA_CONNECT, input),
      signIn: (input) => ipcRenderer.invoke(IPC.BOARDS_JIRA_SIGN_IN, input),
      reopenSignIn: () => ipcRenderer.invoke(IPC.BOARDS_JIRA_REOPEN_SIGN_IN),
      cancelSignIn: () => ipcRenderer.invoke(IPC.BOARDS_JIRA_CANCEL_SIGN_IN),
    },
    asana: {
      authStatus: () => ipcRenderer.invoke(IPC.BOARDS_ASANA_AUTH_STATUS),
      setPat: (input) => ipcRenderer.invoke(IPC.BOARDS_ASANA_SET_PAT, input),
      clearCredential: () => ipcRenderer.invoke(IPC.BOARDS_ASANA_CLEAR_CREDENTIAL),
    },
    linear: {
      authStatus: () => ipcRenderer.invoke(IPC.BOARDS_LINEAR_AUTH_STATUS),
      setApiKey: (input) => ipcRenderer.invoke(IPC.BOARDS_LINEAR_SET_API_KEY, input),
      signIn: () => ipcRenderer.invoke(IPC.BOARDS_LINEAR_SIGN_IN),
      reopenSignIn: () => ipcRenderer.invoke(IPC.BOARDS_LINEAR_REOPEN_SIGN_IN),
      cancelSignIn: () => ipcRenderer.invoke(IPC.BOARDS_LINEAR_CANCEL_SIGN_IN),
      listTeams: () => ipcRenderer.invoke(IPC.BOARDS_LINEAR_LIST_TEAMS),
    },
    trello: {
      authStatus: () => ipcRenderer.invoke(IPC.BOARDS_TRELLO_AUTH_STATUS),
      connect: (input) => ipcRenderer.invoke(IPC.BOARDS_TRELLO_CONNECT, input),
      openApproval: (input) => ipcRenderer.invoke(IPC.BOARDS_TRELLO_OPEN_APPROVAL, input),
      signIn: () => ipcRenderer.invoke(IPC.BOARDS_TRELLO_SIGN_IN),
      reopenSignIn: () => ipcRenderer.invoke(IPC.BOARDS_TRELLO_REOPEN_SIGN_IN),
      cancelSignIn: () => ipcRenderer.invoke(IPC.BOARDS_TRELLO_CANCEL_SIGN_IN),
      listBoards: () => ipcRenderer.invoke(IPC.BOARDS_TRELLO_LIST_BOARDS),
      clearCredential: () => ipcRenderer.invoke(IPC.BOARDS_TRELLO_CLEAR_CREDENTIAL),
    },
    gitlab: {
      authStatus: (target) => ipcRenderer.invoke(IPC.BOARDS_GITLAB_AUTH_STATUS, target),
      detectServer: (siteOrUrl) => ipcRenderer.invoke(IPC.BOARDS_GITLAB_DETECT_SERVER, siteOrUrl),
      connectToken: (input) => ipcRenderer.invoke(IPC.BOARDS_GITLAB_CONNECT_TOKEN, input),
      signIn: (site) => ipcRenderer.invoke(IPC.BOARDS_GITLAB_SIGN_IN, site),
      reopenSignIn: () => ipcRenderer.invoke(IPC.BOARDS_GITLAB_REOPEN_SIGN_IN),
      cancelSignIn: () => ipcRenderer.invoke(IPC.BOARDS_GITLAB_CANCEL_SIGN_IN),
    },
    bitbucket: {
      authStatus: (target) => ipcRenderer.invoke(IPC.BOARDS_BITBUCKET_AUTH_STATUS, target),
      detectServer: (siteOrUrl) => ipcRenderer.invoke(IPC.BOARDS_BITBUCKET_DETECT_SERVER, siteOrUrl),
      connectToken: (input) => ipcRenderer.invoke(IPC.BOARDS_BITBUCKET_CONNECT_TOKEN, input),
      signIn: () => ipcRenderer.invoke(IPC.BOARDS_BITBUCKET_SIGN_IN),
      reopenSignIn: () => ipcRenderer.invoke(IPC.BOARDS_BITBUCKET_REOPEN_SIGN_IN),
      cancelSignIn: () => ipcRenderer.invoke(IPC.BOARDS_BITBUCKET_CANCEL_SIGN_IN),
    },
  },

  // Workflows: every call names the workflow's home project explicitly.
  workflows: {
    list: (projectId) => ipcRenderer.invoke(IPC.WORKFLOW_LIST, projectId),
    listAll: () => ipcRenderer.invoke(IPC.WORKFLOW_LIST_ALL),
    listSupersessions: (projectId) => ipcRenderer.invoke(IPC.WORKFLOW_LIST_SUPERSESSIONS, projectId),
    get: (projectId, workflowId) => ipcRenderer.invoke(IPC.WORKFLOW_GET, projectId, workflowId),
    create: (projectId, sourceTaskId) => ipcRenderer.invoke(IPC.WORKFLOW_CREATE, projectId, sourceTaskId),
    rename: (projectId, workflowId, title) => ipcRenderer.invoke(IPC.WORKFLOW_RENAME, projectId, workflowId, title),
    setTaskPlanApproval: (projectId, workflowId, key, planApproval) =>
      ipcRenderer.invoke(IPC.WORKFLOW_SET_TASK_PLAN_APPROVAL, projectId, workflowId, key, planApproval),
    delete: (projectId, workflowId, options) => ipcRenderer.invoke(IPC.WORKFLOW_DELETE, projectId, workflowId, options),
    start: (projectId, workflowId, resetTaskIds) => ipcRenderer.invoke(IPC.WORKFLOW_START, projectId, workflowId, resetTaskIds),
    pause: (projectId, workflowId) => ipcRenderer.invoke(IPC.WORKFLOW_PAUSE, projectId, workflowId),
    resume: (projectId, workflowId) => ipcRenderer.invoke(IPC.WORKFLOW_RESUME, projectId, workflowId),
    addTask: (projectId, workflowId, input) => ipcRenderer.invoke(IPC.WORKFLOW_ADD_TASK, projectId, workflowId, input),
    updateTask: (projectId, workflowId, key, input) =>
      ipcRenderer.invoke(IPC.WORKFLOW_UPDATE_TASK, projectId, workflowId, key, input),
    removeTask: (projectId, workflowId, key) => ipcRenderer.invoke(IPC.WORKFLOW_REMOVE_TASK, projectId, workflowId, key),
    setLink: (projectId, workflowId, blockerKey, blockedKey, linked) =>
      ipcRenderer.invoke(IPC.WORKFLOW_SET_LINK, projectId, workflowId, blockerKey, blockedKey, linked),
    listJoinCandidates: (projectId, workflowId, boardProjectId) =>
      ipcRenderer.invoke(IPC.WORKFLOW_LIST_JOIN_CANDIDATES, projectId, workflowId, boardProjectId),
    addCardBlocker: (projectId, workflowId, blockedKey, cardProjectId, cardTaskId) =>
      ipcRenderer.invoke(IPC.WORKFLOW_ADD_CARD_BLOCKER, projectId, workflowId, blockedKey, cardProjectId, cardTaskId),
    setRoute: (projectId, workflowId, key, swimlaneIds) =>
      ipcRenderer.invoke(IPC.WORKFLOW_SET_ROUTE, projectId, workflowId, key, swimlaneIds),
    setWait: (projectId, workflowId, key, swimlaneIds) =>
      ipcRenderer.invoke(IPC.WORKFLOW_SET_WAIT, projectId, workflowId, key, swimlaneIds),
    setPositions: (projectId, workflowId, positions) =>
      ipcRenderer.invoke(IPC.WORKFLOW_SET_POSITIONS, projectId, workflowId, positions),
    agentOpen: (projectId, workflowId, cols, rows) => ipcRenderer.invoke(IPC.WORKFLOW_AGENT_OPEN, projectId, workflowId, cols, rows),
    agentResume: (projectId, workflowId, cols, rows) => ipcRenderer.invoke(IPC.WORKFLOW_AGENT_RESUME, projectId, workflowId, cols, rows),
    agentPause: (projectId, workflowId) => ipcRenderer.invoke(IPC.WORKFLOW_AGENT_PAUSE, projectId, workflowId),
    onChanged: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, changed: WorkflowChangedEvent) => callback(changed);
      ipcRenderer.on(IPC.WORKFLOW_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC.WORKFLOW_CHANGED, handler);
    },
  },

  mobile: {
    getStatus: () => ipcRenderer.invoke(IPC.MOBILE_GET_STATUS),
    startPairing: () => ipcRenderer.invoke(IPC.MOBILE_START_PAIRING),
    cancelPairing: () => ipcRenderer.invoke(IPC.MOBILE_CANCEL_PAIRING),
    listDevices: () => ipcRenderer.invoke(IPC.MOBILE_LIST_DEVICES),
    revokeDevice: (deviceId) => ipcRenderer.invoke(IPC.MOBILE_REVOKE_DEVICE, deviceId),
    renameDevice: (deviceId, displayName) => ipcRenderer.invoke(IPC.MOBILE_RENAME_DEVICE, deviceId, displayName),
    setDeviceCapabilities: (deviceId, capabilities) => ipcRenderer.invoke(IPC.MOBILE_SET_DEVICE_CAPABILITIES, deviceId, capabilities),
    testRelay: (relayUrl) => ipcRenderer.invoke(IPC.MOBILE_TEST_RELAY, relayUrl),
    onPairingSas: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, payload: MobilePairingSasPayload) => callback(payload);
      ipcRenderer.on(IPC.MOBILE_PAIRING_SAS, handler);
      return () => ipcRenderer.removeListener(IPC.MOBILE_PAIRING_SAS, handler);
    },
    onPairingConfirmed: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, payload: MobilePairingConfirmedPayload) => callback(payload);
      ipcRenderer.on(IPC.MOBILE_PAIRING_CONFIRMED, handler);
      return () => ipcRenderer.removeListener(IPC.MOBILE_PAIRING_CONFIRMED, handler);
    },
    onPairingEnded: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, payload: MobilePairingEndedPayload) => callback(payload);
      ipcRenderer.on(IPC.MOBILE_PAIRING_ENDED, handler);
      return () => ipcRenderer.removeListener(IPC.MOBILE_PAIRING_ENDED, handler);
    },
    onStateChanged: (callback) => {
      const handler = () => callback();
      ipcRenderer.on(IPC.MOBILE_STATE_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC.MOBILE_STATE_CHANGED, handler);
    },
    getTerminalStreams: () => ipcRenderer.invoke(IPC.MOBILE_GET_TERMINAL_STREAMS),
    onTerminalStreamsChanged: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, sessionIds: string[]) => callback(sessionIds);
      ipcRenderer.on(IPC.MOBILE_TERMINAL_STREAMS_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC.MOBILE_TERMINAL_STREAMS_CHANGED, handler);
    },
  },

  ssh: {
    detectClient: (options) => ipcRenderer.invoke(IPC.SSH_DETECT_CLIENT, options),
    listHosts: () => ipcRenderer.invoke(IPC.SSH_LIST_HOSTS),
    probeHostKey: (destination) => ipcRenderer.invoke(IPC.SSH_PROBE_HOST_KEY, destination),
    listConfigHosts: () => ipcRenderer.invoke(IPC.SSH_LIST_CONFIG_HOSTS),
    addHost: (input) => ipcRenderer.invoke(IPC.SSH_ADD_HOST, input),
    removeHost: (hostId) => ipcRenderer.invoke(IPC.SSH_REMOVE_HOST, hostId),
    clearHostData: (hostId) => ipcRenderer.invoke(IPC.SSH_CLEAR_HOST_DATA, hostId),
    updateHost: (hostId, input) => ipcRenderer.invoke(IPC.SSH_UPDATE_HOST, hostId, input),
    reconnectHost: (hostId) => ipcRenderer.invoke(IPC.SSH_RECONNECT_HOST, hostId),
    hostProgram: (hostId) => ipcRenderer.invoke(IPC.SSH_HOST_PROGRAM, hostId),
    checkKeyFile: (keyFilePath) => ipcRenderer.invoke(IPC.SSH_CHECK_KEY_FILE, keyFilePath),
    probeChangedKey: (hostId) => ipcRenderer.invoke(IPC.SSH_PROBE_CHANGED_KEY, hostId),
    trustNewKey: (hostId, shownFingerprint) => ipcRenderer.invoke(IPC.SSH_TRUST_NEW_KEY, hostId, shownFingerprint),
    probeRemoteFolder: (hostId, folderPath) => ipcRenderer.invoke(IPC.SSH_PROBE_REMOTE_FOLDER, hostId, folderPath),
    listDirectories: (hostId, directoryPath) => ipcRenderer.invoke(IPC.SSH_LIST_DIRECTORIES, hostId, directoryPath),
    onHostsChanged: (callback) => {
      const handler = () => callback();
      ipcRenderer.on(IPC.SSH_HOSTS_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC.SSH_HOSTS_CHANGED, handler);
    },
  },

  boardConfig: {
    exists: () => ipcRenderer.invoke(IPC.BOARD_CONFIG_EXISTS),
    export: () => ipcRenderer.invoke(IPC.BOARD_CONFIG_EXPORT),
    apply: (projectId: string) => ipcRenderer.invoke(IPC.BOARD_CONFIG_APPLY, projectId),
    onChanged: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, projectId: string) => callback(projectId);
      ipcRenderer.on(IPC.BOARD_CONFIG_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC.BOARD_CONFIG_CHANGED, handler);
    },
    onWarnings: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, projectId: string, warnings: string[]) => callback(projectId, warnings);
      ipcRenderer.on(IPC.BOARD_CONFIG_WARNINGS, handler);
      return () => ipcRenderer.removeListener(IPC.BOARD_CONFIG_WARNINGS, handler);
    },
    getLastWarnings: (projectId: string) => ipcRenderer.invoke(IPC.BOARD_CONFIG_GET_LAST_WARNINGS, projectId),
    onLocalApplied: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, projectId: string) => callback(projectId);
      ipcRenderer.on(IPC.BOARD_CONFIG_LOCAL_APPLIED, handler);
      return () => ipcRenderer.removeListener(IPC.BOARD_CONFIG_LOCAL_APPLIED, handler);
    },
    getBoardProfiles: (projectId) => ipcRenderer.invoke(IPC.BOARD_CONFIG_GET_BOARD_PROFILES, projectId ?? null),
    setBoardProfiles: (profiles, projectId) => ipcRenderer.invoke(IPC.BOARD_CONFIG_SET_BOARD_PROFILES, profiles, projectId ?? null),
    onBoardProfilesChanged: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, projectId: string) => callback(projectId);
      ipcRenderer.on(IPC.BOARD_CONFIG_BOARD_PROFILES_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC.BOARD_CONFIG_BOARD_PROFILES_CHANGED, handler);
    },
    getShortcuts: () => ipcRenderer.invoke(IPC.BOARD_CONFIG_GET_SHORTCUTS),
    setShortcuts: (actions, target) => ipcRenderer.invoke(IPC.BOARD_CONFIG_SET_SHORTCUTS, actions, target),
    getPrompts: (projectPath) => ipcRenderer.invoke(IPC.BOARD_CONFIG_GET_PROMPTS, projectPath),
    applyPromptChange: (projectPath, change) => ipcRenderer.invoke(IPC.BOARD_CONFIG_APPLY_PROMPT_CHANGE, projectPath, change),
    onPromptsChanged: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, projectPath: string) => callback(projectPath);
      ipcRenderer.on(IPC.BOARD_CONFIG_PROMPTS_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC.BOARD_CONFIG_PROMPTS_CHANGED, handler);
    },
    setDefaultBaseBranch: (branch: string) => ipcRenderer.invoke(IPC.BOARD_CONFIG_SET_DEFAULT_BASE_BRANCH, branch),
    setStopScript: (projectId: string, script: string | null) => ipcRenderer.invoke(IPC.BOARD_CONFIG_SET_STOP_SCRIPT, projectId, script),
  },

  clipboard: {
    readImage: () => ipcRenderer.invoke(IPC.CLIPBOARD_READ_IMAGE),
    saveImage: (pngBytes) => ipcRenderer.invoke(IPC.CLIPBOARD_SAVE_IMAGE, pngBytes),
    readSavedImage: (filePath) => ipcRenderer.invoke(IPC.CLIPBOARD_READ_SAVED_IMAGE, filePath),
    writeText: (text) => ipcRenderer.invoke(IPC.CLIPBOARD_WRITE_TEXT, text),
  },

  browser: {
    captureAndSend: (input) => ipcRenderer.invoke(IPC.BROWSER_CAPTURE_SEND, input),
    loadAnnotations: (taskId, projectId) => ipcRenderer.invoke(IPC.BROWSER_ANNOTATIONS_LOAD, taskId, projectId),
    saveAnnotations: (taskId, draft, projectId) => ipcRenderer.invoke(IPC.BROWSER_ANNOTATIONS_SAVE, taskId, draft, projectId),
    saveAnnotationCapture: (taskId, pngBase64, projectId) => ipcRenderer.invoke(IPC.BROWSER_ANNOTATIONS_SAVE_CAPTURE, taskId, pngBase64, projectId),
    discardAnnotations: (taskId, projectId) => ipcRenderer.invoke(IPC.BROWSER_ANNOTATIONS_DISCARD, taskId, projectId),
    getUrls: (taskId, projectId) => ipcRenderer.invoke(IPC.BROWSER_URL_GET, taskId, projectId),
    setTaskUrl: (taskId, url, projectId) => ipcRenderer.invoke(IPC.BROWSER_URL_SET_TASK, taskId, url, projectId),
    clearTaskUrl: (taskId, projectId) => ipcRenderer.invoke(IPC.BROWSER_URL_CLEAR_TASK, taskId, projectId),
    clearStorage: () => ipcRenderer.invoke(IPC.BROWSER_CLEAR_STORAGE),
    ensureJar: (taskId, projectId) => ipcRenderer.invoke(IPC.BROWSER_JAR_ENSURE, taskId, projectId),
    registerPane: (input) => ipcRenderer.invoke(IPC.BROWSER_PANE_REGISTER, input),
    unregisterPane: (webContentsId) => ipcRenderer.invoke(IPC.BROWSER_PANE_UNREGISTER, webContentsId),
    closePaneByUser: (webContentsId) => ipcRenderer.invoke(IPC.BROWSER_PANE_USER_CLOSE, webContentsId),
    setPaneVisibility: (webContentsId, visibility) =>
      ipcRenderer.invoke(IPC.BROWSER_PANE_VISIBILITY, webContentsId, visibility),
    onZoomChanged: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, factor: number, webContentsId: number) =>
        callback(factor, webContentsId);
      ipcRenderer.on(IPC.BROWSER_ZOOM_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC.BROWSER_ZOOM_CHANGED, handler);
    },
    onPaneOpenRequest: (callback) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        projectId: string,
        taskId: string,
        purpose: BrowserPaneOpenPurpose,
      ) => callback(projectId, taskId, purpose);
      ipcRenderer.on(IPC.BROWSER_PANE_OPEN_REQUEST, handler);
      return () => ipcRenderer.removeListener(IPC.BROWSER_PANE_OPEN_REQUEST, handler);
    },
    onPaneCloseRequest: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, projectId: string, taskIds: string[]) =>
        callback(projectId, taskIds);
      ipcRenderer.on(IPC.BROWSER_PANE_CLOSE_REQUEST, handler);
      return () => ipcRenderer.removeListener(IPC.BROWSER_PANE_CLOSE_REQUEST, handler);
    },
    navigatePopOut: (projectId, ownerKey, url) => ipcRenderer.invoke(IPC.BROWSER_POP_OUT_NAVIGATE, projectId, ownerKey, url),
    onNavigateRequest: (callback) => navigateRequests.subscribe(callback),
    onAgentInput: (callback) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        webContentsId: number,
        active: boolean,
        reason?: string | null,
      ) => {
        callback(webContentsId, active, reason ?? null);
        // Main sends no input to the guest until this arrives, so the focus guard
        // reads what the user holds before a click can move it. Every listener
        // runs in this same task, ahead of any focus move main causes next.
        if (active) ipcRenderer.send(IPC.BROWSER_AGENT_INPUT_ARMED, webContentsId);
      };
      ipcRenderer.on(IPC.BROWSER_AGENT_INPUT, handler);
      return () => ipcRenderer.removeListener(IPC.BROWSER_AGENT_INPUT, handler);
    },
    onViewportOverride: (callback) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        webContentsId: number,
        override: BrowserViewportOverride | null,
      ) => callback(webContentsId, override);
      ipcRenderer.on(IPC.BROWSER_VIEWPORT_OVERRIDE, handler);
      return () => ipcRenderer.removeListener(IPC.BROWSER_VIEWPORT_OVERRIDE, handler);
    },
    setPaneWidgetSize: (webContentsId, width, height) =>
      ipcRenderer.invoke(IPC.BROWSER_PANE_WIDGET_SIZE, webContentsId, width, height),
    getViewportOverride: (webContentsId) =>
      ipcRenderer.invoke(IPC.BROWSER_VIEWPORT_GET, webContentsId),
    clearViewportOverride: (webContentsId) =>
      ipcRenderer.invoke(IPC.BROWSER_VIEWPORT_CLEAR, webContentsId),
    onOffscreenSurfaces: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, surfaces: BrowserOffscreenSurface[]) => callback(surfaces);
      ipcRenderer.on(IPC.BROWSER_OFFSCREEN_SURFACES, handler);
      return () => ipcRenderer.removeListener(IPC.BROWSER_OFFSCREEN_SURFACES, handler);
    },
    getOffscreenSurfaces: () => ipcRenderer.invoke(IPC.BROWSER_OFFSCREEN_SURFACES_GET),
    onCrashedSurfaces: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, surfaces: Record<string, BrowserCrashKind>) => callback(surfaces);
      ipcRenderer.on(IPC.BROWSER_CRASHED_SURFACES, handler);
      return () => ipcRenderer.removeListener(IPC.BROWSER_CRASHED_SURFACES, handler);
    },
    getCrashedSurfaces: () => ipcRenderer.invoke(IPC.BROWSER_CRASHED_SURFACES_GET),
    closeOffscreenSurface: (taskId, projectId) =>
      ipcRenderer.invoke(IPC.BROWSER_OFFSCREEN_CLOSE, taskId, projectId),
    getCommandTerminalState: (projectId, slot) =>
      ipcRenderer.invoke(IPC.BROWSER_COMMAND_TERMINAL_STATE_GET, projectId, slot),
    setCommandTerminalState: (projectId, slot, state) =>
      ipcRenderer.invoke(IPC.BROWSER_COMMAND_TERMINAL_STATE_SET, projectId, slot, state),
    onDownloadDone: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, download: BrowserDownloadDone) =>
        callback(download);
      ipcRenderer.on(IPC.BROWSER_DOWNLOAD_DONE, handler);
      return () => ipcRenderer.removeListener(IPC.BROWSER_DOWNLOAD_DONE, handler);
    },
    onUserKeyDuringDrive: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, webContentsId: number, data: string) =>
        callback(webContentsId, data);
      ipcRenderer.on(IPC.BROWSER_USER_KEY_DURING_DRIVE, handler);
      return () => ipcRenderer.removeListener(IPC.BROWSER_USER_KEY_DURING_DRIVE, handler);
    },
    onPaneShortcut: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, webContentsId: number, actionId: GuestBrowserShortcut) =>
        callback(webContentsId, actionId);
      ipcRenderer.on(IPC.BROWSER_PANE_SHORTCUT, handler);
      return () => ipcRenderer.removeListener(IPC.BROWSER_PANE_SHORTCUT, handler);
    },
    onGuestMouseButton: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, payload: GuestMouseButtonEvent) =>
        callback(payload);
      ipcRenderer.on(IPC.BROWSER_GUEST_MOUSE_BUTTON, handler);
      return () => ipcRenderer.removeListener(IPC.BROWSER_GUEST_MOUSE_BUTTON, handler);
    },
  },

  search: {
    everything: (input) => ipcRenderer.invoke(IPC.SEARCH_EVERYTHING, input),
  },

  transcripts: {
    // Main relays the retrieval worker's JSON untouched (a long conversation
    // is several MB); it is parsed here, in the renderer's process.
    get: async (input) => {
      const reply: unknown = await ipcRenderer.invoke(IPC.TRANSCRIPT_GET, input);
      return typeof reply === 'string' ? JSON.parse(reply) : reply;
    },
    // A page and a located turn's page arrive as the worker's JSON too.
    page: async (input) => {
      const reply: unknown = await ipcRenderer.invoke(IPC.TRANSCRIPT_PAGE, input);
      return typeof reply === 'string' ? JSON.parse(reply) : reply;
    },
    locate: async (input) => {
      const reply: unknown = await ipcRenderer.invoke(IPC.TRANSCRIPT_LOCATE, input);
      return typeof reply === 'string' ? JSON.parse(reply) : reply;
    },
    timeline: (input) => ipcRenderer.invoke(IPC.TRANSCRIPT_TIMELINE, input),
    listSessions: (taskId, projectId) =>
      ipcRenderer.invoke(IPC.TRANSCRIPT_LIST_SESSIONS, taskId, projectId),
  },

  knowledgeGraph: {
    getStatus: () => ipcRenderer.invoke(IPC.KNOWLEDGE_GRAPH_STATUS),
    prewarm: (chat) => ipcRenderer.send(IPC.KNOWLEDGE_GRAPH_PREWARM, chat),
    endChat: (chatId) => ipcRenderer.send(IPC.KNOWLEDGE_GRAPH_END_CHAT, chatId),
    rebuildPlan: () => ipcRenderer.invoke(IPC.KNOWLEDGE_GRAPH_REBUILD_PLAN),
    rebuildIndex: () => ipcRenderer.invoke(IPC.KNOWLEDGE_GRAPH_REBUILD_INDEX),
    taskSummary: (projectId, taskId) => ipcRenderer.invoke(IPC.KNOWLEDGE_GRAPH_TASK_SUMMARY, projectId, taskId),
    graphSnapshot: (projectId, knownProjectionKey) => ipcRenderer.invoke(IPC.KNOWLEDGE_GRAPH_SNAPSHOT, projectId, knownProjectionKey),
    graphProjects: () => ipcRenderer.invoke(IPC.KNOWLEDGE_GRAPH_PROJECTS),
    refreshGraph: (projectId) => ipcRenderer.invoke(IPC.KNOWLEDGE_GRAPH_REFRESH, projectId),
    answerFromGraph: (
      question: string,
      projectId?: string | null,
      granularity?: string,
      requestId?: string,
      context?: KnowledgeGraphAnswerContext,
    ) => ipcRenderer.invoke(IPC.KNOWLEDGE_GRAPH_ANSWER, question, projectId, granularity, requestId, context),
    onGraphChanged: (callback: (projectId: string) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, projectId: string) => callback(projectId);
      ipcRenderer.on(IPC.KNOWLEDGE_GRAPH_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC.KNOWLEDGE_GRAPH_CHANGED, handler);
    },
    onGraphBuildProgress: (callback: (projectId: string, progress: KnowledgeGraphBuildProgress) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, projectId: string, progress: KnowledgeGraphBuildProgress) => callback(projectId, progress);
      ipcRenderer.on(IPC.KNOWLEDGE_GRAPH_BUILD_PROGRESS, handler);
      return () => ipcRenderer.removeListener(IPC.KNOWLEDGE_GRAPH_BUILD_PROGRESS, handler);
    },
    onAnswerStream: (callback: (event: KnowledgeGraphAnswerStreamPush) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, push: KnowledgeGraphAnswerStreamPush) => callback(push);
      ipcRenderer.on(IPC.KNOWLEDGE_GRAPH_ANSWER_STREAM, handler);
      return () => ipcRenderer.removeListener(IPC.KNOWLEDGE_GRAPH_ANSWER_STREAM, handler);
    },
  },

  platform: process.platform,
  arch: process.arch,

  webUtils: {
    getPathForFile: (file: File) => webUtils.getPathForFile(file),
  },
};

// Dev-only: expose the preview's ephemeral-project creator behind the same
// __KANGENTIC_DEV__ guard as the inspection hooks above, so production drops it.
if (__KANGENTIC_DEV__) {
  // `--kangentic-ephemeral` is appended to the renderer process argv (via the
  // BrowserWindow `additionalArguments`) ONLY in dev-preview mode, so this is
  // true for `/preview` and false for the regular `npm start` dogfood.
  const isEphemeralPreview = process.argv.includes('--kangentic-ephemeral');
  // The original task's label, `#<display_id> - <title>` (base64-encoded in the
  // BrowserWindow additionalArguments by main), so the title bar can identify which task
  // the preview clones belong to. Main reuses the identical string as the OS window
  // title, so the in-app pill and the taskbar thumbnail cannot drift. Null when not in
  // preview, or when main could not resolve it.
  const PREVIEW_TITLE_FLAG = '--kangentic-preview-task-title=';
  const previewTitleArg = process.argv.find((arg) => arg.startsWith(PREVIEW_TITLE_FLAG));
  const previewTaskTitle = previewTitleArg
    ? decodeBase64Utf8(previewTitleArg.slice(PREVIEW_TITLE_FLAG.length))
    : null;
  api.dev = {
    createEphemeralProject: () => ipcRenderer.invoke(IPC.DEV_CREATE_EPHEMERAL_PROJECT),
    seedGitChanges: (targetPaths: string[]) => ipcRenderer.invoke(IPC.DEV_SEED_GIT_CHANGES, targetPaths),
    seedLargeConversation: (count: number) => ipcRenderer.invoke(IPC.DEV_SEED_LARGE_CONVERSATION, count),
    seedUsageData: (days: number) => ipcRenderer.invoke(IPC.DEV_SEED_USAGE_DATA, days),
    seedArtifacts: (projectId: string, taskId: string) => ipcRenderer.invoke(IPC.DEV_SEED_ARTIFACTS, projectId, taskId),
    simulateLowMemory: (on: boolean) => ipcRenderer.invoke(IPC.DEV_SIMULATE_LOW_MEMORY, on),
    seedKnowledgeGraph: (options: { documentCount?: number; chunksPerDocument?: number; embeddingBacklog?: number }) =>
      ipcRenderer.invoke(IPC.DEV_SEED_KNOWLEDGE_GRAPH, options),
    seedKnowledgeGraphReal: (options: { documentLimit?: number; sourceProject?: string; embeddingBacklog?: number }) =>
      ipcRenderer.invoke(IPC.DEV_SEED_KNOWLEDGE_GRAPH_REAL, options),
    seedKnowledgeGraphDemo: (plan: DevSeedKnowledgeGraphDemoPlan) => ipcRenderer.invoke(IPC.DEV_SEED_KNOWLEDGE_GRAPH_DEMO, plan),
    isEphemeralPreview,
    previewTaskTitle,
  };
}

// A push callback's throw is an error of this isolated world, which the
// renderer's Sentry SDK cannot see (push-callback-guard.ts).
contextBridge.exposeInMainWorld('electronAPI', guardPushCallbacks(api, reportPushCallbackFailure));
