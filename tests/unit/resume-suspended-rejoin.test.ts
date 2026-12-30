/**
 * Startup recovery and an agent a quit left running on a host (#913), against a real database.
 *
 * A quit leaves a remote agent running, so at the next launch its session record is still `running`. The
 * recovery used to read every `running` record as a crash's leftover, orphan it and resume the
 * conversation, which beside an agent still on the host runs two in one worktree.
 *
 * What a user loses if it breaks: two agents editing one worktree at once, or an agent that kept working
 * overnight and is then abandoned as a crashed one.
 *
 * Real SQLite, because the question is which rows `getRunningRemote` and `markRunningAsOrphanedExcluding`
 * touch, and a mock that matches SQL text would only say a statement was issued.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';

const holder = vi.hoisted(() => ({
  database: null as unknown,
  /**
   * A ready preparation for the cases that must reach the spawn. Null runs the real preparation.
   * Partial on purpose: `sessionManager.spawn` is a mock, so it carries only what the resume reads
   * before that call, not every `PreparedSpawn` field.
   */
  preparedSpawn: null as null | ((input: { task: { id: string }; cwd: string }) => unknown),
}));

vi.mock('electron', () => ({ app: { isPackaged: false } }));
vi.mock('../../src/main/db/database', () => ({ getProjectDb: () => holder.database }));
vi.mock('../../src/main/shutdown-state', () => ({ isShuttingDown: vi.fn(() => false) }));
vi.mock('../../src/main/transition-engine/session-startup/prepare-spawn', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/transition-engine/session-startup/prepare-spawn')>();
  return {
    ...actual,
    prepareAgentSpawn: vi.fn((input: Parameters<typeof actual.prepareAgentSpawn>[0]) => (
      holder.preparedSpawn ? Promise.resolve(holder.preparedSpawn(input)) : actual.prepareAgentSpawn(input)
    )),
  };
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runProjectMigrations } from '../../src/main/db/migrations/project-schema';
import { SessionRepository } from '../../src/main/db/repositories/session-repository';
import { SwimlaneRepository } from '../../src/main/db/repositories/swimlane-repository';
import { TaskRepository } from '../../src/main/db/repositories/task-repository';
import { agentRegistry } from '../../src/main/agent/agent-registry';
import { serializeCliTarget } from '../../src/main/agent/shared/cli-target';
import { setRemoteLaunchResolver } from '../../src/main/remote/remote-launch';
import { resumeSuspendedSessions } from '../../src/main/transition-engine/session-startup/resume-suspended';
import { autoSpawnTasks } from '../../src/main/transition-engine/session-startup/auto-spawn';
import { prepareAgentSpawn } from '../../src/main/transition-engine/session-startup/prepare-spawn';
import type { SessionRecord } from '../../src/shared/types';

let database: Database.Database;
let sessionRepo: SessionRepository;
let taskId: string;
let sessionType: string;

const SSH_TARGET = serializeCliTarget({
  kind: 'ssh',
  hostId: 'host-1',
  home: '/home/dev',
  shellName: 'zsh',
  roots: [{ local: '/shell', host: '/home/dev/api' }],
} as never);

function insertRecord(id: string, overrides: Partial<SessionRecord> & { cli_target?: string | null } = {}): void {
  sessionRepo.insert({
    id,
    task_id: taskId,
    session_type: sessionType,
    session_type_extra: undefined,
    isolated_swimlane_id: null,
    agent_session_id: `agent-${id}`,
    command: 'claude',
    cwd: '/shell',
    permission_mode: 'default',
    prompt: null,
    status: 'running',
    exit_code: null,
    started_at: '2026-11-07T10:00:00.000Z',
    suspended_at: null,
    exited_at: null,
    suspended_by: null,
    launch_failed_at: null,
    ...overrides,
  } as never);
}

const statusOf = (id: string): string | undefined => sessionRepo.findByAnyId(id)?.status;

function makeSessionManager() {
  return {
    listSessions: vi.fn(() => []),
    hasSessionForTask: vi.fn(() => false),
    registerSuspendedPlaceholder: vi.fn(),
    spawn: vi.fn<(input: { taskId: string }) => Promise<{ id: string; status: string }>>(async () => ({ id: 'spawned', status: 'running' })),
    adoptRemoteSession: vi.fn(async (input: { id: string }) => ({ id: input.id, status: 'running' })),
    getShell: vi.fn(async () => '/bin/sh'),
    findLiveSessionByTaskId: vi.fn((): { id: string } | undefined => undefined),
  };
}

