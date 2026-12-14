/**
 * The shell pane's one IPC endpoint (#1302): start the owner's shell, or answer
 * with the one it already has. Hide and Show are the renderer's alone, and the
 * shell's end reaches the renderer as its `session-removed` push.
 */

import { ipcMain } from 'electron';
import { IPC } from '../../../shared/ipc-channels';
import { RefusalError } from '../../../shared/error-reporting/refusal';
import type { Session, ShellPaneOwner } from '../../../shared/types';
import { startShellPane } from '../../shell-pane/shell-pane-service';
import type { IpcContext } from '../ipc-context';

/** The owner as the renderer sent it, checked: it names a folder main starts a process in. */
export function parseShellPaneOwner(value: unknown): ShellPaneOwner {
  if (typeof value === 'object' && value !== null) {
    const candidate = value as { kind?: unknown; taskId?: unknown; slot?: unknown };
    if (candidate.kind === 'task' && typeof candidate.taskId === 'string' && candidate.taskId !== '') {
      return { kind: 'task', taskId: candidate.taskId };
    }
    if (candidate.kind === 'command-terminal' && typeof candidate.slot === 'string' && candidate.slot !== '') {
      return { kind: 'command-terminal', slot: candidate.slot };
    }
  }
  throw new RefusalError('A shell needs a task or a Command Terminal to start beside.');
}

export function registerShellPaneHandlers(context: IpcContext): void {
  ipcMain.handle(IPC.SESSION_SHELL_START, (_, projectId: unknown, owner: unknown): Promise<Session> => {
    if (typeof projectId !== 'string' || projectId === '') {
      throw new RefusalError('A shell needs a project to start in.');
    }
    return startShellPane(context, projectId, parseShellPaneOwner(owner));
  });
}
