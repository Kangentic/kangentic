import { i18n } from '@lingui/core';
import { msg, plural } from '@lingui/core/runtime-macro';
import { POP_OUT_SURFACES, type PopOutChangesFileParams, type PopOutChangesFileSeed } from '../../../../../shared/pop-out/pop-out';
import { useToastStore } from '../../../../stores/toast-store';
import { ipcFailureToastFields } from '../../../../lib/ipc-error';

/**
 * Open one file's diff in its own 'changes-file' window, or focus the one
 * already open for it. Main enforces the cap (maxInstances) and resolves false
 * at it; a refused open and a failed one are reported as toasts. Shared by the
 * Changes panel's "Open in new window" and a file window's markdown preview
 * following a link to another file, so both report the same way.
 *
 * `seed` is the file's text when the caller is already showing it. A window
 * adopted warm draws it at once and then does its own read.
 */
export async function openChangesFileWindow(params: PopOutChangesFileParams, seed?: PopOutChangesFileSeed): Promise<void> {
  try {
    const opened = await window.electronAPI.popOut.open('changes-file', params, seed);
    if (opened) return;
    // changes-file always declares a cap; the fallback only satisfies the type.
    const maxInstances = POP_OUT_SURFACES['changes-file'].maxInstances ?? 0;
    useToastStore.getState().addToast({
      title: i18n._(msg`Window limit reached`),
      message: i18n._(msg`${plural({ maxInstances }, {
        one: '# file diff window is open. Close it to open another.',
        other: '# file diff windows are open. Close one to open another.',
      })}`),
      variant: 'info',
    });
  } catch (error) {
    // report-ok: main's IPC wrap reports a handler's rejection, and the toast shows the reason.
    useToastStore.getState().addToast({
      title: i18n._(msg`Couldn't open file diff`),
      ...ipcFailureToastFields(error, i18n._(msg`The window could not be created.`)),
      variant: 'error',
    });
  }
}
