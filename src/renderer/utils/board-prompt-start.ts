/**
 * The background start of a prompt picked in the toolbar's Prompts menu, and what the
 * user is told about any start of one. Its terminal starts in the panel's own window
 * (`CommandTerminalWindow`), or in the background when no panel can show it, and both
 * say the same thing.
 */

import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import { ipcFailureToastFields } from '../lib/ipc-error';
import { isCrossProjectPageShowing } from '../hooks/useCrossProjectPage';
import { usePopOutStore } from '../stores/pop-out-store';
import { useProjectStore } from '../stores/project-store';
import { useSessionStore } from '../stores/session-store';
import { useToastStore } from '../stores/toast-store';
import { popOutInstanceKey } from '../../shared/pop-out/pop-out';
import { reportRendererFailure } from './renderer-failure';

/** The user has moved to another project, whose board these toasts say nothing about. */
function isAnotherProjectOpen(projectId: string): boolean {
  return useProjectStore.getState().currentProject?.id !== projectId;
}

/** Say what went only partly right in a start that worked. */
export function toastBoardPromptStartWarnings(
  projectId: string,
  result: { checkoutError?: string; promptDeliveryError?: true },
): void {
  if (isAnotherProjectOpen(projectId)) return;
  if (result.promptDeliveryError) {
    useToastStore.getState().addToast({
      title: i18n._(msg`Prompt delivery uncertain`),
      message: i18n._(msg`Check the terminal to see if the opening message arrived.`),
      variant: 'warning',
    });
  } else if (result.checkoutError) {
    useToastStore.getState().addToast({
      title: i18n._(msg`Couldn't check out branch`),
      message: result.checkoutError,
      variant: 'warning',
    });
  }
}

/** The start failed. The caller reports the error; this only tells the user. */
export function toastBoardPromptFailed(projectId: string, error: unknown): void {
  if (isAnotherProjectOpen(projectId)) return;
  useToastStore.getState().addToast({
    title: i18n._(msg`Couldn't run the prompt`),
    ...ipcFailureToastFields(error),
    variant: 'error',
  });
}

/** Every slot is taken, so the prompt has no terminal to open in. */
export function toastNoTerminalForBoardPrompt(): void {
  useToastStore.getState().addToast({
    title: i18n._(msg`Couldn't run the prompt`),
    message: i18n._(msg`Stop a terminal first.`),
    variant: 'warning',
  });
}

/**
 * Start a picked prompt with no panel to start it in: the terminals have a window of
 * their own, or the panel went before it could take the prompt. Main picks the slot.
 *
 * The terminal shows in that window, or in the panel when it is up by then. `openPanel`
 * opens a hidden panel on it. Without that, a panel the user closed or left stays that way.
 */
export async function startBoardPromptInBackground(
  projectId: string,
  promptId: string,
  openPanel?: (sessionId: string) => void,
): Promise<void> {
  try {
    const result = await window.electronAPI.sessions.spawnTransient({ projectId, boardPromptId: promptId });
    toastBoardPromptStartWarnings(projectId, result);
    // A project or a page opened after the pick takes priority over its delayed reveal.
    let project = useProjectStore.getState().currentProject;
    if (project?.id !== projectId || isCrossProjectPageShowing()) return;
    const params = { projectId, projectName: project.name };
    if (usePopOutStore.getState().openInstanceKeys[popOutInstanceKey('command-terminal', params)]) {
      const focused = await window.electronAPI.popOut.focus('command-terminal', {
        ...params,
        focusSessionId: result.session.id,
      });
      if (focused) return;
      project = useProjectStore.getState().currentProject;
      if (project?.id !== projectId || isCrossProjectPageShowing()) return;
    }
    const sessions = useSessionStore.getState();
    if (!openPanel && !sessions.commandBarVisible) return;
    sessions.requestCommandTerminalReveal(result.session);
    openPanel?.(result.session.id);
  } catch (error) {
    reportRendererFailure('command_terminal', 'launch_board_prompt', error);
    toastBoardPromptFailed(projectId, error);
  }
}
