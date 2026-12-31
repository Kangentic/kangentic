/**
 * Tools that make, change and delete a project's boards (#1075). They run the
 * same service as the left panel (`project-boards/`). None is a
 * `commandHandlers` entry, so none is on a paired phone's allowlist.
 *
 * A refusal is thrown: the server turns it into a tool error the agent reads.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod/v4';
import { englishText } from '../../../shared/i18n/english';
import { RefusalError } from '../../../shared/error-reporting/refusal';
import { FIRST_BOARD_NAME, boardDeleteBlockMessage, boardNameOf, tasksAlreadyDeletedMessage } from '../../../shared/board/project-boards';
import type { ProjectBoard } from '../../../shared/types';
import { BoardRepository } from '../../db/repositories/board-repository';
import { SwimlaneRepository } from '../../db/repositories/swimlane-repository';
import type { IpcContext } from '../../ipc/ipc-context';
import { boardDeleteBlock, deleteProjectBoard, tasksOnBoard } from '../../project-boards/project-board-delete';
import {
  copyBoardToProject,
  createProjectBoard,
  duplicateProjectBoard,
  renameProjectBoard,
  reorderProjectBoards,
  requireCurrentProject,
} from '../../project-boards/project-board-service';
import type { ApprovalDeed } from '../../running-work-approval/owner-approval';
import { requireBoard } from '../commands/board-resolver';
import { counted } from '../../shared/counted';
import { MUTATING_ANNOTATIONS } from './annotations';
import { BOARD_SELECTOR_DESCRIPTION, PROJECT_SELECTOR_DESCRIPTION, type McpToolResult } from './handler-helpers';
import { movedTo } from './left-panel-order';
import { IN_THE_LEFT_PANEL, withOwnersYes } from './owner-deed';
import type { RequestResolver, ResolvedProject } from './project-resolver';

export function registerBoardTools(server: McpServer, resolver: RequestResolver, callerSessionId: string | null): void {
  server.registerTool(
    'kangentic_create_board',
    {
      description: 'Add a board to a project. A project can hold several boards, each with its own columns, settings and automations, and one shared backlog. A new board has To Do and Done. To duplicate a board, pass `sourceBoard`: the copy gets its columns, settings and automations, and none of its tasks. Pass `sourceProject` too when that board is in another project. Add columns with kangentic_create_column and its `board`. The board the user has open does not change.',
      inputSchema: z.object({
        name: z.string().describe('Name of the new board. Must differ from the project\'s other boards.'),
        sourceBoard: z.string().optional().describe('Name or id of the board to duplicate.'),
        sourceProject: z.string().optional().describe('Name or id of the project the board to duplicate is in. Omit for the same project. Alone, it duplicates that project\'s only board.'),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ name, sourceBoard, sourceProject, project }): Promise<McpToolResult> => {
      const target = requireProject(resolver, project);
      const source = sourceBoard === undefined && sourceProject === undefined
        ? null
        : boardIn(sourceProject === undefined ? target : requireProject(resolver, sourceProject), sourceBoard, 'No board was created.');
      const created = await resolver.changePlaces((context) => {
        if (!source) return createProjectBoard(context, target.projectId, name);
        if (source.projectId === target.projectId) return duplicateProjectBoard(context, target.projectId, source.board.id, name);
        return copyBoardToProject(context, { projectId: source.projectId, boardId: source.board.id }, { projectId: target.projectId, name });
      });
      const columns = new SwimlaneRepository(target.context.getProjectDb()).listForBoard(created.board.id).map((column) => column.name);
      const boardName = boardNameOf(created.board);
      return answer([
        `Created board "${boardName}" in "${target.projectName}" (id: ${created.board.id})${source ? `, a copy of "${boardNameOf(source.board)}" without its tasks` : ''}. Columns: ${columns.join(', ')}.`,
        created.namedFirstBoard ? `The project now has several boards, so the one it had is called "${FIRST_BOARD_NAME}". Pass \`board\` to the task and column tools from now on.` : null,
        ...created.notes,
        notSaved(created.notSavedReason),
      ], { id: created.board.id, name: boardName, projectId: target.projectId, columns });
    },
  );

  server.registerTool(
    'kangentic_update_board',
    {
      description: 'Rename a board, or move it to another place among its project\'s boards in the left panel. Its columns are changed with the column tools.',
      inputSchema: z.object({
        board: z.string().describe('Name or id of the board to change.'),
        name: z.string().optional().describe('New name. Must differ from the project\'s other boards.'),
        position: z.number().int().min(1).optional().describe('New place among the project\'s boards, 1 for the first.'),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ board, name, position, project }): Promise<McpToolResult> => {
      if (name === undefined && position === undefined) throw new RefusalError('Pass name, position, or both. The board was not changed.');
      const target = boardIn(requireProject(resolver, project), board, 'The board was not changed.');
      return resolver.changePlaces(async (context) => {
        let notSavedReason: string | null = null;
        if (name !== undefined) ({ notSavedReason } = await renameProjectBoard(context, target.projectId, target.board.id, name));
        if (position !== undefined) {
          // Read after the project's files were taken in: a pull can have added a board.
          await requireCurrentProject(context, target.projectId);
          const ids = new BoardRepository(target.context.getProjectDb()).list().map((candidate) => candidate.id);
          ({ notSavedReason } = await reorderProjectBoards(context, target.projectId, movedTo(ids, target.board.id, position)));
        }
        const names = new BoardRepository(target.context.getProjectDb()).list().map((candidate) => `"${boardNameOf(candidate)}"`);
        return answer([
          `Updated board "${boardNameOf(target.board)}" in "${target.projectName}". Its boards, in order: ${names.join(', ')}.`,
          notSaved(notSavedReason),
        ]);
      });
    },
  );

  server.registerTool(
    'kangentic_delete_board',
    {
      description: 'Delete a board with its columns and every task on it, Done ones included. The user has to say yes first: the first call changes nothing and returns the question to ask them, and the same call after their yes deletes it. Refused for a project\'s only board, while an agent works on one of its tasks, and while an unfinished workflow uses it. The project\'s backlog stays.',
      inputSchema: z.object({
        board: z.string().describe(BOARD_SELECTOR_DESCRIPTION),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ board, project }): Promise<McpToolResult> => {
      const target = boardIn(resolver.withFolderIfNameShared(requireProject(resolver, project)), board, 'No board was deleted.');
      return resolver.changePlaces((context) => withOwnersYes(
        context,
        callerSessionId,
        IN_THE_LEFT_PANEL,
        () => describeBoardDelete(context, target),
        async ({ taskIds }) => {
          const result = await deleteProjectBoard(context, target.projectId, target.board.id, new Set(taskIds));
          if (!result.deleted) {
            const alreadyDeleted = result.deletedTaskCount > 0 ? ` ${englishText(tasksAlreadyDeletedMessage(result.deletedTaskCount))}` : '';
            throw new RefusalError(`The board was not deleted. ${englishText(boardDeleteBlockMessage(result.block))}${alreadyDeleted}`);
          }
          return answer([
            `Deleted board "${boardNameOf(target.board)}" from "${target.projectName}"${taskIds.length > 0 ? ` and its ${counted(taskIds.length, 'task')}` : ''}.`,
            notSaved(result.notSavedReason),
          ]);
        },
      ));
    },
  );
}

type BoardDelete = ApprovalDeed & { taskIds: string[] };

/** What deleting the board would take now, or a refusal when it may not go. */
async function describeBoardDelete(context: IpcContext, target: BoardInProject): Promise<BoardDelete> {
  await requireCurrentProject(context, target.projectId);
  const db = target.context.getProjectDb();
  const board = new BoardRepository(db).getById(target.board.id);
  if (!board) throw new RefusalError('This board no longer exists.');
  const block = boardDeleteBlock(context, target.projectId, board.id);
  if (block) throw new RefusalError(`The board was not deleted. ${englishText(boardDeleteBlockMessage(block))}`);
  const name = boardNameOf(board);
  const taskIds = tasksOnBoard(target.projectId, board.id).map((task) => task.id).sort();
  const subject = `board:${target.projectId}:${board.id}`;
  const goes = taskIds.length > 0 ? ` and its ${counted(taskIds.length, 'task')}, with their worktrees and unmerged work` : '';
  const folder = target.folderIfNameShared;
  return {
    verb: 'delete',
    subject,
    key: [subject, name, ...taskIds].join('\n'),
    names: [{ kind: 'board', name }, { kind: 'project', name: target.projectName }, ...(folder ? [{ kind: 'folder' as const, path: folder }] : [])],
    question: `This deletes the board "${name}" in the project "${target.projectName}"${folder ? ` at ${folder}` : ''}${goes}. It cannot be undone.\nDo you want to delete it?`,
    taskIds,
  };
}

interface BoardInProject extends ResolvedProject {
  board: ProjectBoard;
}

function requireProject(resolver: RequestResolver, selector: string | undefined): ResolvedProject {
  const resolved = resolver.resolveProject(selector);
  if ('error' in resolved) throw new RefusalError(resolved.error);
  return resolved;
}

function boardIn(project: ResolvedProject, selector: string | undefined, consequence: string): BoardInProject {
  // Blank would mean the caller's own board, or the only one, which nobody named.
  if (selector !== undefined && !selector.trim()) throw new RefusalError(`The board's name is blank. ${consequence}`);
  const resolved = requireBoard(project.context.getProjectDb(), project.context, selector, consequence);
  if ('error' in resolved) throw new RefusalError(resolved.error);
  return { ...project, board: resolved.board };
}

function notSaved(reason: string | null): string | null {
  return reason === null ? null : `Warning: kangentic.json was not updated, so the change is on this computer only. ${reason}`;
}

export function answer(lines: ReadonlyArray<string | null>, structuredContent?: Record<string, unknown>): McpToolResult {
  return {
    content: [{ type: 'text' as const, text: lines.filter((line) => line !== null).join('\n') }],
    ...(structuredContent ? { structuredContent } : {}),
  };
}
