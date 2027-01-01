const PROCESS_START = performance.now();

import { app, BrowserWindow, clipboard, ClipboardItem, dialog, ipcMain, Menu, nativeImage, powerMonitor, powerSaveBlocker, session, shell } from 'electron';
import type { Event as ElectronEvent } from 'electron';
import type { GpuGraphicsStatus, LanguageInfo } from '../shared/types';
import { msg, plural } from '@lingui/core/runtime-macro';
import { getActiveLocale, initMainI18n, localeArgument, translateText } from './i18n/main-i18n';
import { showTextContextMenu } from './text-context-menu';
import { readLanguageInfo, saveLanguageForRestart } from './i18n/language-handlers';
import path from 'node:path';
import fs from 'node:fs';
import { relaunchApp, devRestartFileFrom, isRestartRequested } from './app-relaunch';
import { BACKGROUND_LAUNCH_ARG } from './background-launch';
import { installBackgroundPreviewCheck, previewStaysInBackground } from './background-preview';
import { showMinimizedInactive } from './platform/show-minimized-inactive';
import { registerAllIpc, getSessionManager, getTerminalSubmitScheduler, getBoardConfigManager, getCurrentProjectId, getOptionalIpcContext, openProjectByPath, deleteProjectFromIndex, pruneStaleWorktreeProjects, activateAllProjects, getLastOpenedProject } from './ipc/register-all';
import { installDiagnostics } from './diagnostics/install';
import { mirrorRendererConsole } from './diagnostics/log-mirror';
import { installIpcHandlerReporting } from './analytics/ipc-handler-report';
import { drainQueuedAppendsSync } from './diagnostics/async-file-queue';
import { startEventLoopLagMonitor } from './diagnostics/event-loop-lag';
import { skipConsoleListHelper } from './pty/spawn/conpty-console-list';
import { startHostMemorySampler, getLastHostMemorySample, sampleAsRead, setSimulatedLowMemory } from './diagnostics/host-memory';
import { startDescriptorTableProbe } from './diagnostics/descriptor-table';
import { tickHeldOffStops } from './stop-script/parked-stop-service';
import { workflowMemoryGate } from './workflows/workflow-memory-gate';
import { createRendererReloadGate, isRecoverableRendererDeath, formatHostMemoryDetailLine, RENDERER_RELOAD_MAX, RENDERER_RELOAD_WINDOW_MS } from './diagnostics/renderer-recovery';
// Dev-only (dropped from prod via __KANGENTIC_DEV__ dead-code elimination).
import { createPreviewClone, fillPreviewClone, registerEphemeralProjectDevIpc } from '../devtools/main/ephemeral-projects';
import { resolvePreviewTaskLabel } from '../devtools/main/preview-task-title';
import { registerSeedArtifactsDevIpc } from '../devtools/main/seed-artifacts';
import { registerSeedGitChangesDevIpc } from '../devtools/main/seed-git-changes';
import { registerSeedLargeConversationDevIpc } from '../devtools/main/seed-large-conversation';
import { registerSeedUsageDataDevIpc } from '../devtools/main/seed-usage-data';
import { registerSimulateLowMemoryDevIpc } from '../devtools/main/simulate-low-memory';
import { registerSeedKnowledgeGraphDevIpc } from '../devtools/main/seed-knowledge-graph';
import { registerSeedKnowledgeGraphRealDevIpc } from '../devtools/main/seed-knowledge-graph-real';
import { registerSeedKnowledgeGraphDemoDevIpc } from '../devtools/main/seed-knowledge-graph-demo';
import { installDevtools } from '../devtools/install';
import { startMcpHttpServer, type McpHttpServerHandle } from './agent/mcp-http-server';
import { ARTIFACT_VIEWER_FOLDER, closeArtifactServer, configureArtifactServer } from './artifacts/local/artifact-server';
import { setMcpRelayServer } from './pty/readers/wsl-mcp-relay';
import { holdTaskMessage } from './held-messages/held-messages';
import { resumeTaskForAgent } from './ipc/handlers/session-resume-for-agent';
import { designAgentGateway } from './artifacts/design-agent-send';
import { recordMcpServerStartFailure } from './agent/mcp-server-start-failure';
import { readBrowserAutomationConfig } from './browser/browser-automation-config';
import { browserPaneRegistry } from './browser/browser-pane-registry';
import { retirePageThatClosedItself } from './browser/browser-pane-opener';
import { agentInputReason } from './browser/browser-pane-reason';
import { setAgentInputSender, isAgentDriving } from './browser/agent-input-signal';
import { setViewportOverrideSender } from './browser/viewport-override-store';
import { encodeTerminalKey } from './browser/terminal-key-encoding';
import { guestShortcutFor } from '../shared/browser/browser-pane-guest-shortcuts';
import { ARTIFACT_VIEWER_PARTITION } from '../shared/artifacts/artifact-viewer-protocol';
import { forgetLiveLinkGuest, isLiveLinkGuest } from './artifacts/local/live-link-guests';
import { createRequestResolver } from './agent/mcp-project-context';
import { IPC, PROJECT_PATH_MISSING_PREFIX } from '../shared/ipc-channels';
import { ConfigManager } from './config/config-manager';
import { isShuttingDown, setShuttingDown } from './shutdown-state';
import { decideSecondInstanceAction, isStartupComplete, markStartupComplete, shouldCreateWindowOnActivate } from './startup-gate';
import { beginBoot, disposeBootSettle, noteWindowLoaded, trackBootWork, whenBootSettled } from './boot-settle';
import { isBenignStreamWriteError } from './diagnostics/benign-stream-error';
const windowConfigManager = new ConfigManager();
import { BUILD_ORIGIN_MARKER } from './analytics/build-origin';
import { initAnalytics, isAnalyticsEnabled, trackEvent, sanitizeErrorMessage, shouldEmitHeartbeat, setAnalyticsClientId, HEARTBEAT_INTERVAL_MS } from './analytics/analytics';
import { readOperatingSystemProps } from './analytics/os-props';
import { initErrorReporting, isErrorReportingActive, reportDescriptorTableHigh, reportHandledError, reportHostMemoryCensus, setErrorReportingUser, setHostMemoryCensusContext, setHostMemoryContext } from './analytics/error-reporting';
import { classifyTaskAcrossOpenProjects, createHostMemoryCensus, createHostMemoryCensusSendRecord, registeredHostMemoryCensusRequester, reportHostMemoryCensusFailure, setOnDemandHostMemoryCensus } from './diagnostics/host-memory-census';
import { crashNoticeHolder } from './analytics/crash-notice';
import { initUsageAnalytics, trackUpdateOutcome } from './analytics/usage';
import { initRunUptimeTracking, checkpointRunUptime, recordRunExit, previousRunLaunchProps, previousRunLastAliveAt, previousRunLogLine, peekPreviousRun, RUN_UPTIME_CHECKPOINT_INTERVAL_MS } from './analytics/run-uptime';
import { registerThermalStateSource, setAppNapActivitySource, setRunStateSource } from './analytics/run-state-tags';
import { noteAppBlur, noteAppFocus } from './analytics/focus-clock';
import { createAppNapActivity, importKoffiForAppNap } from './platform/app-nap-activity';
import { AppNapHolder, attachToSessionManager } from './platform/app-nap-holder';
import { appNapReporter, mirrorAppNapHold, runAppNapSelfChecks } from './platform/app-nap-main';
import { createStayAwakeBlocker } from './platform/stay-awake-blocker';
import { startStayAwakeOnce, stayAwakeReporter } from './platform/stay-awake-main';
import { startIdleBrowserSweepOnce } from './browser/idle-browser-sweep';
import { readPendingGpuEscalation, clearGpuEscalation, isEscalationFromCurrentRun, gpuEndedPreviousRun, summarizeGpuFaults, shouldReportEscalation, buildGpuProcessContext, createWebglAvailabilityGate, readGpuGraphicsStatus } from './diagnostics/gpu-health';
import { trackSettingsSnapshot } from './analytics/settings-snapshot';
import { resolveClientId } from './analytics/client-id';
import { PATHS } from './config/paths';
import { agentRegistry } from './agent/agent-registry';
import { adoptShellHomeVariables, dropInheritedAccountHomes, folderHomeVariableNames } from './accounts/inherited-home-env';
import { accountsRootOf } from './accounts/account-folder';
// Whether this launch found an existing global config.json. Read at module
// scope, before anything can call ConfigManager.save(): this is the only
// reliable way to tell a fresh install from an upgrade, since on an existing
// machine the file is there but simply lacks any newly-added key, and after the
// first save() the two cases are indistinguishable. Consumed by the Updates page's
// seed in app.whenReady(). An instance flag on ConfigManager would not do -
// this file's manager and the lazily-built one in ipc/register-all.ts would
// disagree depending on which happened to load first.
//
// Placement is readability only. esbuild bundles every imported module's
// top-level code ABOVE this file's own statements, so sitting here rather than
// beside windowConfigManager changes nothing about when this runs. The real
// invariant is that no module in the import graph writes PATHS.configFile at
// module scope: ConfigManager.save() is its only writer, and every call site is
// inside a function. Adding a module-scope config write anywhere upstream would
// break this silently, wherever this line sits. Note that load() counts as such
// a write on a fresh install - its windowLightDismiss migration saves the
// one-shot marker there - so a module-scope load() breaks this too.
const configFileExistedAtLaunch = fs.existsSync(PATHS.configFile);
// The same question for the global index.db, which every release since the
// first has opened on every boot: its absence, with no usage flags file
// either, is what makes this launch an install's first (first_launch, see
// trackUpdateOutcome). Same invariant: nothing in the import graph calls
// getGlobalDb() at module scope, since the open creates the file.
const globalDbExistedAtLaunch = fs.existsSync(PATHS.globalDb);
import { initStartupTimer, mark, phase, endPhase, finishStartupTimer } from './startup-timer';
import { DEV_PROCESS_AUMID, applyDevTaskbarIdentity, resolveBackgroundColor, resolveIconPath, resolveWindowBounds, resolveRendererIndexPath, computeWindowTitle } from './window-utils';
import { findTaskByWorktreePath } from './worktree-task-lookup';
import { popOutWindowManager } from './pop-out/pop-out-window-manager';
import { noteWake } from './browser/wake-clock';
import { noteCpuSpeedLimit } from './browser/cpu-speed-limit';
import { announceLaneDrive, destroyAllLanes } from './browser/browser-lane-manager';
import { markArtifactViewerWebContents, markBrowserGuestWebContents } from './analytics/renderer-classification';
import { trackGuestCrash } from './browser/guest-crash-state';
import { sweepOrphanedBrowserPartitions } from './browser/browser-partition-cleanup';
import { loadReactDevTools } from './devtools';
import { syncShutdownCleanup, startHardShutdownFailsafe } from './shutdown';
import { reportAbandonedLaunches } from './pty/abandoned-launches';
import { noteQuitBy } from './quit-cause';
import { PTY_HOST_STALL_AT_QUIT_FILE_NAME, reportPtyHostStallFromLastRun } from './pty/host/pty-host-report';
import { createBeforeQuitHandler } from './pty/shutdown/before-quit-handler';
import { drainPtyExitCallbacks, type PtyExitDrainResult } from './pty/shutdown/exit-callback-drain';
import type { PtyKillReport } from './pty/shutdown/session-shutdown';
import { createSignalExitHandler } from './pty/shutdown/signal-exit';
import { isProcessAlive } from './shared/process-liveness';
import { prRefreshScheduler } from './pr/pr-refresh-scheduler';
import { gitFetchScheduler } from './git/git-fetch-scheduler';
import { signInKeepAlive } from './boards/sign-in-keep-alive';
import { warmGitLabCredentialCache } from './boards/adapters/gitlab/credential-store';
import { warmBitbucketCredentialCache } from './boards/adapters/bitbucket/credential-store';
import { prReporter } from './pr/pr-report';
import { retrievalService } from './retrieval/retrieval-service';
import { lineCountClient } from './git/line-count/line-count-client';
import { worktreeCopyClient } from './git/worktree-copy/worktree-copy-client';
import { requestRetrievalWorkerAppNapCheck, retrievalClient } from './retrieval/retrieval-client';
import { anotherConnectionHoldsWriteLock } from './db/write-lock-probe';
import { attachCheckpointDriver } from './retrieval/checkpoint-driver';
import { softly, setGlobalDbFailureNotifier } from './db/soft-db';
import { setDbOpenFailureNotifier } from './db/database';
import { createChokepointReporter, isEnvironmentFailure, isReported } from './analytics/handled-report';
import { ensureGlobalDbReadable, notifyGlobalDbUnavailable } from './db/global-db-dialog';
import { ProjectRepository } from './db/repositories/project-repository';
import { createWindowNotifier, setSyncWriteFailureNotifier } from './config/write-failure-notice';
import { sendToRenderer } from './ipc/send-to-renderer';
import { setWorktreeRemovedListener, setWorktreeRemovingListener } from './git/worktree-manager';
import { setRemovedWorktreeLeftListener } from './git/removed-worktrees';
import { createFolderLeftDelivery } from './ipc/helpers/folder-left-delivery';
import { notifyAdaptersWorktreeRemoved, sweepAdaptersRemovedFolderTrust } from './ipc/helpers/task-cleanup';
import { writeClipboardImage } from './ipc/helpers/clipboard-image';
import { showNativeContextMenu } from './native-context-menu';
import { restoreShellEnv } from './shell-env';
import { isFirstPartyPermissionAllowed } from './permission-policy';
import { EXTERNAL_OPEN_SCHEMES, isAllowedExternalUrl } from '../shared/browser/external-url';
import { wheelZoomTarget } from '../shared/browser/zoom-steps';
import { defaultDeveloperFlag, type DeveloperFlagKey } from './developer-flag-defaults';
import {
  createExternalWindowOpenHandler,
  createWebviewWindowOpenHandler,
  hardenWebviewPopupWindow,
  MAX_LIVE_POPUPS_PER_PANE,
  type WebviewPopupPolicy,
} from './window-open-policy';
import { installEmbeddedBrowserSessionPolicy } from './browser/guest-session-policy';
import { dropElectronTokenAppWide } from './browser/browser-user-agent';
import { armGuest, bindGuestOwner, isGuestUnderAgentControl, releaseAgentControl } from './browser/passkey-guard';
import { takeGuestOwner, type BrowserGuestOwner } from '../shared/browser/browser-guest-owner';

/** How long after startup the adapters' removed-folder sweep waits, so it never competes with a launch. */
const ADAPTER_FOLDER_SWEEP_DELAY_MS = 60_000;

initStartupTimer(PROCESS_START);
mark('process_start');

// Dev-only freeze flight recorder: start sampling main-process event-loop lag
// as early as possible so a stall during boot or normal operation is recorded
// for the inspection server's /event-loop-lag route. Dead-code-eliminated in
// production via __KANGENTIC_DEV__.
if (__KANGENTIC_DEV__) startEventLoopLagMonitor();

// An agent home variable inherited from an account session's terminal names one of Kangentic's
// own account folders, which is never the agent's default home (Sentry DESKTOP-4R). Dropped
// here, before anything starts a child process, a worker or the pty host, each of which would
// inherit it. The same adapters are read again after the login shell probe below.
const homeVariableSources = agentRegistry.list().flatMap((name) => agentRegistry.get(name) ?? []);
dropInheritedAccountHomes(process.env, accountsRootOf(PATHS.configDir), homeVariableSources);

// The GPU health escalation record. One constant, because the crash-capture
// path below WRITES it and the whenReady block far below READS and clears it:
// two independent path.join calls would diverge silently, with no compile or
// test failure to catch it.
const GPU_HEALTH_FILE_PATH = path.join(PATHS.configDir, 'gpu-health.json');

// The run-uptime record. Hoisted for the same reason as the constant above:
// the module-scope graphics decision below PEEKS it and initRunUptimeTracking
// in whenReady OWNS it, so two path.join calls could diverge silently.
const RUN_UPTIME_FILE_PATH = path.join(PATHS.configDir, 'analytics-run.json');

// Launches a person quit on, reported by the next launch (abandoned-launches.ts).
const ABANDONED_LAUNCHES_FILE_PATH = path.join(PATHS.configDir, 'abandoned-launches.json');

// When the low-memory census event last went (host-memory-census.ts).
const HOST_MEMORY_CENSUS_FILE_PATH = path.join(PATHS.configDir, 'host-memory-census.json');

/** How long the escalation report waits on app.getGPUInfo('complete') before
 *  giving up on it. Enrichment only: nothing downstream needs it, and the
 *  report is worth more on time without it than late with it. */
const GPU_INFO_TIMEOUT_MS = 2_000;

/** How long the graphics status waits for the GPU process's first report
 *  before answering WebGL as available. The first `gpu-info-update` was
 *  measured landing 100 to 300 ms after `whenReady` on Windows, WSLg and
 *  xvfb, and a renderer's boot pull usually arrives after it anyway. */
const WEBGL_AVAILABILITY_WAIT_MS = 3_000;

// When this run started, in wall clock. Compared against a pending GPU
// record's own timestamp so the report block far below can tell a record the
// PREVIOUS run wrote from one THIS run just wrote (gpu-health.ts's
// isEscalationFromCurrentRun).
const PROCESS_START_ISO = new Date().toISOString();

/**
 * True when THIS launch came up on software rendering because the previous
 * one was killed by its GPU. The renderer PULLS this (IPC.GPU_HEALTH_STATUS)
 * rather than main pushing it: the notice is decided exactly once, during
 * boot, when a webContents.send can land before the renderer has registered
 * any listener and be dropped silently - and the escalation record is already
 * cleared by then, so a dropped push would lose the notice for good. Cleared
 * on read, so a renderer reload does not re-toast.
 */
let pendingGpuNotice = false;

/** A database open that failed (`database.ts`), and a migration that failed as a defect. */
const dbOpenReporter = createChokepointReporter('db_open');
const dbMigrationReporter = createChokepointReporter('db_migration');
/** The MCP HTTP server failing to start: every agent then runs without Kangentic's tools. */
const mcpServerStartReporter = createChokepointReporter('mcp_server_start');

// Report a defect from any `ipcMain.handle` handler (ipc-handler-report.ts).
// Its own patch, installed before the diagnostics recorder and every
// registration, so production reporting never depends on the recorder.
installIpcHandlerReporting(ipcMain);

// Install product diagnostics (log mirror, crash capture, IPC recorder,
// debug-dump path resolver) BEFORE any IPC handler registers. The recorder
// patches `ipcMain.handle` once and every subsequent registration flows
// through the patched path - must happen before `registerAllIpc()` runs.
//
// The lazy callbacks defer the actual project-root and toggle reads until
// the moment something is being persisted, so this is safe to call before
// the IPC context or any project is initialized.
installDiagnostics({
  getProjectRoot: () => getOptionalIpcContext()?.currentProjectPath ?? null,
  getActivityDebugOverlayEnabled: () =>
    safeReadDeveloperFlag('activityDebugOverlay'),
  getPersistConsoleLogs: () =>
    safeReadDeveloperFlag('persistConsoleLogs'),
  getRecordIpcTraffic: () =>
    safeReadDeveloperFlag('recordIpcTraffic'),
  gpuHealthFilePath: GPU_HEALTH_FILE_PATH,
});


function safeReadDeveloperFlag(key: DeveloperFlagKey): boolean {
  try {
    const ctx = getOptionalIpcContext();
    const manager = ctx?.configManager ?? windowConfigManager;
    const stored = manager.load().developer?.[key];
    if (stored !== undefined) return stored === true;
    // Default values when the user has never touched the toggle. An explicit
    // stored value always wins (checked above). The decision logic itself
    // lives in the dependency-free `defaultDeveloperFlag` (src/shared/) so it
    // is unit-testable without importing this Electron entry-point module -
    // see the doc comment there for the reasoning behind each key's default.
    return defaultDeveloperFlag(key, __KANGENTIC_DEV__, isEphemeral);
  } catch {
    return false;
  }
}