const configManager = {
  load: vi.fn(() => ({ agent: { autoResumeSessionsOnRestart: true } })),
  getEffectiveConfig: vi.fn(() => ({ agent: { cliPaths: {} } })),
} as never;

async function recover(sessionManager: ReturnType<typeof makeSessionManager>, snapshot?: (hostId: string) => Promise<{ sessions: Array<{ sessionId: string; alive: boolean }> }>): Promise<void> {
  await resumeSuspendedSessions(
    'proj-1', '/shell', sessionManager as never, configManager, null, null, null, null, [],
    snapshot ? { rejoinRemote: { snapshot: snapshot as never } } : {},
  );
}

beforeEach(() => {
  database = new Database(':memory:');
  runProjectMigrations(database);
  holder.database = database;
  sessionRepo = new SessionRepository(database);
  const lane = new SwimlaneRepository(database).listAll().find((candidate) => candidate.auto_spawn && candidate.role === null)
    ?? new SwimlaneRepository(database).listAll().find((candidate) => candidate.auto_spawn)!;
  taskId = new TaskRepository(database).create({ title: 'Fix the build on the host', description: '', swimlane_id: lane.id }).id;
  sessionType = agentRegistry.get('claude')!.sessionType;
  setRemoteLaunchResolver({
    resolve: async () => ({
      place: { kind: 'ssh', hostId: 'host-1', home: '/home/dev', shellName: 'zsh', localHome: '/mirror', roots: [{ local: '/shell', host: '/home/dev/api' }], linuxCliPath: 'claude' },
      remote: { hostId: 'host-1', cwd: '/home/dev/api', shellName: 'zsh' },
    }),
  } as never);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  setRemoteLaunchResolver(null);
  holder.preparedSpawn = null;
  database.close();
  vi.restoreAllMocks();
});

describe('the metrics of a record whose agent was taken back', () => {
  const measured = {
    totalCostUsd: 1.25,
    totalInputTokens: 4000,
    totalOutputTokens: 900,
    modelId: 'a-model',
    modelDisplayName: 'A model',
    totalDurationMs: 60_000,
    toolCallCount: 12,
    toolBreakdown: '[{"toolName":"Bash","callCount":12}]',
    compactionCount: 2,
    usedPercentage: 9.2,
  };

  it('keeps the usage the record holds until the agent next reports, and takes what it reports then', () => {
    insertRecord('rec-1', { cli_target: SSH_TARGET });
    sessionRepo.updateMetrics('rec-1', measured);

    // The snapshot timer's first capture after the take: this process has no usage for the session yet.
    sessionRepo.updateMetrics('rec-1', {
      ...measured,
      totalCostUsd: null,
      totalInputTokens: null,
      totalOutputTokens: null,
      modelId: null,
      modelDisplayName: null,
      totalDurationMs: null,
      usedPercentage: null,
    });

    expect(sessionRepo.findByAnyId('rec-1')).toMatchObject({
      total_cost_usd: 1.25,
      total_input_tokens: 4000,
      total_output_tokens: 900,
      model_id: 'a-model',
      total_duration_ms: 60_000,
      used_percentage: 9.2,
    });

    sessionRepo.updateMetrics('rec-1', { ...measured, totalCostUsd: 2.5 });

    expect(sessionRepo.findByAnyId('rec-1')).toMatchObject({ total_cost_usd: 2.5 });
  });
});

