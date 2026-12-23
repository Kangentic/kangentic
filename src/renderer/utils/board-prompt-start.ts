/**
 * What the user is told about a prompt picked in the toolbar's Prompts menu.
 * Its terminal starts in the panel's own window (`CommandTerminalWindow`), or in
 * the background when no panel can show it (`useCommandBar`), and both say the
 * same thing.
 */

import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import { ipcFailureToastFields } from '../lib/ipc-error';
import { useProjectStore } from '../stores/project-store';
import { useToastStore } from '../stores/toast-store';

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
    message: i18n._(msg`Stop one of the four terminals first.`),
    variant: 'warning',
  });
}