// Dev-only: register the localhost inspection bridge's shutdown hook +
// store the runtime context. The bridge does NOT start here - it starts
// when `applyRuntimeConfig()` fires after PROJECT_OPEN (or when the
// `developer.previewInspectionServer` toggle flips ON later, since
// applyRuntimeConfig also runs on every CONFIG_SET). The whole
// `src/devtools/` tree is dropped from production builds via
// `__KANGENTIC_DEV__` dead-code elimination + esbuild tree-shaking.
if (__KANGENTIC_DEV__) {
  // `mainWindow` is declared as `let` lower in this file (search for
  // `let mainWindow`) and assigned inside `createWindow()`. It is also reset to
  // null when the window closes, so this getter can return null at any time -
  // every consumer must handle that. The arrow-function callbacks
  // below close over it but only READ at call time (not at definition);
  // every caller (notifyDevtoolsRefresh, the inspection server's HTTP
  // handlers, the before-quit hook) runs strictly after createWindow has
  // assigned the variable, so the TDZ never trips at runtime.
  installDevtools({
    app,
    getMainWindow: () => mainWindow,
    // The preview lockfile is the per dev-session (per-worktree) instance identity,
    // so it must anchor to the worktree (getCwdArg), NOT the current project - which
    // in /preview is now a clone under .kangentic/data. Otherwise the lockfile drifts
    // onto the clone and the devtools bridge/MCP (keyed by worktree path) can't find
    // it. Falls back to the current project when no --cwd is set (e.g. npm start).
    getProjectRoot: () => getCwdArg() ?? getOptionalIpcContext()?.currentProjectPath ?? null,
    getProjectId: () => getOptionalIpcContext()?.currentProjectId ?? null,
    getWorktreePath: () => getCwdArg() ?? getOptionalIpcContext()?.currentProjectPath ?? null,
    getSessionManager: () => getOptionalIpcContext()?.sessionManager ?? null,
    getIpcContext: () => getOptionalIpcContext() ?? null,
    getInspectionServerEnabled: () => safeReadDeveloperFlag('previewInspectionServer'),
    getEvalEnabled: () => safeReadDeveloperFlag('previewEvalEnabled'),
    getStallProfilerEnabled: () => safeReadDeveloperFlag('stallProfiler'),
    isEphemeralPreview: () => isEphemeral,
    getDeveloperFlags: () => ({
      activityDebugOverlay: safeReadDeveloperFlag('activityDebugOverlay'),
      persistConsoleLogs: safeReadDeveloperFlag('persistConsoleLogs'),
      recordIpcTraffic: safeReadDeveloperFlag('recordIpcTraffic'),
      previewInspectionServer: safeReadDeveloperFlag('previewInspectionServer'),
      previewEvalEnabled: safeReadDeveloperFlag('previewEvalEnabled'),
      stallProfiler: safeReadDeveloperFlag('stallProfiler'),
    }),
  });
}

// Global error handlers -- keep the app running through transient IPC/PTY errors.
// During shutdown, skip analytics calls to avoid new network requests that block exit.
//
// Benign shutdown-window write errors (EAGAIN/EPIPE/ERR_IPC_CHANNEL_CLOSED) can
// bubble from async pipe write completions when a PTY pipe or IPC channel is
// torn down while a write is still in flight. writeExitSequence's try/catch only
// traps sync throws; node-pty does not expose its internal pipe handle so we
// cannot attach an 'error' listener there. Suppressing these at the global
// handler is the narrowest fix: the filter requires isShuttingDown()=true AND
// a known-benign code, so normal-operation errors still log and fire analytics.
function isBenignShutdownStreamError(error: unknown): boolean {
  if (!isShuttingDown()) return false;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EAGAIN' || code === 'EPIPE' || code === 'ERR_IPC_CHANNEL_CLOSED';
}

// Suppress an uncaught error from the echo/telemetry path. Two cases:
//   1. A shutdown-window stream/IPC teardown error (above).
//   2. A recurring stdio `write EAGAIN`/EPIPE during NORMAL operation - the
//      Windows `npm start` TTY artifact. Echoing it via console.error here
//      would itself write to the same TTY and re-trigger the error (the
//      observed "batches of 2-3"), so the echo AND telemetry are skipped.
//      Scoped to `syscall === 'write'` so real faults still report.
function isSuppressibleUncaughtError(error: unknown): boolean {
  return isBenignShutdownStreamError(error) || isBenignStreamWriteError(error);
}

process.on('uncaughtException', (error) => {
  if (isSuppressibleUncaughtError(error)) return;
  console.error('[APP] Uncaught exception:', error);
  if (!isShuttingDown()) {
    trackEvent('app_error', {
      source: 'uncaughtException',
      message: sanitizeErrorMessage(error.message),
    });
  }
});
process.on('unhandledRejection', (reason) => {
  if (isSuppressibleUncaughtError(reason)) return;
  console.error('[APP] Unhandled rejection:', reason);
  if (!isShuttingDown()) {
    trackEvent('app_error', {
      source: 'unhandledRejection',
      message: sanitizeErrorMessage(reason instanceof Error ? reason.message : String(reason)),
    });
  }
});

import { initUpdater, updateUpdaterWindow, stopUpdaterTimers, quitAndInstallIfUpdatePending, requestUpdateCheck } from './updater';
import { installUpdateAtLaunch } from './updater-launch-install';
import { confirmRunningVersion, initHomeInstall, installPlace, relaunchOptions } from './linux-home-install/home-install';
import { updateTriggerFor } from './update-install-record';
import { countWorkingLocalAgents, subscribeToAgentActivity, type AgentActivitySource } from './updater-restart-waiter';
import { getInFlightSpawnProgress, onSpawnProgressChange } from './transition-engine/spawn-progress';
import { initAnnouncements, updateAnnouncementsWindow, stopAnnouncementTimers } from './announcements';
import { ensureSpawnHelperPermissions } from './pty/spawn/spawn-helper-permissions';

// Initialize anonymous analytics first, so every event startup tracks waits in
// the Umami client's queue. The analytics module decides whether to activate:
// KANGENTIC_TELEMETRY when it is set, otherwise only in a packaged build our
// release workflow made (analytics/build-origin.ts).
initAnalytics();

// Initialize Sentry error reporting beside it (also pre-ready: the SDK wires
// its renderer IPC/protocol transport during init). Gated by the same
// KANGENTIC_TELEMETRY superset kill switch plus KANGENTIC_ERROR_REPORTING;
// scrubbing and event hygiene are the SDK's and Sentry's job, not ours, except
// for breadcrumbs (see analytics/error-reporting.ts).
//
// It must stay AFTER installDiagnostics() above. The SDK wraps whatever
// console.* is at init, so running second makes it the outer wrapper, which
// sees each caller's own arguments. The log mirror hands the function it wraps
// a `[HH:MM:SS] [projectName]`-prefixed first argument, so in the other order
// no console line would start with an allowlisted breadcrumb tag, and every
// console breadcrumb would silently drop. tests/unit/sentry-breadcrumbs.test.ts
// pins the order.
//
// The previous run's record is read HERE, once, before initRunUptimeTracking
// (whenReady) overwrites it with this run's. A native crash dump found at
// startup is judged against it (native-crash-event.ts's quit_begun), and the
// SDK's startup scan can land on either side of that overwrite. The graphics
// decision below reads the same snapshot.
const PREVIOUS_RUN = peekPreviousRun(RUN_UPTIME_FILE_PATH);
initErrorReporting({ previousRun: PREVIOUS_RUN });

declare const MAIN_WINDOW_VITE_DEV_SERVER_URL: string;
declare const MAIN_WINDOW_VITE_NAME: string;

// Separate user data directory for preview instances to avoid disk cache conflicts
for (const arg of process.argv) {
  if (arg.startsWith('--user-data-dir=')) {
    app.setPath('userData', arg.slice('--user-data-dir='.length));
    break;
  }
}

/**
 * Decide whether this launch runs on software rendering, and engage it if so.
 *
 * Placed HERE on purpose, and the position is load-bearing in two directions.
 * It must come before `app.whenReady()`, because
 * `app.disableHardwareAcceleration()` THROWS once the app is ready. And it
 * must come after `initErrorReporting()` above, because it is the first thing
 * in the process to call `windowConfigManager.load()`: if that load hits an
 * unwritable config dir, `reportSyncWriteFailure` LATCHES the source before it
 * calls `reportHandledError`, so running it while Sentry is still inactive
 * would silently drop that failure and then suppress it for the whole run.
 *
 * Two independent triggers, in order:
 *
 *   1. The stored setting is off. That covers every launch after the first
 *      recovered one, and a user who chose it themselves.
 *   2. No setting yet, but the PREVIOUS run died of repeated GPU faults at its
 *      end (gpu-health.ts's gpuEndedPreviousRun). This is the launch that
 *      rescues an install which cannot otherwise start: DESKTOP-18's seven
 *      launches each died 8 to 12 seconds in, so waiting for a setting written
 *      by a later run would never have helped. whenReady persists the setting,
 *      so trigger 1 takes over from there. Kills and session-teardown exits do
 *      not count as faults, which is what keeps a Windows shutdown with the
 *      app open from turning a healthy GPU's acceleration off.
 *
 * Both, not one. `--in-process-gpu` removes the GPU child process, so
 * Chromium's IntentionallyCrashBrowserForUnusableGpuProcess (the LOG(FATAL)
 * this whole path exists for) is unreachable. `disableHardwareAcceleration()`
 * then keeps the display driver out of the browser process, which
 * `--in-process-gpu` alone would pull in, turning a contained GPU-child crash
 * into a browser crash with no fallback ladder at all. Calling the API rather
 * than appending `--disable-gpu` ourselves is not a distinction: Electron's
 * `App::DisableHardwareAcceleration` appends that exact switch AND disables
 * the GpuDataManager, and it throws if called once the app is ready, which is
 * the other half of why this sits at module scope.
 *
 * Verified in Electron 41, and again in 44.5.1, on Windows and on Linux (Ubuntu
 * 24.04 under WSLg, whose GL is Mesa's d3d12 driver rather than a native one):
 * with both set, getAppMetrics() reports no GPU process at all, and the window
 * still paints.
 * NOT verified on macOS, and no test tier reaches this branch on any platform
 * (see the NODE_ENV note below), so CI being green is not evidence about the
 * switches themselves.
 *
 * Cost on a launch that will never need any of this: one `readFileSync` that
 * ENOENTs. `windowConfigManager.load()` caches, and every launch loads config
 * anyway.
 *
 * Never in tests: an E2E or preview run must not inherit a downgrade from
 * whatever ran before it, matching how `isE2ETest` gates the modal dialogs.
 */
function resolveGraphicsMode(): { software: boolean; engagedNow: boolean } {
  if (process.env.NODE_ENV === 'test') return { software: false, engagedNow: false };
  try {
    if (windowConfigManager.load().graphicsAccelerationEnabled === false) {
      return { software: true, engagedNow: false };
    }
    const pending = readPendingGpuEscalation(GPU_HEALTH_FILE_PATH);
    if (!pending) return { software: false, engagedNow: false };
    const killedTheLastRun = gpuEndedPreviousRun(pending, {
      previousRunExit: PREVIOUS_RUN?.exit ?? null,
      lastKnownAliveAt: PREVIOUS_RUN?.lastAliveAt ?? null,
    });
    return { software: killedTheLastRun, engagedNow: killedTheLastRun };
  } catch (error) {
    // A decision this early must never be able to stop the app booting. An
    // unreadable config or record simply means hardware, exactly as today.
    console.error('[GPU-HEALTH] Failed to resolve the graphics mode:', error);
    return { software: false, engagedNow: false };
  }
}

const graphicsMode = resolveGraphicsMode();
if (graphicsMode.software) {
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('in-process-gpu');
  console.warn('[GPU-HEALTH] Starting without graphics acceleration.');
}

// Says what this build sends. The release reads the marker back out of the
// packaged bundle (build/verify-build-origin.js), and this use is what keeps the
// minifier from dropping it. It comes after the graphics decision because the log
// mirror loads the config for every line, and that decision must load it first.
console.log(
  `[telemetry] ${BUILD_ORIGIN_MARKER}, usage events ${isAnalyticsEnabled() ? 'on' : 'off'}, `
  + `error reports ${isErrorReportingActive() ? 'on' : 'off'}`,
);

// Armed HERE, at module scope, and not only in the whenReady report block far
// below. The renderer can invoke as soon as the synchronous createWindow()
// span ends, and the block that would otherwise be the first to arm this sits
// behind `await resolveClientId` after that span - so a renderer that got its
// pull in first would read `noticePending: false`, consume it, and never ask
// again, while the record behind it is cleared moments later. The user would
// then be on software rendering with no explanation at all. This is the same
// decision the whenReady block re-derives; arming it before any renderer can
// exist is what makes the answer independent of who wins that race. The later
// arm stays: it is idempotent, and it still covers the case where software
// mode was already on from a previous launch, so this line cannot reach it.
if (graphicsMode.engagedNow) pendingGpuNotice = true;

// Kangentic's motion never follows the OS reduced-motion preference. The one
// off switch is Settings > Performance > Animations (`.no-motion` on <html>).
// Chromium caches the OS value in the browser process, and a stale cached
// `reduce` once froze every activity mark until a relaunch. Chromium checks
// this switch before that cache, so every web contents, Browser pane guests
// and agent lanes included, reports no preference. A launch with
// `--force-prefers-reduced-motion` still wins over it, which is how to look at
// the reduced-motion CSS the web build keeps.
//
// Never move it behind a condition: a test or preview run must render the way
// a user's install does. The incident and the measurements are in
// docs/architecture/renderer/activity-marks.md; `tests/e2e/os-reduced-motion.spec.ts` covers it.
app.commandLine.appendSwitch('force-prefers-no-reduced-motion');

// The Browser pane presents without the `Electron/` token (decision 41). Set
// here, before ready, because a page's shared and service workers read only this
// app-wide string, and a site that sees two user agents refuses the person.
dropElectronTokenAppWide(app);

// Registered here rather than in an ipc/handlers module because the answer is
// a module-scope fact of THIS file: the graphics decision runs before
// whenReady and the notice it produces has no other owner. The main window's
// read clears the notice, so a renderer reload during the same launch does not
// re-toast. A pop-out reads the status for its own terminals and never takes
// the notice, which only the main window raises.
//
// The WebGL answer waits for the GPU process's first report (bounded): before
// it, the feature status reads a preliminary `disabled_off` on every platform,
// and answering from that would turn WebGL off on a working GPU. The order
// (software skip, wait, then the notice) is readGpuGraphicsStatus's.
const webglAvailabilityGate = createWebglAvailabilityGate({
  subscribe: (listener) => { app.on('gpu-info-update', listener); },
  getFeatureStatus: () => app.getGPUFeatureStatus(),
  timeoutMs: WEBGL_AVAILABILITY_WAIT_MS,
});
ipcMain.handle(IPC.GPU_HEALTH_STATUS, (event): Promise<GpuGraphicsStatus> => readGpuGraphicsStatus({
  softwareRendering: graphicsMode.software,
  gate: webglAvailabilityGate,
  takeNotice: () => {
    if (event.sender !== mainWindow?.webContents) return false;
    const noticePending = pendingGpuNotice;
    pendingGpuNotice = false;
    return noticePending;
  },
}));

// The one notice after a crash whose report Sentry accepted
// (analytics/crash-notice.ts). The main window takes it on mount and on each
// ping; a pop-out gets null. The ping carries nothing, so one sent to a page
// not yet subscribed loses nothing: the mount's take finds it. It is sent while
// the page is still loading too, because the mount's take can run before the
// load finishes, and a notice earned after that take has only the ping.
ipcMain.handle(IPC.CRASH_NOTICE_TAKE, (event) => (
  event.sender === mainWindow?.webContents ? crashNoticeHolder.take() : null
));
crashNoticeHolder.setOnWaiting(() => {
  if (isShuttingDown()) return;
  const window = mainWindow;
  if (!window || window.isDestroyed()) return;
  sendToRenderer(window, IPC.CRASH_NOTICE_READY);
});

// A Done task's worktree folder that access is refused to (git/removed-worktrees.ts). Made
// here, so the first window's `did-finish-load` and the listener below share it.
const folderLeftDelivery = createFolderLeftDelivery<BrowserWindow>({
  isShuttingDown,
  send: (window, folderLeft) => sendToRenderer(window, IPC.WORKTREE_FOLDER_LEFT, folderLeft),
});

// The agents an update's restart would cut off, read when the updater asks: a
// Restart to update waits for them (task #1264). Read through the IPC context,
// so before it exists there are no agents to wait for.
const updaterAgentActivity: AgentActivitySource = {
  countWorking: () => {
    const sessionManager = getOptionalIpcContext()?.sessionManager;
    if (!sessionManager) return 0;
    return countWorkingLocalAgents(sessionManager, Object.keys(getInFlightSpawnProgress()).length);
  },
  subscribe: (onChange) => {
    const sessionManager = getOptionalIpcContext()?.sessionManager;
    const detachSessions = sessionManager ? subscribeToAgentActivity(sessionManager, onChange) : () => {};
    // A start that ends, done or aborted, changes the count too, and an aborted
    // one may never reach the session manager.
    const detachStarts = onSpawnProgressChange(() => onChange());
    return () => {
      detachSessions();
      detachStarts();
    };
  },
};

// The Graphics acceleration toggle's only write path. Saving and restarting are
// one call because the mode is chosen before whenReady above: a save with no
// restart would leave the saved value disagreeing with how this launch renders,
// which is what the old silent toggle did.
//
// Saved through the IPC context's manager, NOT windowConfigManager, for the
// reason the whenReady persist arm gives: registerAllIpc built a second
// ConfigManager that cached config.json, and its next save (window bounds on
// the way out) would rewrite the file from that stale cache.
ipcMain.handle(IPC.GPU_HEALTH_SET_ACCELERATION, (_event, enabled: unknown): void => {
  if (typeof enabled !== 'boolean') throw new Error('setAccelerationAndRestart expects a boolean');
  const configManager = getOptionalIpcContext()?.configManager ?? windowConfigManager;
  // save() reports a failed write by returning false, not by throwing. A
  // restart after one would suspend every agent and come back in the old mode,
  // and the write-failure toast would be lost in the quit. Rejecting keeps the
  // app up so the user sees both.
  if (!configManager.save({ graphicsAccelerationEnabled: enabled, graphicsAccelerationOffBy: enabled ? null : 'user' })) {
    throw new Error('Graphics acceleration could not be saved');
  }
  restartApp();
});

// The display language's two calls. Registered here beside Graphics acceleration
// for the same reason: the language is loaded once at startup (initMainI18n in
// whenReady), so a change is a save plus a restart, and the restart path is this
// file's. The logic lives in i18n/language-handlers.ts.
ipcMain.handle(IPC.LANGUAGE_GET_INFO, (): LanguageInfo => readLanguageInfo({
  activeLocale: getActiveLocale(),
  config: (getOptionalIpcContext()?.configManager ?? windowConfigManager).load(),
  systemLanguages: app.getPreferredSystemLanguages(),
}));

ipcMain.handle(IPC.LANGUAGE_SET_AND_RESTART, (_event, locale: unknown): void => {
  saveLanguageForRestart(getOptionalIpcContext()?.configManager ?? windowConfigManager, locale);
  restartApp();
});

// Dev only: the restart the renderer offers when main, preload or a worker on
// disk no longer matches the build running (the Restart notice and the root error
// screen). Under `npm start` scripts/dev.js rebuilds before it launches again.
// Registered only in a dev build, where `npm start` is the only way to run.
if (__KANGENTIC_DEV__) {
  ipcMain.handle(IPC.APP_RESTART, (): void => {
    restartApp();
  });
}

/** Restart Kangentic: after a setting that only applies at startup was saved, or
 *  when a dev build asks for its rebuilt code. */
function restartApp(): void {
  relaunchApp({
    isTest: process.env.NODE_ENV === 'test',
    devRestartFile: __KANGENTIC_DEV__ ? devRestartFileFrom(process.argv) : null,
    // A minimized dev window comes back minimized (#1302): restoring it would
    // take the user's foreground for a restart an agent asked for.
    devRestartInBackground: __KANGENTIC_DEV__ && Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isMinimized()),
    installPendingUpdateAndRelaunch: quitAndInstallIfUpdatePending,
    // From a Linux home copy this goes through the installed package.
    relaunch: () => app.relaunch(relaunchOptions()),
    quit: () => app.quit(),
    // sync-write-ok: dev.js looks for this file when Electron exits, so it
    // must be on disk before app.quit(). A throw rejects the invoke, and the
    // settings tab tells the user the restart did not happen.
    writeFile: (filePath, contents) => fs.writeFileSync(filePath, contents),
  });
}

