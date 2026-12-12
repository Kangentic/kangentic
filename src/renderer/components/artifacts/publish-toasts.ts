import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import { useLocalArtifactsStore } from '../../stores/local-artifacts-store';
import { useProjectStore } from '../../stores/project-store';
import { useToastStore, type ToastInput } from '../../stores/toast-store';
import { ipcFailureToastFields } from '../../lib/ipc-error';
import type { ArtifactPublishEndedEvent, ArtifactPublishFailure } from '../../../shared/types';
import { publishButtonKey } from '../../../shared/artifacts/local-artifacts';

/**
 * The toasts a Publish ends with (#1370 [85]). A page that lands where the person is looking
 * needs none: the button there turns to Published, so a Publish button on screen for that
 * version holds the success toast back. Every window reports the buttons it shows
 * (`showPublishButton`), and main answers on the end whether a window the person can see shows
 * one (`buttonShown`), since a popped-out Artifacts window shows it while the main window toasts.
 * A failure always toasts, since the button only goes back to Publish and cannot say why.
 */

// hmr-safe: each mounted Publish button adds its key again when it mounts, so a reset loses nothing that matters.
const shownButtons = new Map<string, number>();
// hmr-safe: only batches this window's next report; a reset sends the whole set again on the next change.
let reportQueued = false;

/** Send main this window's whole set once the current changes settle. */
function reportShownButtons(): void {
  if (reportQueued) return;
  reportQueued = true;
  queueMicrotask(() => {
    reportQueued = false;
    window.electronAPI.localArtifacts.showPublishButtons([...shownButtons.keys()]).catch(() => {
      // report-ok: main's IPC wrap reports a handler's rejection; a lost report only lets one extra success toast through
    });
  });
}

/** A Publish button is on screen for this version. Returns its removal. */
export function showPublishButton(projectId: string, taskId: string, artifactId: string, version: number): () => void {
  const key = publishButtonKey(projectId, taskId, artifactId, version);
  const count = shownButtons.get(key) ?? 0;
  shownButtons.set(key, count + 1);
  if (count === 0) reportShownButtons();
  return () => {
    const remaining = (shownButtons.get(key) ?? 1) - 1;
    if (remaining > 0) {
      shownButtons.set(key, remaining);
      return;
    }
    shownButtons.delete(key);
    reportShownButtons();
  };
}

function failureReason(failure: ArtifactPublishFailure | undefined): string {
  switch (failure) {
    case 'agent-exited': return i18n._(msg`The Design agent stopped before it published.`);
    case 'timed-out': return i18n._(msg`No link came back within 10 minutes.`);
    case 'not-saved': return i18n._(msg`The page was published, but its link could not be saved.`);
    case 'no-link':
    default: return i18n._(msg`The Design agent finished without a link.`);
  }
}

/** Where the artifact lives: its task, and its project when that is not the one open. */
function placeOf(taskTitle: string | null, projectName: string | null): string {
  if (taskTitle === null) {
    return projectName === null ? i18n._(msg`Its task was deleted.`) : i18n._(msg`In ${{ projectName }}. Its task was deleted.`);
  }
  return projectName === null ? i18n._(msg`"${{ taskTitle }}"`) : i18n._(msg`"${{ taskTitle }}" in ${{ projectName }}`);
}

export interface PublishEndedToastOptions {
  /** The project's name when it is not the one open, else null. */
  projectName: string | null;
  openPage: (url: string) => void;
  retry: () => void;
}

/** The toast a Publish end raises, or null when it raises none. Pure, so a unit test reads it. */
export function publishEndedToast(event: ArtifactPublishEndedEvent, buttonOnScreen: boolean, options: PublishEndedToastOptions): ToastInput | null {
  const artifactName = event.artifactName;
  const versionTag = i18n._(msg`v${{ version: event.version }}`);
  const place = placeOf(event.taskTitle, options.projectName);
  if (event.outcome === 'published') {
    if (buttonOnScreen || !event.url) return null;
    const url = event.url;
    return {
      title: i18n._(msg`Published ${{ artifactName }}`),
      titleTag: versionTag,
      message: place,
      variant: 'success',
      onOpen: () => options.openPage(url),
    };
  }
  const reason = failureReason(event.failure);
  return {
    title: i18n._(msg`Couldn't publish ${{ artifactName }}`),
    titleTag: versionTag,
    message: event.taskTitle === null ? reason : `${place}. ${reason}`,
    variant: 'error',
    persistent: true,
    action: { label: i18n._(msg`Retry`), icon: 'retry', onClick: options.retry },
  };
}

/** Ask for the same version again, toasting the reason when it cannot be asked. */
function retryPublish(event: ArtifactPublishEndedEvent): void {
  const { projectId, taskId, artifactId, version, artifactName } = event;
  useLocalArtifactsStore.getState().publish(projectId, taskId, artifactId, version).catch((error: unknown) => {
    // report-ok: a refusal (no Design agent, one already publishing) is the reason the toast shows; main reported anything else
    useToastStore.getState().addToast({
      title: i18n._(msg`Couldn't publish ${{ artifactName }}`),
      ...ipcFailureToastFields(error),
      variant: 'error',
    });
  });
}

/** Raise the toast for a Publish that ended. The main window calls it once per end. */
export function toastPublishEnded(event: ArtifactPublishEndedEvent): void {
  const projects = useProjectStore.getState();
  const projectName = projects.currentProject?.id === event.projectId
    ? null
    : projects.projects.find((project) => project.id === event.projectId)?.name ?? null;
  const toast = publishEndedToast(event, event.buttonShown, {
    projectName,
    openPage: (url) => { void window.electronAPI.shell.openExternal(url); },
    retry: () => retryPublish(event),
  });
  if (toast) useToastStore.getState().addToast(toast);
}
