/**
 * The Design agent's conversation on a task (#1370): the column on a database
 * from before it, its round trip, and that it never reaches a Task.
 */
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runProjectMigrations } from '../../src/main/db/migrations';
import { TaskRepository } from '../../src/main/db/repositories/task-repository';

const TASK_ID = 'e6c16486-2e84-4348-85f6-a36480245a20';
const CREATED_AT = '2026-01-01T00:00:00.000Z';

let database: Database.Database;
let repository: TaskRepository;

beforeEach(() => {
  database = new Database(':memory:');
  runProjectMigrations(database);
  database.prepare(`INSERT INTO swimlanes (id, name, position, created_at) VALUES ('lane-1', 'Executing', 0, ?)`).run(CREATED_AT);
  database.prepare(`INSERT INTO tasks (id, display_id, title, description, swimlane_id, position, created_at, updated_at) VALUES (?, 1, 'Task', '', 'lane-1', 0, ?, ?)`).run(TASK_ID, CREATED_AT, CREATED_AT);
  repository = new TaskRepository(database);
});

afterEach(() => {
  database.close();
});

describe('design_agent_conversation on tasks', () => {
  it('is added to a database from before it, with none for an existing task, and adding it again changes nothing', () => {
    database.exec('ALTER TABLE tasks DROP COLUMN design_agent_conversation');
    runProjectMigrations(database);
    expect(new TaskRepository(database).getDesignAgentConversation(TASK_ID)).toBeNull();

    repository.setDesignAgentConversation(TASK_ID, 'kept');
    runProjectMigrations(database);
    expect(repository.getDesignAgentConversation(TASK_ID)).toBe('kept');
  });

  it('is kept, forgotten, and answers none for a task that is not there', () => {
    repository.setDesignAgentConversation(TASK_ID, '{"agentName":"claude"}');
    expect(repository.getDesignAgentConversation(TASK_ID)).toBe('{"agentName":"claude"}');
    repository.setDesignAgentConversation(TASK_ID, null);
    expect(repository.getDesignAgentConversation(TASK_ID)).toBeNull();
    expect(repository.getDesignAgentConversation('99999999-2e84-4348-85f6-a36480245a20')).toBeNull();
  });

  it('never rides a Task and never bumps updated_at', () => {
    repository.setDesignAgentConversation(TASK_ID, '{"agentName":"claude"}');
    expect(repository.getById(TASK_ID)).not.toHaveProperty('design_agent_conversation');
    expect(repository.list().find((task) => task.id === TASK_ID)).not.toHaveProperty('design_agent_conversation');
    expect(repository.getById(TASK_ID)?.updated_at).toBe(CREATED_AT);
  });
});