// Set the Windows AppUserModelID. In packaged builds, this must match the appId
// in electron-builder.yml so Windows links the running process to the Start Menu
// shortcut icon. In dev, this AUMID serves toasts only. Electron gives it an
// unbranded shortcut, so dev windows take their own ID from applyDevTaskbarIdentity.
app.setAppUserModelId(
  app.isPackaged ? 'com.kangentic.app' : DEV_PROCESS_AUMID
);

const appLaunchTime = Date.now();
const isEphemeral = process.argv.includes('--ephemeral');
const isE2ETest = process.env.NODE_ENV === 'test';

// Dev-only: the original task's label (`#<id> - <title>`) for a `/preview` window,
// resolved once from the real parent project DB (the preview clones never contain it).
// Surfaced to the renderer via additionalArguments so the title bar can identify the task
// both clones belong to, and reused verbatim as the OS window title so the taskbar
// thumbnail says the same thing. Memoized; null outside dev-preview or when resolution
// misses (graceful).
let cachedPreviewTaskTitle: string | null | undefined;
function getPreviewTaskTitle(): string | null {
  if (cachedPreviewTaskTitle === undefined) {
    // `--cwd` is the usual source, but `/preview --fresh` deliberately omits it so the app
    // opens on the Welcome Screen with no project - which used to drop the title pill and
    // leave a fresh preview window unidentifiable next to the others. The app still RUNS
    // from inside the worktree either way, so fall back to the process cwd and then the
    // app path. Resolution is a pure path/DB lookup, so trying several costs nothing and
    // each one independently returns null when it does not look like a worktree.
    const worktreeCandidates = __KANGENTIC_DEV__ && isEphemeral
      ? [getCwdArg(), process.cwd(), app.getAppPath()]
      : [];
    cachedPreviewTaskTitle = worktreeCandidates.reduce<string | null>(
      (resolved, candidate) => resolved ?? (candidate ? resolvePreviewTaskLabel(candidate) : null),
      null,
    );
  }
  return cachedPreviewTaskTitle;
}

// Whose page the guest being attached is. Electron builds the guest right after
// `will-attach-webview` returns, in the same turn, so its `web-contents-created`
// is the next one for a webview. Every attach writes it, null included, so an
// attach that never built a guest cannot hand its owner to the next one.
let attachingGuestOwner: BrowserGuestOwner | null = null;

// Harden any <webview> tags attached to the renderer (embedded browser pane).
// `will-attach-webview` fires before the webview is created and lets us
// strip dangerous webPreferences and validate the initial src. The
// per-contents handlers below run after attach, on the webview's own
// webContents.
//
// - Strip nodeIntegration and any preload script the renderer attempts to set.
// - Force contextIsolation + sandbox.
// - Allow only http(s): src URLs; deny file://, chrome://, kangentic:// etc.
// - Deny window.open() inside the embedded page (popups become no-ops).
// - Deny in-webview navigations to non-http(s) schemes.
// - Capture F5 / Ctrl+R / Cmd+R for reload (parent-renderer keydown can't see
//   webview keystrokes - they fire inside the webview's own webContents).
app.on('web-contents-created', (_event, contents) => {
  // will-attach-webview fires on the HOST contents, before the webview attaches.
  // Strip webPreferences and validate src here.
  contents.on('will-attach-webview', (_attachEvent, webPreferences, params) => {
    delete (webPreferences as Record<string, unknown>).preload;
    attachingGuestOwner = takeGuestOwner(webPreferences as Record<string, unknown>);
    webPreferences.nodeIntegration = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
    webPreferences.webSecurity = true;
    // Runs the guest Session's preload (`src/preload/guest-preload.ts`) in every
    // iframe too, not only the top frame. The guest stays sandboxed, so this adds
    // no Node: measured on Electron 45, a page and its frames still read
    // `typeof process` and `typeof require` as undefined. Without it a same-origin
    // iframe's passkey autofill request opened Windows' dialog (decision 51). The
    // popup policy and the lane set the same value, and a popup MUST match its
    // opener's, or it gets its own process and `window.opener` is null.
    webPreferences.nodeIntegrationInSubFrames = true;
    // Electron must not draw its own JavaScript dialog for a guest, because
    // the CDP driver already answers them (`cdp.ts`, `Page.enable` +
    // `Page.javascriptDialogOpening`). Measured on Electron 41: BOTH fire.
    // The page got its answer from CDP and carried on, while Electron left a
    // native "Really delete?" box on screen whose OK and Cancel then did
    // nothing - the answer was already given. So the box was not merely
    // redundant, it was a lie about what the page would do, and the user had
    // to dismiss one per dialog.
    //
    // Suppressing it here rather than in the driver because this is Electron's
    // own delegate, which the CDP interception does not sit in front of.
    webPreferences.disableDialogs = true;
    // Zoom belongs to the pane, not to the site. In Electron's default mode a
    // zoom is stored PER ORIGIN within the partition, so a zoom in one task's
    // pane (or the viewport fit an agent applied there) changed every other
    // pane, pop-out and lane showing the same dev server, and a cross-origin
    // navigation silently dropped the zoom the toolbar still displayed.
    // Measured on 44.5.1 with a live guest pair: 'isolated' keeps a 0.5 zoom
    // out of a second guest on the same origin, keeps the pane's zoom across
    // reload and same- and cross-origin navigation, and Ctrl+wheel still steps
    // exactly once through the zoom-changed handler below (identical to the
    // default mode).
    webPreferences.zoomMode = 'isolated';

    let allowed: boolean;
    try {
      const parsed = new URL(params.src);
      allowed = parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
      allowed = false;
    }
    if (!allowed) {
      // Replacing src (rather than preventing the attach) keeps the
      // <webview> mounted but blank, which is easier for the renderer to
      // recover from than a thrown attach error.
      params.src = 'about:blank';
    }
  });

  // Non-webview contents (the main window, and any pop-out window - both fire
  // web-contents-created) get the shared external-window-open policy (see
  // createExternalWindowOpenHandler for the full rationale).
  if (contents.getType() !== 'webview') {
    contents.setWindowOpenHandler(createExternalWindowOpenHandler((url) => shell.openExternal(url)));
    return;
  }

  // A crash in this guest is the user's page, not our UI, even if the guest is
  // destroyed by the time the SDK asks (renderer-classification.ts).
  markBrowserGuestWebContents(contents.id);
  // Why the page stopped, for the `page-crashed` refusal a drive gets (guest-crash-state.ts).
  trackGuestCrash(contents);

  // The Artifacts view's canvas viewer (#1370) is a webview too, but not a
  // Browser pane: no pane tool shortcut is its, and it zooms its own canvas.
  // Electron hands back one Session per partition, so identity tells them apart.
  const isArtifactViewerGuest = contents.session === session.fromPartition(ARTIFACT_VIEWER_PARTITION);
  // Its crash is filed apart from a crash in the user's own page.
  if (isArtifactViewerGuest) markArtifactViewerWebContents(contents.id);

  // A guest for a surface an agent controls (`open_pane` mounting it, a pop-out
  // or dock re-creating it, a pane reclaiming a lane) is armed HERE, at
  // construction, before `did-attach` loads the first `src`. A pane only a
  // person has used is never armed, so it has no debugger attached. See
  // `browser/passkey-guard.ts`.
  bindGuestOwner(contents, attachingGuestOwner);
  attachingGuestOwner = null;
  if (isGuestUnderAgentControl(contents)) void armGuest(contents, 'created');

  // Forward the guest's mouse BACK / FORWARD buttons to the host renderer.
  //
  // A guest is an out-of-process frame and consumes the mouse outright: measured
  // on a live guest, one real back-button press produced 31 events inside the
  // page and ZERO on the host window. So while the page has focus, no renderer
  // listener can see the button that push-to-talk and back-navigation both live
  // on - both were simply dead there.
  //
  // `input-event` is the hook that does see it, and it reports a real
  // mouseDown/mouseUp PAIR for `button: 'back'` (measured: a 1534ms hold), which
  // is what makes push-to-HOLD work rather than only a one-shot toggle. It is
  // observational - there is no `preventDefault` - so the page still receives the
  // button too. That is acceptable: Chromium does not navigate a `<webview>` on
  // it (verified), which is why back-navigation had to be built by hand at all.
  //
  // `mouseLeave` releases anything still held. Also measured: a press whose
  // pointer left the webview before release reported the DOWN and never an UP,
  // which without this would strand dictation recording forever.
  //
  // A DESTROYED guest is the other way an UP goes missing - closing the pane
  // mid-hold takes the only thing that could report the release with it. That
  // matters more than it looks: `useDictation` is mounted once per window (the
  // main window and each pop-out), so a missing UP leaves that window's
  // `activeRef` true and the microphone open, and every later press there is
  // then swallowed by its own re-entrancy guard until dictation is toggled off
  // and on again. The host may be a pop-out: a popped-out pane's guest reports
  // to the pop-out's renderer, which runs its own hook. `releaseHost` exists
  // because `hostWebContents` is unreachable once `destroyed` has fired, so the
  // last host that took a send is remembered while it still can be.
  const heldGuestButtons = new Set<'back' | 'forward'>();
  let releaseHost: Electron.WebContents | null = null;
  const sendGuestMouseButton = (button: 'back' | 'forward', phase: 'down' | 'up'): void => {
    const host = contents.hostWebContents;
    if (!host || host.isDestroyed()) return;
    releaseHost = host;
    host.send(IPC.BROWSER_GUEST_MOUSE_BUTTON, {
      webContentsId: contents.id,
      button,
      phase,
      // Stamped in MAIN. The renderer measures tap-vs-hold from these, and its
      // own clock is congested by the very work a press kicks off (mic
      // permission, engine start, AudioWorklet load), which would inflate a tap
      // into a hold.
      at: Date.now(),
    });
  };

  // The person pressing in the page takes it back from the agent: the debugger
  // comes off, and their passkey sign-ins reach the OS again. A no-op during a
  // drive and on a guest with nothing attached. Released before the page gets the
  // press, so before the click that would ask for a passkey. `input-event` below
  // cannot do this: measured on a live guest, a press inside a cross-origin
  // iframe (a CAPTCHA's checkbox, an embedded sign-in) never reaches it, and
  // reaches this one. See `browser/passkey-guard.ts`.
  contents.on('before-mouse-event', (_beforeMouseEventHandle, mouse) => {
    if (mouse.type === 'mouseDown') releaseAgentControl(contents);
  });

  contents.on('input-event', (_inputEventHandle, input) => {
    // Only `button` is widened. Electron types it `'left'|'middle'|'right'`,
    // which the runtime payload contradicts (see the channel comment); `type` is
    // already a correct literal union and stays checked.
    const event = input as Electron.InputEvent & { button?: string };
    if (event.type === 'mouseLeave') {
      for (const held of heldGuestButtons) sendGuestMouseButton(held, 'up');
      heldGuestButtons.clear();
      return;
    }
    const button = event.button === 'back' ? 'back' : event.button === 'forward' ? 'forward' : null;
    if (!button) return;
    if (event.type === 'mouseDown') {
      heldGuestButtons.add(button);
      sendGuestMouseButton(button, 'down');
    } else if (event.type === 'mouseUp') {
      heldGuestButtons.delete(button);
      sendGuestMouseButton(button, 'up');
    }
  });

  // Popups from the pane: allowed, hardened, and chromed with their real origin.
  // Denying them outright made every popup-based sign-in (OAuth on most SaaS
  // apps) present as a dead button. See docs/architecture/embedded-browser/decision-log.md, decisions 10 to 12
  // for what the allow costs and how each cost is paid.
  //
  // The budget lives in THIS closure so it dies with the guest: a runaway page
  // cannot spawn OS windows without bound, and a pane that closes takes its
  // counter with it rather than leaking a permanently-exhausted budget.
  // Counts popups GRANTED, not popups materialized. `onPopupOpened` runs from
  // `did-create-window`, which is after the open handler has already answered -
  // so a page calling `window.open` several times in a row would clear a
  // materialized-count check every time and blow straight past the cap. The
  // grant is the thing being rationed, so the grant is what is counted.
  let grantedPopupCount = 0;
  const popupPolicy: WebviewPopupPolicy = {
    guestSession: contents.session,
    resolveParentWindow: () => BrowserWindow.fromWebContents(contents.hostWebContents ?? contents),
    hasPopupBudget: () => grantedPopupCount < MAX_LIVE_POPUPS_PER_PANE,
    isAgentDriving: () => isAgentDriving(contents.id),
    onPopupGranted: () => { grantedPopupCount += 1; },
    onPopupOpened: (popupWindow) => {
      // Released when the window goes, so a user closing a sign-in window frees
      // its slot. A grant that never becomes a window (denied downstream, or a
      // navigation that never happens) is the one case that leaks a slot until
      // the pane closes, which is acceptable for a runaway guard.
      popupWindow.once('closed', () => {
        grantedPopupCount = Math.max(0, grantedPopupCount - 1);
      });
    },
    showSignInRefusalPrompt: (popupWindow, refusal) => {
      const provider = refusal.provider;
      void dialog.showMessageBox(popupWindow, {
        type: 'warning',
        title: translateText(msg`${{ provider }} returned a sign-in error`),
        message: translateText(msg`${{ provider }} would not complete this sign-in.`),
        detail: translateText(msg`${{ provider }} blocks sign-in from apps that embed a browser, which is the usual cause here. You can open the sign-in page in your default browser, but signing in there does not sign you in inside this pane. To use the pane itself, sign in with a different method on that site.`),
        buttons: [translateText(msg`Open in default browser`), translateText(msg`Close`)],
        defaultId: 0,
        cancelId: 1,
      }).then(({ response }) => {
        if (response !== 0) return;
        if (!isAllowedExternalUrl(refusal.signInUrl, EXTERNAL_OPEN_SCHEMES)) return;
        shell.openExternal(refusal.signInUrl).catch((openError) => {
          console.warn(`[WINDOW_OPEN] shell.openExternal failed for ${refusal.signInUrl}`, openError);
        });
      }).catch((dialogError) => {
        // `.catch`, not a bare `void`: showMessageBox REJECTS when its parent
        // window is destroyed while the box is still up (closing the popup, or
        // the pane, mid-prompt). Unhandled, that reaches the process-level
        // rejection handler and is reported as an `app_error` telemetry event,
        // turning an expected outcome into crash signal. Same reasoning as
        // `createExternalWindowOpenHandler` in window-open-policy.ts.
        console.warn('[WINDOW_OPEN] sign-in refusal dialog failed', dialogError);
      });
    },
  };

  contents.setWindowOpenHandler(createWebviewWindowOpenHandler(popupPolicy));

  // ORDERING, load-bearing. `did-create-window` fires on the EMBEDDER after
  // `web-contents-created` has already fired for the popup - and because a
  // popup's `getType()` is 'window', not 'webview', that handler has already
  // given it `createExternalWindowOpenHandler`. This runs later and
  // `setWindowOpenHandler` is a setter, so the webview policy wins. Do not move
  // popup hardening earlier. The consolation is that a popup which somehow never
  // reaches here still cannot spawn a bare chrome-less window.
  //
  // Our popup is sandboxed, so Electron passes the guest webContents in rather
  // than navigating first: listeners attached here land before its first
  // navigation.
  contents.on('did-create-window', (popupWindow, popupDetails) => {
    console.log(`[BROWSER_POPUP] pane webContents=${contents.id} opened a popup for ${popupDetails.url}`);
    hardenWebviewPopupWindow(popupWindow, popupDetails.url, popupPolicy);
  });

  // Deny permission requests (camera, mic, geolocation, notifications, ...) on
  // the embedded pane, and save downloads to the OS Downloads folder rather than
  // opening Chromium's native save dialog (which can block an agent-driven pane).
  // The pane is for viewing dev servers, which need none of these permissions,
  // and agent-driven navigation could otherwise reach a page that auto-prompts.
  // (docs/architecture/embedded-browser/decision-log.md, items 5, 13 and 14.) Both handlers read one
  // predicate, and both install on the SESSION, so the popups above - which share
  // the guest's Session object - inherit them. The lane manager installs the
  // same policy on an offscreen lane's Session, which never reaches this branch.
  installEmbeddedBrowserSessionPolicy(contents.session);

  // The URL comes from the event's details: Electron 44 deprecates the
  // positional `url` argument.
  contents.on('will-navigate', (navigationEvent) => {
    try {
      const parsed = new URL(navigationEvent.url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        navigationEvent.preventDefault();
      }
    } catch {
      navigationEvent.preventDefault();
    }
  });

  contents.on('before-input-event', (inputEvent, input) => {
    if (input.type !== 'keyDown') return;

    // THE USER IS TYPING WHILE AN AGENT DRIVES THIS PANE.
    //
    // A CDP click hands the guest real focus as a side effect, so for the length
    // of a drive the user's keystrokes would go into the page - text flowing out
    // of their terminal and into a web form, which is the kind of thing that
    // costs trust permanently.
    //
    // An event arriving here during a drive is the USER'S, because CDP input does
    // not travel this path. Validated on Electron 41 against a live guest with a
    // positive control in the log itself: across a 120-round drive (~3400
    // dispatched keys) this handler fired ZERO times, while the user's own
    // `Shift` and `Control` presses came through it during the same runs.
    //
    // An earlier attempt to attribute each key individually was built on the
    // opposite reading and removed once the control proved it wrong. Do not
    // reintroduce per-key attribution without re-running that measurement - the
    // instrument needs its own positive control, since an empty log otherwise
    // reads identically to a broken logger.
    // See `.claude/rules/agent-driven-focus.md`.
    if (isAgentDriving(contents.id)) {
      // Never touch input mid-composition. An IME (Chinese, Japanese, Korean,
      // and dead keys on many European layouts) builds a character over several
      // keystrokes that only mean something to the composition session, and
      // `preventDefault` on one of them corrupts the sequence. There is also
      // nothing sensible to forward: the composed result arrives separately, not
      // as `input.key`. Letting these through means a composing user's text can
      // reach the page during a drive - narrower and far more recoverable than
      // breaking text entry for everyone who uses an IME.
      if (input.isComposing) return;

      inputEvent.preventDefault();
      const encoded = encodeTerminalKey({
        key: input.key,
        control: input.control,
        alt: input.alt,
        meta: input.meta,
        shift: input.shift,
      });
      const hostWindow = BrowserWindow.fromWebContents(contents.hostWebContents ?? contents);
      if (encoded !== null && hostWindow && !hostWindow.isDestroyed()) {
        hostWindow.webContents.send(IPC.BROWSER_USER_KEY_DURING_DRIVE, contents.id, encoded);
      }
      return;
    }

    // A key the PERSON typed into the page (the drive branch above has returned):
    // they are taking it back, so their passkey sign-ins reach the OS again.
    releaseAgentControl(contents);

    // A live link board's page in the Artifacts view (#1370 [41]) is no pane:
    // none of the pane's tools is its, and its Escape leaves live. The key never
    // reaches the renderer from a guest, so main sends it to the host window.
    const liveLinkGuest = isLiveLinkGuest(contents.id);
    if (liveLinkGuest && input.key === 'Escape' && !input.isComposing) {
      inputEvent.preventDefault();
      const liveLinkHostWindow = BrowserWindow.fromWebContents(contents.hostWebContents ?? contents);
      if (liveLinkHostWindow && !liveLinkHostWindow.isDestroyed() && !liveLinkHostWindow.webContents.isDestroyed()) {
        liveLinkHostWindow.webContents.send(IPC.ARTIFACTS_LIVE_LINK_ESCAPE, contents.id);
      }
      return;
    }

    // The Browser pane Mark shortcut typed into the page.
    // A key the guest holds never reaches the app's document, so the pane's own
    // listener cannot see it: right after a click in the page, Mark would not
    // answer its key. The page never gets it either, so a menu it has open
    // stays open to be marked.
    const paneShortcut = isArtifactViewerGuest || liveLinkGuest ? null : guestShortcutFor(input, process.platform);
    if (paneShortcut) {
      inputEvent.preventDefault();
      const shortcutHostWindow = BrowserWindow.fromWebContents(contents.hostWebContents ?? contents);
      if (shortcutHostWindow && !shortcutHostWindow.isDestroyed()) {
        shortcutHostWindow.webContents.send(IPC.BROWSER_PANE_SHORTCUT, contents.id, paneShortcut);
      }
      return;
    }

    const isF5 = input.key === 'F5';
    const isCtrlR = (input.control || input.meta) && (input.key === 'r' || input.key === 'R');
    if (isF5 || isCtrlR) {
      inputEvent.preventDefault();
      contents.reload();
    }
  });

  // Ctrl+wheel inside the webview: Electron emits `zoom-changed` on the
  // guest webContents as a request - the host must actually apply the zoom.
  // Without this, Ctrl+wheel in the embedded browser does nothing (the event
  // is documented on WebContents, NOT on the <webview> DOM tag, so a
  // renderer-side listener never fires). We respond with a smooth ~10% step
  // (Chrome-like), clamp to MIN_ZOOM..MAX_ZOOM, and notify the renderer so
  // the toolbar % stays in sync. A pane's popups apply the same step in
  // hardenWebviewPopupWindow (window-open-policy.ts).
  contents.on('zoom-changed', (_zoomEvent, zoomDirection) => {
    // The viewer zooms its canvas itself; a Ctrl+wheel its page did not take
    // (over a live board) must not scale the whole viewer.
    if (isArtifactViewerGuest) return;
    const clampedFactor = wheelZoomTarget(contents.getZoomFactor(), zoomDirection);
    contents.setZoomFactor(clampedFactor);
    // Route the zoom readout to the window that actually HOSTS this webview guest - the
    // main window for the in-app pane, or a pop-out window for a detached Browser pane -
    // so the pop-out's toolbar % stays synced with Ctrl+wheel zoom. Sending to mainWindow
    // unconditionally would leave a popped-out pane's readout stale (its BrowserPane is
    // the only listener, and the main window's in-app pane is unmounted while popped out).
    const hostWindow = BrowserWindow.fromWebContents(contents.hostWebContents ?? contents);
    if (hostWindow && !hostWindow.isDestroyed()) {
      // Carry the guest's own id: one window can host SEVERAL Browser panes (a
      // second task's window, or a pane retained for a backgrounded project), and
      // a factor-only broadcast makes every one of them adopt a zoom the user
      // applied to just one.
      hostWindow.webContents.send(IPC.BROWSER_ZOOM_CHANGED, clampedFactor, contents.id);
    }
  });

  // Keep the browser-pane registry honest from the guest's own lifecycle.
  // The renderer registers/unregisters each pane (it knows the taskId), but a
  // hard reload can skip the renderer's unmount cleanup, so the guest's own
  // `destroyed` is the reliable removal signal and `did-navigate` keeps the
  // tracked URL fresh without a renderer round-trip. `contents.id` is the same
  // id the renderer reports via `getWebContentsId()`.
  //
  // The page closing ITSELF (`window.close()`, as a mail compose window does
  // after Send) is a closed tab, not a pane going away, and
  // `retirePageThatClosedItself` puts it away as one. `close` is not in
  // WebContents' typed event list. It is the same emit the `<webview>` tag's
  // documented `close` event is forwarded from. Measured on Electron 45.4.1,
  // removing the element and reloading its host each destroy the guest with no
  // `close`, so an unmount still gets its lane.
  (contents as NodeJS.EventEmitter).on('close', () => retirePageThatClosedItself(contents.id));
  contents.on('destroyed', () => {
    browserPaneRegistry.unregisterByWebContentsId(contents.id);
    forgetLiveLinkGuest(contents.id);
    // Release anything still held, for the same reason `mouseLeave` does: a
    // press the guest can no longer report an UP for would otherwise strand
    // dictation recording. `contents.id` is read here already, so it survives
    // the teardown; `hostWebContents` does not, hence the remembered host.
    if (heldGuestButtons.size === 0 || !releaseHost || releaseHost.isDestroyed()) return;
    for (const held of heldGuestButtons) {
      releaseHost.send(IPC.BROWSER_GUEST_MOUSE_BUTTON, {
        webContentsId: contents.id,
        button: held,
        phase: 'up',
        at: Date.now(),
      });
    }
    heldGuestButtons.clear();
  });
  contents.on('did-navigate', (_navigationEvent, navigatedUrl) => {
    browserPaneRegistry.updateUrlByWebContentsId(contents.id, navigatedUrl);
  });
});

