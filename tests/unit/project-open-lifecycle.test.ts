/**
 * Unit tests for the PROJECT_OPEN cold-open recovery pipeline in
 * src/main/ipc/handlers/projects.ts.
 *
 * Covers three contracts:
 *
 *   1. The ownership gate, on all three open paths: only an owner sweeps, a
 *      foreign folder gets no recovery either, and an unclaimed one still
 *      recovers its own rows.
 *
 *   2. registerProjectHandlers' PROJECT_OPEN cold-open block: runs inside a
 *      setImmediate callback, in order - await the ownership check -> fire
 *      cleanupStaleResourcesAsync WITHOUT awaiting -> await
 *      resumeSuspendedSessions -> await autoSpawnTasks.
 *      `context.recoveredProjects.add(id)` happens SYNCHRONOUSLY before the
 *      deferred block is even scheduled (the rapid-double-open guard). The
 *      block deliberately carries NO `currentProjectId !== id` guard:
 *      recovery for a project the user immediately switched away from must
 *      still run.
 *
 *   3. openProjectByPath's deferred board-config block: the
 *      `context.currentProjectId !== openedProjectId` guard skips
 *      applyConfigOnOpen()/exportFromDb() when the current project changed
 *      before the setImmediate callback fires, and runs both when it hasn't.
 *
 * Section 6 adds a fourth: startToolBreakdownRepair (module-private) is started
 * from all three open paths once recovery has run, with the project's own
 * database and `<project>/.kangentic/sessions`, hands its replay to the
 * retrieval worker, and never runs twice at once for one project.
 *
 * Pattern: capture ipcMain.handle registrations (board-swimlane-update-restart
 * pattern) to invoke the real PROJECT_OPEN handler for #2; call the exported
 * activateAllProjects/openProjectByPath functions directly for #1/#3. Every
 * heavy dependency (git, DB, session lifecycle, PR/retrieval schedulers) is
 * mocked; TaskRepository/SessionRepository/SwimlaneRepository/
 * TranscriptRepository are left as their REAL trivial-constructor classes
 * (safe: every consumer that would call their query methods is itself
 * mocked, so no real db.prepare ever gets invoked).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'node:path';

// ---------------------------------------------------------------------------
// Hoisted mutable test state (must be defined before vi.mock factories)
// ---------------------------------------------------------------------------

const state = vi.hoisted(() => ({
  existingPaths: new Set<string>(),
  callOrder: [] as string[],
  // The Command Terminal restore's own timeline: its claim and start, the task
  // resume between them, and the host-loss restore. Kept apart from `callOrder`,
  // which older cases pin to an exact list.
  restoreTimeline: [] as string[],
  standing: { kind: 'owned', ownership: { projectPath: '' } } as { kind: string; ownership?: { projectPath: string }; ownerDatabase?: string },
  cleanupError: null as Error | null,
  cleanupGate: null as { promise: Promise<void>; resolve: () => void } | null,
  resumeError: null as Error | null,
  autoSpawnError: null as Error | null,
  // One entry per repairToolBreakdownDurations call: the sessions directory it
  // was handed and a copy of `callOrder` at that moment.
  repairSnapshots: [] as Array<{ sessionsDir: string; callOrder: string[] }>,
  // While set, a mocked repair run stays in flight until it resolves.
  repairGate: null as { promise: Promise<void>; resolve: () => void } | null,
  // While set, the mocked fs refuses every mkdir with it.
  mkdirError: null as NodeJS.ErrnoException | null,
  // While set, the mocked fs refuses every file write with it.
  writeFileError: null as NodeJS.ErrnoException | null,
}));

// ---------------------------------------------------------------------------
// Module mocks (declared before any imports)
// ---------------------------------------------------------------------------

const capturedHandlers = new Map<string, (...args: unknown[]) => unknown>();

vi.mock('../../src/main/artifacts/first-design-agent', () => ({ chooseFirstDesignAgent: vi.fn(async () => {}) }));
vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      capturedHandlers.set(channel, handler);
    }),
  },
}));

vi.mock('../../src/main/git/original-fs', () => ({
  default: {
    existsSync: vi.fn((target: string) => state.existingPaths.has(target)),
    mkdirSync: vi.fn(() => {
      if (state.mkdirError) throw state.mkdirError;
    }),
    writeFileSync: vi.fn(() => {
      if (state.writeFileError) throw state.writeFileError;
    }),
    unlinkSync: vi.fn(() => {
      // syncProjectMcpConfig's "no handle" branch always attempts an unlink;
      // ENOENT (no pre-existing file) is the common, silently-swallowed case.
      const error = new Error('ENOENT') as NodeJS.ErrnoException;
      error.code = 'ENOENT';
      throw error;
    }),
  },
}));

vi.mock('../../src/main/ipc/handlers/project-relocate', () => ({
  relocateProject: vi.fn(),
}));

vi.mock('../../src/main/transition-engine/session-startup', () => ({
  resumeSuspendedSessions: vi.fn(async () => {
    state.callOrder.push('resumeSuspendedSessions');
    state.restoreTimeline.push('resumeSuspendedSessions');
    if (state.resumeError) throw state.resumeError;
  }),
  autoSpawnTasks: vi.fn(async () => {
    state.callOrder.push('autoSpawnTasks');
    if (state.autoSpawnError) throw state.autoSpawnError;
  }),
}));

// What the restore does with a project's terminals is covered against a real
// database in command-terminal-restore.test.ts. Here only when each open path
// and the host-loss recovery call it.
vi.mock('../../src/main/ipc/handlers/command-terminal-restore', () => ({
  claimCommandTerminalRestore: vi.fn(() => { state.restoreTimeline.push('claimCommandTerminalRestore'); }),
  startCommandTerminalRestore: vi.fn(async () => { state.restoreTimeline.push('startCommandTerminalRestore'); }),
  skipCommandTerminalRestore: vi.fn(() => { state.restoreTimeline.push('skipCommandTerminalRestore'); }),
  forgetCommandTerminalRestore: vi.fn(),
  restoreLostCommandTerminals: vi.fn(async (_context: unknown, projectId: string) => {
    state.restoreTimeline.push(`restoreLostCommandTerminals:${projectId}`);
  }),
}));

vi.mock('../../src/main/transition-engine/resource-cleanup', () => ({
  cleanupStaleResourcesAsync: vi.fn(async () => {
    state.callOrder.push('cleanupStaleResourcesAsync');
    if (state.cleanupGate) await state.cleanupGate.promise;
    if (state.cleanupError) throw state.cleanupError;
  }),
  sweepAutomationRuns: vi.fn(() => {
    state.callOrder.push('sweepAutomationRuns');
    return 0;
  }),
}));

// Whether a proof is granted is project-ownership.test.ts's business. Here only
// what each open path does with the answer.
vi.mock('../../src/main/project-ownership/project-ownership', () => ({
  verifyProjectOwnership: vi.fn(async () => state.standing),
}));

// What the spare pool does at open is covered where it lives. Here only whether an
// open path hands it the proof.
vi.mock('../../src/main/ipc/helpers/spare-worktrees', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/ipc/helpers/spare-worktrees')>()),
  sweepSpareWorktreesAtOpen: vi.fn(),
}));

vi.mock('../../src/main/git/worktree-manager', () => ({
  WorktreeManager: class {
    static clearQueue = vi.fn();
  },
}));

vi.mock('../../src/main/git/git-checks', () => ({
  isGitRepo: vi.fn(() => false),
  isInsideWorktree: vi.fn(() => false),
  isKangenticWorktree: vi.fn(() => false),
}));

vi.mock('../../src/main/agent/agent-registry', () => ({
  agentRegistry: {
    list: vi.fn(() => []),
    get: vi.fn(),
    getOrThrow: vi.fn(),
  },
}));

vi.mock('../../src/main/db/database', () => ({
  getProjectDb: vi.fn(() => ({})),
  getExistingProjectDb: vi.fn(() => ({})),
  closeProjectDb: vi.fn(),
  projectDbPath: vi.fn((projectId: string) => `/data/projects/${projectId}.db`),
}));

// The remote Command Terminal records live in the project DB, which this file stubs as `{}`.
// No project here runs on an SSH host, so there are none to keep or take back.
vi.mock('../../src/main/ipc/helpers/remote-command-terminals', () => ({
  listRemoteCommandTerminals: vi.fn(() => []),
  recoverRemoteCommandTerminals: vi.fn(async () => {}),
}));

vi.mock('../../src/main/config/apply-runtime-config', () => ({
  applyRuntimeConfig: vi.fn(),
}));

vi.mock('../../src/main/ipc/helpers', () => ({
  ensureLocalIgnores: vi.fn(async () => {}),
  reapTaskLeftovers: vi.fn(async () => ({ tasksLeftRunningInWorktree: new Set<string>() })),
  leftoverSweepOptions: vi.fn(() => ({ stoppingEnabled: () => true, onReport: () => {} })),
  // The board path a recovery pass hands a task that never had an agent.
  autoSpawnForTask: vi.fn(async () => {}),
}));

vi.mock('../../src/main/ipc/helpers/project-entry-search', () => ({
  searchProjectEntries: vi.fn(),
}));

vi.mock('../../src/main/analytics/analytics', () => ({
  trackEvent: vi.fn(),
}));

// The one spy on what reaches Sentry: write-failure-notice.ts reports through
// this same function, so it covers the route DESKTOP-28 arrived by.
vi.mock('../../src/main/analytics/error-reporting', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/analytics/error-reporting')>()),
  reportHandledError: vi.fn(),
}));

vi.mock('../../src/main/shutdown-state', () => ({
  isShuttingDown: vi.fn(() => false),
}));

vi.mock('../../src/main/diagnostics/project-log-context', () => ({
  runWithProjectLogContext: vi.fn((_name: string, fn: () => unknown) => fn()),
}));

vi.mock('../../src/main/pr/pr-refresh-scheduler', () => ({
  prRefreshScheduler: { startForProject: vi.fn(), stop: vi.fn() },
}));

vi.mock('../../src/main/git/git-fetch-scheduler', () => ({
  gitFetchScheduler: { startForProject: vi.fn(), stop: vi.fn() },
}));

vi.mock('../../src/main/retrieval/retrieval-service', () => ({
  retrievalService: { startForProject: vi.fn(), stop: vi.fn(), reconcileEmbedWorker: vi.fn() },
}));

// The worker client: `call` carries the tool breakdown replay (section 6),
// `closeProject` is awaited by cleanupProject.
vi.mock('../../src/main/retrieval/retrieval-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/retrieval/retrieval-client')>()),
  retrievalClient: {
    call: vi.fn(async () => ({ breakdowns: {}, unreadable: [] })),
    closeProject: vi.fn(async () => undefined),
  },
}));

// The one-time duration repair. The real helper is covered against a real
// database in tool-breakdown-repair.test.ts; here it only records that it was
// started, with what, and after which recovery steps, then forwards one replay
// to the worker the way the real one does.
vi.mock('../../src/main/ipc/helpers/tool-breakdown-repair', () => ({
  repairToolBreakdownDurations: vi.fn(async (
    _database: unknown,
    sessionsDir: string,
    replay: (sessionsDir: string, sessionIds: string[]) => Promise<unknown>,
  ) => {
    state.repairSnapshots.push({ sessionsDir, callOrder: [...state.callOrder] });
    if (state.repairGate) await state.repairGate.promise;
    await replay(sessionsDir, ['record-1']);
    return { completed: true, scanned: 1, repaired: 0, unreadable: 0 };
  }),
}));

// The board_snapshot analytics callback (scheduleBoardSnapshot, reached from
// openProjectByPath and the PROJECT_OPEN handler) is the ONE place in this
// file's exercised code paths that calls swimlaneRepo.listAll() /
// taskRepo.countAll() directly rather than merely passing the repo instance
// to an already-mocked function - every other consumer
// (cleanupStaleResourcesAsync,
// resumeSuspendedSessions, autoSpawnTasks) is itself mocked and never invokes
// a method on the repo it's handed. Left as the REAL trivial-constructor
// class (per the file header's rationale), swimlaneRepo.listAll()/
// taskRepo.countAll() would call `db.prepare(...)` against the fake `{}` db
// object from the database mock above and throw, caught by the snapshot's
// own try/catch (which warns rather than swallowing) - which is exactly why
// trackEvent has never been asserted to receive a 'board_snapshot' call in
// this file until now.
const mockSwimlaneList = vi.fn(() => [] as Array<{ name: string }>);
const mockTaskCountAll = vi.fn(() => 0);

vi.mock('../../src/main/db/repositories/swimlane-repository', () => ({
  SwimlaneRepository: class {
    listAll = (...args: unknown[]) => mockSwimlaneList(...args);
  },
}));

vi.mock('../../src/main/db/repositories/task-repository', () => ({
  TaskRepository: class {
    countAll = (...args: unknown[]) => mockTaskCountAll(...args);
  },
}));

// The cold open's attachment heal (Sentry DESKTOP-5S) also calls a repo method
// directly. Its behavior runs on a real database in
// project-relocate-attachments.test.ts; here only that every cold open runs it.
const mockTaskAttachmentHeal = vi.fn((_projectPath: string) => 0);
const mockBacklogAttachmentHeal = vi.fn((_projectPath: string) => 0);

vi.mock('../../src/main/db/repositories/attachment-repository', () => ({
  AttachmentRepository: class {
    healMovedFiles = (projectPath: string) => mockTaskAttachmentHeal(projectPath);
  },
}));
vi.mock('../../src/main/db/repositories/backlog-attachment-repository', () => ({
  BacklogAttachmentRepository: class {
    healMovedFiles = (projectPath: string) => mockBacklogAttachmentHeal(projectPath);
  },
}));

// What a project delete does to the workflows it is part of is covered against
// real databases in workflow-project-delete.test.ts. Here only that
// cleanupProject runs it, on both branches, and ends the workflow agents.
vi.mock('../../src/main/workflows/workflow-project-delete', () => ({
  detachProjectFromWorkflows: vi.fn(),
}));
vi.mock('../../src/main/workflows/workflow-agent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/workflows/workflow-agent')>()),
  endWorkflowAgentsOfProject: vi.fn(async () => {}),
}));

// The title refresh a cold open starts is covered against a real database in
// issue-link-refresh.test.ts. Here only that the open starts it with the
// project's id and database, announces what it returns, and reports a failure.
vi.mock('../../src/main/issue-links/issue-link-refresh', () => ({
  refreshIssueLinkTitles: vi.fn(async () => [] as string[]),
}));
vi.mock('../../src/main/ipc/helpers/task-write-announce', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/ipc/helpers/task-write-announce')>()),
  announceTaskBoardChange: vi.fn(),
}));
vi.mock('../../src/main/ipc/helpers/recovery-report', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/ipc/helpers/recovery-report')>()),
  reportRecoveryPassFailure: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Import under test (after all vi.mock declarations)
// ---------------------------------------------------------------------------

import { chooseFirstDesignAgent } from '../../src/main/artifacts/first-design-agent';
import { refreshIssueLinkTitles } from '../../src/main/issue-links/issue-link-refresh';
import { announceTaskBoardChange } from '../../src/main/ipc/helpers/task-write-announce';
import { reportRecoveryPassFailure } from '../../src/main/ipc/helpers/recovery-report';

import { BOOT_SETTLE_FLOOR_MS, beginBoot, isBootSettled, noteWindowLoaded, resetBootSettleForTests } from '../../src/main/boot-settle';
import { trackEvent } from '../../src/main/analytics/analytics';
import { reportHandledError } from '../../src/main/analytics/error-reporting';
import fs from '../../src/main/git/original-fs';
import { isShuttingDown } from '../../src/main/shutdown-state';
import { gitFetchScheduler } from '../../src/main/git/git-fetch-scheduler';
import { prRefreshScheduler } from '../../src/main/pr/pr-refresh-scheduler';
import { getProjectDb, getExistingProjectDb } from '../../src/main/db/database';
import { retrievalClient } from '../../src/main/retrieval/retrieval-client';
import { repairToolBreakdownDurations } from '../../src/main/ipc/helpers/tool-breakdown-repair';
import { DEFAULT_SWIMLANES } from '../../src/main/db/migrations/default-data';
import {
  registerProjectHandlers,
  openProjectByPath,
  activateAllProjects,
  cleanupProject,
  recoverSessionsAfterPtyHostLoss,
  recoverRemoteProjectsOnHost,
  recoverRemoteCommandTerminalsOnHost,
  revealHostProjects,
} from '../../src/main/ipc/handlers/projects';
import { resumeSuspendedSessions, autoSpawnTasks } from '../../src/main/transition-engine/session-startup';
import { cleanupStaleResourcesAsync } from '../../src/main/transition-engine/resource-cleanup';
import { listRemoteCommandTerminals, recoverRemoteCommandTerminals } from '../../src/main/ipc/helpers/remote-command-terminals';
import { verifyProjectOwnership } from '../../src/main/project-ownership/project-ownership';
import { sweepSpareWorktreesAtOpen } from '../../src/main/ipc/helpers/spare-worktrees';
import { autoSpawnForTask, ensureLocalIgnores } from '../../src/main/ipc/helpers';
import {
  claimCommandTerminalRestore,
  forgetCommandTerminalRestore,
  restoreLostCommandTerminals,
  startCommandTerminalRestore,
  type LostCommandTerminal,
} from '../../src/main/ipc/handlers/command-terminal-restore';
import { TaskRepository } from '../../src/main/db/repositories/task-repository';
import { SessionRepository } from '../../src/main/db/repositories/session-repository';
import { detachProjectFromWorkflows } from '../../src/main/workflows/workflow-project-delete';
import { endWorkflowAgentsOfProject } from '../../src/main/workflows/workflow-agent';
import { IPC, PROJECT_NOT_FOUND_PREFIX, PROJECT_FOLDER_NOT_WRITABLE_PREFIX } from '../../src/shared/ipc-channels';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import type { ResumeSuspendedOptions } from '../../src/main/transition-engine/session-startup';
import type { ConversationExpiredNotice, Project } from '../../src/shared/types';

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

const PROJECT_PATH = path.resolve(path.join('/', 'mock', 'project-open-lifecycle'));

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: 'project-1',
    name: 'Test Project',
    path: PROJECT_PATH,
    github_url: null,
    default_agent: 'claude',
    default_model: null,
    default_effort: null,
    group_id: null,
    position: 0,
    last_opened: '2026-01-01T00:00:00.000Z',
    created_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

interface MockContext {
  projectRepo: {
    list: ReturnType<typeof vi.fn>;
    listHidden: ReturnType<typeof vi.fn>;
    getById: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
    updateLastOpened: ReturnType<typeof vi.fn>;
  };
  sessionManager: Record<string, unknown>;
  configManager: { getEffectiveConfig: ReturnType<typeof vi.fn> };
  boardConfigManager: {
    attach: ReturnType<typeof vi.fn>;
    exists: ReturnType<typeof vi.fn>;
    applyConfigOnOpen: ReturnType<typeof vi.fn>;
    exportFromDb: ReturnType<typeof vi.fn>;
    getBoardProfiles: ReturnType<typeof vi.fn>;
    getDefaultBaseBranchForPath: ReturnType<typeof vi.fn>;
    sendOpenWarnings: ReturnType<typeof vi.fn>;
  };
  currentProjectId: string | null;
  currentProjectPath: string | null;
  recoveredProjects: Set<string>;
  snapshottedProjects: Set<string>;
  mainWindow: { isDestroyed: ReturnType<typeof vi.fn>; webContents: { send: ReturnType<typeof vi.fn> } };
  mcpServerHandle: null;
}

function createMockContext(overrides: Partial<MockContext> = {}): MockContext {
  return {
    projectRepo: {
      list: vi.fn(() => []),
      listHidden: vi.fn(() => []),
      getById: vi.fn(),
      create: vi.fn(),
      updateLastOpened: vi.fn(),
    },
    // A project delete has the pty host close its database handle first. The
    // host-loss recovery reads the registry to map lost session ids to tasks.
    sessionManager: {
      closeProjectInPtyHost: vi.fn(async () => undefined),
      listSessions: vi.fn(() => []),
    },
    configManager: { getEffectiveConfig: vi.fn(() => ({ mcpServer: { enabled: false } })) },
    boardConfigManager: {
      attach: vi.fn(),
      exists: vi.fn(() => false),
      readyForReconcile: vi.fn(() => undefined),
      teamReconcileBlockedReason: vi.fn(() => null),
      applyConfigOnOpen: vi.fn(() => []),
      exportFromDb: vi.fn(),
      getBoardProfiles: vi.fn(() => []),
      getDefaultBaseBranchForPath: vi.fn(() => undefined),
      sendOpenWarnings: vi.fn(),
    },
    currentProjectId: null,
    currentProjectPath: null,
    recoveredProjects: new Set<string>(),
    snapshottedProjects: new Set<string>(),
    mainWindow: { isDestroyed: vi.fn(() => false), webContents: { send: vi.fn() } },
    mcpServerHandle: null,
    ...overrides,
  };
}

function asIpcContext(context: MockContext): IpcContext {
  return context as unknown as IpcContext;
}

/** Deterministically flush ONE round of the setImmediate ("check") phase.
 *  Any setImmediate scheduled strictly before this call is guaranteed (FIFO)
 *  to have already run by the time this promise resolves. */
