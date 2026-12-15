import { app, type BrowserWindow, ipcMain } from 'electron';
import { onReported } from '../analytics/ipc-handler-report';
import * as path from 'node:path';
import { readHostAssets } from '../remote/host-assets';
import { IPC } from '../../shared/ipc-channels';
import type { ProjectOpenByPathOverrides, RendererErrorContext, Session } from '../../shared/types';
import {
  trackEvent,
  sanitizeErrorMessage,
  getAnalyticsClientId,
  MAX_ANALYTICS_STRING_LENGTH,
} from '../analytics/analytics';
import { trackFeatureUsed, isKnownAnalyticsFeature } from '../analytics/usage';
import { ProjectRepository } from '../db/repositories/project-repository';
import { ProjectGroupRepository } from '../db/repositories/project-group-repository';
import { SessionManager } from '../pty/session-manager';
import { anyAgentWorking } from '../pty/agent-safe-point';
import { setImportScriptShellLookup } from '../boards';
import { UtilityPtyHostTransport } from '../pty/host/utility-pty-host-transport';
import { setSqliteBusyContextSource } from '../analytics/error-reporting';
import { setHostSchedulingGapSource } from '../pty/host/host-scheduling-gap';
import { buildSqliteBusyContext, SQLITE_BUSY_LOOKBACK_MS } from '../diagnostics/sqlite-busy-holders';
import { setHostMemoryCensusRequester } from '../diagnostics/host-memory-census';
import { requestHostMemoryCensus, requestPtyHostAppNapCheck } from '../pty/host/pty-host-client';
import { setPtyHostAppNapCheckRequester } from '../platform/app-nap-main';
import { PTY_HOST_STALL_AT_QUIT_FILE_NAME } from '../pty/host/pty-host-report';
import { setOffMainExecutor } from '../utility-process/off-main-exec';
import { resolveHookNode } from '../agent/shared/hook-node';
import { setOffMainPtySpawner } from '../utility-process/off-main-pty';
import { setOffMainCliSpawner } from '../utility-process/off-main-cli';
import { setIdentityTreeStop } from '../git/zombie-reaper';
import { spareWorktreePool } from '../git/spare-worktree';
import { PATHS } from '../config/paths';
import { noteAgentStarting, whenBootSettled } from '../boot-settle';
import { enableAgentProbeStore } from '../agent/shared/agent-probe-store';
import { ConfigManager } from '../config/config-manager';
import { BoardConfigManager } from '../config/board-config-manager';
import { setBoardPriorityLevelLookup } from '../config/board-config/priority-levels';
import { DiffWatcher } from '../git/diff-watcher';
import { GitDetector } from '../git/git-detector';
import { ShellResolver } from '../pty/spawn/shell-resolver';
import { TerminalSubmitScheduler } from '../transition-engine/terminal-submit-scheduler';
import { createPasteEngine } from '../pty/paste-engine';
import { TerminalSubmit } from '../pty/terminal-submit';
import { recordKangenticTyped, recordKangenticTypedFailed } from '../automations/turn-end/typed-message-ledger';
import {
  registerProjectHandlers,
  cleanupProject as cleanupProjectImpl,
  deleteProjectFromIndex as deleteProjectFromIndexImpl,
  pruneStaleWorktreeProjects as pruneStaleWorktreeProjectsImpl,
  openProjectByPath as openProjectByPathImpl,
  activateAllProjects as activateAllProjectsImpl,
  recoverSessionsAfterPtyHostLoss,
  recoverRemoteProjectsOnHost,
  recoverRemoteCommandTerminalsOnHost,
  getLastOpenedProject as getLastOpenedProjectImpl,
} from './handlers/projects';
import { registerTaskCrudHandlers } from './handlers/task-crud';
import { registerTaskArchiveHandlers } from './handlers/task-archive';
import { registerTaskMoveHandlers } from './handlers/task-move';
import { registerTaskBranchHandlers } from './handlers/task-branch';
import { registerTaskRuntimeOverrideHandlers } from './handlers/task-runtime-override';
import { registerSessionHandlers } from './handlers/sessions';
import { registerTurnEndAutomations } from '../automations/turn-end/turn-end-runner';
import { registerHeldMessageFlush } from '../held-messages/held-messages';
import { registerWorkflowEngine } from '../workflows/workflow-engine-host';
import { startWorkflowHangCheck } from '../workflows/workflow-hang-check';
import { isRunningWorkflowStepTask, workflowOfTask } from '../workflows/workflow-home';
import { isSessionInOwnCall } from './handlers/own-call-turn-wait';
import { registerWorkflowHandlers } from './handlers/workflows';
import { registerLeftoverProcessHandlers } from './handlers/leftover-processes';
import { registerLocalArtifactHandlers } from './handlers/local-artifacts';
import { startMetricsSnapshotTimer } from './handlers/metrics-snapshot-timer';
import { isCommandTerminalSlotStarting, registerTransientSessionHandlers } from './handlers/transient-sessions';
import { registerShellPaneHandlers } from './handlers/shell-pane';
import { isCommandTerminalSession } from '../../shared/sessions/session-owner';
import {
  claimCommandTerminalRestore,
  claimLostCommandTerminal,
  isRestorableAfterHostLoss,
  registerCommandTerminalRestoreHandlers,
  type LostCommandTerminal,
} from './handlers/command-terminal-restore';
import { registerTranscriptionHandlers } from './handlers/transcription';
import { TranscriptionService } from '../transcription/transcription-service';
import { registerBoardHandlers } from './handlers/board';
import { registerSystemHandlers, showDesktopNotification } from './handlers/system';
import { registerBacklogHandlers } from './handlers/backlog';
import { registerGitDiffHandlers } from './handlers/git-diff';
import { registerGitActionHandlers } from './handlers/git-actions';
import { registerBrowserHandlers } from './handlers/browser';
import { registerSearchHandlers } from './handlers/search';
import { registerTranscriptHandlers } from './handlers/transcripts';
import { registerMobileBridgeHandlers } from './handlers/mobile-bridge';
import { registerSshHostHandlers } from './handlers/ssh-hosts';
import { registerUsageStatsHandlers } from './handlers/usage-stats';
import { registerPopOutHandlers } from './handlers/pop-out';
import { registerMonitorHandlers } from './handlers/monitor';
import { registerProjectPausedTasksHandlers } from './handlers/project-paused-tasks';
import { registerMcpServerHandlers } from './handlers/mcp-server';
import { detailOwnerRegistry, registerTaskDetailOwnershipHandlers } from './handlers/task-detail-ownership';
import { isTaskLeftOpenInBackground } from '../task-detail/left-open-task-windows';
import { retrievalService } from '../retrieval/retrieval-service';
import { MobileBridgeService } from '../mobile-bridge/mobile-bridge-service';
import { BoardEventBus } from '../mobile-bridge/board-event-bus';
import { DesktopNotifier } from '../notifications/desktop-notifier';
import { AppBadge } from '../notifications/app-badge';
import { DesignAgentHold } from '../notifications/design-agent-hold';
import { createAppBadgeDisplay } from '../notifications/app-badge-display';
import { effectiveNotificationConfig } from '../../shared/notifications/notification-settings';
import { agentSessionCap } from '../../shared/agent/agent-session-cap';
import { ActivityIntervalRecorder } from '../activity-engine/activity-interval-recorder';
import { CommandTerminalNamer } from '../agent/shared/command-terminal-namer';
import { CommandTerminalLeftoverReaper } from './helpers/command-terminal-leftovers';
import { stopEndedCommandTerminalBackgroundSession } from './helpers/command-terminal-background-session';
import { CommandTerminalHistory } from './helpers/command-terminal-history';
import { endRemoteCommandTerminal, listRemoteCommandTerminals, settleFailedRemoteCommandTerminal, updateRemoteCommandTerminalConversation } from './helpers/remote-command-terminals';
import { CommandTerminalHistoryRepository } from '../db/repositories/command-terminal-history-repository';
import { agentRegistry } from '../agent/agent-registry';
import { registerAccountHandlers } from './handlers/accounts';
import { canResumeConversationById } from '../agent/shared/workflow-agent-capability';
import { mayReadPlaceUnattended, placeOfRecord } from '../agent/shared/cli-target';
import { broadcast } from '../pop-out/window-broadcast';
import { popOutWindowManager } from '../pop-out/pop-out-window-manager';
import { taskDetailPopOutKey } from '../../shared/pop-out/pop-out';
import { startPlanApprovalWriter } from '../plan-approval/plan-approval-writer';
import { reapTaskLeftovers } from './helpers/task-cleanup';
import { isShuttingDown } from '../shutdown-state';
import { resolveAutomationAgent } from '../automations/automation-agent';
import { automationAgentDeps } from './helpers/automation-agent-deps';
import { backgroundCallSink } from './helpers/background-call-sink';
import { handlerStepReporter } from './helpers/handler-step-report';
import { ActivityIntervalStore } from '../activity-engine/activity-interval-store';
import { getOpenProjectDb, getProjectDb } from '../db/database';
import { TaskMoveRepository } from '../db/repositories/task-move-repository';
import { createColumnCapacityGate } from '../transition-engine/column-capacity';
import { TranscriptRepository } from '../db/repositories/transcript-repository';
import { SessionRepository } from '../db/repositories/session-repository';
import { fillEarlierRunResultTokens } from './handlers/session-metrics';
import { getProjectRepos } from './helpers';
import { KANGENTIC_HOSTED_RELAY_URL, resolveRelayUrl } from '../../shared/mobile-bridge/relay';
import type { IpcContext } from './ipc-context';
import { createRemoteHosting } from '../remote/remote-hosting';
import { programUpdateSessionDeps } from './helpers/program-update-sessions';
import type { McpHttpServerHandle } from '../agent/mcp-http-server';