// Route the "an agent is driving this guest" signal to the window that HOSTS the
// guest - the main window for a docked pane, a pop-out window for a detached one
// - exactly as the zoom readout above is routed, and for the same reason: the
// pane that has to restore focus lives in that renderer, not necessarily in the
// main one. See `.claude/rules/agent-driven-focus.md`.
//
// The active edge carries the reason the owner's agent gave in its last
// `kangentic_browser_open_pane`, so the pane's label reads "Agent is <reason>"
// for exactly as long as the agent drives (decision 46).
//
// An offscreen page has no pane to tell, so its edges go out with the offscreen
// set instead, which every window's Browser button reads.
setAgentInputSender((guest, active) => {
  if (guest.isDestroyed()) return;
  announceLaneDrive(guest.id);
  const hostWindow = BrowserWindow.fromWebContents(guest.hostWebContents ?? guest);
  if (!hostWindow || hostWindow.isDestroyed()) return;
  hostWindow.webContents.send(IPC.BROWSER_AGENT_INPUT, guest.id, active, agentInputReason(guest.id, active));
});

// Routed exactly as the two above are, and for the same reason: a detached
// pane's chip lives in the pop-out window's renderer, not the main one. A LANE
// has no host window at all and `fromWebContents` on its own offscreen guest
// resolves the lane window, whose renderer has no pane to tell - the send is a
// harmless no-op there, which is correct, since nobody is looking at a lane.
setViewportOverrideSender((guest, override) => {
  if (guest.isDestroyed()) return;
  const hostWindow = BrowserWindow.fromWebContents(guest.hostWebContents ?? guest);
  if (!hostWindow || hostWindow.isDestroyed()) return;
  hostWindow.webContents.send(
    IPC.BROWSER_VIEWPORT_OVERRIDE,
    guest.id,
    override
      ? {
          mechanism: override.mechanism,
          requested: override.requested,
          measured: override.measured,
          deviceScaleFactor: override.deviceScaleFactor,
          appliedAt: override.appliedAt,
        }
      : null,
  );
});

// Enforce single instance -- prevents manual double-launches from spawning
// duplicate windows. Ephemeral instances (worktree previews) and E2E test
// instances skip this so they can coexist with a running dogfooding app.
if (!isEphemeral && !isE2ETest) {
  const gotTheLock = app.requestSingleInstanceLock();
  if (!gotTheLock) {
    app.exit(0);
  } else {
    // Linux: whether this is the installed package or a version it started from the
    // home folder. Before any agent starts, since it decides the script paths they get.
    if (process.platform === 'linux' && app.isPackaged) initHomeInstall();

    // Sentry DESKTOP-J: this used to be a bare `if (mainWindow)`. The 'closed'
    // handler never nulled the variable, so after the window closed it held a
    // DESTROYED BrowserWindow, isMinimized() threw, and the throw escaped a raw
    // Electron event handler with nothing below it to catch. The decision is in
    // startup-gate.ts so it can be unit-tested; see its docblock for why the
    // three checks are ordered the way they are.
    app.on('second-instance', () => {
      const action = decideSecondInstanceAction({
        hasLiveWindow: Boolean(mainWindow && !mainWindow.isDestroyed()),
        shuttingDown: isShuttingDown(),
        startupComplete: isStartupComplete(),
      });
      if (action === 'ignore') return;
      if (action === 'focus') {
        if (mainWindow!.isMinimized()) mainWindow!.restore();
        // The window is constructed with `show: false` and only shown from
        // 'ready-to-show', so for the first seconds of a cold start it is live
        // and INVISIBLE. focus() alone there makes the user's second launch do
        // nothing they can see - the same dead outcome as the crash, minus the
        // Sentry event. backgroundColor is set at construction, so showing
        // early paints the theme colour rather than a white flash, and
        // 'ready-to-show' still runs its own maximize()/show() afterwards.
        if (!mainWindow!.isVisible()) mainWindow!.show();
        mainWindow!.focus();
        return;
      }
      // The app outlived its window. Off macOS that is a fault: window-all-closed
      // quits, so reaching here means a browser lane survived the 'closed' sweep
      // and held the window count above zero, leaving an invisible process still
      // holding the single-instance lock. Count it - recovering silently would
      // trade a visible crash for a hidden lane leak.
      //
      // On macOS it is the documented lifecycle instead (window-all-closed only
      // quits when platform !== 'darwin', below), so a user who closes the window
      // and relaunches lands here with nothing wrong. Reporting that as an
      // app_error would bury the real leak signal under the ordinary case.
      if (process.platform !== 'darwin') {
        trackEvent('app_error', {
          source: 'secondInstanceNoWindow',
          message: 'second-instance arrived with no live main window; rebuilding',
        });
      }
      rebuildMainWindow();
    });
  }
}

// Before any PTY exists: node-pty's Windows kill would otherwise fork a second
// Kangentic.exe, which lands in the 'second-instance' handler above.
skipConsoleListHelper();

let mainWindow: BrowserWindow | null = null;
// The window reads behind the `main_window`, `app_focused`, `background_for` and
// `focused_for` tags every Sentry event carries (`analytics/run-state-tags.ts`).
// Read when an event is sent. The blur stamp is what `background_for` counts
// from, and the focus stamp what `focused_for` counts from.
setRunStateSource({
  mainWindow: () => mainWindow,
  appFocused: () => BrowserWindow.getFocusedWindow() !== null,
});
app.on('browser-window-blur', () => noteAppBlur());
app.on('browser-window-focus', () => noteAppFocus());
// macOS: the App Nap opt-out held while an agent works (Sentry DESKTOP-63,
// DESKTOP-43). The pty host holds its own on the same activity changes
// (`pty-host-core.ts`), and the retrieval worker on main's begins and ends
// (`mirrorAppNapHold` below). koffi loads on darwin only, at the first begin or
// the self-check after the boot settles. Every event says whether it was held.
const appNapActivity = createAppNapActivity({
  platform: process.platform,
  loadKoffi: importKoffiForAppNap,
  reporter: appNapReporter,
});
setAppNapActivitySource(() => appNapActivity.state());
// macOS: the thermal state, read when an event is sent (Sentry DESKTOP-83).
registerThermalStateSource(powerMonitor, process.platform);
let appNapHolder: AppNapHolder | null = null;
let activateAllProjectsTimer: ReturnType<typeof setTimeout> | null = null;
let mcpServerHandle: McpHttpServerHandle | null = null;
// Whether the whenReady body has finished DECIDING mcpServerHandle. The handle
// itself is null both before startup runs startMcpHttpServer and after that
// call fails, so "unresolved" is not observable from the value alone. Only this
// flag separates the two, and createWindow must never run while it is false:
// registerAllIpc would build an IpcContext that can never reach the MCP server,
// and only repairs itself if some later call passes a truthy handle.
let mcpServerSettled = false;
let heartbeatInterval: ReturnType<typeof setInterval> | null = null;
let runUptimeCheckpointInterval: ReturnType<typeof setInterval> | null = null;
// Dev only: the previous run's ending is logged once per launch, not again for
// a window rebuilt on macOS activate or a second-instance launch.
let previousRunLogged = false;
// The background activation of every other project runs once per process, at
// the first renderer load. A reload (a Vite full reload, Ctrl+R) or a rebuilt
// window fires did-finish-load again, but main's sessions and boards outlive
// the renderer, so a second pass would only replay startup recovery against
// live boards (docs/architecture/sessions/crash-recovery.md, step 8).
let backgroundActivationScheduled = false;
let stopHostMemorySampler: (() => void) | null = null;
let stopDescriptorTableProbe: (() => void) | null = null;
// DESKTOP-16 bounded-reload guard for the main window's render-process-gone
// handler below. See renderer-recovery.ts for why the decision logic lives
// in its own testable module rather than inline here.
const rendererReloadGate = createRendererReloadGate();

// Parse --cwd=<path> from command line args
function getCwdArg(): string | null {
  for (const arg of process.argv) {
    if (arg.startsWith('--cwd=')) {
      return arg.slice(6);
    }
  }
  return null;
}

// Re-export for external consumers (e.g. updater module)
export { resolveIconPath } from './window-utils';

