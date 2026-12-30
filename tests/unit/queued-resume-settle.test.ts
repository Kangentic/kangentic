/**
 * What a queued record becomes when its session ends before it started, over a
 * real migrated database.
 *
 * A queued resume keeps its conversation. The record it resumed was retired when
 * it queued, so if it ends before it starts (a quit, a pause, a move) it is the
 * only record left that knows the way back. A task waiting its turn in a column
 * must come back to the same conversation after a relaunch.
 *
 * A queued fresh start keeps the prompt it never ran on through a quit and a
 * pause, and gives its minted id up when a move ends its wait.
 *
 * The row decides which of the two a record is. The session's own
 * `resuming` flag used to, and a recovery that set it wrong wiped a
 * conversation. Nothing here passes a flag, so a caller cannot get it wrong.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type DatabaseType from 'better-sqlite3';
import { openTestDatabase } from './helpers/test-database';
import { runProjectMigrations } from '../../src/main/db/migrations/project-schema';
import { SessionRepository } from '../../src/main/db/repositories/session-repository';
import { SwimlaneRepository } from '../../src/main/db/repositories/swimlane-repository';
import { isHeldPause } from '../../src/main/transition-engine/held-pause';
import type { SessionRecord } from '../../src/shared/types';

vi.mock('../../src/main/browser/browser-lane-manager', () => ({ destroyLanesForSession: vi.fn() }));
vi.mock('../../src/main/browser/viewport-override', () => ({ releaseViewportOverridesForSession: vi.fn(async () => undefined) }));

const { settleQueuedRecord, queuedRecordKind, markRecordExited, endKeptFreshStart, retireRecord } = await import('../../src/main/transition-engine/session-lifecycle');
const { resolveSpawnIntent } = await import('../../src/main/transition-engine/spawn-intent');

const OPENING = 'Fix the flaky login test';

function openBoard(): { database: DatabaseType.Database; sessions: SessionRepository; laneId: string } {
  const database = openTestDatabase();
  runProjectMigrations(database);
  const lane = new SwimlaneRepository(database).listAll().find((candidate) => candidate.role === null)!;
  database
    .prepare('INSERT INTO tasks (id, title, description, swimlane_id, position, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)')
    .run('task-1', 'Task', '', lane.id, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
  return { database, sessions: new SessionRepository(database), laneId: lane.id };
}

interface RowOptions {
  id?: string;
  agentSessionId: string | null;
  status?: string;
  startedAt?: string;
  prompt?: string | null;
}

function insertRow(database: DatabaseType.Database, options: RowOptions): string {
  const id = options.id ?? 'record-1';
  database
    .prepare(`INSERT INTO sessions (id, task_id, session_type, agent_session_id, command, cwd, status, started_at, prompt)
      VALUES (?, 'task-1', 'claude_agent', ?, 'claude', '/work', ?, ?, ?)`)
    .run(id, options.agentSessionId, options.status ?? 'queued', options.startedAt ?? '2026-01-01T00:00:00.000Z', options.prompt ?? null);
  return id;
}

describe('settleQueuedRecord', () => {
  let database: DatabaseType.Database;
  let sessions: SessionRepository;
  let laneId: string;

  beforeEach(() => {
    ({ database, sessions, laneId } = openBoard());
  });

  afterEach(() => database.close());

  /** A queued resume: its id is a conversation an earlier, now retired, record wrote. */
  function queuedResume(): SessionRecord {
    insertRow(database, { id: 'earlier-run', agentSessionId: 'agent-conversation', status: 'exited', startedAt: '2025-12-31T00:00:00.000Z' });
    insertRow(database, { agentSessionId: 'agent-conversation', prompt: '/merge-pull-request' });
    // As every insert of a queued record tries: a resume shares its id, so it is never marked.
    expect(sessions.markAgentNeverRan('record-1')).toBe(false);
    return sessions.findByAnyId('record-1')!;
  }

  /** A queued fresh start: it minted its id, and the insert marked it never-ran. */
  function queuedFreshStart(): SessionRecord {
    insertRow(database, { agentSessionId: 'minted-id', prompt: OPENING });
    expect(sessions.markAgentNeverRan('record-1')).toBe(true);
    return sessions.findByAnyId('record-1')!;
  }

  /** A queued launch of an agent that mints no id: nothing names it until its CLI reports one. */
  function queuedUnnamed(): SessionRecord {
    insertRow(database, { agentSessionId: null, prompt: OPENING });
    return sessions.findByAnyId('record-1')!;
  }

  function nextSpawn(forceFresh = false) {
    return resolveSpawnIntent({
      taskId: 'task-1',
      sessionType: 'claude_agent',
      sessionRepo: sessions,
      promptTemplate: undefined,
      templateVars: {},
      resumePrompt: undefined,
      forceFresh,
    });
  }

  it('reads what a queued record is off its row', () => {
    expect(queuedRecordKind({ agent_session_id: 'agent-conversation', agent_never_ran_at: null })).toBe('resume');
    expect(queuedRecordKind({ agent_session_id: 'minted-id', agent_never_ran_at: '2026-01-01T00:00:00.000Z' })).toBe('fresh-start');
    expect(queuedRecordKind({ agent_session_id: null, agent_never_ran_at: null })).toBe('unnamed');
  });

  describe('a queued resume', () => {
    it('stays resumable through a quit', () => {
      expect(settleQueuedRecord(sessions, queuedResume(), 'system', 'keep')).toBe(true);

      const [resumable] = sessions.getResumable();
      expect(resumable).toMatchObject({ id: 'record-1', agent_session_id: 'agent-conversation' });
      // Not a hold: the next launch brings it back.
      expect(isHeldPause(resumable)).toBe(false);
      expect(nextSpawn()).toMatchObject({ mode: 'resume', agentSessionId: 'agent-conversation', retireRecordId: 'record-1' });
    });

    it('is held when a person pauses it', () => {
      settleQueuedRecord(sessions, queuedResume(), 'user', 'keep');

      expect(isHeldPause(sessions.getResumable()[0])).toBe(true);
    });

    it('keeps its conversation when a move ends its wait, whatever the fresh-start fate', () => {
      settleQueuedRecord(sessions, queuedResume(), 'system', 'end');

      expect(sessions.findByAnyId('record-1')).toMatchObject({ status: 'suspended', agent_session_id: 'agent-conversation' });
      expect(nextSpawn()).toMatchObject({ mode: 'resume', agentSessionId: 'agent-conversation', retireRecordId: 'record-1' });
    });

    it('keeps the column it owes its message in', () => {
      const record = queuedResume();
      sessions.markPromptOwed(record.id, laneId);

      settleQueuedRecord(sessions, record, 'system', 'keep');

      expect(sessions.findByAnyId('record-1')).toMatchObject({
        status: 'suspended',
        prompt: '/merge-pull-request',
        prompt_owed_swimlane_id: laneId,
      });
    });
  });

  describe('a queued fresh start', () => {
    it('keeps its id, its never-ran mark and its prompt through a quit, for the next launch to open on', () => {
      expect(settleQueuedRecord(sessions, queuedFreshStart(), 'system', 'keep')).toBe(true);

      const kept = sessions.findByAnyId('record-1');
      expect(kept).toMatchObject({
        status: 'suspended',
        suspended_by: 'system',
        agent_session_id: 'minted-id',
        prompt: OPENING,
      });
      // The mark is what makes the resume guard start it fresh on that prompt
      // (`session-agent-never-ran.test.ts`), and not `--resume` an id no CLI wrote.
      expect(kept?.agent_never_ran_at).toEqual(expect.any(String));
      expect(sessions.getResumable().map((record) => record.id)).toEqual(['record-1']);
      // The lookup still finds it: it names its minted id, so the next spawn
      // reaches the resume guard, which starts it fresh on its prompt.
      expect(sessions.getLatestForTaskByTypeAndIsolation('task-1', 'claude_agent', null)?.id).toBe('record-1');
      expect(nextSpawn()).toMatchObject({ mode: 'resume', agentSessionId: 'minted-id', retireRecordId: 'record-1' });
    });

    it('stays paused across a relaunch when a person paused it', () => {
      settleQueuedRecord(sessions, queuedFreshStart(), 'user', 'keep');

      // Exited, it left no held pause, and the next launch started the task the person had paused.
      expect(sessions.getHeldPausedTaskIds().has('task-1')).toBe(true);
    });

    it('gives its id up when a move ends its wait, so the destination starts fresh', () => {
      expect(settleQueuedRecord(sessions, queuedFreshStart(), 'system', 'end')).toBe(true);

      const settled = sessions.findByAnyId('record-1');
      expect(settled?.status).toBe('exited');
      // Left on an exited record, the id would be `--resume`d into "No conversation found".
      expect(settled?.agent_session_id).toBeNull();
      expect(sessions.getResumable()).toEqual([]);
      expect(nextSpawn()).toMatchObject({ mode: 'fresh', agentSessionId: null, retireRecordId: null });
    });
  });

  describe('a queued record with no id', () => {
    it.each(['keep', 'end'] as const)('exits on "%s": it names nothing to come back to', (freshStartFate) => {
      settleQueuedRecord(sessions, queuedUnnamed(), 'system', freshStartFate);

      expect(sessions.findByAnyId('record-1')?.status).toBe('exited');
      expect(sessions.getResumable()).toEqual([]);
    });
  });

  describe('the next spawn after a queued launch ended', () => {
    it('resumes the conversation under a fresh start a move ended', () => {
      insertRow(database, { id: 'main-run', agentSessionId: 'agent-conversation', status: 'suspended', startedAt: '2025-12-31T00:00:00.000Z' });
      // A later queued fresh start on the same track, as an 'always_spawn_new' entry writes.
      settleQueuedRecord(sessions, queuedFreshStart(), 'system', 'end');

      expect(nextSpawn()).toMatchObject({ mode: 'resume', agentSessionId: 'agent-conversation', retireRecordId: 'main-run' });
    });

    it('resumes the conversation under a record a wrong settle wiped', () => {
      insertRow(database, { id: 'main-run', agentSessionId: 'agent-conversation', status: 'exited', startedAt: '2025-12-31T00:00:00.000Z' });
      // The victim's shape: exited, its id gone, still marked as owing its column message.
      insertRow(database, { agentSessionId: null, status: 'exited', prompt: '/merge-pull-request' });
      database.prepare('UPDATE sessions SET prompt_owed_swimlane_id = ? WHERE id = ?').run(laneId, 'record-1');

      expect(nextSpawn()).toMatchObject({ mode: 'resume', agentSessionId: 'agent-conversation', retireRecordId: 'main-run' });
    });

    it('still starts fresh over a newest record whose id was never captured', () => {
      insertRow(database, { id: 'main-run', agentSessionId: 'agent-conversation', status: 'exited', startedAt: '2025-12-31T00:00:00.000Z' });
      // No mark says it never ran: the task's newest work may be in it.
      insertRow(database, { agentSessionId: null, status: 'exited' });

      expect(nextSpawn()).toMatchObject({ mode: 'fresh', agentSessionId: null });
    });

    it('retires the conversation under a never-ran record on a forced fresh entry', () => {
      insertRow(database, { id: 'main-run', agentSessionId: 'agent-conversation', status: 'suspended', startedAt: '2025-12-31T00:00:00.000Z' });
      settleQueuedRecord(sessions, queuedFreshStart(), 'system', 'end');

      // The never-ran record is exited already. The one a later resume would find is the one to retire.
      expect(nextSpawn(true)).toMatchObject({ mode: 'fresh', retireRecordId: 'main-run' });
    });

    it('still finds a suspended row with no id: only an exited one is passed over', () => {
      insertRow(database, { id: 'main-run', agentSessionId: 'agent-conversation', status: 'exited', startedAt: '2025-12-31T00:00:00.000Z' });
      insertRow(database, { agentSessionId: null, status: 'suspended' });
      database.prepare('UPDATE sessions SET prompt_owed_swimlane_id = ? WHERE id = ?').run(laneId, 'record-1');

      expect(sessions.getLatestForTaskByTypeAndIsolation('task-1', 'claude_agent', null)?.id).toBe('record-1');
    });

    it('still finds a retired fresh start that kept its minted id, so its prompt is not lost to an older conversation', () => {
      insertRow(database, { id: 'main-run', agentSessionId: 'agent-conversation', status: 'exited', startedAt: '2025-12-31T00:00:00.000Z' });
      // As a recovery leaves a kept fresh start whose spawn threw: retired, never-ran, still named.
      settleQueuedRecord(sessions, queuedFreshStart(), 'system', 'keep');
      retireRecord(sessions, 'record-1');
      expect(sessions.findByAnyId('record-1')).toMatchObject({ status: 'exited', agent_session_id: 'minted-id' });

      // The resume guard reads the mark on this row and starts fresh on its prompt.
      expect(nextSpawn()).toMatchObject({ mode: 'resume', agentSessionId: 'minted-id', retireRecordId: 'record-1' });
    });
  });

  describe('endKeptFreshStart, when the task moves into a column that starts no agent', () => {
    it('ends a fresh start a pause kept, so a Resume there does not open on the old column\'s prompt', () => {
      settleQueuedRecord(sessions, queuedFreshStart(), 'user', 'keep');

      expect(endKeptFreshStart(sessions, sessions.findByAnyId('record-1')!)).toBe(true);

      const ended = sessions.findByAnyId('record-1');
      expect(ended).toMatchObject({ status: 'exited', agent_session_id: null });
      expect(ended?.exited_at).toEqual(expect.any(String));
      expect(sessions.getResumable()).toEqual([]);
      expect(sessions.getHeldPausedTaskIds().has('task-1')).toBe(false);
      expect(nextSpawn()).toMatchObject({ mode: 'fresh', agentSessionId: null });
    });

    it('leaves a kept resume its conversation', () => {
      settleQueuedRecord(sessions, queuedResume(), 'user', 'keep');

      expect(endKeptFreshStart(sessions, sessions.findByAnyId('record-1')!)).toBe(false);
      expect(sessions.findByAnyId('record-1')).toMatchObject({ status: 'suspended', agent_session_id: 'agent-conversation' });
    });

    it('leaves a failed launch, which keeps its prompt wherever the task goes', () => {
      settleQueuedRecord(sessions, queuedFreshStart(), 'system', 'keep');
      database.prepare('UPDATE sessions SET launch_failed_at = ? WHERE id = ?').run('2026-01-01T00:00:01.000Z', 'record-1');

      expect(endKeptFreshStart(sessions, sessions.findByAnyId('record-1')!)).toBe(false);
      expect(sessions.findByAnyId('record-1')).toMatchObject({ status: 'suspended', agent_session_id: 'minted-id' });
    });

    it('leaves a fresh start still queued: only a settled one is ended here', () => {
      const queued = queuedFreshStart();

      expect(endKeptFreshStart(sessions, queued)).toBe(false);
      expect(sessions.findByAnyId('record-1')?.status).toBe('queued');
    });
  });
});

