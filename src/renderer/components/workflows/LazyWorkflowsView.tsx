/**
 * Lazy boundary for the Workflows view. React Flow and the canvas load the
 * first time the view opens, never at startup; `scripts/build.js` fails the
 * build if the `xyflow` chunk ever reaches the entry's static import closure.
 */

import { Suspense } from 'react';
import { useLingui } from '@lingui/react/macro';
import { PanelErrorBoundary } from '../PanelErrorBoundary';
import { createChunkLoader, useLoadedChunk } from '../../utils/chunk-loader';

// A chunk loader, not React.lazy: once the chunk is loaded the canvas renders
// on its first commit, with no fallback in between (see `chunk-loader.ts`).
const workflowsViewLoader = createChunkLoader(() =>
  import('./WorkflowsView').then((module) => module.WorkflowsView),
);

function WorkflowsSkeleton() {
  return <div className="h-full bg-surface" data-testid="workflows-skeleton" />;
}

/** The canvas once its chunk is here, and the skeleton until then. */
function LoadedWorkflowsView() {
  const { loaded: WorkflowsView } = useLoadedChunk(workflowsViewLoader);
  if (WorkflowsView === null) return <WorkflowsSkeleton />;
  return <WorkflowsView />;
}

/** The Suspense boundary is a guard: anything in the view that comes to suspend
 *  stops here and does not blank the host. */
export function LazyWorkflowsView() {
  const { t } = useLingui();
  return (
    <PanelErrorBoundary panel="Workflows" message={t`Failed to load the workflows`}>
      <Suspense fallback={<WorkflowsSkeleton />}>
        <LoadedWorkflowsView />
      </Suspense>
    </PanelErrorBoundary>
  );
}