const createWindow = () => {
  // Unreachable while the startup gate holds: the call sites are the whenReady
  // body (once) and rebuildMainWindow, whose own two callers (activate,
  // second-instance) are each gated on there being no live window. Kept because
  // the failure it prevents is severe and silent - a second BrowserWindow
  // orphans the first, which holds getAllWindows() above zero forever, so
  // window-all-closed never fires, before-quit never runs, and
  // syncShutdownCleanup never kills PTYs, suspends session records, or closes
  // DBs (the same trap described at the 'closed' handler below). Report rather
  // than throw, and sit above phase() so the early return cannot leave a
  // startup phase unclosed.
  //
  // Returning without assigning mainWindow is safe for every caller: this
  // branch is taken only WHEN a live window exists, so rebuildMainWindow's
  // `mainWindow!` still holds and it simply re-points the updater/announcements
  // refs at the window it already had.
  if (mainWindow && !mainWindow.isDestroyed()) {
    console.error('[APP] createWindow called with a live main window; ignoring');
    trackEvent('app_error', {
      source: 'duplicateCreateWindow',
      message: 'createWindow called while a live main window already existed',
    });
    return;
  }

  phase('createWindow');
  const isTest = process.env.NODE_ENV === 'test';

  const iconPath = resolveIconPath();
  const iconImage = nativeImage.createFromPath(iconPath);

  const savedBounds = resolveWindowBounds();

  // Dev-preview only: resolve once (memoized) so the additionalArguments spread below reads a
  // single local instead of calling getPreviewTaskTitle() twice (and dropping the non-null `!`).
  const previewTaskTitle = __KANGENTIC_DEV__ && isEphemeral ? getPreviewTaskTitle() : null;

  mainWindow = new BrowserWindow({
    icon: iconImage,
    ...(savedBounds ? savedBounds : { width: 1400, height: 900 }),
    // 964 = the 900 the chrome rows were sized against plus the 64px app rail
    // (`APP_RAIL_WIDTH_PX`), so a 400px project panel still leaves the board
    // toolbar its 495px floor (`board/toolbar-collapse.ts`).
    minWidth: 964,
    minHeight: 600,
    backgroundColor: resolveBackgroundColor(),
    show: false,
    titleBarStyle: 'hidden',
    ...(process.platform === 'darwin' ? { trafficLightPosition: { x: 12, y: 12 } } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // Enable <webview> for the embedded browser side-pane in the task-detail
      // window. Hardened via the will-attach-webview hook below.
      webviewTag: true,
      // Surface boot flags to the renderer (read in preload via process.argv).
      // --kangentic-error-reporting mirrors main's single Sentry decision so the
      // renderer-side Sentry.init() can never disagree with it. The ephemeral-preview
      // flag (and, when resolvable, the original task title) is set ONLY in
      // dev-preview mode (`--ephemeral`), so the dev TestHarness and the preview title
      // stay out of the regular `npm start` dogfood. The title is base64-encoded so a
      // value with spaces / `:` / `/` survives command-line round-tripping intact.
      // The locale lets the renderer load its catalog before the first render.
      additionalArguments: [
        localeArgument(),
        ...(isErrorReportingActive() ? ['--kangentic-error-reporting'] : []),
        ...(__KANGENTIC_DEV__ && isEphemeral
          ? [
              '--kangentic-ephemeral',
              ...(previewTaskTitle
                ? [`--kangentic-preview-task-title=${Buffer.from(previewTaskTitle, 'utf-8').toString('base64')}`]
                : []),
            ]
          : []),
      ],
    },
  });

  // The renderer's console output reaches the log file only through this
  // (see mirrorRendererConsole).
  mirrorRendererConsole(mainWindow.webContents);

  /**
   * THIS window, for the deferred callbacks below.
   *
   * A listener body that reads the module-level `mainWindow` reads it at EVENT
   * time, not registration time, so after a rebuild it resolves to whichever
   * window is current rather than the one the listener was attached to. That is
   * unreachable today (createWindow refuses to run while a live window exists,
   * and a destroyed window fires nothing), but it is a real hazard now that two
   * gated paths can rebuild, and the non-null assertions it forced were load
   * bearing on that same unreachability.
   *
   * Liveness checks that genuinely mean "is there a current window at all"
   * (saveBounds, the pop-out push, did-finish-load's synchronous setTitle)
   * deliberately keep reading the module variable.
   *
   * A send that RESUMES after an await is not one of those, however current the
   * window looked when the listener started: the module variable can have been
   * nulled by 'closed' and reassigned by a rebuild while the await was pending,
   * so the push would land in the new window's renderer, which is running its
   * own preload and will announce its own result. The two post-await sends
   * below (PROJECT_PATH_MISSING, PROJECT_AUTO_OPENED) therefore use this
   * capture and check isDestroyed on it.
   */
  const createdWindow = mainWindow;

  // Explicitly set icon for Windows/Linux taskbar
  if (process.platform !== 'darwin') {
    mainWindow.setIcon(iconImage);
  }
  applyDevTaskbarIdentity(mainWindow);

  // Set macOS dock icon in dev mode (packaged apps use Info.plist icon automatically)
  if (process.platform === 'darwin' && !app.isPackaged) {
    app.dock?.setIcon(iconImage);
  }

  // Enable DevTools shortcuts in development (F12, Ctrl+Shift+I)
  if (!app.isPackaged) {
    mainWindow.webContents.on('before-input-event', (_event, input) => {
      if (input.type === 'keyDown') {
        const isF12 = input.key === 'F12';
        const isCtrlShiftI =
          input.control && input.shift && input.key.toLowerCase() === 'i';
        if (isF12 || isCtrlShiftI) {
          createdWindow.webContents.toggleDevTools();
        }
      }
    });
  }

  mainWindow.once('ready-to-show', () => {
    mark('ready_to_show');
    // Dev-only: a preview an agent launched opens minimized and never activated,
    // so it cannot take the foreground from whatever the user is doing (#1302).
    // `showMinimizedInactive` explains why this is not Electron's `minimize()`.
    // CDP input and the dev bridge's captures (held by `holdGuestRendering`)
    // still work on it. The user's first restore shows it at its saved bounds.
    // dev.js passes the flag on a background launch, and on a restart asked
    // for while the window was minimized
    // (`devRestartInBackground` in restartApp); a restart of a window the user
    // restored shows normally.
    if (__KANGENTIC_DEV__ && process.argv.includes(BACKGROUND_LAUNCH_ARG)) {
      void showMinimizedInactive(createdWindow);
      return;
    }
    if (!isTest && (!savedBounds || savedBounds.maximized)) {
      createdWindow.maximize();
    }
    createdWindow.show();
    // Linux: this version opened, so the package that started it can stop waiting.
    confirmRunningVersion();
  });

  // Debounced save of window bounds on move/resize
  let boundsTimer: ReturnType<typeof setTimeout> | null = null;
  const saveBounds = () => {
    if (boundsTimer) clearTimeout(boundsTimer);
    boundsTimer = setTimeout(() => {
      if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isMinimized()) return;
      // Prefer the app-canonical manager, exactly as the pop-out bounds writer
      // below does. ConfigManager.save() deep-merges into its OWN cached config
      // and rewrites the whole file, and windowConfigManager's cache is populated
      // at startup for resolveWindowBounds. Saving bounds through it therefore
      // writes a snapshot that predates every setting the renderer has written
      // since (through context.configManager), silently reverting them on the
      // next window move or resize. Caught because it clobbered
      // lastWhatsNewShownVersion, which made the post-update page reopen on a
      // later launch, but the same clobber applied to any setting changed after
      // launch.
      const boundsConfigManager = getOptionalIpcContext()?.configManager ?? windowConfigManager;
      if (mainWindow.isMaximized()) {
        boundsConfigManager.save({ windowMaximized: true });
      } else {
        const bounds = mainWindow.getBounds();
        boundsConfigManager.save({ windowBounds: bounds, windowMaximized: false });
      }
    }, 500);
  };
  mainWindow.on('move', saveBounds);
  mainWindow.on('resize', saveBounds);

  // Pop-out windows (usage stats, git changes, the Browser pane) share this window's
  // preload and Vite dev server. configure() is idempotent -- re-activate on macOS calls
  // createWindow() again and simply replaces the context.
  popOutWindowManager.configure({
    devServerUrl: MAIN_WINDOW_VITE_DEV_SERVER_URL ?? null,
    viteName: MAIN_WINDOW_VITE_NAME,
    preloadPath: path.join(__dirname, 'preload.js'),
    // Resolved lazily at bounds-save time (the IPC context is built after this call):
    // share the app-canonical ConfigManager so pop-out bounds writes never clobber
    // settings written through context.configManager. Mirrors the ctx-preferring idiom
    // in safeReadDeveloperFlag above.
    getConfigManager: () => getOptionalIpcContext()?.configManager ?? windowConfigManager,
    onOpenSetChanged: (openInstanceKeys) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(IPC.POPOUT_CHANGED, openInstanceKeys);
      }
    },
    // A warm (hidden, pre-built) pop-out is a window like any other, so none
    // is built once this window is going: built after the sweeps below, it
    // would be the invisible window that stops the app from quitting.
    canPrewarm: () => !!mainWindow && !mainWindow.isDestroyed() && !isShuttingDown(),
    // Dev only: a background-launched preview keeps its pop-outs minimized while
    // its main window is (#1302). A dogfood `npm start` never has the flag, so
    // a detached Command Terminal there still opens pop-outs normally.
    ...(__KANGENTIC_DEV__ && process.argv.includes(BACKGROUND_LAUNCH_ARG)
      ? { stayInBackground: previewStaysInBackground }
      : {}),
  });
  if (__KANGENTIC_DEV__ && process.argv.includes(BACKGROUND_LAUNCH_ARG)) {
    installBackgroundPreviewCheck(() => !!mainWindow && !mainWindow.isDestroyed() && mainWindow.isMinimized());
  }

  // Electron only fires window-all-closed at window-count zero, so closing the main
  // window while a pop-out is open would leave an orphan pop-out and never quit. Destroy
  // every pop-out synchronously when the MAIN window closes (not when a pop-out itself
  // closes -- this listener is scoped to mainWindow only) so the count reaches zero and
  // window-all-closed / app.on('activate') behave correctly either way.
  mainWindow.on('close', () => {
    popOutWindowManager.destroyAll();
  });

  // A release after the window lost OS focus lands anywhere and tells nobody, so
  // push-to-talk ends its hold here. Sent from this event rather than read off
  // DOM `window` blur, which also fires when a click moves focus into a Browser
  // pane guest, and a click into the page must never end a hold.
  mainWindow.on('blur', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(IPC.TRANSCRIBE_WINDOW_BLUR);
  });

  // Browser LANES are OS BrowserWindows too (offscreen and never shown, but
  // still counted by getAllWindows), so they hold the window count above zero
  // exactly like an orphan pop-out. That is worse here than for a pop-out: the
  // only caller of destroyAllLanes is syncShutdownCleanup, which runs from
  // before-quit, so a surviving lane blocks the very path that would have
  // cleaned it up. PTYs are never killed, session records never suspended, DBs
  // never closed, and on Windows the invisible orphan keeps the single-instance
  // lock so the next launch exits silently.
  //
  // On 'closed', NOT 'close', and the difference is load-bearing. Destroying the
  // window tears down its <webview> guests, each of which fires the registry's
  // guest-destroyed path -> the lane hand-off -> a BRAND NEW lane. That all
  // happens after 'close' handlers return, so sweeping there would be undone by
  // the very teardown that triggered it. 'closed' runs once the guests are
  // already gone.
  //
  // Sweeping here is necessary but NOT sufficient on its own, and this comment
  // used to claim otherwise ("created synchronously - openLane registers before
  // its first await"). That stopped being true when the lane opener grew a jar
  // seed: openLane now awaits BEFORE it constructs its window, so a lane whose
  // hand-off starts during this teardown is invisible to the sweep below and
  // would be built right after it. browser-lane-manager.ts closes that with a
  // sweep generation openLane re-checks after each await.
  //
  // The accepted cost: on macOS the app outlives its window, so this ends an
  // agent's lane when the user closes the window rather than quitting. That is
  // the deliberate trade - the alternative is a lane holding getAllWindows()
  // above zero, which makes app.on('activate') refuse to rebuild the window and
  // locks the user out of the app entirely.
  mainWindow.on('closed', () => {
    // Sentry DESKTOP-J. Without this the variable keeps a DESTROYED
    // BrowserWindow, so every bare `if (mainWindow)` in this file is a
    // truthiness check that passes and then throws "Object has been destroyed"
    // on the first method call. That is what killed the second-instance
    // handler; the did-finish-load title/auto-open sends had the same latent
    // bug. Nulling makes the plain check mean what it reads as.
    //
    // Cleared BEFORE destroyAllLanes(), and the ordering is free rather than
    // load bearing: nothing the sweep reaches reads this variable. Lane
    // teardown runs through the pane registry, and the hand-off it can trigger
    // is async (that is the whole point of the sweep generation described
    // above), so it resumes after this handler has returned, by which time the
    // variable is null either way. Clearing first only means no code added to
    // the sweep later can see the destroyed window.
    //
    // Identity-checked so a closing window can only ever clear ITS OWN
    // reference. Electron fires 'closed' during destroy and createWindow
    // refuses to build while a live window exists, so a stale 'closed' cannot
    // outlive a rebuild today - but an unconditional null here would blank a
    // freshly built window if that ever stopped holding.
    if (mainWindow === createdWindow) mainWindow = null;
    destroyAllLanes();
    // Again, after the 'close' sweep above: this window's renderer was still
    // alive between the two, and an ask from it in that gap could have had a
    // warm pop-out built. Nothing can ask now.
    popOutWindowManager.destroyAll();
  });

  // Windows has no powerMonitor 'shutdown' event (Linux/macOS only). An OS
  // shutdown/restart/log-off there is signaled via this BrowserWindow event
  // instead. Route it through the same synchronous shutdown flush as
  // before-quit / SIGINT/SIGTERM so a session killed by the OS still gets a
  // closing event instead of a stale one.
  //
  // Electron on this event: "Once this event fires, there is no way to prevent
  // the session from ending." So unlike the macOS/Linux powerMonitor path, this
  // quit cannot be held for the PTY exit-callback drain, and the flag disarms
  // it. That asymmetry is the whole reason the two routes are wired differently.
  //
  // Attached HERE, per window, rather than once in the whenReady body: a
  // rebuilt window (activate, or a second-instance that found no window) would
  // otherwise have no session-end hook at all, so a later logout would leave
  // osShutdownCannotBeDelayed false and the before-quit drain would hold the
  // quit during an OS shutdown - the one thing
  // .claude/rules/synchronous-shutdown.md says it never does.
  if (process.platform === 'win32') {
    mainWindow.on('session-end', () => {
      osShutdownCannotBeDelayed = true;
      // So a launch this quit ends reads as the OS's, not a person giving up.
      noteQuitBy('os');
      performShutdown();
    });
  }

  // Register IPC handlers early so speculative preloading (below) can use them.
  // Idempotent: on macOS dock re-activation, the guard in registerAllIpc()
  // updates the window reference without re-registering handlers.
  //
  // The handle must have SETTLED first, or the context is built with no route
  // to the MCP server. The startup gate guarantees that on every normal path;
  // the one exception is the degraded-startup escape hatch (the whenReady
  // .catch below), where a throw before the MCP block leaves it unsettled.
  // Report rather than throw: throwing here would destroy the very escape
  // hatch that produced this window.
  if (!mcpServerSettled) {
    console.error('[APP] createWindow ran before the MCP server handle settled');
    trackEvent('app_error', {
      source: 'createWindowBeforeMcpSettled',
      message: 'createWindow ran before startMcpHttpServer settled',
    });
  }
  // Before anything can spawn: background work that starts processes waits for
  // the launch to settle (boot-settle.ts). Idempotent, so a window rebuilt
  // later in the run does not start the wait over.
  beginBoot();
  registerAllIpc(mainWindow, mcpServerHandle);
  // Once per run: a dock re-activation runs createWindow again. Before the
  // speculative project open below, so no session's first activity is missed.
  if (!appNapHolder) {
    // The retrieval worker holds its own on main's edges (Sentry DESKTOP-63).
    const heldActivity = mirrorAppNapHold(appNapActivity, (held) => retrievalClient.setAppNapHeld(held));
    // A slow worker in a background app is left running unless the write lock is held (DESKTOP-63).
    retrievalClient.setWriteLockProbe(anotherConnectionHoldsWriteLock);
    appNapHolder = new AppNapHolder({ activity: heldActivity, reporter: appNapReporter });
    attachToSessionManager(appNapHolder, getSessionManager());
    // One begin and end in main, the pty host and the retrieval worker, which the packaged smoke reads.
    if (process.platform === 'darwin') {
      void whenBootSettled()
        .then(() => runAppNapSelfChecks(appNapActivity, undefined, requestRetrievalWorkerAppNapCheck))
        .catch((error: unknown) => appNapReporter.report(error, { tags: { stage: 'check' } }));
    }
  }
  // Stay awake (task #1241): once per run, since a dock re-activation runs
  // createWindow again. Before the speculative project open, so no session that
  // starts there is missed; the attach also reads the sessions already listed.
  startStayAwakeOnce({
    sessionManager: getSessionManager(),
    isEnabled: () => (getOptionalIpcContext()?.configManager ?? windowConfigManager).load().stayAwake !== false,
    createBlocker: () => createStayAwakeBlocker({ platform: process.platform, powerSaveBlocker, reporter: stayAwakeReporter }),
  });
  // Close pages nobody can see once they sit unused (#1518). Once per run, for the same reason.
  startIdleBrowserSweepOnce({
    isEnabled: () => (getOptionalIpcContext()?.configManager ?? windowConfigManager).load().closeIdleBrowsers !== false,
  });

  // Native right-click context menu (Copy / Paste / Select All).
  // xterm.js renders to canvas/WebGL -- standard DOM copy/selectAll don't
  // reach its content.  We use the right-click coordinates (captured before
  // the menu opens) to detect if the click landed on a terminal, then
  // dispatch custom events with those coordinates so the correct terminal
  // hook can respond.
  const wc = mainWindow.webContents;
  mainWindow.webContents.on('context-menu', (_event, params) => {
    if (params.mediaType === 'image' && params.hasImageContents) {
      const imageMenu = Menu.buildFromTemplate([
        {
          label: translateText(msg`Copy Image`),
          click: () => {
            try {
              const image = nativeImage.createFromDataURL(params.srcURL);
              void writeClipboardImage(image, clipboard, (payloads) => new ClipboardItem(payloads));
            } catch {
              // srcURL wasn't a valid data URL - silently ignore
            }
          },
        },
        {
          label: translateText(msg({ message: 'Copy', context: 'Action' })),
          accelerator: 'CmdOrCtrl+C',
          enabled: params.editFlags.canCopy || true,
          click: () => { wc.executeJavaScript(`document.execCommand('copy')`); },
        },
        { type: 'separator' },
        {
          label: translateText(msg`Select All`),
          accelerator: 'CmdOrCtrl+A',
          click: () => { wc.executeJavaScript(`document.execCommand('selectAll')`); },
        },
      ]);
      showNativeContextMenu(imageMenu, 'image');
      return;
    }

    // Show the standard terminal-aware Copy / Paste / Select All menu.
    showTextContextMenu(wc, params);
  });

  // Track renderer crashes (OOM, GPU process gone, etc.)
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    trackEvent('app_error', {
      source: 'render-process-gone',
      reason: details.reason,
      exitCode: details.exitCode,
    });

    // DESKTOP-16: an OOM/crashed renderer is usually the HOST running out of
    // memory around us, not a bug on the page (see host-memory.ts's header).
    // Agents live in main - a PTY survives a renderer death untouched - so
    // recovering costs the user a repaint, never their work. Reload instead
    // of leaving a dead, blank window with no explanation.
    if (!isRecoverableRendererDeath(details.reason)) return;
    if (!mainWindow || mainWindow.isDestroyed()) return;

    if (rendererReloadGate.tryReload()) {
      // The reloaded window says it crashed once Sentry accepts the renderer's
      // crash report (analytics/crash-notice.ts); no report, no notice.
      crashNoticeHolder.armWindowReload();
      if (MAIN_WINDOW_VITE_DEV_SERVER_URL) {
        mainWindow.loadURL(MAIN_WINDOW_VITE_DEV_SERVER_URL);
      } else {
        mainWindow.loadFile(resolveRendererIndexPath(MAIN_WINDOW_VITE_NAME));
      }
      return;
    }

    // Past the bound: a fresh renderer died too, so reloading again would
    // just spin. Say so, with the last known headroom, rather than leaving a
    // blank window with nothing to explain it. Suppressed under E2E, where a
    // modal has nobody to click it.
    if (isE2ETest) return;
    const sample = getLastHostMemorySample();
    // Electron's reason code stays as written; the sentence around it translates.
    const crashReason = details.reason;
    const attempts = RENDERER_RELOAD_MAX;
    const minutes = RENDERER_RELOAD_WINDOW_MS / 60_000;
    const detail = [
      translateText(msg`The window crashed (${{ crashReason }}) and could not recover after ${plural({ attempts }, { one: '# attempt', other: '# attempts' })} in ${plural({ minutes }, { one: '# minute', other: '# minutes' })}.`),
      formatHostMemoryDetailLine(sample),
      translateText(msg`Your agents are still running in the background. Restart Kangentic to reconnect to them.`),
    ].filter((line): line is string => line !== null).join('\n\n');
    const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
    const options: Electron.MessageBoxOptions = {
      type: 'error',
      title: 'Kangentic',
      message: translateText(msg`Kangentic's window stopped responding`),
      detail,
      buttons: [translateText(msg`OK`)],
    };
    void (parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options)).catch(
      (dialogError) => {
        // A dialog that cannot open must not become the crash it was reporting.
        console.error('[APP] Failed to show the renderer-recovery-failed dialog:', dialogError);
      }
    );
  });

  if (MAIN_WINDOW_VITE_DEV_SERVER_URL) {
    mainWindow.loadURL(MAIN_WINDOW_VITE_DEV_SERVER_URL);
  } else {
    mainWindow.loadFile(resolveRendererIndexPath(MAIN_WINDOW_VITE_NAME));
  }

  endPhase('createWindow');

  // Speculative preloading: start project opening immediately after createWindow()
  // instead of waiting for did-finish-load (~2s later). DB init, session recovery,
  // and Claude CLI detection all overlap with the renderer loading phase.
  // IPC handlers were registered earlier in this function (registerAllIpc),
  // and Electron queues any webContents.send() calls until the renderer is ready.
  const cwd = getCwdArg();
  // Softened because this line is where DESKTOP-9 threw. It is the first
  // global-database touch on the whole boot path, it sits BELOW loadURL, and a
  // synchronous throw here took initUpdater and initAnnouncements down with it.
  // The startup gate above should mean the database is already proven readable,
  // but an antivirus scan or a sync lock is intermittent by nature and can
  // arrive in between. Degrading to "no last project" opens the app on the
  // project picker, which is a far better answer than a dead startup.
  const projectPath = cwd
    || softly('lastOpenedProject', null, () => getLastOpenedProject()?.path ?? null)
    || null;
  const preloadPromise = (async () => {
    // Dev-only ephemeral: open isolated CLONES of the worktree, never the worktree
    // itself, so nothing the preview does (agents, edits, commits) can reach the
    // repo it runs from. The worktree is the app under test (Vite/HMR), not a board
    // project. Dropped from production by __KANGENTIC_DEV__ dead-code elimination.
    if (__KANGENTIC_DEV__ && isEphemeral && cwd) {
      const ephemeralContext = getOptionalIpcContext();
      if (ephemeralContext) {
        try {
          registerEphemeralProjectDevIpc(getOptionalIpcContext, cwd);
          // Seed-changes dev IPC for the TestHarness "Seed File Changes" button. Only
          // registered in ephemeral preview, the one place its safety guard
          // (preview-projects root) has clones to operate on.
          registerSeedGitChangesDevIpc();
          // Seed-large-conversation dev IPC for the TestHarness "Seed Large
          // Conversation" button - a throwaway task/session backed by a real
          // synthetic multi-thousand-turn Claude transcript file, for
          // exercising the Conversation viewer on a huge transcript.
          registerSeedLargeConversationDevIpc(getOptionalIpcContext);
          // Seed-usage-data dev IPC for the TestHarness "Seed Usage Data"
          // button - days of realistic multi-agent usage written through the
          // real capture repositories, so the usage dashboard has rich charts
          // to show in an ephemeral preview.
          registerSeedUsageDataDevIpc(getOptionalIpcContext);
          // The TestHarness "Seed Artifacts" button: one sample artifact per kind
          // of file, read from the worktree under test.
          registerSeedArtifactsDevIpc(getOptionalIpcContext, cwd);
          // The TestHarness "Simulate Low Memory" toggle: every sample reads as
          // low memory, so the workflow's memory gate can be watched in a
          // preview without exhausting the machine. Turning it on evaluates the
          // last sample at once rather than waiting up to a minute for a tick.
          registerSimulateLowMemoryDevIpc((on) => {
            setSimulatedLowMemory(on);
            const lastSample = getLastHostMemorySample();
            if (on && lastSample) workflowMemoryGate.onSample(sampleAsRead(lastSample));
          });
          // The TestHarness "Seed Knowledge Graph" button: the REAL-index mirror
          // (the parent project's actual conversations, titles and vectors), and
          // the synthetic cluster corpus it falls back to on a machine with no
          // real index. Either can leave its chunks pending for the embedding
          // drain instead of writing vectors.
          registerSeedKnowledgeGraphRealDevIpc(getOptionalIpcContext);
          registerSeedKnowledgeGraphDevIpc(getOptionalIpcContext);
          // The web demo's sample install as real projects, so the demo's Knowledge Graph
          // fixture is built by the shipped pipeline (scripts/capture-demo-knowledge-graph.mjs).
          registerSeedKnowledgeGraphDemoDevIpc(getOptionalIpcContext);
          // Adopt the two clones the /preview script pre-cloned (overlapping the
          // build); add more on demand via the TestHarness "Create Project" button.
          const project1 = await createPreviewClone(ephemeralContext, cwd); // adopts "Project 1"
          const project2 = await createPreviewClone(ephemeralContext, cwd); // adopts "Project 2"
          const opened = await openProjectByPath(project1.path);
          mark('project_opened');
          // openProjectByPath (unlike the project:open IPC handler) does not start
          // the background conversation-memory indexer, so the ephemeral preview
          // would never index and semantic search would return nothing. Kick it
          // here. Dev-only path; production starts it from the project:open handler.
          if (opened) retrievalService.startForProject(ephemeralContext, opened);
          // Fill the working trees AFTER the board is open (Project 1 first - it is
          // current) so the slow checkout never contends with the open or delays the
          // board appearing.
          void fillPreviewClone(project1.path)
            .then(() => fillPreviewClone(project2.path))
            .catch(() => {});
          return opened;
        } catch (cloneError) {
          console.error('[DEV] Preview clone seeding failed; opening no project rather than the worktree:', cloneError);
          return null;
        }
      }
      // Never fall through to the normal open below. `cwd` is the worktree this
      // preview runs from, and a board on it would let task moves and agents act
      // on the real repo. Opening no project is the safe failure.
      console.error('[DEV] Preview has no IPC context; opening no project rather than the worktree');
      return null;
    }

    if (!projectPath) return null;
    try {
      phase('openProjectByPath');
      const project = await openProjectByPath(projectPath);
      endPhase('openProjectByPath');
      mark('project_opened');
      // openProjectByPath is deliberately lighter than the project:open IPC
      // handler (project:open is what fires on every manual sidebar switch)
      // and does not start conversation-memory indexing or flag the project's
      // embedding backlog dirty. Without this, a project auto-restored on cold
      // boot would never resume an embedding backlog left mid-drain from a
      // prior session - the engine's drain loop is alive but stays parked on
      // an empty dirty-set until something marks this project dirty, and nothing
      // else does for THIS specific path (getStatus()'s self-heal only fires if
      // the user happens to open Settings -> Knowledge Graph).
      //
      // This call site fires exactly ONCE per app launch (preloadPromise is a
      // one-shot IIFE inside createWindow, structurally separate from the
      // project:open handler that already handles every subsequent switch) -
      // it does not run again on project switching, so it does not reintroduce
      // navigation-triggered embedding. startForProject itself is switch-safe
      // regardless (it only does a deferred sweep + markDirty, never inline
      // embedding - the background engine alone decides when to actually embed).
      const context = getOptionalIpcContext();
      if (project && context) retrievalService.startForProject(context, project);
      return project;
    } catch (err) {
      endPhase('openProjectByPath');
      // The last-opened project's folder vanished (moved or renamed on
      // disk). Surface it to the renderer so the "Project Folder Not
      // Found" dialog offers "Locate Folder..." instead of a dead board.
      // Electron queues the send until the renderer is ready.
      if (err instanceof Error && err.message.includes(PROJECT_PATH_MISSING_PREFIX) && !createdWindow.isDestroyed()) {
        // Softened for the same reason as the read above: this one sits inside
        // a catch, so a database throw here would replace a recoverable
        // "Locate Folder..." prompt with an unhandled rejection.
        const lastOpened = softly('lastOpenedProject', undefined, () => getLastOpenedProject());
        if (lastOpened && path.resolve(lastOpened.path) === path.resolve(projectPath)) {
          createdWindow.webContents.send(IPC.PROJECT_PATH_MISSING, lastOpened);
        }
      }
      console.error('[APP] Failed to preload project:', err);
      return null;
    }
  })();

  // Dev only: say how the previous run ended, in the local log. Waits for the
  // boot's project open so the line lands in that project's log, beside the
  // previous run's [SHUTDOWN] lines; with no project it goes to the app log.
  // Production builds drop it via __KANGENTIC_DEV__ dead-code elimination.
  if (__KANGENTIC_DEV__ && !previousRunLogged) {
    previousRunLogged = true;
    const logPreviousRun = () => console.log(previousRunLogLine());
    // report-ok: dev only. The line is logged however the boot's project open ended, and
    // `did-finish-load` below awaits the same promise, so a rejection lands there.
    void preloadPromise.then(logPreviousRun, logPreviousRun);
  }

  mainWindow.webContents.on('did-finish-load', async () => {
    mark('did_finish_load');

    // Set the window title so the taskbar entry says which build this is and, for a
    // worktree run, which worktree. One computed string (computeWindowTitle,
    // window-utils.ts), one setTitle call, so the dev marker cannot drift between the
    // worktree and non-worktree paths. A dev build marks itself here the same way the
    // in-app wordmark does, so the taskbar entry and the window chrome agree about which
    // instance this is when a packaged build is open alongside `npm start`.
    //
    // The __KANGENTIC_DEV__ ternary stays INLINE here rather than moving into
    // computeWindowTitle: esbuild only folds this reference (and drops the "(dev)"
    // string literal from the production bundle via dead-code elimination) at the
    // point __KANGENTIC_DEV__ itself is referenced. Passing a boolean into a separate
    // module's function would ship the literal, dead but present, in every prod build.
    // For the MAIN bundle __KANGENTIC_DEV__ means "dev tooling compiled in"
    // (scripts/dev.js sets it; scripts/build.js only under KANGENTIC_BUILD_DEV=1).
    //
    // Set from `did-finish-load`, after Chromium has applied index.html's <title>, so
    // this wins. The main window does not preventDefault() on 'page-title-updated'
    // (unlike window-open-policy.ts for popups), so a renderer-side document.title write
    // would silently clobber it. Nothing in the main-window tree writes one.
    if (mainWindow) {
      const appLabel = __KANGENTIC_DEV__ ? 'Kangentic (dev)' : 'Kangentic';
      // The number is read from the worktree's task row in this instance's own
      // databases, never parsed from the folder name (a task that adopted a
      // spare worktree lives in `spare_<8 hex>`).
      const worktreeCwd = cwd;
      mainWindow.setTitle(computeWindowTitle(
        appLabel,
        worktreeCwd,
        getPreviewTaskTitle,
        () => (worktreeCwd ? findTaskByWorktreePath(PATHS.configDir, worktreeCwd)?.displayId ?? null : null),
      ));
    }

    // Await the preload that started during createWindow -- typically already resolved
    const project = await preloadPromise;
    finishStartupTimer();
    if (project && !createdWindow.isDestroyed()) {
      createdWindow.webContents.send(IPC.PROJECT_AUTO_OPENED, project);
    }
    folderLeftDelivery.windowLoaded(createdWindow);

    // Activate all other projects' sessions in the background, once per
    // process (see backgroundActivationScheduled). Defer by 5 seconds so the
    // primary project's recovery completes without CPU/IO contention from all
    // other projects.
    if (!backgroundActivationScheduled) {
      backgroundActivationScheduled = true;
      // The launch cannot settle in the 5 s before this starts, or while it
      // runs: it resumes every other project's agents. A quit clears the timer
      // and leaves this pending, and the settle signal is disposed with it.
      trackBootWork(new Promise<void>((resolve) => {
        activateAllProjectsTimer = setTimeout(() => {
          activateAllProjectsTimer = null;
          phase('activateAllProjects');
          activateAllProjects()
            .catch((error) => console.error('[APP] Failed to activate all projects:', error))
            .finally(() => {
              endPhase('activateAllProjects');
              resolve();
            });
        }, 5000);
      }));
    }
    // After the tracked work is registered, so the floor cannot run out before it is counted.
    noteWindowLoaded();
  });
};

