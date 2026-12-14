/**
 * Lazy boundary for the Knowledge Graph body.
 *
 * BOTH hosts must go through this wrapper. The pop-out registry chain
 * (`index.tsx` -> `PopOutSurfaceRoot` -> `surfaces/index.ts` ->
 * `knowledge-graph-surface.tsx` -> `PopOutKnowledgeGraphRoot`) is statically reachable from the
 * renderer entry, so a static import of the body anywhere in that chain would
 * pull the canvas code straight back into the main bundle and the split would
 * remove nothing. This is the same trap `LazyStatsDashboard` documents.
 */

import { Suspense } from 'react';
import { useLingui } from '@lingui/react/macro';
import { PanelErrorBoundary } from '../PanelErrorBoundary';
import { createChunkLoader, useLoadedChunk } from '../../utils/chunk-loader';
import { KnowledgeGraphReadingNotice } from './KnowledgeGraphReadingNotice';

// A chunk loader, not React.lazy: once the chunk is loaded the body renders on
// its first commit, with no fallback in between (see `chunk-loader.ts`).
const knowledgeGraphBodyLoader = createChunkLoader(() =>
  import('./KnowledgeGraphBody').then((module) => module.KnowledgeGraphBody),
);

/** Hover-intent warm from the app rail's Graph item, so the first open does not pay
 *  the chunk fetch. The loader imports once. */
export function warmKnowledgeGraph(): void {
  knowledgeGraphBodyLoader.start();
}

interface LazyKnowledgeGraphProps {
  /**
   * Where a question goes when no answering agent or model is chosen yet. The
   * in-app host opens Settings > Knowledge Graph; the detached window has no settings
   * panel, so it passes nothing and the box names the place instead.
   */
  onChooseAnswerAgent?: () => void;
  /**
   * Opens a task on the board, for an answer row whose task has no recorded
   * conversation to open instead. Absent in the detached window, which has no
   * board, so such a row shows but cannot be opened there.
   */
  onRevealTask?: (taskId: string, projectId?: string) => void;
  /** Opens Settings > Knowledge Graph from the Index flyout. Absent in the detached
   *  window, which has no settings panel, so the flyout shows no button there. */
  onOpenSettings?: () => void;
}

/**
 * The body once its chunk is here. Until then, the notice the body itself
 * draws while it reads the index, so the window shows one thing for the whole
 * wait and not three pulsing cards followed by a notice.
 */
function LoadedKnowledgeGraph(props: LazyKnowledgeGraphProps) {
  const { loaded: KnowledgeGraphBody } = useLoadedChunk(knowledgeGraphBodyLoader);
  if (KnowledgeGraphBody === null) return <KnowledgeGraphReadingNotice />;
  return <KnowledgeGraphBody {...props} />;
}

/** The Suspense boundary is a guard: anything in the body that comes to suspend
 *  stops here and does not blank the host. */
export function LazyKnowledgeGraph({ onChooseAnswerAgent, onRevealTask, onOpenSettings }: LazyKnowledgeGraphProps = {}) {
  const { t } = useLingui();
  return (
    <PanelErrorBoundary panel="Knowledge Graph" message={t`Failed to load the Knowledge Graph`}>
      <Suspense fallback={<KnowledgeGraphReadingNotice />}>
        <LoadedKnowledgeGraph onChooseAnswerAgent={onChooseAnswerAgent} onRevealTask={onRevealTask} onOpenSettings={onOpenSettings} />
      </Suspense>
    </PanelErrorBoundary>
  );
}
