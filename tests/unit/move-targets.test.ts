/**
 * What a Move to list offers in a project with several boards (#1075), and the
 * toast that names where the card went. Two boards often repeat a column name,
 * so a list that mixed them would send a card to the wrong one.
 */
import { describe, it, expect } from 'vitest';
import { arrivedOnBoardMessage, boardIdOfLane, hasMoveTargets, movedToBoardMessage, moveTargetsOf } from '../../src/renderer/utils/move-targets';
import type { Swimlane } from '../../src/shared/types';

function lane(id: string, boardId: string, name: string): Swimlane {
  return { id, name, board_id: boardId } as Swimlane;
}

const LANES = [
  lane('home-todo', 'home', 'To Do'), lane('home-build', 'home', 'Build'),
  lane('bugs-todo', 'bugs', 'To Do'), lane('bugs-fix', 'bugs', 'Fix'),
  lane('docs-todo', 'docs', 'To Do'),
];
const BOARDS = [{ id: 'docs', name: 'Docs' }, { id: 'home', name: 'Features' }, { id: 'bugs', name: 'Bugfix' }];

const shapeOf = (targets: ReturnType<typeof moveTargetsOf>) => ({
  own: targets.own.map((column) => column.id),
  others: targets.others.map((board) => [board.boardName, board.lanes.map((column) => column.id)]),
});

describe('moveTargetsOf', () => {
  it('lists the card\'s own board first, then each other board in the project\'s order', () => {
    const targets = moveTargetsOf({ lanes: LANES, boards: BOARDS, boardId: 'home', accepts: (column) => column.id !== 'home-todo' });
    expect(shapeOf(targets)).toEqual({
      own: ['home-build'],
      others: [['Docs', ['docs-todo']], ['Bugfix', ['bugs-todo', 'bugs-fix']]],
    });
  });

  it('leaves out a board with no column to offer', () => {
    const targets = moveTargetsOf({ lanes: LANES, boards: BOARDS, boardId: 'home', accepts: (column) => column.board_id !== 'docs' });
    expect(targets.others.map((board) => board.boardName)).toEqual(['Bugfix']);
  });

  it('has no other boards in a project with one, even before its boards load', () => {
    const lanes = LANES.slice(0, 2);
    expect(shapeOf(moveTargetsOf({ lanes, boards: [], boardId: 'home', accepts: () => true }))).toEqual({ own: ['home-todo', 'home-build'], others: [] });
    expect(hasMoveTargets(moveTargetsOf({ lanes, boards: [], boardId: 'home', accepts: () => false }))).toBe(false);
  });

  it('is one flat list when the board is not known', () => {
    expect(moveTargetsOf({ lanes: LANES, boards: BOARDS, boardId: boardIdOfLane(LANES, 'gone'), accepts: () => true }).own).toHaveLength(5);
  });
});

describe('movedToBoardMessage', () => {
  const moved = (toLaneId: string) => movedToBoardMessage({ taskTitle: 'Fix totals', fromLaneId: 'home-todo', toLaneId, lanes: LANES, boards: BOARDS });

  it('names the column and the board of a move to another board', () => {
    expect(moved('bugs-todo')).toBe('"Fix totals" is now in To Do on Bugfix.');
  });

  it('leaves a move inside the board, or to a column it cannot find, to the caller\'s own line', () => {
    expect(moved('home-build')).toBeNull();
    expect(moved('gone')).toBeNull();
  });
});

describe('arrivedOnBoardMessage', () => {
  const arrived = (taskTitles: string[], toLaneId: string) => arrivedOnBoardMessage({ taskTitles, fromBoardId: 'home', toLaneId, lanes: LANES, boards: BOARDS });

  it('counts several tasks, and names one', () => {
    expect(arrived(['Fix totals', 'Fix tax'], 'bugs-fix')).toBe('2 tasks are now in Fix on Bugfix.');
    expect(arrived(['Fix totals'], 'bugs-fix')).toBe('"Fix totals" is now in Fix on Bugfix.');
  });

  it('says nothing for the board in view, or when no task was made', () => {
    expect(arrived(['Fix totals'], 'home-build')).toBeNull();
    expect(arrived([], 'bugs-fix')).toBeNull();
  });
});
