/**
 * The holders of a limited column in the queue snapshot sort by the card's
 * place (`position`), as the waiting tasks do. Runs the real
 * `buildQueueSnapshot`.
 *
 * What a user loses without it: the task detail shows the running agents in
 * the order main happened to list them, so the head of the line is not the
 * card at the top of the column.
 */
import { describe, it, expect, vi } from 'vitest';
import type { QueuedInput } from '../../src/main/pty/session-queue';
import type { CappedColumnTask } from '../../src/main/db/repositories/task-move-repository';

vi.mock('../../src/main/db/database', () => ({ getOpenProjectDb: vi.fn(() => null) }));

const { buildQueueSnapshot } = await import('../../src/main/ipc/helpers/queue-snapshot');

const PROJECT = 'project-a';

function capped(taskId: string, position: number): CappedColumnTask {
  return { taskId, swimlaneId: 'merge', swimlaneName: 'Merge', maxAgents: 3, position };
}

describe('buildQueueSnapshot ordering by position', () => {
  it('sorts the holders, and the waiting tasks, by the card\'s position and not the order they were listed', () => {
    const queued: QueuedInput[] = ['late-wait', 'early-wait'].map((taskId) => (
      { id: `session-${taskId}`, taskId, projectId: PROJECT, command: 'mock', cwd: '/tmp' }
    ));
    const holders = ['low-holder', 'top-holder'].map((taskId) => ({ projectId: PROJECT, taskId, sessionId: `session-${taskId}` }));

    const snapshot = buildQueueSnapshot(queued, holders, () => ({
      name: 'Sample app',
      cappedTasks: [capped('top-holder', 1), capped('low-holder', 4), capped('early-wait', 5), capped('late-wait', 9)],
      task: (taskId: string) => ({ title: taskId, displayId: 1 }),
    }));

    expect(snapshot.columns[0].holders.map((task) => task.taskId)).toEqual(['top-holder', 'low-holder']);
    expect(snapshot.columns[0].waiting.map((task) => task.taskId)).toEqual(['early-wait', 'late-wait']);
  });
});
