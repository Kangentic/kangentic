/**
 * The owed-prompt mark on a queued resume (`sessions.prompt_owed_swimlane_id`,
 * #1235). A resume queued behind a full column carries the column's message on
 * its command line and nowhere else, so its record says so until the command
 * runs. Runs the REAL repository, `promoteRecord`, `suspendQueuedRecord` and
 * `owedQueuedPromptOf` over a REAL migrated in-memory database.
 *
 * What a user loses without it: a quit, a crash or a Pause while the resume
 * waits brings the agent back at a quiet prompt, and the card sits in its
 * column with nothing moving it.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { runProjectMigrations } from '../../src/main/db/migrations/project-schema';
import { SessionRepository } from '../../src/main/db/repositories/session-repository';
import { promoteRecord, suspendQueuedRecord } from '../../src/main/transition-engine/session-lifecycle';
import { owedQueuedPromptOf } from '../../src/main/transition-engine/owed-queued-prompt';

const TASK_ID = 'task-owed';
const OWED = '/merge-pull-request';

let database: Database.Database;
let sessionRepo: SessionRepository;

function laneId(name: string): string {
  return (database.prepare('SELECT id FROM swimlanes WHERE name = ?').get(name) as { id: string }).id;
}

function insertRecord(id: string, fields: { status: 'queued' | 'running'; prompt: string | null }): void {
  sessionRepo.insert({
    id,
    task_id: TASK_ID,
    session_type: 'claude_agent',
    isolated_swimlane_id: null,
    agent_session_id: 'agent-conversation',
    command: 'claude --resume agent-conversation',
    cwd: '/mock/project',
    permission_mode: 'default',
    prompt: fields.prompt,
    status: fields.status,
    exit_code: null,
    started_at: new Date().toISOString(),
    suspended_at: null,
    exited_at: null,
    suspended_by: null,
    account_id: null,
  });
}

beforeEach(() => {
  database = new Database(':memory:');
  database.pragma('foreign_keys = ON');
  runProjectMigrations(database);
  sessionRepo = new SessionRepository(database);
  const now = new Date().toISOString();
  database.prepare(`
    INSERT INTO tasks (id, display_id, title, swimlane_id, position, created_at, updated_at)
    VALUES (?, 1235, 'Merge the green PR', ?, 0, ?, ?)
  `).run(TASK_ID, laneId('Executing'), now, now);
});

afterEach(() => {
  database.close();
});

describe('the owed-prompt mark', () => {
  it('stays on a queued resume through its settle to suspended, so a quit or a Pause keeps the message', () => {
    const lane = laneId('Executing');
    insertRecord('queued-resume', { status: 'queued', prompt: OWED });

    expect(sessionRepo.markPromptOwed('queued-resume', lane)).toBe(true);
    expect(suspendQueuedRecord(sessionRepo, 'queued-resume', 'system')).toBe(true);

    const record = sessionRepo.findByAnyId('queued-resume');
    expect(record?.status).toBe('suspended');
    expect(record?.prompt_owed_swimlane_id).toBe(lane);
    expect(owedQueuedPromptOf(record, { swimlane_id: lane })).toBe(OWED);
  });

  it('comes off at the promotion, whose command delivers the message', () => {
    insertRecord('queued-resume', { status: 'queued', prompt: OWED });
    sessionRepo.markPromptOwed('queued-resume', laneId('Executing'));

    expect(promoteRecord(sessionRepo, 'queued-resume')).toBe(true);

    const record = sessionRepo.findByAnyId('queued-resume');
    expect(record?.prompt_owed_swimlane_id).toBeNull();
    expect(owedQueuedPromptOf(record, { swimlane_id: laneId('Executing') })).toBeNull();
  });

  it('is never written on a running record or one with no prompt', () => {
    insertRecord('running-resume', { status: 'running', prompt: OWED });
    insertRecord('quiet-queued', { status: 'queued', prompt: null });

    expect(sessionRepo.markPromptOwed('running-resume', laneId('Executing'))).toBe(false);
    expect(sessionRepo.markPromptOwed('quiet-queued', laneId('Executing'))).toBe(false);
    expect(sessionRepo.findByAnyId('running-resume')?.prompt_owed_swimlane_id).toBeNull();
  });

  it('is never written on a queued record whose prompt is empty or only spaces', () => {
    insertRecord('empty-queued', { status: 'queued', prompt: '' });
    insertRecord('spaces-queued', { status: 'queued', prompt: '   ' });

    expect(sessionRepo.markPromptOwed('empty-queued', laneId('Executing'))).toBe(false);
    expect(sessionRepo.markPromptOwed('spaces-queued', laneId('Executing'))).toBe(false);
    expect(sessionRepo.findByAnyId('empty-queued')?.prompt_owed_swimlane_id).toBeNull();
    expect(sessionRepo.findByAnyId('spaces-queued')?.prompt_owed_swimlane_id).toBeNull();
  });

  it('owes nothing once the task is in another column', () => {
    insertRecord('queued-resume', { status: 'queued', prompt: OWED });
    sessionRepo.markPromptOwed('queued-resume', laneId('Executing'));

    const record = sessionRepo.findByAnyId('queued-resume');
    expect(owedQueuedPromptOf(record, { swimlane_id: laneId('Done') })).toBeNull();
  });
});
