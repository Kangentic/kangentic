/**
 * A recovered replay that queues again keeps its conversation through the next
 * quit. Real `resumeSuspendedSessions`, real repositories and the real
 * `settleQueuedRecord` over a migrated in-memory database. Only the preparation
 * and the session manager are stand-ins: the question is what the spawn pass
 * registers and what the settle then writes to the row.
 *
 * What a user loses if it breaks: a task waiting its turn in a full column comes
 * back from two restarts as a brand-new agent with no prompt. Its conversation
 * is gone from every row a resume reads, and the column's message with it.
 *
 * The sequence is the incident's. A queued resume owes its column message. A
 * quit suspends it. The next launch replays the message on a `--resume` command,
 * the column is still full, so the replay queues. A second quit settles that
 * queued record.
 *
 * Red-green: put `resuming: !input.prompt` back in the recovery spawn and the
 * first test fails. Make `settleQueuedRecord` exit a queued record that names a
 * conversation and has no never-ran mark, and the second and third fail.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';

const holder = vi.hoisted(() => ({
  database: null as unknown,
  /** The preparation's answer. Partial on purpose: `sessionManager.spawn` is a stand-in. */
  preparedSpawn: null as null | (() => unknown),
}));

vi.mock('electron', () => ({ app: { isPackaged: false } }));
vi.mock('../../src/main/db/database', () => ({ getProjectDb: () => holder.database }));
vi.mock('../../src/main/shutdown-state', () => ({ isShuttingDown: vi.fn(() => false) }));
vi.mock('../../src/main/browser/browser-lane-manager', () => ({ destroyLanesForSession: vi.fn() }));
vi.mock('../../src/main/browser/viewport-override', () => ({ releaseViewportOverridesForSession: vi.fn(async () => undefined) }));
vi.mock('../../src/main/transition-engine/session-startup/prepare-spawn', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/transition-engine/session-startup/prepare-spawn')>();
  return {
    ...actual,
    prepareAgentSpawn: vi.fn(async () => holder.preparedSpawn?.()),
  };
});

import os from 'node:os';
import { runProjectMigrations } from '../../src/main/db/migrations/project-schema';
import { SessionRepository } from '../../src/main/db/repositories/session-repository';
import { SwimlaneRepository } from '../../src/main/db/repositories/swimlane-repository';
import { TaskRepository } from '../../src/main/db/repositories/task-repository';
import { agentRegistry } from '../../src/main/agent/agent-registry';
import { resumeSuspendedSessions, type ResumeSuspendedOptions } from '../../src/main/transition-engine/session-startup/resume-suspended';
import { settleQueuedRecord } from '../../src/main/transition-engine/session-lifecycle';
import { resolveSpawnIntent } from '../../src/main/transition-engine/spawn-intent';
import { owedQueuedPromptOf } from '../../src/main/transition-engine/owed-queued-prompt';
import { owedMessagesOf } from '../../src/main/transition-engine/owed-messages';

const CONVERSATION = 'agent-conversation-5152';
const OWED = '/merge-pull-request';
const REPLAY_RECORD = 'replay-record';
/** A folder that exists on every platform, since recovery checks the record's cwd. */
const WORKING_FOLDER = os.tmpdir();

let database: Database.Database;
let sessionRepo: SessionRepository;
let taskRepo: TaskRepository;
let taskId: string;
let laneId: string;
let sessionType: string;

interface SpawnInput {
  id: string;
  resuming?: boolean;
  seedIdle?: boolean;
}

function makeSessionManager() {
  return {
    listSessions: vi.fn(() => []),
    registerSuspendedPlaceholder: vi.fn(),
    // The column is still full, so the replay waits for a slot.
    spawn: vi.fn(async (input: SpawnInput) => ({ id: input.id, status: 'queued' })),
    getShell: vi.fn(async () => '/bin/sh'),
    findLiveSessionByTaskId: vi.fn((): { id: string } | undefined => undefined),
  };
}

const configManager = {
  load: vi.fn(() => ({ agent: { autoResumeSessionsOnRestart: true } })),
  getEffectiveConfig: vi.fn(() => ({ agent: { cliPaths: {} } })),
} as never;