function flushSetImmediate(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((resolveFn) => { resolve = resolveFn; });
  return { promise, resolve };
}

beforeEach(() => {
  vi.clearAllMocks();
  capturedHandlers.clear();
  state.existingPaths.clear();
  state.callOrder = [];
  state.restoreTimeline = [];
  state.standing = { kind: 'owned', ownership: { projectPath: '' } };
  state.cleanupError = null;
  state.cleanupGate = null;
  state.resumeError = null;
  state.autoSpawnError = null;
  state.repairSnapshots = [];
  state.repairGate = null;
  state.mkdirError = null;
  state.writeFileError = null;
  // mockReturnValue persists across tests (vi.clearAllMocks() resets call
  // history, not implementation), so reset both to their neutral defaults
  // here rather than letting one test's override leak into the next.
  mockSwimlaneList.mockReturnValue([]);
  mockTaskCountAll.mockReturnValue(0);
});

// ---------------------------------------------------------------------------
// 1. The ownership gate
// ---------------------------------------------------------------------------

describe('the issue link title refresh at a cold open', () => {
  async function openProject(context: MockContext, project: Project): Promise<void> {
    context.projectRepo.getById.mockReturnValue(project);
    state.existingPaths.add(project.path);
    registerProjectHandlers(asIpcContext(context));
    await capturedHandlers.get(IPC.PROJECT_OPEN)?.(null, project.id);
    await vi.waitFor(() => expect(state.callOrder).toContain('autoSpawnTasks'), { timeout: 2000 });
  }

  it('starts with the project id and database, and announces the tasks it filled', async () => {
    const database = { marker: 'project-database' };
    vi.mocked(getProjectDb).mockReturnValue(database as never);
    vi.mocked(refreshIssueLinkTitles).mockResolvedValueOnce(['task-a', 'task-b']);
    const context = createMockContext();

    await openProject(context, makeProject({ id: 'project-titles' }));
    await vi.waitFor(() => expect(announceTaskBoardChange).toHaveBeenCalledTimes(1), { timeout: 2000 });

    expect(refreshIssueLinkTitles).toHaveBeenCalledTimes(1);
    expect(vi.mocked(refreshIssueLinkTitles).mock.calls[0][0]).toBe('project-titles');
    expect(vi.mocked(refreshIssueLinkTitles).mock.calls[0][1]).toBe(database);
    expect(announceTaskBoardChange).toHaveBeenCalledWith(
      asIpcContext(context), 'project-titles', { change: 'task-updated', ids: ['task-a', 'task-b'] },
    );
    // The bus never reaches the desktop board, so the card would keep no title.
    expect(context.mainWindow.webContents.send).toHaveBeenCalledWith(IPC.TASK_PR_LINK_CHANGED, 'project-titles');
    expect(reportRecoveryPassFailure).not.toHaveBeenCalled();
    vi.mocked(getProjectDb).mockImplementation((() => ({})) as never);
  });

  it('announces nothing when no title was filled', async () => {
    vi.mocked(refreshIssueLinkTitles).mockResolvedValueOnce([]);

    const context = createMockContext();
    await openProject(context, makeProject());
    await flushSetImmediate();

    expect(refreshIssueLinkTitles).toHaveBeenCalledTimes(1);
    expect(announceTaskBoardChange).not.toHaveBeenCalled();
    expect(context.mainWindow.webContents.send).not.toHaveBeenCalledWith(IPC.TASK_PR_LINK_CHANGED, expect.anything());
  });

  it('a rejection does not fail the open, and is reported as issue_titles', async () => {
    const failure = new Error('tracker unreachable');
    vi.mocked(refreshIssueLinkTitles).mockRejectedValueOnce(failure);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await openProject(createMockContext(), makeProject());
    await vi.waitFor(() => expect(reportRecoveryPassFailure).toHaveBeenCalledTimes(1), { timeout: 2000 });

    expect(reportRecoveryPassFailure).toHaveBeenCalledWith('issue_titles', failure);
    expect(announceTaskBoardChange).not.toHaveBeenCalled();
    expect(state.callOrder).toContain('resumeSuspendedSessions');
    errorSpy.mockRestore();
  });
});

describe('the issue link title refresh at a warm reopen', () => {
  function warmContext(project: Project): MockContext {
    const context = createMockContext();
    context.recoveredProjects.add(project.id);
    context.projectRepo.getById.mockReturnValue(project);
    context.projectRepo.list.mockReturnValue([project]);
    state.existingPaths.add(project.path);
    return context;
  }

  async function switchTo(context: MockContext, project: Project): Promise<void> {
    registerProjectHandlers(asIpcContext(context));
    await capturedHandlers.get(IPC.PROJECT_OPEN)?.(null, project.id);
    await flushSetImmediate();
  }

  it('runs on a switch back to a project, with no recovery, and announces the tasks it filled', async () => {
    vi.mocked(refreshIssueLinkTitles).mockResolvedValueOnce(['task-a']);
    const project = makeProject({ id: 'project-warm' });
    const context = warmContext(project);

    await switchTo(context, project);

    expect(vi.mocked(refreshIssueLinkTitles).mock.calls.map((call) => call[0])).toEqual(['project-warm']);
    expect(resumeSuspendedSessions).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(announceTaskBoardChange).toHaveBeenCalledWith(
      asIpcContext(context), 'project-warm', { change: 'task-updated', ids: ['task-a'] },
    ), { timeout: 2000 });
    expect(context.mainWindow.webContents.send).toHaveBeenCalledWith(IPC.TASK_PR_LINK_CHANGED, 'project-warm');
  });

  it('runs when openProjectByPath reopens a project', async () => {
    const project = makeProject({ id: 'project-warm' });

    await openProjectByPath(asIpcContext(warmContext(project)), project.path);
    await flushSetImmediate();

    expect(vi.mocked(refreshIssueLinkTitles).mock.calls.map((call) => call[0])).toEqual(['project-warm']);
  });

  it('opens no database once the quit has begun, or for a project deleted meanwhile', async () => {
    const project = makeProject({ id: 'project-warm' });
    const context = warmContext(project);

    vi.mocked(getExistingProjectDb).mockReturnValueOnce(null);
    await switchTo(context, project);
    expect(refreshIssueLinkTitles).not.toHaveBeenCalled();

    vi.mocked(getExistingProjectDb).mockClear();
    vi.mocked(isShuttingDown).mockReturnValue(true);
    try {
      await switchTo(context, project);
      expect(getExistingProjectDb).not.toHaveBeenCalled();
    } finally {
      vi.mocked(isShuttingDown).mockReturnValue(false);
    }
  });

  it('reports a database that will not open as issue_titles, and the switch still succeeds', async () => {
    const failure = new Error('database is locked');
    vi.mocked(getExistingProjectDb).mockImplementationOnce(() => { throw failure; });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const project = makeProject({ id: 'project-warm' });

    await switchTo(warmContext(project), project);

    expect(reportRecoveryPassFailure).toHaveBeenCalledWith('issue_titles', failure);
    errorSpy.mockRestore();
  });
});

describe('the attachment heal at a cold open', () => {
  async function openProject(context: MockContext, project: Project): Promise<void> {
    context.projectRepo.getById.mockReturnValue(project);
    state.existingPaths.add(project.path);
    registerProjectHandlers(asIpcContext(context));
    await capturedHandlers.get(IPC.PROJECT_OPEN)?.(null, project.id);
    await vi.waitFor(() => expect(state.callOrder).toContain('autoSpawnTasks'), { timeout: 2000 });
  }

  it('points both attachment tables at the project folder before sessions resume', async () => {
    mockTaskAttachmentHeal.mockClear();
    mockBacklogAttachmentHeal.mockClear();
    const project = makeProject({ id: 'project-moved' });

    await openProject(createMockContext(), project);

    expect(mockTaskAttachmentHeal).toHaveBeenCalledWith(project.path);
    expect(mockBacklogAttachmentHeal).toHaveBeenCalledWith(project.path);
    expect(mockTaskAttachmentHeal.mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(resumeSuspendedSessions).mock.invocationCallOrder[0]);
  });

  it('a heal that throws does not fail the open, and is reported as attachment_heal', async () => {
    const failure = new Error('database is locked');
    mockTaskAttachmentHeal.mockImplementationOnce(() => { throw failure; });

    await openProject(createMockContext(), makeProject());

    expect(reportRecoveryPassFailure).toHaveBeenCalledWith('attachment_heal', failure);
    expect(state.callOrder).toContain('resumeSuspendedSessions');
  });
});

