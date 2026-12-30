import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import type { ProjectFolderLeft } from '../../shared/types';
import { useToastStore } from '../stores/toast-store';

/**
 * Say that a folder Kangentic was deleting is still on this computer, and where.
 * When one entry inside keeps it there, name that entry, and show it on a click.
 * It stays until closed, since main tries for 30 seconds before it answers and
 * the user may have looked away.
 */
function toastFolderLeft(title: string, folderLeft: ProjectFolderLeft): void {
  const folderPath = folderLeft.path;
  const blockedPath = folderLeft.blockedPath;
  const entryName = blockedPath?.split(/[\\/]/).pop();
  useToastStore.getState().addToast({
    title,
    message: entryName
      ? i18n._(msg`${{ entryName }} inside it can't be deleted.`)
      : i18n._(msg`${{ folderPath }} is still on disk.`),
    variant: 'error',
    persistent: true,
    reported: folderLeft.reported,
    onOpen: () => { void window.electronAPI.shell.showItemInFolder(blockedPath ?? folderPath); },
  });
}

/** A deleted project's folder stayed. */
export function toastProjectFolderLeft(folderLeft: ProjectFolderLeft): void {
  toastFolderLeft(i18n._(msg`Couldn't delete project folder`), folderLeft);
}

/** The worktree of a task that moved to Done stayed. */
export function toastWorktreeFolderLeft(folderLeft: ProjectFolderLeft): void {
  toastFolderLeft(i18n._(msg`Couldn't delete worktree folder`), folderLeft);
}
