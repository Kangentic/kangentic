import { describe, it, expect, vi, beforeEach } from 'vitest';

const tasksList = vi.fn();
const tasksListArchivedPage = vi.fn();
const swimlanesList = vi.fn();
const backlogList = vi.fn();
const workflowWireFacts = vi.fn();

vi.mock('../../../src/main/ipc/helpers/project-repos', () => ({
  getProjectRepos: vi.fn(() => ({ tasks: { list: tasksList, listArchivedPage: tasksListArchivedPage }, swimlanes: { listAll: swimlanesList }, boards: new BoardRepository() })),
}));
vi.mock('../../../src/main/db/database', () => ({
  getProjectDb: vi.fn(() => ({})),
}));
// The archived page reads a session summary per task; none of these tasks ran an agent.
vi.mock('../../../src/main/db/repositories/session-repository', () => ({
  SessionRepository: class {
    getSummaryForTask(): null {
      return null;
    }
  },
}));
// What a task's workflow looks like on the wire is workflow-wire.test.ts's business;
// here only that read-board hands those facts to the task mapper, on both paths.
vi.mock('../../../src/main/mobile-bridge/handlers/workflow-wire', () => ({
  workflowWireFacts: (...args: unknown[]) => workflowWireFacts(...args),
}));
vi.mock('../../../src/main/db/repositories/backlog-repository', () => ({
  BacklogRepository: class {
    list(): unknown {
      return backlogList();
    }
  },
}));
vi.mock('../../../src/main/db/repositories/session-repository', () => ({
  SessionRepository: class {
    getSummaryForTask(): unknown {
      return null;
    }
  },
}));
// The line for an agent slot, as main reads it. Empty unless a test queues someone.
let queueSnapshot: QueueSnapshot = { columns: [], global: [] };
vi.mock('../../../src/main/ipc/helpers/queue-snapshot', () => ({
  readQueueSnapshot: () => queueSnapshot,
}));

import type { CapabilityRequestMessage } from '@kangentic/protocol';
import { BoardRepository } from '../helpers/one-board-mock';
import { DEFAULT_PRIORITY_CONFIG, type QueueSnapshot } from '../../../src/shared/types';
import type { BrowserWindow } from 'electron';
import { handleReadBoard, startBlockedReasonsOf } from '../../../src/main/mobile-bridge/handlers/read-board';
import { deriveProjectAccentColor, PROJECT_ACCENT_PALETTE } from '../../../src/main/mobile-bridge/handlers/project-color';
import type { IpcContext } from '../../../src/main/ipc/ipc-context';
import type { BridgeSession } from '../../../src/main/mobile-bridge/session/bridge-session';
import { SubscriptionRegistry } from '../../../src/main/mobile-bridge/session/subscription-registry';
import type { SpawnProgressChangedListener } from '../../../src/main/mobile-bridge/spawn-progress-feed';
import type { PushRegistrationState } from '../../../src/main/mobile-bridge/push/push-registration-store';
import {
  createProgressCallback,
  emitSpawnProgress,
  emitSpawnWaiting,
  getInFlightSpawnProgress,
  __resetSpawnProgressForTest,
} from '../../../src/main/transition-engine/spawn-progress';

/** A spawn-progress feed that never fires, for the tests that are not about it. */
const noSpawnProgressFeed = { onTaskSpawnProgressChanged: vi.fn(() => vi.fn()) };

/** A queue-place feed that never fires, for the tests that are not about it. */
const noQueuePlaceFeed = { onQueuePlacesChanged: vi.fn(() => vi.fn()) };
/** Push registrations for the tests that are not about them. The default session lacks the grant, so nothing reads this. */
const noPushRegistrations = { registrationState: vi.fn((): PushRegistrationState => 'absent') };

/** What the fake session registry lists; `resumable` reads it once per snapshot. */
let registryRows: Array<{
  id: string;
  taskId: string;
  status: string;
  transient?: boolean;
  projectId?: string;
  commandTerminalSlot?: string | null;
  commandTerminalLabel?: string | null;
  startBlockedReason?: string | null;
  suspendedBy?: string | null;
}> = [];
/** The fake activity engine's state and reason per session id. */
let activityStates: Record<string, string> = {};
let activityReasons: Record<string, unknown> = {};

function fakeSessionManager(): Record<string, unknown> {
  return {
    listSessions: () => registryRows,
    getActivityCache: () => activityStates,
    getActivityReason: (sessionId: string) => activityReasons[sessionId] ?? null,
    listColumnHolders: () => [
      { projectId: 'proj-1', taskId: 't-running', sessionId: 'sess-running' },
      { projectId: 'proj-2', taskId: 't-paused', sessionId: 'sess-other' },
    ],
    listColumnClaims: () => new Set(['t-running', 't-queued']),
  };
}

/** A spawn-progress feed whose listener the test can fire, and whose release it can observe. */
function controllableSpawnProgressFeed(): {
  feed: { onTaskSpawnProgressChanged: (listener: SpawnProgressChangedListener) => () => void };
  fire: (projectId: string, taskId: string) => void;
  release: ReturnType<typeof vi.fn>;
} {
  let captured: SpawnProgressChangedListener | undefined;
  const release = vi.fn();
  return {
    feed: {
      onTaskSpawnProgressChanged: (listener) => {
        captured = listener;
        return release;
      },
    },
    fire: (projectId, taskId) => captured?.(projectId, taskId),
    release,
  };
}

type QueuePlacesListener = (projectId: string, taskIds: string[]) => void;

/** A queue-place feed whose listener the test can fire, and whose release it can observe. */
function controllableQueuePlaceFeed(): {
  feed: { onQueuePlacesChanged: (listener: QueuePlacesListener) => () => void };
  fire: (projectId: string, taskIds: string[]) => void;
  release: ReturnType<typeof vi.fn>;
} {
  let captured: QueuePlacesListener | undefined;
  const release = vi.fn();
  return {
    feed: {
      onQueuePlacesChanged: (listener) => {
        captured = listener;
        return release;
      },
    },
    fire: (projectId, taskIds) => captured?.(projectId, taskIds),
    release,
  };
}

function fakeWindow(): BrowserWindow {
  return { isDestroyed: () => false, webContents: { send: vi.fn() } } as unknown as BrowserWindow;
}

function fakeRequest(payload: Record<string, unknown>): CapabilityRequestMessage {
  return { type: 'capability-request', requestId: 'req-1', verb: 'read-board', payload };
}

function fakeSession(capabilities: readonly string[] = ['read-board', 'command-terminal']): BridgeSession {
  return { deviceId: 'device-1', isEstablished: true, sendMessage: vi.fn(), capabilities: new Set(capabilities) } as unknown as BridgeSession;
}

/** The context the view, resumable and spawn-progress suites share; the session registry lists `registryRows`. */
function boardContext(): IpcContext {
  return {
    projectRepo: { getById: vi.fn(() => ({ id: 'proj-1', name: 'Alpha', path: 'C:/projects/alpha' })) },
    boardEvents: { onBoardChanged: vi.fn(() => vi.fn()) },
    sessionManager: fakeSessionManager(),
    configManager: { getEffectiveConfig: vi.fn(() => ({ showTaskNumbers: true })) },
  } as unknown as IpcContext;
}

