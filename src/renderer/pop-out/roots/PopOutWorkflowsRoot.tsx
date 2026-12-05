/**
 * Root for the detached Workflows window.
 *
 * The body is `WorkflowsPageBody`, which reaches the canvas only through
 * `LazyWorkflowsView`, so this module (statically reachable from the renderer
 * entry via the surface registry) drags no React Flow into the main bundle.
 *
 * `data-dismiss-layer="workflows"`: light dismiss needs a scope root per HOST,
 * and this root does NOT render `WorkflowsPage`, so it declares its own, as
 * `PopOutMonitorRoot` does. The task windows over an open workflow mount here
 * too, with the ownership bridge, because each renderer has its own window
 * store and a task opened here must be able to move a detail out of the main
 * window.
 */

import { WorkflowsPageBody } from '../../components/workflows/WorkflowsPageBody';
import { WorkflowsDetailLayer } from '../../components/workflows/WorkflowsDetailLayer';
import { useWorkflowsDetailOwnership } from '../../components/workflows/useWorkflowsDetailOwnership';

export function PopOutWorkflowsRoot() {
  useWorkflowsDetailOwnership();
  return (
    <div className="flex-1 min-h-0 flex flex-col" data-dismiss-layer="workflows">
      <WorkflowsPageBody />
      {/* No status bar and no rail in a detached window. */}
      <WorkflowsDetailLayer insetClass="left-0 bottom-0" />
    </div>
  );
}
