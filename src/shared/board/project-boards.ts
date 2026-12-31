import type { MessageDescriptor } from '@lingui/core';
import { msg, plural } from '@lingui/core/runtime-macro';
import type { ProjectBoard, ProjectBoardDeleteBlock } from '../types';

/**
 * The rules for a project's boards that main and the board's own dialogs must
 * agree on (#1075): what a board is called, which names are taken, and why one
 * cannot be deleted.
 */

/**
 * What the home board is called once a project has a second one and nobody
 * named it. Stored in the database and `kangentic.json`, so it is the
 * same word in every UI language, like a seeded column's name.
 */
export const FIRST_BOARD_NAME = 'Default';

/** A board's name, or the one it takes when the project gets a second board. */
export function boardNameOf(board: Pick<ProjectBoard, 'name'>): string {
  return board.name ?? FIRST_BOARD_NAME;
}

/** Do two names mean the same board? Case and the spaces around a name do not tell boards apart. */
export function isSameBoardName(left: string, right: string): boolean {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

/** The board that already has this name, leaving out the one being renamed. */
export function boardWithName<Board extends Pick<ProjectBoard, 'id' | 'name'>>(
  boards: readonly Board[],
  name: string,
  exceptBoardId?: string,
): Board | undefined {
  return boards.find((board) => board.id !== exceptBoardId && isSameBoardName(boardNameOf(board), name));
}

/** The line the dialog shows, and the refusal an agent gets, for a name another board has. */
export function boardNameTakenMessage(name: string): MessageDescriptor {
  return msg`A board named "${{ name }}" already exists.`;
}

/** Said after the reason when a delete stopped part way. */
export function tasksAlreadyDeletedMessage(count: number): MessageDescriptor {
  return msg`${plural({ count }, { one: '# task was already deleted.', other: '# tasks were already deleted.' })}`;
}

/** Why a board was not deleted, naming what has to change first. */
export function boardDeleteBlockMessage(block: ProjectBoardDeleteBlock): MessageDescriptor {
  switch (block.kind) {
    case 'last-board':
      return msg`A project keeps at least one board.`;
    case 'agents': {
      const tasks = block.tasks.map((task) => `#${task.displayId}`).join(', ');
      const count = block.tasks.length;
      return msg`${plural({ count }, { one: 'An agent is working on', other: 'Agents are working on' })} ${{ tasks }}.`;
    }
    case 'workflows': {
      const titles = block.titles.map((title) => `"${title}"`).join(', ');
      const count = block.titles.length;
      return msg`${plural({ count }, { one: 'An unfinished workflow has', other: 'Unfinished workflows have' })} tasks on this board: ${{ titles }}.`;
    }
    case 'task-failed': {
      const { displayId, reason } = block;
      return msg`Task #${{ displayId }} could not be deleted. ${{ reason }}`;
    }
    case 'tasks-added':
      return msg`A task was added to this board while it was being deleted.`;
  }
}
