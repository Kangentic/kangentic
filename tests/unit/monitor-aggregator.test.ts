/**
 * Unit tests for `buildMonitorSnapshot` in
 * src/main/monitor/monitor-aggregator.ts (the cross-project Agent Monitor
 * aggregator).
 *
 * Pattern mirrors task-archive-handler.test.ts: the modules
 * monitor-aggregator.ts imports at runtime (db/database, the session
 * repository, and the getProjectRepos helper) are replaced with lightweight
 * fakes so the only real code under test is monitor-aggregator.ts itself -
 * no Electron, no real SQLite, no filesystem.
 *
 * Covers:
 *   - a project whose DB cannot be resolved is excluded (not thrown), and
 *     resolveProject's failure is cached: a broken project is resolved
 *     exactly once even when several of its sessions are listed
 *   - a Command Terminal (transient) session produces a row and SKIPS the
 *     task lookup entirely; the row's non-nullable fields are populated with
 *     the exact synthetic values the source assigns for a taskless session
 *   - a non-transient session whose task row is gone (deleted while the
 *     session lives) is dropped, not defaulted
 *   - the recently-finished window: an exited session older than
 *     RECENTLY_FINISHED_WINDOW_MS is dropped, one inside the window
 *     survives, and an exited session with a NULL exitedAt is kept
 *     (undateable, so it is not silently hidden)
 *   - the recently-finished cap: exited rows beyond RECENTLY_FINISHED_CAP are
 *     trimmed oldest-first, every live (non-exited) row survives regardless
 *     of count, and a null-exitedAt exited row sorts as newest so it is not
 *     the one culled
 *   - generatedAt is a UTC ISO 8601 timestamp captured at call time
 *   - the board card's facts: automations held, the workflow (read from its
 *     home project, once per workflow, and a failed read costs only the
 *     workflow), the step track, whether the model has reported, and whether a
 *     browser is running
 *
 * The two reads outside the registry and the repos (`MonitorSnapshotSources`)
 * are passed in, so they are fakes here rather than module mocks.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type {
  ActivityReason,
  ActivityState,
  MonitorRowWorkflow,
  MonitorSessionRow,
  Project,
  SessionEvent,
  SessionStatus,
  SessionUsage,
  SwimlaneRole,
  Task,
} from '../../src/shared/types';
import { EventType } from '../../src/shared/types';
import { commandTerminalBrowserOwner } from '../../src/shared/browser/browser-owner';
import type { ManagedSessionSummary } from '../../src/main/pty/session-registry';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import type { MonitorSnapshotSources } from '../../src/main/monitor/monitor-snapshot-sources';
import type { StepColumn } from '../../src/shared/workflows/workflow-route';

// ---------------------------------------------------------------------------
// Hoisted mocks
//
// monitor-aggregator.ts's only runtime imports are getProjectDb,
// SessionRepository, and getProjectRepos - everything else it touches
// (IpcContext, MonitorSessionRow, ...) is a type-only import. Mocking these
// three modules is therefore sufficient; getProjectRepos's own real
// transitive imports (task-repository, swimlane-repository, ...) never load
// because the whole module is replaced.
//
// Variables referenced inside a vi.mock factory must be named with a
// leading "mock" - Vitest's hoisting transform only special-cases that
// prefix when it moves vi.mock calls above the file's other top-level code.
// ---------------------------------------------------------------------------

const mockGetProjectDb = vi.fn();
vi.mock('../../src/main/db/database', () => ({
  getProjectDb: (...args: unknown[]) => mockGetProjectDb(...args),
}));

interface FakeSessionRecord {
  exited_at: string | null;
  applied_model: string | null;
  applied_effort: string | null;
  permission_mode: string | null;
}

const mockSessionRecordsByKey = new Map<string, FakeSessionRecord>();

vi.mock('../../src/main/db/repositories/session-repository', () => ({
  SessionRepository: class {
    private readonly projectId: string;
    constructor(db: { projectId: string }) {
      this.projectId = db.projectId;
    }
    findByAnyId(sessionId: string): FakeSessionRecord | undefined {
      return mockSessionRecordsByKey.get(`${this.projectId}:${sessionId}`);
    }
  },
}));

const mockGetProjectRepos = vi.fn();
vi.mock('../../src/main/ipc/helpers/project-repos', () => ({
  getProjectRepos: (...args: unknown[]) => mockGetProjectRepos(...args),
}));

// ---------------------------------------------------------------------------
// Import under test (after all mocks are registered)
// ---------------------------------------------------------------------------

import {
  buildMonitorSnapshot,
  MONITOR_ROW_DESCRIPTION_MAX_CHARS,
  RECENTLY_FINISHED_CAP,
  RECENTLY_FINISHED_WINDOW_MS,
} from '../../src/main/monitor/monitor-aggregator';

// ---------------------------------------------------------------------------
// Fixture registries (populated per test, read by the mocked implementations
// above) and the FakeProjectRepos shape getProjectRepos resolves to.
// ---------------------------------------------------------------------------

interface FakeProjectRepos {
  tasks: { getById: (id: string) => Task | undefined };
  /** The fields the row reads: the column name, and the step track's columns. */
  swimlanes: { listAll: () => StepColumn[] };
  actions: object;
  attachments: object;
}

const projectRowsById = new Map<string, Project>();
const projectReposById = new Map<string, FakeProjectRepos>();

mockGetProjectDb.mockImplementation((projectId: string) => ({ projectId }));
mockGetProjectRepos.mockImplementation((_context: unknown, projectId: string) => {
  const repos = projectReposById.get(projectId);
  if (!repos) {
    // Mirrors the real failure mode this simulates: the project row exists
    // but its DB cannot be opened (moved on disk, corrupt).
    throw new Error(`[test] simulated DB-open failure for project ${projectId}`);
  }
  return repos;
});

// ---------------------------------------------------------------------------
// Builders
// ---------------------------------------------------------------------------

function makeProject(id: string): Project {
  return {
    id,
    name: `Project ${id}`,
    path: `/mock/projects/${id}`,
    github_url: null,
    default_agent: 'claude',
    default_model: null,
    default_effort: null,
    group_id: null,
    position: 0,
    last_opened: '2026-01-01T00:00:00.000Z',
    created_at: '2026-01-01T00:00:00.000Z',
  };
}

