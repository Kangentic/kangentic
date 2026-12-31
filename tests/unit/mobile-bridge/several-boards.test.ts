/**
 * A phone and a project with several boards (#1075), over the real repositories.
 *
 * The phone app already shipped knows one board per project. What a person
 * loses if this breaks: an alert for an agent waiting on another board is
 * dismissed (the phone reads a task missing from the full view as closed), the
 * phone's board mixes two boards' columns, or a task archived from the phone
 * lands in another board's Done.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { handleTaskMove as HandleTaskMove } from '../../../src/main/ipc/handlers/task-move';
import { openTwoBoards, type TwoBoards } from '../helpers/two-boards';

let project: TwoBoards;
vi.mock('../../../src/main/db/database', () => ({ getProjectDb: () => project.db, getExistingProjectDb: () => project.db }));
vi.mock('../../../src/main/ipc/helpers/queue-snapshot', () => ({ readQueueSnapshot: () => ({ columns: [], global: [] }) }));
const handleTaskMove = vi.hoisted(() => vi.fn((..._args: Parameters<typeof HandleTaskMove>): Promise<void> => Promise.resolve()));
vi.mock('../../../src/main/ipc/handlers/task-move', () => ({ handleTaskMove }));
const refuseMoveOverUnsavedWork = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => null));
vi.mock('../../../src/main/mobile-bridge/handlers/move-unsaved-work', () => ({ refuseMoveOverUnsavedWork }));

import {
  parseReadBoardResponsePayload,
  type CapabilityRequestMessage,
  type JsonValue,
  type ReadBoardSnapshotResponsePayload,
} from '@kangentic/protocol';
import type { IpcContext } from '../../../src/main/ipc/ipc-context';
import { TaskRepository } from '../../../src/main/db/repositories/task-repository';
import { handleMoveTask } from '../../../src/main/mobile-bridge/handlers/move-task';
import { handleReadBoard } from '../../../src/main/mobile-bridge/handlers/read-board';
import type { BridgeSession } from '../../../src/main/mobile-bridge/session/bridge-session';
import { SubscriptionRegistry } from '../../../src/main/mobile-bridge/session/subscription-registry';

const context = {
  projectRepo: { getById: () => ({ id: 'proj-1', name: 'Alpha', path: '/projects/alpha' }) },
  boardEvents: { onBoardChanged: () => () => {} },
  sessionManager: { listSessions: () => [], getActivityCache: () => ({}), getActivityReason: () => null },
  configManager: { getEffectiveConfig: () => ({ agent: { maxConcurrentSessions: 4 } }) },
} as unknown as IpcContext;

const phone = { deviceId: 'device-1', capabilities: new Set(['read-board']) } as unknown as BridgeSession;

function request(verb: CapabilityRequestMessage['verb'], payload: JsonValue): CapabilityRequestMessage {
  return { type: 'capability-request', requestId: 'req-1', verb, payload };
}

/** The snapshot as a phone reads it: through JSON and the package's own parser. */
async function readBoard(view: 'full' | 'sessions'): Promise<ReadBoardSnapshotResponsePayload> {
  const response = await handleReadBoard(
    request('read-board', { projectId: 'proj-1', view }), phone, context, new SubscriptionRegistry(),
    { onTaskSpawnProgressChanged: () => () => {} }, { onQueuePlacesChanged: () => () => {} }, { registrationState: () => 'absent' },
  );
  if (!response.ok) throw new Error(response.error);
  return parseReadBoardResponsePayload(JSON.parse(JSON.stringify(response.payload))) as ReadBoardSnapshotResponsePayload;
}

const addTask = (title: string, board: 'home' | 'other', column: string): string =>
  new TaskRepository(project.db).create({ title, description: '', swimlane_id: project.column(board, column).id }).id;

beforeEach(() => {
  project = openTwoBoards();
  handleTaskMove.mockClear();
  refuseMoveOverUnsavedWork.mockClear();
});

describe('a phone reading a project with several boards', () => {
  it('gets the first board\'s columns, every board beside them, and the tasks of every board', async () => {
    const onHome = addTask('On the first board', 'home', 'Planning');
    const onOther = addTask('On the other board', 'other', 'Planning');

    const snapshot = await readBoard('full');

    const homeColumns = project.swimlanes.listHome().map((column) => column.id);
    expect(snapshot.columns.map((column) => column.id)).toEqual(homeColumns);
    expect(snapshot.boards?.map((board) => ({ name: board.name, columns: board.columns.map((column) => column.id) }))).toEqual([
      { name: 'Default', columns: homeColumns },
      { name: 'Bugfix', columns: project.swimlanes.listForBoard(project.other.id).map((column) => column.id) },
    ]);
    expect(snapshot.tasks.map((task) => task.id).sort()).toEqual([onHome, onOther].sort());
  });

  it('follows the desktop\'s order of boards, and counts the columns of every board', async () => {
    addTask('On the other board', 'other', 'Planning');
    project.boards.reorder([project.other.id, project.home.id]);

    const snapshot = await readBoard('sessions');

    expect(snapshot.boards?.map((board) => board.id)).toEqual([project.other.id, project.home.id]);
    expect(snapshot.columns).toEqual(snapshot.boards?.[0].columns);
    expect(snapshot.taskCountsByColumnId).toEqual({ [project.column('other', 'Planning').id]: 1 });
  });

  it('names no boards for a project with one', async () => {
    for (const column of project.swimlanes.listForBoard(project.other.id)) {
      project.db.prepare('DELETE FROM swimlanes WHERE id = ?').run(column.id);
    }
    project.db.prepare('DELETE FROM boards WHERE id = ?').run(project.other.id);

    const snapshot = await readBoard('full');

    expect(snapshot).not.toHaveProperty('boards');
    expect(snapshot.columns).toHaveLength(project.swimlanes.listHome().length);
  });
});

describe('a phone moving a task on another board', () => {
  const move = (taskId: string, targetSwimlaneId: string) => handleMoveTask(
    request('move-task', { projectId: 'proj-1', taskId, targetSwimlaneId, targetPosition: 0 }), context,
  );

  it('archives it to its own board\'s Done, and checks for unsaved work there', async () => {
    const taskId = addTask('A bug', 'other', 'Planning');

    await move(taskId, project.column('home', 'Done').id);

    const ownDone = project.column('other', 'Done').id;
    expect(refuseMoveOverUnsavedWork.mock.calls[0][1]).toMatchObject({ targetSwimlaneId: ownDone });
    expect(handleTaskMove.mock.calls[0][1]).toMatchObject({ taskId, targetSwimlaneId: ownDone });
  });

  it('sends it to a Done that is not the first board\'s when that one is named', async () => {
    const taskId = addTask('A feature', 'home', 'Planning');
    const target = project.column('other', 'Done').id;

    await move(taskId, target);

    expect(handleTaskMove.mock.calls[0][1]).toMatchObject({ taskId, targetSwimlaneId: target });
  });

  it('sends it to the very column named for any other', async () => {
    const taskId = addTask('A bug', 'other', 'Planning');
    const target = project.column('home', 'Executing').id;

    await move(taskId, target);

    expect(handleTaskMove.mock.calls[0][1]).toMatchObject({ taskId, targetSwimlaneId: target });
  });
});
