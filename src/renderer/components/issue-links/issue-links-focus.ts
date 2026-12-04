/**
 * "Link issue..." and "Edit issues" open a task's edit form at its Issues field
 * (#1317). The request waits by task id until the field mounts
 * (`field-focus-requests.ts`).
 */

import { useSessionStore } from '../../stores/session-store';
import { createFieldFocusRequests } from '../field-focus-requests';

/** How long a request waits for its form: the click to the mounted field is well under a second. */
export const ISSUE_LINKS_FOCUS_REQUEST_MS = 10_000;

// hmr-safe: a request lives for the moment between a click and the form it opens; losing one across a Fast Refresh opens the form unscrolled.
const requests = createFieldFocusRequests(ISSUE_LINKS_FOCUS_REQUEST_MS);

/** Ask the task's Issues field to scroll into view and open its add input when it next mounts. */
export function requestIssueLinksFocus(taskId: string): void {
  requests.request(taskId);
}

/** Whether a request waits for this task. */
export function hasIssueLinksFocusRequest(taskId: string): boolean {
  return requests.has(taskId);
}

/** Whether a request waits for this task, clearing it. */
export function takeIssueLinksFocus(taskId: string): boolean {
  return requests.take(taskId);
}

/** From a board card: open the task's window on its edit form, at Issues. */
export function openIssueLinksEditor(taskId: string): void {
  requestIssueLinksFocus(taskId);
  useSessionStore.getState().setDetailTaskId(taskId, { initialEdit: true });
}