/**
 * Rebuild the main window after it was closed while the app stayed alive, and
 * re-point the two module-level window refs that createWindow does not own.
 *
 * Shared by the only two paths that may rebuild - the macOS 'activate' dock
 * click and a 'second-instance' launch that finds no window - because forgetting
 * either update call leaves that module holding a destroyed window, silently.
 *
 * NOT initUpdater / initAnnouncements: neither is idempotent, which is why the
 * whenReady body calls those once and everything afterwards only re-points.
 * A rebuilt window therefore inherits the gap already documented on the
 * whenReady .catch path.
 */
const rebuildMainWindow = () => {
  // try/finally for the same reason the whenReady body uses one: createWindow
  // can throw BELOW `new BrowserWindow` (that is what DESKTOP-3/4 was, a
  // database throw after loadURL), which leaves a live window whose updater and
  // announcements refs still point at the destroyed one. Without the finally
  // the throw skips the re-point entirely, and both callers are raw Electron
  // event handlers, so it is the process-level uncaughtException hook that
  // catches it and this function never resumes.
  //
  // The guard inside covers the other order: a throw at construction leaves
  // mainWindow null, and `mainWindow!` would hand null to a parameter typed
  // BrowserWindow.
  try {
    createWindow();
  } finally {
    if (mainWindow && !mainWindow.isDestroyed()) {
      updateUpdaterWindow(mainWindow);
      updateAnnouncementsWindow(mainWindow);
    }
  }
};

// Replace the default application menu with a minimal one.
// The app uses a custom React titlebar, so the full default menu is wasted work.
// macOS needs an Edit submenu to enable Cmd+C/V/A clipboard shortcuts in the renderer;
// Windows/Linux don't need any menu at all.
Menu.setApplicationMenu(
  process.platform === 'darwin'
    ? Menu.buildFromTemplate([
        { role: 'appMenu' },
        { role: 'editMenu' },
        { role: 'windowMenu' },
      ])
    : null,
);