describe('a record that is running on a host at launch', () => {
  it('is taken back when the host still holds its agent, and is neither orphaned nor resumed', async () => {
    insertRecord('rec-1', { cli_target: SSH_TARGET });
    const sessionManager = makeSessionManager();

    await recover(sessionManager, async () => ({ sessions: [{ sessionId: 'rec-1', alive: true }] }));

    expect(sessionManager.adoptRemoteSession).toHaveBeenCalledWith(expect.objectContaining({
      id: 'rec-1',
      taskId,
      command: '',
      remote: { hostId: 'host-1', cwd: '/home/dev/api', shellName: 'zsh' },
    }));
    expect(sessionManager.spawn).not.toHaveBeenCalled();
    expect(statusOf('rec-1')).toBe('running');
  });

  it('is left running, and nothing starts for its task, when the host cannot be asked', async () => {
    insertRecord('rec-1', { cli_target: SSH_TARGET });
    const sessionManager = makeSessionManager();

    await recover(sessionManager, async () => { throw new Error('the host is not connected'); });

    expect(sessionManager.adoptRemoteSession).not.toHaveBeenCalled();
    expect(sessionManager.spawn).not.toHaveBeenCalled();
    expect(statusOf('rec-1')).toBe('running');
  });

  it('is left running when the host holds the agent but taking it back failed', async () => {
    insertRecord('rec-1', { cli_target: SSH_TARGET });
    const sessionManager = makeSessionManager();
    sessionManager.adoptRemoteSession.mockRejectedValue(new Error('the link dropped'));

    await recover(sessionManager, async () => ({ sessions: [{ sessionId: 'rec-1', alive: true }] }));

    expect(statusOf('rec-1')).toBe('running');
    expect(sessionManager.spawn).not.toHaveBeenCalled();
  });

  it('falls through to the ordinary crash recovery only when the host says the agent is gone', async () => {
    insertRecord('rec-1', { cli_target: SSH_TARGET });
    const sessionManager = makeSessionManager();

    await recover(sessionManager, async () => ({ sessions: [{ sessionId: 'rec-1', alive: false }] }));

    expect(sessionManager.adoptRemoteSession).not.toHaveBeenCalled();
    expect(statusOf('rec-1')).not.toBe('running');
  });

  it('falls through when the host has no such terminal at all', async () => {
    insertRecord('rec-1', { cli_target: SSH_TARGET });

    await recover(makeSessionManager(), async () => ({ sessions: [] }));

    expect(statusOf('rec-1')).not.toBe('running');
  });
});

describe('a running record whose task no longer wants its agent', () => {
  const alive = async () => ({ sessions: [{ sessionId: 'rec-1', alive: true }] });

  it('is not taken back when the task was moved to Done while its host was out of reach', async () => {
    insertRecord('rec-1', { cli_target: SSH_TARGET });
    const doneLane = new SwimlaneRepository(database).listAll().find((lane) => lane.role === 'done')!;
    new TaskRepository(database).update({ id: taskId, swimlane_id: doneLane.id });
    const sessionManager = makeSessionManager();

    await recover(sessionManager, alive);

    expect(sessionManager.adoptRemoteSession).not.toHaveBeenCalled();
    expect(statusOf('rec-1')).not.toBe('running');
  });

  it('is not taken back when the task was moved to To Do', async () => {
    insertRecord('rec-1', { cli_target: SSH_TARGET });
    const todoLane = new SwimlaneRepository(database).listAll().find((lane) => lane.role === 'todo')!;
    new TaskRepository(database).update({ id: taskId, swimlane_id: todoLane.id });
    const sessionManager = makeSessionManager();

    await recover(sessionManager, alive);

    expect(sessionManager.adoptRemoteSession).not.toHaveBeenCalled();
    expect(statusOf('rec-1')).not.toBe('running');
  });

  it('is not taken back when the task was deleted', async () => {
    insertRecord('rec-1', { cli_target: SSH_TARGET });
    const sessionManager = makeSessionManager();
    database.pragma('foreign_keys = OFF');
    new TaskRepository(database).delete(taskId);

    await recover(sessionManager, alive);

    expect(sessionManager.adoptRemoteSession).not.toHaveBeenCalled();
    expect(statusOf('rec-1')).not.toBe('running');
  });

  it('is taken back when the task is still in a column that runs agents', async () => {
    insertRecord('rec-1', { cli_target: SSH_TARGET });
    const sessionManager = makeSessionManager();

    await recover(sessionManager, alive);

    expect(sessionManager.adoptRemoteSession).toHaveBeenCalledTimes(1);
  });
});

describe('a record that is running on this computer at launch', () => {
  it('is orphaned as before, and the host is never asked', async () => {
    insertRecord('rec-local', { cli_target: null });
    const snapshot = vi.fn(async () => ({ sessions: [] }));

    await recover(makeSessionManager(), snapshot);

    expect(statusOf('rec-local')).not.toBe('running');
    expect(snapshot).not.toHaveBeenCalled();
  });

  it('is orphaned beside a remote one that is kept', async () => {
    insertRecord('rec-local', { cli_target: null });
    insertRecord('rec-remote', { cli_target: SSH_TARGET });

    await recover(makeSessionManager(), async () => ({ sessions: [{ sessionId: 'rec-remote', alive: true }] }));

    expect(statusOf('rec-remote')).toBe('running');
    expect(statusOf('rec-local')).not.toBe('running');
  });
});

describe('without a way to ask a host', () => {
  it('orphans a remote record like any other, as every launch did before an agent could be left running', async () => {
    insertRecord('rec-1', { cli_target: SSH_TARGET });

    await recover(makeSessionManager());

    expect(statusOf('rec-1')).not.toBe('running');
  });
});

