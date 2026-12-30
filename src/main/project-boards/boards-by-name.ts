import type { Project } from '../../shared/types';
import { boardNameOf, isSameBoardName } from '../../shared/board/project-boards';
import { mcpCommandReporter } from '../agent/mcp-http/tool-reporting';
import type { BoardElsewhere } from '../agent/commands/board-resolver';
import { readProjectBoards } from './project-boards-tracker';

/**
 * A project's boards that have a name, for an agent that has to say which one
 * it means. A project that never had a second board has none, so "Default" is
 * never found in every project at once. A project nobody opened is read without
 * opening it, and one that cannot be read has none.
 */
export function namedBoardsOf(projectId: string): Array<{ id: string; name: string }> {
  try {
    const boards = readProjectBoards(projectId, [])?.boards ?? [];
    if (boards.length === 1 && boards[0].name === null) return [];
    return boards.map((board) => ({ id: board.id, name: boardNameOf(board) }));
  } catch (error) {
    // report-warning: the answer only leaves out one project's board names
    mcpCommandReporter.report(error, { tags: { command: 'list_boards' }, level: 'warning' });
    return [];
  }
}

/** Every board of this name in these projects. */
export function findBoardsNamed(projects: readonly Pick<Project, 'id' | 'name'>[], name: string): BoardElsewhere[] {
  return projects.flatMap((project) => namedBoardsOf(project.id)
    .filter((board) => isSameBoardName(board.name, name))
    .map((board) => ({ projectId: project.id, projectName: project.name, boardId: board.id, boardName: board.name })));
}
