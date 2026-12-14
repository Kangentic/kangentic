import { useSessionStore } from '../../stores/session-store';

/**
 * From a board card's Artifacts chip: open the task's window on its Artifacts
 * view. A task whose only artifact is local opens on that artifact, since an
 * overview of one card is a step for nothing; otherwise the view opens where
 * it was left. The open says it is for the view: a To Do task's window opens on
 * its edit form every other way, whatever its saved state says.
 */
export function openArtifactsView(taskId: string, onlyLocalArtifactId: string | null): void {
  const session = useSessionStore.getState();
  if (!session.artifactsOpenTasks.has(taskId)) session.toggleArtifactsOpen(taskId);
  if (onlyLocalArtifactId) session.setArtifactsSelected(taskId, onlyLocalArtifactId);
  session.setDetailTaskId(taskId, { artifactsView: true });
}
