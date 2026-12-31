import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import { boardDeleteBlockMessage, boardNameTakenMessage, boardWithName, tasksAlreadyDeletedMessage } from '../../../../shared/board/project-boards';
import { ipcFailureToastFields } from '../../../lib/ipc-error';
import { translateText } from '../../../i18n/translate';
import { useBoardStore } from '../../../stores/board-store';
import { useConfigStore } from '../../../stores/config-store';
import { useProjectStore } from '../../../stores/project-store';
import { useToastStore } from '../../../stores/toast-store';

/**
 * What the left panel does with a project's boards (#1075). Plain functions over
 * the stores, so the memoized rows they are handed to never re-render for them.
 */

/**
 * Open a project unless it is the open one already. False when it did not open,
 * which `openProject` has reported, or when another project was opened meanwhile.
 */
async function ensureProjectOpen(projectId: string): Promise<boolean> {
  if (useProjectStore.getState().currentProject?.id === projectId) return true;
  const outcome = await useProjectStore.getState().openProject(projectId);
  return outcome === 'opened' && useProjectStore.getState().currentProject?.id === projectId;
}

function toastBoardFailure(title: string, error: unknown): void {
  useToastStore.getState().addToast({ title, ...ipcFailureToastFields(error), variant: 'error' });
}

/** The board changed, but the file the team shares did not. */
function toastFileNotSaved(reason: string | null): void {
  if (reason === null) return;
  useToastStore.getState().addToast({ title: i18n._(msg`Couldn't update kangentic.json`), message: reason, variant: 'warning' });
}

/** Show a board, opening its project first when another one is open. */
export async function openBoard(projectId: string, boardId: string): Promise<void> {
  // Saved first, so a project opened for it paints this board on its first frame.
  useConfigStore.getState().setOpenBoard(projectId, boardId);
  if (await ensureProjectOpen(projectId)) useBoardStore.getState().showBoard(boardId);
}

/** The Column Manager for one board, or for the board a one-board project has. */
export async function editBoardColumns(projectId: string, boardId: string | null): Promise<void> {
  if (!(await ensureProjectOpen(projectId))) return;
  // A project opened just now may have no columns in the store yet.
  await useBoardStore.getState().loadBoard();
  if (useProjectStore.getState().currentProject?.id !== projectId) return;
  if (boardId !== null) useBoardStore.getState().showBoard(boardId);
  useBoardStore.getState().openBoardManager();
}

/** Its columns are in main only until the board is read again. */
async function showNewBoard(projectId: string, boardId: string): Promise<void> {
  useConfigStore.getState().setOpenBoard(projectId, boardId);
  if (!(await ensureProjectOpen(projectId))) return;
  await useBoardStore.getState().loadBoard();
  if (useProjectStore.getState().currentProject?.id === projectId) useBoardStore.getState().showBoard(boardId);
}

/** Create a board, or a copy of one, and open it. False when it was not made. */
export async function createBoard(projectId: string, name: string, sourceBoardId?: string): Promise<boolean> {
  try {
    const created = await useProjectStore.getState().createBoard(projectId, { name, sourceBoardId });
    toastFileNotSaved(created.notSavedReason);
    void showNewBoard(projectId, created.board.id);
    return true;
  } catch (error) {
    // report-ok: main's IPC wrap reports the handler's rejection, and the toast shows its reason.
    toastBoardFailure(i18n._(msg`Couldn't create board`), error);
    return false;
  }
}

export async function renameBoard(projectId: string, boardId: string, name: string): Promise<void> {
  // Asked here too, because main's refusal is in English.
  const boards = useProjectStore.getState().boardsByProject[projectId]?.boards ?? [];
  if (boardWithName(boards, name, boardId)) {
    useToastStore.getState().addToast({
      title: i18n._(msg`Couldn't rename board`),
      message: translateText(boardNameTakenMessage(name.trim())),
      variant: 'error',
    });
    return;
  }
  try {
    const result = await useProjectStore.getState().renameBoard(projectId, boardId, name);
    toastFileNotSaved(result.notSavedReason);
  } catch (error) {
    // report-ok: main's IPC wrap reports the handler's rejection, and the toast shows its reason.
    toastBoardFailure(i18n._(msg`Couldn't rename board`), error);
  }
}

export async function reorderBoards(projectId: string, boardIds: string[]): Promise<void> {
  try {
    const result = await useProjectStore.getState().reorderBoards(projectId, boardIds);
    toastFileNotSaved(result.notSavedReason);
  } catch (error) {
    // report-ok: main's IPC wrap reports the handler's rejection, and the toast says the order did not save.
    toastBoardFailure(i18n._(msg`Couldn't reorder boards`), error);
  }
}

/** Delete a board and its tasks. The user confirmed the count. */
export async function deleteBoard(projectId: string, boardId: string): Promise<void> {
  try {
    const result = await useProjectStore.getState().deleteBoard(projectId, boardId);
    if (result.deleted) {
      toastFileNotSaved(result.notSavedReason);
    } else {
      const reason = translateText(boardDeleteBlockMessage(result.block));
      const { deletedTaskCount } = result;
      useToastStore.getState().addToast({
        title: i18n._(msg`Couldn't delete board`),
        message: deletedTaskCount > 0 ? `${reason} ${translateText(tasksAlreadyDeletedMessage(deletedTaskCount))}` : reason,
        variant: 'error',
      });
    }
  } catch (error) {
    // report-ok: main's IPC wrap reports the handler's rejection, and the toast shows its reason.
    toastBoardFailure(i18n._(msg`Couldn't delete board`), error);
  }
  // A refused or failed delete can still have deleted some of its tasks.
  if (useProjectStore.getState().currentProject?.id === projectId) await useBoardStore.getState().loadBoard();
}
