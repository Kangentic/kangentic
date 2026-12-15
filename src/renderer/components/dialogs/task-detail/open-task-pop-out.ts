import { useSessionStore } from '../../../stores/session-store';
import { flushDetailViewSave } from '../../../stores/session-store/task-changes-panel-slice';
import type { Task } from '../../../../shared/types';

/**
 * Take the whole task into a window of its own (#1457), opened on what this one shows. The new
 * window reads the saved view from the task's row, so a save still on its debounce is written
 * first. With the Artifacts view showing, the open also carries its artifact, the version picked
 * and where the canvas is.
 */
export async function openTaskPopOut(task: Task, projectId: string, artifactsShown: boolean): Promise<void> {
  const session = useSessionStore.getState();
  const picked = artifactsShown ? session.artifactsPicked[task.id] : undefined;
  const place = session.artifactsPlace[task.id];
  await flushDetailViewSave(task.id).catch(() => {
    // report-ok: main's IPC wrap reports the failed write; the window still opens, on the view last saved
  });
  await window.electronAPI.popOut.open('task-detail', {
    taskId: task.id,
    projectId,
    taskDisplayId: task.display_id,
    taskTitle: task.title,
    ...(artifactsShown ? { artifactsView: true } : {}),
    ...(picked ? { artifactId: picked.artifactId } : {}),
    ...(picked && picked.version !== null ? { version: picked.version } : {}),
    ...(picked && place?.artifactId === picked.artifactId ? { place } : {}),
  });
}
