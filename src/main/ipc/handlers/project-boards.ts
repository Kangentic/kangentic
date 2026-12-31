/**
 * A project's boards (#1075), for the project sidebar: every project's list,
 * its push, and the writes behind the sidebar's menus.
 *
 * Each write names its project, and none falls back to the open one: the
 * sidebar's menus reach every project.
 *
 * Freshness: the map is pushed whole after a session appears, changes or
 * leaves, a board write is announced, or a `kangentic.json` is applied. It is
 * debounced, and sent only when it differs from the last one.
 */
import { ipcMain } from 'electron';
import { IPC } from '../../../shared/ipc-channels';
import type { BoardsByProject, CreatedProjectBoard, ProjectBoard, ProjectBoardDeleteResult } from '../../../shared/types';
import { deleteProjectBoard } from '../../project-boards/project-board-delete';
import { createProjectBoard, duplicateProjectBoard, renameProjectBoard, reorderProjectBoards } from '../../project-boards/project-board-service';
import { createProjectBoardsTracker } from '../../project-boards/project-boards-tracker';
import { isShuttingDown } from '../../shutdown-state';
import { handlerStepReporter } from '../helpers/handler-step-report';
import type { IpcContext } from '../ipc-context';

/** One board move emits several events back to back; this window makes them one build. */
const PROJECT_BOARDS_PUSH_DEBOUNCE_MS = 250;

export function registerProjectBoardHandlers(context: IpcContext): void {
  const tracker = createProjectBoardsTracker({
    listProjectIds: () => context.projectRepo.list().map((project) => project.id),
    listSessions: () => context.sessionManager.listSessions(),
    onReadFailure: (error) => {
      // report-warning: the sidebar keeps the boards it last had, and nothing the user did failed.
      handlerStepReporter.report(error, { tags: { area: 'projects', step: 'boards_read' }, level: 'warning' });
      console.error('[project-boards] Failed to read a project\'s boards:', error);
    },
  });
  /** What the main window last got. Only it is pushed to, so another window's read does not count. */
  let lastSentJson: string | null = null;
  let pushTimer: ReturnType<typeof setTimeout> | null = null;

  ipcMain.handle(IPC.PROJECT_BOARDS_LIST, async (event): Promise<BoardsByProject> => {
    const boards = await tracker.current();
    if (!context.mainWindow.isDestroyed() && event.sender === context.mainWindow.webContents) lastSentJson = JSON.stringify(boards);
    return boards;
  });

  const push = async (): Promise<void> => {
    if (isShuttingDown() || context.mainWindow.isDestroyed()) return;
    const boards = await tracker.current();
    const json = JSON.stringify(boards);
    if (json === lastSentJson || context.mainWindow.isDestroyed()) return;
    lastSentJson = json;
    context.mainWindow.webContents.send(IPC.PROJECT_BOARDS_CHANGED, boards);
  };
  const schedulePush = (): void => {
    if (pushTimer) return;
    pushTimer = setTimeout(() => {
      pushTimer = null;
      push().catch((error) => {
        // The sidebar keeps the boards it last had; the next session or board event tries again.
        // report-warning: nothing the user did failed.
        handlerStepReporter.report(error, { tags: { area: 'projects', step: 'boards_push' }, level: 'warning' });
        console.error('[project-boards] Failed to push the boards:', error);
      });
    }, PROJECT_BOARDS_PUSH_DEBOUNCE_MS);
  };
  const boardsChanged = (projectId: string): void => {
    tracker.markChanged(projectId);
    schedulePush();
  };
  context.sessionManager.on('session-changed', schedulePush);
  context.sessionManager.on('session-removed', schedulePush);
  context.boardEvents.onBoardChanged(({ projectId }) => boardsChanged(projectId));
  context.boardConfigManager.onApplied(boardsChanged);

  ipcMain.handle(IPC.PROJECT_BOARDS_CREATE, (_, projectId: string, input: { name: string; sourceBoardId?: string }): Promise<CreatedProjectBoard> => (
    input.sourceBoardId
      ? duplicateProjectBoard(context, projectId, input.sourceBoardId, input.name)
      : createProjectBoard(context, projectId, input.name)
  ));

  ipcMain.handle(IPC.PROJECT_BOARDS_RENAME, (_, projectId: string, boardId: string, name: string): Promise<{ board: ProjectBoard; notSavedReason: string | null }> => (
    renameProjectBoard(context, projectId, boardId, name)
  ));

  ipcMain.handle(IPC.PROJECT_BOARDS_REORDER, (_, projectId: string, boardIds: string[]): Promise<{ notSavedReason: string | null }> => (
    reorderProjectBoards(context, projectId, boardIds)
  ));

  ipcMain.handle(IPC.PROJECT_BOARDS_DELETE, (_, projectId: string, boardId: string): Promise<ProjectBoardDeleteResult> => (
    deleteProjectBoard(context, projectId, boardId)
  ));
}