describe('the ownership gate at a cold open', () => {
  const FOREIGN = { kind: 'foreign', ownerDatabase: '/data/other/projects/project.db' };
  const UNCLAIMED = { kind: 'unclaimed' };

  async function activate(context: MockContext, project: Project): Promise<void> {
    context.projectRepo.list.mockReturnValue([project]);
    state.existingPaths.add(project.path);
    await activateAllProjects(asIpcContext(context));
  }

  async function openFromSidebar(context: MockContext, project: Project): Promise<void> {
    context.projectRepo.getById.mockReturnValue(project);
    state.existingPaths.add(project.path);
    registerProjectHandlers(asIpcContext(context));
    await capturedHandlers.get(IPC.PROJECT_OPEN)?.(null, project.id);
    await vi.waitFor(() => expect(state.callOrder.length).toBeGreaterThan(0), { timeout: 2000 });
  }

  async function openByPath(context: MockContext, project: Project): Promise<void> {
    context.projectRepo.list.mockReturnValue([project]);
    state.existingPaths.add(project.path);
    await openProjectByPath(asIpcContext(context), project.path);
    await vi.waitFor(() => expect(state.callOrder.length).toBeGreaterThan(0), { timeout: 2000 });
  }

  describe.each([
    ['activateAllProjects', activate],
    ['PROJECT_OPEN', openFromSidebar],
    ['openProjectByPath', openByPath],
  ])('%s', (_path, open) => {
    it('an owner sweeps with its proof, then recovers', async () => {
      const proof = { projectPath: '/proof' };
      state.standing = { kind: 'owned', ownership: proof };

      await open(createMockContext(), makeProject());
      await vi.waitFor(() => expect(state.callOrder).toContain('autoSpawnTasks'), { timeout: 2000 });

      expect(state.callOrder).toEqual(['cleanupStaleResourcesAsync', 'resumeSuspendedSessions', 'autoSpawnTasks']);
      expect(vi.mocked(cleanupStaleResourcesAsync).mock.calls[0][0]).toBe(proof);
    });

    it('an owner of an SSH project keeps its remote Command Terminal sessions out of the sweep, and a local one keeps none', async () => {
      state.standing = { kind: 'owned', ownership: { projectPath: '/proof' } };
      const keepSessionIdsOfLastSweep = () => {
        const calls = vi.mocked(cleanupStaleResourcesAsync).mock.calls;
        return calls[calls.length - 1][9];
      };
      vi.mocked(listRemoteCommandTerminals).mockReturnValue([
        { sessionId: 'remote-terminal-1' },
        { sessionId: 'remote-terminal-2' },
      ] as ReturnType<typeof listRemoteCommandTerminals>);
      try {
        await open(createMockContext(), makeProject({ id: 'project-ssh', remote: { hostId: 'host-lab', path: '/home/dev/app' } }));
        await vi.waitFor(() => expect(state.callOrder).toContain('autoSpawnTasks'), { timeout: 2000 });
        expect(keepSessionIdsOfLastSweep()).toEqual(new Set(['remote-terminal-1', 'remote-terminal-2']));
        expect(vi.mocked(listRemoteCommandTerminals)).toHaveBeenCalledWith('project-ssh');

        vi.mocked(cleanupStaleResourcesAsync).mockClear();
        state.callOrder.length = 0;
        await open(createMockContext(), makeProject({ id: 'project-local' }));
        await vi.waitFor(() => expect(state.callOrder).toContain('autoSpawnTasks'), { timeout: 2000 });
        expect(vi.mocked(cleanupStaleResourcesAsync)).toHaveBeenCalledTimes(1);
        expect(keepSessionIdsOfLastSweep()).toBeUndefined();
      } finally {
        vi.mocked(listRemoteCommandTerminals).mockReturnValue([]);
      }
    });

    it('an owner sweeps its spare worktrees with the same proof', async () => {
      const proof = { projectPath: '/proof' };
      state.standing = { kind: 'owned', ownership: proof };
      const context = createMockContext();

      await open(context, makeProject());
      await vi.waitFor(() => expect(state.callOrder).toContain('autoSpawnTasks'), { timeout: 2000 });

      expect(sweepSpareWorktreesAtOpen).toHaveBeenCalledTimes(1);
      const [calledContext, calledProof] = vi.mocked(sweepSpareWorktreesAtOpen).mock.calls[0];
      expect(calledContext).toBe(asIpcContext(context));
      expect(calledProof).toBe(proof);
    });

    it.each([
      ['a foreign folder', FOREIGN],
      ['an unclaimed folder', UNCLAIMED],
    ])('%s never sweeps spare worktrees', async (_label, standing) => {
      state.standing = standing;
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      await open(createMockContext(), makeProject());
      await vi.waitFor(() => expect(state.restoreTimeline.length).toBeGreaterThan(0), { timeout: 2000 });
      await flushSetImmediate();

      expect(state.callOrder).toContain('sweepAutomationRuns');
      expect(sweepSpareWorktreesAtOpen).not.toHaveBeenCalled();
      warnSpy.mockRestore();
    });

    it('a foreign folder is neither swept nor recovered: its database may be a copy', async () => {
      state.standing = FOREIGN;
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      await open(createMockContext(), makeProject());
      await vi.waitFor(() => expect(state.restoreTimeline).toContain('skipCommandTerminalRestore'), { timeout: 2000 });

      expect(state.callOrder).toEqual(['sweepAutomationRuns']);
      expect(state.restoreTimeline).not.toContain('startCommandTerminalRestore');
      warnSpy.mockRestore();
    });

    it('a foreign folder still has its attachment rows healed, since the heal only reads the folder', async () => {
      state.standing = FOREIGN;
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const project = makeProject();

      await open(createMockContext(), project);
      await vi.waitFor(() => expect(state.restoreTimeline).toContain('skipCommandTerminalRestore'), { timeout: 2000 });

      expect(mockTaskAttachmentHeal).toHaveBeenCalledWith(project.path);
      expect(mockBacklogAttachmentHeal).toHaveBeenCalledWith(project.path);
      warnSpy.mockRestore();
    });

    it('the attachment heal runs before the ownership check', async () => {
      const project = makeProject();

      await open(createMockContext(), project);
      await vi.waitFor(() => expect(state.callOrder).toContain('autoSpawnTasks'), { timeout: 2000 });

      expect(mockTaskAttachmentHeal).toHaveBeenCalledWith(project.path);
      expect(mockBacklogAttachmentHeal).toHaveBeenCalledWith(project.path);
      const ownershipCheckOrder = vi.mocked(verifyProjectOwnership).mock.invocationCallOrder[0];
      expect(mockTaskAttachmentHeal.mock.invocationCallOrder[0]).toBeLessThan(ownershipCheckOrder);
      expect(mockBacklogAttachmentHeal.mock.invocationCallOrder[0]).toBeLessThan(ownershipCheckOrder);
    });

    it('an unclaimed folder is not swept, and its own rows still recover', async () => {
      state.standing = UNCLAIMED;

      await open(createMockContext(), makeProject());
      await vi.waitFor(() => expect(state.callOrder).toContain('autoSpawnTasks'), { timeout: 2000 });

      expect(state.callOrder).toEqual(['sweepAutomationRuns', 'resumeSuspendedSessions', 'autoSpawnTasks']);
      expect(state.restoreTimeline).toContain('startCommandTerminalRestore');
    });
  });
});

// ---------------------------------------------------------------------------
// 1a. The cold-open pass is launch work (boot-settle.ts)
// ---------------------------------------------------------------------------

