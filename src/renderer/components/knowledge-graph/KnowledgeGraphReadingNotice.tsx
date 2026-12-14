/**
 * The Knowledge Graph's centered notices, in a module of their own.
 *
 * `LazyKnowledgeGraph` draws "Reading the index" while the body's chunk loads,
 * and the body draws the same notice while its snapshot is read, so the window
 * shows one thing for the whole wait. That only works from a module the lazy
 * boundary can import without the body: nothing here may import the canvas or
 * anything that reaches three.js (`assertVendorChunksLazy` in `scripts/build.js`).
 */

import type { ReactNode } from 'react';
import { LoaderCircle } from 'lucide-react';
import { useLingui } from '@lingui/react/macro';
import { useSpinnerWait } from '../../hooks/useSpinnerWait';

const NOTICE_FRAME_CLASS = 'flex-1 min-h-0 flex items-center justify-center p-8';

export function CenteredNotice({ icon, title, body }: { icon: ReactNode; title: string; body: string }) {
  return (
    <div className={NOTICE_FRAME_CLASS}>
      <div className="max-w-md text-center">
        <div className="flex justify-center text-fg-muted mb-3" aria-hidden>{icon}</div>
        <div className="text-sm font-semibold text-fg mb-1">{title}</div>
        <p className="text-sm text-fg-muted">{body}</p>
      </div>
    </div>
  );
}

/**
 * "Reading the index", drawn once the wait has run 200 ms like every other
 * window's spinner (`useSpinnerWait`). The frame is there from the first
 * commit and the spinner and its words appear in it together. The chunk load
 * and the snapshot read count as one wait, so the notice does not blink when
 * the body takes over from the lazy boundary.
 */
export function KnowledgeGraphReadingNotice() {
  const { t } = useLingui();
  const waited = useSpinnerWait();
  return (
    <div className={NOTICE_FRAME_CLASS} aria-busy="true" data-testid="knowledge-graph-reading">
      {waited && (
        <div className="max-w-md text-center">
          <div className="flex justify-center text-fg-muted mb-3" aria-hidden>
            <LoaderCircle size={22} className="animate-spin" />
          </div>
          <div className="text-sm font-semibold text-fg mb-1">{t`Reading the index`}</div>
          <p className="text-sm text-fg-muted">{t`Loading what this project has indexed.`}</p>
        </div>
      )}
    </div>
  );
}
