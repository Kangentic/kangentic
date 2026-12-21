import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import type { ProjectFolderLeft } from '../../shared/types';
import { useToastStore } from '../stores/toast-store';

/**
 * Say that a deleted project's folder is still on this computer, and where. It
 * stays until closed, since main tries for 30 seconds before it answers and the
 * user may have looked away. A click on the card shows the folder.
 */
export function toastProjectFolderLeft(folderLeft: ProjectFolderLeft): void {
  const folderPath = folderLeft.path;
  useToastStore.getState().addToast({
    title: i18n._(msg`Couldn't delete project folder`),
    message: i18n._(msg`${{ folderPath }} is still on disk.`),
    variant: 'error',
    persistent: true,
    reported: folderLeft.reported,
    onOpen: () => { void window.electronAPI.shell.showItemInFolder(folderPath); },
  });
}
