import { Suspense } from 'react';
import { useLingui } from '@lingui/react/macro';
import { PanelErrorBoundary } from '../PanelErrorBoundary';
import { createChunkLoader, useLoadedChunk } from '../../utils/chunk-loader';

/**
 * The single lazy boundary for the monitor body.
 *
 * BOTH hosts (the in-app overlay and the pop-out window) must import the body
 * through here. If only one did, the body would re-enter the main bundle through
 * the other's static import and the split would silently stop paying for itself -
 * the same trap documented on LazyStatsDashboard.
 *
 * A chunk loader, not React.lazy: once the chunk is loaded the body renders on
 * its first commit, with no fallback in between (see `chunk-loader.ts`).
 */
const monitorBodyLoader = createChunkLoader(() =>
  import('./MonitorBody').then((module) => module.MonitorBody));

function MonitorSkeleton() {
  return (
    <div className="flex-1 min-h-0 p-4 space-y-2" data-testid="monitor-lazy-skeleton">
      {[0, 1, 2, 3].map((index) => (
        <div
          key={index}
          className="h-28 rounded-lg bg-surface-hover animate-pulse"
          style={{ opacity: 1 - index * 0.15 }}
        />
      ))}
    </div>
  );
}

/** The body once its chunk is here, and the skeleton until then. */
function LoadedMonitor() {
  const { loaded: MonitorBody } = useLoadedChunk(monitorBodyLoader);
  if (MonitorBody === null) return <MonitorSkeleton />;
  return <MonitorBody />;
}

/** The Suspense boundary is a guard: anything in the body that comes to suspend
 *  stops here and does not blank the host. */
export function LazyMonitor() {
  const { t } = useLingui();
  return (
    <PanelErrorBoundary panel="agent monitor" message={t`Failed to load the agent monitor`}>
      <Suspense fallback={<MonitorSkeleton />}>
        <LoadedMonitor />
      </Suspense>
    </PanelErrorBoundary>
  );
}