describe('the cold-open pass of openProjectByPath holds the launch from settling', () => {
  /** Lets setImmediate-scheduled work and the promise chains behind it run. */
  async function flushUntil(condition: () => boolean): Promise<void> {
    for (let attempt = 0; attempt < 100 && !condition(); attempt += 1) {
      await flushSetImmediate();
    }
    expect(condition()).toBe(true);
  }

  afterEach(() => {
    resetBootSettleForTests();
    vi.useRealTimers();
  });

  // Red-green: drop the `trackBootWork(...)` wrapper in openProjectByPath and the floor runs
  // out while the pass is held, so the launch settles and the first assertion fails.
  it('does not settle past the floor while the pass runs, and settles once it returns', async () => {
    // Real setImmediate stays, for the flush above. Only the settle timers and the clock are fake.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    beginBoot();
    noteWindowLoaded();
    const resumeGate = createDeferred();
    vi.mocked(resumeSuspendedSessions).mockImplementationOnce(async () => {
      state.callOrder.push('resumeSuspendedSessions');
      await resumeGate.promise;
    });
    const context = createMockContext();
    const project = makeProject();
    context.projectRepo.list.mockReturnValue([project]);
    state.existingPaths.add(project.path);

    await openProjectByPath(asIpcContext(context), project.path);
    await flushUntil(() => state.callOrder.includes('resumeSuspendedSessions'));

    await vi.advanceTimersByTimeAsync(BOOT_SETTLE_FLOOR_MS + 5_000);
    expect(isBootSettled()).toBe(false);

    resumeGate.resolve();
    await flushUntil(() => isBootSettled());
    expect(isBootSettled()).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 1b. PROJECT_OPEN with an unknown id (Sentry DESKTOP-V)
// ---------------------------------------------------------------------------

describe('PROJECT_OPEN with an unknown id', () => {
  it('rejects with the PROJECT_NOT_FOUND sentinel rather than a bare message', async () => {
    const context = createMockContext();
    context.projectRepo.getById.mockReturnValue(undefined);
    registerProjectHandlers(asIpcContext(context));
    const handler = capturedHandlers.get(IPC.PROJECT_OPEN);
    if (!handler) throw new Error('PROJECT_OPEN handler was not registered');

    // The renderer matches this with `.includes()` (Electron re-wraps the
    // error before the renderer sees it), so the sentinel must be a
    // substring of the rejection's message, not the whole message.
    await expect(handler(null, 'unknown-project-id')).rejects.toThrow(
      new RegExp(PROJECT_NOT_FOUND_PREFIX),
    );
  });
});

// ---------------------------------------------------------------------------
// 2. PROJECT_OPEN cold-open block (registerProjectHandlers)
// ---------------------------------------------------------------------------

describe('PROJECT_OPEN cold-open block (registerProjectHandlers)', () => {
  async function registerAndOpen(context: MockContext, project: Project) {
    context.projectRepo.getById.mockReturnValue(project);
    state.existingPaths.add(project.path);
    registerProjectHandlers(asIpcContext(context));
    const handler = capturedHandlers.get(IPC.PROJECT_OPEN);
    if (!handler) throw new Error('PROJECT_OPEN handler was not registered');
    await handler(null, project.id);
  }

  it('starts the git-fetch scheduler for the opened project', async () => {
    const context = createMockContext();
    const project = makeProject();

    await registerAndOpen(context, project);

    expect(vi.mocked(gitFetchScheduler.startForProject)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(gitFetchScheduler.startForProject)).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: project.id, path: project.path }),
    );

    // Let the deferred cold-open block finish so it does not leak into the
    // next test.
    await vi.waitFor(() => {
      expect(state.callOrder).toContain('autoSpawnTasks');
    }, { timeout: 2000 });
  });

  it('adds recoveredProjects synchronously, before the deferred cold-open block runs', async () => {
    const context = createMockContext();
    const project = makeProject();

    await registerAndOpen(context, project);

    // The handler's synchronous body has completed; setImmediate has only
    // SCHEDULED the deferred work, so recoveredProjects must already carry
    // the id while none of the deferred calls have fired yet.
    expect(context.recoveredProjects.has(project.id)).toBe(true);
    expect(state.callOrder).toEqual([]);

    // Let the deferred block finish so it doesn't leak into the next test.
    await vi.waitFor(() => {
      expect(state.callOrder).toContain('autoSpawnTasks');
    }, { timeout: 2000 });
  });

  it('fires cleanupStaleResourcesAsync WITHOUT awaiting it before resuming sessions', async () => {
    const context = createMockContext();
    const project = makeProject();
    state.cleanupGate = createDeferred();

    await registerAndOpen(context, project);

    // resumeSuspendedSessions/autoSpawnTasks run to completion while
    // cleanupStaleResourcesAsync's own promise is still gated (unresolved) -
    // possible ONLY if the code does not await it.
    await vi.waitFor(() => {
      expect(state.callOrder).toContain('autoSpawnTasks');
    }, { timeout: 2000 });

    expect(state.callOrder).toContain('cleanupStaleResourcesAsync');

    state.cleanupGate.resolve();
  });

  it('has no currentProjectId guard: cold-open recovery still runs after an immediate switch away', async () => {
    const context = createMockContext();
    const project = makeProject();

    await registerAndOpen(context, project);
    // Simulate the user switching to a different project before the
    // deferred setImmediate callback runs.
    context.currentProjectId = 'a-different-project';

    await vi.waitFor(() => {
      expect(state.callOrder).toContain('autoSpawnTasks');
    }, { timeout: 2000 });

    // Full ordering held despite the switch: cleanup (fired) ->
    // resume -> autoSpawn, none skipped.
    expect(state.callOrder).toEqual([
      'cleanupStaleResourcesAsync',
      'resumeSuspendedSessions',
      'autoSpawnTasks',
    ]);
  });

  // -------------------------------------------------------------------------
  // 2b. board_snapshot analytics (fired once per project per run from its own
  //     deferred setImmediate callback, queued BEFORE the recovery block's, so
  //     it has run by the time recovery reaches autoSpawnTasks).
  // -------------------------------------------------------------------------

  function getBoardSnapshotProps(): Record<string, string | number | boolean> {
    const call = vi.mocked(trackEvent).mock.calls.find((args) => args[0] === 'board_snapshot');
    if (!call) throw new Error('board_snapshot was never tracked');
    return call[1] as Record<string, string | number | boolean>;
  }

  function countEvents(eventName: string): number {
    return vi.mocked(trackEvent).mock.calls.filter((args) => args[0] === eventName).length;
  }

  function countBoardSnapshots(): number {
    return countEvents('board_snapshot');
  }

  it('reports customColumns:false for the exact default 7-lane board', async () => {
    mockSwimlaneList.mockReturnValue(DEFAULT_SWIMLANES.map((lane) => ({ name: lane.name })));

    const context = createMockContext();
    const project = makeProject();
    await registerAndOpen(context, project);

    await vi.waitFor(() => {
      expect(state.callOrder).toContain('autoSpawnTasks');
    }, { timeout: 2000 });

    expect(getBoardSnapshotProps().customColumns).toBe(false);
  });

  it('reports customColumns:true when a default-named lane was renamed', async () => {
    const renamedLanes = DEFAULT_SWIMLANES.map((lane) => ({ name: lane.name }));
    renamedLanes[0] = { name: 'Backlog' }; // 'To Do' renamed
    mockSwimlaneList.mockReturnValue(renamedLanes);

    const context = createMockContext();
    const project = makeProject();
    await registerAndOpen(context, project);

    await vi.waitFor(() => {
      expect(state.callOrder).toContain('autoSpawnTasks');
    }, { timeout: 2000 });

    expect(getBoardSnapshotProps().customColumns).toBe(true);
  });

  it('reports customColumns:true when an 8th lane was added, even if it duplicates a default name', async () => {
    // Duplicating an existing default name (rather than adding a novel one)
    // isolates the LENGTH half of the customColumns check: every lane's name
    // is still present in the default-name Set, so a name-only comparison
    // would read this board as non-custom. Only the `lanes.length !==
    // DEFAULT_SWIMLANES.length` half catches the extra lane.
    const extraLanes = [
      ...DEFAULT_SWIMLANES.map((lane) => ({ name: lane.name })),
      { name: DEFAULT_SWIMLANES[0].name },
    ];
    mockSwimlaneList.mockReturnValue(extraLanes);

    const context = createMockContext();
    const project = makeProject();
    await registerAndOpen(context, project);

    await vi.waitFor(() => {
      expect(state.callOrder).toContain('autoSpawnTasks');
    }, { timeout: 2000 });

    expect(getBoardSnapshotProps().customColumns).toBe(true);
  });

  it('buckets taskCount from TaskRepository.countAll() into taskBucket', async () => {
    mockSwimlaneList.mockReturnValue(DEFAULT_SWIMLANES.map((lane) => ({ name: lane.name })));
    mockTaskCountAll.mockReturnValue(12);

    const context = createMockContext();
    const project = makeProject();
    await registerAndOpen(context, project);

    await vi.waitFor(() => {
      expect(state.callOrder).toContain('autoSpawnTasks');
    }, { timeout: 2000 });

    // Red: reverting to a stale count source (e.g. `tasks.list().length`, the
    // full-row scan countAll replaced) or dropping the countAll() call
    // entirely would leave taskCount at 0 and this at '0' instead of '10-49'.
    expect(getBoardSnapshotProps().taskBucket).toBe('10-49');
  });

  // -------------------------------------------------------------------------
  // 2c. board_snapshot fires the first time a project is VIEWED, keyed on its
  //     own set. Before this, it was keyed on recoveredProjects, which the boot
  //     auto-open and the background activation of every other project also
  //     mark, so the boot project never snapshotted and a later sidebar switch
  //     to any other project never did either. Each case below is red on that
  //     code.
  // -------------------------------------------------------------------------

  it('snapshots a project that recovery already marked warm (the production gap: warm from activateAllProjects, then clicked)', async () => {
    const context = createMockContext();
    const project = makeProject();
    context.recoveredProjects.add(project.id);

    await registerAndOpen(context, project);
    await flushSetImmediate();

    expect(countBoardSnapshots()).toBe(1);
    // Warm: the recovery block itself did not run.
    expect(state.callOrder).toEqual([]);
  });

  it('openProjectByPath (the boot auto-open) snapshots an existing project', async () => {
    const context = createMockContext();
    const project = makeProject();
    context.projectRepo.list.mockReturnValue([project]);
    state.existingPaths.add(project.path);

    await openProjectByPath(asIpcContext(context), project.path);
    await flushSetImmediate();

    expect(countBoardSnapshots()).toBe(1);
    expect(context.snapshottedProjects.has(project.id)).toBe(true);

    // Let the cold-open recovery chain settle so it does not leak.
    await vi.waitFor(() => {
      expect(state.callOrder).toContain('autoSpawnTasks');
    }, { timeout: 2000 });
  });

  it('the boot auto-open followed by a sidebar open of the same project snapshots exactly once', async () => {
    const context = createMockContext();
    const project = makeProject();
    context.projectRepo.list.mockReturnValue([project]);
    state.existingPaths.add(project.path);

    await openProjectByPath(asIpcContext(context), project.path);
    await registerAndOpen(context, project);
    await flushSetImmediate();

    expect(countBoardSnapshots()).toBe(1);

    await vi.waitFor(() => {
      expect(state.callOrder).toContain('autoSpawnTasks');
    }, { timeout: 2000 });
  });

  it('activateAllProjects never snapshots: background activation is not the user viewing a board', async () => {
    const context = createMockContext();
    const projectA = makeProject({ id: 'project-A', path: path.join(PROJECT_PATH, 'a') });
    const projectB = makeProject({ id: 'project-B', path: path.join(PROJECT_PATH, 'b') });
    context.projectRepo.list.mockReturnValue([projectA, projectB]);
    state.existingPaths.add(projectA.path);
    state.existingPaths.add(projectB.path);

    await activateAllProjects(asIpcContext(context));
    await flushSetImmediate();

    expect(countBoardSnapshots()).toBe(0);
    expect(context.snapshottedProjects.size).toBe(0);
    // Both were recovered, which is what used to poison the later click.
    expect(context.recoveredProjects.has(projectA.id)).toBe(true);
    expect(context.recoveredProjects.has(projectB.id)).toBe(true);
  });

  it('activateAllProjects migrates a project whose folder is gone, through the read that never creates a database, and recovers nothing there', async () => {
    // The retrieval worker opens every registered database with migrations
    // off, so activation is what keeps a moved project's schema current. The
    // workflow engine used to do it by accident on its first pass, and created
    // the file when it was gone too.
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const context = createMockContext();
      const present = makeProject({ id: 'project-present', path: path.join(PROJECT_PATH, 'present') });
      const moved = makeProject({ id: 'project-moved', path: path.join(PROJECT_PATH, 'moved') });
      context.projectRepo.list.mockReturnValue([present, moved]);
      state.existingPaths.add(present.path);

      await activateAllProjects(asIpcContext(context));

      expect(vi.mocked(getExistingProjectDb).mock.calls.map((call) => call[0])).toEqual([moved.id]);
      expect(vi.mocked(getProjectDb).mock.calls.map((call) => call[0])).not.toContain(moved.id);
      expect(vi.mocked(resumeSuspendedSessions).mock.calls.map((call) => call[0])).toEqual([present.id]);
      expect(context.recoveredProjects.has(moved.id)).toBe(false);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('a just-created project is neither snapshotted nor marked, so its first real view sends it', async () => {
    const context = createMockContext();
    const project = makeProject();
    // No registered project at this path: openProjectByPath creates one.
    context.projectRepo.list.mockReturnValue([]);
    context.projectRepo.create.mockReturnValue(project);
    Object.assign(context.configManager, {
      loadProjectOverrides: vi.fn(() => null),
      getProjectOverridableDefaults: vi.fn(() => ({})),
      saveProjectOverrides: vi.fn(),
    });
    state.existingPaths.add(project.path);

    await openProjectByPath(asIpcContext(context), project.path, { defaultAgent: 'claude' });
    await flushSetImmediate();

    expect(countBoardSnapshots()).toBe(0);
    expect(context.snapshottedProjects.has(project.id)).toBe(false);
    // The creation itself is counted here: adding a folder is the common way
    // to create a project and it never reaches PROJECT_CREATE.
    expect(vi.mocked(trackEvent)).toHaveBeenCalledWith('project_create');
    // A new install's first project is when its Design agent is chosen.
    expect(chooseFirstDesignAgent).toHaveBeenCalledWith(context);

    // The next open (the same id, now registered) is the first real view.
    context.projectRepo.list.mockReturnValue([project]);
    await openProjectByPath(asIpcContext(context), project.path);
    await flushSetImmediate();

    expect(countBoardSnapshots()).toBe(1);
    // Exactly once across BOTH opens. The creation branch is the only place
    // that counts, and it is gated on the path lookup above missing, so
    // reopening the same folder must not count a second project.
    expect(countEvents('project_create')).toBe(1);

    await vi.waitFor(() => {
      expect(state.callOrder).toContain('autoSpawnTasks');
    }, { timeout: 2000 });
  });

  it('a failing lane read warns, sends nothing, stays marked, and leaves the recovery order unchanged', async () => {
    mockSwimlaneList.mockImplementation(() => {
      throw new Error('SQLITE_IOERR');
    });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const context = createMockContext();
    const project = makeProject();
    await registerAndOpen(context, project);

    await vi.waitFor(() => {
      expect(state.callOrder).toContain('autoSpawnTasks');
    }, { timeout: 2000 });

    expect(countBoardSnapshots()).toBe(0);
    expect(warnSpy).toHaveBeenCalledWith('[ANALYTICS] board_snapshot failed:', expect.any(Error));
    // One attempt per run: a broken DB is not retried on every switch.
    expect(context.snapshottedProjects.has(project.id)).toBe(true);
    expect(state.callOrder).toEqual([
      'cleanupStaleResourcesAsync',
      'resumeSuspendedSessions',
      'autoSpawnTasks',
    ]);
    warnSpy.mockRestore();
  });

  it('a snapshot scheduled just before quit is skipped rather than reopening a database', async () => {
    const context = createMockContext();
    const project = makeProject();
    context.recoveredProjects.add(project.id);

    await registerAndOpen(context, project);
    vi.mocked(isShuttingDown).mockReturnValue(true);
    await flushSetImmediate();
    vi.mocked(isShuttingDown).mockReturnValue(false);

    expect(countBoardSnapshots()).toBe(0);
  });

  it('opening two different projects as real views in the same run snapshots each exactly once, keyed by id', async () => {
    // The closest existing case ("the boot auto-open followed by a sidebar
    // open of the same project snapshots exactly once") only ever exercises
    // one project id, so it would still pass if snapshottedProjects were
    // collapsed to a single run-wide boolean instead of a per-project Set.
    // This case is red on that collapse: project B's open would find the
    // guard already tripped by project A and never snapshot.
    const context = createMockContext();
    const projectA = makeProject({ id: 'project-A', path: path.join(PROJECT_PATH, 'a') });
    const projectB = makeProject({ id: 'project-B', path: path.join(PROJECT_PATH, 'b') });

    await registerAndOpen(context, projectA);
    await registerAndOpen(context, projectB);
    await flushSetImmediate();

    expect(countBoardSnapshots()).toBe(2);
    expect(context.snapshottedProjects.has(projectA.id)).toBe(true);
    expect(context.snapshottedProjects.has(projectB.id)).toBe(true);

    // Drain both projects' deferred recovery chains so they do not leak into
    // the next test.
    await vi.waitFor(() => {
      expect(state.callOrder.filter((call) => call === 'autoSpawnTasks').length).toBe(2);
    }, { timeout: 2000 });
  });

  it('cleanupProject clears the id from snapshottedProjects, so a project closed and reopened in the same run snapshots again', async () => {
    const context = createMockContext();
    const project = makeProject();
    context.snapshottedProjects.add(project.id);
    state.existingPaths.add(project.path);
    // The mocked TaskRepository only defines countAll (see the module mock
    // above), so cleanupProject's own taskRepo.list() read throws and is
    // caught internally, logging an error this test does not care about.
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await cleanupProject(asIpcContext(context), project.id, project.path);

    expect(context.snapshottedProjects.has(project.id)).toBe(false);
    errorSpy.mockRestore();

    // The behavior that actually matters to a user: closing a project and
    // reopening it in the same run snapshots it a second time.
    await registerAndOpen(context, project);
    await flushSetImmediate();

    expect(countBoardSnapshots()).toBe(1);

    await vi.waitFor(() => {
      expect(state.callOrder).toContain('autoSpawnTasks');
    }, { timeout: 2000 });
  });

  it('cleanupProject stops the git-fetch scheduler even when the project path no longer exists on disk', async () => {
    const context = createMockContext();
    const project = makeProject();
    // Deliberately NOT added to state.existingPaths: simulates a project
    // whose folder was moved or deleted, driving the path-exists guard's
    // early return branch. gitFetchScheduler.stop must still run - it sits
    // BEFORE that guard in cleanupProject, alongside prRefreshScheduler.stop.

    await cleanupProject(asIpcContext(context), project.id, project.path);

    expect(vi.mocked(gitFetchScheduler.stop)).toHaveBeenCalledWith(project.id);
  });

  it('cleanupProject takes a project whose folder is gone out of its workflows, and ends its workflow agents', async () => {
    const context = createMockContext();
    const project = makeProject();
    vi.mocked(detachProjectFromWorkflows).mockClear();
    vi.mocked(endWorkflowAgentsOfProject).mockClear();
    // Not in state.existingPaths: the path-exists guard's early return.

    await cleanupProject(asIpcContext(context), project.id, project.path);

    expect(detachProjectFromWorkflows).toHaveBeenCalledWith(asIpcContext(context), project.id);
    expect(endWorkflowAgentsOfProject).toHaveBeenCalledWith(asIpcContext(context), project.id);
  });

  it('cleanupProject takes the project out of its workflows before it kills a session, so no workflow starts one of its tasks meanwhile', async () => {
    const context = createMockContext();
    const project = makeProject();
    state.existingPaths.add(project.path);
    Object.assign(context.sessionManager, {
      kill: vi.fn(),
      awaitExit: vi.fn(async () => {}),
      remove: vi.fn(),
      removeByTaskId: vi.fn(async () => {}),
    });
    vi.mocked(detachProjectFromWorkflows).mockClear();
    vi.mocked(endWorkflowAgentsOfProject).mockClear();
    const tasks = [{ id: 'task-1', session_id: 'session-1', worktree_path: null }];
    (TaskRepository.prototype as unknown as { list: () => typeof tasks }).list = () => tasks;

    try {
      await cleanupProject(asIpcContext(context), project.id, project.path);
    } finally {
      delete (TaskRepository.prototype as unknown as { list?: unknown }).list;
    }

    expect(detachProjectFromWorkflows).toHaveBeenCalledWith(asIpcContext(context), project.id);
    const detachOrder = vi.mocked(detachProjectFromWorkflows).mock.invocationCallOrder[0];
    const killOrder = vi.mocked(context.sessionManager.kill as (sessionId: string) => void).mock.invocationCallOrder[0];
    expect(detachOrder).toBeLessThan(killOrder);
    expect(endWorkflowAgentsOfProject).toHaveBeenCalledWith(asIpcContext(context), project.id);
  });

  it('kills and captures awaitExit for every task session before removing any, and removes wait for both exits', async () => {
    const context = createMockContext();
    const project = makeProject();
    state.existingPaths.add(project.path);

    const timeline: string[] = [];
    const exitDeferreds = new Map<string, { promise: Promise<void>; resolve: () => void }>();
    Object.assign(context.sessionManager, {
      kill: vi.fn((sessionId: string) => { timeline.push(`kill:${sessionId}`); }),
      awaitExit: vi.fn((sessionId: string) => {
        timeline.push(`awaitExit:${sessionId}`);
        const deferred = createDeferred();
        exitDeferreds.set(sessionId, deferred);
        return deferred.promise;
      }),
      remove: vi.fn((sessionId: string) => { timeline.push(`remove:${sessionId}`); }),
      // cleanupProject also cancels and awaits every task's in-flight spawn and
      // any other session of the task, once the session rows are removed.
      removeByTaskId: vi.fn(async (taskId: string) => { timeline.push(`removeByTaskId:${taskId}`); }),
    });

    // The mocked TaskRepository class only defines countAll (see the module
    // mock above); patch `list` on its prototype for this test only so
    // cleanupProject sees two tasks with live sessions, then remove the patch
    // so later tests keep relying on taskRepo.list() throwing (see the two
    // cleanupProject tests above).
    const tasks = [
      { id: 'task-1', session_id: 'session-1', worktree_path: null },
      { id: 'task-2', session_id: 'session-2', worktree_path: null },
    ];
    (TaskRepository.prototype as unknown as { list: () => typeof tasks }).list = () => tasks;

    try {
      const cleanupPromise = cleanupProject(asIpcContext(context), project.id, project.path);

      // The kill-then-capture loop has no await inside it, so by the time the
      // call above returns control, both sessions have already been killed
      // and their exits captured - before the code ever reaches
      // `await Promise.all(sessionExits)`.
      expect(timeline).toEqual([
        'kill:session-1', 'awaitExit:session-1',
        'kill:session-2', 'awaitExit:session-2',
      ]);
      expect(context.sessionManager.remove).not.toHaveBeenCalled();

      exitDeferreds.get('session-1')!.resolve();
      exitDeferreds.get('session-2')!.resolve();
      await cleanupPromise;

      expect(timeline).toEqual([
        'kill:session-1', 'awaitExit:session-1',
        'kill:session-2', 'awaitExit:session-2',
        'remove:session-1', 'remove:session-2',
        'removeByTaskId:task-1', 'removeByTaskId:task-2',
      ]);
    } finally {
      delete (TaskRepository.prototype as unknown as { list?: unknown }).list;
    }
  });
});

// ---------------------------------------------------------------------------
// openProjectByPath on a folder that refuses .kangentic (Sentry DESKTOP-28)
// ---------------------------------------------------------------------------

describe('openProjectByPath on a hidden project\'s stand-in folder', () => {
  it('rejects naming the removed host and registers and opens nothing', async () => {
    const context = createMockContext();
    const hidden = makeProject({ id: 'hidden-remote', path: PROJECT_PATH });
    context.projectRepo.list.mockReturnValue([]);
    context.projectRepo.listHidden.mockReturnValue([hidden]);
    context.projectRepo.create.mockReturnValue(makeProject());
    state.existingPaths.add(PROJECT_PATH);

    await expect(openProjectByPath(asIpcContext(context), PROJECT_PATH, { defaultAgent: 'claude' }))
      .rejects.toThrow('SSH host was removed');

    expect(context.projectRepo.create).not.toHaveBeenCalled();
    expect(vi.mocked(getProjectDb)).not.toHaveBeenCalled();
    expect(context.boardConfigManager.attach).not.toHaveBeenCalled();
    expect(context.currentProjectId).toBeNull();
  });
});

describe('openProjectByPath on a folder that refuses .kangentic', () => {
  function permissionDeniedError(): NodeJS.ErrnoException {
    const error = new Error('EPERM: operation not permitted') as NodeJS.ErrnoException;
    error.code = 'EPERM';
    return error;
  }

  it('rejects with the sentinel and registers, opens, counts and reports nothing', async () => {
    const context = createMockContext();
    const saveProjectOverrides = vi.fn();
    Object.assign(context.configManager, {
      loadProjectOverrides: vi.fn(() => null),
      getProjectOverridableDefaults: vi.fn(() => ({})),
      saveProjectOverrides,
    });
    context.projectRepo.create.mockReturnValue(makeProject());
    state.existingPaths.add(PROJECT_PATH);
    state.mkdirError = permissionDeniedError();

    await expect(openProjectByPath(asIpcContext(context), PROJECT_PATH, { defaultAgent: 'claude' }))
      .rejects.toThrow(`${PROJECT_FOLDER_NOT_WRITABLE_PREFIX}EPERM: ${PROJECT_PATH}`);

    expect(vi.mocked(fs.mkdirSync)).toHaveBeenCalledWith(path.join(PROJECT_PATH, '.kangentic'), { recursive: true });
    expect(context.projectRepo.create).not.toHaveBeenCalled();
    expect(vi.mocked(getProjectDb)).not.toHaveBeenCalled();
    expect(saveProjectOverrides).not.toHaveBeenCalled();
    expect(context.boardConfigManager.attach).not.toHaveBeenCalled();
    expect(context.currentProjectId).toBeNull();
    expect(vi.mocked(reportHandledError)).not.toHaveBeenCalled();
    expect(vi.mocked(trackEvent)).not.toHaveBeenCalledWith('project_create');
  });

  it('refuses a folder whose .kangentic already exists but takes no file, which a mkdir cannot see', async () => {
    const context = createMockContext();
    context.projectRepo.create.mockReturnValue(makeProject());
    state.existingPaths.add(PROJECT_PATH);
    state.writeFileError = permissionDeniedError();

    await expect(openProjectByPath(asIpcContext(context), PROJECT_PATH, { defaultAgent: 'claude' }))
      .rejects.toThrow(`${PROJECT_FOLDER_NOT_WRITABLE_PREFIX}EPERM: ${PROJECT_PATH}`);

    expect(context.projectRepo.create).not.toHaveBeenCalled();
    expect(context.currentProjectId).toBeNull();
    expect(vi.mocked(reportHandledError)).not.toHaveBeenCalled();
  });

  it('refuses with UNKNOWN when the failure carries no error code, and keeps the original error as the cause', async () => {
    const context = createMockContext();
    context.projectRepo.create.mockReturnValue(makeProject());
    state.existingPaths.add(PROJECT_PATH);
    // A plain Error: no `.code`, so the sentinel falls back to UNKNOWN.
    const codelessError = new Error('disk went away') as NodeJS.ErrnoException;
    state.writeFileError = codelessError;

    const rejection: unknown = await openProjectByPath(asIpcContext(context), PROJECT_PATH, { defaultAgent: 'claude' })
      .then(() => null, (caught: unknown) => caught);

    expect(rejection).toBeInstanceOf(Error);
    expect((rejection as Error).message).toContain(`${PROJECT_FOLDER_NOT_WRITABLE_PREFIX}UNKNOWN: ${PROJECT_PATH}`);
    expect((rejection as Error).cause).toBe(codelessError);
    expect(context.projectRepo.create).not.toHaveBeenCalled();
    expect(vi.mocked(reportHandledError)).not.toHaveBeenCalled();
  });

  it('adds the folder and removes its probe, and a probe it cannot remove refuses nothing', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const context = createMockContext();
      const project = makeProject();
      context.projectRepo.create.mockReturnValue(project);
      Object.assign(context.configManager, {
        loadProjectOverrides: vi.fn(() => null),
        getProjectOverridableDefaults: vi.fn(() => ({})),
        saveProjectOverrides: vi.fn(),
      });
      state.existingPaths.add(PROJECT_PATH);

      // The fs mock's unlinkSync always throws ENOENT, the can't-remove case.
      await expect(openProjectByPath(asIpcContext(context), PROJECT_PATH, { defaultAgent: 'claude' }))
        .resolves.toEqual(project);

      const probePath = vi.mocked(fs.writeFileSync).mock.calls[0]?.[0];
      expect(path.dirname(String(probePath))).toBe(path.join(PROJECT_PATH, '.kangentic'));
      expect(vi.mocked(fs.unlinkSync)).toHaveBeenCalledWith(probePath);
      expect(context.projectRepo.create).toHaveBeenCalledTimes(1);
      // The failed unlink is logged, not swallowed silently and not rethrown.
      expect(warnSpy).toHaveBeenCalledWith(
        '[PROJECT_OPEN] Could not remove the write probe:',
        expect.objectContaining({ code: 'ENOENT' }),
      );

      await vi.waitFor(() => {
        expect(state.callOrder).toContain('autoSpawnTasks');
      }, { timeout: 2000 });
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('leaves the open of a registered project alone, whatever its folder would answer', async () => {
    const context = createMockContext();
    const project = makeProject();
    context.projectRepo.list.mockReturnValue([project]);
    state.existingPaths.add(project.path);
    state.mkdirError = permissionDeniedError();
    state.writeFileError = permissionDeniedError();

    await expect(openProjectByPath(asIpcContext(context), project.path)).resolves.toEqual(project);

    expect(vi.mocked(fs.mkdirSync)).not.toHaveBeenCalled();
    expect(vi.mocked(fs.writeFileSync)).not.toHaveBeenCalled();
    expect(context.projectRepo.create).not.toHaveBeenCalled();
    expect(context.currentProjectId).toBe(project.id);

    await vi.waitFor(() => {
      expect(state.callOrder).toContain('autoSpawnTasks');
    }, { timeout: 2000 });
  });
});

// ---------------------------------------------------------------------------
// 3. openProjectByPath's deferred board-config block
// ---------------------------------------------------------------------------

describe('openProjectByPath starts the background PR refresh and remote fetch', () => {
  // The boot auto-open and the add-project flow open through this path and the
  // renderer sends no PROJECT_OPEN after them, so the project a launch restored
  // never refreshed a PR or fetched until the user switched projects.
  it('starts both schedulers for the opened project', async () => {
    vi.mocked(prRefreshScheduler.startForProject).mockClear();
    vi.mocked(gitFetchScheduler.startForProject).mockClear();
    const context = createMockContext();
    const project = makeProject();
    context.projectRepo.list.mockReturnValue([project]);
    // Warm reopen: keeps the separately tested cold-open recovery out of this test.
    context.recoveredProjects.add(project.id);
    state.existingPaths.add(project.path);

    await openProjectByPath(asIpcContext(context), project.path);
    await flushSetImmediate();

    const opened = expect.objectContaining({ id: project.id, path: project.path });
    expect(vi.mocked(prRefreshScheduler.startForProject)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(prRefreshScheduler.startForProject)).toHaveBeenCalledWith(expect.anything(), opened);
    expect(vi.mocked(gitFetchScheduler.startForProject)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(gitFetchScheduler.startForProject)).toHaveBeenCalledWith(expect.anything(), opened);
  });
});

describe("openProjectByPath's deferred board-config block", () => {
  it('runs applyConfigOnOpen and exportFromDb when currentProjectId is unchanged when the deferred callback runs', async () => {
    const context = createMockContext();
    const project = makeProject();
    context.projectRepo.list.mockReturnValue([project]);
    // Warm reopen: isolates this test to the board-config block, skipping
    // the (separately tested) cold-open recovery block entirely.
    context.recoveredProjects.add(project.id);
    context.boardConfigManager.exists.mockReturnValue(true);
    state.existingPaths.add(project.path);

    await openProjectByPath(asIpcContext(context), project.path);
    await flushSetImmediate();

    expect(context.boardConfigManager.applyConfigOnOpen).toHaveBeenCalledTimes(1);
    expect(context.boardConfigManager.exportFromDb).toHaveBeenCalledTimes(1);
  });

  it('skips applyConfigOnOpen and exportFromDb when currentProjectId changed before the deferred callback runs', async () => {
    const context = createMockContext();
    const project = makeProject();
    context.projectRepo.list.mockReturnValue([project]);
    context.recoveredProjects.add(project.id);
    context.boardConfigManager.exists.mockReturnValue(true);
    state.existingPaths.add(project.path);

    await openProjectByPath(asIpcContext(context), project.path);
    // Simulate an immediate project switch before the deferred setImmediate
    // fires. This mutation happens synchronously right after
    // openProjectByPath resolves, strictly before the setImmediate ("check"
    // phase) callback runs.
    context.currentProjectId = 'a-different-project';
    await flushSetImmediate();

    expect(context.boardConfigManager.applyConfigOnOpen).not.toHaveBeenCalled();
    expect(context.boardConfigManager.exportFromDb).not.toHaveBeenCalled();
  });

  // The reconcile's warnings used to reach only the log, so a broken
  // kangentic.json left the board on stale data with nothing on screen.
  it('pushes the reconcile warnings to the renderer, tagged with the project', async () => {
    const context = createMockContext();
    const project = makeProject();
    context.projectRepo.list.mockReturnValue([project]);
    context.recoveredProjects.add(project.id);
    context.boardConfigManager.exists.mockReturnValue(true);
    context.boardConfigManager.applyConfigOnOpen.mockReturnValue(['kangentic.json could not be read']);
    state.existingPaths.add(project.path);

    await openProjectByPath(asIpcContext(context), project.path);
    await flushSetImmediate();

    expect(context.boardConfigManager.sendOpenWarnings).toHaveBeenCalledWith(project.id, ['kangentic.json could not be read']);
  });

  it('pushes an empty list when there is no kangentic.json, so the last banner clears', async () => {
    const context = createMockContext();
    const project = makeProject();
    context.projectRepo.list.mockReturnValue([project]);
    context.recoveredProjects.add(project.id);
    state.existingPaths.add(project.path);

    await openProjectByPath(asIpcContext(context), project.path);
    await flushSetImmediate();

    expect(context.boardConfigManager.sendOpenWarnings).toHaveBeenCalledWith(project.id, []);
  });

  it('turns a reconcile that throws into a warning rather than only a log line', async () => {
    const context = createMockContext();
    const project = makeProject();
    context.projectRepo.list.mockReturnValue([project]);
    context.recoveredProjects.add(project.id);
    context.boardConfigManager.exists.mockReturnValue(true);
    context.boardConfigManager.applyConfigOnOpen.mockImplementation(() => {
      throw new TypeError('(group ?? []) is not iterable');
    });
    state.existingPaths.add(project.path);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    await openProjectByPath(asIpcContext(context), project.path);
    await flushSetImmediate();
    const loggedErrors = consoleError.mock.calls.map((call) => call.map(String).join(' '));
    consoleError.mockRestore();

    const [, warnings] = context.boardConfigManager.sendOpenWarnings.mock.calls[0] as [string, string[]];
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('kangentic.json could not be applied');
    // The error goes to the log, not the banner: a message can carry an
    // absolute path, and the banner is on screen in demos and screen shares.
    expect(warnings[0]).not.toContain('is not iterable');
    expect(loggedErrors.some((message) => message.includes('is not iterable'))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 4. ensureLocalIgnores fire-and-forget: its file I/O must not block the
//    open/switch critical path in either call site.
// ---------------------------------------------------------------------------

describe('ensureLocalIgnores fire-and-forget on the open critical path', () => {
  afterEach(() => {
    // Restore the default no-op implementation so a per-test gate never
    // leaks into the next test (the top-level beforeEach's
    // vi.clearAllMocks() resets call history but not a custom
    // mockImplementation).
    vi.mocked(ensureLocalIgnores).mockImplementation(async () => {});
  });

  it('openProjectByPath resolves before a gated ensureLocalIgnores settles', async () => {
    const context = createMockContext();
    const project = makeProject();
    context.projectRepo.list.mockReturnValue([project]);
    // Warm reopen: isolates this test to the open body itself (matching the
    // board-config-block tests' pattern), so no unrelated deferred recovery
    // work needs draining afterwards.
    context.recoveredProjects.add(project.id);
    state.existingPaths.add(project.path);

    const gate = createDeferred();
    vi.mocked(ensureLocalIgnores).mockImplementation(() => gate.promise);

    let resolved = false;
    const openPromise = openProjectByPath(asIpcContext(context), project.path).then((openedProject) => {
      resolved = true;
      return openedProject;
    });

    // Drain a few microtask ticks: fire-and-forget must not make
    // openProjectByPath wait on the gate to settle.
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(resolved).toBe(true);

    const openedProject = await openPromise;
    expect(openedProject.id).toBe(project.id);

    // Release the gate so its dangling promise doesn't leak into later
    // tests, and let the deferred board-config block (unrelated to the
    // gate) settle.
    gate.resolve();
    await flushSetImmediate();
  });

  it('the PROJECT_OPEN handler resolves before a gated ensureLocalIgnores settles', async () => {
    const context = createMockContext();
    const project = makeProject();
    context.projectRepo.getById.mockReturnValue(project);
    state.existingPaths.add(project.path);

    const gate = createDeferred();
    vi.mocked(ensureLocalIgnores).mockImplementation(() => gate.promise);

    registerProjectHandlers(asIpcContext(context));
    const handler = capturedHandlers.get(IPC.PROJECT_OPEN);
    if (!handler) throw new Error('PROJECT_OPEN handler was not registered');

    let resolved = false;
    const handlerPromise = (async () => {
      await handler(null, project.id);
    })();
    void handlerPromise.then(() => { resolved = true; });

    // Drain a few microtask ticks: fire-and-forget must not make the handler
    // wait on the gate to settle.
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(resolved).toBe(true);

    await handlerPromise;

    // Let the deferred cold-open block finish so it doesn't leak into the
    // next test, then release the gate.
    await vi.waitFor(() => {
      expect(state.callOrder).toContain('autoSpawnTasks');
    }, { timeout: 2000 });
    gate.resolve();
  });
});

// ---------------------------------------------------------------------------
// 5. recoverSessionsAfterPtyHostLoss: the pty host died and a new one is up.
// ---------------------------------------------------------------------------

/** resumeSuspendedSessions' tenth parameter is its options object. */
const RESUME_OPTIONS_ARGUMENT = 9;
/** The WHOLE options object a recovery pass handed resumeSuspendedSessions. */
const resumeOptionsOf = (call: unknown[]): ResumeSuspendedOptions | undefined => (
  call[RESUME_OPTIONS_ARGUMENT] as ResumeSuspendedOptions | undefined
);

describe('recoverSessionsAfterPtyHostLoss', () => {
  // The options object carries the scope: without it the recovery gather would
  // also wake sessions the host never held. Red-green: drop `lostSessionIds`
  // from the call in projects.ts and the first test goes red (`onlySessionIds`
  // is undefined).
  const resumeScopeOf = (call: unknown[]): unknown => resumeOptionsOf(call)?.onlySessionIds;
  // autoSpawnTasks' tenth parameter, its options, carries its scope
  // (`lostScope`) for the same reason: an unscoped pass would also restart a
  // task whose agent exited earlier this run. It is `{ taskIds, lostSessionIds }`:
  // the lost sessions' tasks, and the lost rows themselves, so the pass can tell
  // them from a later row of the same task (a resume whose spawn failed leaves
  // one) that must keep a fresh agent away. Red-green: pass `lostTaskIds` bare,
  // or leave `lostSessionIds` out of the object, in projects.ts and the two
  // tests that read it go red.
  const AUTO_SPAWN_OPTIONS_ARGUMENT = 9;
  const lostScopeOf = (call: Parameters<typeof autoSpawnTasks>) => call[AUTO_SPAWN_OPTIONS_ARGUMENT]?.lostScope;

  function registerProjects(context: MockContext, projects: Project[]): void {
    const byId = new Map(projects.map((project) => [project.id, project]));
    context.projectRepo.getById.mockImplementation((projectId: string) => byId.get(projectId));
    for (const project of projects) state.existingPaths.add(project.path);
  }

  afterEach(() => {
    // The top-level beforeEach clears call history, not a custom implementation.
    vi.mocked(isShuttingDown).mockReturnValue(false);
  });

  it('resumes each project with exactly the session ids its host loss took down', async () => {
    const context = createMockContext();
    const projectA = makeProject({ id: 'project-A', name: 'Project A', path: path.join(PROJECT_PATH, 'a'), default_agent: 'claude' });
    const projectB = makeProject({ id: 'project-B', name: 'Project B', path: path.join(PROJECT_PATH, 'b'), default_agent: 'codex' });
    registerProjects(context, [projectA, projectB]);
    const lostInA = new Set(['session-a1', 'session-a2']);
    const lostInB = new Set(['session-b1']);

    await recoverSessionsAfterPtyHostLoss(asIpcContext(context), new Map([['project-A', lostInA], ['project-B', lostInB]]));

    const calls = vi.mocked(resumeSuspendedSessions).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[0][0]).toBe('project-A');
    expect(calls[0][1]).toBe(projectA.path);
    expect(calls[0][2]).toBe(context.sessionManager);
    expect(calls[0][4]).toBe('claude');
    expect(resumeScopeOf(calls[0])).toBe(lostInA);
    expect(calls[1][0]).toBe('project-B');
    expect(calls[1][4]).toBe('codex');
    expect(resumeScopeOf(calls[1])).toBe(lostInB);
  });

  it('then starts fresh only the tasks whose sessions the loss took down, the way startup does', async () => {
    const context = createMockContext();
    const project = makeProject({ id: 'project-A', name: 'Project A', path: path.join(PROJECT_PATH, 'a') });
    registerProjects(context, [project]);
    // session-a2 had no agent session id, so the resume could not take it back;
    // session-other belongs to a task the host loss never touched.
    context.sessionManager.listSessions = vi.fn(() => [
      { id: 'session-a1', taskId: 'task-1', status: 'running' },
      { id: 'session-a2', taskId: 'task-2', status: 'exited' },
      { id: 'session-other', taskId: 'task-3', status: 'exited' },
    ]);

    const lostInA = new Set(['session-a1', 'session-a2']);

    await recoverSessionsAfterPtyHostLoss(asIpcContext(context), new Map([['project-A', lostInA]]));

    expect(state.callOrder).toEqual(['resumeSuspendedSessions', 'autoSpawnTasks']);
    const autoSpawnCalls = vi.mocked(autoSpawnTasks).mock.calls;
    expect(autoSpawnCalls).toHaveLength(1);
    expect(autoSpawnCalls[0][0]).toBe('project-A');
    expect(autoSpawnCalls[0][2]).toBe(context.sessionManager);
    // Both lost tasks go in; which of them already has a session again is for
    // autoSpawnTasks to decide from the registry. `toEqual` on the object also
    // pins the shape: no key beyond these two.
    expect(lostScopeOf(autoSpawnCalls[0])).toEqual({
      taskIds: new Set(['task-1', 'task-2']),
      lostSessionIds: lostInA,
    });
    // The project's own lost set, not a copy that could drift from what the resume got.
    expect(lostScopeOf(autoSpawnCalls[0])?.lostSessionIds).toBe(lostInA);
  });

  it('reads the lost tasks before the resume replaces the rows it brings back, and leaves out a lost row with no task', async () => {
    // The resume swaps a lost row for a fresh one (new id, running), so a read
    // after it finds no lost id. Red-green: move the `lostTaskIds` read below the
    // resume in projects.ts and the set is empty; drop its `&& session.taskId`
    // filter and the set gains `undefined`.
    const context = createMockContext();
    const project = makeProject({ id: 'project-A', name: 'Project A', path: path.join(PROJECT_PATH, 'a') });
    registerProjects(context, [project]);
    interface RegistryRow { id: string; taskId: string | undefined; status: string }
    const listSessions = vi.fn((): RegistryRow[] => [
      { id: 'session-a1', taskId: 'task-1', status: 'exited' },
      { id: 'session-a2', taskId: 'task-2', status: 'exited' },
      { id: 'session-a3', taskId: undefined, status: 'exited' },
      { id: 'session-other', taskId: 'task-3', status: 'exited' },
    ]);
    context.sessionManager.listSessions = listSessions;
    let resumeRan = false;
    vi.mocked(resumeSuspendedSessions).mockImplementationOnce(async () => {
      state.callOrder.push('resumeSuspendedSessions');
      resumeRan = true;
      listSessions.mockReturnValue([
        { id: 'session-new-1', taskId: 'task-1', status: 'running' },
        { id: 'session-new-2', taskId: 'task-2', status: 'running' },
        { id: 'session-other', taskId: 'task-3', status: 'exited' },
      ]);
    });

    const lostInA = new Set(['session-a1', 'session-a2', 'session-a3']);

    await recoverSessionsAfterPtyHostLoss(asIpcContext(context), new Map([['project-A', lostInA]]));

    // The swap happened before autoSpawnTasks ran, so a late read would see it.
    expect(resumeRan).toBe(true);
    expect(state.callOrder).toEqual(['resumeSuspendedSessions', 'autoSpawnTasks']);
    const autoSpawnCalls = vi.mocked(autoSpawnTasks).mock.calls;
    expect(autoSpawnCalls).toHaveLength(1);
    // The lost ids stay whole, session-a3 included: it has no task, so it is out
    // of `taskIds`, but it is still a lost row the scoped pass must not count.
    expect(lostScopeOf(autoSpawnCalls[0])).toEqual({
      taskIds: new Set(['task-1', 'task-2']),
      lostSessionIds: lostInA,
    });
    expect(lostScopeOf(autoSpawnCalls[0])?.lostSessionIds).toBe(lostInA);
  });

  it('skips a project that left the index and one whose folder is gone, and still resumes the rest', async () => {
    const context = createMockContext();
    const projectMoved = makeProject({ id: 'project-moved', path: path.join(PROJECT_PATH, 'moved') });
    const projectKept = makeProject({ id: 'project-kept', path: path.join(PROJECT_PATH, 'kept') });
    registerProjects(context, [projectMoved, projectKept]);
    // Deleted from disk after it was registered; 'project-deleted' was never in the index.
    state.existingPaths.delete(projectMoved.path);

    await recoverSessionsAfterPtyHostLoss(asIpcContext(context), new Map([
      ['project-deleted', new Set(['session-1'])],
      ['project-moved', new Set(['session-2'])],
      ['project-kept', new Set(['session-3'])],
    ]));

    const resumedProjectIds = vi.mocked(resumeSuspendedSessions).mock.calls.map((call) => call[0]);
    expect(resumedProjectIds).toEqual(['project-kept']);
  });

  it('a project whose resume fails is logged and does not stop the next, and the recovery never rejects', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const context = createMockContext();
      const projectA = makeProject({ id: 'project-A', name: 'Project A', path: path.join(PROJECT_PATH, 'a') });
      const projectB = makeProject({ id: 'project-B', name: 'Project B', path: path.join(PROJECT_PATH, 'b') });
      registerProjects(context, [projectA, projectB]);
      vi.mocked(resumeSuspendedSessions).mockRejectedValueOnce(new Error('resume exploded'));

      await expect(recoverSessionsAfterPtyHostLoss(asIpcContext(context), new Map([
        ['project-A', new Set(['session-a1'])],
        ['project-B', new Set(['session-b1'])],
      ]))).resolves.toBeUndefined();

      expect(vi.mocked(resumeSuspendedSessions).mock.calls.map((call) => call[0])).toEqual(['project-A', 'project-B']);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      // By id, not name: a `[pty-host]` line is a Sentry breadcrumb, and a project name is user text.
      expect(String(errorSpy.mock.calls[0][0])).toContain('project-A');
      expect(String(errorSpy.mock.calls[0][0])).not.toContain('Project A');
    } finally {
      // Restored on a failed assertion too, or every later test runs with
      // console.error silenced and hides its own failure output.
      errorSpy.mockRestore();
    }
  });

  it('stops resuming once the quit has begun, even partway through the projects', async () => {
    const context = createMockContext();
    const projectA = makeProject({ id: 'project-A', path: path.join(PROJECT_PATH, 'a') });
    const projectB = makeProject({ id: 'project-B', path: path.join(PROJECT_PATH, 'b') });
    registerProjects(context, [projectA, projectB]);
    // The first project's check passes; the quit begins before the second's.
    vi.mocked(isShuttingDown).mockReturnValueOnce(false).mockReturnValue(true);

    await recoverSessionsAfterPtyHostLoss(asIpcContext(context), new Map([
      ['project-A', new Set(['session-a1'])],
      ['project-B', new Set(['session-b1'])],
    ]));

    expect(vi.mocked(resumeSuspendedSessions).mock.calls.map((call) => call[0])).toEqual(['project-A']);
  });
});

// ---------------------------------------------------------------------------
// 5a. The Command Terminal restore around each recovery pass. The running
//     terminals a restart brings back are claimed before anything can list
//     Earlier, started after the tasks have resumed (so tasks keep first claim
//     on the session cap), and started even when the chain around them throws,
//     so a claim is never left held.
// ---------------------------------------------------------------------------

describe('the Command Terminal restore around project recovery', () => {
  const CLAIM_RESUME_START = ['claimCommandTerminalRestore', 'resumeSuspendedSessions', 'startCommandTerminalRestore'];

  async function waitForAutoSpawn(): Promise<void> {
    await vi.waitFor(() => {
      expect(state.callOrder).toContain('autoSpawnTasks');
    }, { timeout: 2000 });
  }

  async function openThroughHandler(context: MockContext, project: Project): Promise<void> {
    context.projectRepo.getById.mockReturnValue(project);
    state.existingPaths.add(project.path);
    registerProjectHandlers(asIpcContext(context));
    const handler = capturedHandlers.get(IPC.PROJECT_OPEN);
    if (!handler) throw new Error('PROJECT_OPEN handler was not registered');
    await handler(null, project.id);
  }

  async function openByPath(context: MockContext, project: Project): Promise<void> {
    context.projectRepo.list.mockReturnValue([project]);
    state.existingPaths.add(project.path);
    await openProjectByPath(asIpcContext(context), project.path);
  }

  async function activateAll(context: MockContext, project: Project): Promise<void> {
    context.projectRepo.list.mockReturnValue([project]);
    state.existingPaths.add(project.path);
    await activateAllProjects(asIpcContext(context));
  }

  const openPaths: Array<[string, (context: MockContext, project: Project) => Promise<void>]> = [
    ['openProjectByPath', openByPath],
    ['activateAllProjects', activateAll],
    ['the deferred PROJECT_OPEN body', openThroughHandler],
  ];

  describe.each(openPaths)('%s', (_name, open) => {
    it('claims, then resumes the tasks, then starts the terminals, each for the opened project', async () => {
      const context = createMockContext();
      const project = makeProject();

      await open(context, project);
      await waitForAutoSpawn();

      expect(state.restoreTimeline).toEqual(CLAIM_RESUME_START);
      expect(vi.mocked(claimCommandTerminalRestore)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(claimCommandTerminalRestore)).toHaveBeenCalledWith(asIpcContext(context), project.id);
      expect(vi.mocked(startCommandTerminalRestore)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(startCommandTerminalRestore)).toHaveBeenCalledWith(asIpcContext(context), project.id);
    });

    it('still starts the terminals when the task resume rejects, so no claim stays held', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const context = createMockContext();
        const project = makeProject();
        state.resumeError = new Error('resume exploded');

        await open(context, project);
        await vi.waitFor(() => {
          expect(vi.mocked(startCommandTerminalRestore)).toHaveBeenCalledTimes(1);
        }, { timeout: 2000 });

        expect(state.restoreTimeline).toEqual(CLAIM_RESUME_START);
        // Let the rest of the chain settle before the spy is restored.
        await flushSetImmediate();
      } finally {
        errorSpy.mockRestore();
      }
    });

  });

  // The deferred PROJECT_OPEN body has no outer catch, so a synchronous throw
  // there would be an unhandled rejection; the two paths below are the ones that
  // settle it.
  describe.each(openPaths.slice(0, 2))('%s, when a step before the resume throws', (_name, open) => {
    it('still starts the terminals, so the claim is settled', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const context = createMockContext();
        const project = makeProject();
        vi.mocked(cleanupStaleResourcesAsync).mockImplementationOnce(() => {
          throw new Error('cleanup could not start');
        });

        await open(context, project);
        await vi.waitFor(() => {
          expect(vi.mocked(startCommandTerminalRestore)).toHaveBeenCalledTimes(1);
        }, { timeout: 2000 });

        expect(state.restoreTimeline).toEqual(['claimCommandTerminalRestore', 'startCommandTerminalRestore']);
        await flushSetImmediate();
      } finally {
        errorSpy.mockRestore();
      }
    });
  });

  describe('forgetting a deleted project', () => {
    it('forgets its restore pass when the project folder is gone', async () => {
      const context = createMockContext();
      const project = makeProject();
      // Not in state.existingPaths: the early return for a moved or deleted folder.

      await cleanupProject(asIpcContext(context), project.id, project.path);

      expect(vi.mocked(forgetCommandTerminalRestore)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(forgetCommandTerminalRestore)).toHaveBeenCalledWith(asIpcContext(context), project.id);
    });

    it('forgets its restore pass when the project is cleaned up in full', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const context = createMockContext();
        const project = makeProject();
        state.existingPaths.add(project.path);

        await cleanupProject(asIpcContext(context), project.id, project.path);

        expect(vi.mocked(forgetCommandTerminalRestore)).toHaveBeenCalledTimes(1);
        expect(vi.mocked(forgetCommandTerminalRestore)).toHaveBeenCalledWith(asIpcContext(context), project.id);
      } finally {
        errorSpy.mockRestore();
      }
    });
  });
});

