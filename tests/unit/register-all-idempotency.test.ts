/**
 * Unit tests for registerAllIpc idempotency guard.
 *
 * On macOS, closing all windows doesn't quit the app. Re-clicking the dock
 * icon fires `activate` → `createWindow()` → `registerAllIpc()` again.
 * The idempotency guard must update the window reference without
 * re-registering ipcMain.handle handlers (which throws on duplicates).
 *
 * Also the home of what `registerAllIpc` wires, driven by registering under a
 * mocked electron: the pty host loss recovery, the worktree reaper's identity
 * stop, the board config queue drain, the notifier's own-call guard and the
 * Command Terminal reaper's background-session stop.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { KANGENTIC_HOSTED_RELAY_URL } from '../../src/shared/mobile-bridge/relay';
import { IPC } from '../../src/shared/ipc-channels';
import { PTY_HOST_LOST_EXIT_CODE } from '../../src/shared/pty/pty-host';
import { DEFAULT_CONFIG, WORKSPACE_SCHEMA_VERSION } from '../../src/shared/types';
import type { Project, RendererErrorContext, Session } from '../../src/shared/types';
import type { IdentityTreeStop } from '../../src/main/git/zombie-reaper';
import type { DesktopNotifierOptions } from '../../src/main/notifications/desktop-notifier';
import type { CommandTerminalLeftoverReaper } from '../../src/main/ipc/helpers/command-terminal-leftovers';
import type { EndedCommandTerminal } from '../../src/main/ipc/helpers/command-terminal-background-session';

// ── Hoisted mocks ─────────────────────────────────────────────────────────

const mockHandle = vi.fn();
const mockOn = vi.fn();

// The SSH hosting registerAllIpc builds reads `app.isPackaged` as it is built.
const electronApp = vi.hoisted(() => ({
  isPackaged: false,
  getAppPath: () => '/mock/app',
  getVersion: () => '1.0.0',
}));

vi.mock('electron', () => ({
  ipcMain: { handle: mockHandle, on: mockOn },
  app: electronApp,
}));

// The SSH hosting stays REAL; this only records what registerAllIpc hands it, and lets a test say
// what the build's host program read as.
const hosting = vi.hoisted(() => ({ deps: [] as unknown[] }));
vi.mock('../../src/main/remote/remote-hosting', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/remote/remote-hosting')>();
  return {
    ...actual,
    createRemoteHosting: (...hostingArguments: Parameters<typeof actual.createRemoteHosting>) => {
      hosting.deps.push(hostingArguments[0]);
      return actual.createRemoteHosting(...hostingArguments);
    },
  };
});
const readHostAssetsMock = vi.hoisted(() => vi.fn());
vi.mock('../../src/main/remote/host-assets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/remote/host-assets')>()),
  readHostAssets: readHostAssetsMock,
}));

vi.mock('node:fs', () => ({
  default: {
    existsSync: vi.fn(() => true),
    readdirSync: vi.fn(() => []),
    rmSync: vi.fn(),
    readFileSync: vi.fn(),
    writeFileSync: vi.fn(),
    mkdirSync: vi.fn(),
    promises: {
      readdir: vi.fn(() => Promise.resolve([])),
      rm: vi.fn(() => Promise.resolve()),
    },
  },
}));

// createHash stays real: the typed message ledger hashes a text before it reports one.
vi.mock('node:crypto', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:crypto')>()),
  randomUUID: vi.fn(() => 'mock-uuid'),
}));
// getGlobalDb answers an empty table for every read: the account usage pass and the SSH host
// connect read it once the startup delay runs out, which the settle-signal tests below reach.
vi.mock('../../src/main/db/database', () => ({
  getProjectDb: vi.fn(),
  getGlobalDb: vi.fn(() => ({
    prepare: vi.fn(() => ({ all: () => [], get: () => undefined, run: () => ({ changes: 0 }) })),
  })),
}));
vi.mock('../../src/main/db/repositories/project-repository', () => ({
  ProjectRepository: class { list = vi.fn(() => []); getById = vi.fn(() => ({ name: 'Mock Project' })); },
}));
vi.mock('../../src/main/ipc/helpers/remote-command-terminals', () => ({
  endRemoteCommandTerminal: vi.fn(),
  listRemoteCommandTerminals: vi.fn(() => []),
  settleFailedRemoteCommandTerminal: vi.fn(async () => undefined),
  updateRemoteCommandTerminalConversation: vi.fn(),
}));
vi.mock('../../src/main/db/repositories/project-group-repository', () => ({
  ProjectGroupRepository: class { list = vi.fn(() => []); },
}));
vi.mock('../../src/main/db/repositories/session-repository', () => ({
  SessionRepository: class { getLatestForTask = vi.fn(); updateStatus = vi.fn(); },
}));
vi.mock('../../src/main/db/repositories/task-repository', () => ({
  TaskRepository: class { list = vi.fn(() => []); },
}));
vi.mock('../../src/main/db/repositories/action-repository', () => ({
  ActionRepository: class { getTransitionsFor = vi.fn(() => []); },
}));
vi.mock('../../src/main/db/repositories/swimlane-repository', () => ({
  SwimlaneRepository: class { list = vi.fn(() => []); getById = vi.fn(); },
}));
vi.mock('../../src/main/pty/session-manager', () => {
  const { EventEmitter } = require('node:events');
  return {
    SessionManager: class extends EventEmitter {
      constructor() {
        super();
        // As the real one does: a normal fan-out passes Node's default of 10.
        this.setMaxListeners(100);
      }
      listSessions = vi.fn((): Session[] => []);
      // The desktop notifier and the app badge read these on an activity event.
      getSession = vi.fn((_sessionId: string): Session | undefined => undefined);
      getActivityCache = vi.fn((): Record<string, string> => ({}));
      getActivityReason = vi.fn(() => undefined);
      spawn = vi.fn();
      kill = vi.fn();
      enableTranscripts = vi.fn();
      // registerAllIpc builds the SSH hosting (#913), which hands the session manager its relay and sends its host requests.
      setRemoteSessionRelay = vi.fn();
      setLiveSpawnRefusalSettler = vi.fn();
      remoteHostRequest = vi.fn();
      // registerAllIpc wires where a resumed session's earlier runs come from.
      setEarlierRunsSource = vi.fn();
      setTaskWindowLookup = vi.fn();
      // The pty-host-lost listener files each lost session under its project.
      getSessionProjectId = vi.fn((_sessionId: string): string | undefined => undefined);
      // A Command Terminal the host took down is captured from its removal, which
      // reads the agent the registry row still names.
      getSessionAgentName = vi.fn((_sessionId: string): string | undefined => 'claude');
      // The accounts handler reads the home a session ran in on its turn ends and its removal, and
      // re-points the sessions of a home whose login changed.
      getSessionHomeAccountId = vi.fn((_sessionId: string): string | null => null);
      repointAccount = vi.fn((_homeAccountId: string, _toAccountId: string) => [] as Array<{ sessionId: string; projectId: string; transient: boolean }>);
      // It also tells the manager where an account keeps its login, for the session-id report.
      setAccountHomeResolver = vi.fn();
      // The Stop registerAllIpc hands the worktree reaper, by pid and creation time.
      stopProcessByCreationTime = vi.fn(async (_pid: number, _startedAtMs: number) => 'stopped' as const);
      // registerAllIpc applies the configured session cap before anything spawns.
      setMaxConcurrent = vi.fn();
      // registerAllIpc hands the manager the column agent limit's gate, and lists
      // its holders and drains its queue when a config file is applied.
      setQueueGate = vi.fn();
      drainQueue = vi.fn();
      listColumnHolders = vi.fn(() => []);
      // The Command Terminal reaper asks whether a session runs or starts under a tag.
      hasLiveOrStartingSession = vi.fn((_taskId: string): boolean => false);
    },
  };
});
// registerAllIpc registers the pty host's creation-time Stop with the worktree
// reaper. The reaper stays real (only this one export is replaced) so the
// registration itself is what the wiring describe below reads.
const setIdentityTreeStopSpy = vi.fn();
vi.mock('../../src/main/git/zombie-reaper', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/git/zombie-reaper')>()),
  setIdentityTreeStop: setIdentityTreeStopSpy,
}));
// The notifier and the Command Terminal leftover reaper stay REAL, so the
// listener counts below still hold. These subclasses only record the options
// registerAllIpc hands each constructor, so the wiring describe reads what
// production wired in instead of the source text that wires it.
const wired = vi.hoisted(() => ({
  desktopNotifierOptions: [] as unknown[],
  leftoverReaperDeps: [] as unknown[],
  terminalSubmitArgs: [] as unknown[][],
  stopEndedBackgroundSession:vi.fn(async (_context: unknown, _ended: unknown): Promise<void> => undefined),
  // What the mocked ConfigManager.load() returns, so a test can save a notifications block.
  loadedConfig: { value: { agent: { autoResumeSessionsOnRestart: true } } as Record<string, unknown> },
  showDesktopNotification: vi.fn(),
  showBadgeCount: vi.fn(),
}));
// The desktop notice and the icon badge leave main through these two, so they are the
// observable end of the notification wiring. Everything before them stays real.
vi.mock('../../src/main/notifications/app-badge-display', () => ({
  createAppBadgeDisplay: () => ({ show: wired.showBadgeCount }),
}));
vi.mock('../../src/main/notifications/desktop-notifier', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/notifications/desktop-notifier')>();
  return {
    ...actual,
    DesktopNotifier: class extends actual.DesktopNotifier {
      constructor(options: ConstructorParameters<typeof actual.DesktopNotifier>[0]) {
        super(options);
        wired.desktopNotifierOptions.push(options);
      }
    },
  };
});
vi.mock('../../src/main/ipc/helpers/command-terminal-leftovers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/ipc/helpers/command-terminal-leftovers')>();
  return {
    ...actual,
    CommandTerminalLeftoverReaper: class extends actual.CommandTerminalLeftoverReaper {
      constructor(deps: ConstructorParameters<typeof actual.CommandTerminalLeftoverReaper>[0]) {
        super(deps);
        wired.leftoverReaperDeps.push(deps);
      }
    },
  };
});
// Only the reap is replaced, so a test can make it signal onIncomplete.
const reapTaskLeftoversMock = vi.hoisted(() => vi.fn(async (..._args: unknown[]): Promise<void> => undefined));
vi.mock('../../src/main/ipc/helpers/task-cleanup', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/ipc/helpers/task-cleanup')>()),
  reapTaskLeftovers: reapTaskLeftoversMock,
}));
// Only the stop is replaced: the real one resolves an adapter and runs its CLI.
vi.mock('../../src/main/ipc/helpers/command-terminal-background-session', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/ipc/helpers/command-terminal-background-session')>()),
  stopEndedCommandTerminalBackgroundSession: wired.stopEndedBackgroundSession,
}));
// The real transport forks the pty host utility process.
vi.mock('../../src/main/pty/host/utility-pty-host-transport', () => ({
  UtilityPtyHostTransport: class { start = vi.fn(); },
}));
vi.mock('../../src/main/agent/adapters/claude/detector', () => ({
  ClaudeDetector: class { detect = vi.fn(); onCliReplaced = vi.fn(); },
}));
vi.mock('../../src/main/git/git-detector', () => ({
  GitDetector: class { detect = vi.fn(); },
}));
vi.mock('../../src/main/agent/adapters/claude/command-builder', () => ({
  CommandBuilder: class { build = vi.fn(); },
}));
// Hoisted (not an inline factory closure) so a single test can override its
// return value for one call via mockReturnValueOnce, e.g. to pin the startup
// reconcile against a persisted mobileBridge.enabled: true.
const getEffectiveConfigMock = vi.fn(() => ({ agent: { maxConcurrentSessions: 8 }, git: {}, terminal: {} }));
vi.mock('../../src/main/config/config-manager', () => ({
  ConfigManager: class {
    getEffectiveConfig = getEffectiveConfigMock;
    // Whether a terminal the host took down comes back reads the restart setting.
    load = vi.fn(() => wired.loadedConfig.value);
  },
}));
vi.mock('../../src/main/config/board-config-manager', () => ({
  BoardConfigManager: class {
    constructor() {}
    attach = vi.fn();
    detach = vi.fn();
    setOnConfigApplied = vi.fn();
    onApplied = vi.fn();
  },
}));
vi.mock('../../src/main/transition-engine/terminal-submit-scheduler', () => ({
  TerminalSubmitScheduler: class {
    constructor() {}
    cancelAll = vi.fn();
  },
}));
vi.mock('../../src/main/pty/terminal-submit', () => ({
  TerminalSubmit: class {
    constructor(...args: unknown[]) { wired.terminalSubmitArgs.push(args); }
    submitContent = vi.fn();
    submitKeystrokes = vi.fn();
  },
}));
vi.mock('../../src/main/pty/spawn/shell-resolver', () => ({
  ShellResolver: class { resolve = vi.fn(); },
}));
vi.mock('../../src/main/agent/adapters/claude/trust-manager', () => ({
  ensureWorktreeTrust: vi.fn(),
}));
vi.mock('../../src/main/agent/adapters/claude/hook-manager', () => ({
  buildHooks: vi.fn(),
  removeHooks: vi.fn(),
  CLAUDE_ARTIFACT_PUBLISH_TOOL: 'Artifact',
}));
// Must mirror every export register-all.ts imports from this module. A missing one
// is invisible here (this suite only counts registrations, it never invokes a
// handler) but throws "is not a function" the moment a test calls one.
vi.mock('../../src/main/analytics/analytics', () => ({
  trackEvent: vi.fn(),
  sanitizeErrorMessage: vi.fn((message: string) => message),
  getAnalyticsClientId: vi.fn(() => undefined),
  MAX_ANALYTICS_STRING_LENGTH: 180,
}));
vi.mock('node-pty', () => ({ spawn: vi.fn() }));
vi.mock('better-sqlite3', () => ({ default: vi.fn() }));

// registerAllIpc calls retrievalService.attach(context) directly at startup
// (so the central embedding engine's drain loop is alive from boot, not just
// on the first project:open). Left unmocked, the real
// retrievalService.attach() pulls in the full retrieval subsystem
// (ConversationIndexer -> the real agent-registry -> every agent adapter) and
// subscribes to context.sessionManager events - the same isolation problem
// config-handler-wiring.test.ts hit and stubs away for the same reason.
vi.mock('../../src/main/retrieval/retrieval-service', () => ({
  retrievalService: {
    attach: vi.fn(),
    startForProject: vi.fn(),
    reconcileEmbedWorker: vi.fn(),
    getStatus: vi.fn(),
    getEmbedder: vi.fn(),
    stop: vi.fn(),
    rebuildPlan: vi.fn(),
    rebuildEverything: vi.fn(),
    dispose: vi.fn(),
  },
}));

// Mock every handler-registration function that `registerAllIpc` imports.
// If `register-all.ts` grows a new `registerXxxHandlers` call, add a mock
// here - otherwise the real implementation runs, pulls its full dependency
// graph into the test worker, and the import either times out or pollutes
// parallel test files' module state.
vi.mock('../../src/main/ipc/handlers/projects', () => ({
  registerProjectHandlers: vi.fn(),
  cleanupProject: vi.fn(),
  deleteProjectFromIndex: vi.fn(),
  pruneStaleWorktreeProjects: vi.fn(),
  openProjectByPath: vi.fn(),
  activateAllProjects: vi.fn(),
  getLastOpenedProject: vi.fn(),
  recoverSessionsAfterPtyHostLoss: vi.fn(),
}));
vi.mock('../../src/main/ipc/handlers/task-crud', () => ({
  registerTaskCrudHandlers: vi.fn(),
}));
vi.mock('../../src/main/ipc/handlers/task-archive', () => ({
  registerTaskArchiveHandlers: vi.fn(),
}));
vi.mock('../../src/main/ipc/handlers/task-move', () => ({
  registerTaskMoveHandlers: vi.fn(),
}));
vi.mock('../../src/main/ipc/handlers/task-branch', () => ({
  registerTaskBranchHandlers: vi.fn(),
}));
vi.mock('../../src/main/ipc/handlers/task-runtime-override', () => ({
  registerTaskRuntimeOverrideHandlers: vi.fn(),
}));
vi.mock('../../src/main/ipc/handlers/sessions', () => ({
  registerSessionHandlers: vi.fn(),
}));
vi.mock('../../src/main/ipc/handlers/transient-sessions', () => ({
  registerTransientSessionHandlers: vi.fn(),
  isCommandTerminalSlotStarting: vi.fn(() => false),
}));
vi.mock('../../src/main/ipc/handlers/board', () => ({
  registerBoardHandlers: vi.fn(),
}));
vi.mock('../../src/main/ipc/handlers/backlog', () => ({
  registerBacklogHandlers: vi.fn(),
}));
vi.mock('../../src/main/ipc/handlers/git-diff', () => ({
  registerGitDiffHandlers: vi.fn(),
}));
vi.mock('../../src/main/ipc/handlers/system', () => ({
  registerSystemHandlers: vi.fn(),
  showDesktopNotification: wired.showDesktopNotification,
}));
vi.mock('../../src/main/ipc/handlers/mobile-bridge', () => ({
  registerMobileBridgeHandlers: vi.fn(),
}));
// The paused-tasks push arms a debounce timer on every session event, which would
// land in the timer counts and the mock windows below. Its own wiring is pinned in
// project-paused-tasks-handler.test.ts.
vi.mock('../../src/main/ipc/handlers/project-paused-tasks', () => ({
  registerProjectPausedTasksHandlers: vi.fn(),
}));
vi.mock('../../src/main/ipc/handlers/project-boards', () => ({
  registerProjectBoardHandlers: vi.fn(),
}));

// MobileBridgeService is constructed directly by register-all.ts (unlike the
// other services above, which are all injected via a registerXHandlers mock),
// so it needs its own lightweight class mock: a real .reconcile() spy to
// assert the effective-config wiring below, and no real fs/electron/identity
// work (the real class already covers that in mobile-bridge-service.test.ts).
const mobileBridgeReconcileSpy = vi.fn();
const mobileBridgeDisposeSpy = vi.fn();
const mobileBridgeAttachContextSpy = vi.fn();
vi.mock('../../src/main/mobile-bridge/mobile-bridge-service', () => ({
  MobileBridgeService: class {
    config: unknown;
    constructor(config: unknown) {
      this.config = config;
    }
    attachContext = mobileBridgeAttachContextSpy;
    reconcile = mobileBridgeReconcileSpy;
    dispose = mobileBridgeDisposeSpy;
    on = vi.fn();
  },
}));

// registerAllIpc starts the plan approval writer once. The real writer calls
// sessionManager.setPlanApprovalLookup and attaches its own session listeners,
// which the fake SessionManager above does not model, and which would change
// the 'activity' / 'exit' listener counts attributed below. A spy stands in so
// the registration itself is what this suite pins.
const startPlanApprovalWriterSpy = vi.fn();
vi.mock('../../src/main/plan-approval/plan-approval-writer', () => ({
  startPlanApprovalWriter: startPlanApprovalWriterSpy,
  refreshPlanApprovals: vi.fn(),
  PlanApprovalWriter: class {},
}));

// ── Helpers ───────────────────────────────────────────────────────────────

function makeMockWindow(id: number) {
  return { id, webContents: { send: vi.fn() } } as unknown as import('electron').BrowserWindow;
}

// ── Tests ─────────────────────────────────────────────────────────────────

describe('registerAllIpc idempotency', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mobileBridgeReconcileSpy.mockClear();
    mobileBridgeDisposeSpy.mockClear();
    getEffectiveConfigMock.mockClear();
    wired.desktopNotifierOptions.length = 0;
    wired.leftoverReaperDeps.length = 0;
    wired.terminalSubmitArgs.length = 0;
    wired.loadedConfig.value = { agent: { autoResumeSessionsOnRestart: true } };
    // Reset the module-level `context` singleton between tests
    vi.resetModules();
  });

  // These tests vi.resetModules() then re-import the entire main-process IPC
  // graph (even with everything mocked, vitest re-transforms the module tree).
  // The default 5s timeout is too tight when the machine is under load (a
  // dogfooding `npm start` plus the full 4773-test suite starve CPU and the
  // re-import alone can exceed 5s). The explicit 30s timeout on each test keeps
  // them green under load; they still complete in ~1s when run scoped.
  it('first call initializes context and registers handlers', async () => {
    const { registerAllIpc, getSessionManager, getOptionalIpcContext } = await import('../../src/main/ipc/register-all');
    const { registerProjectHandlers } = await import('../../src/main/ipc/handlers/projects');
    const { registerTaskCrudHandlers } = await import('../../src/main/ipc/handlers/task-crud');
    const { registerTaskArchiveHandlers } = await import('../../src/main/ipc/handlers/task-archive');
    const { registerTaskMoveHandlers } = await import('../../src/main/ipc/handlers/task-move');
    const { registerTaskBranchHandlers } = await import('../../src/main/ipc/handlers/task-branch');
    const { registerTaskRuntimeOverrideHandlers } = await import('../../src/main/ipc/handlers/task-runtime-override');
    const { registerMobileBridgeHandlers } = await import('../../src/main/ipc/handlers/mobile-bridge');
    const { retrievalService } = await import('../../src/main/retrieval/retrieval-service');

    const window = makeMockWindow(1);
    registerAllIpc(window);

    // Handler registration functions were called
    expect(registerProjectHandlers).toHaveBeenCalledTimes(1);
    expect(registerTaskCrudHandlers).toHaveBeenCalledTimes(1);
    expect(registerTaskArchiveHandlers).toHaveBeenCalledTimes(1);
    expect(registerTaskMoveHandlers).toHaveBeenCalledTimes(1);
    expect(registerTaskBranchHandlers).toHaveBeenCalledTimes(1);
    expect(registerTaskRuntimeOverrideHandlers).toHaveBeenCalledTimes(1);
    expect(registerMobileBridgeHandlers).toHaveBeenCalledTimes(1);

    // The central embedding engine's drain loop is started at boot (not just
    // lazily on the first project:open), so the drain loop is already alive
    // before any project is opened.
    expect(retrievalService.attach).toHaveBeenCalledTimes(1);

    // MobileBridgeService.reconcile() is called once at startup with the
    // real effective config's mobileBridge fields resolved through
    // resolveRelayUrl() (defaulted, since the mocked
    // ConfigManager.getEffectiveConfig() here returns no mobileBridge key) -
    // not left at the { enabled: false, relayUrl: '' } placeholder the
    // constructor takes before configManager is available, and not the raw
    // '' relayUrl either: resolveRelayUrl() never returns '', it infers
    // 'hosted' mode from the missing mobileBridge key and falls back to the
    // hosted relay (src/shared/mobile-bridge/relay.ts).
    expect(mobileBridgeReconcileSpy).toHaveBeenCalledTimes(1);
    expect(mobileBridgeReconcileSpy).toHaveBeenCalledWith({
      enabled: false,
      relayUrl: KANGENTIC_HOSTED_RELAY_URL,
    });

    // attachContext() wires the capability-verb handlers and must run once,
    // before reconcile() (which drives syncSessions()) so the first sync has
    // handlers to route into.
    expect(mobileBridgeAttachContextSpy).toHaveBeenCalledTimes(1);

    // Context is initialized (wrappers don't throw)
    expect(() => getSessionManager()).not.toThrow();

    // The plan approval writer is started once at registration, with the
    // IpcContext itself (not a copy), so every live task session gets its
    // decision file for the agent's plan approval hook to read.
    expect(startPlanApprovalWriterSpy).toHaveBeenCalledTimes(1);
    expect(startPlanApprovalWriterSpy.mock.calls[0][0] === getOptionalIpcContext()).toBe(true);

    // The desktop notifier is constructed, wired into IpcContext, and
    // start()-ed exactly once, attaching one 'activity' and one 'exit'
    // listener to the real (unmocked) SessionManager EventEmitter. The
    // ActivityIntervalRecorder (also real and unmocked here - it is
    // constructed and .start()-ed the same way as desktopNotifier, just
    // below it in register-all.ts) attaches its own 'activity'/'exit' pair
    // to write the session_activity_intervals ledger.
    //
    // The counts are DIFFERENT and that asymmetry is the point:
    //   activity: desktopNotifier (1) + activityIntervalRecorder (1)
    //             + the workflow agent (1: its idle edge dates its last
    //             reply and restarts it for new read access)
    //             + the turn-end runner (1: an idle edge marks where an
    //             expired conversation's recap turn ends)
    //             + the app icon badge (1: its count recounts)
    //             + the account mover (1: a session waiting to move to
    //             another account is looked at again on an activity edge)
    //             + the Design agent's hidden page (1: its idle edge ends
    //             the turn, so the page closes) = 7
    //   exit:     the notifier, the recorder, the workflow agent and the
    //             badge, plus registerMonitorHandlers (1), plus the
    //             workflow engine (1: a session ending frees an agent slot,
    //             so a waiting workflow task may start), plus the
    //             held-messages flush (1: a session ending before its
    //             first run releases the claim on a ride it carried),
    //             plus the Design agent's served build (1: a serve command
    //             that exits on its own marks its build failed), plus the
    //             Design agent's hidden page (1: a Designer that exits
    //             closes its page)                                       = 9
    //
    // `registerMonitorHandlers` is deliberately NOT mocked below, so its real
    // `sessionManager.on('exit', schedulePush)` attaches here - that is how the
    // Agent Monitor learns a session ended and debounces a MONITOR_CHANGED push
    // to every window. It takes no 'activity' listener, because live activity
    // rides the unbuffered `session:activity` push and is patched onto rows in
    // place rather than triggering a snapshot rebuild.
    //
    // If this ever needs to change, re-attribute the count explicitly rather
    // than just bumping the number.
    expect(getOptionalIpcContext()?.desktopNotifier).toBeDefined();
    expect(getSessionManager().listenerCount('activity')).toBe(7);
    expect(getSessionManager().listenerCount('exit')).toBe(9);
  }, 30000);

  it('second call updates mainWindow without re-registering handlers', async () => {
    const { registerAllIpc, getSessionManager } = await import('../../src/main/ipc/register-all');
    const { registerProjectHandlers } = await import('../../src/main/ipc/handlers/projects');
    const { registerTaskCrudHandlers } = await import('../../src/main/ipc/handlers/task-crud');
    const { registerTaskArchiveHandlers } = await import('../../src/main/ipc/handlers/task-archive');
    const { registerTaskMoveHandlers } = await import('../../src/main/ipc/handlers/task-move');
    const { registerTaskBranchHandlers } = await import('../../src/main/ipc/handlers/task-branch');
    const { registerTaskRuntimeOverrideHandlers } = await import('../../src/main/ipc/handlers/task-runtime-override');
    const { registerSessionHandlers } = await import('../../src/main/ipc/handlers/sessions');
    const { registerTransientSessionHandlers } = await import('../../src/main/ipc/handlers/transient-sessions');
    const { registerBoardHandlers } = await import('../../src/main/ipc/handlers/board');
    const { registerBacklogHandlers } = await import('../../src/main/ipc/handlers/backlog');
    const { registerGitDiffHandlers } = await import('../../src/main/ipc/handlers/git-diff');
    const { registerSystemHandlers } = await import('../../src/main/ipc/handlers/system');
    const { registerMobileBridgeHandlers } = await import('../../src/main/ipc/handlers/mobile-bridge');
    const { registerProjectPausedTasksHandlers } = await import('../../src/main/ipc/handlers/project-paused-tasks');
    const { registerProjectBoardHandlers } = await import('../../src/main/ipc/handlers/project-boards');
    const { retrievalService } = await import('../../src/main/retrieval/retrieval-service');

    const window1 = makeMockWindow(1);
    const window2 = makeMockWindow(2);

    registerAllIpc(window1);
    const handleCountAfterFirst = mockHandle.mock.calls.length;
    const onCountAfterFirst = mockOn.mock.calls.length;

    registerAllIpc(window2);

    // No additional ipcMain.handle or ipcMain.on calls -- this is the load-bearing
    // invariant (ipcMain throws on duplicate channel registration).
    expect(mockHandle).toHaveBeenCalledTimes(handleCountAfterFirst);
    expect(mockOn).toHaveBeenCalledTimes(onCountAfterFirst);

    // Every handler-registration function was called exactly once. Keep this
    // list in sync with register-all.ts; a missing entry here means a new
    // handler module can silently double-register on macOS re-activate.
    expect(registerProjectHandlers).toHaveBeenCalledTimes(1);
    expect(registerTaskCrudHandlers).toHaveBeenCalledTimes(1);
    expect(registerTaskArchiveHandlers).toHaveBeenCalledTimes(1);
    expect(registerTaskMoveHandlers).toHaveBeenCalledTimes(1);
    expect(registerTaskBranchHandlers).toHaveBeenCalledTimes(1);
    expect(registerTaskRuntimeOverrideHandlers).toHaveBeenCalledTimes(1);
    expect(registerSessionHandlers).toHaveBeenCalledTimes(1);
    expect(registerTransientSessionHandlers).toHaveBeenCalledTimes(1);
    expect(registerBoardHandlers).toHaveBeenCalledTimes(1);
    expect(registerBacklogHandlers).toHaveBeenCalledTimes(1);
    expect(registerGitDiffHandlers).toHaveBeenCalledTimes(1);
    expect(registerSystemHandlers).toHaveBeenCalledTimes(1);
    expect(registerMobileBridgeHandlers).toHaveBeenCalledTimes(1);
    expect(registerProjectPausedTasksHandlers).toHaveBeenCalledTimes(1);
    expect(registerProjectBoardHandlers).toHaveBeenCalledTimes(1);

    // The second call short-circuits before reaching retrievalService.attach,
    // so it stays called exactly once total across both registerAllIpc calls.
    expect(retrievalService.attach).toHaveBeenCalledTimes(1);

    // Nor does it start a second plan approval writer, which would write
    // every decision file twice and attach a second set of session listeners.
    expect(startPlanApprovalWriterSpy).toHaveBeenCalledTimes(1);

    // Same idempotency guarantee for the mobile bridge: a re-activate on
    // macOS must not construct a second MobileBridgeService (which would
    // hold a second relay connection) nor re-run reconcile() a second time.
    expect(mobileBridgeReconcileSpy).toHaveBeenCalledTimes(1);
    // Nor re-run attachContext() - re-registering the same verb on the
    // router a second time would be a correctness bug even if the mock
    // doesn't throw the way a real double-registration might.
    expect(mobileBridgeAttachContextSpy).toHaveBeenCalledTimes(1);

    // Same guarantee for the desktop notifier, the ActivityIntervalRecorder AND
    // the Agent Monitor's push scheduler: a re-activate on macOS must not attach
    // a second set of SessionManager listeners for any of them (which would
    // double-fire every idle/crash notification, double-write every committed
    // disposition transition to session_activity_intervals, and schedule the
    // monitor's debounced snapshot push twice per session exit). All are reached
    // inside the `if (context) return` idempotency guard at the top of
    // registerAllIpc, so this assertion genuinely exercises that guard rather
    // than passing by accident - it goes red the moment any of those listeners
    // stops being reused across a second registerAllIpc call.
    //
    // Counts as attributed in the first test: activity is the notifier, the
    // recorder, the workflow agent, the turn-end runner, the app badge, the
    // account mover and the Design agent's hidden page; exit is the notifier,
    // the recorder, the workflow agent and the badge plus
    // registerMonitorHandlers, the workflow engine and the held-messages flush,
    // and the Design agent's served build and hidden page.
    expect(getSessionManager().listenerCount('activity')).toBe(7);
    expect(getSessionManager().listenerCount('exit')).toBe(9);
  }, 30000);

  it('second call preserves existing services', async () => {
    const { registerAllIpc, getSessionManager, getTerminalSubmitScheduler, getBoardConfigManager } = await import('../../src/main/ipc/register-all');

    const window1 = makeMockWindow(1);
    const window2 = makeMockWindow(2);

    registerAllIpc(window1);
    const sessionManager1 = getSessionManager();
    const scheduler1 = getTerminalSubmitScheduler();
    const boardConfigManager1 = getBoardConfigManager();

    registerAllIpc(window2);
    const sessionManager2 = getSessionManager();
    const scheduler2 = getTerminalSubmitScheduler();
    const boardConfigManager2 = getBoardConfigManager();

    // Same object references (services not recreated)
    expect(sessionManager2).toBe(sessionManager1);
    expect(scheduler2).toBe(scheduler1);
    expect(boardConfigManager2).toBe(boardConfigManager1);
  }, 30000);

  it('reconciles the startup mobile bridge with a persisted enabled: true', async () => {
    // Regression guard for the mobile-bridge launch un-gate: the startup
    // reconcile in register-all.ts must forward a persisted enabled bit
    // as-is, not force it to false the way the removed __KANGENTIC_DEV__
    // gate did.
    getEffectiveConfigMock.mockReturnValueOnce({
      agent: { maxConcurrentSessions: 8 },
      git: {},
      terminal: {},
      mobileBridge: { enabled: true, relayMode: 'custom', relayUrl: 'wss://relay.example.com' },
    });
    const { registerAllIpc } = await import('../../src/main/ipc/register-all');

    registerAllIpc(makeMockWindow(1));

    expect(mobileBridgeReconcileSpy).toHaveBeenCalledWith({
      enabled: true,
      relayUrl: new URL('wss://relay.example.com').href,
    });
  }, 30000);

  it('applies the configured session cap at registration, before any project is open', async () => {
    // The deferred boot resume of every project (activateAllProjects) runs
    // with no project open, so the cap a project open applies arrives too
    // late for it. A user who lowered the cap must not get the default.
    getEffectiveConfigMock.mockReturnValueOnce({ agent: { maxConcurrentSessions: 2 }, git: {}, terminal: {} });
    const { registerAllIpc, getSessionManager } = await import('../../src/main/ipc/register-all');

    registerAllIpc(makeMockWindow(1));

    expect(getSessionManager().setMaxConcurrent).toHaveBeenCalledWith(2);
  }, 30000);

  // Without the problem kind a report cannot say what was wrong, and without `isPackaged` a
  // packaged app gives up on a program its own update is still writing (Sentry DESKTOP-8V).
  describe('the host program handed to the SSH hosting', () => {
    const resourcesPathBefore = process.resourcesPath;
    afterEach(() => {
      electronApp.isPackaged = false;
      Object.defineProperty(process, 'resourcesPath', { value: resourcesPathBefore, configurable: true, writable: true });
    });

    it.each([
      { build: 'a packaged build', isPackaged: true },
      { build: 'a development build', isPackaged: false },
    ])('returns what the read found, problem kind included, and says whether it may still arrive: $build', async ({ isPackaged }) => {
      electronApp.isPackaged = isPackaged;
      // Electron sets it; plain node has none, and the packaged directory is joined onto it.
      Object.defineProperty(process, 'resourcesPath', { value: '/mock/resources', configurable: true, writable: true });
      hosting.deps.length = 0;
      const { registerAllIpc } = await import('../../src/main/ipc/register-all');

      registerAllIpc(makeMockWindow(1));
      const handed = hosting.deps[0] as import('../../src/main/remote/remote-hosting').RemoteHostingDeps;
      const read = { assets: [], problem: 'The host program is not on disk yet.', problemKind: 'file_missing' as const };
      readHostAssetsMock.mockReturnValueOnce(read);

      expect(handed.hostAsset()).toEqual(read);
      expect(handed.programMayArrive).toBe(isPackaged);
    }, 30000);
  });

  describe('TRACK_RENDERER_ERROR analytics handler', () => {
    // register-all.ts wires exactly one direct `ipcMain.on(...)` call (the
    // rest of the suite only exercises `registerXxxHandlers`, which are
    // themselves mocked out and never touch the real ipcMain.on). Coverage
    // hole this closes: nothing else in the repo ever invokes this callback,
    // so reverting its second parameter to the old one-arg form, or removing
    // a runtime guard, would fail nothing without these tests.
    type TrackRendererErrorCallback = (
      event: unknown,
      message: string,
      context?: RendererErrorContext,
    ) => void;

    function getTrackRendererErrorCallback(): TrackRendererErrorCallback {
      const entry = mockOn.mock.calls.find((call) => call[0] === IPC.TRACK_RENDERER_ERROR);
      if (!entry) {
        throw new Error('ipcMain.on was never called with IPC.TRACK_RENDERER_ERROR');
      }
      return entry[1] as TrackRendererErrorCallback;
    }

    it('sends boundary and panel when full context is provided, and nothing else', async () => {
      const { registerAllIpc } = await import('../../src/main/ipc/register-all');
      const { trackEvent } = await import('../../src/main/analytics/analytics');
      registerAllIpc(makeMockWindow(1));

      const callback = getTrackRendererErrorCallback();
      callback({}, 'Cannot read properties of undefined (reading split)', {
        boundary: 'panel',
        panel: 'Changes panel',
      });

      // Exactly these four: the `components` trail was removed (a minified
      // bundle made it unreadable and Sentry owns the real stack), so a
      // regression that reintroduced a fifth property would fail here.
      expect(vi.mocked(trackEvent)).toHaveBeenCalledWith('app_error', {
        source: 'error_boundary',
        message: 'Cannot read properties of undefined (reading split)',
        boundary: 'panel',
        panel: 'Changes panel',
      });
      const [, props] = vi.mocked(trackEvent).mock.calls[0];
      expect(Object.keys(props ?? {}).sort()).toEqual(['boundary', 'message', 'panel', 'source']);
    }, 30000);

    it('omits boundary and panel when no context argument is given', async () => {
      const { registerAllIpc } = await import('../../src/main/ipc/register-all');
      const { trackEvent } = await import('../../src/main/analytics/analytics');
      registerAllIpc(makeMockWindow(1));

      const callback = getTrackRendererErrorCallback();
      callback({}, 'boom');

      const trackEventMock = vi.mocked(trackEvent);
      expect(trackEventMock).toHaveBeenCalledTimes(1);
      const [, props] = trackEventMock.mock.calls[0];
      // An explicit key-presence check, not toEqual/toHaveBeenCalledWith:
      // Jest/vitest's default object equality treats a key present with an
      // `undefined` value the same as a key that is genuinely absent, so
      // toEqual({ source, message }) would pass even if the handler
      // regressed to unconditionally writing `props.boundary = undefined`.
      // The keys must be ABSENT, which only Object.keys can prove.
      expect(Object.keys(props ?? {}).sort()).toEqual(['message', 'source']);
      expect(props).toMatchObject({ source: 'error_boundary', message: 'boom' });
    }, 30000);

    it('does not throw on a malformed payload and omits only the malformed fields', async () => {
      const { registerAllIpc } = await import('../../src/main/ipc/register-all');
      const { trackEvent } = await import('../../src/main/analytics/analytics');
      registerAllIpc(makeMockWindow(1));

      const callback = getTrackRendererErrorCallback();
      // RendererErrorContext is erased at the IPC boundary: a renderer could
      // send a payload that violates the compile-time type at runtime.
      // `panel` as a number is exactly the shape that would throw inside
      // `.slice()` without the per-field typeof guard - a throw here silently
      // drops the error report (the global uncaughtException handler swallows
      // it). The extra field is a stale renderer still sending the retired
      // component stack; it must be ignored, not forwarded.
      const malformedContext = {
        boundary: 'panel',
        panel: 42,
        componentStack: { not: 'a string' },
      } as unknown as RendererErrorContext;

      expect(() => {
        callback({}, undefined as unknown as string, malformedContext);
      }).not.toThrow();

      const trackEventMock = vi.mocked(trackEvent);
      expect(trackEventMock).toHaveBeenCalledTimes(1);
      const [, props] = trackEventMock.mock.calls[0];
      expect(Object.keys(props ?? {}).sort()).toEqual(['boundary', 'message', 'source']);
      expect(props).toMatchObject({
        source: 'error_boundary',
        message: 'Unknown error',
        boundary: 'panel',
      });
    }, 30000);

    it('truncates panel to MAX_ANALYTICS_STRING_LENGTH characters', async () => {
      const { registerAllIpc } = await import('../../src/main/ipc/register-all');
      const { trackEvent, MAX_ANALYTICS_STRING_LENGTH } = await import(
        '../../src/main/analytics/analytics'
      );
      registerAllIpc(makeMockWindow(1));

      const callback = getTrackRendererErrorCallback();
      const longPanel = 'p'.repeat(MAX_ANALYTICS_STRING_LENGTH + 20);
      callback({}, 'boom', { boundary: 'panel', panel: longPanel });

      const trackEventMock = vi.mocked(trackEvent);
      const [, props] = trackEventMock.mock.calls[0];
      expect(props?.panel).toBe(longPanel.slice(0, MAX_ANALYTICS_STRING_LENGTH));
      expect(props?.panel).toHaveLength(MAX_ANALYTICS_STRING_LENGTH);
    }, 30000);
  });

  describe('TRACK_FEATURE_USED analytics handler', () => {
    // register-all.ts wires a second direct `ipcMain.on(...)` call alongside
    // TRACK_RENDERER_ERROR: a renderer-reported feature name is re-validated
    // against the curated allowlist (isKnownAnalyticsFeature) before being
    // forwarded to trackFeatureUsed, since the string is erased at the IPC
    // boundary and a compromised or drifted renderer could otherwise invent
    // event vocabulary. `analytics/usage` is left REAL (not mocked) so this
    // exercises the actual allowlist check, not a stand-in for it; only the
    // underlying `analytics/analytics` trackEvent sink (which usage.ts's
    // trackFeatureUsed calls into) is mocked.
    type TrackFeatureUsedCallback = (event: unknown, feature: string) => void;

    function getTrackFeatureUsedCallback(): TrackFeatureUsedCallback {
      const entry = mockOn.mock.calls.find((call) => call[0] === IPC.TRACK_FEATURE_USED);
      if (!entry) {
        throw new Error('ipcMain.on was never called with IPC.TRACK_FEATURE_USED');
      }
      return entry[1] as TrackFeatureUsedCallback;
    }

    it('forwards a known feature name to trackFeatureUsed', async () => {
      const { registerAllIpc } = await import('../../src/main/ipc/register-all');
      const { trackEvent } = await import('../../src/main/analytics/analytics');
      registerAllIpc(makeMockWindow(1));

      const callback = getTrackFeatureUsedCallback();
      callback({}, 'quick_find');

      // Red: removing the `isKnownAnalyticsFeature` guard or the
      // `trackFeatureUsed` call in register-all.ts's TRACK_FEATURE_USED
      // handler leaves this at 0 matching calls - trackFeatureUsed's own
      // once-per-day dedup (usage.ts) is real here, so a single call is the
      // correct expectation for a fresh module instance.
      expect(vi.mocked(trackEvent)).toHaveBeenCalledWith('feature_used', { feature: 'quick_find' });
    }, 30000);

    it('drops a non-string feature value with zero forwarding', async () => {
      const { registerAllIpc } = await import('../../src/main/ipc/register-all');
      const { trackEvent } = await import('../../src/main/analytics/analytics');
      registerAllIpc(makeMockWindow(1));

      const callback = getTrackFeatureUsedCallback();
      callback({}, 123 as unknown as string);

      const featureUsedCalls = vi.mocked(trackEvent).mock.calls.filter((call) => call[0] === 'feature_used');
      expect(featureUsedCalls).toEqual([]);
    }, 30000);

    it('drops an unknown feature name with zero forwarding', async () => {
      const { registerAllIpc } = await import('../../src/main/ipc/register-all');
      const { trackEvent } = await import('../../src/main/analytics/analytics');
      registerAllIpc(makeMockWindow(1));

      const callback = getTrackFeatureUsedCallback();
      callback({}, 'made_up_feature');

      const featureUsedCalls = vi.mocked(trackEvent).mock.calls.filter((call) => call[0] === 'feature_used');
      expect(featureUsedCalls).toEqual([]);
    }, 30000);
  });

  describe('ANALYTICS_GET_CLIENT_ID handler', () => {
    // The renderer reads the install id through this channel. It must hand back
    // what analytics.ts holds, and null (never undefined, which the IPC bridge
    // would turn into a missing value) while the id is not yet resolved.
    // Red-green: drop the `?? null` and the first test goes red; return a
    // constant and the second does.
    type GetClientIdHandler = () => string | null;

    async function registerAndGetHandler(): Promise<GetClientIdHandler> {
      const { registerAllIpc } = await import('../../src/main/ipc/register-all');
      registerAllIpc(makeMockWindow(1));
      const entry = mockHandle.mock.calls.find((call) => call[0] === IPC.ANALYTICS_GET_CLIENT_ID);
      if (!entry) throw new Error('ipcMain.handle was never called with IPC.ANALYTICS_GET_CLIENT_ID');
      return entry[1] as GetClientIdHandler;
    }

    it('answers null while no client id has been set', async () => {
      const handler = await registerAndGetHandler();
      const { getAnalyticsClientId } = await import('../../src/main/analytics/analytics');
      vi.mocked(getAnalyticsClientId).mockReturnValue(undefined);

      expect(handler()).toBeNull();
    }, 30000);

    it('answers the client id analytics holds', async () => {
      const handler = await registerAndGetHandler();
      const { getAnalyticsClientId } = await import('../../src/main/analytics/analytics');
      vi.mocked(getAnalyticsClientId).mockReturnValue('install-1');

      expect(handler()).toBe('install-1');
    }, 30000);
  });

  describe('typed text that never went in', () => {
    // TerminalSubmit's last argument is optional, so dropping it compiles. The design
    // guide's record of a column's message is then never taken back (#1448).
    it('reaches the text observer through the recorder TerminalSubmit is given', async () => {
      const { registerAllIpc, getSessionManager } = await import('../../src/main/ipc/register-all');
      const { onKangenticText } = await import('../../src/main/automations/turn-end/typed-message-ledger');
      registerAllIpc(makeMockWindow(1));
      const observer = { given: vi.fn(), notDelivered: vi.fn() };
      onKangenticText(observer);
      vi.mocked(getSessionManager().getSession).mockReturnValue({ projectId: 'project-1', taskId: 'task-1' } as Session);

      const recordNotDelivered = wired.terminalSubmitArgs[0][3] as (sessionId: string, text: string) => void;
      recordNotDelivered('session-1', 'column message');

      expect(observer.notDelivered.mock.calls).toEqual([['project-1', 'session-1', 'column message']]);
      expect(observer.given).not.toHaveBeenCalled();
    }, 30000);
  });

  describe('pty host loss recovery wiring', () => {
    // SessionManager emits 'pty-host-lost' with the sessions the dying host took
    // down, then 'pty-host-restarted' once a host answers again. register-all.ts
    // files the lost ids per project and, on the restart, hands exactly those to
    // recoverSessionsAfterPtyHostLoss, then forgets them. Red-green: drop the
    // `.clear()` and the second-restart test goes red (a stale resume); hand the
    // recovery the live map instead of the copy and the grouping test goes red
    // (the clear empties it before the size check, so recovery is never called).
    const RECOVERY_LOST_MAP_ARGUMENT = 1;

    async function startWiring(projectBySession: Record<string, string>) {
      const { registerAllIpc, getSessionManager, getOptionalIpcContext } = await import('../../src/main/ipc/register-all');
      const { recoverSessionsAfterPtyHostLoss } = await import('../../src/main/ipc/handlers/projects');
      registerAllIpc(makeMockWindow(1));
      const sessionManager = getSessionManager();
      vi.mocked(sessionManager.getSessionProjectId).mockImplementation((sessionId) => projectBySession[sessionId]);
      const recoveries = () => vi.mocked(recoverSessionsAfterPtyHostLoss).mock.calls;
      return { sessionManager, recoveries, getOptionalIpcContext };
    }

    it('files lost sessions per project and resumes exactly those, only once a host is back', async () => {
      const { sessionManager, recoveries, getOptionalIpcContext } = await startWiring({
        'session-a': 'project-1',
        'session-b': 'project-1',
        'session-c': 'project-2',
      });

      // Two separate losses before any restart accumulate into the same project.
      // 'session-gone' has no project any more, so there is nothing to resume.
      sessionManager.emit('pty-host-lost', ['session-a', 'session-gone']);
      sessionManager.emit('pty-host-lost', ['session-b', 'session-c']);
      expect(recoveries()).toHaveLength(0);

      sessionManager.emit('pty-host-restarted');

      expect(recoveries()).toHaveLength(1);
      expect(recoveries()[0][0] === getOptionalIpcContext()).toBe(true);
      const lostByProject = recoveries()[0][RECOVERY_LOST_MAP_ARGUMENT];
      expect([...lostByProject.keys()].sort()).toEqual(['project-1', 'project-2']);
      expect([...(lostByProject.get('project-1') ?? [])].sort()).toEqual(['session-a', 'session-b']);
      expect([...(lostByProject.get('project-2') ?? [])]).toEqual(['session-c']);
    }, 30000);

    it('hands each loss over once: a second restart resumes nothing, and the next loss starts clean', async () => {
      const { sessionManager, recoveries } = await startWiring({
        'session-a': 'project-1',
        'session-d': 'project-2',
      });

      sessionManager.emit('pty-host-lost', ['session-a']);
      sessionManager.emit('pty-host-restarted');
      expect(recoveries()).toHaveLength(1);

      // The in-process fallback or a later respawn can announce another restart
      // with nothing lost in between.
      sessionManager.emit('pty-host-restarted');
      expect(recoveries()).toHaveLength(1);

      // A fresh loss carries only its own sessions, not the first loss again.
      sessionManager.emit('pty-host-lost', ['session-d']);
      sessionManager.emit('pty-host-restarted');
      expect(recoveries()).toHaveLength(2);
      const secondLostByProject = recoveries()[1][RECOVERY_LOST_MAP_ARGUMENT];
      expect([...secondLostByProject.keys()]).toEqual(['project-2']);
      expect([...(secondLostByProject.get('project-2') ?? [])]).toEqual(['session-d']);
    }, 30000);

    it('a restart that follows no loss resumes nothing', async () => {
      const { sessionManager, recoveries } = await startWiring({});

      sessionManager.emit('pty-host-restarted');

      expect(recoveries()).toHaveLength(0);
    }, 30000);

    describe('Command Terminals the host took down', () => {
      // A terminal's registry row goes as its PTY's exit is reported, before
      // 'pty-host-lost' fires, so register-all captures it from its removal. Red-green:
      // drop the terminals from the restart's `size > 0` check and the first test goes
      // red; hand recovery the live map and the grouping test goes red; drop the
      // `.clear()` and the second restart passes the first loss again; pass the
      // reaper no `willRestore` and the last test finds a reap scheduled.
      const RECOVERY_LOST_TERMINALS_ARGUMENT = 2;

      function lostTerminalSession(sessionId: string, projectId: string, overrides: Partial<Session> = {}): Session {
        return {
          id: sessionId,
          taskId: `tag-${sessionId}`,
          projectId,
          status: 'exited',
          exitCode: PTY_HOST_LOST_EXIT_CODE,
          transient: true,
          agentSessionId: `conversation-${sessionId}`,
          hasUserInput: true,
          cwd: '/mock/project',
          shell: 'pwsh',
          commandTerminalSlot: 'slot-1',
          ...overrides,
        } as Session;
      }

      async function startWiringWithTerminals() {
        const { registerAllIpc, getSessionManager } = await import('../../src/main/ipc/register-all');
        const { recoverSessionsAfterPtyHostLoss } = await import('../../src/main/ipc/handlers/projects');
        const window = { id: 1, isDestroyed: () => false, webContents: { send: vi.fn() } };
        registerAllIpc(window as unknown as import('electron').BrowserWindow);
        const sessionManager = getSessionManager();
        const remove = (session: Session) => sessionManager.emit('session-removed', session.id, session);
        const recoveries = () => vi.mocked(recoverSessionsAfterPtyHostLoss).mock.calls;
        return { sessionManager, recoveries, remove };
      }

      it('asks the remote host to settle ownership when a queued terminal is cancelled before it starts', async () => {
        const { remove } = await startWiringWithTerminals();
        const { getOptionalIpcContext } = await import('../../src/main/ipc/register-all');
        const { endRemoteCommandTerminal, settleFailedRemoteCommandTerminal } = await import('../../src/main/ipc/helpers/remote-command-terminals');
        const context = getOptionalIpcContext()!;
        const project = { id: 'remote-project', remote: { hostId: 'host', path: '/remote' } } as Project;
        vi.mocked(context.projectRepo.getById).mockReturnValue(project);

        remove(lostTerminalSession('remote-queued', project.id, { exitCode: -1 }));
        expect(settleFailedRemoteCommandTerminal).toHaveBeenCalledWith(context, project, 'remote-queued');
        expect(endRemoteCommandTerminal).not.toHaveBeenCalled();

        remove(lostTerminalSession('remote-live', project.id, { status: 'running', exitCode: null }));
        expect(endRemoteCommandTerminal).toHaveBeenCalledWith(project.id, 'remote-live');
      });

      it('stores the conversation an SSH terminal reports, which keeps Earlier from resuming it while its host runs it', async () => {
        const { sessionManager } = await startWiringWithTerminals();
        const { getOptionalIpcContext } = await import('../../src/main/ipc/register-all');
        const { updateRemoteCommandTerminalConversation } = await import('../../src/main/ipc/helpers/remote-command-terminals');
        const project = { id: 'remote-project', remote: { hostId: 'host', path: '/remote' } } as Project;
        vi.mocked(getOptionalIpcContext()!.projectRepo.getById).mockReturnValue(project);
        vi.mocked(sessionManager.getSession).mockReturnValue(lostTerminalSession('remote-live', project.id, { status: 'running', exitCode: null }));

        sessionManager.emit('agent-session-id', 'remote-live', 'tag-remote-live', project.id, 'conversation-new');

        expect(updateRemoteCommandTerminalConversation).toHaveBeenCalledWith(project.id, 'remote-live', 'conversation-new');
      }, 30000);

      it('still hands them to recovery when the crash took down no task session', async () => {
        const { sessionManager, recoveries, remove } = await startWiringWithTerminals();

        remove(lostTerminalSession('terminal-1', 'project-1'));
        sessionManager.emit('pty-host-lost', ['terminal-1']);
        sessionManager.emit('pty-host-restarted');

        expect(recoveries()).toHaveLength(1);
        const [, lostTasksByProject, lostTerminalsByProject] = recoveries()[0];
        expect(lostTasksByProject.size).toBe(0);
        expect([...lostTerminalsByProject.keys()]).toEqual(['project-1']);
        expect(lostTerminalsByProject.get('project-1')?.map((lost) => lost.agentSessionId)).toEqual(['conversation-terminal-1']);
      }, 30000);

      it('files two terminals of one project together and a second project apart', async () => {
        const { sessionManager, recoveries, remove } = await startWiringWithTerminals();

        remove(lostTerminalSession('terminal-1', 'project-1'));
        remove(lostTerminalSession('terminal-2', 'project-1', { commandTerminalSlot: 'slot-2' }));
        remove(lostTerminalSession('terminal-3', 'project-2'));
        sessionManager.emit('pty-host-lost', ['terminal-1', 'terminal-2', 'terminal-3']);
        sessionManager.emit('pty-host-restarted');

        expect(recoveries()).toHaveLength(1);
        const lostTerminalsByProject = recoveries()[0][RECOVERY_LOST_TERMINALS_ARGUMENT];
        expect([...lostTerminalsByProject.keys()].sort()).toEqual(['project-1', 'project-2']);
        expect(lostTerminalsByProject.get('project-1')?.map((lost) => lost.agentSessionId))
          .toEqual(['conversation-terminal-1', 'conversation-terminal-2']);
        expect(lostTerminalsByProject.get('project-2')?.map((lost) => lost.agentSessionId))
          .toEqual(['conversation-terminal-3']);
      }, 30000);

      it('hands each loss over once: a second restart passes nothing, and the next loss starts clean', async () => {
        const { sessionManager, recoveries, remove } = await startWiringWithTerminals();

        remove(lostTerminalSession('terminal-1', 'project-1'));
        sessionManager.emit('pty-host-restarted');
        expect(recoveries()).toHaveLength(1);

        sessionManager.emit('pty-host-restarted');
        expect(recoveries()).toHaveLength(1);

        remove(lostTerminalSession('terminal-4', 'project-2'));
        sessionManager.emit('pty-host-restarted');
        expect(recoveries()).toHaveLength(2);
        const secondLostTerminals = recoveries()[1][RECOVERY_LOST_TERMINALS_ARGUMENT];
        expect([...secondLostTerminals.keys()]).toEqual(['project-2']);
        expect(secondLostTerminals.get('project-2')?.map((lost) => lost.agentSessionId)).toEqual(['conversation-terminal-4']);
      }, 30000);

      it('captures nothing for a terminal nobody used, a workflow agent or a task session', async () => {
        const { sessionManager, recoveries, remove } = await startWiringWithTerminals();

        remove(lostTerminalSession('unused', 'project-1', { hasUserInput: false }));
        remove(lostTerminalSession('workflow-agent', 'project-1', { workflowId: 'workflow-1' }));
        remove(lostTerminalSession('task-session', 'project-1', { transient: false }));
        sessionManager.emit('pty-host-restarted');

        expect(recoveries()).toHaveLength(0);
      }, 30000);

      it("gives the leftover reaper the real predicate: a terminal that comes back is not reaped, one that does not is", async () => {
        const { remove } = await startWiringWithTerminals();
        vi.useFakeTimers();
        try {
          const timersBefore = vi.getTimerCount();

          remove(lostTerminalSession('comes-back', 'project-1'));
          expect(vi.getTimerCount()).toBe(timersBefore);

          // Nobody used it: nothing to resume, so its leftovers are reaped as at any end.
          remove(lostTerminalSession('stays-gone', 'project-1', { hasUserInput: false, agentSessionId: null }));
          expect(vi.getTimerCount()).toBe(timersBefore + 1);
        } finally {
          vi.useRealTimers();
        }
      }, 30000);
    });
  });

  describe('worktree reap identity stop wiring', () => {
    // register-all.ts is the only place the worktree reaper is told how to stop
    // a process by identity. Without that registration a Windows reap kills by
    // the bare pid its scan read, which Windows may have handed to a stranger by
    // then. Red-green: delete the setIdentityTreeStop call and both tests go
    // red at the registration check; swap the two arguments and the first goes
    // red; return something other than the host's answer and the second does.
    async function startWiring() {
      const { registerAllIpc, getSessionManager } = await import('../../src/main/ipc/register-all');
      registerAllIpc(makeMockWindow(1));
      expect(setIdentityTreeStopSpy, 'registerAllIpc must register a stop with the worktree reaper').toHaveBeenCalledTimes(1);
      const registeredStop = setIdentityTreeStopSpy.mock.calls[0][0] as IdentityTreeStop;
      return { registeredStop, sessionManager: getSessionManager() };
    }

    it('registers a stop at startup that reaches the pty host with the pid, then the creation time', async () => {
      const { registeredStop, sessionManager } = await startWiring();
      expect(sessionManager.stopProcessByCreationTime).not.toHaveBeenCalled();

      const outcome = await registeredStop({ pid: 4242, startedAtMs: 1_792_057_142_367 });

      expect(sessionManager.stopProcessByCreationTime).toHaveBeenCalledTimes(1);
      expect(sessionManager.stopProcessByCreationTime).toHaveBeenCalledWith(4242, 1_792_057_142_367);
      expect(outcome).toBe('stopped');
    }, 30000);

    it('hands back the host\'s answer as it came, so a stop the host could not make is never reported as done', async () => {
      const { registeredStop, sessionManager } = await startWiring();
      vi.mocked(sessionManager.stopProcessByCreationTime)
        .mockResolvedValueOnce('failed')
        .mockResolvedValueOnce('ended');

      expect(await registeredStop({ pid: 11, startedAtMs: 1_000 })).toBe('failed');
      expect(await registeredStop({ pid: 12, startedAtMs: 2_000 })).toBe('ended');
    }, 30000);
  });

  describe('links registerAllIpc hands to services built before the context exists', () => {
    // Each consumer of these is tested alone with its dependency handed in
    // directly, and the dependency is optional or a callback, so a call site
    // that stops handing it over breaks none of those suites. Registering for
    // real and then using what was handed over is the only check that sees it.
    // Red-green: delete the `setOnConfigApplied(...)` line, the
    // `isSessionInOwnCall` option or the `stopBackgroundSession` property in
    // register-all.ts and the matching test fails; point any of them at a stub
    // and the behavior assertion fails. For `setTaskWindowLookup`, delete the
    // call, or drop its `!== null`, and the window lookup test goes red.

    it('hands the session manager a lookup that is true only while a window holds the task open', async () => {
      // The idle sweep never pauses a task whose window is open, and it asks
      // through this lookup. Dropping the call, or the `!== null`, leaves every
      // other suite green while open windows stop holding the pause off.
      const { registerAllIpc, getSessionManager } = await import('../../src/main/ipc/register-all');
      // Same module registry as register-all's import, so the same registry instance.
      const { detailOwnerRegistry } = await import('../../src/main/ipc/handlers/task-detail-ownership');
      registerAllIpc(makeMockWindow(1));

      const registrations = vi.mocked(getSessionManager().setTaskWindowLookup).mock.calls;
      expect(registrations).toHaveLength(1);
      const hasOpenWindow = registrations[0][0];
      const projectId = 'project-window-lookup';
      const taskId = 'task-window-lookup';
      expect(hasOpenWindow(projectId, taskId)).toBe(false);

      detailOwnerRegistry.syncOwned(1, 'board', [{ projectId, taskId }]);
      expect(hasOpenWindow(projectId, taskId)).toBe(true);
      expect(hasOpenWindow('another-project', taskId)).toBe(false);
      expect(hasOpenWindow(projectId, 'another-task')).toBe(false);

      detailOwnerRegistry.releaseAllFor(1);
      expect(hasOpenWindow(projectId, taskId)).toBe(false);
    }, 30000);

    it('hands the session manager a lookup that also counts a window left open in a backgrounded project', async () => {
      // The owner switched away with the task's window open. It is off screen, so
      // no renderer owns it, and the lookup reads the layout the renderer saved.
      // Red-green: drop the saved-layout half of the lookup and this goes red.
      const { registerAllIpc, getSessionManager, getOptionalIpcContext } = await import('../../src/main/ipc/register-all');
      const projectId = 'project-left-open';
      const taskId = 'task-left-open';
      const previousConfig = wired.loadedConfig.value;
      wired.loadedConfig.value = {
        ...previousConfig,
        workspaceByProject: {
          [projectId]: {
            version: WORKSPACE_SCHEMA_VERSION,
            windows: [{ taskId, kind: 'task-detail', title: 'Left open', geometry: { x: 0, y: 0, w: 0.5, h: 0.5 }, restoreGeometry: null, state: 'floating' }],
            tileTree: null,
            tileTreeRect: { x: 0, y: 0, w: 1, h: 1 },
            focusedTaskId: null,
          },
        },
      };
      try {
        registerAllIpc(makeMockWindow(1));
        const context = getOptionalIpcContext();
        if (!context) throw new Error('registerAllIpc built no context');
        const hasOpenWindow = vi.mocked(getSessionManager().setTaskWindowLookup).mock.calls[0][0];

        context.currentProjectId = 'project-in-front';
        expect(hasOpenWindow(projectId, taskId)).toBe(true);
        expect(hasOpenWindow(projectId, 'another-task')).toBe(false);

        // Back in front, its live windows answer, and none is open.
        context.currentProjectId = projectId;
        expect(hasOpenWindow(projectId, taskId)).toBe(false);
      } finally {
        wired.loadedConfig.value = previousConfig;
      }
    }, 30000);

    it('drains the agent queue when a board config is applied', async () => {
      // A teammate raising a column's agent limit in kangentic.json ends no
      // session, so this is the only thing that starts what the old limit queued.
      const { registerAllIpc, getSessionManager, getBoardConfigManager } = await import('../../src/main/ipc/register-all');
      registerAllIpc(makeMockWindow(1));

      const registrations = vi.mocked(getBoardConfigManager().setOnConfigApplied).mock.calls;
      expect(registrations).toHaveLength(1);
      const onConfigApplied = registrations[0][0];
      expect(getSessionManager().drainQueue).not.toHaveBeenCalled();

      onConfigApplied();

      expect(getSessionManager().drainQueue).toHaveBeenCalledTimes(1);
    }, 30000);

    it('hands the desktop notifier the real own-call mark, set by a call and dropped on release', async () => {
      // Dropping the option (the notifier reads it with `?.`) silently turns the
      // guard off, and every own-call idle raises a notification for a session
      // that is about to end.
      const { registerAllIpc } = await import('../../src/main/ipc/register-all');
      // Imported after register-all in the same module registry, so this is the
      // instance register-all's import resolved to.
      const { markOwnCallSession } = await import('../../src/main/ipc/handlers/own-call-turn-wait');
      registerAllIpc(makeMockWindow(1));

      expect(wired.desktopNotifierOptions).toHaveLength(1);
      const options = wired.desktopNotifierOptions[0] as DesktopNotifierOptions;
      expect(options.isSessionInOwnCall).toBeTypeOf('function');
      const sessionId = 'session-own-call-wiring';
      expect(options.isSessionInOwnCall?.(sessionId)).toBe(false);

      const release = markOwnCallSession(sessionId);
      expect(options.isSessionInOwnCall?.(sessionId)).toBe(true);
      expect(options.isSessionInOwnCall?.('another-session')).toBe(false);

      release();
      expect(options.isSessionInOwnCall?.(sessionId)).toBe(false);
    }, 30000);

    it('stops a Command Terminal\'s background session through the live context when the terminal ends', async () => {
      // `stopBackgroundSession` is optional on the reaper and its own tests hand
      // it a spy, so dropping this line leaves them green while an ended terminal
      // stops stopping the background session and the reap kills it with no exit.
      const { registerAllIpc, getOptionalIpcContext } = await import('../../src/main/ipc/register-all');
      registerAllIpc(makeMockWindow(1));

      expect(wired.leftoverReaperDeps).toHaveLength(1);
      const deps = wired.leftoverReaperDeps[0] as ConstructorParameters<typeof CommandTerminalLeftoverReaper>[0];
      expect(deps.stopBackgroundSession).toBeTypeOf('function');
      const ended: EndedCommandTerminal = {
        agentName: 'claude',
        agentSessionId: 'agent-session-1',
        cwd: '/mock/project',
        cliTarget: null,
      };

      await deps.stopBackgroundSession?.(ended);

      expect(wired.stopEndedBackgroundSession).toHaveBeenCalledTimes(1);
      const [context, stoppedTerminal] = wired.stopEndedBackgroundSession.mock.calls[0];
      // The context itself, read when the stop runs, and the terminal as the reaper snapshotted it.
      expect(context === getOptionalIpcContext()).toBe(true);
      expect(stoppedTerminal).toBe(ended);
    }, 30000);

    async function wireReaperDeps() {
      const { registerAllIpc, getSessionManager } = await import('../../src/main/ipc/register-all');
      registerAllIpc(makeMockWindow(1));
      expect(wired.leftoverReaperDeps).toHaveLength(1);
      const deps = wired.leftoverReaperDeps[0] as ConstructorParameters<typeof CommandTerminalLeftoverReaper>[0];
      return { deps, sessionManager: getSessionManager() };
    }

    it('resolves a Command Terminal reap as failed only when reapTaskLeftovers signalled onIncomplete', async () => {
      // Nothing else reaps a Command Terminal's tag, so the reaper retries on `failed`.
      // Red-green: return 'done' unconditionally, or drop the onIncomplete callback, and the first half fails.
      const { deps } = await wireReaperDeps();
      const task = { id: 'terminal-task-1', worktree_path: null, title: 'Terminal' };

      reapTaskLeftoversMock.mockImplementationOnce(async (...args: unknown[]) => {
        const options = args[3] as { onIncomplete?: () => void };
        options.onIncomplete?.();
      });
      await expect(deps.reap('/mock/project', task, ['Ubuntu'])).resolves.toBe('failed');

      reapTaskLeftoversMock.mockImplementationOnce(async () => undefined);
      await expect(deps.reap('/mock/project', task, ['Ubuntu'])).resolves.toBe('done');

      const [, projectPath, tasks, options] = reapTaskLeftoversMock.mock.calls[1];
      expect(projectPath).toBe('/mock/project');
      expect(tasks).toEqual([task]);
      expect(options).toMatchObject({ wslDistros: ['Ubuntu'], skipStopScript: true });
    }, 30000);

    it('counts a tag as live when a session runs under it or its slot is still starting', async () => {
      // Red-green: drop the `||` slot half and the slot case fails; read another id and the taskId case fails.
      const { deps, sessionManager } = await wireReaperDeps();
      const { isCommandTerminalSlotStarting } = await import('../../src/main/ipc/handlers/transient-sessions');
      const session = { taskId: 'terminal-task-1', projectId: 'project-1', commandTerminalSlot: 'slot-a' } as unknown as Session;

      expect(deps.tagIsLive(session)).toBe(false);

      vi.mocked(sessionManager.hasLiveOrStartingSession).mockImplementation((taskId: string) => taskId === 'terminal-task-1');
      expect(deps.tagIsLive(session)).toBe(true);
      expect(sessionManager.hasLiveOrStartingSession).toHaveBeenCalledWith('terminal-task-1');

      vi.mocked(sessionManager.hasLiveOrStartingSession).mockReturnValue(false);
      vi.mocked(isCommandTerminalSlotStarting).mockImplementation((projectId: string, slot: unknown) => projectId === 'project-1' && slot === 'slot-a');
      expect(deps.tagIsLive(session)).toBe(true);
      expect(isCommandTerminalSlotStarting).toHaveBeenCalledWith('project-1', 'slot-a');

      vi.mocked(isCommandTerminalSlotStarting).mockReturnValue(false);
      expect(deps.tagIsLive(session)).toBe(false);
    }, 30000);
  });

  describe('the launch settle signal hears the session manager', () => {
    // registerAllIpc counts an agent as starting when its session first runs and when it first
    // draws, once per session id, and stops listening once the launch settles. The engine is
    // pinned in boot-settle.test.ts; this is the only place the call site is. Time is read
    // through the real engine: a start at t=10 s moves the settle point from the 15 s floor to
    // 20 s (10 s of quiet), so the clock shows which events were counted.
    // Red-green: drop `noteAgentStarting()` from either listener and its test settles at the floor;
    // drop the `startedSessions` guard and the repeat test moves the settle point to 28 s; drop
    // the `off` calls and the listener counts stay put.
    const QUIET_MS = 10_000;
    const FLOOR_MS = 15_000;

    afterEach(async () => {
      const { resetBootSettleForTests } = await import('../../src/main/boot-settle');
      resetBootSettleForTests();
      vi.useRealTimers();
    });

    async function startWiring() {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      // Imported first so register-all resolves the same boot-settle instance.
      const bootSettle = await import('../../src/main/boot-settle');
      const { registerAllIpc, getSessionManager } = await import('../../src/main/ipc/register-all');
      bootSettle.beginBoot();
      registerAllIpc(makeMockWindow(1));
      bootSettle.noteWindowLoaded();
      const sessionManager = getSessionManager();
      return { bootSettle, sessionManager };
    }

    function sessionOf(id: string, status: string): Session {
      return { id, status } as Session;
    }

    it('counts a session that starts running as an agent starting, and a repeat for the same id as nothing', async () => {
      const { bootSettle, sessionManager } = await startWiring();
      await vi.advanceTimersByTimeAsync(10_000);
      sessionManager.emit('session-changed', 'session-a', sessionOf('session-a', 'running'));

      // The same session reporting running again must not restart the quiet period.
      await vi.advanceTimersByTimeAsync(8_000);
      sessionManager.emit('session-changed', 'session-a', sessionOf('session-a', 'running'));

      // The start at 10 s holds the launch past the 15 s floor, to 20 s.
      await vi.advanceTimersByTimeAsync(1_900);
      expect(bootSettle.isBootSettled()).toBe(false);
      await vi.advanceTimersByTimeAsync(600);
      expect(bootSettle.isBootSettled()).toBe(true);
    });

    it('counts a second session id as another start', async () => {
      const { bootSettle, sessionManager } = await startWiring();
      await vi.advanceTimersByTimeAsync(10_000);
      sessionManager.emit('session-changed', 'session-a', sessionOf('session-a', 'running'));
      await vi.advanceTimersByTimeAsync(8_000);
      sessionManager.emit('session-changed', 'session-b', sessionOf('session-b', 'running'));

      await vi.advanceTimersByTimeAsync(QUIET_MS - 1);
      expect(bootSettle.isBootSettled()).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(bootSettle.isBootSettled()).toBe(true);
    });

    it('does not count a session that is not running', async () => {
      const { bootSettle, sessionManager } = await startWiring();
      await vi.advanceTimersByTimeAsync(10_000);
      sessionManager.emit('session-changed', 'session-a', sessionOf('session-a', 'queued'));

      await vi.advanceTimersByTimeAsync(FLOOR_MS - 10_000);
      expect(bootSettle.isBootSettled()).toBe(true);
    });

    it('counts a first output as an agent starting, again for every one', async () => {
      const { bootSettle, sessionManager } = await startWiring();
      await vi.advanceTimersByTimeAsync(10_000);
      sessionManager.emit('first-output', 'session-a');
      await vi.advanceTimersByTimeAsync(8_000);
      sessionManager.emit('first-output', 'session-b');

      // 18 s + 10 s of quiet: the floor and the first output alone would have settled it by 20 s.
      await vi.advanceTimersByTimeAsync(QUIET_MS - 1);
      expect(bootSettle.isBootSettled()).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(bootSettle.isBootSettled()).toBe(true);
    });

    it('stops listening once the launch has settled', async () => {
      const { bootSettle, sessionManager } = await startWiring();
      const changedBefore = sessionManager.listenerCount('session-changed');
      const outputBefore = sessionManager.listenerCount('first-output');

      await vi.advanceTimersByTimeAsync(FLOOR_MS);
      expect(bootSettle.isBootSettled()).toBe(true);

      expect(sessionManager.listenerCount('session-changed')).toBe(changedBefore - 1);
      expect(sessionManager.listenerCount('first-output')).toBe(outputBefore - 1);
    });
  });

  describe('Mute reaches the desktop notice and the icon badge', () => {
    // The notifier and the badge are handed `notificationConfigNow`, which applies
    // Mute. Handing them the raw saved block leaves every desktop switch true, so a
    // muted user still gets the notice, the taskbar flash and the badge.
    // Red-green: point either `getNotificationConfig` at
    // `configManager.load().notifications` and the muted test goes red.
    const flashFrame = vi.fn();

    function savedNotifications(muted: boolean) {
      return { ...DEFAULT_CONFIG.notifications, muted };
    }

    async function raiseIdle(muted: boolean) {
      wired.loadedConfig.value = { agent: { autoResumeSessionsOnRestart: true }, notifications: savedNotifications(muted) };
      const { registerAllIpc, getSessionManager } = await import('../../src/main/ipc/register-all');
      const window = { id: 1, isDestroyed: () => false, isFocused: () => false, flashFrame, webContents: { send: vi.fn() } };
      registerAllIpc(window as unknown as import('electron').BrowserWindow);
      const sessionManager = getSessionManager();
      const waiting = {
        id: 'session-waiting', taskId: 'task-1', projectId: 'project-1', status: 'running', transient: true,
      } as Session;
      vi.mocked(sessionManager.getSession).mockReturnValue(waiting);
      vi.mocked(sessionManager.listSessions).mockReturnValue([waiting]);
      vi.mocked(sessionManager.getActivityCache).mockReturnValue({ 'session-waiting': 'idle' });

      sessionManager.emit('activity', 'session-waiting', 'idle', { kind: 'idle' });
      // The badge recounts on setImmediate, off the emit stack.
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    beforeEach(() => {
      flashFrame.mockClear();
    });

    it('raises the notice, the flash and the badge when not muted (the control)', async () => {
      await raiseIdle(false);

      expect(wired.showDesktopNotification).toHaveBeenCalledTimes(1);
      expect(flashFrame).toHaveBeenCalledWith(true);
      expect(wired.showBadgeCount).toHaveBeenCalledWith(1);
    }, 30000);

    it('raises none of them while muted', async () => {
      await raiseIdle(true);

      expect(wired.showDesktopNotification).not.toHaveBeenCalled();
      expect(flashFrame).not.toHaveBeenCalled();
      expect(wired.showBadgeCount).not.toHaveBeenCalled();
    }, 30000);
  });

  describe('the task window lookup the idle pause asks', () => {
    // A task whose Artifacts view sits in a window of its own is open, so the
    // idle timeout must not pause it. Red-green: drop the pop-out clause in
    // register-all.ts and the first case reads false.
    async function lookupWith(openKeys: string[]) {
      const { registerAllIpc, getSessionManager } = await import('../../src/main/ipc/register-all');
      const { popOutWindowManager } = await import('../../src/main/pop-out/pop-out-window-manager');
      wired.loadedConfig.value = { workspaceByProject: {} };
      vi.spyOn(popOutWindowManager, 'listOpenKeys').mockReturnValue(openKeys);
      registerAllIpc(makeMockWindow(1));
      const setter = vi.mocked(getSessionManager().setTaskWindowLookup);
      return { lookup: setter.mock.calls[0][0] as (projectId: string, taskId: string) => boolean };
    }

    it('counts a task popped out into its own window as open', async () => {
      const { taskDetailPopOutKey } = await import('../../src/shared/pop-out/pop-out');
      const { lookup } = await lookupWith([taskDetailPopOutKey('project-1', 'task-1')]);

      expect(lookup('project-1', 'task-1')).toBe(true);
    }, 30000);

    it('does not count another task or another project\'s own window', async () => {
      const { taskDetailPopOutKey } = await import('../../src/shared/pop-out/pop-out');
      const { lookup } = await lookupWith([taskDetailPopOutKey('project-1', 'task-1')]);

      expect(lookup('project-1', 'task-2')).toBe(false);
      expect(lookup('project-2', 'task-1')).toBe(false);
    }, 30000);
  });
});
