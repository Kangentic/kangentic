import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import { ipcFailureToastFields } from '../lib/ipc-error';
import { useToastStore } from '../stores/toast-store';

export interface PromptSender {
  toTask: (taskId: string, promptId: string, projectId: string | null) => void;
  toCommandTerminal: (sessionId: string, promptId: string) => void;
}

function failed(caught: unknown): void {
  // report-ok: main's IPC wrap reports a handler's rejection, and the toast shows the reason.
  useToastStore.getState().addToast({
    title: i18n._(msg`Couldn't send the prompt`),
    ...ipcFailureToastFields(caught),
    variant: 'error',
  });
}

// Each text is translated when its toast shows, so the sender holds no state and needs no memo.
const promptSender: PromptSender = {
  toTask: (taskId, promptId, projectId) => {
    window.electronAPI.tasks.sendBoardPrompt(taskId, promptId, projectId).then((result) => {
      if (result.outcome !== 'held') return;
      useToastStore.getState().addToast({
        title: i18n._(msg`Held for the next agent`),
        message: i18n._(msg`This task's next agent gets the prompt first.`),
        variant: 'info',
      });
    }, failed); // report-ok: `failed` toasts the reason; main's IPC wrap already reported the rejection.
  },
  toCommandTerminal: (sessionId, promptId) => {
    // report-ok: `failed` toasts the reason; main's IPC wrap already reported the rejection.
    window.electronAPI.sessions.sendBoardPrompt(sessionId, promptId).then(() => undefined, failed);
  },
};

/**
 * Sends a saved prompt to a running agent. A send shows in the agent's
 * terminal, so it gets no toast (toast-shape.md); a prompt held for a task's
 * next agent happens out of sight, so it does.
 *
 * Its own module, not PromptsMenu's: a module that exports a hook beside
 * components is no Fast Refresh boundary, and the task window and Command
 * Terminal menus import the menu.
 */
export function usePromptSender(): PromptSender {
  return promptSender;
}
