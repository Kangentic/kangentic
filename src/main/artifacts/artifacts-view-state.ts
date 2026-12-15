/**
 * Whether a task's window shows its Artifacts view, as main writes it into the task's saved
 * window state, for a window no renderer has loaded yet. A window that has loaded it hears
 * `artifacts:changed` and saves its own state.
 */

import type { TaskDetailViewState } from '../../shared/types';
import type { TaskRepository } from '../db/repositories/task-repository';
import { localArtifactEvents } from './local/local-artifact-service';

/** The task's saved window state, or null when it does not parse: it is left as it is, as the window leaves it. */
function savedViewState(tasks: TaskRepository, taskId: string): TaskDetailViewState | null {
  const saved = tasks.getById(taskId)?.detail_view_state ?? null;
  if (saved === null) return {};
  let state: unknown;
  try {
    state = JSON.parse(saved);
  } catch {
    // report-ok: a state that does not parse is left as it is, and the window ignores it too
    return null;
  }
  return typeof state === 'object' && state !== null && !Array.isArray(state) ? state : null;
}

/** Save the task's window as open on this artifact. */
export function saveArtifactsOpen(tasks: TaskRepository, taskId: string, artifactId: string): void {
  const state = savedViewState(tasks, taskId);
  if (state === null) return;
  // The view is exclusive, so a Changes panel or Browser pane left open goes away, as it does on a click.
  const next: TaskDetailViewState = { ...state, artifactsOpen: true, artifactsSelected: artifactId, changesOpen: undefined, browserOpen: undefined };
  tasks.setDetailViewState(taskId, JSON.stringify(next));
}

/**
 * Put the task's Artifacts view away in every window showing it, so the window shows the task's
 * own agent. The open artifact, the canvas position and the unsent notes stay saved.
 */
export function closeArtifactsView(tasks: TaskRepository, projectId: string, taskId: string): void {
  const state = savedViewState(tasks, taskId);
  if (state?.artifactsOpen) {
    tasks.setDetailViewState(taskId, JSON.stringify({ ...state, artifactsOpen: undefined } satisfies TaskDetailViewState));
  }
  // Sent whatever the row says: a window can have the view open ahead of its own debounced save.
  localArtifactEvents.emit('changed', { projectId, taskId, artifactId: null, version: null, closes: true });
}
