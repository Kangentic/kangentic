import { Maximize, Maximize2, type LucideIcon } from 'lucide-react';
import { useLingui } from '@lingui/react/macro';
import type { ViewerFit } from '../../../../shared/artifacts/artifact-viewer-protocol';
import { Tooltip } from '../../Tooltip';
import { ARTIFACT_ZOOM_KEYS } from './artifact-tool-choice';
import { FLOAT_SURFACE_CLASS } from './floating-pill-classes';

interface ZoomControlProps {
  /** Null until the canvas says where it opened. */
  zoom: number | null;
  /** The fit that is on. */
  fit: ViewerFit | null;
  onReset: () => void;
  /** Left out on the overview, whose cards wrap to the width by themselves. */
  onFitWidth?: () => void;
  onFitView: () => void;
}

/**
 * The zoom of an open canvas (#1370 [55]) and of the overview ([67]), at the
 * bottom right: the percentage goes back to 100%, Fit width makes the boards as
 * wide as the view, and Fit view shows every board at once (#1457). A fit is
 * lit while it stays on. Flush parts whose sizes never change, so none moves
 * under the pointer.
 */
export function ZoomControl({ zoom, fit, onReset, onFitWidth, onFitView }: ZoomControlProps) {
  const { t, i18n } = useLingui();
  const percent = (value: number) => i18n.number(value, { style: 'percent', maximumFractionDigits: 0 });
  const atFull = zoom !== null && Math.round(zoom * 100) === 100;
  return (
    <div className={`pointer-events-auto flex w-fit items-stretch justify-self-end overflow-hidden rounded-lg border border-transparent ${FLOAT_SURFACE_CLASS} has-[:focus-visible]:border-accent`} data-testid="artifact-zoom">
      <Tooltip label={t`Reset zoom to 100%`} keys={ARTIFACT_ZOOM_KEYS.reset}>
        <button
          type="button"
          // A click leaves the keyboard where it was, so the next arrow key draws no focus border here.
          onMouseDown={(event) => event.preventDefault()}
          onClick={onReset}
          aria-label={t`Reset zoom`}
          className={`grid h-8 items-center justify-items-center px-2 text-xs leading-4 tabular-nums outline-none transition-colors hover:bg-surface-hover/50 focus-visible:bg-surface-hover/50 ${atFull ? 'text-fg-muted' : 'text-fg'}`}
          data-testid="artifact-zoom-percent"
        >
          {/* The width of 100%, whatever the number is. */}
          <span className="invisible col-start-1 row-start-1" aria-hidden="true">{percent(1)}</span>
          <span className="col-start-1 row-start-1" data-testid="artifact-zoom-value">{zoom === null ? '' : percent(zoom)}</span>
        </button>
      </Tooltip>
      {onFitWidth && <FitButton icon={Maximize} label={t`Fit width`} keys={ARTIFACT_ZOOM_KEYS.width} lit={fit === 'width'} onFit={onFitWidth} onReset={onReset} testId="artifact-fit-width" />}
      <FitButton icon={Maximize2} label={t`Fit view`} keys={ARTIFACT_ZOOM_KEYS.view} lit={fit === 'view'} onFit={onFitView} onReset={onReset} testId="artifact-fit-view" />
    </div>
  );
}

/** One fit: a press turns it on, and a press while it is lit goes back to 100%. */
function FitButton({ icon: Icon, label, keys, lit, onFit, onReset, testId }: { icon: LucideIcon; label: string; keys: string; lit: boolean; onFit: () => void; onReset: () => void; testId: string }) {
  return (
    <>
      <span className="w-px bg-edge" aria-hidden="true" />
      <Tooltip label={label} keys={keys}>
        <button
          type="button"
          onMouseDown={(event) => event.preventDefault()}
          onClick={lit ? onReset : onFit}
          aria-label={label}
          aria-pressed={lit}
          className={`flex h-8 items-center px-[11px] outline-none transition-colors ${lit ? 'bg-surface-hover text-fg' : 'text-fg-tertiary hover:bg-surface-hover/50 focus-visible:bg-surface-hover/50'}`}
          data-testid={testId}
        >
          <Icon size={14} aria-hidden="true" />
        </button>
      </Tooltip>
    </>
  );
}