describe('handleReadBoard', () => {
  beforeEach(() => {
    // detail_view_state / handoff_context / external_metadata are renderer- or
    // desktop-internal fields the wire mappers must strip from the snapshot.
    tasksList.mockReset().mockReturnValue([{ id: 't-1', session_id: 'sess-1', detail_view_state: 'renderer-only-blob' }]);
    // role/auto_spawn given explicit values (rather than left undefined) so
    // toBoardColumnWire's spawns_session computes a real, assertable boolean
    // instead of silently deriving one from an absent field.
    swimlanesList.mockReset().mockReturnValue([{ id: 'lane-1', handoff_context: true, role: null, auto_spawn: true }]);
    backlogList.mockReset().mockReturnValue([{ id: 'b-1', external_metadata: { secret: true } }]);
    // getInFlightSpawnProgress() reads a module-level singleton; a label left
    // by one test would decorate another's snapshot.
    __resetSpawnProgressForTest();
    registryRows = [];
    activityStates = {};
    activityReasons = {};
    tasksListArchivedPage.mockReset().mockReturnValue({ tasks: [], totalCount: 0 });
    // No task is in a workflow unless a test says so.
    workflowWireFacts.mockReset().mockReturnValue(new Map());
    queueSnapshot = { columns: [], global: [] };
  });

  it('with no projectId, returns the project bootstrap list (with derived accent colors, group and position) and never touches task repos', async () => {
    const projectRepoList = vi.fn(() => [{ id: 'proj-1', name: 'Alpha', group_id: 'grp-1', position: 0 }]);
    const projectGroupList = vi.fn(() => [{ id: 'grp-1', name: 'Kangentic', position: 0, is_collapsed: false }]);
    const context = {
      projectRepo: { list: projectRepoList, getById: vi.fn() },
      projectGroupRepo: { list: projectGroupList },
    } as unknown as IpcContext;
    const subscriptions = new SubscriptionRegistry();

    const response = await handleReadBoard(fakeRequest({}), fakeSession(), context, subscriptions, noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);

    expect(response.ok).toBe(true);
    expect(response.payload).toEqual({
      projects: [
        { id: 'proj-1', name: 'Alpha', color: deriveProjectAccentColor('proj-1'), groupId: 'grp-1', position: 0 },
      ],
      // is_collapsed stays desktop-internal: the phone's sheet is scrolled,
      // not collapsed, so a collapse flag would describe nothing it renders.
      groups: [{ id: 'grp-1', name: 'Kangentic', position: 0 }],
    });
    const listed = (response.payload as { projects: Array<{ color: string }> }).projects[0];
    expect(PROJECT_ACCENT_PALETTE).toContain(listed.color);
    expect(tasksList).not.toHaveBeenCalled();
  });

  // Sentry DESKTOP-5H: a phone registers once per app process, so one whose
  // registration the desktop lost has to be told, or push stays dead until the
  // phone app restarts.
  it.each<{ state: PushRegistrationState; capabilities: string[]; expected: boolean | undefined }>([
    { state: 'absent', capabilities: ['read-board', 'register-push'], expected: false },
    { state: 'registered', capabilities: ['read-board', 'register-push'], expected: true },
    // A file that would not read may be whole: say nothing rather than send every phone to register.
    { state: 'unknown', capabilities: ['read-board', 'register-push'], expected: undefined },
    // A device that cannot register is never asked to.
    { state: 'absent', capabilities: ['read-board'], expected: undefined },
  ])('tells the phone pushRegistered=$expected on the project list for $state with $capabilities', async ({ state, capabilities, expected }) => {
    const context = {
      projectRepo: { list: vi.fn(() => []), getById: vi.fn() },
      projectGroupRepo: { list: vi.fn(() => []) },
    } as unknown as IpcContext;
    const registrationState = vi.fn((): PushRegistrationState => state);

    const response = await handleReadBoard(fakeRequest({}), fakeSession(capabilities), context, new SubscriptionRegistry(), noSpawnProgressFeed, noQueuePlaceFeed, { registrationState });

    const listing = response.payload as { pushRegistered?: boolean };
    if (expected === undefined) expect('pushRegistered' in listing).toBe(false);
    else expect(listing.pushRegistered).toBe(expected);
    if (capabilities.includes('register-push')) expect(registrationState).toHaveBeenCalledWith('device-1');
    else expect(registrationState).not.toHaveBeenCalled();
  });

  it('rejects an unsubscribe with no projectId as a no-op success (nothing to tear down)', async () => {
    // action alone with no projectId falls through to the project-list branch
    // since there is no per-project subscription to identify.
    const context = {
      projectRepo: { list: vi.fn(() => []), getById: vi.fn() },
      projectGroupRepo: { list: vi.fn(() => []) },
    } as unknown as IpcContext;
    const response = await handleReadBoard(fakeRequest({ action: 'unsubscribe' }), fakeSession(), context, new SubscriptionRegistry(), noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);
    expect(response.ok).toBe(true);
  });

  it('rejects an unknown project id', async () => {
    const context = { projectRepo: { getById: vi.fn(() => undefined) } } as unknown as IpcContext;
    const response = await handleReadBoard(fakeRequest({ projectId: 'ghost' }), fakeSession(), context, new SubscriptionRegistry(), noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);
    expect(response.ok).toBe(false);
    expect(response.error).toMatch(/no such project/i);
  });

  it('returns a full board snapshot and subscribes to board-changed events filtered by projectId', async () => {
    let capturedListener: ((event: unknown) => void) | undefined;
    const onBoardChanged = vi.fn((listener: (event: unknown) => void) => {
      capturedListener = listener;
      return vi.fn();
    });
    const context = {
      projectRepo: { getById: vi.fn(() => ({ id: 'proj-1', name: 'Alpha', path: 'C:/projects/alpha' })) },
      boardEvents: { onBoardChanged },
      sessionManager: fakeSessionManager(),
      configManager: { getEffectiveConfig: vi.fn(() => ({ showTaskNumbers: false })) },
    } as unknown as IpcContext;
    const subscriptions = new SubscriptionRegistry();
    const session = fakeSession();

    const response = await handleReadBoard(fakeRequest({ projectId: 'proj-1' }), session, context, subscriptions, noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);

    expect(response.ok).toBe(true);
    expect(response.payload).toEqual({
      projectId: 'proj-1',
      columns: [{ id: 'lane-1', role: null, spawns_session: true }],
      // An ordinary task carries a null workflow: the key is always sent.
      // automations_disabled is a real false even though the row left the
      // column out. An absent key would read on the phone as an older desktop.
      tasks: [{
        id: 't-1', session_id: 'sess-1', spawn_progress: null, resumable: false, paused: false, paused_session_id: null, paused_by: null, pausable: false, automations_disabled: false, workflow: null,
        queue_place: null, artifacts: [], issue_links: [], start_blocked_reason: null,
      }],
      backlog: [{ id: 'b-1' }],
      projectColor: deriveProjectAccentColor('proj-1'),
      showTicketNumbers: false,
      // The config names no card switch: each reads on, its default.
      showTaskPriority: true,
      showTaskLabels: true,
      showTaskArtifacts: true,
      showTaskIssues: true,
      showTaskPullRequests: true,
      commandTerminals: [],
      commandTerminalsOffered: true,
      earlierConversationsOffered: true,
      // This device holds no start-session grant, so it is offered no open.
      resumeOnOpenOffered: false,
      // Nor upload-attachment, so no paperclip.
      attachmentsOffered: false,
      // Offered whatever the grant: grantedCapabilities tells the phone what it may do with it.
      pullRequestChecksOffered: true,
      // No scale in the config: the default one the desktop's own reader falls back to.
      priorities: DEFAULT_PRIORITY_CONFIG,
      // What the phone may do, so it can hide what it was not granted.
      grantedCapabilities: ['read-board', 'command-terminal'],
    });
    const snapshot = response.payload as { columns: object[]; tasks: object[]; backlog: object[] };
    expect(snapshot.tasks[0]).not.toHaveProperty('detail_view_state');
    expect(snapshot.columns[0]).not.toHaveProperty('handoff_context');
    expect(snapshot.backlog[0]).not.toHaveProperty('external_metadata');
    expect(subscriptions.has('board:proj-1')).toBe(true);

    // A board-changed event for a DIFFERENT project must not push.
    capturedListener?.({ projectId: 'proj-OTHER', change: 'task-updated', ids: ['x'] });
    expect(session.sendMessage).not.toHaveBeenCalled();

    // The same project's event pushes a BoardEvent.
    capturedListener?.({ projectId: 'proj-1', change: 'task-updated', ids: ['t-9'] });
    expect(session.sendMessage).toHaveBeenCalledWith({
      type: 'event',
      event: { kind: 'board', projectId: 'proj-1', taskId: 't-9', payload: { change: 'task-updated', ids: ['t-9'] } },
    });
  });

  describe('automations_disabled (protocol 0.22.0)', () => {
    it('a flip pushes a board event, and the snapshot the phone re-reads on it carries the new value', async () => {
      // The row the repository lists; the flip writes it in place, the way any
      // desktop, MCP or phone write lands before its board event.
      const row = { id: 't-1', swimlane_id: 'lane-1', session_id: null, automations_disabled: false };
      tasksList.mockReturnValue([row]);
      let capturedListener: ((event: unknown) => void) | undefined;
      const context = boardContext();
      (context.boardEvents as unknown as { onBoardChanged: unknown }).onBoardChanged = vi.fn((listener: (event: unknown) => void) => {
        capturedListener = listener;
        return vi.fn();
      });
      const session = fakeSession();
      const request = fakeRequest({ projectId: 'proj-1', view: 'full' });

      const before = await handleReadBoard(request, session, context, new SubscriptionRegistry(), noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);
      expect((before.payload as { tasks: Array<{ automations_disabled: unknown }> }).tasks[0].automations_disabled).toBe(false);

      row.automations_disabled = true;
      capturedListener?.({ projectId: 'proj-1', change: 'task-updated', ids: ['t-1'] });
      expect(session.sendMessage).toHaveBeenCalledWith({
        type: 'event',
        event: { kind: 'board', projectId: 'proj-1', taskId: 't-1', payload: { change: 'task-updated', ids: ['t-1'] } },
      });

      const after = await handleReadBoard(request, session, context, new SubscriptionRegistry(), noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);
      expect((after.payload as { tasks: Array<{ automations_disabled: unknown }> }).tasks[0].automations_disabled).toBe(true);
    });

    it('a workflow join announced with no task ids still pushes a board event', async () => {
      // `announceBoardChange` sends `ids: []` for a workflow Start; the phone
      // re-reads the whole board on any board event, so the cleared switch lands.
      let capturedListener: ((event: unknown) => void) | undefined;
      const context = boardContext();
      (context.boardEvents as unknown as { onBoardChanged: unknown }).onBoardChanged = vi.fn((listener: (event: unknown) => void) => {
        capturedListener = listener;
        return vi.fn();
      });
      const session = fakeSession();

      await handleReadBoard(fakeRequest({ projectId: 'proj-1' }), session, context, new SubscriptionRegistry(), noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);
      capturedListener?.({ projectId: 'proj-1', change: 'task-updated', ids: [] });

      expect(session.sendMessage).toHaveBeenCalledWith({
        type: 'event',
        event: { kind: 'board', projectId: 'proj-1', payload: { change: 'task-updated', ids: [] } },
      });
    });
  });

  describe('view projections (protocol 0.9.0)', () => {
    beforeEach(() => {
      tasksList.mockReturnValue([
        { id: 't-1', swimlane_id: 'lane-1', session_id: 'sess-1' },
        { id: 't-2', swimlane_id: 'lane-1', session_id: null },
        { id: 't-3', swimlane_id: 'lane-2', session_id: null },
      ]);
    });

    it("'sessions' returns only session-bearing tasks, with real per-column counts and no backlog", async () => {
      const response = await handleReadBoard(
        fakeRequest({ projectId: 'proj-1', view: 'sessions' }),
        fakeSession(),
        boardContext(),
        new SubscriptionRegistry(),
        noSpawnProgressFeed,
        noQueuePlaceFeed,
        noPushRegistrations,
      );

      const snapshot = response.payload as {
        tasks: Array<{ id: string }>;
        view: string;
        taskCountsByColumnId: Record<string, number>;
      };
      expect(snapshot.tasks.map((task) => task.id)).toEqual(['t-1']);
      expect(snapshot.view).toBe('sessions');
      // Counts describe the WHOLE column, not the filtered list - appending a
      // card to lane-1 has to land after t-2, not on top of it.
      expect(snapshot.taskCountsByColumnId).toEqual({ 'lane-1': 2, 'lane-2': 1 });
      expect(response.payload).not.toHaveProperty('backlog');
      expect(backlogList).not.toHaveBeenCalled();
    });

    it("'full' returns every task but still drops the backlog, and sends no counts", async () => {
      const response = await handleReadBoard(
        fakeRequest({ projectId: 'proj-1', view: 'full' }),
        fakeSession(),
        boardContext(),
        new SubscriptionRegistry(),
        noSpawnProgressFeed,
        noQueuePlaceFeed,
        noPushRegistrations,
      );

      const snapshot = response.payload as { tasks: Array<{ id: string }>; view: string };
      expect(snapshot.tasks.map((task) => task.id)).toEqual(['t-1', 't-2', 't-3']);
      expect(snapshot.view).toBe('full');
      expect(response.payload).not.toHaveProperty('backlog');
      expect(response.payload).not.toHaveProperty('taskCountsByColumnId');
      expect(backlogList).not.toHaveBeenCalled();
    });

    it('a request with no view keeps the pre-0.9.0 payload, backlog included', async () => {
      const response = await handleReadBoard(
        fakeRequest({ projectId: 'proj-1' }),
        fakeSession(),
        boardContext(),
        new SubscriptionRegistry(),
        noSpawnProgressFeed,
        noQueuePlaceFeed,
        noPushRegistrations,
      );

      expect(response.payload).toHaveProperty('backlog');
      expect(response.payload).not.toHaveProperty('view');
      expect(backlogList).toHaveBeenCalledTimes(1);
    });
  });

  describe('workflow facts on a task row', () => {
    // A workflow task's wire row carries the facts of its whole workflow (the
    // strip, what it waits for, its lock), read per board. Both reads of a board
    // send them: the live snapshot, and the one-shot page of archived tasks
    // (a finished workflow's tasks are archived, and still say whose they were).
    const workflowFact = {
      id: 'wf-1',
      title: 'Usage budgets',
      project_id: 'proj-1',
      state: 'running',
      color_slot: 2,
      route: ['lane-1', 'lane-2'],
      waiting_for: ['#412'],
      lock_reason: 'Moving #413 is not allowed while Usage budgets runs.',
      gate_target_id: null,
    };

    it('the live snapshot sends a workflow task\'s facts on its row and null on every other row', async () => {
      const workflowTask = { id: 't-wf', workflow_id: 'wf-1', session_id: null };
      const plainTask = { id: 't-plain', workflow_id: null, session_id: null };
      tasksList.mockReturnValue([plainTask, workflowTask]);
      workflowWireFacts.mockReturnValue(new Map([['t-wf', workflowFact]]));
      const context = boardContext();

      const response = await handleReadBoard(fakeRequest({ projectId: 'proj-1' }), fakeSession(), context, new SubscriptionRegistry(), noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);

      expect(response.ok).toBe(true);
      const rows = (response.payload as { tasks: Array<{ id: string; workflow: unknown }> }).tasks;
      expect(rows.find((row) => row.id === 't-wf')?.workflow).toEqual(workflowFact);
      expect(rows.find((row) => row.id === 't-plain')?.workflow).toBeNull();
      // Read for this board's own tasks.
      expect(workflowWireFacts).toHaveBeenCalledWith(context, 'proj-1', [plainTask, workflowTask]);
    });

    it('the archived page sends them too', async () => {
      const workflowTask = { id: 't-wf', workflow_id: 'wf-1', archived_at: '2026-09-01T00:00:00.000Z' };
      const plainTask = { id: 't-plain', workflow_id: null, archived_at: '2026-09-01T00:00:00.000Z' };
      tasksListArchivedPage.mockReturnValue({ tasks: [plainTask, workflowTask], totalCount: 2 });
      workflowWireFacts.mockReturnValue(new Map([['t-wf', workflowFact]]));
      const context = boardContext();

      const response = await handleReadBoard(fakeRequest({ projectId: 'proj-1', action: 'archived' }), fakeSession(), context, new SubscriptionRegistry(), noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);

      expect(response.ok).toBe(true);
      const page = response.payload as { archivedTasks: Array<{ id: string; workflow: unknown }>; archivedTotalCount: number };
      expect(page.archivedTotalCount).toBe(2);
      expect(page.archivedTasks.find((row) => row.id === 't-wf')?.workflow).toEqual(workflowFact);
      expect(page.archivedTasks.find((row) => row.id === 't-plain')?.workflow).toBeNull();
      expect(workflowWireFacts).toHaveBeenCalledWith(context, 'proj-1', [plainTask, workflowTask]);
    });
  });

  it('sends a column with an agent limit in the order it runs, and every other by position', async () => {
    const row = (id: string, swimlaneId: string, position: number) => ({ id, swimlane_id: swimlaneId, position, session_id: null });
    tasksList.mockReturnValue([
      row('t-paused', 'lane-limited', 0),
      row('t-queued', 'lane-limited', 4),
      row('t-running', 'lane-limited', 9),
      row('t-elsewhere', 'lane-plain', 7),
    ]);
    swimlanesList.mockReturnValue([
      { id: 'lane-limited', role: null, auto_spawn: true, max_agents: 1 },
      { id: 'lane-plain', role: null, auto_spawn: true, max_agents: null },
    ]);

    const response = await handleReadBoard(fakeRequest({ projectId: 'proj-1' }), fakeSession(), boardContext(), new SubscriptionRegistry(), noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);

    const { tasks } = response.payload as unknown as { tasks: Array<{ id: string; position: number }> };
    expect(Object.fromEntries(tasks.map((task) => [task.id, task.position])))
      .toEqual({ 't-running': 0, 't-queued': 1, 't-paused': 2, 't-elsewhere': 7 });
  });

  it('unsubscribe tears down the board subscription', async () => {
    const unsubscribe = vi.fn();
    const context = {
      projectRepo: { getById: vi.fn(() => ({ id: 'proj-1', name: 'Alpha', path: 'C:/projects/alpha' })) },
      boardEvents: { onBoardChanged: vi.fn(() => unsubscribe) },
      sessionManager: fakeSessionManager(),
      configManager: { getEffectiveConfig: vi.fn(() => ({ showTaskNumbers: true })) },
    } as unknown as IpcContext;
    const subscriptions = new SubscriptionRegistry();
    const session = fakeSession();

    await handleReadBoard(fakeRequest({ projectId: 'proj-1' }), session, context, subscriptions, noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);
    expect(subscriptions.has('board:proj-1')).toBe(true);

    const response = await handleReadBoard(fakeRequest({ projectId: 'proj-1', action: 'unsubscribe' }), session, context, subscriptions, noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);
    expect(response.ok).toBe(true);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(subscriptions.has('board:proj-1')).toBe(false);
  });

  describe('resumable on the board row (protocol 0.16.0)', () => {
    beforeEach(() => {
      swimlanesList.mockReturnValue([
        { id: 'lane-review', role: null, auto_spawn: false },
        { id: 'lane-todo', role: 'todo', auto_spawn: false },
        { id: 'lane-done', role: 'done', auto_spawn: false },
      ]);
      // A desktop pause clears session_id, so every paused task here has none:
      // the registry row is the only thing that says it is paused.
      tasksList.mockReturnValue([
        { id: 't-paused', swimlane_id: 'lane-review', session_id: null, archived_at: null },
        { id: 't-paused-todo', swimlane_id: 'lane-todo', session_id: null, archived_at: null },
        { id: 't-paused-done', swimlane_id: 'lane-done', session_id: null, archived_at: null },
        { id: 't-paused-archived', swimlane_id: 'lane-review', session_id: null, archived_at: '2026-10-01T00:00:00.000Z' },
        { id: 't-ended', swimlane_id: 'lane-review', session_id: null, archived_at: null },
        { id: 't-running', swimlane_id: 'lane-review', session_id: 'sess-run', archived_at: null },
        { id: 't-fresh', swimlane_id: 'lane-review', session_id: null, archived_at: null },
      ]);
      registryRows = [
        { id: 'sess-1', taskId: 't-paused', status: 'suspended' },
        { id: 'sess-2', taskId: 't-paused-todo', status: 'suspended' },
        { id: 'sess-3', taskId: 't-paused-done', status: 'suspended' },
        { id: 'sess-4', taskId: 't-paused-archived', status: 'suspended' },
        { id: 'sess-5', taskId: 't-ended', status: 'exited' },
        { id: 'sess-run', taskId: 't-running', status: 'running' },
        // A Command Terminal session never makes a task resumable.
        { id: 'sess-terminal', taskId: 't-fresh', status: 'suspended', transient: true },
      ];
    });

    it('is true only for a paused task in a column that offers Resume, and false otherwise', async () => {
      const response = await handleReadBoard(fakeRequest({ projectId: 'proj-1', view: 'full' }), fakeSession(), boardContext(), new SubscriptionRegistry(), noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);

      const tasks = (response.payload as { tasks: Array<{ id: string; resumable: boolean | null }> }).tasks;
      expect(Object.fromEntries(tasks.map((task) => [task.id, task.resumable]))).toEqual({
        't-paused': true,
        't-paused-todo': false,
        't-paused-done': false,
        't-paused-archived': false,
        't-ended': false,
        't-running': false,
        't-fresh': false,
      });
    });

    it("'sessions' keeps a resumable paused task, and still drops a paused task that offers no Resume", async () => {
      const response = await handleReadBoard(fakeRequest({ projectId: 'proj-1', view: 'sessions' }), fakeSession(), boardContext(), new SubscriptionRegistry(), noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);

      const snapshot = response.payload as { tasks: Array<{ id: string }>; taskCountsByColumnId: Record<string, number> };
      // t-paused stays though its session_id is null; the paused tasks in To Do
      // and Done, the ended one, and the fresh one stay out as before. The two
      // paused ones read `paused: true` (0.17.0) and still stay out, because
      // they offer no Resume.
      expect(snapshot.tasks.map((task) => task.id)).toEqual(['t-paused', 't-running']);
      // Counts still describe the whole column, not the filtered list.
      expect(snapshot.taskCountsByColumnId['lane-review']).toBe(5);
    });

    it('the archived page never offers Resume, and still reports a paused task as paused', async () => {
      tasksListArchivedPage.mockReturnValue({
        tasks: [
          { id: 't-paused-archived', swimlane_id: 'lane-done', session_id: null, archived_at: '2026-10-01T00:00:00.000Z' },
          { id: 't-ended', swimlane_id: 'lane-done', session_id: null, archived_at: '2026-10-01T00:00:00.000Z' },
        ],
        totalCount: 2,
      });

      const response = await handleReadBoard(fakeRequest({ projectId: 'proj-1', action: 'archived' }), fakeSession(), boardContext(), new SubscriptionRegistry(), noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);

      // tasks.list() leaves archived rows out, so this page is the only way a
      // completed task's paused session reaches the phone.
      const archived = (response.payload as { archivedTasks: Array<{ id: string; paused: boolean | null; paused_session_id: string | null; resumable: boolean | null }> }).archivedTasks;
      expect(archived.map((task) => ({ id: task.id, paused: task.paused, paused_session_id: task.paused_session_id, resumable: task.resumable }))).toEqual([
        { id: 't-paused-archived', paused: true, paused_session_id: 'sess-4', resumable: false },
        { id: 't-ended', paused: false, paused_session_id: null, resumable: false },
      ]);
    });
  });

  describe('paused on the board row (protocol 0.17.0)', () => {
    beforeEach(() => {
      swimlanesList.mockReturnValue([
        { id: 'lane-review', role: null, auto_spawn: false },
        { id: 'lane-todo', role: 'todo', auto_spawn: false },
        { id: 'lane-done', role: 'done', auto_spawn: false },
      ]);
      tasksList.mockReturnValue([
        { id: 't-paused', swimlane_id: 'lane-review', session_id: null, archived_at: null },
        { id: 't-paused-done', swimlane_id: 'lane-done', session_id: null, archived_at: null },
        // A move into To Do removes the task's rows, so this is a leftover row:
        // it pins that `paused` follows the row, not the column.
        { id: 't-paused-todo', swimlane_id: 'lane-todo', session_id: null, archived_at: null },
        { id: 't-paused-queued-successor', swimlane_id: 'lane-review', session_id: 'sess-next', archived_at: null },
        { id: 't-queued', swimlane_id: 'lane-review', session_id: 'sess-queued', archived_at: null },
        { id: 't-running', swimlane_id: 'lane-review', session_id: 'sess-run', archived_at: null },
        { id: 't-ended', swimlane_id: 'lane-review', session_id: null, archived_at: null },
        { id: 't-fresh', swimlane_id: 'lane-review', session_id: null, archived_at: null },
        { id: 't-terminal', swimlane_id: 'lane-review', session_id: null, archived_at: null },
      ]);
      registryRows = [
        { id: 'sess-1', taskId: 't-paused', status: 'suspended' },
        { id: 'sess-2', taskId: 't-paused-done', status: 'suspended' },
        { id: 'sess-3', taskId: 't-paused-todo', status: 'suspended' },
        // A respawn queued behind the concurrency limit: the desktop card shows
        // the queued session, not Paused.
        { id: 'sess-4', taskId: 't-paused-queued-successor', status: 'suspended' },
        { id: 'sess-next', taskId: 't-paused-queued-successor', status: 'queued' },
        { id: 'sess-queued', taskId: 't-queued', status: 'queued' },
        { id: 'sess-run', taskId: 't-running', status: 'running' },
        { id: 'sess-5', taskId: 't-ended', status: 'exited' },
        // A Command Terminal session is never a task's paused session.
        { id: 'sess-terminal', taskId: 't-terminal', status: 'suspended', transient: true },
      ];
    });

    it('follows the paused session row, not the Resume gate, and is false otherwise', async () => {
      const response = await handleReadBoard(fakeRequest({ projectId: 'proj-1', view: 'full' }), fakeSession(), boardContext(), new SubscriptionRegistry(), noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);

      const tasks = (response.payload as { tasks: Array<{ id: string; paused: boolean | null; resumable: boolean | null }> }).tasks;
      expect(Object.fromEntries(tasks.map((task) => [task.id, { paused: task.paused, resumable: task.resumable }]))).toEqual({
        't-paused': { paused: true, resumable: true },
        't-paused-done': { paused: true, resumable: false },
        't-paused-todo': { paused: true, resumable: false },
        't-paused-queued-successor': { paused: false, resumable: false },
        't-queued': { paused: false, resumable: false },
        't-running': { paused: false, resumable: false },
        't-ended': { paused: false, resumable: false },
        't-fresh': { paused: false, resumable: false },
        't-terminal': { paused: false, resumable: false },
      });
      // The Resume gate never opens on a row that is not paused.
      for (const task of tasks) {
        if (task.resumable === true) expect(task.paused).toBe(true);
      }
    });

    it('names the paused row\'s registry id exactly while the row reads paused (protocol 0.27.0)', async () => {
      const response = await handleReadBoard(fakeRequest({ projectId: 'proj-1', view: 'full' }), fakeSession(), boardContext(), new SubscriptionRegistry(), noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);

      const tasks = (response.payload as { tasks: Array<{ id: string; session_id: string | null; paused: boolean | null; paused_session_id: string | null }> }).tasks;
      expect(Object.fromEntries(tasks.map((task) => [task.id, task.paused_session_id]))).toEqual({
        't-paused': 'sess-1',
        // No column gate, as `paused` has none: a hold for a task in Done is
        // the verb's to refuse.
        't-paused-done': 'sess-2',
        't-paused-todo': 'sess-3',
        // The queued successor makes the task live, so its paused row is not named.
        't-paused-queued-successor': null,
        't-queued': null,
        't-running': null,
        't-ended': null,
        't-fresh': null,
        // A Command Terminal session is never a task's paused session.
        't-terminal': null,
      });
      for (const task of tasks) {
        expect(task.paused_session_id !== null).toBe(task.paused === true);
      }
      // session_id keeps its meaning: still null on a paused row.
      expect(tasks.find((task) => task.id === 't-paused')?.session_id).toBeNull();
    });

    it('a restart that re-registers the paused session under a new id reaches the next snapshot', async () => {
      const readPausedSessionId = async (): Promise<string | null | undefined> => {
        const response = await handleReadBoard(fakeRequest({ projectId: 'proj-1', view: 'full' }), fakeSession(), boardContext(), new SubscriptionRegistry(), noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);
        const tasks = (response.payload as { tasks: Array<{ id: string; paused_session_id: string | null }> }).tasks;
        return tasks.find((task) => task.id === 't-paused')?.paused_session_id;
      };
      expect(await readPausedSessionId()).toBe('sess-1');

      // registerSuspendedPlaceholder mints a fresh id for the same paused task,
      // and its session-changed reaches the phone as a task-updated board event.
      registryRows = registryRows.map((row) => (row.id === 'sess-1' ? { ...row, id: 'sess-placeholder-after-restart' } : row));

      expect(await readPausedSessionId()).toBe('sess-placeholder-after-restart');
    });
  });

  describe('paused_by on the board row (protocol 0.29.0)', () => {
    beforeEach(() => {
      swimlanesList.mockReturnValue([{ id: 'lane-review', role: null, auto_spawn: false }]);
      tasksList.mockReturnValue([
        { id: 't-idle', swimlane_id: 'lane-review', session_id: null, archived_at: null },
        { id: 't-held', swimlane_id: 'lane-review', session_id: null, archived_at: null },
        { id: 't-system', swimlane_id: 'lane-review', session_id: null, archived_at: null },
        { id: 't-unnamed', swimlane_id: 'lane-review', session_id: null, archived_at: null },
        { id: 't-paused-queued-successor', swimlane_id: 'lane-review', session_id: 'sess-next', archived_at: null },
        { id: 't-running', swimlane_id: 'lane-review', session_id: 'sess-run', archived_at: null },
      ]);
      registryRows = [
        { id: 'sess-idle', taskId: 't-idle', status: 'suspended', suspendedBy: 'auto' },
        { id: 'sess-held', taskId: 't-held', status: 'suspended', suspendedBy: 'user' },
        { id: 'sess-system', taskId: 't-system', status: 'suspended', suspendedBy: 'system' },
        // A move or a quit suspends the live row naming nobody.
        { id: 'sess-unnamed', taskId: 't-unnamed', status: 'suspended' },
        // The queued successor makes the task live, so its idle pause is not reported.
        { id: 'sess-old', taskId: 't-paused-queued-successor', status: 'suspended', suspendedBy: 'auto' },
        { id: 'sess-next', taskId: 't-paused-queued-successor', status: 'queued' },
        { id: 'sess-run', taskId: 't-running', status: 'running' },
      ];
    });

    it('says who paused each paused task from its paused row, and null exactly when the task is not paused', async () => {
      const response = await handleReadBoard(fakeRequest({ projectId: 'proj-1', view: 'full' }), fakeSession(), boardContext(), new SubscriptionRegistry(), noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);

      const tasks = (response.payload as { tasks: Array<{ id: string; paused: boolean | null; paused_by: string | null }> }).tasks;
      expect(Object.fromEntries(tasks.map((task) => [task.id, task.paused_by]))).toEqual({
        't-idle': 'idle',
        't-held': 'held',
        't-system': 'system',
        't-unnamed': 'system',
        't-paused-queued-successor': null,
        't-running': null,
      });
      for (const task of tasks) {
        expect(task.paused_by !== null).toBe(task.paused === true);
      }
    });

    it('keeps who paused across a restart, which re-registers the paused row under a new id', async () => {
      registryRows = registryRows.map((row) => (row.id === 'sess-idle' ? { ...row, id: 'sess-placeholder-after-restart' } : row));
      const response = await handleReadBoard(fakeRequest({ projectId: 'proj-1', view: 'full' }), fakeSession(), boardContext(), new SubscriptionRegistry(), noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);

      const idle = (response.payload as { tasks: Array<{ id: string; paused_session_id: string | null; paused_by: string | null }> }).tasks
        .find((task) => task.id === 't-idle');
      expect(idle).toMatchObject({ paused_session_id: 'sess-placeholder-after-restart', paused_by: 'idle' });
    });

    it('reads who paused from the later paused row when a task holds two, the row paused_session_id names', async () => {
      tasksList.mockReturnValue([
        { id: 't-two', swimlane_id: 'lane-review', session_id: null, archived_at: null },
      ]);
      registryRows = [
        { id: 'sess-a', taskId: 't-two', status: 'suspended', suspendedBy: 'user' },
        { id: 'sess-b', taskId: 't-two', status: 'suspended', suspendedBy: 'auto' },
      ];
      const response = await handleReadBoard(fakeRequest({ projectId: 'proj-1', view: 'full' }), fakeSession(), boardContext(), new SubscriptionRegistry(), noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);

      const two = (response.payload as { tasks: Array<{ id: string; paused_session_id: string | null; paused_by: string | null }> }).tasks
        .find((task) => task.id === 't-two');
      // taskSessionStatesOf maps a task holding two paused rows to the later one.
      expect(two).toMatchObject({ paused_session_id: 'sess-b', paused_by: 'idle' });
    });
  });

  it('carries the card Priority and Labels switches on the snapshot, each key on its own (protocol 0.29.0)', async () => {
    const readSwitches = async (showTaskPriority: boolean, showTaskLabels: boolean) => {
      const context = boardContext();
      (context.configManager as unknown as { getEffectiveConfig: unknown }).getEffectiveConfig = vi.fn(() => ({
        showTaskNumbers: true,
        showTaskPriority,
        showTaskLabels,
      }));
      const response = await handleReadBoard(fakeRequest({ projectId: 'proj-1', view: 'sessions' }), fakeSession(), context, new SubscriptionRegistry(), noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);
      const snapshot = response.payload as { showTaskPriority?: boolean; showTaskLabels?: boolean };
      return { showTaskPriority: snapshot.showTaskPriority, showTaskLabels: snapshot.showTaskLabels };
    };

    expect(await readSwitches(false, true)).toEqual({ showTaskPriority: false, showTaskLabels: true });
    expect(await readSwitches(true, false)).toEqual({ showTaskPriority: true, showTaskLabels: false });
  });

  it.each(['showTaskArtifacts', 'showTaskIssues', 'showTaskPullRequests'] as const)(
    'carries the %s switch on the snapshot: false on its own, and true when the config leaves it unset',
    async (switchKey) => {
      const readSwitches = async (config: Record<string, boolean>) => {
        const context = boardContext();
        (context.configManager as unknown as { getEffectiveConfig: unknown }).getEffectiveConfig = vi.fn(() => config);
        const response = await handleReadBoard(fakeRequest({ projectId: 'proj-1', view: 'sessions' }), fakeSession(), context, new SubscriptionRegistry(), noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);
        const snapshot = response.payload as Record<string, boolean | undefined>;
        return {
          showTaskArtifacts: snapshot.showTaskArtifacts,
          showTaskIssues: snapshot.showTaskIssues,
          showTaskPullRequests: snapshot.showTaskPullRequests,
        };
      };

      const allSwitches = ['showTaskArtifacts', 'showTaskIssues', 'showTaskPullRequests'] as const;
      const expectedWhenOnlyThisIsFalse = Object.fromEntries(allSwitches.map((key) => [key, key !== switchKey]));
      expect(await readSwitches({ [switchKey]: false })).toEqual(expectedWhenOnlyThisIsFalse);
      expect(await readSwitches({ [switchKey]: true })).toEqual({ showTaskArtifacts: true, showTaskIssues: true, showTaskPullRequests: true });
    },
  );

  describe('pausable on the board row (protocol 0.18.0)', () => {
    beforeEach(() => {
      swimlanesList.mockReturnValue([
        { id: 'lane-review', role: null, auto_spawn: false },
        { id: 'lane-todo', role: 'todo', auto_spawn: false },
        { id: 'lane-done', role: 'done', auto_spawn: false },
      ]);
      tasksList.mockReturnValue([
        { id: 't-running', swimlane_id: 'lane-review', session_id: 'sess-run', archived_at: null },
        { id: 't-queued', swimlane_id: 'lane-review', session_id: 'sess-queued', archived_at: null },
        // A live PTY the task's pointer lost: the pause reconciles and re-links
        // it, so it is pausable though session_id is null.
        { id: 't-running-lost-pointer', swimlane_id: 'lane-review', session_id: null, archived_at: null },
        { id: 't-paused', swimlane_id: 'lane-review', session_id: null, archived_at: null },
        { id: 't-paused-queued-successor', swimlane_id: 'lane-review', session_id: 'sess-next', archived_at: null },
        { id: 't-ended', swimlane_id: 'lane-review', session_id: null, archived_at: null },
        { id: 't-fresh', swimlane_id: 'lane-review', session_id: null, archived_at: null },
        // To Do hides Pause on the desktop. A move into To Do tears the session
        // down, so this row pins the column gate, not a reachable state.
        { id: 't-live-todo', swimlane_id: 'lane-todo', session_id: 'sess-todo', archived_at: null },
        // Done and archived keep Pause, as the desktop does: a Done move whose
        // suspend failed leaves exactly this, and Pause is the only stop for it.
        { id: 't-live-done', swimlane_id: 'lane-done', session_id: 'sess-done', archived_at: null },
        { id: 't-live-archived', swimlane_id: 'lane-done', session_id: 'sess-archived', archived_at: '2026-10-01T00:00:00.000Z' },
      ]);
      registryRows = [
        { id: 'sess-run', taskId: 't-running', status: 'running' },
        { id: 'sess-queued', taskId: 't-queued', status: 'queued' },
        { id: 'sess-lost', taskId: 't-running-lost-pointer', status: 'running' },
        { id: 'sess-1', taskId: 't-paused', status: 'suspended' },
        { id: 'sess-2', taskId: 't-paused-queued-successor', status: 'suspended' },
        { id: 'sess-next', taskId: 't-paused-queued-successor', status: 'queued' },
        { id: 'sess-3', taskId: 't-ended', status: 'exited' },
        { id: 'sess-todo', taskId: 't-live-todo', status: 'running' },
        { id: 'sess-done', taskId: 't-live-done', status: 'running' },
        { id: 'sess-archived', taskId: 't-live-archived', status: 'running' },
      ];
    });

    it('is true for a live session outside To Do, Done and archived included, and false otherwise', async () => {
      const response = await handleReadBoard(fakeRequest({ projectId: 'proj-1', view: 'full' }), fakeSession(), boardContext(), new SubscriptionRegistry(), noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);

      const tasks = (response.payload as { tasks: Array<{ id: string; paused: boolean | null; pausable: boolean | null }> }).tasks;
      expect(Object.fromEntries(tasks.map((task) => [task.id, task.pausable]))).toEqual({
        't-running': true,
        't-queued': true,
        't-running-lost-pointer': true,
        't-paused': false,
        // The queued successor is live, so the task offers Pause and is not paused.
        't-paused-queued-successor': true,
        't-ended': false,
        't-fresh': false,
        't-live-todo': false,
        't-live-done': true,
        't-live-archived': true,
      });
      // One registry scan: a paused task has no live session to pause.
      for (const task of tasks) {
        if (task.paused === true) expect(task.pausable).toBe(false);
      }
    });

    it('stays false while a spawn label is up and no session is live', async () => {
      // The desktop card shows Pause here, but its click only cancels an
      // in-flight resume or start; pause-session refuses a task with no live
      // session, so the row promises nothing.
      emitSpawnWaiting(fakeWindow(), 't-fresh', 2);
      emitSpawnWaiting(fakeWindow(), 't-paused', 1);

      const response = await handleReadBoard(fakeRequest({ projectId: 'proj-1', view: 'full' }), fakeSession(), boardContext(), new SubscriptionRegistry(), noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);

      const tasks = (response.payload as { tasks: Array<{ id: string; spawn_progress: string | null; pausable: boolean | null }> }).tasks;
      const byId = Object.fromEntries(tasks.map((task) => [task.id, task]));
      expect(byId['t-fresh'].spawn_progress).not.toBeNull();
      expect(byId['t-fresh'].pausable).toBe(false);
      expect(byId['t-paused'].spawn_progress).not.toBeNull();
      expect(byId['t-paused'].pausable).toBe(false);
    });
  });

  describe('spawn progress (protocol 0.16.0)', () => {
    beforeEach(() => {
      tasksList.mockReturnValue([
        { id: 't-1', swimlane_id: 'lane-1', session_id: 'sess-1' },
        { id: 't-2', swimlane_id: 'lane-1', session_id: null },
        { id: 't-3', swimlane_id: 'lane-2', session_id: null },
      ]);
    });

    it('each task carries its in-flight label exactly as the card shows it, and null otherwise', async () => {
      emitSpawnProgress(fakeWindow(), 't-2', 'creating-worktree');
      emitSpawnWaiting(fakeWindow(), 't-3', 2);

      const response = await handleReadBoard(fakeRequest({ projectId: 'proj-1', view: 'full' }), fakeSession(), boardContext(), new SubscriptionRegistry(), noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);

      const tasks = (response.payload as { tasks: Array<{ id: string; spawn_progress: string | null }> }).tasks;
      expect(tasks.map((task) => [task.id, task.spawn_progress])).toEqual([
        ['t-1', null],
        ['t-2', 'Creating worktree...'],
        ['t-3', 'Waiting (2 ahead)'],
      ]);
    });

    it("'sessions' keeps a session-less task while a label is in flight, and still drops one without", async () => {
      // A respawn nulls session_id for the whole gap its label describes.
      emitSpawnProgress(fakeWindow(), 't-2', 'switching-model');

      const response = await handleReadBoard(fakeRequest({ projectId: 'proj-1', view: 'sessions' }), fakeSession(), boardContext(), new SubscriptionRegistry(), noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);

      const snapshot = response.payload as { tasks: Array<{ id: string }>; taskCountsByColumnId: Record<string, number> };
      expect(snapshot.tasks.map((task) => task.id)).toEqual(['t-1', 't-2']);
      expect(snapshot.taskCountsByColumnId).toEqual({ 'lane-1': 2, 'lane-2': 1 });
    });

    it.each([
      ['only ANSI escape codes', '\u001b[31m\u001b[0m'],
      ['only whitespace and line breaks', ' \t\r\n '],
      ['only invisible format characters', '​⁠﻿'],
    ])("'sessions' drops a session-less task whose in-flight label sanitizes to nothing (%s)", async (_description, rawLabel) => {
      // A label that is text on the desktop but nothing on the wire: the phone
      // reads spawn_progress null as "no spawn in flight", so the card has
      // nothing to say and the filter must judge the mapped row, not the raw
      // label.
      createProgressCallback(fakeWindow(), 't-2')(rawLabel);
      emitSpawnProgress(fakeWindow(), 't-3', 'creating-worktree');
      // Guards against a vacuous pass: the raw label really is in flight, so
      // only the sanitizer stands between it and the phone.
      expect(getInFlightSpawnProgress()['t-2']).toBe(rawLabel);

      const response = await handleReadBoard(fakeRequest({ projectId: 'proj-1', view: 'sessions' }), fakeSession(), boardContext(), new SubscriptionRegistry(), noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);

      const snapshot = response.payload as { tasks: Array<{ id: string; spawn_progress: string | null }>; taskCountsByColumnId: Record<string, number> };
      // t-2 is dropped; t-3, with a real label in flight, still stays.
      expect(snapshot.tasks.map((task) => [task.id, task.spawn_progress])).toEqual([
        ['t-1', null],
        ['t-3', 'Creating worktree...'],
      ]);
      // Counts still describe the whole column, dropped task included.
      expect(snapshot.taskCountsByColumnId).toEqual({ 'lane-1': 2, 'lane-2': 1 });
    });

    it('the archived page carries a restore label too', async () => {
      tasksListArchivedPage.mockReturnValue({ tasks: [{ id: 't-done', swimlane_id: 'lane-done', session_id: null }], totalCount: 1 });
      emitSpawnProgress(fakeWindow(), 't-done', 'resuming');

      const response = await handleReadBoard(fakeRequest({ projectId: 'proj-1', action: 'archived' }), fakeSession(), boardContext(), new SubscriptionRegistry(), noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);

      const archived = (response.payload as { archivedTasks: Array<{ spawn_progress: string | null }> }).archivedTasks;
      expect(archived[0].spawn_progress).toBe('Resuming session...');
    });

    it("a label change for this project's task sends task-updated; another project's sends nothing", async () => {
      const { feed, fire } = controllableSpawnProgressFeed();
      const session = fakeSession();
      await handleReadBoard(fakeRequest({ projectId: 'proj-1' }), session, boardContext(), new SubscriptionRegistry(), feed, noQueuePlaceFeed, noPushRegistrations);

      fire('proj-OTHER', 't-x');
      expect(session.sendMessage).not.toHaveBeenCalled();

      fire('proj-1', 't-2');
      expect(session.sendMessage).toHaveBeenCalledWith({
        type: 'event',
        event: { kind: 'board', projectId: 'proj-1', taskId: 't-2', payload: { change: 'task-updated', ids: ['t-2'] } },
      });
    });

    it('unsubscribe and a re-subscribe both release the feed listener', async () => {
      const first = controllableSpawnProgressFeed();
      const subscriptions = new SubscriptionRegistry();
      const session = fakeSession();
      const context = boardContext();
      await handleReadBoard(fakeRequest({ projectId: 'proj-1' }), session, context, subscriptions, first.feed, noQueuePlaceFeed, noPushRegistrations);

      // The phone re-reads the board after an event, replacing the subscription.
      const second = controllableSpawnProgressFeed();
      await handleReadBoard(fakeRequest({ projectId: 'proj-1' }), session, context, subscriptions, second.feed, noQueuePlaceFeed, noPushRegistrations);
      expect(first.release).toHaveBeenCalledTimes(1);

      await handleReadBoard(fakeRequest({ projectId: 'proj-1', action: 'unsubscribe' }), session, context, subscriptions, second.feed, noQueuePlaceFeed, noPushRegistrations);
      expect(second.release).toHaveBeenCalledTimes(1);
    });
  });

  describe('queue place feed forwarding', () => {
    it("a queue change for this project sends one task-updated naming the first id; another project's sends nothing", async () => {
      const { feed, fire } = controllableQueuePlaceFeed();
      const session = fakeSession();
      await handleReadBoard(fakeRequest({ projectId: 'proj-1' }), session, boardContext(), new SubscriptionRegistry(), noSpawnProgressFeed, feed, noPushRegistrations);

      fire('proj-OTHER', ['t-x']);
      expect(session.sendMessage).not.toHaveBeenCalled();

      fire('proj-1', ['t-2', 't-3']);
      expect(session.sendMessage).toHaveBeenCalledTimes(1);
      expect(session.sendMessage).toHaveBeenCalledWith({
        type: 'event',
        event: { kind: 'board', projectId: 'proj-1', taskId: 't-2', payload: { change: 'task-updated', ids: ['t-2', 't-3'] } },
      });
    });

    it('unsubscribe and a re-subscribe both release the queue feed listener', async () => {
      const first = controllableQueuePlaceFeed();
      const subscriptions = new SubscriptionRegistry();
      const session = fakeSession();
      const context = boardContext();
      await handleReadBoard(fakeRequest({ projectId: 'proj-1' }), session, context, subscriptions, noSpawnProgressFeed, first.feed, noPushRegistrations);

      const second = controllableQueuePlaceFeed();
      await handleReadBoard(fakeRequest({ projectId: 'proj-1' }), session, context, subscriptions, noSpawnProgressFeed, second.feed, noPushRegistrations);
      expect(first.release).toHaveBeenCalledTimes(1);

      await handleReadBoard(fakeRequest({ projectId: 'proj-1', action: 'unsubscribe' }), session, context, subscriptions, noSpawnProgressFeed, second.feed, noPushRegistrations);
      expect(second.release).toHaveBeenCalledTimes(1);
    });
  });

  describe('startBlockedReasonsOf', () => {
    type Row = Parameters<typeof startBlockedReasonsOf>[0][number];
    const row = (taskId: string, status: Row['status'], startBlockedReason?: Row['startBlockedReason'], transient = false): Row =>
      ({ taskId, status, transient, startBlockedReason: startBlockedReason ?? null });
    const reasonFor = (rows: Row[], liveTaskIds: string[] = []) => startBlockedReasonsOf(rows, new Set(liveTaskIds)).get('t-1');

    it('a suspended row with no reason listed before an exited row with one yields no reason', () => {
      expect(reasonFor([row('t-1', 'suspended'), row('t-1', 'exited', 'spawn-failed')])).toBeUndefined();
    });

    it('a suspended row with a reason listed before an exited row with another yields the suspended reason', () => {
      expect(reasonFor([row('t-1', 'suspended', 'worktree-missing'), row('t-1', 'exited', 'spawn-failed')])).toBe('worktree-missing');
    });

    it('with two suspended rows the last wins: a later row with no reason clears an earlier reason', () => {
      expect(reasonFor([row('t-1', 'suspended', 'worktree-missing'), row('t-1', 'suspended')])).toBeUndefined();
    });

    it('with two suspended rows the last wins: a later reason replaces an earlier absence', () => {
      expect(reasonFor([row('t-1', 'suspended'), row('t-1', 'suspended', 'folder-missing')])).toBe('folder-missing');
    });

    it('a transient suspended row is ignored', () => {
      expect(reasonFor([row('t-1', 'suspended', 'worktree-missing', true)])).toBeUndefined();
    });

    it('a task with a live session has no reason', () => {
      expect(reasonFor([row('t-1', 'suspended', 'worktree-missing')], ['t-1'])).toBeUndefined();
    });
  });

  describe('Command Terminals (protocol 0.20.0)', () => {
    beforeEach(() => {
      registryRows = [
        { id: 'term-2', taskId: 'uuid-2', status: 'running', transient: true, projectId: 'proj-1', commandTerminalSlot: 'slot-2', commandTerminalLabel: null },
        { id: 'term-1', taskId: 'uuid-1', status: 'running', transient: true, projectId: 'proj-1', commandTerminalSlot: 'slot-1', commandTerminalLabel: 'Audit Unused Feature Flags' },
        // Another project's terminal, and a task's agent: neither is listed.
        { id: 'term-other', taskId: 'uuid-3', status: 'running', transient: true, projectId: 'proj-OTHER', commandTerminalSlot: 'slot-1', commandTerminalLabel: null },
        { id: 'sess-1', taskId: 't-1', status: 'running', projectId: 'proj-1' },
      ];
      activityStates = { 'term-1': 'permission', 'term-2': 'thinking' };
      activityReasons = { 'term-1': { kind: 'permission', since: 1234 }, 'term-2': { kind: 'tool', pendingCount: 1, currentTool: 'Bash' } };
    });

    it.each(['full', 'sessions'] as const)("the '%s' view lists the project's live terminals by slot, with name and activity", async (view) => {
      const response = await handleReadBoard(fakeRequest({ projectId: 'proj-1', view }), fakeSession(), boardContext(), new SubscriptionRegistry(), noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);
      const snapshot = response.payload as { commandTerminals: unknown[]; commandTerminalsOffered: boolean };
      expect(snapshot.commandTerminals).toEqual([
        {
          sessionId: 'term-1',
          projectId: 'proj-1',
          slot: 1,
          name: 'Audit Unused Feature Flags',
          named: true,
          activity: { state: 'permission', reason: { kind: 'permission', since: 1234 } },
        },
        {
          sessionId: 'term-2',
          projectId: 'proj-1',
          slot: 2,
          name: 'Command Terminal 2',
          named: false,
          activity: { state: 'thinking', reason: { kind: 'tool', pendingCount: 1, currentTool: 'Bash' } },
        },
      ]);
      expect(snapshot.commandTerminalsOffered).toBe(true);
    });

    it('a workflow\'s own agent is never listed as a terminal: it is transient, but no Command Terminal', async () => {
      // A slot is set on purpose, so only the owner check can keep it off the list.
      registryRows = [{ id: 'workflow-agent', taskId: 'workflow-1', workflowId: 'workflow-1', status: 'running', transient: true, projectId: 'proj-1', commandTerminalSlot: 'slot-1' }];
      const response = await handleReadBoard(fakeRequest({ projectId: 'proj-1', view: 'full' }), fakeSession(), boardContext(), new SubscriptionRegistry(), noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);
      expect((response.payload as { commandTerminals: unknown[] }).commandTerminals).toEqual([]);
    });

    it('a terminal that is not running is not listed', async () => {
      registryRows = [{ id: 'term-1', taskId: 'uuid-1', status: 'exited', transient: true, projectId: 'proj-1', commandTerminalSlot: 'slot-1' }];
      const response = await handleReadBoard(fakeRequest({ projectId: 'proj-1', view: 'full' }), fakeSession(), boardContext(), new SubscriptionRegistry(), noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);
      expect((response.payload as { commandTerminals: unknown[] }).commandTerminals).toEqual([]);
    });

    it('a queued terminal is listed, since it already holds its slot against the cap', async () => {
      registryRows = [{ id: 'term-3', taskId: 'uuid-3', status: 'queued', transient: true, projectId: 'proj-1', commandTerminalSlot: 'slot-3', commandTerminalLabel: null }];
      activityStates = {};
      activityReasons = {};
      const response = await handleReadBoard(fakeRequest({ projectId: 'proj-1', view: 'sessions' }), fakeSession(), boardContext(), new SubscriptionRegistry(), noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);
      expect((response.payload as { commandTerminals: unknown[] }).commandTerminals).toEqual([
        { sessionId: 'term-3', projectId: 'proj-1', slot: 3, name: 'Command Terminal 3', named: false, activity: { state: null, reason: null } },
      ]);
    });

    it('offers the verb, and its Earlier actions, only to a device that holds it', async () => {
      const response = await handleReadBoard(
        fakeRequest({ projectId: 'proj-1', view: 'full' }),
        fakeSession(['read-board']),
        boardContext(),
        new SubscriptionRegistry(),
        noSpawnProgressFeed,
        noQueuePlaceFeed,
        noPushRegistrations,
      );
      const snapshot = response.payload as { commandTerminalsOffered: boolean; earlierConversationsOffered: boolean };
      expect(snapshot.commandTerminalsOffered).toBe(false);
      expect(snapshot.earlierConversationsOffered).toBe(false);
    });

    it.each(['full', 'sessions'] as const)("the '%s' view tells a device that holds the verb it may list and resume earlier conversations", async (view) => {
      const response = await handleReadBoard(fakeRequest({ projectId: 'proj-1', view }), fakeSession(), boardContext(), new SubscriptionRegistry(), noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);
      expect((response.payload as { earlierConversationsOffered: boolean }).earlierConversationsOffered).toBe(true);
    });

    it('a Command Terminal change reaches the phone by session id, with no task id on the envelope', async () => {
      let capturedListener: ((event: unknown) => void) | undefined;
      const context = {
        ...boardContext(),
        boardEvents: {
          onBoardChanged: vi.fn((listener: (event: unknown) => void) => {
            capturedListener = listener;
            return vi.fn();
          }),
        },
      } as unknown as IpcContext;
      const session = fakeSession();
      await handleReadBoard(fakeRequest({ projectId: 'proj-1', view: 'sessions' }), session, context, new SubscriptionRegistry(), noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);

      capturedListener?.({ projectId: 'proj-1', change: 'command-terminals-changed', ids: ['term-1'] });
      expect(session.sendMessage).toHaveBeenCalledWith({
        type: 'event',
        event: { kind: 'board', projectId: 'proj-1', payload: { change: 'command-terminals-changed', ids: ['term-1'] } },
      });
    });
  });

  describe('card parity on the snapshot (protocol 0.28.0)', () => {
    type SnapshotTask = { id: string; queue_place: unknown; start_blocked_reason: unknown; artifacts: unknown; issue_links: unknown };
    const tasksOf = (payload: unknown): Map<string, SnapshotTask> =>
      new Map((payload as { tasks: SnapshotTask[] }).tasks.map((task) => [task.id, task]));
    const queued = (taskId: string, sessionId: string, projectId = 'proj-1') =>
      ({ sessionId, taskId, projectId, projectName: 'Alpha', title: `Task ${taskId}`, displayId: 1 });

    function contextWithConfig(config: Record<string, unknown>): IpcContext {
      return { ...boardContext(), configManager: { getEffectiveConfig: vi.fn(() => config) } } as unknown as IpcContext;
    }

    it('places a queued task in its column line, and one past the column in the agent line, as the desktop card reads them', async () => {
      tasksList.mockReturnValue([{ id: 't-merge-1' }, { id: 't-merge-2' }, { id: 't-free' }, { id: 't-idle' }]);
      const mergeLine = { projectId: 'proj-1', swimlaneId: 'lane-merge', columnName: 'Merge', maxAgents: 1, holders: [queued('t-holder', 'sess-holder')], waiting: [queued('t-merge-1', 'sess-m1'), queued('t-merge-2', 'sess-m2')] };
      queueSnapshot = { columns: [mergeLine], global: [queued('t-merge-1', 'sess-m1'), queued('t-free', 'sess-free'), queued('t-merge-2', 'sess-m2')] };

      const response = await handleReadBoard(fakeRequest({ projectId: 'proj-1' }), fakeSession(), contextWithConfig({ agent: { maxConcurrentSessions: 4 } }), new SubscriptionRegistry(), noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);
      const tasks = tasksOf(response.payload);

      expect(tasks.get('t-merge-1')?.queue_place).toEqual({ kind: 'column', position: 1, total: 2, column_name: 'Merge', max_agents: 1 });
      expect(tasks.get('t-merge-2')?.queue_place).toEqual({ kind: 'column', position: 2, total: 2, column_name: 'Merge', max_agents: 1 });
      // The column holds both Merge tasks back, so the agent line skips them.
      expect(tasks.get('t-free')?.queue_place).toEqual({ kind: 'global', position: 1, total: 1, column_name: null, max_agents: 4 });
      expect(tasks.get('t-idle')?.queue_place).toBeNull();
    });

    it('sends no agent cap while the Agent queue switch is off, as null rather than the kept number', async () => {
      // #1409: off means no limit, and the number stays in config for when it comes back on.
      tasksList.mockReturnValue([{ id: 't-free' }]);
      queueSnapshot = { columns: [], global: [queued('t-free', 'sess-free')] };

      const response = await handleReadBoard(fakeRequest({ projectId: 'proj-1' }), fakeSession(), contextWithConfig({ agent: { maxConcurrentSessionsEnabled: false, maxConcurrentSessions: 4 } }), new SubscriptionRegistry(), noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);

      expect(tasksOf(response.payload).get('t-free')?.queue_place).toEqual({ kind: 'global', position: 1, total: 1, column_name: null, max_agents: null });
    });

    it("carries the reason a paused or ended session's start never reached an agent, and none for a live task", async () => {
      tasksList.mockReturnValue([{ id: 't-gone' }, { id: 't-failed' }, { id: 't-live' }, { id: 't-paused-ok' }]);
      registryRows = [
        { id: 'sess-gone', taskId: 't-gone', status: 'suspended', startBlockedReason: 'worktree-missing' },
        { id: 'sess-failed', taskId: 't-failed', status: 'exited', startBlockedReason: 'spawn-failed' },
        // A queued respawn behind a blocked pause shows the queued session, not the reason.
        { id: 'sess-live-old', taskId: 't-live', status: 'suspended', startBlockedReason: 'never-started' },
        { id: 'sess-live', taskId: 't-live', status: 'queued' },
        // The paused row the card shows reached its agent, whatever an older ended row says.
        { id: 'sess-old-exit', taskId: 't-paused-ok', status: 'exited', startBlockedReason: 'spawn-failed' },
        { id: 'sess-paused', taskId: 't-paused-ok', status: 'suspended', startBlockedReason: null },
      ];

      const response = await handleReadBoard(fakeRequest({ projectId: 'proj-1' }), fakeSession(), boardContext(), new SubscriptionRegistry(), noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);
      const tasks = tasksOf(response.payload);

      expect(tasks.get('t-gone')?.start_blocked_reason).toBe('worktree-missing');
      expect(tasks.get('t-failed')?.start_blocked_reason).toBe('spawn-failed');
      expect(tasks.get('t-live')?.start_blocked_reason).toBeNull();
      expect(tasks.get('t-paused-ok')?.start_blocked_reason).toBeNull();
    });

    it('a global place has a null max_agents when the config sets no agent cap', async () => {
      tasksList.mockReturnValue([{ id: 't-free' }]);
      queueSnapshot = { columns: [], global: [queued('t-free', 'sess-free')] };

      const response = await handleReadBoard(fakeRequest({ projectId: 'proj-1' }), fakeSession(), contextWithConfig({}), new SubscriptionRegistry(), noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);

      expect(tasksOf(response.payload).get('t-free')?.queue_place).toEqual({ kind: 'global', position: 1, total: 1, column_name: null, max_agents: null });
    });

    it("sends the project's priority scale, and the default one when the project has none", async () => {
      const scale = [{ label: 'Whenever', color: '#6b7280' }, { label: 'Soon', color: '#ef4444' }];
      const withScale = await handleReadBoard(fakeRequest({ projectId: 'proj-1' }), fakeSession(), contextWithConfig({ backlog: { priorities: scale } }), new SubscriptionRegistry(), noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);
      expect((withScale.payload as { priorities: unknown }).priorities).toEqual(scale);

      const emptyScale = await handleReadBoard(fakeRequest({ projectId: 'proj-1' }), fakeSession(), contextWithConfig({ backlog: { priorities: [] } }), new SubscriptionRegistry(), noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);
      expect((emptyScale.payload as { priorities: unknown }).priorities).toEqual(DEFAULT_PRIORITY_CONFIG);
    });

    it("carries a task's links by the name its chip shows", async () => {
      tasksList.mockReturnValue([{ id: 't-design', artifacts: [{ url: 'https://example.com/review', name: 'Design review', source: 'agent', added_at: '2026-11-11T00:00:00.000Z' }] }]);

      const response = await handleReadBoard(fakeRequest({ projectId: 'proj-1' }), fakeSession(), boardContext(), new SubscriptionRegistry(), noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);

      expect(tasksOf(response.payload).get('t-design')?.artifacts).toEqual([{ url: 'https://example.com/review', name: 'Design review' }]);
    });

    it("carries a task's issue links in the order its card draws them", async () => {
      tasksList.mockReturnValue([{
        id: 't-issues',
        issue_links: [
          { url: 'https://github.com/acme/app/issues/42', tracker: 'github', issue_id: '42', display_id: '#42', repository: 'acme/app', title: 'Crash on save' },
          { url: 'https://github.com/other/repo/pull/12', tracker: 'github', issue_id: '12', display_id: '#12', repository: 'other/repo', title: null },
        ],
      }]);

      const response = await handleReadBoard(fakeRequest({ projectId: 'proj-1' }), fakeSession(), boardContext(), new SubscriptionRegistry(), noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);

      expect(tasksOf(response.payload).get('t-issues')?.issue_links).toEqual([
        { url: 'https://github.com/acme/app/issues/42', tracker: 'github', display_id: '#42', title: 'Crash on save' },
        { url: 'https://github.com/other/repo/pull/12', tracker: 'github', display_id: '#12', title: null },
      ]);
    });

    it.each(['full', 'sessions'] as const)("the '%s' view offers an open's resume only to a device that holds start-session", async (view) => {
      const granted = await handleReadBoard(fakeRequest({ projectId: 'proj-1', view }), fakeSession(['read-board', 'start-session']), boardContext(), new SubscriptionRegistry(), noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);
      expect((granted.payload as { resumeOnOpenOffered: boolean }).resumeOnOpenOffered).toBe(true);

      const notGranted = await handleReadBoard(fakeRequest({ projectId: 'proj-1', view }), fakeSession(['read-board']), boardContext(), new SubscriptionRegistry(), noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);
      expect((notGranted.payload as { resumeOnOpenOffered: boolean }).resumeOnOpenOffered).toBe(false);
    });

    it.each(['full', 'sessions'] as const)("the '%s' view offers the paperclip only to a device that holds upload-attachment", async (view) => {
      const granted = await handleReadBoard(fakeRequest({ projectId: 'proj-1', view }), fakeSession(['read-board', 'upload-attachment']), boardContext(), new SubscriptionRegistry(), noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);
      expect((granted.payload as { attachmentsOffered: boolean }).attachmentsOffered).toBe(true);

      const notGranted = await handleReadBoard(fakeRequest({ projectId: 'proj-1', view }), fakeSession(['read-board']), boardContext(), new SubscriptionRegistry(), noSpawnProgressFeed, noQueuePlaceFeed, noPushRegistrations);
      expect((notGranted.payload as { attachmentsOffered: boolean }).attachmentsOffered).toBe(false);
    });
  });
});
