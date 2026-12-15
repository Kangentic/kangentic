import { PopOutButton } from '../../../pop-out/PopOutButton';
import { useSessionStore } from '../../../stores/session-store';
import { flushDetailViewSave } from '../../../stores/session-store/task-changes-panel-slice';
import type { ViewerVersionRef } from '../../../../shared/artifacts/artifact-viewer-protocol';
import type { Task } from '../../../../shared/types';

/**
 * Takes the whole task into a window of its own (#1457), opened on what this view shows: the
 * artifact, its version, and where the canvas is. The rest of the view (the notes, the panels)
 * the new window reads from the task's row, so a save still on its debounce is written first.
 */
export function PopOutTaskButton({ task, projectId, artifactId, version }: {
  task: Task;
  projectId: string;
  artifactId: string;
  /** The version picked in the menu, or null for the latest. */
  version: ViewerVersionRef | null;
}) {
  const place = useSessionStore((state) => state.artifactsPlace[task.id]);
  return (
    <PopOutButton
      kind="task-detail"
      params={{
        taskId: task.id,
        projectId,
        taskDisplayId: task.display_id,
        taskTitle: task.title,
        artifactId,
        ...(version === null ? {} : { version }),
        ...(place ? { place } : {}),
      }}
      onBeforeOpen={() => flushDetailViewSave(task.id).catch(() => {
        // report-ok: main's IPC wrap reports the failed write; the window still opens, on the view last saved
      })}
    />
  );
}
