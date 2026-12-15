import { taskDetailPopOutKey } from '../../shared/pop-out/pop-out';
import { usePopOutStore } from '../stores/pop-out-store';

/**
 * The task is in a window of its own, so this window leaves its view state and its Browser pane
 * alone. Always false inside a pop-out, whose store hears of no windows: the task's own window
 * never defers to itself.
 */
export function isTaskPoppedOut(projectId: string, taskId: string): boolean {
  return Boolean(usePopOutStore.getState().openInstanceKeys[taskDetailPopOutKey(projectId, taskId)]);
}

/** `isTaskPoppedOut` for a component, kept live. False with no project. */
export function useTaskPoppedOut(projectId: string | null, taskId: string): boolean {
  return usePopOutStore((state) => projectId !== null && Boolean(state.openInstanceKeys[taskDetailPopOutKey(projectId, taskId)]));
}
