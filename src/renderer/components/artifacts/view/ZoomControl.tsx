import { Scan } from 'lucide-react';
import { useLingui } from '@lingui/react/macro';
import { Tooltip } from '../../Tooltip';

interface ZoomControlProps {
  /** Null until the canvas says where it opened. */
  zoom: number | null;
  fitted: boolean;
  onReset: () => void;
  onFit: () => void;
}

/**
 * The zoom of an open canvas (#1370 [55]) and of the overview ([67]), at the
 * bottom right: the percentage goes back to 100%, and Fit view shows everything,
 * lit while it stays fitted. Two flush halves whose size never changes, so
 * neither moves under the pointer.
 */
export function ZoomControl({ zoom, fitted, onReset, onFit }: ZoomControlProps) {
  const { t, i18n } = useLingui();
  const percent = (value: number) => i18n.number(value, { style: 'percent', maximumFractionDigits: 0 });
  const atFull = zoom !== null && Math.round(zoom * 100) === 100;
  return (
    <div className="pointer-events-auto flex w-fit items-stretch justify-self-end overflow-hidden rounded-lg border border-edge bg-surface-raised shadow-lg has-[:focus-visible]:border-accent" data-testid="artifact-zoom">
      <Tooltip label={t`Reset zoom to 100%`} keys="browser.zoomReset">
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
      <span className="w-px bg-edge" aria-hidden="true" />
      <Tooltip label={t`Fit view`}>
        <button
          type="button"
          onMouseDown={(event) => event.preventDefault()}
          onClick={fitted ? onReset : onFit}
          aria-label={t`Fit view`}
          aria-pressed={fitted}
          className={`flex h-8 items-center px-[11px] outline-none transition-colors ${fitted ? 'bg-surface-hover text-fg' : 'text-fg-tertiary hover:bg-surface-hover/50 focus-visible:bg-surface-hover/50'}`}
          data-testid="artifact-fit-view"
        >
          <Scan size={14} aria-hidden="true" />
        </button>
      </Tooltip>
    </div>
  );
}