/** The launch after the first quit: recovery replays the owed message, and it queues. */
async function recoverIntoAFullColumn(
  options: ResumeSuspendedOptions = {}, startOver: 'expired' | null = null,
): Promise<ReturnType<typeof makeSessionManager>> {
  const adapter = agentRegistry.get('claude')!;
  holder.preparedSpawn = () => ({
    ok: true,
    data: {
      adapter,
      agent: 'claude',
      command: `claude --resume ${CONVERSATION} -- "${OWED}"`,
      cwd: WORKING_FOLDER,
      sessionRecordId: REPLAY_RECORD,
      agentSessionId: CONVERSATION,
      mintedAgentSessionId: false,
      permissionMode: 'default',
      statusOutputPath: null,
      eventsOutputPath: null,
      extraEnv: null,
      appliedModel: null,
      appliedEffort: null,
      // What `prepareAgentSpawn` answers for a replay: a resume that carries a prompt.
      resumed: true,
      rematchedRecordId: null,
      prompt: OWED,
      owedPromptReplayed: true,
      startOver,
      expiredLastActiveAt: null,
    },
  });
  const sessionManager = makeSessionManager();
  await resumeSuspendedSessions(
    'proj-1', WORKING_FOLDER, sessionManager as never, configManager, null, null, null, null, [], options,
  );
  return sessionManager;
}

beforeEach(() => {
  database = new Database(':memory:');
  runProjectMigrations(database);
  holder.database = database;
  sessionRepo = new SessionRepository(database);
  taskRepo = new TaskRepository(database);
  const lanes = new SwimlaneRepository(database).listAll();
  laneId = (lanes.find((lane) => lane.auto_spawn && lane.role === null) ?? lanes.find((lane) => lane.auto_spawn)!).id;
  taskId = taskRepo.create({ title: 'Merge the green PR', description: '', swimlane_id: laneId }).id;
  sessionType = agentRegistry.get('claude')!.sessionType;

  // The first quit's leftover: a queued resume, suspended with the message it owes.
  sessionRepo.insert({
    id: 'queued-resume',
    task_id: taskId,
    session_type: sessionType,
    isolated_swimlane_id: null,
    agent_session_id: CONVERSATION,
    command: `claude --resume ${CONVERSATION} -- "${OWED}"`,
    cwd: WORKING_FOLDER,
    permission_mode: 'default',
    prompt: OWED,
    status: 'queued',
    exit_code: null,
    // Before the recovery's own record, which is stamped with the run's clock.
    started_at: '2026-01-01T00:00:00.000Z',
    suspended_at: null,
    exited_at: null,
    suspended_by: null,
    account_id: null,
  });
  sessionRepo.markPromptOwed('queued-resume', laneId);
  settleQueuedRecord(sessionRepo, sessionRepo.findByAnyId('queued-resume')!, 'system', 'keep');

  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  holder.preparedSpawn = null;
  database.close();
  vi.restoreAllMocks();
});

