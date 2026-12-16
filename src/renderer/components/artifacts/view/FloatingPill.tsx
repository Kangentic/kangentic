import type { ReactNode } from 'react';
import { Grid2x2 } from 'lucide-react';
import { useLingui } from '@lingui/react/macro';
import { Tooltip } from '../../Tooltip';
import { PILL_CLASS, TOP_PILL_HEIGHT } from './floating-pill-classes';

export function PillDivider() {
  return <span className="mx-0.5 h-4 w-px flex-shrink-0 bg-edge" aria-hidden="true" />;
}

/** The top row over an open artifact: its pill at the left, the view's own buttons at the right. */
export function FloatingRow({ left, right }: { left: ReactNode; right: ReactNode }) {
  return (
    <div className="pointer-events-none absolute inset-x-3 top-3 z-20 flex items-start justify-between gap-2">
      <div className="min-w-0">{left}</div>
      {right && <div className={`${PILL_CLASS} ${TOP_PILL_HEIGHT} flex-shrink-0`} data-testid="artifacts-view-corner">{right}</div>}
    </div>
  );
}

/** The pill of what the view has open: the way back to every artifact, then what is given. */
export function ArtifactPill({ onBack, children }: { onBack: () => void; children: ReactNode }) {
  const { t } = useLingui();
  return (
    <div className={`${PILL_CLASS} ${TOP_PILL_HEIGHT}`} data-testid="artifact-pill">
      <Tooltip label={t`All artifacts`}>
        <button
          type="button"
          onClick={onBack}
          aria-label={t`Back to all artifacts`}
          className="flex-shrink-0 rounded p-1.5 text-fg-muted transition-colors hover:bg-surface-hover hover:text-fg"
          data-testid="artifacts-view-back"
        >
          <Grid2x2 size={14} aria-hidden="true" />
        </button>
      </Tooltip>
      <PillDivider />
      {children}
    </div>
  );
}