let context: IpcContext | null = null;

function requireContext(): IpcContext {
  if (!context) throw new Error('IPC not initialized -- call registerAllIpc first');
  return context;
}

/**
 * Returns the live IpcContext if it has been initialized, otherwise null.
 * Used by the in-process MCP HTTP server to look up the current project
 * context per request without throwing during the startup window.
 */
export function getOptionalIpcContext(): IpcContext | null {
  return context;
}

export function registerAllIpc(mainWindow: BrowserWindow, mcpServerHandle: McpHttpServerHandle | null = null): void {
  // Idempotent: on macOS, activate → createWindow() may call this again.
  // Just update the window reference and return. ipcMain.handle calls
  // must NOT run twice (throws "Attempted to register a second handler").
  if (context) {
    context.mainWindow = mainWindow;
    if (mcpServerHandle) context.mcpServerHandle = mcpServerHandle;
    return;
  }

  // Eagerly create SessionManager + PasteEngine + TerminalSubmit +
  // TerminalSubmitScheduler (lightweight, needed early). TerminalSubmit is
  // the unified byte-pushing engine (submitContent + submitKeystrokes);
  // TerminalSubmitScheduler layers task-keyed scheduling (cancel,
  // fresh-spawn wait, drag-burst coalesce) on top. pasteEngine remains for
  // now until Step 4 of the migration deletes it.
  // Every PTY runs in the `kangentic-pty-host` utility process, so terminal
  // output never crosses this process's event loop. Forked now, ahead of the
  // first spawn.
  const ptyHostTransport = new UtilityPtyHostTransport({
    projectsDir: PATHS.projectsDir,
    stallAtQuitFilePath: path.join(PATHS.configDir, PTY_HOST_STALL_AT_QUIT_FILE_NAME),
    // Read only when a heartbeat stalls, long after the session manager below exists. This
    // reference is why that one's type is written out: inferred, it would depend on itself.
    agentWorking: () => anyAgentWorking(sessionManager),
  });
  const sessionManager: SessionManager = new SessionManager({ ptyHostTransport });
  setImportScriptShellLookup(() => sessionManager.getShell());
  ptyHostTransport.start();
  // A `SQLITE_BUSY` report names who else may have held the lock: the
  // retrieval worker's longest recent write hold, and whether the pty host's
  // own watchdog saw its loop held (Sentry DESKTOP-5V).
  setSqliteBusyContextSource(() => buildSqliteBusyContext(ptyHostTransport.hostHeldWithin(SQLITE_BUSY_LOOKBACK_MS)));
  // The low-memory census (Sentry DESKTOP-5C/5P) goes to the host over this
  // transport: the session manager's client is its own, and a second client
  // on the transport would take its events.
  setHostMemoryCensusRequester((request, timeoutMs) => requestHostMemoryCensus(ptyHostTransport, request, timeoutMs));
  // macOS: main's App Nap self-check asks the host to begin and end one of its own.
  setPtyHostAppNapCheckRequester((timeoutMs) => requestPtyHostAppNapCheck(ptyHostTransport, timeoutMs));
  // A usage or sign-in read's CLI runs in the host: one that times out while the
  // host's watchdog says the OS did not run it is counted, not reported (DESKTOP-4E).
  setHostSchedulingGapSource({
    mark: () => ptyHostTransport.notScheduledMark(),
    since: (mark) => ptyHostTransport.notScheduledSince(mark),
  });
  // What each agent CLI answered on an earlier launch, so listing the agents
  // starts no CLI nobody is using (agent-probe-store.ts). Main is the only
  // process that turns it on.
  enableAgentProbeStore(path.join(PATHS.configDir, 'agent-probe-cache.json'));
  // The launch's settle signal counts an agent as starting when its session
  // first runs and again when it first draws, so the quiet period ends after
  // the last resumed agent is up. Both listeners go once the launch settles.
  const startedSessions = new Set<string>();
  const onSessionChanged = (sessionId: string, session: Session): void => {
    if (session.status !== 'running' || startedSessions.has(sessionId)) return;
    startedSessions.add(sessionId);
    noteAgentStarting();
  };
  const onFirstOutput = (): void => noteAgentStarting();
  sessionManager.on('session-changed', onSessionChanged);
  sessionManager.on('first-output', onFirstOutput);
  void whenBootSettled().then(() => {
    sessionManager.off('session-changed', onSessionChanged);
    sessionManager.off('first-output', onFirstOutput);
    startedSessions.clear();
  });
  // SSH hosts (#913): the host table, the service that connects them, and the resolver both spawn
  // chokepoints ask. The projects are read through the context, which exists by the first spawn.
  const remoteHosting = createRemoteHosting({
    sessionManager,
    projects: () => requireContext().projectRepo,
    // The host program this build carries: packaged beside the app, or built by `npm run build:host`.
    hostAsset: () => {
      const directory = app.isPackaged ? path.join(process.resourcesPath, 'host') : path.join(app.getAppPath(), 'dist', 'host');
      // An entry with a download address instead of a file is fetched into configDir on first use.
      const found = readHostAssets(directory, app.getVersion(), { cacheDirectory: path.join(PATHS.configDir, 'host-assets') });
      if (found.problem) console.warn(`[remote] ${found.problem}`);
      return found.assets;
    },
    onHostsChanged: () => {
      const mainWindow = requireContext().mainWindow;
      if (!mainWindow.isDestroyed()) mainWindow.webContents.send(IPC.SSH_HOSTS_CHANGED);
    },
    // A project opened before its host connected kept its paused tasks resumable; resume them now.
    // It catches and reports its own failure (remote_projects), so it never rejects.
    onHostFirstConnected: (hostId) => recoverRemoteProjectsOnHost(requireContext(), hostId),
    onHostReconnected: (hostId) => recoverRemoteCommandTerminalsOnHost(requireContext(), hostId),
    // After an update of the app, a host's older program is replaced once its agents are between turns.
    programUpdateSessions: programUpdateSessionDeps(requireContext),
  });
  // After startup, not before the window: a host that is down must never delay it.
  setImmediate(() => void remoteHosting.connectAll().catch((error: unknown) => {
    // A host that is down is a state connectAll records and never a rejection, so this is
    // the pass itself failing: no SSH host connects, and every remote project stays paused.
    handlerStepReporter.report(error, { tags: { area: 'ssh_connect', step: 'connect_all' } });
    console.warn('[remote] connecting the hosts failed:', error);
  }));
  // One-shot child processes (version probes, help-text reads, gh and git
  // checks) run in the pty host too: on Windows each spawn's CreateProcess is
  // synchronous on the calling thread.
  setOffMainExecutor((request, timeoutMs) => sessionManager.execInPtyHost(request, timeoutMs));
  // And the probes' short-lived PTYs, so main never runs node-pty at all.
  setOffMainPtySpawner((file, args, options) => sessionManager.spawnRawInPtyHost(file, args, options));
  // And the agent CLIs' headless runs (Ask, task summaries, auto-name), which
  // a summary backfill starts dozens of times a minute.
  setOffMainCliSpawner((command, args, options) => sessionManager.spawnCliInPtyHost(command, args, options));
  // And the worktree-removal reap's kills on Windows, by the creation time its
  // scan read, so a pid that changed hands since is never killed.
  setIdentityTreeStop((target) => sessionManager.stopProcessByCreationTime(target.pid, target.startedAtMs));
  // Put the node a login shell finds on PATH for the hooks, now that its shell can
  // start off main. Not awaited: a spawn of a node-hook adapter waits for it, bounded.
  void resolveHookNode();
  // Raw terminal transcripts, each written to its session's own project. The
  // pty host writes them from a thread of its own; this sink is what the host
  // core uses if it ever falls back to running in this process. A project
  // whose database is not open (a deleted one) drops the flush rather than
  // creating the file again. Sending each 64 KB piece from main to another
  // process instead was measured under a heavy terminal and cost main 13 times
  // the major-GC time (48 collections against 8 in 15 s) for the structured clones.
  const transcriptRepositories = new WeakMap<object, TranscriptRepository>();
  sessionManager.enableTranscripts((projectId) => {
    const db = getOpenProjectDb(projectId);
    if (!db) return null;
    let repository = transcriptRepositories.get(db);
    if (!repository) {
      repository = new TranscriptRepository(db);
      transcriptRepositories.set(db, repository);
    }
    return repository;
  });
  // A resumed session is a new record, so its tool-call count and per-tool
  // table come partly from the track's earlier records. A project whose
  // database is not open contributes nothing rather than being opened again.
  sessionManager.setEarlierRunsSource({
    readToolTotals: (session) => {
      const db = getOpenProjectDb(session.projectId);
      if (!db) return { toolCallCount: 0, toolBreakdown: [] };
      return new SessionRepository(db).getEarlierRunToolTotals(session.taskId, session.isolatedSwimlaneId ?? null, session.id);
    },
    fillMissingResultTokens: async (session) => {
      const db = getOpenProjectDb(session.projectId);
      if (!db) return false;
      return fillEarlierRunResultTokens(sessionManager, new SessionRepository(db), session.id, { queued: true });
    },
  });
  // A column's agent limit, read fresh from the task's own project on every
  // pass. `getOpenProjectDb` so a deleted project is never opened again; the
  // gate admits a project it cannot read, so nothing strands.
  sessionManager.setQueueGate(createColumnCapacityGate({
    listCappedTasks: (projectId) => {
      const db = getOpenProjectDb(projectId);
      return db ? new TaskMoveRepository(db).listCappedColumnTasks() : null;
    },
    listHolders: () => sessionManager.listColumnHolders(),
  }));
  const pasteEngine = createPasteEngine(sessionManager);
  // Every text Kangentic types into a session is recorded, so a Text match on
  // the user's message never reads Kangentic's own words as theirs (#1078). A
  // text that never went in is reported too, so the design guide's record of a
  // column's message is taken back (#1448).
  const terminalSubmit = new TerminalSubmit(
    sessionManager,
    pasteEngine,
    (sessionId, text) => recordKangenticTyped(sessionManager, sessionId, text),
    (sessionId, text) => recordKangenticTypedFailed(sessionManager, sessionId, text),
  );
  const terminalSubmitScheduler = new TerminalSubmitScheduler(sessionManager, terminalSubmit);
  const transcriptionService = new TranscriptionService();
  const boardConfigManager = new BoardConfigManager({
    ephemeral: process.argv.includes('--ephemeral'),
  });
  boardConfigManager.setOnConfigApplied(() => sessionManager.drainQueue());
  const diffWatcher = new DiffWatcher();
  // Placeholder config -- reconciled to the real effective config right
  // after `context` (and its configManager getter) is constructed below,
  // since MobileBridgeService's constructor needs a config synchronously
  // but configManager itself is only available once `context` exists.
  const mobileBridgeService = new MobileBridgeService({ enabled: false, relayUrl: KANGENTIC_HOSTED_RELAY_URL });
  const boardEvents = new BoardEventBus();
  // Owns the desktop idle/crash notification decision (cooldown, focus gate,
  // active-project gate, title assembly). Every option closure goes through
  // requireContext() rather than capturing `context` directly: this notifier
  // is constructed before `context` is assigned below, and its callbacks only
  // ever run later (in response to a SessionManager event), by which point
  // `context` is set.
  const notificationConfigNow = () => effectiveNotificationConfig(requireContext().configManager.load().notifications);
  const desktopNotifier = new DesktopNotifier({
    sessionManager,
    designAgentHold: new DesignAgentHold(sessionManager),
    getNotificationConfig: notificationConfigNow,
    getActiveProjectId: () => requireContext().currentProjectId ?? undefined,
    isWindowFocused: () => {
      const mainWindow = requireContext().mainWindow;
      return !mainWindow.isDestroyed() && mainWindow.isFocused();
    },
    flashFrame: () => {
      const mainWindow = requireContext().mainWindow;
      if (!mainWindow.isDestroyed()) mainWindow.flashFrame(true);
    },
    resolveTaskTitle: (projectId, taskId) => {
      try {
        return getProjectRepos(requireContext(), projectId).tasks.getById(taskId)?.title;
      } catch (error) {
        // The desktop notification goes out without the task's title. A database that will
        // not open was marked by the open-failure notifier, so this adds a query that failed.
        handlerStepReporter.report(error, { tags: { area: 'system', step: 'notification_task_title' } });
        return undefined;
      }
    },
    resolveProjectName: (projectId) => requireContext().projectRepo.getById(projectId)?.name,
    // The workflow row lives in its HOME project's database
    // (`Task.workflow_project_id`), which is not always the task's own.
    resolveWorkflowTitle: (projectId, taskId) => {
      try {
        const task = getProjectRepos(requireContext(), projectId).tasks.getById(taskId);
        if (!task) return undefined;
        return workflowOfTask(task, projectId)?.title;
      } catch (error) {
        // The desktop notification goes out without the workflow's title, as above.
        handlerStepReporter.report(error, { tags: { area: 'system', step: 'notification_workflow_title' } });
        return undefined;
      }
    },
    isWorkflowStepTask: (projectId, taskId) => isRunningWorkflowStepTask(projectId, taskId),
    isSessionInOwnCall,
    showNotification: (input) => showDesktopNotification(requireContext(), input),
  });
  const appBadge = new AppBadge({
    sessionManager,
    getNotificationConfig: notificationConfigNow,
    isSessionInOwnCall,
    isWorkflowStepTask: (projectId, taskId) => isRunningWorkflowStepTask(projectId, taskId),
    show: createAppBadgeDisplay(() => requireContext().mainWindow).show,
  });

  // Lazy-initialize heavy objects on first access
  let projectRepo: ProjectRepository | null = null;
  let projectGroupRepo: ProjectGroupRepository | null = null;
  let configManager: ConfigManager | null = null;
  let gitDetector: GitDetector | null = null;
  let shellResolver: ShellResolver | null = null;

  context = {
    mainWindow,
    get projectRepo() {
      if (!projectRepo) projectRepo = new ProjectRepository();
      return projectRepo;
    },
    get projectGroupRepo() {
      if (!projectGroupRepo) projectGroupRepo = new ProjectGroupRepository();
      return projectGroupRepo;
    },
    sessionManager,
    boardConfigManager,
    diffWatcher,
    get configManager() {
      if (!configManager) configManager = new ConfigManager();
      return configManager;
    },
    get gitDetector() {
      if (!gitDetector) gitDetector = new GitDetector();
      return gitDetector;
    },
    get shellResolver() {
      if (!shellResolver) shellResolver = new ShellResolver();
      return shellResolver;
    },
    terminalSubmitScheduler,
    terminalSubmit,
    transcriptionService,
    currentProjectId: null,
    currentProjectPath: null,
    recoveredProjects: new Set<string>(),
    snapshottedProjects: new Set<string>(),
    mcpServerHandle,
    mobileBridgeService,
    boardEvents,
    desktopNotifier,
    appBadge,
    spareWorktrees: spareWorktreePool,
    remoteHosting,
  };

  // The bridge needs IpcContext (SessionManager, repos, DiffService,
  // commandHandlers) to register its capability-verb handlers - it cannot
  // receive it at construction time above since IpcContext does not exist
  // yet at that point. attachContext() must run before reconcile() so the
  // first reconcile's syncSessions() has handlers to route into.
  mobileBridgeService.attachContext(context);
  desktopNotifier.start();
  appBadge.start();

  // Durable activity-disposition-interval ledger (see
  // activity-interval-recorder.ts and the session_activity_intervals
  // migration comment for why this exists: the engine's own state is
  // in-memory only, and events.jsonl is neither a faithful nor a
  // reliably-retained record of committed transitions). getProjectDb caches
  // connections per project, so resolving a fresh store on every event is
  // cheap - it never opens a new connection.
  const activityIntervalRecorder = new ActivityIntervalRecorder({
    sessionManager,
    getStore: (projectId) => new ActivityIntervalStore(getProjectDb(projectId)),
  });
  activityIntervalRecorder.start();

  // The kangentic.json reader and writer name a Condition's Priority line by
  // the project's priority levels, which live in its config (#872).
  setBoardPriorityLevelLookup((projectId) => {
    const lookupContext = requireContext();
    const projectPath = lookupContext.projectRepo.getById(projectId)?.path;
    if (!projectPath) return null;
    return lookupContext.configManager.getEffectiveConfig(projectPath).backlog?.priorities ?? null;
  });

  // Command Terminals are named here, from the first prompt, so a terminal a
  // phone started (or one in a project not open on the desktop) gets a name.
  // The Automation agent names them, as it names tasks.
  const commandTerminalNamer = new CommandTerminalNamer({
    sessionManager,
    resolveNamingAgent: (projectId) => {
      const context = requireContext();
      const projectPath = projectId ? context.projectRepo.getById(projectId)?.path ?? null : null;
      return resolveAutomationAgent(automationAgentDeps(context, projectPath), 'naming');
    },
    readRateLimit: () => requireContext().configManager.load().autoNameRateLimitPerHour ?? 60,
    recordCall: (projectId, call) => backgroundCallSink(requireContext())(projectId, call),
  });
  commandTerminalNamer.start();

  // What a Command Terminal's agent detached is reaped (and reported) once the
  // terminal ends and any agent still exiting has finished. A conversation it
  // moved into the agent CLI's own background session is stopped first.
  const commandTerminalLeftovers = new CommandTerminalLeftoverReaper({
    sessionManager,
    // No worktree is removed after a Command Terminal's reap, so its verdict goes nowhere.
    // Whether it finished does: nothing else ever reaps a Command Terminal's tag.
    reap: async (projectPath, task, wslDistros, reportHold) => {
      let incomplete = false;
      await reapTaskLeftovers(requireContext(), projectPath, [task], {
        wslDistros,
        skipStopScript: true,
        caller: 'command_terminal',
        reportHold,
        onIncomplete: () => { incomplete = true; },
      });
      return incomplete ? 'failed' : 'done';
    },
    // A restored or re-homed terminal keeps its id (task #1200), and a start still in flight counts,
    // its slot's reservation included: a start holds the slot before its spawn registers anything.
    tagIsLive: (session) => sessionManager.hasLiveOrStartingSession(session.taskId)
      || Boolean(session.commandTerminalSlot && isCommandTerminalSlotStarting(session.projectId, session.commandTerminalSlot)),
    stopBackgroundSession: (ended) => stopEndedCommandTerminalBackgroundSession(requireContext(), ended),
    willRestore: (session) => isRestorableAfterHostLoss(requireContext(), session),
    // A terminal moved to another account starts again in its slot under the
    // same tag, so what its agent left running stays its own (task #1200),
    // unless the move gave up and no terminal came back under that tag.
    respawnOutcome: (session) => {
      if (session.commandTerminalSlot && isCommandTerminalSlotStarting(session.projectId, session.commandTerminalSlot)) return 'starting';
      const back = sessionManager.listSessions().some((live) => isCommandTerminalSession(live)
        && live.projectId === session.projectId && live.taskId === session.taskId && live.status !== 'exited');
      return back ? 'back' : 'gone';
    },
    isShuttingDown,
  });
  commandTerminalLeftovers.start();

  // The conversations Command Terminals held, for the panel's Earlier list
  // and a resume. Written from session events here in main, so a terminal a
  // phone started, or one in a project not open on the desktop, is recorded.
  const commandTerminalHistory = new CommandTerminalHistory({
    sessionManager,
    getRepository: (projectId) => {
      try {
        return new CommandTerminalHistoryRepository(getProjectDb(projectId));
      } catch {
        // report-ok: a project database that will not open is reported by the open-failure
        // notifier, and the history treats the project as having no repository.
        return null;
      }
    },
    conversationAvailable: async (agentName, agentSessionId, cwd, cliTarget) => {
      const adapter = agentRegistry.get(agentName);
      if (!adapter || !canResumeConversationById(adapter)) return false;
      const place = placeOfRecord({ cli_target: cliTarget });
      // Only the host proves a conversation gone. What this computer holds of one is a copy that is empty
      // until it arrives, so the row stays, and a resume finds out on the host.
      if (place?.kind === 'ssh') return true;
      // Looking in a stopped WSL distro would start it just to draw the list:
      // its row stays, and a resume finds out when it starts the distro anyway.
      if (!(await mayReadPlaceUnattended(place))) return true;
      try {
        return (await adapter.locateSessionHistoryFile(agentSessionId, cwd, place)) !== null;
      } catch (error) {
        // A lookup that threw has not shown the transcript gone. Answering "gone" made the
        // Earlier list delete the row for good, so the row stays, as it does for a place
        // that cannot be read, and a resume finds out when it starts.
        handlerStepReporter.report(error, { tags: { area: 'command_terminal', step: 'history_locate' } });
        return true;
      }
    },
    notifyChanged: (projectId) => broadcast(requireContext().mainWindow, IPC.COMMAND_TERMINAL_HISTORY_CHANGED, projectId),
    conversationEnded: (projectId, agentSessionId) => retrievalService.scheduleCommandTerminalIndex(requireContext(), projectId, agentSessionId),
    searchText: (projectId, query) => retrievalService.searchCommandTerminalText(requireContext(), projectId, query),
    claimRestore: (projectId) => claimCommandTerminalRestore(requireContext(), projectId),
    remoteConversationIds: (projectId) => requireContext().projectRepo.getById(projectId)?.remote
      ? listRemoteCommandTerminals(projectId).flatMap((record) => record.agentSessionId ? [record.agentSessionId] : [])
      : [],
  });
  commandTerminalHistory.start();
  context.commandTerminalHistory = commandTerminalHistory;
  sessionManager.on('agent-session-id', (sessionId: string, _taskId: string, projectId: string, agentSessionId: string) => {
    const session = sessionManager.getSession(sessionId);
    if (!session || !isCommandTerminalSession(session)) return;
    try {
      if (!requireContext().projectRepo.getById(projectId)?.remote) return;
      updateRemoteCommandTerminalConversation(projectId, sessionId, agentSessionId);
    } catch (error) {
      handlerStepReporter.report(error, { tags: { area: 'command_terminal', step: 'remote_conversation' } });
    }
  });
  sessionManager.on('session-removed', (sessionId: string, session?: Session) => {
    if (!session || !isCommandTerminalSession(session)) return;
    try {
      const liveContext = requireContext();
      const project = liveContext.projectRepo.getById(session.projectId);
      if (!project?.remote) return;
      // A cancelled queue row never reached the host, but a failed spawn may just have lost its reply.
      if (session.exitCode === -1 && !session.commandTerminalRespawn) {
        void settleFailedRemoteCommandTerminal(liveContext, project, sessionId);
        return;
      }
      endRemoteCommandTerminal(session.projectId, sessionId);
    } catch (error) {
      handlerStepReporter.report(error, { tags: { area: 'command_terminal', step: 'remote_end' } });
    }
  });

  // Each live task session's plan approval decision, which the agent's plan
  // approval hook reads when the plan prompt appears.
  startPlanApprovalWriter(context);

  const effectiveConfig = context.configManager.getEffectiveConfig(context.currentProjectPath ?? undefined);
  // The configured session cap, before anything can spawn. Opening a project
  // applies it again (applyRuntimeConfig), but the deferred boot resume of
  // every project (activateAllProjects) can run with no project open, and it
  // would otherwise start sessions under the compile-time default.
  sessionManager.setMaxConcurrent(agentSessionCap(effectiveConfig.agent));
  // Agent accounts (task #1057): every spawn chokepoint asks this service which account a
  // session runs on, so it is set before anything can spawn.
  registerAccountHandlers(context);
  mobileBridgeService.reconcile({
    enabled: effectiveConfig.mobileBridge?.enabled ?? false,
    relayUrl: resolveRelayUrl(effectiveConfig.mobileBridge),
  });

  // A pty host crash ends every PTY it held; each was reported exited with a
  // non-zero code. Once a new host (or the in-process fallback) is up, the
  // agent sessions resume as they would after a hard shutdown.
  const sessionsLostToPtyHost = new Map<string, Set<string>>();
  // A Command Terminal's row goes as its PTY's exit is reported, before
  // 'pty-host-lost' fires, so its conversation is captured from the removal.
  // Registered after the history's own listener, which lets the conversation go.
  const terminalsLostToPtyHost = new Map<string, LostCommandTerminal[]>();
  sessionManager.on('session-removed', (_sessionId: string, session?: Session) => {
    if (!context || !session) return;
    const lostTerminal = claimLostCommandTerminal(context, session);
    if (!lostTerminal) return;
    terminalsLostToPtyHost.set(session.projectId, [...(terminalsLostToPtyHost.get(session.projectId) ?? []), lostTerminal]);
  });
  sessionManager.on('pty-host-lost', (sessionIds: string[]) => {
    for (const sessionId of sessionIds) {
      const projectId = sessionManager.getSessionProjectId(sessionId);
      if (!projectId) continue;
      const lost = sessionsLostToPtyHost.get(projectId) ?? new Set<string>();
      lost.add(sessionId);
      sessionsLostToPtyHost.set(projectId, lost);
    }
  });
  sessionManager.on('pty-host-restarted', () => {
    const lostByProject = new Map(sessionsLostToPtyHost);
    const lostTerminalsByProject = new Map(terminalsLostToPtyHost);
    sessionsLostToPtyHost.clear();
    terminalsLostToPtyHost.clear();
    if ((lostByProject.size > 0 || lostTerminalsByProject.size > 0) && context) {
      void recoverSessionsAfterPtyHostLoss(context, lostByProject, lostTerminalsByProject);
    }
  });

  registerProjectHandlers(context);
  registerTaskCrudHandlers(context);
  registerTaskArchiveHandlers(context);
  registerTaskMoveHandlers(context);
  registerTaskBranchHandlers(context);
  registerTaskRuntimeOverrideHandlers(context);
  registerSessionHandlers(context);
  registerTurnEndAutomations(context);
  // Held messages for an agent that starts outside spawnAgent and the Resume
  // (startup recovery, a queued session's promotion) or after one began.
  registerHeldMessageFlush(context);
  startWorkflowHangCheck(context);
  registerWorkflowEngine(context);
  registerWorkflowHandlers(context);
  registerLeftoverProcessHandlers(context);
  registerLocalArtifactHandlers(context);
  registerTransientSessionHandlers(context);
  registerShellPaneHandlers(context);
  registerCommandTerminalRestoreHandlers(context);
  registerTranscriptionHandlers(context);
  registerBoardHandlers(context);
  registerBacklogHandlers(context);
  registerGitDiffHandlers(context);
  registerGitActionHandlers(context);
  registerBrowserHandlers(context);
  registerSearchHandlers(context);
  registerTranscriptHandlers(context);
  registerUsageStatsHandlers(context);
  registerSystemHandlers(context);
  registerMobileBridgeHandlers(context);
  registerSshHostHandlers(context);
  registerMonitorHandlers(context);
  registerProjectPausedTasksHandlers(context);
  registerMcpServerHandlers(context);
  registerTaskDetailOwnershipHandlers();
  // A task with a window open anywhere is never paused for being idle, and
  // neither is one whose window the owner left open in a project they switched
  // away from (its saved layout).
  sessionManager.setTaskWindowLookup((projectId, taskId) => {
    if (detailOwnerRegistry.ownerOf(projectId, taskId) !== null) return true;
    // Its own window counts from the moment it opens, before it reports what it holds.
    if (popOutWindowManager.listOpenKeys().includes(taskDetailPopOutKey(projectId, taskId))) return true;
    const { configManager, currentProjectId } = requireContext();
    return isTaskLeftOpenInBackground(configManager.load().workspaceByProject, currentProjectId, projectId, taskId);
  });
  registerPopOutHandlers(context);

  // Start the central embedding engine's background drain loop at boot, not
  // lazily on the first project:open. attach() is idempotent, so the later
  // startForProject() call on project open just no-ops this part; what
  // matters is the drain loop is alive even before any project is open (it
  // parks on an empty dirty-set until markDirty wakes it).
  retrievalService.attach(context);

  // Periodically flush live-session metrics so an app/OS kill mid-run doesn't
  // lose that run's cost/duration/compactions (stopped on before-quit).
  startMetricsSnapshotTimer(sessionManager);

  // Analytics: renderer error tracking (fire-and-forget from renderer)
  //
  // `source` stays 'error_boundary' for every reporter so the existing telemetry
  // grouping is continuous. The origin is carried by `boundary` instead, which is
  // what makes a message like "Cannot read properties of undefined (reading
  // 'split')" locatable: it says whether a component stack exists at all.
  //
  // Every field is re-checked at RUNTIME because `RendererErrorContext` is erased
  // at the IPC boundary, and `error.message` is already `undefined` whenever a
  // component throws a non-Error value (`throw 'boom'`). A throw in here would not
  // crash (the global `uncaughtException` handler swallows it) - it would silently
  // drop the very error report this handler exists to send.
  //
  // No component trail: the packaged renderer bundle is minified, so a trail of
  // React frame names arrived mangled and unread, and Sentry (which both
  // boundaries also report to) carries the real symbolicated stack.
  onReported(
    ipcMain,
    IPC.TRACK_RENDERER_ERROR,
    (_event, message: string, errorContext?: RendererErrorContext) => {
      const props: Record<string, string> = {
        source: 'error_boundary',
        message: sanitizeErrorMessage(
          typeof message === 'string' ? message : String(message ?? 'Unknown error')
        ),
      };
      const boundary = errorContext?.boundary;
      if (typeof boundary === 'string') props.boundary = boundary;
      const panel = errorContext?.panel;
      if (typeof panel === 'string') props.panel = panel.slice(0, MAX_ANALYTICS_STRING_LENGTH);
      trackEvent('app_error', props);
    }
  );

  // Analytics: renderer feature-adoption reporting (fire-and-forget). The
  // feature name is re-validated at RUNTIME against the curated allowlist
  // (usage.ts) because the string is erased at the IPC boundary; an unknown
  // value is dropped so the renderer cannot invent event vocabulary. Dedup
  // (once per feature per day, first-use lifetime) lives in trackFeatureUsed.
  onReported(ipcMain, IPC.TRACK_FEATURE_USED, (_event, feature: string) => {
    if (typeof feature !== 'string' || !isKnownAnalyticsFeature(feature)) return;
    trackFeatureUsed(feature);
  });

  // The install id Settings > Privacy shows, so a user can quote it to ask for
  // their data to be deleted. Null until startup resolves it.
  ipcMain.handle(IPC.ANALYTICS_GET_CLIENT_ID, () => getAnalyticsClientId() ?? null);
}

