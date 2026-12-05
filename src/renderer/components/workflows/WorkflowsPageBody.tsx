import { useWorkflowsPageStore } from '../../stores/workflows-page-store';
import { WorkflowsListBody } from './WorkflowsListBody';
import { LazyWorkflowsView } from './LazyWorkflowsView';

/**
 * What the Workflows page shows, in the app and in its detached window: the
 * list of every workflow, or one workflow open full width. Only the open
 * workflow loads React Flow (`LazyWorkflowsView`), so the list costs nothing
 * of the canvas.
 */
export function WorkflowsPageBody() {
  const showsWorkflow = useWorkflowsPageStore((state) => state.view.kind === 'workflow');
  return showsWorkflow ? <LazyWorkflowsView /> : <WorkflowsListBody />;
}
