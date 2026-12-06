import { useBoardStore } from '../../stores/board-store';
import { useProjectStore } from '../../stores/project-store';
import { useSessionStore } from '../../stores/session-store';
import { useWorkflowsPageStore } from '../../stores/workflows-page-store';

/**
 * Leave the Workflows page for a project's board, opening that project first
 * when another one is open, the same switch the rail's project list makes.
 * With a task, the task's window opens on that board too (Open on board). A
 * project that will not open keeps its own toast (`openProject`) and drops the
 * pending task.
 *
 * The list's project chips and the canvas's Open on board both call it. A
 * detached Workflows window has no board beside it, so neither offers it there.
 */
export function showProjectBoard(projectId: string, taskId?: string): void {
  useWorkflowsPageStore.getState().close();
  useBoardStore.getState().setActiveView('board');
  const sessionStore = useSessionStore.getState();
  if (projectId === useProjectStore.getState().currentProject?.id) {
    if (taskId) sessionStore.setDetailTaskId(taskId);
    return;
  }
  if (taskId) sessionStore.setPendingOpenTaskId(taskId);
  void useProjectStore.getState().openProject(projectId).then((outcome) => {
    if (outcome !== 'opened' && taskId) sessionStore.setPendingOpenTaskId(null);
  });
}
