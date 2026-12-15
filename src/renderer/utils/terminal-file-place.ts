import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import { convertPathForShell as convertPathForShellOn } from '../../shared/terminal/terminal-paste';
import { ipcFailureToastFields } from '../lib/ipc-error';
import { useToastStore } from '../stores/toast-store';

/** `convertPathForShell` for a terminal on this computer, whose platform the preload reports. */
export function convertPathForShell(filePath: string, shellName: string): string {
  return convertPathForShellOn(filePath, shellName, window.electronAPI.platform);
}

/** A path to paste into a terminal, with the shell whose quoting it takes. */
export interface TerminalFilePlace {
  path: string;
  shellName: string | undefined;
}

/**
 * Where a terminal's program finds a file that is on this computer. For a session on an SSH host
 * main copies the file there first and the host's path comes back; a session here takes the path in
 * its own shell's form. Null when the copy did not land, which a toast says: a path that names
 * nothing on the host is never pasted.
 */
export async function terminalFilePlace(sessionId: string | null | undefined, filePath: string, shellName: string | undefined): Promise<TerminalFilePlace | null> {
  if (sessionId) {
    try {
      const onHost = await window.electronAPI.sessions.copyFileToHost(sessionId, filePath);
      if (onHost) return onHost;
    } catch (error) {
      // report-ok: main's IPC wrap reports a defect; a host that cannot be reached is said in the toast
      useToastStore.getState().addToast({
        title: i18n._(msg`Couldn't send the file to the host`),
        ...ipcFailureToastFields(error),
        variant: 'error',
      });
      return null;
    }
  }
  return { path: shellName ? convertPathForShell(filePath, shellName) : filePath, shellName };
}