app.whenReady().then(async () => {
  mark('app_ready');

  // The session's language, before anything shows text or opens a window: every
  // window is told it on its command line (localeArgument), and the global
  // database dialog below may already speak it. A failure leaves English active.
  try {
    initMainI18n({ displayLanguage: windowConfigManager.load().displayLanguage });
  } catch (error) {
    console.error('[I18N] Failed to load the display language; staying in English:', error);
  }

  // Windows: a downloaded update installs here, before anything below opens a
  // database, a window or an agent (task #1565). Not app.quit(), for the reason
  // at the global database dialog's exit: there is nothing to tear down yet. A
  // launch that names a project folder (a preview, the CLI) opens it instead.
  if (process.platform === 'win32' && app.isPackaged && !isEphemeral && !isE2ETest && getCwdArg() === null) {
    if (await installUpdateAtLaunch(windowConfigManager.load().autoUpdate) === 'exit') {
      app.exit(0);
      return;
    }
  }

  // sqlite-vec is loaded by the retrieval worker alone, the only process that
  // reads or writes the index. While the worker is up it also checkpoints the
  // project databases' WAL, and main's own auto-checkpoint is off (see
  // checkpoint-driver.ts).
  attachCheckpointDriver();

  // Let agent adapters drop per-directory state for a worktree Kangentic just
  // deleted (Codex records directory trust in ~/.codex/config.toml keyed by
  // path, one entry per task worktree). Registered as a listener rather than
  // imported inside the git module so that low-level module never reaches
  // into the agent registry. Wired here, before any project opens, so no
  // removal path can run un-notified. The project's CLI paths say which
  // adapters run from a WSL distro, whose own config holds their entry.
  setWorktreeRemovedListener((worktreePath) => notifyAdaptersWorktreeRemoved(
    worktreePath,
    (projectPath) => getOptionalIpcContext()?.configManager.getEffectiveConfig(projectPath).agent.cliPaths ?? null,
  ));
  // Once a launch, after startup has settled: the entries left for folders that
  // went while no removal listener ran (before it existed, a closed preview, a crash).
  setTimeout(() => { void sweepAdaptersRemovedFolderTrust(); }, ADAPTER_FOLDER_SWEEP_DELAY_MS).unref?.();

  // Symmetric BEFORE hook: release every fs.watch handle we hold under a
  // worktree ahead of deleting it. On Windows a directory watch whose target is
  // deleted emits `rename` at ~150k events/sec forever, with no `error` event,
  // stopping only on close() - and an open handle inside the tree is also what
  // the removal retry / process-reap / husk machinery exists to fight.
  //
  // Both DiffWatcher instances have to be released: the bridge deliberately
  // owns one separate from the IPC context's, so releasing either alone leaves
  // half the handles armed over a deleted directory.
  setWorktreeRemovingListener(async (worktreePath: string) => {
    const removalContext = getOptionalIpcContext();
    removalContext?.diffWatcher.releaseUnder(worktreePath);
    removalContext?.mobileBridgeService.releaseDiffHandlesUnder(worktreePath);
  });

  // A Done task's worktree folder that access is refused to stays on disk, and nothing on
  // the board shows it. Not project-filtered: it is on this computer whichever project is open.
  setRemovedWorktreeLeftListener(folderLeftDelivery.deliver);

  // Redundant AUMID call inside whenReady -- ensures the ID is set even if
  // Electron clears it during app initialization on some Windows versions.
  app.setAppUserModelId(
    app.isPackaged ? 'com.kangentic.app' : DEV_PROCESS_AUMID
  );

  // Restore the user's shell PATH on macOS/Linux GUI launches. Finder,
  // Spotlight, Dock, and desktop launchers hand Electron a minimal PATH
  // from launchd that does not include Homebrew, ~/.claude/local, nvm,
  // npm-global, or pip --user locations. Without this, agent detection
  // (via `which`) fails for CLIs installed in those locations. No-op on
  // Windows.
  // It also reads the agents' home variables (CLAUDE_CONFIG_DIR) the login shell exports, which
  // every session's shell sets for itself, so the agent's own home here is the one its sessions
  // use (Sentry DESKTOP-4S).
  phase('restoreShellEnv');
  try {
    const shellHomeValues = await restoreShellEnv(folderHomeVariableNames(homeVariableSources));
    adoptShellHomeVariables(process.env, shellHomeValues, accountsRootOf(PATHS.configDir), homeVariableSources);
  } catch (error) {
    console.warn('[APP] restoreShellEnv failed:', error);
  } finally {
    endPhase('restoreShellEnv');
  }

  // Prove the global index database is readable before startup builds anything
  // on top of it (Sentry DESKTOP-9/A/B). SQLITE_IOERR there is environmental -
  // an antivirus scan, a OneDrive or Dropbox sync lock, failing storage - and
  // it used to surface as an unhandled rejection plus a renderer that got a
  // stack trace where a message belonged.
  //
  // Placed EARLY, not next to createWindow(), for two reasons: the user sees
  // the dialog before the MCP server's multi-second startup rather than after
  // it, and proving the database readable before any window exists removes the
  // whole "renderer races a startup that died half way through" scenario for
  // this cause.
  //
  // Note this makes the global database open eagerly on every boot. It used to
  // be opened lazily at the first getLastOpenedProject() call, which
  // short-circuits whenever --cwd is passed, so preview and worktree dev runs
  // never touched it at all.

  // The notifier is what softly() reaches for when a global read degrades while
  // the app is already running. The Sentry report is debounced, because softly()
  // calls this on EVERY notifying failure and the renderer re-reads project:list
  // on each project switch and HMR re-sync. An unreadable database is one
  // condition, not one event per read, so an undebounced report would send a
  // burst of identical events for a fault Sentry already has.
  let globalDbFailureReported = false;
  // An open or a migration that fails, either database. An environment code
  // (SQLITE_BUSY, an errno) groups as one issue whatever the call path; a
  // migration that fails any other way is a defect in the migration.
  setDbOpenFailureNotifier((error, failure) => {
    const migrationDefect = failure.stage === 'migrate' && !isEnvironmentFailure(error);
    (migrationDefect ? dbMigrationReporter : dbOpenReporter).report(error, { tags: { database: failure.database, stage: failure.stage } });
  });
  setGlobalDbFailureNotifier((error, operation) => {
    // A read that failed because the open did is already reported, by the
    // notifier above.
    if (!globalDbFailureReported && !isReported(error)) {
      globalDbFailureReported = true;
      // `database` sends a busy report at once: a Quit in the dialog below
      // would drop one held for the holder context (SQLITE_BUSY_REPORT_DELAY_MS).
      reportHandledError(error, { source: 'global_db_read', operation, database: 'global' });
    }
    // mainWindow is read at CALL time, not registration time: this runs before
    // createWindow, so it is still null here and holds the real window by the
    // time a read can degrade.
    notifyGlobalDbUnavailable(error, operation, mainWindow);
  });

  // A sync write to config or one of the other small per-machine/per-project
  // state files failed (DESKTOP-14/DESKTOP-13: the data directory itself went
  // unwritable, e.g. a relocated userData on a removable volume). The Sentry
  // report is unconditional (write-failure-notice.ts latches it once per
  // source); the toast is suppressed on the way out, matching notifySpawnBlocked
  // and notifySpawnWarning - a quit that closes the window mid-flush must not
  // try to push to a renderer that is tearing down. mainWindow is read at CALL
  // time, same reason as the DB notifier above: this runs before createWindow.
  setSyncWriteFailureNotifier(createWindowNotifier({
    getWindow: () => mainWindow,
    isShuttingDown,
    send: (window, message) => sendToRenderer(window, IPC.CONFIG_WRITE_FAILED, message),
  }));
  phase('ensureGlobalDbReadable');
  const globalDbReady = await ensureGlobalDbReadable();
  endPhase('ensureGlobalDbReadable');
  if (!globalDbReady.ok) {
    // Count it. Handling this failure must not also make it invisible: the
    // whole cluster was noticed only because it reached Sentry as an unhandled
    // rejection. Usage analytics rather than Sentry, matching the app_error sources
    // around it, because the cause is environmental and the user has already
    // been shown a dialog naming it.
    trackEvent('app_error', {
      source: 'globalDbUnreadable',
      message: sanitizeErrorMessage(
        globalDbReady.error instanceof Error
          ? globalDbReady.error.message
          : String(globalDbReady.error),
      ),
    });
    // exit, not quit. The user chose Quit before registerAllIpc ran, so there
    // is no IPC context, no window, no PTY and no open database to tear down -
    // and performShutdown's first act is to reach for the board config manager,
    // which throws "IPC not initialized" and aborts the rest of the teardown.
    // app.exit is what the single-instance-lock bail above already uses for
    // the same "give up before startup built anything" case.
    //
    // The gate stays shut deliberately: no window, and no dock-click recovery
    // into a state that cannot work.
    app.exit(globalDbReady.exitCode);
    return;
  }

  // Teach Sentry's path redaction every registered project root before anything
  // can spawn in one. A project on another drive is out of the home-directory
  // rewrite's reach (DESKTOP-21).
  new ProjectRepository().rememberRegisteredRoots();

  // Fix node-pty spawn-helper permissions on macOS before any PTY spawns.
  // Must run before createWindow() which triggers session recovery.
  ensureSpawnHelperPermissions();

  // On a fresh install, record the running version as already seen, so the app
  // does not open on the Updates page. A first-time user has not upgraded from
  // anything, so telling them what changed is meaningless, and it would cover the
  // onboarding walkthrough that opens on this same boot. An existing install
  // keeps the merged '' default and correctly opens on the page after it upgrades.
  //
  // Must run before createWindow(): a direct save() does not broadcast
  // CONFIG_CHANGED (only the config:set handler does), so seeding after the
  // renderer has fetched config would never reach it.
  if (!configFileExistedAtLaunch) {
    windowConfigManager.save({ lastWhatsNewShownVersion: app.getVersion() });
  }

  // The canvas viewer page the Artifacts view loads (#1370), built beside this
  // bundle by scripts/build-artifact-viewer.js. The loopback server itself
  // starts only when a view first asks for an artifact's URL.
  configureArtifactServer({ viewerRoot: () => path.join(__dirname, ARTIFACT_VIEWER_FOLDER) });

  // Start the in-process MCP HTTP server BEFORE createWindow so the URL
  // is available when projects.ts writes per-project mcp-config.json
  // and command-builder writes per-session mcp.json. Bound to 127.0.0.1
  // by default - no firewall prompt, no exposure to other machines -
  // unless the user opts into a wider bindAddress by hand-editing the
  // global config.json (there is no Settings UI for it). Network config
  // is read once here, at startup; changing it requires an app restart.
  //
  // The factory passed in here is the only path that resolves a project
  // ID to a CommandContext. It returns null if (a) the IPC context is
  // not yet initialized, (b) the global Settings -> MCP Server toggle is
  // OFF, or (c) the project ID is unknown. Returning null causes the
  // server to respond 404, which is defense in depth on top of the
  // mcp-config.json file gating in projects.ts -- a stale config file
  // from before the toggle was flipped off can never grant access at
  // runtime.
  try {
    const startupMcpServerConfig = windowConfigManager.load().mcpServer;
    mcpServerHandle = await startMcpHttpServer(
      (projectId) => {
        const ctx = getOptionalIpcContext();
        if (!ctx) return null;
        const globalConfig = ctx.configManager.load();
        if (globalConfig.mcpServer?.enabled === false) return null;
        return createRequestResolver(ctx, projectId);
      },
      () => readBrowserAutomationConfig(getOptionalIpcContext()?.configManager ?? windowConfigManager),
      {
        bindAddress: startupMcpServerConfig?.bindAddress ?? '127.0.0.1',
        callbackHost: startupMcpServerConfig?.callbackHost,
      },
      // Steering (kangentic_send_session_message) needs the live PTY
      // singletons, which do not exist until the IPC context is built. Read
      // lazily per request; null just means the tool is not registered yet,
      // which is only true before any agent could be running.
      () => {
        const ctx = getOptionalIpcContext();
        if (!ctx) return null;
        return {
          sessionManager: ctx.sessionManager,
          terminalSubmit: ctx.terminalSubmit,
          holdTaskMessage: (input) => holdTaskMessage(ctx, input),
          resumeTask: (input) => resumeTaskForAgent(ctx, input),
          designAgent: designAgentGateway(ctx),
        };
      },
    );
  } catch (err) {
    console.error('[APP] Failed to start MCP HTTP server:', err);
    // Continue without it -- agents will see "Unauthorized" or "Connection
    // refused" but the rest of the app stays functional. The MCP connection
    // check reports this error as written.
    recordMcpServerStartFailure(err);
    // The record above only feeds the Settings check. Without this report an
    // install whose agents all start with no board tools tells nobody.
    mcpServerStartReporter.report(err);
  }
  // The relay a distro or SSH agent's MCP messages go through posts to whichever server is running now, with
  // its token, whatever address and token that agent was started with (#913). Read when a message arrives,
  // so a failed start or a quit is a null at that moment and not a stale handle.
  setMcpRelayServer(() => (mcpServerHandle ? { baseUrl: mcpServerHandle.baseUrl, token: mcpServerHandle.token } : null));
  // Settled either way: a handle on success, a deliberate null on failure.
  // Set once here, after the try/catch, so both paths are covered in one place.
  mcpServerSettled = true;

  // Grant the first-party renderer the web-platform permissions it actually uses:
  // 'media' (getUserMedia microphone access for voice-to-text dictation) and the
  // async Clipboard API ('clipboard-read' / 'clipboard-sanitized-write') that backs
  // terminal copy/paste and every "copy to clipboard" affordance. The renderer is
  // our own trusted UI, not arbitrary web content. Without the clipboard grant,
  // navigator.clipboard.readText()/writeText() throw NotAllowedError and the actions
  // silently no-op (this broke Ctrl+V text/image paste and the copy buttons). The
  // policy lives in permission-policy.ts so both handlers stay in lockstep and it is
  // unit-tested. OS-level gates still apply (macOS TCC for the mic surfaces as a
  // getUserMedia rejection). The embedded browser webview is untrusted guest content
  // and keeps its own deny-all handler below; this default-session policy does not
  // touch it.
  session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
    callback(isFirstPartyPermissionAllowed(permission));
  });
  session.defaultSession.setPermissionCheckHandler((_webContents, permission) => {
    return isFirstPartyPermissionAllowed(permission);
  });

  // Lifetime usage flags (onboarding milestones, feature first-use, last-run
  // version) live beside the client-id file in the global config dir. Loaded
  // BEFORE createWindow(): registerAllIpc (inside it) attaches the
  // session-changed listener whose trackMilestone('first_spawn') silently
  // no-ops until these flags load, and startup session recovery can reach
  // 'running' before post-window init would have run. Loading also arms
  // update_outcome: an applied update or rollback is detected as a version
  // change between runs. An install's first run ever sends first_launch.
  initUsageAnalytics(path.join(PATHS.configDir, 'analytics-usage.json'));
  trackUpdateOutcome(app.getVersion(), { globalDbExistedAtLaunch, updateTrigger: updateTriggerFor(app.getVersion()) });

  // The previous run's uptime and exit kind, read now and reported on
  // app_launch below; this run's record starts at zero and is checkpointed
  // every minute from here (analytics/run-uptime.ts says why it is its own
  // file and why every write is synchronous). unref'd so the interval never
  // holds the loop at quit, and cleared in clearPendingTimers regardless so no
  // tick fires mid-shutdown. Started before the awaited client-id resolution
  // below so a slow lookup cannot delay the first checkpoint.
  initRunUptimeTracking(RUN_UPTIME_FILE_PATH, appLaunchTime);
  runUptimeCheckpointInterval = setInterval(() => checkpointRunUptime(), RUN_UPTIME_CHECKPOINT_INTERVAL_MS);
  runUptimeCheckpointInterval.unref();

  // Host memory sampling (Sentry DESKTOP-16): armed here, before
  // createWindow()/registerAllIpc() below, but its first real tick is 60s
  // away - by then the IPC context exists, the same ordering the heartbeat and
  // run-uptime timers already rely on. The sampler itself is synchronous and
  // side-effect-free (`process.getSystemMemoryInfo()`), so arming it this early
  // is harmless even though nothing reads a sample until the first tick.
  // At the start of each low spell on Windows, one census of who holds the
  // commit charge, kept on the scope as buckets and sent at most once per 7
  // days (`host-memory-census.ts`, Sentry DESKTOP-5C/5P/62). Through the pty
  // host transport `register-all.ts` hands over, not the session manager.
  const hostMemoryCensus = createHostMemoryCensus({
    platform: process.platform,
    requester: registeredHostMemoryCensusRequester,
    electronPids: () => app.getAppMetrics().map((entry) => entry.pid),
    agentProcessNames: () => agentRegistry.agentProcessNames(),
    classify: classifyTaskAcrossOpenProjects,
    report: reportHostMemoryCensus,
    keepOnScope: setHostMemoryCensusContext,
    now: Date.now,
    // The event goes at most once per 7 days per install (Sentry DESKTOP-62).
    sendRecord: createHostMemoryCensusSendRecord(HOST_MEMORY_CENSUS_FILE_PATH),
    failureReporter: { report: reportHostMemoryCensusFailure },
  });
  // The devtools census (`kangentic_devtools_memory_census`) measures a dogfood
  // instance without waiting for a low spell, and reports nothing.
  if (__KANGENTIC_DEV__) setOnDemandHostMemoryCensus(hostMemoryCensus);
  stopHostMemorySampler = startHostMemorySampler({
    appMetrics: () => app.getAppMetrics(),
    liveSessionCount: () => getOptionalIpcContext()?.sessionManager.getSessionCounts().active ?? null,
    onSpellStart: () => { void hostMemoryCensus.onSpellStart(); },
    onSample: (sample) => {
      setHostMemoryContext(sample);
      // Stops a connected client held off. Nothing to do, and no work, unless
      // one is waiting (`src/main/stop-script/held-off-stops.ts`).
      try {
        const stopContext = getOptionalIpcContext();
        if (stopContext) tickHeldOffStops(stopContext);
      } catch (error) {
        console.error('[stop-script] Tick failed:', error);
      }
      // The workflow's nudges wait their turn on this reading
      // (`workflow-memory-gate.ts`).
      try {
        workflowMemoryGate.onSample(sampleAsRead(sample));
      } catch (error) {
        console.error('[workflow-memory-gate] Tick failed:', error);
      }
    },
  });

  // How full main's file descriptor table is (Sentry DESKTOP-59): one reading
  // now and one every five minutes. A run that crosses the high mark reports
  // once, with buckets only, so a leak is heard before the table fills
  // (`src/main/diagnostics/descriptor-table.ts`).
  stopDescriptorTableProbe = startDescriptorTableProbe({ onHigh: reportDescriptorTableHigh });

  // This span MUST stay one unbroken synchronous block. createWindow() calls
  // mainWindow.loadURL() internally, so the renderer starts loading before
  // initUpdater/initAnnouncements have registered their channels; only the
  // absence of an await here guarantees the renderer cannot reach its first
  // invoke until they have. Adding an await in this span re-opens DESKTOP-3/4
  // from the whenReady path itself, which the static scan in
  // tests/unit/startup-gate.test.ts exists to catch.
  //
  // The finally covers the OTHER way to break the same block: a THROW. That is
  // what the Windows DESKTOP-3/4 event was. createWindow() reached
  // getLastOpenedProject() below loadURL, the global database threw
  // SQLITE_IOERR, and the two registrations plus the gate open never ran - so
  // a live renderer invoked announcements:get with nobody listening. An await
  // scan cannot see that; the finally makes it structurally impossible.
  // Neither init is idempotent, and a finally runs exactly once, so this is
  // safe. With mainWindow still null the throw landed before the window
  // existed, there is no renderer to confuse, and the whenReady .catch below
  // handles it as before.
  try {
    createWindow();
  } finally {
    if (mainWindow && !mainWindow.isDestroyed()) {
      initUpdater(mainWindow, {
        isAutoUpdateEnabled: () => (getOptionalIpcContext()?.configManager ?? windowConfigManager).load().autoUpdate !== false,
        agents: updaterAgentActivity,
      });
      initAnnouncements(mainWindow);
    }
    // Open the gate: from here an activate event may rebuild the window. Before
    // this point the module-scope activate handler is a no-op, so a macOS
    // launch-time activate can no longer race ahead of the registrations above.
    markStartupComplete();
  }

  // The Windows 'session-end' hook is attached per window inside createWindow,
  // so a rebuilt window keeps it too.

  // System suspend fixes the stale-last-event case where the process is
  // killed while asleep before it can flush anything: emit one heartbeat
  // (gated the same as the periodic one, so an idle app going to sleep sends
  // nothing) right before the system goes down, and checkpoint this run's
  // uptime so a machine that never wakes (a dead battery, a forced power-off
  // while asleep) still reports the run's duration on the next launch. Not a
  // close event; the app keeps running once the system resumes. Registered
  // before the awaited client-id resolution below so a slow lookup can never
  // delay it.
  powerMonitor.on('suspend', () => {
    trackHeartbeat();
    checkpointRunUptime();
  });

  // The mobile bridge's relay sockets do not survive a sleep: the relay's
  // keepalive reaps a peer that misses one pong, and a socket the relay
  // reaped while the machine was away still reads ESTABLISHED to this
  // process afterwards, with nothing to tell the bridge (measured on
  // 2026-09-18 after a router restart: four such sockets, 31 minutes). On
  // resume each roster session redials or probes on its own evidence (a
  // session with no phone attached redials at once; one whose phone was
  // present is probed, since 'resume' also fires after a standby short
  // enough that the socket survived); an unlock is only a hint, so it sends
  // one presence probe and lets the session's own budget decide. Both are
  // no-ops with the bridge disabled (no sessions), and neither touches an
  // in-flight pairing. Electron emits 'unlock-screen' on Windows and macOS
  // only; Linux recovers a zombie socket through 'resume', the rekey tick,
  // and the spent-budget redial alone.
  // Both also stamp the wake clock, which a screenshot that timed out reports
  // as a bucket (`src/main/browser/wake-clock.ts`).
  // Both also look for an update (task #1264): a laptop asleep overnight
  // missed the night's release. Two that land together check once.
  powerMonitor.on('resume', () => {
    noteWake();
    getOptionalIpcContext()?.mobileBridgeService.resumeAllSessions('system resumed from sleep');
    void requestUpdateCheck('wake');
  });
  powerMonitor.on('unlock-screen', () => {
    noteWake();
    getOptionalIpcContext()?.mobileBridgeService.probeAllPresence('screen unlocked');
    void requestUpdateCheck('wake');
  });
  // The OS's advertised CPU speed limit (Windows and macOS only). A screenshot
  // that timed out reports the latest one as a bucket
  // (`src/main/browser/cpu-speed-limit.ts`). The SDK records no breadcrumb for
  // this event, because on a throttled machine it fires every second or two.
  powerMonitor.on('speed-limit-change', (details) => {
    noteCpuSpeedLimit(details.limit);
  });

  // OS-initiated shutdown/reboot bypasses before-quit entirely on Linux/macOS
  // (Windows's equivalent is the BrowserWindow 'session-end' handler above).
  // Route it through the same flush so an OS shutdown still suspends the
  // sessions and records this run's clean exit (the run-uptime record the next
  // launch reports) instead of leaving the run to read as abrupt.
  //
  // Unlike Windows session-end, Electron documents a preventDefault() here that
  // asks the OS to delay shutdown so the app can exit cleanly, with the app
  // expected to quit promptly afterwards. Taking it is what lets the following
  // before-quit run the PTY exit-callback drain: without it, every reboot with
  // a live PTY killed the children and then raced node-pty's exit callback
  // against node::Stop() (Sentry DESKTOP-E). performShutdown() stays as the
  // guaranteed flush rather than relying on app.quit() reaching before-quit,
  // so a blocked quit cannot lose the exit record.
  //
  // Electron's typings declare this listener as () => void even though its docs
  // document the event, so the parameter is declared here rather than inherited.
  // It needs no assertion: an optional parameter already satisfies () => void,
  // since assignability counts required parameters, not total ones. Optional-
  // chained so a runtime that passes no event degrades to the undelayed path.
  if (process.platform !== 'win32') {
    powerMonitor.on('shutdown', (event?: ElectronEvent) => {
      event?.preventDefault?.();
      // So a launch this quit ends reads as the OS's, not a person giving up.
      noteQuitBy('os');
      // The before-quit that follows drains from the module-level report, so a
      // young session's kill may ride that drain's timer here too.
      performShutdown({ allowGrace: true });
      app.quit();
    });
  }

  // Resolve the anonymous client id before the first event. Best-effort:
  // resolveClientId never throws (it falls back to a random id internally).
  const clientId = await resolveClientId(
    app.getPath('home'),
    path.join(PATHS.configDir, 'analytics-client-id.json')
  );
  setAnalyticsClientId(clientId);
  // Same anonymous id as the Sentry user id, so issues carry an affected-
  // installs count (no-op unless error reporting initialized).
  setErrorReportingUser(clientId);

  const previousRunProps = previousRunLaunchProps();

  // Launches a person quit on last run. After setErrorReportingUser, so an event
  // counts its install. Wrapped: a telemetry-only failure must not disrupt startup.
  try {
    reportAbandonedLaunches(ABANDONED_LAUNCHES_FILE_PATH);
  } catch (error) {
    console.warn('[AGENT-LAUNCH] Reading the launches a quit ended failed:', error);
  }
  // A pty host heartbeat stall the last run quit on (pty-host-report.ts). Same
  // wrap: a telemetry-only failure must not disrupt startup.
  try {
    reportPtyHostStallFromLastRun(path.join(PATHS.configDir, PTY_HOST_STALL_AT_QUIT_FILE_NAME));
  } catch (error) {
    // report-ok: the read is itself a report; a file that cannot be read or deleted holds nothing to send.
    console.warn('[pty-host] Reading the heartbeat stall the last quit ended failed:', error);
  }

  // A GPU health escalation (repeated GPU process deaths within one launch,
  // possibly ending in the browser process being killed - gpu-health.ts)
  // latches to disk rather than reporting live, because LOG(FATAL) can kill
  // the process before an async Sentry POST queued at that moment would ever
  // complete. Report it now instead, on the launch that follows. Must run
  // AFTER setErrorReportingUser above (the install id is what correlates
  // this with a minidump of the same crash) and after initRunUptimeTracking
  // (previousRunProps reads that module's state); app.getGPUFeatureStatus()
  // needs the app ready, which this whole block already is. Wrapped
  // defensively so a telemetry-only failure here can never disrupt startup.
  //
  // Reported once per escalation: cleared before the report, so a run with
  // error reporting OFF (the kill switch, or KANGENTIC_ERROR_REPORTING=0)
  // still consumes it silently rather than queuing it for a later launch
  // that might have reporting on. That loses only the Sentry issue - the
  // local crash JSONs under .kangentic/logs/crashes/ and the analytics
  // gpu_process_gone count exist independent of this report.
  try {
    const pendingGpuEscalation = readPendingGpuEscalation(GPU_HEALTH_FILE_PATH);
    // A record THIS run wrote is not the previous run's news. The writer is
    // installed at module scope above; this block runs after createWindow and
    // an await, so a GPU crash-looping from startup writes into that gap.
    // Without this guard the same run reads it, clears it, and reports it,
    // with the async Sentry POST racing the LOG(FATAL) about to kill the
    // process - and the next launch then finds nothing pending. Leave it on
    // disk for the launch that can actually deliver it.
    if (pendingGpuEscalation && !isEscalationFromCurrentRun(pendingGpuEscalation, PROCESS_START_ISO)) {
      const gpuReportContext = {
        previousRunExit: (previousRunProps.lastRunExit as string | undefined) ?? null,
        lastKnownAliveAt: previousRunLastAliveAt(),
      };
      const killedTheLastRun = gpuEndedPreviousRun(pendingGpuEscalation, gpuReportContext);

      // Persist what the module-scope decision already engaged, so every
      // later launch reads the setting instead of re-deriving it from a
      // record that is about to be cleared. Only ever sets 'off': the way
      // back is the user's, and `graphicsAccelerationOffBy` is what stops a
      // later failure rewriting a choice they made themselves.
      if (graphicsMode.engagedNow) {
        // Through the IPC context's manager, NOT windowConfigManager. By this
        // point registerAllIpc has built a second ConfigManager that loaded
        // and CACHED config.json, and every later write in the app goes
        // through that one (window bounds, the settings panel). Saving here on
        // the module-scope manager writes the key to disk and then loses it to
        // the very next bounds save, which rewrites the file from the other
        // manager's stale cache. Caught in /preview: safe mode engaged and
        // toasted correctly, and the setting read 'on' afterwards - so the
        // downgrade was a one-shot and the next launch would have gone
        // straight back to hardware and died again.
        const configManager = getOptionalIpcContext()?.configManager ?? windowConfigManager;
        configManager.save({ graphicsAccelerationEnabled: false, graphicsAccelerationOffBy: 'app' });
      }
      // Independent of Sentry on purpose: reportHandledError is a no-op when
      // reporting is off, and the user with telemetry disabled is exactly the
      // one who would otherwise get no explanation at all.
      if (killedTheLastRun) pendingGpuNotice = true;

      // Compare-and-clear: a crash loop can write a FRESH record between the
      // read above and this call, and an unconditional unlink would take it.
      clearGpuEscalation(GPU_HEALTH_FILE_PATH, { onlyIfLastAt: pendingGpuEscalation.lastAt });

      // The one getGPUInfo call in the whole path. It names the machine's
      // actual graphics stack, which is the context every triage of this
      // crash class has so far lacked.
      //
      // RACED AGAINST A TIMER, not just `.catch`ed. Electron only promises
      // complete GPU info once `gpu-info-update` has fired, and this call
      // happens on exactly the machines whose GPU is broken - including one
      // just started in software mode with --in-process-gpu. A rejection is
      // handled; a promise that never settles would strand the rest of this
      // whenReady handler (app_launch, the settings snapshot, everything
      // after) with the window already up and nothing visibly wrong. That
      // failure would be invisible AND scoped to the users this feature
      // exists for, which is the worst combination available.
      // The loser's timer is cleared rather than left to fire into an
      // already-settled promise. Resolving twice is harmless, but an
      // uncleared handle keeps the event loop alive for up to the full
      // timeout, and this block runs on the quit-sensitive startup path.
      let gpuInfoTimer: NodeJS.Timeout | undefined;
      const gpuInfoOnReport = await Promise.race([
        app.getGPUInfo('complete').catch(() => null),
        new Promise((resolve) => {
          gpuInfoTimer = setTimeout(() => resolve(null), GPU_INFO_TIMEOUT_MS);
        }),
      ]).finally(() => {
        if (gpuInfoTimer) clearTimeout(gpuInfoTimer);
      });

      // Not every pending record earns a Sentry issue. A lone recoverable
      // death that the run then survived is DESKTOP-15's shape, and #665
      // filtered it deliberately; it is still consumed above rather than
      // left to accumulate.
      //
      // A record with no deaths at all is a fallback that no GPU exit ever
      // announced: a launch-failure ladder (DESKTOP-W), which Electron never
      // reports to JS. Its own message keeps it out of the crash-loop issue,
      // because the two shapes need different triage.
      //
      // The title and tags name the latest FAULT death, not the record's
      // latest death: a crash loop cut short by a Windows shutdown ends in
      // session-teardown exits, and titling the issue with one of those would
      // send the triage to the wrong exit code. A record with no fault death
      // keeps the record's own reason and code: a pre-upgrade record has no
      // deaths list, and a record whose deaths are all kills or teardown exits
      // has no fault to name. Only an unexplained fallback reports that one.
      const gpuFaultSummary = summarizeGpuFaults(pendingGpuEscalation);
      const reportedDeath = gpuFaultSummary.lastFaultDeath ?? pendingGpuEscalation;
      const gpuReportMessage = pendingGpuEscalation.count > 0
        ? `GPU process exited repeatedly (reason ${reportedDeath.reason}, exit code ${reportedDeath.exitCode ?? 'unknown'})`
        : 'GPU left hardware acceleration with no GPU process exit reported';
      if (shouldReportEscalation(pendingGpuEscalation, gpuReportContext)) reportHandledError(
        new Error(gpuReportMessage),
        {
          source: 'gpu_process',
          reason: reportedDeath.reason,
          exitCode: String(reportedDeath.exitCode ?? 'unknown'),
          crashCount: String(pendingGpuEscalation.count),
        },
        // Content goes in a context, never a tag, matching restart-policy.ts.
        {
          gpu_process: buildGpuProcessContext(pendingGpuEscalation, {
            featureStatusOnReport: app.getGPUFeatureStatus(),
            previousRunExit: previousRunProps.lastRunExit ?? 'unknown',
            gpuInfoOnReport,
            killedTheLastRun,
            softwareRenderingEngaged: graphicsMode.engagedNow,
          }),
        },
        // One issue per shape and reason. The message carries the exit code,
        // and the no-exit fallback must not fold into the crash-loop issue.
        pendingGpuEscalation.count > 0
          ? ['gpu-process', 'exited-repeatedly', reportedDeath.reason]
          : ['gpu-process', 'no-exit-reported'],
      );
    }
  } catch (error) {
    console.error('[GPU-HEALTH] Failed to report a pending escalation:', error);
  }

  // Fire app_launch event (analytics initialized before app.whenReady above).
  // trackEvent is a no-op if analytics is disabled, so no guard needed here.
  // clientId is attached explicitly here (the one authoritative per-launch
  // install signal) and on the two lifetime-once events, never merged into
  // every event (see analytics.ts). The previous run's uptime and exit kind
  // ride along: there is no close event, because nothing sent from the quit
  // path can land (see analytics/run-uptime.ts).
  const launchPlace = installPlace();
  trackEvent('app_launch', {
    platform: process.platform,
    arch: process.arch,
    clientId,
    ...previousRunProps,
    ...(await readOperatingSystemProps()),
    // Linux packages only: whether updates install without a password there.
    ...(launchPlace ? { installPlace: launchPlace } : {}),
  });
  // Once per run: which global settings differ from their defaults. Reads the
  // global config only, never a project's overrides, since there may be no
  // project open at all; the manager idiom matches the other readers here.
  trackSettingsSnapshot(getOptionalIpcContext()?.configManager ?? windowConfigManager);
  heartbeatInterval = setInterval(trackHeartbeat, HEARTBEAT_INTERVAL_MS);

  // Renew board sign-ins that would lapse unused (Linear, Jira, GitLab). The first
  // pass is two minutes out and reads three small files for a user with none.
  signInKeepAlive.start();

  // The GitLab merge request connector recognizes a self-managed server by its
  // saved sign-in, and its remote check is synchronous, so the sign-ins are read
  // into its cache once here. Until then such a server's PR link degrades, never clears.
  warmGitLabCredentialCache().catch((error: unknown) => prReporter.report(error, { tags: { stage: 'gitlab_credential_warm' } }));
  // The same for the Bitbucket pull request connector, which recognizes a Data
  // Center server by its saved sign-in and builds its links from the saved base URL.
  warmBitbucketCredentialCache().catch((error: unknown) => prReporter.report(error, { tags: { stage: 'bitbucket_credential_warm' } }));

  // Load React DevTools extension in development (fire-and-forget, after window is visible)
  if (!app.isPackaged) {
    loadReactDevTools();
  }

  // Prune stale worktree projects from crashed/force-killed preview instances.
  // Only runs in the main app during development -- preview is a dev-only feature.
  if (!isEphemeral && !app.isPackaged) {
    // Skip the zombie reaper under E2E. It would add ~1.5-2s per Electron
    // launch (PowerShell Get-CimInstance startup) across 95+ tests = several
    // minutes of wall-clock regression for zero benefit -- E2E spawns are
    // strictly parented by the Playwright worker, so there are no orphans
    // to find. The reaper's intended audience is interactive `npm start`
    // sessions and `/preview` windows, not headless test workers.
    //
    // This is the DEV-ONLY project-wide BOOT sweep. The per-worktree reap that
    // runs in PRODUCTION lives in WorktreeManager.removeWorktree, which calls it
    // lazily only when a delete is actually pinned (so a clean Done-move never
    // scans), and shares the same scan/skip/kill core in zombie-reaper.ts.
    if (__KANGENTIC_DEV__ && !isE2ETest) {
      phase('reapZombieElectron');
      try {
        const { reapWorktreeElectronZombies } = await import('./git/zombie-reaper');
        // Outer 2s cap. The empty array is the "no zombies killed"
        // sentinel when the inner scan hangs (PowerShell Get-CimInstance
        // stalling, etc). `never[]` is assignable to the reaper's
        // ReapedProcess[] return so Promise.race resolves correctly.
        const cap = new Promise<never[]>((resolve) =>
          setTimeout(() => resolve([]), 2000));
        const reaped = await Promise.race([
          reapWorktreeElectronZombies({
            projectPath: process.cwd(),
            scanTimeoutMs: 1500,
          }).catch((err) => {
            console.warn('[REAPER] scan failed:', err);
            return [];
          }),
          cap,
        ]);
        if (reaped.length > 0) {
          console.log(`[REAPER] killed ${reaped.length} zombie(s)`);
        }
      } catch (err) {
        console.warn('[REAPER] skipped:', err);
      } finally {
        endPhase('reapZombieElectron');
      }
    }
    phase('pruneStaleWorktreeProjects');
    pruneStaleWorktreeProjects()
      .catch((err) => console.error('[APP] Failed to prune stale worktree projects:', err))
      .finally(() => { endPhase('pruneStaleWorktreeProjects'); });
  }

  // Reclaim orphaned embedded-Browser cookie jars left by deleted tasks and projects.
  // Runs in PACKAGED builds too (jars accumulate for every user, holding live
  // session cookies), unlike the dev-only prune above. Skipped for ephemeral
  // preview instances (separate --user-data-dir) and E2E (launch-cost parity
  // with the reaper skip). Fire-and-forget: work is bounded per directory by
  // removeWithRetry, and the sweep abstains rather than over-delete on any fault.
  if (!isEphemeral && !isE2ETest) {
    phase('sweepBrowserPartitions');
    sweepOrphanedBrowserPartitions(app.getPath('userData'))
      .then((summary) => {
        if (summary.removed.length > 0) {
          console.log(`[browser-partition] startup sweep reclaimed ${summary.removed.length} jar(s).`);
        }
      })
      .catch((err) => console.warn('[browser-partition] startup sweep failed:', err))
      .finally(() => { endPhase('sweepBrowserPartitions'); });
  }
}).catch((error) => {
  // Degraded-startup escape hatch. This body has several unguarded SYNCHRONOUS
  // fs writes before createWindow (ensureSpawnHelperPermissions, the config
  // save, initUsageAnalytics), and a read-only config dir or a full disk
  // reaches them. Before the startup gate, an early throw still produced a
  // window by accident, because the ungated activate handler fired on launch
  // and saw a zero window count. The gate closes that path deliberately, so
  // re-open it here or a startup failure becomes a dead dock icon.
  //
  // This catch intercepts the rejection before process.on('unhandledRejection')
  // can, so the suppression filter has to be reapplied here or a benign stdio
  // write error is echoed to the very TTY that produced it (see the comment on
  // isSuppressibleUncaughtError). The source tag is deliberately distinct from
  // that handler's, so a startup failure stays separable from an ambient one.
  if (!isSuppressibleUncaughtError(error)) {
    console.error('[APP] Startup failed:', error);
    if (!isShuttingDown()) {
      trackEvent('app_error', {
        source: 'startupFailure',
        message: sanitizeErrorMessage(error instanceof Error ? error.message : String(error)),
      });
    }
  }
  // Recovery is not automatic: the launch-time activate has already been
  // dropped, so the window arrives on the user's next dock click. If the throw
  // landed before createWindow, that window gets the bulk of its channels
  // (registerAllIpc runs inside createWindow) but NOT the updater or
  // announcements ones - neither init is idempotent, so they cannot be
  // retried from here. A throw after initAnnouncements recovers fully.
  //
  // Unconditional, suppressed errors included: a gate left shut is a dock icon
  // that never opens anything, which is worse than the error we just dropped.
  markStartupComplete();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

// macOS fires 'activate' during LAUNCH as well as on a dock click, so this
// handler is gated on the startup sequence having finished. Acting on the
// launch-time event is what built the window mid-startup and let the renderer
// invoke announcements channels that initAnnouncements had not registered yet
// (Sentry DESKTOP-3 / DESKTOP-4). Dropping it loses nothing: the whenReady body
// creates the window unconditionally.
app.on('activate', () => {
  const shouldCreate = shouldCreateWindowOnActivate({
    shuttingDown: isShuttingDown(),
    startupComplete: isStartupComplete(),
    openWindowCount: BrowserWindow.getAllWindows().length,
  });
  if (!shouldCreate) return;
  rebuildMainWindow();
});

/** Send a heartbeat event with current session counts. Skipped when no
 *  session is active (shouldEmitHeartbeat) so a pure-idle app-open window
 *  does not spend event budget or drag out measured session duration. */
function trackHeartbeat(): void {
  const sessionManager = getSessionManager();
  const counts = sessionManager.getSessionCounts();
  if (!shouldEmitHeartbeat(counts)) return;
  trackEvent('app_heartbeat', {
    activeSessions: counts.active,
    suspendedSessions: counts.suspended,
    queuedSessions: sessionManager.queuedCount,
    totalSessions: counts.total,
  });
}

/** Build the shutdown dependencies from current module-level state. */
function getShutdownDependencies() {
  return {
    getSessionManager,
    getBoardConfigManager,
    getDiffWatcher: () => getOptionalIpcContext()?.diffWatcher ?? null,
    getTerminalSubmitScheduler,
    getCurrentProjectId,
    deleteProjectFromIndex,
    stopUpdaterTimers,
    stopAnnouncementTimers,
    // The context's manager goes last, so its value is the one left on disk if both hold the
    // same project: windowConfigManager only stands in for it before the context exists.
    flushProjectSettings: () => {
      windowConfigManager.flushUnwrittenProjectOverrides();
      getOptionalIpcContext()?.configManager.flushUnwrittenProjectOverrides();
    },
    clearPendingTimers: () => {
      if (activateAllProjectsTimer) {
        clearTimeout(activateAllProjectsTimer);
        activateAllProjectsTimer = null;
      }
      // Synchronous: drops the settle timers and its waiters, so nothing that
      // waited for the launch (the usage pass, the inventory refresh) starts mid-quit.
      disposeBootSettle();
      // The recurring heartbeat keeps the event loop alive on its own and
      // would otherwise prevent Node from exiting cleanly during shutdown.
      if (heartbeatInterval) {
        clearInterval(heartbeatInterval);
        heartbeatInterval = null;
      }
      // The run-uptime checkpoint is .unref()'d, but a tick that fired after
      // the exit record would be a no-op anyway; clear it so nothing runs
      // mid-shutdown at all.
      if (runUptimeCheckpointInterval) {
        clearInterval(runUptimeCheckpointInterval);
        runUptimeCheckpointInterval = null;
      }
      // Synchronous (clearInterval), so this needs no drain - see
      // .claude/rules/synchronous-shutdown.md.
      if (stopHostMemorySampler) {
        stopHostMemorySampler();
        stopHostMemorySampler = null;
      }
      if (stopDescriptorTableProbe) {
        stopDescriptorTableProbe();
        stopDescriptorTableProbe = null;
      }
      // Stop the background PR-refresh, remote-fetch and sign-in keep-alive
      // timers (all .unref()'d, but clear them explicitly so no tick fires
      // mid-shutdown).
      prRefreshScheduler.stop();
      gitFetchScheduler.stop();
      signInKeepAlive.stop();
      // Stop conversation-memory indexing synchronously: drop pending finalize
      // timers and abandon any in-flight sweep (recovered on next open).
      retrievalService.dispose();
      // Synchronously kill the retrieval worker (if spawned). Its in-flight
      // calls reject as unavailable, and an index write it was making is left
      // for the next open to finish, as a crash mid-write already is.
      retrievalClient.dispose();
      // Synchronously kill the line-count worker (if spawned); in-flight
      // counts abandon and their callers fall back to inline counting.
      lineCountClient.dispose();
      // Synchronously kill any worktree copy. Its worktree is never recorded.
      worktreeCopyClient.dispose();
      // Synchronously kill the dictation worker (if spawned): cancels every
      // in-flight session bookkeeping-side and kills the kangentic-dictation
      // utilityProcess. This is the DESKTOP-X quit-path gap - the method
      // existed and was already synchronous-shutdown safe, but nothing
      // called it, so the worker (and any native async work it still held)
      // rode the app's own teardown instead of being torn down first.
      getOptionalIpcContext()?.transcriptionService.dispose();
      // Stop accepting new MCP requests synchronously. The server's close()
      // is non-blocking; in-flight requests are abandoned, which is fine
      // because they're idempotent (the agent will retry on reconnect or
      // surface an error to the user).
      if (mcpServerHandle) {
        mcpServerHandle.close();
        mcpServerHandle = null;
      }
      // The local artifact server, if a view started it: synchronous, like the MCP server's.
      closeArtifactServer();
      // Synchronously tear down the mobile bridge: cancels any in-progress
      // pairing ceremony and disposes active sessions. All of its internal
      // timers (the ~2-minute KK re-handshake, the relay client's reconnect
      // backoff) are already .unref()'d, but dispose() clears them
      // explicitly so nothing fires mid-shutdown.
      getOptionalIpcContext()?.mobileBridgeService.dispose();
      // Synchronously detach the desktop notifier's SessionManager listeners.
      // It holds no timers, so this is a pure listener-leak guard, not a
      // functional requirement of shutdown.
      getOptionalIpcContext()?.desktopNotifier.dispose();
      getOptionalIpcContext()?.appBadge.dispose();
    },
    isEphemeral,
    isRestartRequested,
  };
}

/**
 * What the synchronous cleanup killed, consumed once by the before-quit
 * handler's exit-callback drain. Its killedCount, not just its pids, decides
 * whether the drain runs: a killed PTY whose child pid was unreadable has an
 * exit callback in flight with nothing to probe.
 */
let ptyKillReport: PtyKillReport = { pids: [], killedCount: 0, deferredCount: 0 };
/**
 * Set by an OS shutdown the app cannot ask to be delayed: Windows
 * 'session-end', which Electron documents as "once this event fires, there is
 * no way to prevent the session from ending". A before-quit that follows one
 * never holds the quit, because the drain would be running against an OS that
 * is not waiting.
 *
 * The macOS/Linux powerMonitor 'shutdown' path is deliberately NOT here.
 * Electron documents a preventDefault() on that event which asks the OS to
 * delay shutdown so the app can exit cleanly, so that path takes it and then
 * drains normally. Leaving it disarmed meant every macOS or Linux reboot with
 * live PTYs raced node-pty's exit callback against node::Stop().
 */
let osShutdownCannotBeDelayed = false;

/**
 * Shared synchronous shutdown flush: app quit (before-quit), SIGINT/SIGTERM,
 * and OS-initiated shutdown/reboot/log-off (powerMonitor 'shutdown' on
 * Linux/macOS, BrowserWindow 'session-end' on Windows) all route through
 * this. Idempotent via isShuttingDown: returns false (and does nothing) if
 * a shutdown is already in progress.
 *
 * `allowGrace` (default false) lets a young session's PTY kill ride the
 * before-quit drain's timer (SessionManager.killAll). Only a route the drain
 * follows may pass it: before-quit itself (unless a Windows session-end
 * disarmed the drain) and the powerMonitor shutdown. The signal handlers and
 * session-end call this bare, so nothing stays deferred on a route that was
 * asked to end now. First caller wins: the route that starts the shutdown
 * decides.
 */
interface PerformShutdownOptions {
  allowGrace?: boolean;
}

function performShutdown(options?: PerformShutdownOptions): boolean {
  if (isShuttingDown()) return false;
  setShuttingDown();

  // Hard failsafe: if Electron's normal shutdown hangs, force-kill everything.
  // It overwrites the clean exit recorded below, so a quit that had to be
  // force-killed reports as `failsafe` on the next launch, not `clean`. A dev
  // build also writes the queued log lines, `[SHUTDOWN] hard-failsafe:fired`
  // among them. The kill takes the process down before its process.exit, so
  // no 'exit' listener runs on this path.
  startHardShutdownFailsafe(() => {
    recordRunExit('failsafe');
    if (__KANGENTIC_DEV__) drainQueuedAppendsSync();
  });

  // The only analytics in the quit path is this synchronous disk write: the
  // next launch's app_launch reports this run's duration and that it ended
  // cleanly. No network send from here can land (synchronous-shutdown.md rule
  // 3; app_close used to be fired here and never arrived). Never throws, which
  // matters because a throw would skip the cleanup that kills the PTYs.
  recordRunExit('clean');

  // Synchronous cleanup - then let the quit proceed normally so Electron
  // tears down all Chromium child processes (GPU, utility, crashpad, etc.)
  ptyKillReport = syncShutdownCleanup({
    ...getShutdownDependencies(),
    allowGrace: options?.allowGrace === true,
    abandonedLaunchesFilePath: ABANDONED_LAUNCHES_FILE_PATH,
  });
  return true;
}

/** The wait both quit routes share: every killed child and the pty host gone. */
function drainReportedPtyExits(report: PtyKillReport): Promise<PtyExitDrainResult> {
  return drainPtyExitCallbacks({
    pids: report.pids,
    killedCount: report.killedCount,
    deferredCount: report.deferredCount,
    isProcessAlive,
  });
}

/** Both quit routes hide the app for the wait, so it looks quit while it drains. */
function hideAllWindows(): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.hide();
  }
}

