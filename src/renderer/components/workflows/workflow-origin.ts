import { useMonitorStore } from '../../stores/monitor-store';
import { usePopOutStore } from '../../stores/pop-out-store';
import { useProjectStore } from '../../stores/project-store';
import { useWorkflowsPageStore, type WorkflowOrigin } from '../../stores/workflows-page-store';

/**
 * Where a workflow is being opened from, read at the click and before anything
 * closes, for `openWorkflow`'s origin: the Agent Monitor when its in-app page
 * shows (a task window over it), otherwise the open project's board. A task
 * window over the Knowledge Graph records that board too: the Graph is not an
 * origin.
 *
 * Null from the Workflows page itself (its list or a task window over an open
 * workflow), so stepping between workflows forgets the first origin, and with
 * no project open. It lives outside `stores/` because it reads three stores,
 * and a value import between pinned stores risks an import cycle
 * (`hmr-patterns.md`, Pattern E).
 */
export function currentWorkflowOrigin(): WorkflowOrigin | null {
  if (useWorkflowsPageStore.getState().pageOpen) return null;
  const monitorShowing = useMonitorStore.getState().monitorOpen
    && !usePopOutStore.getState().isOpen('monitor', {});
  if (monitorShowing) return { kind: 'monitor' };
  const projectId = useProjectStore.getState().currentProject?.id ?? null;
  return projectId ? { kind: 'board', projectId } : null;
}