// Thin wrappers -- same signatures as before, zero changes in index.ts
export function getSessionManager(): SessionManager {
  return requireContext().sessionManager;
}

export function getTerminalSubmitScheduler(): TerminalSubmitScheduler {
  return requireContext().terminalSubmitScheduler;
}

export function getBoardConfigManager(): BoardConfigManager {
  return requireContext().boardConfigManager;
}

export function getConfigManager(): ConfigManager {
  return requireContext().configManager;
}

export function getCurrentProjectId(): string | null {
  return requireContext().currentProjectId;
}

export async function cleanupProject(projectId: string, projectPath: string): Promise<void> {
  return cleanupProjectImpl(requireContext(), projectId, projectPath);
}

export function deleteProjectFromIndex(id: string): void {
  return deleteProjectFromIndexImpl(requireContext(), id);
}

export async function pruneStaleWorktreeProjects(): Promise<void> {
  return pruneStaleWorktreeProjectsImpl(requireContext());
}

export async function openProjectByPath(projectPath: string, overrides?: ProjectOpenByPathOverrides) {
  return openProjectByPathImpl(requireContext(), projectPath, overrides);
}

export async function activateAllProjects(): Promise<void> {
  return activateAllProjectsImpl(requireContext());
}

export function getLastOpenedProject() {
  return getLastOpenedProjectImpl(requireContext());
}