// The synchronous cleanup, then the one sanctioned event.preventDefault() in
// the quit path: a timer-bounded drain that lets node-pty dispatch the killed
// children's exit callbacks while JS is still callable, then app.quit() again.
// See pty/shutdown/exit-callback-drain.ts and
// .claude/rules/synchronous-shutdown.md.
app.on('before-quit', createBeforeQuitHandler({
  // The drain runs after this pass unless a Windows session-end disarmed it,
  // so a young session's kill may wait out its grace on the drain's clock.
  performShutdown: () => performShutdown({ allowGrace: !osShutdownCannotBeDelayed }),
  isOsInitiatedShutdown: () => osShutdownCannotBeDelayed,
  getPtyKillReport: () => ptyKillReport,
  drainPtyExitCallbacks: drainReportedPtyExits,
  hideAllWindows,
  requestQuit: () => app.quit(),
}));

// Handle force-close (Ctrl+C / SIGINT / SIGTERM) which may not fire before-quit.
//
// Log lines are written on a setImmediate (diagnostics/async-file-queue.ts)
// that process.exit never reaches, so everything this shutdown logs, from
// `[SHUTDOWN] cleanup:start` to `cleanup:done`, used to be lost and a closed
// terminal read like a crash. A dev build writes them synchronously first.
//
// SIGHUP: the terminal hosting the app closed. On macOS and Linux that is a real
// SIGHUP. On Windows, libuv maps the console's CTRL_CLOSE_EVENT to it and holds
// the console handler open so this can run. Without a listener, the default
// action ends the process with no exit recorded, and an `npm start` session
// whose terminal closed read as `abrupt` on its next launch. Whether a Windows
// shutdown or log-off under a terminal delivers CTRL_CLOSE to this process
// before killing it is unverified. The GPU check does not depend on it:
// session-teardown exits never count as GPU faults (gpu-health.ts).
const exitOnSignal = createSignalExitHandler({
  performShutdown: () => performShutdown(),
  getPtyKillReport: () => ptyKillReport,
  drainPtyExitCallbacks: drainReportedPtyExits,
  hideAllWindows,
  writeQueuedLogs: () => {
    if (__KANGENTIC_DEV__) drainQueuedAppendsSync();
  },
  exit: () => process.exit(0),
});
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(signal, exitOnSignal);
}

// Dev-only backstop for any other process.exit. An 'exit' listener runs
// synchronously, so the queued lines can still be written. After the signal
// handlers' own drain it finds nothing left.
if (__KANGENTIC_DEV__) process.on('exit', () => drainQueuedAppendsSync());
