import { msg } from '@lingui/core/runtime-macro';
import { translateText } from '../../../i18n/translate';
import { ipcFailureToastFields } from '../../../lib/ipc-error';
import { localArtifactsKey, useLocalArtifactsStore } from '../../../stores/local-artifacts-store';
import { useSessionStore } from '../../../stores/session-store';
import { useToastStore } from '../../../stores/toast-store';
import { parseArtifactUrl } from '../../../../shared/artifacts/artifact-platforms';

const COPY_FAILED_TITLE = msg`Couldn't bring it in`;

/**
 * Copy a link, and say why when it fails and its own view is no longer there to say it.
 * `showsLive` is false for the copy taken as the live page is left.
 */
export async function copyArtifactLink(projectId: string, taskId: string, url: string, { showsLive }: { showsLive: boolean }): Promise<void> {
  const ended = await useLocalArtifactsStore.getState().copyLink(projectId, taskId, url, showsLive);
  if (ended?.status !== 'failed') return;
  // The store holds a task only while a view shows it.
  const viewIsUp = useLocalArtifactsStore.getState().byKey[localArtifactsKey(projectId, taskId)] !== undefined;
  if (viewIsUp && useSessionStore.getState().artifactsLink[taskId] === url) return;
  useToastStore.getState().addToast({ title: translateText(COPY_FAILED_TITLE), ...ipcFailureToastFields(ended.error), variant: 'error' });
}

/**
 * Open a link in the Artifacts view the moment it is asked for (#1470): its own view with a
 * spinner, then the copy, the live page of a link that can't be opened, or why the copy failed.
 */
export function openArtifactLink(projectId: string, taskId: string, url: string): void {
  // The copy is marked before the view turns to the link, so the view never finds an older ending.
  void copyArtifactLink(projectId, taskId, url, { showsLive: true });
  // Text that is no web address has nothing to open or try again: the toast says so.
  if (parseArtifactUrl(url)) useSessionStore.getState().setArtifactsLink(taskId, url);
}
