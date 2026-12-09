/**
 * Held saved prompts (src/main/held-messages/held-messages.ts, `heldTexts`): a
 * row marked `template` resolves its task variables when its agent starts. When
 * the resolver throws, the prompt still goes out as written and the failure is
 * reported with `stage: 'template'`. When the task is gone, the raw text goes
 * out too. Runs the REAL module over a REAL migrated in-memory database; only
 * the variable resolver and the reporter are doubles.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { runProjectMigrations } from '../../src/main/db/migrations/project-schema';

let database: Database.Database;

vi.mock('../../src/main/db/database', () => ({
  getProjectDb: () => database,
}));

const mockResolveVars = vi.hoisted(() => vi.fn());
vi.mock('../../src/main/board-prompts/prompt-template', () => ({
  promptTemplateVarsForTask: mockResolveVars,
}));

const mockReport = vi.hoisted(() => vi.fn());
vi.mock('../../src/main/analytics/handled-report', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/main/analytics/handled-report')>();
  return {
    ...original,
    createChokepointReporter: () => ({ report: mockReport }),
  };
});

const {
  claimHeldMessages,
  holdTaskMessage,
  resetHeldMessagesForTests,
} = await import('../../src/main/held-messages/held-messages');

const PROJECT_ID = 'project-held-template';
const TASK_ID = 'task-held-template';

/** A session manager stub with no live agent, so a hold only stores its row. */
function makeContext() {
  return {
    sessionManager: {
      findLiveSessionByTaskId: vi.fn(() => undefined),
      isWritable: vi.fn(() => false),
      agentStartPending: vi.fn(() => false),
    },
  } as never;
}

function seedTask(): void {
  const now = new Date().toISOString();
  const laneId = (database.prepare('SELECT id FROM swimlanes WHERE name = ?').get('Executing') as { id: string }).id;
  database.prepare(`
    INSERT INTO tasks (id, display_id, title, swimlane_id, position, created_at, updated_at)
    VALUES (?, 7, 'Retry the sync', ?, 0, ?, ?)
  `).run(TASK_ID, laneId, now, now);
}

function holdBoth(context: ReturnType<typeof makeContext>): void {
  holdTaskMessage(context, { projectId: PROJECT_ID, taskId: TASK_ID, message: 'Fix {{title}} now', template: true });
  holdTaskMessage(context, { projectId: PROJECT_ID, taskId: TASK_ID, message: 'Plain {{title}} text' });
}

beforeEach(() => {
  database = new Database(':memory:');
  database.pragma('foreign_keys = ON');
  runProjectMigrations(database);
  resetHeldMessagesForTests();
  mockResolveVars.mockReset();
  mockReport.mockReset();
  seedTask();
});

afterEach(() => {
  database.close();
  vi.restoreAllMocks();
});

describe('a held saved prompt whose variables cannot be resolved', () => {
  it('resolves the template row and leaves the plain row as written when the resolver works', () => {
    mockResolveVars.mockReturnValue({ title: 'Retry the sync' });
    const context = makeContext();
    holdBoth(context);

    const claim = claimHeldMessages(context, PROJECT_ID, TASK_ID);

    expect(claim?.text).toBe('1. Fix Retry the sync now\n\n2. Plain {{title}} text');
    expect(mockReport).not.toHaveBeenCalled();
  });

  it('goes out as written and is reported with stage template when the resolver throws', () => {
    const failure = new Error('resolver blew up');
    mockResolveVars.mockImplementation(() => { throw failure; });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const context = makeContext();
    holdBoth(context);

    const claim = claimHeldMessages(context, PROJECT_ID, TASK_ID);

    expect(claim?.text).toBe('1. Fix {{title}} now\n\n2. Plain {{title}} text');
    expect(mockReport).toHaveBeenCalledExactlyOnceWith(failure, { tags: { stage: 'template' } });
    expect(logged).toHaveBeenCalled();
  });

  it('goes out as written, with nothing resolved or reported, when the task is gone', () => {
    mockResolveVars.mockReturnValue({ title: 'Retry the sync' });
    const context = makeContext();
    holdBoth(context);
    // The held rows outlive the task row only if the cascade is off, which is the case under test.
    database.pragma('foreign_keys = OFF');
    database.prepare('DELETE FROM tasks WHERE id = ?').run(TASK_ID);

    const claim = claimHeldMessages(context, PROJECT_ID, TASK_ID);

    expect(claim?.text).toBe('1. Fix {{title}} now\n\n2. Plain {{title}} text');
    expect(mockResolveVars).not.toHaveBeenCalled();
    expect(mockReport).not.toHaveBeenCalled();
  });
});