function makeTask(id: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    display_id: 1,
    title: `Task ${id}`,
    description: '',
    swimlane_id: 'swimlane-todo',
    position: 0,
    agent: null,
    session_id: null,
    worktree_path: null,
    branch_name: null,
    pr_number: null,
    pr_url: null,
    pr_state: null,
    pr_merge_readiness: null,
    head_sha: null,
    external_id: null,
    external_source: null,
    external_url: null,
    base_branch: null,
    use_worktree: null,
    labels: [],
    priority: 0,
    model_override: null,
    effort_override: null,
    agent_override: null,
    permission_mode: null,
    auto_command: null,
    profile_id: null,
    run_mode: 'column_settings',
    attachment_count: 0,
    detail_view_state: null,
    archived_at: null,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeManagedSummary(overrides: {
  id: string;
  projectId: string;
  taskId: string;
  status?: SessionStatus;
  startedAt?: string;
  exitCode?: number | null;
  agentName?: string | null;
  isolatedSwimlaneId?: string | null;
  transient?: boolean;
  commandTerminalSlot?: string | null;
  commandTerminalBranch?: string | null;
  commandTerminalLabel?: string | null;
  startBlockedReason?: ManagedSessionSummary['startBlockedReason'];
  suspendedBy?: ManagedSessionSummary['suspendedBy'];
  startSlow?: boolean;
  shellFor?: ManagedSessionSummary['shellFor'];
  designAgentFor?: string | null;
}): ManagedSessionSummary {
  return {
    ...(overrides.designAgentFor !== undefined ? { designAgentFor: overrides.designAgentFor } : {}),
    startBlockedReason: overrides.startBlockedReason ?? null,
    suspendedBy: overrides.suspendedBy ?? null,
    startSlow: overrides.startSlow,
    shellFor: overrides.shellFor ?? null,
    id: overrides.id,
    projectId: overrides.projectId,
    taskId: overrides.taskId,
    status: overrides.status ?? 'running',
    startedAt: overrides.startedAt ?? '2026-01-01T00:00:00.000Z',
    exitCode: overrides.exitCode ?? null,
    agentName: overrides.agentName ?? 'claude',
    isolatedSwimlaneId: overrides.isolatedSwimlaneId ?? null,
    transient: overrides.transient ?? false,
    commandTerminalSlot: overrides.commandTerminalSlot ?? null,
    commandTerminalBranch: overrides.commandTerminalBranch ?? null,
    commandTerminalLabel: overrides.commandTerminalLabel ?? null,
  };
}

function makeColumn(id: string, name: string, position: number, role: SwimlaneRole | null = null): StepColumn {
  return { id, name, position, role, color: '#3b82f6', icon: null, is_archived: false, is_ghost: false };
}

/** A stock board: To Do, three working columns, and Done. */
const STOCK_BOARD: StepColumn[] = [
  makeColumn('swimlane-todo', 'To Do', 0, 'todo'),
  makeColumn('swimlane-planning', 'Planning', 1),
  makeColumn('swimlane-executing', 'Executing', 2),
  makeColumn('swimlane-review', 'Code Review', 3),
  makeColumn('swimlane-done', 'Done', 4, 'done'),
];

/**
 * The two reads the aggregator takes as an argument. No browser running and no
 * workflow by default; a test passes the ones it exercises.
 */
function makeSources(options: {
  browserTaskIds?: string[];
  workflows?: Record<string, MonitorRowWorkflow | null>;
  readWorkflow?: MonitorSnapshotSources['readWorkflow'];
} = {}): MonitorSnapshotSources & { readWorkflow: ReturnType<typeof vi.fn> } {
  const workflows = options.workflows ?? {};
  return {
    browserTaskIds: () => new Set(options.browserTaskIds ?? []),
    readWorkflow: vi.fn(options.readWorkflow ?? ((homeProjectId: string, workflowId: string) => workflows[`${homeProjectId}:${workflowId}`] ?? null)),
  };
}

/** Registers a project row AND its repos, i.e. a project whose DB opens fine. */
function registerHealthyProject(
  projectId: string,
  options: { tasksById?: Map<string, Task>; swimlanes?: StepColumn[] } = {},
): { tasksGetById: ReturnType<typeof vi.fn>; swimlanesList: ReturnType<typeof vi.fn> } {
  const tasksById = options.tasksById ?? new Map<string, Task>();
  const swimlanes = options.swimlanes ?? [];
  const tasksGetById = vi.fn((id: string) => tasksById.get(id));
  const swimlanesList = vi.fn(() => swimlanes);

  projectRowsById.set(projectId, makeProject(projectId));
  projectReposById.set(projectId, {
    tasks: { getById: tasksGetById },
    swimlanes: { listAll: swimlanesList },
    actions: {},
    attachments: {},
  });

  return { tasksGetById, swimlanesList };
}

/** Registers only the project ROW - its repos are deliberately absent, so
 *  getProjectRepos (mocked above) throws for it, simulating a corrupt/moved DB. */
function registerBrokenProject(projectId: string): void {
  projectRowsById.set(projectId, makeProject(projectId));
}

function registerSessionRecord(projectId: string, sessionId: string, record: FakeSessionRecord): void {
  mockSessionRecordsByKey.set(`${projectId}:${sessionId}`, record);
}

function makeContext(
  summaries: ManagedSessionSummary[],
  eventsBySessionId: Record<string, SessionEvent[]> = {},
  usageBySessionId: Record<string, SessionUsage> = {},
): IpcContext {
  return {
    projectRepo: {
      getById: vi.fn((id: string) => projectRowsById.get(id)),
    },
    sessionManager: {
      listManagedSummaries: vi.fn(() => summaries),
      getActivityCache: vi.fn((): Record<string, ActivityState> => ({})),
      getActivityReasonsCache: vi.fn((): Record<string, ActivityReason> => ({})),
      getEventsCache: vi.fn((): Record<string, SessionEvent[]> => eventsBySessionId),
      getUsageCache: vi.fn((): Record<string, SessionUsage> => usageBySessionId),
      // The peek is read per session while building a row. Stubbed empty here;
      // the extraction rule itself is covered against captured real grids in
      // tests/unit/output-peek.test.ts. Without this the aggregator's per-session
      // guard swallows a TypeError and silently drops EVERY row, which is what
      // the row-count assertions throughout this file would then report.
      getOutputPeek: vi.fn((): string[] => []),
    },
  } as unknown as IpcContext;
}

/**
 * A SessionEvent carrying every optional field the real type declares
 * (tool, toolId, costUsd, inputTokens, outputTokens) alongside the two
 * `lastEventOf` is supposed to keep (type, detail). Used to prove the
 * aggregator actually PROJECTS the event down rather than passing the raw
 * object through - a fixture with only { type, detail } would make that
 * assertion vacuous.
 */
function makeFullSessionEvent(overrides: Partial<SessionEvent> & Pick<SessionEvent, 'type'>): SessionEvent {
  return {
    ts: 1700000000000,
    tool: 'Read',
    toolId: 'tool-call-1',
    costUsd: 0.0042,
    inputTokens: 512,
    outputTokens: 128,
    ...overrides,
  };
}

/** A SessionUsage fixture with every required field, so a test only has to
 *  override what it is exercising (usually contextWindow and/or model). */
function makeSessionUsage(overrides: {
  contextWindow?: Partial<SessionUsage['contextWindow']>;
  model?: Partial<SessionUsage['model']>;
} = {}): SessionUsage {
  return {
    contextWindow: {
      usedPercentage: 0,
      usedTokens: 0,
      cacheTokens: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      contextWindowSize: 0,
      ...overrides.contextWindow,
    },
    cost: { totalCostUsd: 0, totalDurationMs: 0 },
    model: { id: '', displayName: '', ...overrides.model },
  };
}

/** Every field MonitorSessionRow declares as non-nullable must never come out
 *  `undefined` - `null` is a legitimate value for the nullable fields, but a
 *  bare `undefined` on ANY field means a lookup fell through with no default. */
function expectNoUndefinedFields(row: MonitorSessionRow): void {
  for (const [fieldName, value] of Object.entries(row)) {
    expect(value, `field "${fieldName}" must not be undefined`).not.toBeUndefined();
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('buildMonitorSnapshot', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    projectRowsById.clear();
    projectReposById.clear();
    mockSessionRecordsByKey.clear();
    mockGetProjectDb.mockImplementation((projectId: string) => ({ projectId }));
    mockGetProjectRepos.mockImplementation((_context: unknown, projectId: string) => {
      const repos = projectReposById.get(projectId);
      if (!repos) {
        throw new Error(`[test] simulated DB-open failure for project ${projectId}`);
      }
      return repos;
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('excludes a project whose DB cannot be resolved without throwing, and resolves the failure only once across several of its sessions', async () => {
    registerHealthyProject('project-healthy', {
      tasksById: new Map([['task-healthy-1', makeTask('task-healthy-1')]]),
    });
    registerBrokenProject('project-broken');

    const summaries = [
      makeManagedSummary({ id: 'session-healthy-1', projectId: 'project-healthy', taskId: 'task-healthy-1' }),
      makeManagedSummary({ id: 'session-broken-1', projectId: 'project-broken', taskId: 'task-broken-1' }),
      makeManagedSummary({ id: 'session-broken-2', projectId: 'project-broken', taskId: 'task-broken-2' }),
      makeManagedSummary({ id: 'session-broken-3', projectId: 'project-broken', taskId: 'task-broken-3' }),
    ];
    const context = makeContext(summaries);

    let snapshot: Awaited<ReturnType<typeof buildMonitorSnapshot>> | undefined;
    await expect((async () => {
      snapshot = await buildMonitorSnapshot(context, makeSources());
    })()).resolves.toBeUndefined();

    // Only the healthy project's session survives.
    expect(snapshot!.rows).toHaveLength(1);
    expect(snapshot!.rows[0].sessionId).toBe('session-healthy-1');
    expect(snapshot!.rows[0].projectId).toBe('project-healthy');

    // resolveProject must have been invoked for the broken project exactly
    // once, even though 3 of its sessions were listed - a retry-per-session
    // implementation would hammer a broken DB on every call.
    const brokenProjectCalls = mockGetProjectRepos.mock.calls.filter(
      (call) => call[1] === 'project-broken',
    );
    expect(brokenProjectCalls).toHaveLength(1);

    // The failure is logged, not swallowed silently mid-loop.
    expect(console.error).toHaveBeenCalled();
  });

  it('produces a row for a Command Terminal (transient) session and skips the task lookup entirely', async () => {
    const { tasksGetById } = registerHealthyProject('project-a');

    const summaries = [
      makeManagedSummary({
        id: 'session-ct-1',
        projectId: 'project-a',
        taskId: 'command-terminal:project-a:slot-2',
        transient: true,
        status: 'running',
        commandTerminalSlot: 'slot-2',
        commandTerminalBranch: 'feature/peek',
      }),
    ];
    const context = makeContext(summaries);

    const snapshot = await buildMonitorSnapshot(context, makeSources());

    expect(tasksGetById).not.toHaveBeenCalled();

    expect(snapshot.rows).toHaveLength(1);
    const row = snapshot.rows[0];
    expectNoUndefinedFields(row);

    expect(row.isCommandTerminal).toBe(true);
    expect(row.taskId).toBe('command-terminal:project-a:slot-2');
    // The number comes from the renderer's durable window SLOT, so this row reads
    // exactly the way that terminal's own window title bar does. Two terminals
    // were previously both "Command Terminal" here and in the window.
    expect(row.taskTitle).toBe('Command Terminal 2');
    expect(row.displayId).toBeNull();
    // No column (it is not on the board); the branch is the strip's answer to
    // "where is this session working" instead.
    expect(row.columnName).toBe('');
    expect(row.commandTerminalBranch).toBe('feature/peek');
    // No task, so none of the board card's facts: no automations to hold, no
    // workflow, no track, and no task browser.
    expect(row.automationsDisabled).toBe(false);
    expect(row.workflow).toBeNull();
    expect(row.track).toBeNull();
    expect(row.browserRunning).toBe(false);
    expect(row.labels).toEqual([]);
    expect(row.prUrl).toBeNull();
    expect(row.prNumber).toBeNull();
    expect(row.prState).toBeNull();
    expect(row.prMergeReadiness).toBeNull();
    // A Command Terminal has no task, so no description; the card falls back
    // to the output peek in that mode instead of a description-mode blank.
    expect(row.description).toBeNull();
  });

  // #1302: a shell pane is transient with no workflow, the same shape a Command
  // Terminal has, so without its own skip it would list as one.
  it('gives a shell pane no row, beside the Command Terminal that owns it', async () => {
    registerHealthyProject('project-a');
    const context = makeContext([
      makeManagedSummary({
        id: 'session-shell',
        projectId: 'project-a',
        taskId: 'shell-registry-id',
        transient: true,
        shellFor: { kind: 'command-terminal', slot: 'slot-1' },
      }),
      makeManagedSummary({
        id: 'session-ct-1',
        projectId: 'project-a',
        taskId: 'command-terminal:project-a:slot-1',
        transient: true,
        commandTerminalSlot: 'slot-1',
      }),
    ]);

    const snapshot = await buildMonitorSnapshot(context, makeSources());

    expect(snapshot.rows.map((row) => row.sessionId)).toEqual(['session-ct-1']);
  });

  it('gives a task\'s Design agent no row, since its task card is what the user sees', async () => {
    registerHealthyProject('project-a');
    const context = makeContext([
      makeManagedSummary({
        id: 'session-design',
        projectId: 'project-a',
        taskId: 'design-registry-id',
        transient: true,
        designAgentFor: 'task-a',
      }),
      makeManagedSummary({
        id: 'session-ct-1',
        projectId: 'project-a',
        taskId: 'command-terminal:project-a:slot-1',
        transient: true,
        commandTerminalSlot: 'slot-1',
      }),
    ]);

    const snapshot = await buildMonitorSnapshot(context, makeSources());

    expect(snapshot.rows.map((row) => row.sessionId)).toEqual(['session-ct-1']);
  });

  it('falls back to the unnumbered name for a transient session with no slot', async () => {
    // Main learns the slot from the renderer at spawn, so a session spawned by a
    // path that sends none must still name itself rather than print "NaN".
    registerHealthyProject('project-a');
    const context = makeContext([
      makeManagedSummary({
        id: 'session-ct-noslot',
        projectId: 'project-a',
        taskId: 'command-terminal:project-a:unknown',
        transient: true,
        status: 'running',
      }),
    ]);

    const snapshot = await buildMonitorSnapshot(context, makeSources());

    expect(snapshot.rows[0].taskTitle).toBe('Command Terminal');
  });

  it('shows a Command Terminal\'s derived name once main has one, as its window title does', async () => {
    registerHealthyProject('project-a');
    const context = makeContext([
      makeManagedSummary({
        id: 'session-ct-named',
        projectId: 'project-a',
        taskId: 'made-up-uuid',
        transient: true,
        status: 'running',
        commandTerminalSlot: 'slot-2',
        commandTerminalLabel: 'Audit Unused Feature Flags',
      }),
    ]);

    const snapshot = await buildMonitorSnapshot(context, makeSources());

    expect(snapshot.rows[0].taskTitle).toBe('Audit Unused Feature Flags');
  });

  it('drops a non-transient session whose task row is gone (deleted while the session lives)', async () => {
    registerHealthyProject('project-a', {
      tasksById: new Map(), // no task rows at all - getById always returns undefined
    });

    const summaries = [
      makeManagedSummary({
        id: 'session-orphaned',
        projectId: 'project-a',
        taskId: 'task-deleted',
        transient: false,
        status: 'running',
      }),
    ];
    const context = makeContext(summaries);

    const snapshot = await buildMonitorSnapshot(context, makeSources());

    expect(snapshot.rows).toHaveLength(0);
  });

  it('recently-finished window: drops an exited session older than the window, keeps one inside the window, and keeps an undateable (null exitedAt) exited session', async () => {
    registerHealthyProject('project-a', {
      tasksById: new Map([
        ['task-old', makeTask('task-old')],
        ['task-recent', makeTask('task-recent')],
        ['task-undateable', makeTask('task-undateable')],
      ]),
    });

    const now = Date.now();
    const oldExitedAt = new Date(now - RECENTLY_FINISHED_WINDOW_MS - 5 * 60 * 1000).toISOString();
    const recentExitedAt = new Date(now - RECENTLY_FINISHED_WINDOW_MS + 5 * 60 * 1000).toISOString();

    registerSessionRecord('project-a', 'session-old', {
      exited_at: oldExitedAt,
      applied_model: null,
      applied_effort: null,
      permission_mode: null,
    });
    registerSessionRecord('project-a', 'session-recent', {
      exited_at: recentExitedAt,
      applied_model: null,
      applied_effort: null,
      permission_mode: null,
    });
    // session-undateable deliberately has NO session record registered, so
    // findByAnyId returns undefined and exitedAt resolves to null - the
    // "cannot date it" case the window filter must keep rather than hide.

    const summaries = [
      makeManagedSummary({ id: 'session-old', projectId: 'project-a', taskId: 'task-old', status: 'exited' }),
      makeManagedSummary({ id: 'session-recent', projectId: 'project-a', taskId: 'task-recent', status: 'exited' }),
      makeManagedSummary({ id: 'session-undateable', projectId: 'project-a', taskId: 'task-undateable', status: 'exited' }),
    ];
    const context = makeContext(summaries);

    const snapshot = await buildMonitorSnapshot(context, makeSources());
    const sessionIds = snapshot.rows.map((row) => row.sessionId);

    expect(sessionIds).not.toContain('session-old');
    expect(sessionIds).toContain('session-recent');
    expect(sessionIds).toContain('session-undateable');
    expect(snapshot.rows).toHaveLength(2);

    const undateableRow = snapshot.rows.find((row) => row.sessionId === 'session-undateable');
    expect(undateableRow?.exitedAt).toBeNull();
  });

  it('recently-finished cap: trims exited rows past the cap by oldest exitedAt, keeps every live row regardless of count, and treats a null exitedAt as newest', async () => {
    const tasksById = new Map<string, Task>();
    const liveSessionCount = 3;
    // One exited entry has no session record (null exitedAt); the rest are
    // dated, spaced 5s apart so all comfortably sit inside the
    // recently-finished window and only capRecentlyFinished's own trim can
    // be responsible for any exclusion. Together with the null-exitedAt row
    // this totals CAP + 1 exited rows, one over the cap, so exactly one
    // (the single oldest) must be culled.
    const datedExitedCount = RECENTLY_FINISHED_CAP;

    const summaries: ManagedSessionSummary[] = [];

    for (let index = 0; index < liveSessionCount; index++) {
      const taskId = `task-live-${index}`;
      tasksById.set(taskId, makeTask(taskId));
      summaries.push(
        makeManagedSummary({ id: `session-live-${index}`, projectId: 'project-a', taskId, status: 'running' }),
      );
    }

    const nullExitedTaskId = 'task-exited-null';
    tasksById.set(nullExitedTaskId, makeTask(nullExitedTaskId));
    summaries.push(
      makeManagedSummary({ id: 'session-exited-null', projectId: 'project-a', taskId: nullExitedTaskId, status: 'exited' }),
    );
    // No session record registered for session-exited-null -> exitedAt is
    // null -> capRecentlyFinished must sort it as the NEWEST entry.

    const now = Date.now();
    for (let index = 1; index <= datedExitedCount; index++) {
      const sessionId = `session-exited-${index}`;
      const taskId = `task-exited-${index}`;
      tasksById.set(taskId, makeTask(taskId));
      summaries.push(
        makeManagedSummary({ id: sessionId, projectId: 'project-a', taskId, status: 'exited' }),
      );
      // Larger index = further in the past = older.
      registerSessionRecord('project-a', sessionId, {
        exited_at: new Date(now - index * 5000).toISOString(),
        applied_model: null,
        applied_effort: null,
        permission_mode: null,
      });
    }

    registerHealthyProject('project-a', { tasksById });
    const context = makeContext(summaries);

    const snapshot = await buildMonitorSnapshot(context, makeSources());
    const sessionIds = new Set(snapshot.rows.map((row) => row.sessionId));

    // Every live row survives no matter how many exited rows compete for the cap.
    for (let index = 0; index < liveSessionCount; index++) {
      expect(sessionIds.has(`session-live-${index}`)).toBe(true);
    }

    // The undateable (null exitedAt) exited row is treated as newest, so it
    // always survives the trim.
    expect(sessionIds.has('session-exited-null')).toBe(true);

    // Exactly RECENTLY_FINISHED_CAP exited rows survive in total.
    const survivingExitedCount = snapshot.rows.filter((row) => row.status === 'exited').length;
    expect(survivingExitedCount).toBe(RECENTLY_FINISHED_CAP);

    // The single oldest dated entry (largest index) is the one dropped: with
    // datedExitedCount = CAP dated rows plus 1 null-exitedAt row (which never
    // competes for the "oldest" slot, since it sorts as newest), that is
    // exactly CAP + 1 exited rows total, one over the cap.
    expect(sessionIds.has(`session-exited-${datedExitedCount}`)).toBe(false);
    // The freshest dated row always survives.
    expect(sessionIds.has('session-exited-1')).toBe(true);
  });

  it('generatedAt is a UTC ISO 8601 timestamp captured at call time', async () => {
    registerHealthyProject('project-a');
    const context = makeContext([]);

    const before = Date.now();
    const snapshot = await buildMonitorSnapshot(context, makeSources());
    const after = Date.now();

    expect(snapshot.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    const generatedAtMs = Date.parse(snapshot.generatedAt);
    expect(generatedAtMs).toBeGreaterThanOrEqual(before);
    expect(generatedAtMs).toBeLessThanOrEqual(after);
  });

  it('carries the task PR link and merge readiness onto the row', async () => {
    // The transient-session test above pins the null shape; this one pins the
    // passthrough, so a row that hardcoded `prMergeReadiness: null` goes red.
    registerHealthyProject('project-a', {
      tasksById: new Map([
        ['task-a', makeTask('task-a', {
          pr_url: 'https://github.com/owner/repo/pull/7',
          pr_number: 7,
          pr_state: 'open',
          pr_merge_readiness: 'ready',
        })],
      ]),
    });
    const context = makeContext([
      makeManagedSummary({ id: 'session-a', projectId: 'project-a', taskId: 'task-a' }),
    ]);

    const snapshot = await buildMonitorSnapshot(context, makeSources());

    expect(snapshot.rows[0]).toMatchObject({
      prUrl: 'https://github.com/owner/repo/pull/7',
      prNumber: 7,
      prState: 'open',
      prMergeReadiness: 'ready',
    });
  });

  // =========================================================================
  // modelDisplayName (live telemetry vs the persisted applied_model fallback)
  // =========================================================================

  describe('modelDisplayName', () => {
    it('falls back to applied_model when the usage cache has no entry for the session', async () => {
      registerHealthyProject('project-a', { tasksById: new Map([['task-a', makeTask('task-a')]]) });
      registerSessionRecord('project-a', 'session-a', {
        exited_at: null,
        applied_model: 'claude-opus-4-8',
        applied_effort: null,
        permission_mode: null,
      });
      const context = makeContext([
        makeManagedSummary({ id: 'session-a', projectId: 'project-a', taskId: 'task-a' }),
      ]);

      const snapshot = await buildMonitorSnapshot(context, makeSources());

      expect(snapshot.rows[0].modelDisplayName).toBe('claude-opus-4-8');
    });

    it('falls back to applied_model when the cached usage carries an empty displayName', async () => {
      // UsageAccumulator.emptyUsage() seeds displayName: '', and status.json can
      // omit display_name (status-parser.ts uses `?? ''`), so an empty string is
      // a real, reachable value here - not just an absent one. `??` alone treats
      // '' as present and never falls through, which is the bug this covers.
      registerHealthyProject('project-a', { tasksById: new Map([['task-a', makeTask('task-a')]]) });
      registerSessionRecord('project-a', 'session-a', {
        exited_at: null,
        applied_model: 'claude-opus-4-8',
        applied_effort: null,
        permission_mode: null,
      });
      const context = makeContext(
        [makeManagedSummary({ id: 'session-a', projectId: 'project-a', taskId: 'task-a' })],
        {},
        { 'session-a': makeSessionUsage({ model: { displayName: '' } }) },
      );

      const snapshot = await buildMonitorSnapshot(context, makeSources());

      expect(snapshot.rows[0].modelDisplayName).toBe('claude-opus-4-8');
    });

    it('prefers a nonempty live displayName over applied_model', async () => {
      registerHealthyProject('project-a', { tasksById: new Map([['task-a', makeTask('task-a')]]) });
      registerSessionRecord('project-a', 'session-a', {
        exited_at: null,
        applied_model: 'claude-opus-4-8',
        applied_effort: null,
        permission_mode: null,
      });
      const context = makeContext(
        [makeManagedSummary({ id: 'session-a', projectId: 'project-a', taskId: 'task-a' })],
        {},
        { 'session-a': makeSessionUsage({ model: { displayName: 'Haiku 4.5' } }) },
      );

      const snapshot = await buildMonitorSnapshot(context, makeSources());

      expect(snapshot.rows[0].modelDisplayName).toBe('Haiku 4.5');
    });

    it('is null when neither live usage nor applied_model has a value', async () => {
      registerHealthyProject('project-a', { tasksById: new Map([['task-a', makeTask('task-a')]]) });
      const context = makeContext([
        makeManagedSummary({ id: 'session-a', projectId: 'project-a', taskId: 'task-a' }),
      ]);

      const snapshot = await buildMonitorSnapshot(context, makeSources());

      expect(snapshot.rows[0].modelDisplayName).toBeNull();
    });
  });

  // =========================================================================
  // contextPercent (resolveContextPercent, exercised through the built row)
  // =========================================================================

  describe('contextPercent', () => {
    it('is null when the session has no cached usage at all', async () => {
      registerHealthyProject('project-a', { tasksById: new Map([['task-a', makeTask('task-a')]]) });
      const context = makeContext([
        makeManagedSummary({ id: 'session-a', projectId: 'project-a', taskId: 'task-a' }),
      ]);

      const snapshot = await buildMonitorSnapshot(context, makeSources());

      expect(snapshot.rows[0].contextPercent).toBeNull();
    });

    it('rounds a percentage-only report when the window size is unknown', async () => {
      // Cursor interactive TUI: occupancy as a percent, no window, no tokens.
      // The board card shows this through contextWindowDisplayPercent; the
      // monitor row must not stay on "-" while the card shows 8%.
      registerHealthyProject('project-a', { tasksById: new Map([['task-a', makeTask('task-a')]]) });
      const context = makeContext(
        [makeManagedSummary({ id: 'session-a', projectId: 'project-a', taskId: 'task-a' })],
        {},
        {
          'session-a': makeSessionUsage({
            contextWindow: { contextWindowSize: 0, usedTokens: 0, usedPercentage: 7.8 },
          }),
        },
      );

      const snapshot = await buildMonitorSnapshot(context, makeSources());

      expect(snapshot.rows[0].contextPercent).toBe(8);
    });

    it('is null when the window size is unknown (the transcript-fallback sentinel)', async () => {
      registerHealthyProject('project-a', { tasksById: new Map([['task-a', makeTask('task-a')]]) });
      const context = makeContext(
        [makeManagedSummary({ id: 'session-a', projectId: 'project-a', taskId: 'task-a' })],
        {},
        {
          'session-a': makeSessionUsage({
            contextWindow: { contextWindowSize: 0, usedPercentage: 0 },
          }),
        },
      );

      const snapshot = await buildMonitorSnapshot(context, makeSources());

      expect(snapshot.rows[0].contextPercent).toBeNull();
    });

    it('is 0, not null, for a genuinely empty session with a KNOWN window', async () => {
      // Distinguishes "no usage yet" (null, renders "-") from "usage confirmed
      // empty" (0, renders "0%") - a real zero must not collapse into the
      // unknown-window display path.
      registerHealthyProject('project-a', { tasksById: new Map([['task-a', makeTask('task-a')]]) });
      const context = makeContext(
        [makeManagedSummary({ id: 'session-a', projectId: 'project-a', taskId: 'task-a' })],
        {},
        {
          'session-a': makeSessionUsage({
            contextWindow: { contextWindowSize: 1000000, usedPercentage: 0 },
          }),
        },
      );

      const snapshot = await buildMonitorSnapshot(context, makeSources());

      expect(snapshot.rows[0].contextPercent).toBe(0);
    });

    it('rounds a known window/percentage', async () => {
      registerHealthyProject('project-a', { tasksById: new Map([['task-a', makeTask('task-a')]]) });
      const context = makeContext(
        [makeManagedSummary({ id: 'session-a', projectId: 'project-a', taskId: 'task-a' })],
        {},
        {
          'session-a': makeSessionUsage({
            contextWindow: { contextWindowSize: 200000, usedPercentage: 61.6 },
          }),
        },
      );

      const snapshot = await buildMonitorSnapshot(context, makeSources());

      expect(snapshot.rows[0].contextPercent).toBe(62);
    });

    it('clamps an over-budget percentage to 100', async () => {
      // Genuinely reachable, not a defensive-only branch: usage-accumulator's
      // over-budget pairing path (src/main/activity-engine/usage-accumulator.ts)
      // computes usedPercentage from usedTokens / knownWindow with no upper
      // clamp of its own, so a session that has burned past its reported window
      // arrives here above 100.
      registerHealthyProject('project-a', { tasksById: new Map([['task-a', makeTask('task-a')]]) });
      const context = makeContext(
        [makeManagedSummary({ id: 'session-a', projectId: 'project-a', taskId: 'task-a' })],
        {},
        {
          'session-a': makeSessionUsage({
            contextWindow: { contextWindowSize: 200000, usedPercentage: 143.2 },
          }),
        },
      );

      const snapshot = await buildMonitorSnapshot(context, makeSources());

      expect(snapshot.rows[0].contextPercent).toBe(100);
    });

    it('clamps a negative percentage to 0', async () => {
      registerHealthyProject('project-a', { tasksById: new Map([['task-a', makeTask('task-a')]]) });
      const context = makeContext(
        [makeManagedSummary({ id: 'session-a', projectId: 'project-a', taskId: 'task-a' })],
        {},
        {
          'session-a': makeSessionUsage({
            contextWindow: { contextWindowSize: 200000, usedPercentage: -4 },
          }),
        },
      );

      const snapshot = await buildMonitorSnapshot(context, makeSources());

      expect(snapshot.rows[0].contextPercent).toBe(0);
    });
  });

  // =========================================================================
  // outputPeek (seeded per row; replaced the task-description excerpt)
  // =========================================================================

  describe('outputPeek (row seeding)', () => {
    it('seeds every row from the session manager, keyed by that session', async () => {
      // Seeded on the snapshot (not only pushed live) so a row is self-consistent
      // the moment it appears, and so an IDLE session that never emits still has
      // something to show. Keyed per session id, because getting that wrong would
      // paint one terminal's output onto another's card.
      registerHealthyProject('project-a', {
        tasksById: new Map([['task-1', makeTask('task-1')], ['task-2', makeTask('task-2')]]),
      });
      const summaries = [
        makeManagedSummary({ id: 'session-1', projectId: 'project-a', taskId: 'task-1' }),
        makeManagedSummary({ id: 'session-2', projectId: 'project-a', taskId: 'task-2' }),
      ];
      const context = makeContext(summaries);
      const peeksBySession: Record<string, string[]> = {
        'session-1': ['running tests', 'all green'],
        'session-2': ['reading src/main/index.ts'],
      };
      (context.sessionManager.getOutputPeek as unknown as ReturnType<typeof vi.fn>)
        .mockImplementation((sessionId: string) => peeksBySession[sessionId] ?? []);

      const snapshot = await buildMonitorSnapshot(context, makeSources());

      const rowsById = new Map(snapshot.rows.map((row) => [row.sessionId, row]));
      expect(rowsById.get('session-1')?.outputPeek).toEqual(['running tests', 'all green']);
      expect(rowsById.get('session-2')?.outputPeek).toEqual(['reading src/main/index.ts']);
    });

    it('carries an empty array (never undefined) for a session with nothing to show', async () => {
      // The renderer maps over this unconditionally, so undefined would throw
      // rather than render an empty card.
      registerHealthyProject('project-a', { tasksById: new Map([['task-1', makeTask('task-1')]]) });
      const context = makeContext([
        makeManagedSummary({ id: 'session-1', projectId: 'project-a', taskId: 'task-1' }),
      ]);

      const snapshot = await buildMonitorSnapshot(context, makeSources());

      expect(snapshot.rows[0].outputPeek).toEqual([]);
    });

    it('carries a session\'s startBlockedReason onto its row, and null when it has none', async () => {
      registerHealthyProject('project-a', {
        tasksById: new Map([['task-1', makeTask('task-1')], ['task-2', makeTask('task-2')], ['task-3', makeTask('task-3')]]),
      });
      const absent = makeManagedSummary({ id: 'session-3', projectId: 'project-a', taskId: 'task-3' });
      // A summary from before the field existed carries no key at all.
      delete (absent as Partial<ManagedSessionSummary>).startBlockedReason;
      const context = makeContext([
        makeManagedSummary({ id: 'session-1', projectId: 'project-a', taskId: 'task-1', startBlockedReason: 'never-started' }),
        makeManagedSummary({ id: 'session-2', projectId: 'project-a', taskId: 'task-2' }),
        absent,
      ]);

      const snapshot = await buildMonitorSnapshot(context, makeSources());

      const rowsById = new Map(snapshot.rows.map((row) => [row.sessionId, row]));
      expect(rowsById.get('session-1')?.startBlockedReason).toBe('never-started');
      expect(rowsById.get('session-2')?.startBlockedReason).toBeNull();
      expect(rowsById.get('session-3')?.startBlockedReason).toBeNull();
    });

    it('carries who paused a session onto its row, so the Monitor card says "Paused while idle"', async () => {
      registerHealthyProject('project-a', {
        tasksById: new Map([['task-1', makeTask('task-1')], ['task-2', makeTask('task-2')]]),
      });
      const context = makeContext([
        makeManagedSummary({ id: 'session-1', projectId: 'project-a', taskId: 'task-1', status: 'suspended', suspendedBy: 'auto' }),
        makeManagedSummary({ id: 'session-2', projectId: 'project-a', taskId: 'task-2' }),
      ]);

      const snapshot = await buildMonitorSnapshot(context, makeSources());

      const rowsById = new Map(snapshot.rows.map((row) => [row.sessionId, row]));
      expect(rowsById.get('session-1')?.suspendedBy).toBe('auto');
      expect(rowsById.get('session-2')?.suspendedBy).toBeNull();
    });

    it('leaves commandTerminalBranch null for a task agent', async () => {
      // A worktree-backed task has a branch too, but its step track already
      // says where it is, and the strip only has room for one.
      registerHealthyProject('project-a', { tasksById: new Map([['task-1', makeTask('task-1')]]) });
      const context = makeContext([
        makeManagedSummary({ id: 'session-1', projectId: 'project-a', taskId: 'task-1' }),
      ]);

      expect((await buildMonitorSnapshot(context, makeSources())).rows[0].commandTerminalBranch).toBeNull();
    });
  });

  // =========================================================================
  // description (row seeding) - the Card Preview fallback slot
  // =========================================================================

  describe('description (row seeding)', () => {
    it("carries the task's description on the row", async () => {
      registerHealthyProject('project-a', {
        tasksById: new Map([['task-1', makeTask('task-1', { description: 'Fix the PTY capture race.' })]]),
      });
      const context = makeContext([
        makeManagedSummary({ id: 'session-1', projectId: 'project-a', taskId: 'task-1' }),
      ]);

      expect((await buildMonitorSnapshot(context, makeSources())).rows[0].description).toBe('Fix the PTY capture race.');
    });

    it('is null when the task has no description, not an empty string', async () => {
      registerHealthyProject('project-a', {
        tasksById: new Map([['task-1', makeTask('task-1', { description: '' })]]),
      });
      const context = makeContext([
        makeManagedSummary({ id: 'session-1', projectId: 'project-a', taskId: 'task-1' }),
      ]);

      expect((await buildMonitorSnapshot(context, makeSources())).rows[0].description).toBeNull();
    });

    it('truncates a description longer than MONITOR_ROW_DESCRIPTION_MAX_CHARS', async () => {
      // The snapshot fans to every monitor window on every change, so a raw
      // multi-KB description must never ride it uncapped.
      const longDescription = 'x'.repeat(MONITOR_ROW_DESCRIPTION_MAX_CHARS + 500);
      registerHealthyProject('project-a', {
        tasksById: new Map([['task-1', makeTask('task-1', { description: longDescription })]]),
      });
      const context = makeContext([
        makeManagedSummary({ id: 'session-1', projectId: 'project-a', taskId: 'task-1' }),
      ]);

      const row = (await buildMonitorSnapshot(context, makeSources())).rows[0];
      expect(row.description).toHaveLength(MONITOR_ROW_DESCRIPTION_MAX_CHARS);
      expect(row.description).toBe(longDescription.slice(0, MONITOR_ROW_DESCRIPTION_MAX_CHARS));
    });
  });

  // =========================================================================
  // lastEventOf (private helper, exercised via row.lastEvent)
  // =========================================================================

  describe('lastEventOf (row.lastEvent projection)', () => {
    it('projects a SessionEvent down to exactly { type, detail }, dropping correlation/telemetry fields', async () => {
      registerHealthyProject('project-a', {
        tasksById: new Map([['task-a', makeTask('task-a')]]),
      });
      const summaries = [
        makeManagedSummary({ id: 'session-a', projectId: 'project-a', taskId: 'task-a' }),
      ];
      const fullEvent = makeFullSessionEvent({ type: EventType.ToolStart, detail: 'Reading file.ts' });
      const context = makeContext(summaries, { 'session-a': [fullEvent] });

      const snapshot = await buildMonitorSnapshot(context, makeSources());

      const lastEvent = snapshot.rows[0].lastEvent;
      expect(lastEvent).not.toBeNull();
      // Red-green: on a revert to `return event` (the raw SessionEvent), this
      // key set would also include ts/tool/toolId/costUsd/inputTokens/
      // outputTokens - all populated on the fixture above precisely so this
      // assertion cannot pass vacuously.
      expect(Object.keys(lastEvent as object).sort()).toEqual(['detail', 'type']);
      expect(lastEvent).toEqual({ type: EventType.ToolStart, detail: 'Reading file.ts' });
    });

    it('picks the LAST event in the cache, not the first', async () => {
      registerHealthyProject('project-a', {
        tasksById: new Map([['task-a', makeTask('task-a')]]),
      });
      const summaries = [
        makeManagedSummary({ id: 'session-a', projectId: 'project-a', taskId: 'task-a' }),
      ];
      const context = makeContext(summaries, {
        'session-a': [
          makeFullSessionEvent({ type: EventType.ToolStart, detail: 'Reading file.ts' }),
          makeFullSessionEvent({ type: EventType.ToolEnd, detail: 'Read file.ts' }),
        ],
      });

      const snapshot = await buildMonitorSnapshot(context, makeSources());

      expect(snapshot.rows[0].lastEvent).toEqual({ type: EventType.ToolEnd, detail: 'Read file.ts' });
    });

    it('returns null when the session has no events cached (undefined) or an empty array', async () => {
      registerHealthyProject('project-a', {
        tasksById: new Map([
          ['task-undefined-events', makeTask('task-undefined-events')],
          ['task-empty-events', makeTask('task-empty-events')],
        ]),
      });
      const summaries = [
        makeManagedSummary({ id: 'session-undefined-events', projectId: 'project-a', taskId: 'task-undefined-events' }),
        makeManagedSummary({ id: 'session-empty-events', projectId: 'project-a', taskId: 'task-empty-events' }),
      ];
      // session-undefined-events is deliberately absent from the cache map;
      // session-empty-events is present with an explicit empty array.
      const context = makeContext(summaries, { 'session-empty-events': [] });

      const snapshot = await buildMonitorSnapshot(context, makeSources());

      const rowsById = new Map(snapshot.rows.map((row) => [row.sessionId, row]));
      expect(rowsById.get('session-undefined-events')?.lastEvent).toBeNull();
      expect(rowsById.get('session-empty-events')?.lastEvent).toBeNull();
    });

    it('yields detail: null (not undefined) for an event with no detail field', async () => {
      registerHealthyProject('project-a', {
        tasksById: new Map([['task-a', makeTask('task-a')]]),
      });
      const summaries = [
        makeManagedSummary({ id: 'session-a', projectId: 'project-a', taskId: 'task-a' }),
      ];
      // makeFullSessionEvent does not set `detail` by default, so this event
      // carries every other optional field but genuinely omits `detail`.
      const eventWithNoDetail = makeFullSessionEvent({ type: EventType.Idle });
      const context = makeContext(summaries, { 'session-a': [eventWithNoDetail] });

      const snapshot = await buildMonitorSnapshot(context, makeSources());

      expect(snapshot.rows[0].lastEvent).toEqual({ type: EventType.Idle, detail: null });
    });
  });

  // =========================================================================
  // The board card's facts: what the monitor's card, list row and table draw
  // =========================================================================

  describe('board card facts', () => {
    it('marks a task whose automations are off, and leaves an ordinary task unmarked', async () => {
      registerHealthyProject('project-a', {
        tasksById: new Map([
          ['task-held', makeTask('task-held', { automations_disabled: true })],
          ['task-ordinary', makeTask('task-ordinary', { automations_disabled: false })],
        ]),
      });
      const context = makeContext([
        makeManagedSummary({ id: 'session-held', projectId: 'project-a', taskId: 'task-held' }),
        makeManagedSummary({ id: 'session-ordinary', projectId: 'project-a', taskId: 'task-ordinary' }),
      ]);

      const rowsById = new Map((await buildMonitorSnapshot(context, makeSources())).rows.map((row) => [row.sessionId, row]));

      expect(rowsById.get('session-held')?.automationsDisabled).toBe(true);
      expect(rowsById.get('session-ordinary')?.automationsDisabled).toBe(false);
      for (const row of rowsById.values()) expectNoUndefinedFields(row);
    });

    it("reads a workflow task's workflow from its home project, once per workflow", async () => {
      // Two tasks of one workflow on another board share one read, and the read
      // names the workflow's HOME project, not the board the task sits on.
      const workflow: MonitorRowWorkflow = { id: 'workflow-1', title: 'Harden the API', colorSlot: 3 };
      registerHealthyProject('project-a', {
        tasksById: new Map([
          ['task-1', makeTask('task-1', { workflow_id: 'workflow-1', workflow_project_id: 'project-home' })],
          ['task-2', makeTask('task-2', { workflow_id: 'workflow-1', workflow_project_id: 'project-home' })],
          ['task-plain', makeTask('task-plain')],
        ]),
      });
      const context = makeContext([
        makeManagedSummary({ id: 'session-1', projectId: 'project-a', taskId: 'task-1' }),
        makeManagedSummary({ id: 'session-2', projectId: 'project-a', taskId: 'task-2' }),
        makeManagedSummary({ id: 'session-plain', projectId: 'project-a', taskId: 'task-plain' }),
      ]);
      const sources = makeSources({ workflows: { 'project-home:workflow-1': workflow } });

      const rowsById = new Map((await buildMonitorSnapshot(context, sources)).rows.map((row) => [row.sessionId, row]));

      expect(rowsById.get('session-1')?.workflow).toEqual(workflow);
      expect(rowsById.get('session-2')?.workflow).toEqual(workflow);
      expect(rowsById.get('session-plain')?.workflow).toBeNull();
      expect(sources.readWorkflow).toHaveBeenCalledTimes(1);
      expect(sources.readWorkflow).toHaveBeenCalledWith('project-home', 'workflow-1');
    });

    it('reads a workflow from the task\'s own project when the task names no home', async () => {
      registerHealthyProject('project-a', {
        tasksById: new Map([['task-1', makeTask('task-1', { workflow_id: 'workflow-1', workflow_project_id: null })]]),
      });
      const context = makeContext([makeManagedSummary({ id: 'session-1', projectId: 'project-a', taskId: 'task-1' })]);
      const sources = makeSources();

      await buildMonitorSnapshot(context, sources);

      expect(sources.readWorkflow).toHaveBeenCalledWith('project-a', 'workflow-1');
    });

    it('keeps the row with no workflow when the read finds none or throws', async () => {
      // A finished workflow or a deleted home reads null; a home database that
      // fails to open throws. Either costs the row its workflow, never the row.
      registerHealthyProject('project-a', {
        tasksById: new Map([
          ['task-done', makeTask('task-done', { workflow_id: 'workflow-done' })],
          ['task-broken', makeTask('task-broken', { workflow_id: 'workflow-broken' })],
        ]),
      });
      const context = makeContext([
        makeManagedSummary({ id: 'session-done', projectId: 'project-a', taskId: 'task-done' }),
        makeManagedSummary({ id: 'session-broken', projectId: 'project-a', taskId: 'task-broken' }),
      ]);
      const sources = makeSources({
        readWorkflow: (_homeProjectId, workflowId) => {
          if (workflowId === 'workflow-broken') throw new Error('[test] simulated home DB failure');
          return null;
        },
      });

      const rows = (await buildMonitorSnapshot(context, sources)).rows;

      expect(rows.map((row) => row.sessionId).sort()).toEqual(['session-broken', 'session-done']);
      for (const row of rows) expect(row.workflow).toBeNull();
      expect(console.error).toHaveBeenCalled();
    });

    it('caches a null workflow read too, so two tasks of one finished workflow cost one read', async () => {
      // The per-snapshot cache must tell "read it, it was null" apart from "never
      // read it". A truthiness check on the cached value would re-read a finished
      // or deleted workflow once per task, which is exactly the repeat read the
      // cache exists to prevent.
      registerHealthyProject('project-a', {
        tasksById: new Map([
          ['task-1', makeTask('task-1', { workflow_id: 'workflow-finished', workflow_project_id: 'project-home' })],
          ['task-2', makeTask('task-2', { workflow_id: 'workflow-finished', workflow_project_id: 'project-home' })],
        ]),
      });
      const context = makeContext([
        makeManagedSummary({ id: 'session-1', projectId: 'project-a', taskId: 'task-1' }),
        makeManagedSummary({ id: 'session-2', projectId: 'project-a', taskId: 'task-2' }),
      ]);
      const sources = makeSources({ readWorkflow: () => null });

      const rows = (await buildMonitorSnapshot(context, sources)).rows;

      expect(rows.map((row) => row.sessionId).sort()).toEqual(['session-1', 'session-2']);
      for (const row of rows) expect(row.workflow).toBeNull();
      expect(sources.readWorkflow).toHaveBeenCalledTimes(1);
      expect(sources.readWorkflow).toHaveBeenCalledWith('project-home', 'workflow-finished');
    });

    it('caches a failed workflow read, so two tasks of one workflow log and read once', async () => {
      // A throwing read is cached as null as well: a home database that fails to
      // open would otherwise be retried, and logged, once per task of the workflow.
      registerHealthyProject('project-a', {
        tasksById: new Map([
          ['task-1', makeTask('task-1', { workflow_id: 'workflow-broken', workflow_project_id: 'project-home' })],
          ['task-2', makeTask('task-2', { workflow_id: 'workflow-broken', workflow_project_id: 'project-home' })],
        ]),
      });
      const context = makeContext([
        makeManagedSummary({ id: 'session-1', projectId: 'project-a', taskId: 'task-1' }),
        makeManagedSummary({ id: 'session-2', projectId: 'project-a', taskId: 'task-2' }),
      ]);
      const sources = makeSources({
        readWorkflow: () => {
          throw new Error('[test] simulated home DB failure');
        },
      });

      const rows = (await buildMonitorSnapshot(context, sources)).rows;

      expect(rows.map((row) => row.sessionId).sort()).toEqual(['session-1', 'session-2']);
      for (const row of rows) expect(row.workflow).toBeNull();
      expect(sources.readWorkflow).toHaveBeenCalledTimes(1);
      // beforeEach resets the spy's calls, so this counts only this snapshot's logs.
      expect(console.error).toHaveBeenCalledTimes(1);
    });

    it("carries a plain task's track: every working column, the task's own as current", async () => {
      registerHealthyProject('project-a', {
        swimlanes: STOCK_BOARD,
        tasksById: new Map([['task-1', makeTask('task-1', { swimlane_id: 'swimlane-executing' })]]),
      });
      const context = makeContext([makeManagedSummary({ id: 'session-1', projectId: 'project-a', taskId: 'task-1' })]);

      const track = (await buildMonitorSnapshot(context, makeSources())).rows[0].track;

      expect(track?.place).toBe('working');
      expect(track?.steps.map((step) => [step.swimlaneId, step.state])).toEqual([
        ['swimlane-planning', 'done'],
        ['swimlane-executing', 'current'],
        ['swimlane-review', 'ahead'],
      ]);
      expect(track?.ends?.todo?.swimlaneId).toBe('swimlane-todo');
      expect(track?.ends?.done?.swimlaneId).toBe('swimlane-done');
    });

    it("carries a workflow task's route: a column it skips reads skipped", async () => {
      registerHealthyProject('project-a', {
        swimlanes: STOCK_BOARD,
        tasksById: new Map([['task-1', makeTask('task-1', {
          swimlane_id: 'swimlane-executing',
          workflow_id: 'workflow-1',
          route_start_swimlane_id: 'swimlane-executing',
          route_last_swimlane_id: null,
          skipped_swimlane_ids: [],
        })]]),
      });
      const context = makeContext([makeManagedSummary({ id: 'session-1', projectId: 'project-a', taskId: 'task-1' })]);

      const track = (await buildMonitorSnapshot(context, makeSources())).rows[0].track;

      expect(track?.steps.map((step) => [step.swimlaneId, step.state])).toEqual([
        ['swimlane-planning', 'skipped'],
        ['swimlane-executing', 'current'],
        ['swimlane-review', 'ahead'],
      ]);
    });

    it('reports the model only once the agent has named it, not from the spawn-time model', async () => {
      // `modelDisplayName` falls back to the applied model id before the agent
      // reports, so it cannot tell the card the session is still starting.
      registerHealthyProject('project-a', {
        tasksById: new Map([['task-starting', makeTask('task-starting')], ['task-reported', makeTask('task-reported')]]),
      });
      registerSessionRecord('project-a', 'session-starting', {
        exited_at: null, applied_model: 'claude-opus-4-8', applied_effort: null, permission_mode: null,
      });
      const context = makeContext(
        [
          makeManagedSummary({ id: 'session-starting', projectId: 'project-a', taskId: 'task-starting' }),
          makeManagedSummary({ id: 'session-reported', projectId: 'project-a', taskId: 'task-reported' }),
        ],
        {},
        { 'session-reported': makeSessionUsage({ model: { displayName: 'Opus 4.8' } }) },
      );

      const rowsById = new Map((await buildMonitorSnapshot(context, makeSources())).rows.map((row) => [row.sessionId, row]));

      expect(rowsById.get('session-starting')?.modelDisplayName).toBe('claude-opus-4-8');
      expect(rowsById.get('session-starting')?.modelReported).toBe(false);
      expect(rowsById.get('session-reported')?.modelReported).toBe(true);
    });

    it('carries a slow start beside a model that is already known', async () => {
      registerHealthyProject('project-a', { tasksById: new Map([['task-a', makeTask('task-a')]]) });
      const context = makeContext(
        [makeManagedSummary({ id: 'session-a', projectId: 'project-a', taskId: 'task-a', startSlow: true })],
        {},
        { 'session-a': makeSessionUsage({ model: { displayName: 'Opus 4.8' } }) },
      );

      expect((await buildMonitorSnapshot(context, makeSources())).rows[0]).toMatchObject({ startSlow: true, modelReported: true });
    });

    it('does not report the model when usage is cached but its displayName is still empty', async () => {
      // The usage cache seeds `displayName: ''` before the agent names its model,
      // so a PRESENT usage entry says nothing about whether the model reported.
      // Asserting the spawn-time fallback too proves the two fields are driven
      // apart: the card shows the applied id but still says "Starting agent...".
      registerHealthyProject('project-a', { tasksById: new Map([['task-a', makeTask('task-a')]]) });
      registerSessionRecord('project-a', 'session-a', {
        exited_at: null, applied_model: 'claude-opus-4-8', applied_effort: null, permission_mode: null,
      });
      const context = makeContext(
        [makeManagedSummary({ id: 'session-a', projectId: 'project-a', taskId: 'task-a' })],
        {},
        { 'session-a': makeSessionUsage({ model: { id: 'claude-opus-4-8', displayName: '' } }) },
      );

      const row = (await buildMonitorSnapshot(context, makeSources())).rows[0];

      expect(row.modelReported).toBe(false);
      expect(row.modelDisplayName).toBe('claude-opus-4-8');
    });

    it("marks a Command Terminal's browser by its slot's owner key, not its synthetic task id", async () => {
      registerHealthyProject('project-a', { tasksById: new Map() });
      const terminal = (id: string, slot: string, taskId: string) => makeManagedSummary({
        id, projectId: 'project-a', taskId, transient: true, commandTerminalSlot: slot,
      });
      const context = makeContext([
        terminal('session-open', 'slot-1', 'tag-1'),
        terminal('session-closed', 'slot-2', 'tag-2'),
      ]);
      const sources = makeSources({ browserTaskIds: [commandTerminalBrowserOwner('project-a', 'slot-1'), 'tag-2'] });

      const rowsById = new Map((await buildMonitorSnapshot(context, sources)).rows.map((row) => [row.sessionId, row]));

      expect(rowsById.get('session-open')?.browserRunning).toBe(true);
      // A match on the synthetic task id alone stays false.
      expect(rowsById.get('session-closed')?.browserRunning).toBe(false);
    });

    it("marks the task whose browser is running, and never a Command Terminal", async () => {
      registerHealthyProject('project-a', {
        tasksById: new Map([['task-browsing', makeTask('task-browsing')], ['task-quiet', makeTask('task-quiet')]]),
      });
      const context = makeContext([
        makeManagedSummary({ id: 'session-browsing', projectId: 'project-a', taskId: 'task-browsing' }),
        makeManagedSummary({ id: 'session-quiet', projectId: 'project-a', taskId: 'task-quiet' }),
        makeManagedSummary({
          id: 'session-ct', projectId: 'project-a', taskId: 'command-terminal:project-a:slot-1', transient: true,
        }),
      ]);
      const sources = makeSources({ browserTaskIds: ['task-browsing', 'command-terminal:project-a:slot-1'] });

      const rowsById = new Map((await buildMonitorSnapshot(context, sources)).rows.map((row) => [row.sessionId, row]));

      expect(rowsById.get('session-browsing')?.browserRunning).toBe(true);
      expect(rowsById.get('session-quiet')?.browserRunning).toBe(false);
      expect(rowsById.get('session-ct')?.browserRunning).toBe(false);
    });
  });
});
