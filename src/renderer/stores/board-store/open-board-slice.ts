import { type StateCreator } from 'zustand';
import type { Swimlane, Task } from '../../../shared/types';
import { useConfigStore } from '../config-store';
import { currentProjectId } from './current-project-id';
import type { LanePin } from './lane-pins';
import type { BoardStore } from './types';

/**
 * Which of the project's boards is on screen (#1075).
 *
 * The store holds every board's columns and tasks, and the board surfaces read
 * the selectors below. So opening another board is one `set`: no reload, and
 * no task window or terminal remounts.
 */
export interface OpenBoardSlice {
  /** The board last asked for. Read it through `openBoardIdOf`, since that board may be gone. */
  openBoardId: string | null;
  /** Show a board of the open project, leaving the backlog when it is up. */
  showBoard: (boardId: string) => void;
  /** Show the board a loaded task is on, under whatever view is up. Nothing changes when it is the open one. */
  showBoardOfTask: (taskId: string) => void;
}

export const createOpenBoardSlice: StateCreator<BoardStore, [], [], OpenBoardSlice> = (set, get) => ({
  openBoardId: null,
  showBoard: (boardId) => {
    const projectId = currentProjectId();
    if (projectId) useConfigStore.getState().setOpenBoard(projectId, boardId);
    if (get().openBoardId !== boardId || get().activeView !== 'board') set({ openBoardId: boardId, activeView: 'board' });
  },
  showBoardOfTask: (taskId) => {
    const state = get();
    const task = state.tasks.find((candidate) => candidate.id === taskId)
      ?? state.archivedTasks.find((candidate) => candidate.id === taskId);
    const boardId = state.swimlanes.find((lane) => lane.id === task?.swimlane_id)?.board_id;
    if (!boardId || boardId === openBoardIdOf(state)) return;
    const projectId = currentProjectId();
    if (projectId) useConfigStore.getState().setOpenBoard(projectId, boardId);
    set({ openBoardId: boardId });
  },
});

/** The board this project was last left on. Set in the same `set()` as the project's columns. */
export function savedOpenBoardId(projectId: string | null): string | null {
  if (!projectId) return null;
  return useConfigStore.getState().globalConfig.openBoardByProject?.[projectId] ?? null;
}

type OpenBoardState = Pick<BoardStore, 'swimlanes' | 'openBoardId'>;

/** The open board: the one asked for while it exists, else the project's home board. Null before columns load. */
export function openBoardIdOf(state: OpenBoardState): string | null {
  const { swimlanes, openBoardId } = state;
  if (openBoardId !== null && swimlanes.some((lane) => lane.board_id === openBoardId)) return openBoardId;
  return swimlanes[0]?.board_id ?? null;
}

/**
 * A selector whose result is a new array has to return the same one until its
 * inputs change, or every store write re-renders its reader. The whole app
 * shares one board store, so one remembered result per selector is enough.
 */
function rememberLast<Inputs extends readonly unknown[], Result>(
  compute: (...inputs: Inputs) => Result,
): (...inputs: Inputs) => Result {
  // hmr-safe: it only remembers a result its own inputs give, so a copy an update left behind computes the same thing.
  let last: { inputs: Inputs; result: Result } | null = null;
  return (...inputs) => {
    if (last && last.inputs.every((input, index) => Object.is(input, inputs[index]))) return last.result;
    last = { inputs, result: compute(...inputs) };
    return last.result;
  };
}

/** The same array when nothing is left out, which is every read in a project with one board. */
function keepAllOrFilter<Item>(items: Item[], keep: (item: Item) => boolean): Item[] {
  return items.every(keep) ? items : items.filter(keep);
}

const lanesOnBoard = rememberLast((swimlanes: Swimlane[], boardId: string | null): Swimlane[] => (
  keepAllOrFilter(swimlanes, (lane) => lane.board_id === boardId)
));

const otherBoardLaneIds = rememberLast((swimlanes: Swimlane[], boardId: string | null): ReadonlySet<string> => (
  new Set(swimlanes.filter((lane) => lane.board_id !== boardId).map((lane) => lane.id))
));

const tasksOnBoard = rememberLast((
  tasks: Task[],
  otherLaneIds: ReadonlySet<string>,
  lanePins: ReadonlyMap<string, LanePin>,
): Task[] => keepAllOrFilter(tasks, (task) => !otherLaneIds.has(lanePins.get(task.id)?.laneId ?? task.swimlane_id)));

const archivedOnBoard = rememberLast((archivedTasks: Task[], otherLaneIds: ReadonlySet<string>): Task[] => (
  keepAllOrFilter(archivedTasks, (task) => !otherLaneIds.has(task.swimlane_id))
));

export function selectOpenBoardLanes(state: OpenBoardState): Swimlane[] {
  return lanesOnBoard(state.swimlanes, openBoardIdOf(state));
}

/**
 * The open board's tasks. A task being moved counts for the board it was
 * dropped on (`lanePins`), so a list read before the move was written cannot
 * put its card back on the old board for a frame.
 */
export function selectOpenBoardTasks(state: OpenBoardState & Pick<BoardStore, 'tasks' | 'lanePins'>): Task[] {
  return tasksOnBoard(state.tasks, otherBoardLaneIds(state.swimlanes, openBoardIdOf(state)), state.lanePins);
}

const NO_TASK_IDS: ReadonlySet<string> = new Set();

const taskIdsOnOtherBoards = rememberLast((
  tasks: Task[],
  otherLaneIds: ReadonlySet<string>,
  lanePins: ReadonlyMap<string, LanePin>,
): string => {
  if (otherLaneIds.size === 0) return '';
  return tasks.filter((task) => otherLaneIds.has(lanePins.get(task.id)?.laneId ?? task.swimlane_id)).map((task) => task.id).sort().join('\n');
});

const taskIdSet = rememberLast((joinedIds: string): ReadonlySet<string> => (
  joinedIds === '' ? NO_TASK_IDS : new Set(joinedIds.split('\n'))
));

/**
 * The tasks of the project's other boards, whose terminals get no tab in the
 * bottom panel. The set changes only when its members do, since the app's root
 * reads it.
 */
export function selectOtherBoardTaskIds(state: OpenBoardState & Pick<BoardStore, 'tasks' | 'lanePins'>): ReadonlySet<string> {
  return taskIdSet(taskIdsOnOtherBoards(state.tasks, otherBoardLaneIds(state.swimlanes, openBoardIdOf(state)), state.lanePins));
}

/** The open board's Done cards among the ones held (`archivedTasks`). */
export function selectOpenBoardArchivedTasks(state: OpenBoardState & Pick<BoardStore, 'archivedTasks'>): Task[] {
  return archivedOnBoard(state.archivedTasks, otherBoardLaneIds(state.swimlanes, openBoardIdOf(state)));
}

/** How many cards the open board's Done column has, the ones not held included. */
export function selectOpenBoardArchivedCount(
  state: OpenBoardState & Pick<BoardStore, 'archivedTasks' | 'archivedTotalCount' | 'olderCountByBoard'>,
): number {
  const boardId = openBoardIdOf(state);
  if (boardId === null || otherBoardLaneIds(state.swimlanes, boardId).size === 0) return state.archivedTotalCount;
  return selectOpenBoardArchivedTasks(state).length + (state.olderCountByBoard[boardId] ?? 0);
}
