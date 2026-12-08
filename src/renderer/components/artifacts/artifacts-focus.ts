/**
 * "Edit artifacts" opens a task's edit form at its Artifacts field. The request
 * waits by task id until the field mounts (`field-focus-requests.ts`).
 */

import { useSessionStore } from '../../stores/session-store';
import { createFieldFocusRequests } from '../field-focus-requests';

/** How long a request waits for its form: the click to the mounted field is well under a second. */
export const ARTIFACTS_FOCUS_REQUEST_MS = 10_000;

// hmr-safe: a request lives for the moment between a click and the form it opens; losing one across a Fast Refresh opens the form unscrolled.
const requests = createFieldFocusRequests(ARTIFACTS_FOCUS_REQUEST_MS);

/** Ask the task's Artifacts field to scroll into view and open its add field when it next mounts. */
export function requestArtifactsFocus(taskId: string): void {
  requests.request(taskId);
}

/** Whether a request waits for this task. */
export function hasArtifactsFocusRequest(taskId: string): boolean {
  return requests.has(taskId);
}

/** Whether a request waits for this task, clearing it. */
export function takeArtifactsFocus(taskId: string): boolean {
  return requests.take(taskId);
}

/**
 * From a board card's Artifacts chip: open the task's window on its Artifacts
 * view. A task whose only artifact is local opens on that artifact, since an
 * overview of one card is a step for nothing; otherwise the view opens where
 * it was left.
 */
export function openArtifactsView(taskId: string, onlyLocalArtifactId: string | null): void {
  const session = useSessionStore.getState();
  if (!session.artifactsOpenTasks.has(taskId)) session.toggleArtifactsOpen(taskId);
  if (onlyLocalArtifactId) session.setArtifactsSelected(taskId, onlyLocalArtifactId);
  session.setDetailTaskId(taskId);
}