/**
 * Sentry DESKTOP-6S. A task on a host can hold a second recoverable record beside its running one (an older
 * suspended record). The cold open's pass found the host not yet connected and left the running record
 * pending, but still resumed the other record, while the host's first-connect pass took the agent back. The
 * take-back registers no row until the host answers, so nothing in the cold open saw it, and the resume went
 * to the host beside the live agent: refused, with a refusal shown over the running agent.
 */
describe('a task whose agent a host kept running, with another recoverable record', () => {
  let recordFolder: string;

  beforeEach(() => {
    recordFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-rejoin-'));
    // The module mock outlives each test, and restoreAllMocks clears only spies, so each case reads its own calls.
    vi.mocked(prepareAgentSpawn).mockClear();
    // Any preparation that runs reaches the spawn, so a resume of the task cannot hide behind a refusal here.
    holder.preparedSpawn = (input) => ({
      ok: true,
      data: {
        adapter: agentRegistry.get('claude')!,
        sessionRecordId: `new-${input.task.id}`,
        command: 'claude --resume agent-older',
        cwd: input.cwd,
        agentSessionId: 'agent-older',
        permissionMode: 'default',
        cliTarget: null,
        remote: { hostId: 'host-1', cwd: '/home/dev/api', shellName: 'zsh' },
        appliedModel: null,
        appliedEffort: null,
      },
    });
  });

  afterEach(() => {
    fs.rmSync(recordFolder, { recursive: true, force: true });
  });

  function insertOlderSuspended(id: string, forTaskId = taskId): void {
    insertRecord(id, {
      task_id: forTaskId,
      cli_target: SSH_TARGET,
      cwd: recordFolder,
      status: 'suspended',
      suspended_by: 'system',
      suspended_at: '2026-11-06T18:00:00.000Z',
      started_at: '2026-11-06T09:00:00.000Z',
    });
  }

  const spawnedTaskIds = (sessionManager: ReturnType<typeof makeSessionManager>): string[] => (
    sessionManager.spawn.mock.calls.map(([input]) => input.taskId)
  );

  it('starts nothing for it when the cold open and the host\'s first connect overlap, and one of them takes the agent back', async () => {
    insertRecord('rec-running', { cli_target: SSH_TARGET });
    insertOlderSuspended('rec-older');

    // One session manager for both passes, as in the app. The take-back registers its row only once the host
    // answers, which the test holds open until the cold open's pass has finished.
    const sessionManager = makeSessionManager();
    const registered: Array<{ id: string; taskId: string; status: string }> = [];
    let answerHost: () => void = () => undefined;
    const hostAnswered = new Promise<void>((resolve) => { answerHost = resolve; });
    sessionManager.adoptRemoteSession.mockImplementation(async (input: { id: string }) => {
      await hostAnswered;
      registered.push({ id: input.id, taskId, status: 'running' });
      return { id: input.id, status: 'running' };
    });
    sessionManager.listSessions.mockImplementation(() => registered as never);
    sessionManager.findLiveSessionByTaskId.mockImplementation(() => registered.find((session) => session.taskId === taskId));

    const hostConnectPass = recover(sessionManager, async () => ({ sessions: [{ sessionId: 'rec-running', alive: true }] }));
    await recover(sessionManager, async () => { throw new Error('the host is not connected'); });
    answerHost();
    await hostConnectPass;

    expect(sessionManager.adoptRemoteSession).toHaveBeenCalledTimes(1);
    expect(spawnedTaskIds(sessionManager)).not.toContain(taskId);
    expect(vi.mocked(prepareAgentSpawn)).not.toHaveBeenCalled();
    expect(statusOf('rec-running')).toBe('running');
    // Retired by the pass that took the agent back, as a duplicate behind it, so no later launch gathers it.
    expect(statusOf('rec-older')).toBe('exited');
  });

  it('retires an older record on the taken-back agent\'s own track, and keeps one on another track', async () => {
    insertRecord('rec-running', { cli_target: SSH_TARGET });
    insertOlderSuspended('rec-older');
    const isolatedLaneId = new SwimlaneRepository(database).listAll().find((lane) => lane.id !== new TaskRepository(database).getById(taskId)!.swimlane_id)!.id;
    insertRecord('rec-isolated', {
      cli_target: SSH_TARGET,
      cwd: recordFolder,
      status: 'suspended',
      suspended_by: 'system',
      started_at: '2026-11-06T09:00:00.000Z',
      isolated_swimlane_id: isolatedLaneId,
    });
    const sessionManager = makeSessionManager();

    await recover(sessionManager, async () => ({ sessions: [{ sessionId: 'rec-running', alive: true }] }));

    expect(sessionManager.adoptRemoteSession).toHaveBeenCalledTimes(1);
    expect(sessionManager.spawn).not.toHaveBeenCalled();
    expect(statusOf('rec-running')).toBe('running');
    expect(statusOf('rec-older')).toBe('exited');
    // Another column's own conversation, which re-entering that column continues.
    expect(statusOf('rec-isolated')).toBe('suspended');
  });

  it('resumes none of the task\'s other records while its running record waits for the host, and still resumes another task', async () => {
    insertRecord('rec-running', { cli_target: SSH_TARGET });
    insertOlderSuspended('rec-older');
    const lane = new TaskRepository(database).getById(taskId)!.swimlane_id;
    const otherTaskId = new TaskRepository(database).create({ title: 'Update the docs on the host', description: '', swimlane_id: lane }).id;
    insertOlderSuspended('rec-other-task', otherTaskId);
    const sessionManager = makeSessionManager();

    await recover(sessionManager, async () => { throw new Error('the host is not connected'); });

    expect(spawnedTaskIds(sessionManager)).toEqual([otherTaskId]);
    expect(sessionManager.registerSuspendedPlaceholder).not.toHaveBeenCalledWith(expect.objectContaining({ taskId }));
    expect(statusOf('rec-running')).toBe('running');
    expect(statusOf('rec-older')).toBe('suspended');
  });

  it('keeps a record on the taken-back agent\'s track that started after it', async () => {
    insertRecord('rec-running', { cli_target: SSH_TARGET });
    insertRecord('rec-newer', {
      cli_target: SSH_TARGET,
      cwd: recordFolder,
      status: 'suspended',
      suspended_by: 'system',
      started_at: '2026-11-07T12:00:00.000Z',
    });
    const sessionManager = makeSessionManager();

    await recover(sessionManager, async () => ({ sessions: [{ sessionId: 'rec-running', alive: true }] }));

    expect(sessionManager.adoptRemoteSession).toHaveBeenCalledTimes(1);
    expect(spawnedTaskIds(sessionManager)).not.toContain(taskId);
    expect(statusOf('rec-running')).toBe('running');
    // Not a duplicate behind the taken-back agent, so it is left for a later pass.
    expect(statusOf('rec-newer')).toBe('suspended');
  });

  it('holds nothing for a running record the host says is gone, and resumes the task through it', async () => {
    // A folder that exists, or the resume retires the record as one whose folder is gone.
    insertRecord('rec-running', { cli_target: SSH_TARGET, cwd: recordFolder });
    insertOlderSuspended('rec-older');
    const sessionManager = makeSessionManager();

    await recover(sessionManager, async () => ({ sessions: [{ sessionId: 'rec-running', alive: false }] }));

    expect(sessionManager.adoptRemoteSession).not.toHaveBeenCalled();
    expect(spawnedTaskIds(sessionManager)).toEqual([taskId]);
    // The gone record is the newest of the task, so the dedup keeps it and retires the older one.
    expect(statusOf('rec-older')).toBe('exited');
  });

  it('registers no paused placeholder for a held task in a column that starts no agent', async () => {
    const quietLane = new SwimlaneRepository(database).create({ name: 'Review by hand', auto_spawn: false });
    new TaskRepository(database).update({ id: taskId, swimlane_id: quietLane.id });
    insertRecord('rec-running', { cli_target: SSH_TARGET });
    insertOlderSuspended('rec-older');
    const sessionManager = makeSessionManager();

    await recover(sessionManager, async () => { throw new Error('the host is not connected'); });

    expect(sessionManager.registerSuspendedPlaceholder).not.toHaveBeenCalledWith(expect.objectContaining({ taskId }));
    expect(sessionManager.spawn).not.toHaveBeenCalled();
    expect(statusOf('rec-older')).toBe('suspended');
    expect(statusOf('rec-running')).toBe('running');
  });
});

describe('auto-spawn beside a record still running on a host', () => {
  it('starts no fresh agent for its task', async () => {
    insertRecord('rec-1', { cli_target: SSH_TARGET });
    const sessionManager = makeSessionManager();
    const startFirstAgent = vi.fn(async () => undefined);

    await autoSpawnTasks('proj-1', '/shell', sessionManager as never, configManager, null, null, null, null, [], { startFirstAgent } as never);

    expect(sessionManager.spawn).not.toHaveBeenCalled();
    expect(startFirstAgent).not.toHaveBeenCalled();
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('its agent is still running on its host'));
  });
});