describe('markRecordExited', () => {
  let database: DatabaseType.Database;
  let sessions: SessionRepository;

  beforeEach(() => {
    ({ database, sessions } = openBoard());
    insertRow(database, { agentSessionId: 'agent-conversation' });
  });

  afterEach(() => database.close());

  it('keeps the agent session id when asked for nothing more, as a kill of a queued resume exits it', () => {
    expect(markRecordExited(sessions, 'record-1')).toBe(true);

    const exited = sessions.findByAnyId('record-1');
    expect(exited?.status).toBe('exited');
    expect(exited?.agent_session_id).toBe('agent-conversation');
    expect(exited?.exited_at).toEqual(expect.any(String));
  });

  it('leaves an exited record that keeps its id resumable, which is why a fresh start must give it up', () => {
    markRecordExited(sessions, 'record-1');

    const intent = resolveSpawnIntent({
      taskId: 'task-1',
      sessionType: 'claude_agent',
      sessionRepo: sessions,
      promptTemplate: undefined,
      templateVars: {},
      resumePrompt: undefined,
    });
    expect(intent).toMatchObject({ mode: 'resume', agentSessionId: 'agent-conversation' });
  });

  it('gives the id up only when the caller says so', () => {
    expect(markRecordExited(sessions, 'record-1', { agent_session_id: null })).toBe(true);

    expect(sessions.findByAnyId('record-1')?.agent_session_id).toBeNull();
  });

  it('never overwrites a suspended record', () => {
    sessions.compareAndUpdateStatus('record-1', 'queued', 'suspended');

    expect(markRecordExited(sessions, 'record-1', { agent_session_id: null })).toBe(false);

    const untouched = sessions.findByAnyId('record-1');
    expect(untouched?.status).toBe('suspended');
    expect(untouched?.agent_session_id).toBe('agent-conversation');
  });
});