describe('recoverSessionsAfterPtyHostLoss and the Command Terminals the host took down', () => {
  function lostTerminal(agentSessionId: string): LostCommandTerminal {
    return {
      agentSessionId,
      sessionId: `session-${agentSessionId}`,
      slot: 'slot-1',
      claimed: true,
      ended: { agentName: 'claude', agentSessionId, cwd: path.join(PROJECT_PATH, 'a'), cliTarget: null },
      task: { id: `tag-${agentSessionId}`, worktree_path: null, title: 'Command Terminal 1' },
      wslDistros: [],
    };
  }

  function registerProjects(context: MockContext, projects: Project[]): void {
    const byId = new Map(projects.map((project) => [project.id, project]));
    context.projectRepo.getById.mockImplementation((projectId: string) => byId.get(projectId));
    for (const project of projects) state.existingPaths.add(project.path);
  }

  it('restores the terminals only after the tasks have been recovered', async () => {
    const context = createMockContext();
    const project = makeProject({ id: 'project-A', name: 'Project A', path: path.join(PROJECT_PATH, 'a') });
    registerProjects(context, [project]);
    const lostTerminals = [lostTerminal('conversation-a')];

    await recoverSessionsAfterPtyHostLoss(
      asIpcContext(context),
      new Map([['project-A', new Set(['session-a1'])]]),
      new Map([['project-A', lostTerminals]]),
    );

    expect(state.restoreTimeline).toEqual(['resumeSuspendedSessions', 'restoreLostCommandTerminals:project-A']);
    expect(vi.mocked(restoreLostCommandTerminals)).toHaveBeenCalledWith(asIpcContext(context), 'project-A', lostTerminals);
  });

  it('restores the terminals of a project that lost no task session', async () => {
    const context = createMockContext();
    const project = makeProject({ id: 'project-A', name: 'Project A', path: path.join(PROJECT_PATH, 'a') });
    registerProjects(context, [project]);

    await recoverSessionsAfterPtyHostLoss(
      asIpcContext(context),
      new Map(),
      new Map([['project-A', [lostTerminal('conversation-a')]]]),
    );

    expect(state.restoreTimeline).toEqual(['restoreLostCommandTerminals:project-A']);
  });

  it('restores nothing when the host took down no terminal', async () => {
    const context = createMockContext();
    const project = makeProject({ id: 'project-A', name: 'Project A', path: path.join(PROJECT_PATH, 'a') });
    registerProjects(context, [project]);

    await recoverSessionsAfterPtyHostLoss(asIpcContext(context), new Map([['project-A', new Set(['session-a1'])]]));

    expect(vi.mocked(restoreLostCommandTerminals)).not.toHaveBeenCalled();
  });

  it('still restores the terminals of every project when the task recovery throws, then rejects with its error', async () => {
    const context = createMockContext();
    // Outside the per-project try: the read throws out of the whole task pass.
    context.projectRepo.getById.mockImplementation(() => { throw new Error('index database unreadable'); });
    const terminalsInA = [lostTerminal('conversation-a1'), lostTerminal('conversation-a2')];
    const terminalsInB = [lostTerminal('conversation-b1')];

    await expect(recoverSessionsAfterPtyHostLoss(
      asIpcContext(context),
      new Map([['project-A', new Set(['session-a1'])]]),
      new Map([['project-A', terminalsInA], ['project-B', terminalsInB]]),
    )).rejects.toThrow('index database unreadable');

    expect(vi.mocked(restoreLostCommandTerminals).mock.calls.map((call) => [call[1], call[2]])).toEqual([
      ['project-A', terminalsInA],
      ['project-B', terminalsInB],
    ]);
    expect(vi.mocked(resumeSuspendedSessions)).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// 5b. recoveryOptions (module-private): the options EVERY recovery pass hands
//     resumeSuspendedSessions. It has four call sites, and a pass that lost
//     either callback would recover a deleted conversation silently or build its
//     recap off the wrong base branch, so each is driven here.
// ---------------------------------------------------------------------------

describe('the options each recovery pass hands resumeSuspendedSessions (recoveryOptions)', () => {
  const NOTICE: ConversationExpiredNotice = {
    projectId: 'project-1',
    taskId: 'task-1',
    taskTitle: 'Resume after the cleanup window',
    lastActiveAt: '2026-07-01T09:30:00.000Z',
  };

  async function waitForRecoveryToFinish(): Promise<void> {
    await vi.waitFor(() => {
      expect(state.callOrder).toContain('autoSpawnTasks');
    }, { timeout: 2000 });
  }

  async function openThroughHandler(context: MockContext, project: Project): Promise<void> {
    context.projectRepo.getById.mockReturnValue(project);
    registerProjectHandlers(asIpcContext(context));
    const handler = capturedHandlers.get(IPC.PROJECT_OPEN);
    if (!handler) throw new Error('PROJECT_OPEN handler was not registered');
    await handler(null, project.id);
  }

  /** One entry per call site of recoveryOptions in projects.ts. */
  const recoveryPasses: ReadonlyArray<readonly [string, (context: MockContext, project: Project) => Promise<void>]> = [
    ['openProjectByPath', async (context, project) => {
      context.projectRepo.list.mockReturnValue([project]);
      await openProjectByPath(asIpcContext(context), project.path);
    }],
    ['the PROJECT_OPEN handler', openThroughHandler],
    ['activateAllProjects', async (context, project) => {
      context.projectRepo.list.mockReturnValue([project]);
      await activateAllProjects(asIpcContext(context));
    }],
    ['recoverSessionsAfterPtyHostLoss', async (context, project) => {
      context.projectRepo.getById.mockReturnValue(project);
      await recoverSessionsAfterPtyHostLoss(asIpcContext(context), new Map([[project.id, new Set(['lost-session'])]]));
    }],
  ];

  /** The options the single recovery pass handed resumeSuspendedSessions. */
  function optionsOfTheOnlyPass(): ResumeSuspendedOptions {
    const calls = vi.mocked(resumeSuspendedSessions).mock.calls;
    expect(calls).toHaveLength(1);
    const options = resumeOptionsOf(calls[0]);
    if (!options) throw new Error('resumeSuspendedSessions was called without its options');
    return options;
  }

  it.each(recoveryPasses)('%s: a recovered conversation the agent deleted reaches the renderer as TASK_CONVERSATION_EXPIRED', async (_label, runPass) => {
    const context = createMockContext();
    const project = makeProject();
    state.existingPaths.add(project.path);

    await runPass(context, project);
    await waitForRecoveryToFinish();

    const options = optionsOfTheOnlyPass();
    expect(options.onConversationExpired).toEqual(expect.any(Function));
    // Nothing is pushed until the recovery reports one.
    const expiredPushes = () => context.mainWindow.webContents.send.mock.calls
      .filter((call) => call[0] === IPC.TASK_CONVERSATION_EXPIRED);
    expect(expiredPushes()).toHaveLength(0);

    options.onConversationExpired?.(NOTICE);

    // The notice itself, untouched, on the main window.
    expect(expiredPushes()).toEqual([[IPC.TASK_CONVERSATION_EXPIRED, NOTICE]]);
  });

  it.each(recoveryPasses)('%s: hands the project\'s own board default base branch, read by the project path', async (_label, runPass) => {
    const context = createMockContext();
    const project = makeProject();
    state.existingPaths.add(project.path);
    context.boardConfigManager.getDefaultBaseBranchForPath.mockImplementation(
      (projectPath: string) => (projectPath === project.path ? 'develop' : undefined),
    );

    await runPass(context, project);
    await waitForRecoveryToFinish();

    expect(optionsOfTheOnlyPass().boardDefaultBaseBranch).toBe('develop');
    expect(context.boardConfigManager.getDefaultBaseBranchForPath).toHaveBeenCalledWith(project.path);
  });

  it.each(recoveryPasses)('%s: hands no base branch when the board config sets none, so the config\'s default decides', async (_label, runPass) => {
    const context = createMockContext();
    const project = makeProject();
    state.existingPaths.add(project.path);
    // The shared mock context already answers undefined for every path.

    await runPass(context, project);
    await waitForRecoveryToFinish();

    // Null or absent, never a stand-in value that would shadow `git.defaultBaseBranch`.
    expect(optionsOfTheOnlyPass().boardDefaultBaseBranch ?? null).toBeNull();
  });

  it('gives each project its own base branch when one host loss recovers several', async () => {
    const context = createMockContext();
    const projectA = makeProject({ id: 'project-A', path: path.join(PROJECT_PATH, 'a') });
    const projectB = makeProject({ id: 'project-B', path: path.join(PROJECT_PATH, 'b') });
    const byId = new Map([[projectA.id, projectA], [projectB.id, projectB]]);
    context.projectRepo.getById.mockImplementation((projectId: string) => byId.get(projectId));
    state.existingPaths.add(projectA.path);
    state.existingPaths.add(projectB.path);
    const branchByPath = new Map([[projectA.path, 'develop'], [projectB.path, 'release']]);
    context.boardConfigManager.getDefaultBaseBranchForPath.mockImplementation(
      (projectPath: string) => branchByPath.get(projectPath),
    );

    await recoverSessionsAfterPtyHostLoss(asIpcContext(context), new Map([
      [projectA.id, new Set(['session-a1'])],
      [projectB.id, new Set(['session-b1'])],
    ]));

    const passes = vi.mocked(resumeSuspendedSessions).mock.calls;
    expect(passes).toHaveLength(2);
    expect(passes.map((call) => [call[0], resumeOptionsOf(call)?.boardDefaultBaseBranch])).toEqual([
      ['project-A', 'develop'],
      ['project-B', 'release'],
    ]);
  });
});

// ---------------------------------------------------------------------------
// 5c. firstAgentStarter (module-private): where each project open's
//     autoSpawnTasks sends a task that never had an agent. A pass that lost it
//     would leave such a task with no agent after a move cut short by a quit;
//     a pass that started it itself would do so in the project root, with no
//     prompt, before its worktree exists.
//
//     Red-green: drop the starter from any of the three open paths in
//     projects.ts and its row fails.
// ---------------------------------------------------------------------------

describe('where each project open sends a task that never had an agent (firstAgentStarter)', () => {
  // autoSpawnTasks' tenth parameter, its options (`lostScope`, `startFirstAgent`).
  const AUTO_SPAWN_OPTIONS_ARGUMENT = 9;

  async function waitForRecoveryToFinish(): Promise<void> {
    await vi.waitFor(() => {
      expect(state.callOrder).toContain('autoSpawnTasks');
    }, { timeout: 2000 });
  }

  const openPasses: ReadonlyArray<readonly [string, (context: MockContext, project: Project) => Promise<void>]> = [
    ['openProjectByPath', async (context, project) => {
      context.projectRepo.list.mockReturnValue([project]);
      await openProjectByPath(asIpcContext(context), project.path);
    }],
    ['the PROJECT_OPEN handler', async (context, project) => {
      context.projectRepo.getById.mockReturnValue(project);
      registerProjectHandlers(asIpcContext(context));
      const handler = capturedHandlers.get(IPC.PROJECT_OPEN);
      if (!handler) throw new Error('PROJECT_OPEN handler was not registered');
      await handler(null, project.id);
    }],
    ['activateAllProjects', async (context, project) => {
      context.projectRepo.list.mockReturnValue([project]);
      await activateAllProjects(asIpcContext(context));
    }],
  ];

  it.each(openPasses)('%s: hands it to autoSpawnForTask for this project, never as an explicit Start', async (_label, runPass) => {
    const context = createMockContext();
    const project = makeProject();
    state.existingPaths.add(project.path);

    await runPass(context, project);
    await waitForRecoveryToFinish();

    const calls = vi.mocked(autoSpawnTasks).mock.calls;
    expect(calls).toHaveLength(1);
    const startFirstAgent = calls[0][AUTO_SPAWN_OPTIONS_ARGUMENT]?.startFirstAgent;
    if (!startFirstAgent) throw new Error('autoSpawnTasks was called without a first-agent starter');
    // No agent is started until the pass hands one over.
    expect(autoSpawnForTask).not.toHaveBeenCalled();

    await startFirstAgent({ id: 'task-first', title: 'First agent' }, 'lane-planning');

    const handOffs = vi.mocked(autoSpawnForTask).mock.calls;
    expect(handOffs).toHaveLength(1);
    expect(handOffs[0][0]).toBe(context);
    expect(handOffs[0].slice(1, 4)).toEqual([project.id, { id: 'task-first', title: 'First agent' }, 'lane-planning']);
    // Named a startup recovery, and nothing else: `explicitStart` belongs to a user's Start only.
    expect(handOffs[0][4]).toEqual({ startPath: 'startup_recovery' });
    expect(handOffs[0]).toHaveLength(5);
  });

  it('recoverSessionsAfterPtyHostLoss hands none: every task it starts had a session', async () => {
    const context = createMockContext();
    const project = makeProject();
    state.existingPaths.add(project.path);
    context.projectRepo.getById.mockReturnValue(project);

    await recoverSessionsAfterPtyHostLoss(asIpcContext(context), new Map([[project.id, new Set(['lost-session'])]]));

    const calls = vi.mocked(autoSpawnTasks).mock.calls;
    expect(calls).toHaveLength(1);
    const options = calls[0][AUTO_SPAWN_OPTIONS_ARGUMENT];
    expect(options?.startFirstAgent).toBeUndefined();
    // The scope still reaches the pass, now as an option.
    expect(options?.lostScope?.lostSessionIds).toEqual(new Set(['lost-session']));
  });
});

// ---------------------------------------------------------------------------
// 6. startToolBreakdownRepair: the one-time repair of per-tool durations, fired
//    from the three open paths once recovery has run. Every case uses its own
//    project ids and counts only the repair calls made for that project's
//    sessions directory, because the in-flight set is module-level and a
//    neighbouring case's run must not be able to skip or inflate this one.
// ---------------------------------------------------------------------------

describe('startToolBreakdownRepair (the one-time tool breakdown duration repair)', () => {
  const COLD_OPEN_RECOVERY = [
    'cleanupStaleResourcesAsync',
    'resumeSuspendedSessions',
    'autoSpawnTasks',
  ];
  const databases = new Map<string, object>();

  /** A distinct database object per project id, so a repair handed the wrong project's database shows. */
  function databaseFor(projectId: string): object {
    let database = databases.get(projectId);
    if (!database) {
      database = { databaseOf: projectId };
      databases.set(projectId, database);
    }
    return database;
  }

  function makeRepairProject(name: string): Project {
    return makeProject({ id: `repair-${name}`, name: `Repair ${name}`, path: path.join(PROJECT_PATH, `repair-${name}`) });
  }

  function sessionsDirOf(project: Project): string {
    return path.join(project.path, '.kangentic', 'sessions');
  }

  function repairCallsFor(project: Project) {
    return vi.mocked(repairToolBreakdownDurations).mock.calls.filter((callArguments) => callArguments[1] === sessionsDirOf(project));
  }

  function resumeCallsFor(project: Project) {
    return vi.mocked(resumeSuspendedSessions).mock.calls.filter((callArguments) => callArguments[0] === project.id);
  }

  function recoveryBeforeRepairOf(project: Project): string[] | undefined {
    return state.repairSnapshots.find((snapshot) => snapshot.sessionsDir === sessionsDirOf(project))?.callOrder;
  }

  async function registerAndOpen(context: MockContext, project: Project): Promise<void> {
    context.projectRepo.getById.mockReturnValue(project);
    state.existingPaths.add(project.path);
    registerProjectHandlers(asIpcContext(context));
    const handler = capturedHandlers.get(IPC.PROJECT_OPEN);
    if (!handler) throw new Error('PROJECT_OPEN handler was not registered');
    await handler(null, project.id);
  }

  function expectStartedOnceFor(project: Project): void {
    const calls = repairCallsFor(project);
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toBe(databaseFor(project.id));
    expect(calls[0][1]).toBe(path.join(project.path, '.kangentic', 'sessions'));
    // The replay it is handed runs in the retrieval worker, with no time limit
    // on a project's whole history.
    expect(vi.mocked(retrievalClient.call)).toHaveBeenCalledWith(
      'sessions.replayToolBreakdowns',
      { sessionsDir: sessionsDirOf(project), sessionIds: ['record-1'] },
      { timeoutMs: null },
    );
  }

  beforeEach(() => {
    databases.clear();
    vi.mocked(getProjectDb).mockImplementation(((projectId: string) => databaseFor(projectId)) as never);
  });

  afterEach(() => {
    // The top-level beforeEach clears call history, not a custom implementation.
    vi.mocked(getProjectDb).mockImplementation((() => ({})) as never);
    state.repairGate?.resolve();
    state.repairGate = null;
  });

  it('openProjectByPath: a cold open starts it after prune, cleanup, resume and auto-spawn', async () => {
    const context = createMockContext();
    const project = makeRepairProject('open-by-path');
    context.projectRepo.list.mockReturnValue([project]);
    state.existingPaths.add(project.path);

    await openProjectByPath(asIpcContext(context), project.path);
    await vi.waitFor(() => {
      expect(repairCallsFor(project)).toHaveLength(1);
    }, { timeout: 2000 });

    expectStartedOnceFor(project);
    expect(recoveryBeforeRepairOf(project)).toEqual(COLD_OPEN_RECOVERY);
  });

  it('the PROJECT_OPEN handler: a cold open starts it after prune, cleanup, resume and auto-spawn', async () => {
    const context = createMockContext();
    const project = makeRepairProject('open-handler');

    await registerAndOpen(context, project);
    await vi.waitFor(() => {
      expect(repairCallsFor(project)).toHaveLength(1);
    }, { timeout: 2000 });

    expectStartedOnceFor(project);
    expect(recoveryBeforeRepairOf(project)).toEqual(COLD_OPEN_RECOVERY);
  });

  it('activateAllProjects: starts it for each other project with its own database and directory, and not for the current one', async () => {
    const context = createMockContext();
    const current = makeRepairProject('activate-current');
    const otherA = makeRepairProject('activate-a');
    const otherB = makeRepairProject('activate-b');
    context.currentProjectId = current.id;
    context.projectRepo.list.mockReturnValue([current, otherA, otherB]);
    for (const project of [current, otherA, otherB]) state.existingPaths.add(project.path);

    await activateAllProjects(asIpcContext(context));

    expect(repairCallsFor(current)).toHaveLength(0);
    expectStartedOnceFor(otherA);
    expectStartedOnceFor(otherB);
    // Each started after its own recovery chain had reached auto-spawn.
    expect(recoveryBeforeRepairOf(otherA)).toContain('autoSpawnTasks');
    expect(recoveryBeforeRepairOf(otherB)).toContain('autoSpawnTasks');
  });

  it('a warm reopen starts nothing: the repair belongs to a cold open', async () => {
    const context = createMockContext();
    const warmByHandler = makeRepairProject('warm-handler');
    const warmByPath = makeRepairProject('warm-path');
    context.recoveredProjects.add(warmByHandler.id);
    context.recoveredProjects.add(warmByPath.id);
    context.projectRepo.list.mockReturnValue([warmByPath]);
    state.existingPaths.add(warmByPath.path);

    await registerAndOpen(context, warmByHandler);
    await openProjectByPath(asIpcContext(context), warmByPath.path);
    // A call that must not happen cannot be polled for: two full rounds of the
    // event loop are the budget for any latent start to land.
    await flushSetImmediate();
    await flushSetImmediate();

    // Warm means recovery itself did not run for either project.
    expect(resumeCallsFor(warmByHandler)).toHaveLength(0);
    expect(resumeCallsFor(warmByPath)).toHaveLength(0);
    expect(repairCallsFor(warmByHandler)).toHaveLength(0);
    expect(repairCallsFor(warmByPath)).toHaveLength(0);
  });

  it('two overlapping starts for one project run one repair, leave other projects alone, and start again once the run settles', async () => {
    const context = createMockContext();
    const project = makeRepairProject('overlap');
    const otherProject = makeRepairProject('overlap-other');
    context.projectRepo.list.mockReturnValue([project, otherProject]);
    state.existingPaths.add(project.path);
    state.existingPaths.add(otherProject.path);

    // The first start comes from a cold open, and its run is held in flight.
    state.repairGate = createDeferred();
    await openProjectByPath(asIpcContext(context), project.path);
    await vi.waitFor(() => {
      expect(repairCallsFor(project)).toHaveLength(1);
    }, { timeout: 2000 });

    // A second open path for the same project fires meanwhile. activateAllProjects
    // does not skip a project that is already recovered, and the project it
    // opened is no longer the current one. The other project is a control
    // that the guard is per project and not global.
    context.currentProjectId = 'a-different-project';
    await activateAllProjects(asIpcContext(context));

    // Both open paths ran their recovery for the project; only one repair started.
    expect(resumeCallsFor(project)).toHaveLength(2);
    expect(repairCallsFor(project)).toHaveLength(1);
    expect(repairCallsFor(otherProject)).toHaveLength(1);

    // The run settles; the in-flight mark goes with it.
    state.repairGate.resolve();
    state.repairGate = null;
    await flushSetImmediate();

    await activateAllProjects(asIpcContext(context));
    expect(repairCallsFor(project)).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// A host's link comes up after the project's cold open already ran
// ---------------------------------------------------------------------------

describe('recovering a host\'s projects once its link connects', () => {
  const remoteOnLab = makeProject({ id: 'project-lab', name: 'Lab app', remote: { hostId: 'host-lab', path: '/home/dev/app' } });
  const remoteOnOtherHost = makeProject({ id: 'project-other', name: 'Other app', remote: { hostId: 'host-other', path: '/home/dev/other' } });
  const localProject = makeProject({ id: 'project-local', name: 'Local app' });
  const notYetOpened = makeProject({ id: 'project-late', name: 'Late app', remote: { hostId: 'host-lab', path: '/home/dev/late' } });

  function contextWithOpened(...openedIds: string[]): MockContext {
    const context = createMockContext();
    context.projectRepo.list.mockReturnValue([remoteOnLab, remoteOnOtherHost, localProject, notYetOpened]);
    for (const id of openedIds) context.recoveredProjects.add(id);
    return context;
  }

  it('resumes the paused tasks, takes back the Command Terminals and starts the ones with no agent, for the host\'s opened projects only', async () => {
    const context = contextWithOpened('project-lab', 'project-other', 'project-local');

    await recoverRemoteProjectsOnHost(asIpcContext(context), 'host-lab');

    // One resume and one spawn pass, for the one project on that host that had already opened.
    expect(state.callOrder).toEqual(['resumeSuspendedSessions', 'autoSpawnTasks']);
    expect(vi.mocked(resumeSuspendedSessions).mock.calls.map((call) => call[0])).toEqual(['project-lab']);
    expect(vi.mocked(autoSpawnTasks).mock.calls.map((call) => call[0])).toEqual(['project-lab']);
    // A host that connects after the cold open is the first chance to take its terminals back.
    expect(vi.mocked(recoverRemoteCommandTerminals).mock.calls.map((call) => call[1].id)).toEqual(['project-lab']);
  });

  it('runs no sweep: the cold open did that, and only the resume is owed once the link is up', async () => {
    await recoverRemoteProjectsOnHost(asIpcContext(contextWithOpened('project-lab')), 'host-lab');

    expect(cleanupStaleResourcesAsync).not.toHaveBeenCalled();
    expect(sweepSpareWorktreesAtOpen).not.toHaveBeenCalled();
  });

  it('leaves a project that has not opened yet to its own cold open, which will find the link up', async () => {
    await recoverRemoteProjectsOnHost(asIpcContext(contextWithOpened()), 'host-lab');

    expect(state.callOrder).toEqual([]);
  });

  it('starts nothing in a folder this database does not own', async () => {
    state.standing = { kind: 'foreign', ownerDatabase: '/data/other/projects/project.db' };

    await recoverRemoteProjectsOnHost(asIpcContext(contextWithOpened('project-lab')), 'host-lab');

    expect(state.callOrder).toEqual([]);
  });

  describe('a Command Terminal take-back a link drop interrupted', () => {
    function contextWithTerminalsOnLab(...openedIds: string[]): IpcContext {
      const context = contextWithOpened(...openedIds);
      (context.projectRepo as unknown as { listOnHost: () => Project[] }).listOnHost = () => [remoteOnLab, notYetOpened];
      return asIpcContext(context);
    }

    beforeEach(() => {
      vi.mocked(listRemoteCommandTerminals).mockImplementation(() => [{ sessionId: 'waiting-terminal', hostId: 'host-lab' }] as ReturnType<typeof listRemoteCommandTerminals>);
    });

    afterEach(() => {
      vi.mocked(listRemoteCommandTerminals).mockImplementation(() => []);
    });

    it('is tried again for an opened project, and left to the cold open for one not opened yet', async () => {
      await recoverRemoteCommandTerminalsOnHost(contextWithTerminalsOnLab('project-lab'), 'host-lab');

      expect(vi.mocked(recoverRemoteCommandTerminals).mock.calls.map((call) => call[1].id)).toEqual(['project-lab']);
      // Task agents rode out the drop, so only the terminals are owed.
      expect(state.callOrder).toEqual([]);
    });

    it('takes nothing back in a folder this database does not own', async () => {
      state.standing = { kind: 'foreign', ownerDatabase: '/data/other/projects/project.db' };

      await recoverRemoteCommandTerminalsOnHost(contextWithTerminalsOnLab('project-lab'), 'host-lab');

      expect(recoverRemoteCommandTerminals).not.toHaveBeenCalled();
    });
  });

  describe('a removed host added back', () => {
    const onHost = [remoteOnLab, notYetOpened];

    function contextAddedBack(linkState: 'connecting' | 'connected', endLeftovers = vi.fn(async () => 0)) {
      const context = createMockContext();
      context.projectRepo.list.mockReturnValue(onHost);
      (context.projectRepo as unknown as { listOnHost: () => Project[] }).listOnHost = () => onHost;
      for (const project of onHost) state.existingPaths.add(project.path);
      const asContext = asIpcContext(context);
      const hostRow = { id: 'host-lab', reveal_pending: true };
      (asContext as unknown as { remoteHosting: unknown }).remoteHosting = {
        status: { get: () => ({ state: linkState }) },
        hosts: {
          getById: (id: string) => (id === hostRow.id ? hostRow : undefined),
          clearRevealPending: () => { hostRow.reveal_pending = false; },
        },
        hostService: { endSessionsLeftRunning: endLeftovers },
        expectFirstConnect: vi.fn(),
        considerProgramUpdate: vi.fn(),
      };
      return { context, asContext, endLeftovers, hostRow };
    }

    it('survives a restart: startup leaves those projects for the first connection, so nothing resumes beside a leftover agent', async () => {
      const endLeftovers = vi.fn(async () => 1);
      const { asContext, hostRow } = contextAddedBack('connecting', endLeftovers);

      // A new run: nothing in memory says this host came back, only its row does.
      await activateAllProjects(asContext);
      expect(resumeSuspendedSessions).not.toHaveBeenCalled();

      await recoverRemoteProjectsOnHost(asContext, 'host-lab');

      expect(endLeftovers).toHaveBeenCalledTimes(1);
      expect(vi.mocked(resumeSuspendedSessions).mock.calls.map((call) => call[0]).sort()).toEqual(['project-lab', 'project-late']);
      expect(hostRow.reveal_pending).toBe(false);
    });

    it('starts a project on another host as usual while one host waits', async () => {
      const { context, asContext } = contextAddedBack('connecting');
      context.projectRepo.list.mockReturnValue([...onHost, remoteOnOtherHost]);
      state.existingPaths.add(remoteOnOtherHost.path);

      await activateAllProjects(asContext);

      expect(vi.mocked(resumeSuspendedSessions).mock.calls.map((call) => call[0])).toEqual(['project-other']);
    });

    it('waits for the link when it is not up yet, and starts every project on its first connection', async () => {
      const { asContext, endLeftovers } = contextAddedBack('connecting');

      await revealHostProjects(asContext, 'host-lab');
      expect(endLeftovers).not.toHaveBeenCalled();
      expect(state.callOrder).toEqual([]);

      await recoverRemoteProjectsOnHost(asContext, 'host-lab');

      expect(endLeftovers).toHaveBeenCalledWith('host-lab', new Set(['project-lab', 'project-late']));
      expect(vi.mocked(resumeSuspendedSessions).mock.calls.map((call) => call[0]).sort()).toEqual(['project-lab', 'project-late']);
    });

    it('starts once when the first-connect hook and the add both get there', async () => {
      const { asContext } = contextAddedBack('connected');

      await recoverRemoteProjectsOnHost(asContext, 'host-lab');
      await revealHostProjects(asContext, 'host-lab');

      expect(vi.mocked(resumeSuspendedSessions).mock.calls.map((call) => call[0]).sort()).toEqual(['project-lab', 'project-late']);
    });

    it('ends what the host still runs before any agent resumes, so one conversation never has two', async () => {
      const order: string[] = [];
      const endLeftovers = vi.fn(async () => { order.push('leftovers'); return 1; });
      vi.mocked(resumeSuspendedSessions).mockImplementation(async () => { order.push('resume'); });
      const { asContext } = contextAddedBack('connected', endLeftovers);

      await revealHostProjects(asContext, 'host-lab');

      expect(order[0]).toBe('leftovers');
      expect(order).toContain('resume');
    });

    it('resumes nothing when that cannot be proved, and tries again on the next connection', async () => {
      const endLeftovers = vi.fn(async (): Promise<number> => { throw new Error('the link dropped'); });
      const { asContext } = contextAddedBack('connected', endLeftovers);
      const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      await revealHostProjects(asContext, 'host-lab');

      expect(resumeSuspendedSessions).not.toHaveBeenCalled();
      expect((asContext as unknown as { remoteHosting: { expectFirstConnect: unknown } }).remoteHosting.expectFirstConnect).toHaveBeenCalledWith('host-lab');

      endLeftovers.mockResolvedValueOnce(0);
      await recoverRemoteProjectsOnHost(asContext, 'host-lab');
      expect(resumeSuspendedSessions).toHaveBeenCalled();
      warned.mockRestore();
    });
  });

  describe('agents on the host that nothing owns (#913)', () => {
    const onHost = [remoteOnLab, notYetOpened];

    function contextConnected(endLeftovers: ReturnType<typeof vi.fn>) {
      const context = contextWithOpened('project-lab');
      (context.projectRepo as unknown as { listOnHost: () => Project[] }).listOnHost = () => onHost;
      const asContext = asIpcContext(context);
      (asContext as unknown as { remoteHosting: unknown }).remoteHosting = {
        status: { get: () => ({ state: 'connected' }) },
        hosts: { getById: () => undefined },
        hostService: { endSessionsLeftRunning: endLeftovers },
        expectFirstConnect: vi.fn(),
        considerProgramUpdate: vi.fn(),
      };
      return asContext;
    }

    afterEach(() => {
      delete (SessionRepository.prototype as unknown as { getRunningRemote?: unknown }).getRunningRemote;
    });

    it('is ended once recovery has run, keeping an agent a record still names as running', async () => {
      const order: string[] = [];
      vi.mocked(resumeSuspendedSessions).mockImplementation(async () => { order.push('resume'); });
      const endLeftovers = vi.fn(async () => { order.push('sweep'); return 2; });
      (SessionRepository.prototype as unknown as { getRunningRemote: () => Array<{ id: string }> }).getRunningRemote = () => [{ id: 'waiting-record' }];

      await recoverRemoteProjectsOnHost(contextConnected(endLeftovers), 'host-lab');

      expect(endLeftovers).toHaveBeenCalledWith('host-lab', new Set(['project-lab', 'project-late']), { keepSessionIds: new Set(['waiting-record']) });
      expect(order).toEqual(['resume', 'sweep']);
    });

    it('keeps a Command Terminal that is still waiting to be taken back', async () => {
      const endLeftovers = vi.fn(async () => 0);
      (SessionRepository.prototype as unknown as { getRunningRemote: () => never[] }).getRunningRemote = () => [];
      // A terminal has no session record, only its ownership row, and the host hangs up whatever is not named here.
      vi.mocked(listRemoteCommandTerminals).mockImplementation((projectId) => (projectId === 'project-lab'
        ? [{ sessionId: 'waiting-terminal', hostId: 'host-lab' }] as ReturnType<typeof listRemoteCommandTerminals>
        : []));
      try {
        await recoverRemoteProjectsOnHost(contextConnected(endLeftovers), 'host-lab');

        expect(endLeftovers).toHaveBeenCalledWith('host-lab', new Set(['project-lab', 'project-late']), { keepSessionIds: new Set(['waiting-terminal']) });
      } finally {
        vi.mocked(listRemoteCommandTerminals).mockImplementation(() => []);
      }
    });

    it('is left alone, and recovery does not fail, when the host cannot say what it runs', async () => {
      const endLeftovers = vi.fn(async (): Promise<number> => { throw new Error('the link dropped'); });
      (SessionRepository.prototype as unknown as { getRunningRemote: () => never[] }).getRunningRemote = () => [];
      const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      await expect(recoverRemoteProjectsOnHost(contextConnected(endLeftovers), 'host-lab')).resolves.toBeUndefined();

      expect(vi.mocked(resumeSuspendedSessions)).toHaveBeenCalled();
      warned.mockRestore();
    });
  });

  describe('a cold open asks the host program update to look again', () => {
    let linkState: 'connected' | 'connecting';

    afterEach(() => {
      delete (SessionRepository.prototype as unknown as { getRunningRemote?: unknown }).getRunningRemote;
    });

    function coldOpenContext(projects: Project[], endLeftovers: ReturnType<typeof vi.fn>) {
      const context = createMockContext();
      context.projectRepo.list.mockReturnValue(projects);
      (context.projectRepo as unknown as { listOnHost: () => Project[] }).listOnHost = () => projects.filter((project) => project.remote);
      for (const project of projects) state.existingPaths.add(project.path);
      (SessionRepository.prototype as unknown as { getRunningRemote: () => never[] }).getRunningRemote = () => [];
      const considerProgramUpdate = vi.fn();
      const asContext = asIpcContext(context);
      (asContext as unknown as { remoteHosting: unknown }).remoteHosting = {
        status: { get: () => ({ state: linkState }) },
        hosts: { getById: () => undefined },
        hostService: { endSessionsLeftRunning: endLeftovers },
        expectFirstConnect: vi.fn(),
        considerProgramUpdate,
      };
      return { asContext, considerProgramUpdate };
    }

    it('looks once for a connected host, and only after the unowned agents are ended', async () => {
      linkState = 'connected';
      const sweepGate = createDeferred();
      const endLeftovers = vi.fn(async () => { await sweepGate.promise; return 0; });
      const { asContext, considerProgramUpdate } = coldOpenContext([remoteOnLab], endLeftovers);

      await activateAllProjects(asContext);
      await vi.waitFor(() => { expect(endLeftovers).toHaveBeenCalledTimes(1); }, { timeout: 2000 });
      // The sweep is still in flight: the update must not look beside an agent it would hold.
      expect(considerProgramUpdate).not.toHaveBeenCalled();

      sweepGate.resolve();
      await vi.waitFor(() => { expect(considerProgramUpdate).toHaveBeenCalledTimes(1); }, { timeout: 2000 });
      expect(considerProgramUpdate).toHaveBeenCalledWith('host-lab');
    });

    it('does not look when the link is no longer connected once the sweep has answered', async () => {
      linkState = 'connected';
      const endLeftovers = vi.fn(async () => { linkState = 'connecting'; return 0; });
      const { asContext, considerProgramUpdate } = coldOpenContext([remoteOnLab], endLeftovers);

      await activateAllProjects(asContext);
      await vi.waitFor(() => { expect(endLeftovers).toHaveBeenCalledTimes(1); }, { timeout: 2000 });
      // intentional fixed wait: no way to poll for non-occurrence, so give the sweep's continuation a budget
      await flushSetImmediate();
      await flushSetImmediate();

      expect(considerProgramUpdate).not.toHaveBeenCalled();
    });

    it('does not look for a local project', async () => {
      linkState = 'connected';
      const endLeftovers = vi.fn(async () => 0);
      const { asContext, considerProgramUpdate } = coldOpenContext([localProject], endLeftovers);

      await activateAllProjects(asContext);
      await flushSetImmediate();
      await flushSetImmediate();

      expect(vi.mocked(resumeSuspendedSessions)).toHaveBeenCalled();
      expect(endLeftovers).not.toHaveBeenCalled();
      expect(considerProgramUpdate).not.toHaveBeenCalled();
    });
  });

  it('goes on to the next project when one project\'s recovery throws', async () => {
    const context = contextWithOpened('project-lab', 'project-late');
    state.resumeError = new Error('the host dropped again');
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(recoverRemoteProjectsOnHost(asIpcContext(context), 'host-lab')).resolves.toBeUndefined();

    expect(vi.mocked(resumeSuspendedSessions).mock.calls.map((call) => call[0])).toEqual(['project-lab', 'project-late']);
    logged.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// An open whose last-opened write fails
// ---------------------------------------------------------------------------

describe('an open whose last-opened write throws', () => {
  async function openThroughHandler(context: MockContext, project: Project): Promise<unknown> {
    context.projectRepo.getById.mockReturnValue(project);
    registerProjectHandlers(asIpcContext(context));
    const handler = capturedHandlers.get(IPC.PROJECT_OPEN);
    if (!handler) throw new Error('PROJECT_OPEN handler was not registered');
    return handler(null, project.id);
  }

  async function openByPath(context: MockContext, project: Project): Promise<unknown> {
    context.projectRepo.list.mockReturnValue([project]);
    return openProjectByPath(asIpcContext(context), project.path);
  }

  // Red-green: set currentProjectId and currentProjectPath before updateLastOpened in
  // projects.ts and both cases go red, because they then name project B.
  it.each([
    ['PROJECT_OPEN', openThroughHandler],
    ['openProjectByPath', openByPath],
  ])('%s keeps the current project and attaches nothing', async (_label, open) => {
    const projectA = makeProject({ id: 'project-A', path: path.join(PROJECT_PATH, 'a') });
    const projectB = makeProject({ id: 'project-B', path: path.join(PROJECT_PATH, 'b') });
    const context = createMockContext({ currentProjectId: projectA.id, currentProjectPath: projectA.path });
    state.existingPaths.add(projectB.path);
    const failure = new Error('database is locked');
    context.projectRepo.updateLastOpened.mockImplementationOnce(() => { throw failure; });

    await expect(open(context, projectB)).rejects.toBe(failure);

    expect(context.projectRepo.updateLastOpened).toHaveBeenCalledWith(projectB.id);
    expect(context.currentProjectId).toBe(projectA.id);
    expect(context.currentProjectPath).toBe(projectA.path);
    expect(context.boardConfigManager.attach).not.toHaveBeenCalled();
  });
});