describe('a recovered replay that queues behind a full column', () => {
  it('is registered as a resume, which seeds idle the way the board\'s prompted resume does', async () => {
    const sessionManager = await recoverIntoAFullColumn();

    expect(sessionManager.spawn).toHaveBeenCalledTimes(1);
    const spawnInput = sessionManager.spawn.mock.calls[0][0];
    expect(spawnInput.resuming).toBe(true);
    // The prompt is on the command: nothing asks for the promptless idle seed.
    expect(spawnInput.seedIdle).toBe(false);
  });

  it('is written queued, still owing its message, with the record it replaced retired', async () => {
    await recoverIntoAFullColumn();

    expect(sessionRepo.findByAnyId('queued-resume')?.status).toBe('exited');
    expect(sessionRepo.findByAnyId(REPLAY_RECORD)).toMatchObject({
      status: 'queued',
      agent_session_id: CONVERSATION,
      prompt: OWED,
      prompt_owed_swimlane_id: laneId,
      agent_never_ran_at: null,
      conversation_missing_at: null,
    });
  });

  it('keeps its conversation and its message through the second quit', async () => {
    await recoverIntoAFullColumn();

    // The quit: every queued record is settled before its session is killed.
    settleQueuedRecord(sessionRepo, sessionRepo.findByAnyId(REPLAY_RECORD)!, 'system', 'keep');

    const settled = sessionRepo.findByAnyId(REPLAY_RECORD);
    expect(settled).toMatchObject({
      status: 'suspended',
      suspended_by: 'system',
      agent_session_id: CONVERSATION,
      prompt_owed_swimlane_id: laneId,
    });
    // The next launch gathers it, resumes the same conversation and owes the same message.
    expect(sessionRepo.getResumable().map((record) => record.id)).toEqual([REPLAY_RECORD]);
    expect(resolveSpawnIntent({
      taskId,
      sessionType,
      sessionRepo,
      promptTemplate: undefined,
      templateVars: {},
      resumePrompt: undefined,
    })).toMatchObject({ mode: 'resume', agentSessionId: CONVERSATION, retireRecordId: REPLAY_RECORD });
    expect(owedQueuedPromptOf(settled, { swimlane_id: laneId })).toBe(OWED);
  });

  it('keeps them through a Pause too, as a held pause', async () => {
    await recoverIntoAFullColumn();

    settleQueuedRecord(sessionRepo, sessionRepo.findByAnyId(REPLAY_RECORD)!, 'user', 'keep');

    expect(sessionRepo.findByAnyId(REPLAY_RECORD)).toMatchObject({ status: 'suspended', agent_session_id: CONVERSATION });
    expect(sessionRepo.getHeldPausedTaskIds().has(taskId)).toBe(true);
  });

  it('keeps its conversation when a move ends the wait, since only a fresh start gives its id up', async () => {
    await recoverIntoAFullColumn();

    settleQueuedRecord(sessionRepo, sessionRepo.findByAnyId(REPLAY_RECORD)!, 'system', 'end');

    expect(sessionRepo.findByAnyId(REPLAY_RECORD)).toMatchObject({ status: 'suspended', agent_session_id: CONVERSATION });
  });
});

describe('a recovered start that had yet to type its column command', () => {
  const OWED_MESSAGES = [{ message: '/code-review', mode: 'immediate' as const, runId: 'run-1' }];

  /** The record the first quit left, owing a typed command as well as its prompt. */
  function oweATypedCommand(swimlaneId: string): void {
    database.prepare('UPDATE sessions SET owed_messages = ? WHERE id = ?')
      .run(JSON.stringify({ swimlaneId, messages: OWED_MESSAGES }), 'queued-resume');
  }

  it('hands it to the caller once its session is the task\'s, and owes it through a second quit', async () => {
    oweATypedCommand(laneId);
    const onMessagesOwed = vi.fn(() => {
      expect(taskRepo.getById(taskId)?.session_id).toBe(REPLAY_RECORD);
    });

    await recoverIntoAFullColumn({ onMessagesOwed });

    expect(onMessagesOwed).toHaveBeenCalledTimes(1);
    expect(onMessagesOwed).toHaveBeenCalledWith({ projectId: 'proj-1', taskId, sessionId: REPLAY_RECORD, messages: OWED_MESSAGES });

    settleQueuedRecord(sessionRepo, sessionRepo.findByAnyId(REPLAY_RECORD)!, 'system', 'keep');
    expect(owedMessagesOf(sessionRepo.findByAnyId(REPLAY_RECORD), { swimlane_id: laneId })).toEqual(OWED_MESSAGES);
  });

  it('owes nothing once the task is in another column', async () => {
    oweATypedCommand('lane-elsewhere');
    const onMessagesOwed = vi.fn();

    await recoverIntoAFullColumn({ onMessagesOwed });

    expect(onMessagesOwed).not.toHaveBeenCalled();
    expect(sessionRepo.findByAnyId(REPLAY_RECORD)?.owed_messages).toBeNull();
  });

  it('withholds it from an expired conversation\'s recap', async () => {
    oweATypedCommand(laneId);
    const onMessagesOwed = vi.fn();

    await recoverIntoAFullColumn({ onMessagesOwed }, 'expired');

    expect(onMessagesOwed).not.toHaveBeenCalled();
    expect(sessionRepo.findByAnyId(REPLAY_RECORD)?.owed_messages).toBeNull();
  });
});
