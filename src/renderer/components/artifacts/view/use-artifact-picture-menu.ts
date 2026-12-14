import { useCallback, useState } from 'react';
import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import { useToastStore } from '../../../stores/toast-store';
import { ipcFailureToastFields } from '../../../lib/ipc-error';
import type { ViewerRect, ViewerVersionRef } from '../../../../shared/artifacts/artifact-viewer-protocol';

/** One board of one version, or a selection on it: what Copy image puts on the clipboard. */
export interface ArtifactPictureTarget {
  artifactId: string;
  version: ViewerVersionRef;
  board: number;
  /** A selection's box on the board, when only that part is copied. */
  crop?: ViewerRect;
  /** The artifact and version as the toast names them, already translated. */
  label: string;
}

export interface ArtifactPictureMenuState {
  x: number;
  y: number;
  target: ArtifactPictureTarget;
}

/**
 * Copy image (#1370): main draws the board at its own size out of sight and puts it on the
 * clipboard, which nobody sees, so the toast says it landed.
 */
export function copyArtifactPicture(projectId: string, taskId: string, target: ArtifactPictureTarget): Promise<void> {
  const failureTitle = i18n._(msg`Couldn't copy image`);
  return window.electronAPI.localArtifacts.copyPicture(taskId, target.artifactId, projectId, target.version, target.board, target.crop)
    .then((copied) => {
      useToastStore.getState().addToast(copied
        ? { title: i18n._(msg`Image copied`), message: target.label, variant: 'info' }
        : { title: failureTitle, message: i18n._(msg`The page did not finish drawing.`), variant: 'warning' });
    })
    .catch((error: unknown) => {
      // report-ok: main's IPC wrap reports a handler's rejection, and the toast shows its reason.
      useToastStore.getState().addToast({ title: failureTitle, ...ipcFailureToastFields(error), variant: 'warning' });
    });
}

/** The right-click menu of a card or a board: where it opens, and what its one row copies. */
export function useArtifactPictureMenu(projectId: string, taskId: string) {
  const [menu, setMenu] = useState<ArtifactPictureMenuState | null>(null);
  const open = useCallback((x: number, y: number, target: ArtifactPictureTarget) => setMenu({ x, y, target }), []);
  const close = useCallback(() => setMenu(null), []);
  const copy = useCallback(() => {
    if (menu) void copyArtifactPicture(projectId, taskId, menu.target);
    setMenu(null);
  }, [menu, projectId, taskId]);
  return { menu, open, close, copy };
}
