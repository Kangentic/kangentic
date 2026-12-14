import type { ReactNode } from 'react';
import { useValuePulse } from '../../hooks/useValuePulse';
import { Tooltip } from '../Tooltip';

/**
 * The shared small-metric tile, split out of KpiTiles so the chrome lives in one
 * place and a consumer can render it without pulling KpiTiles' sparkline/chart
 * import graph into their bundle.
 *
 * Only KpiTiles consumes it today. The Agent Monitor's summary strip is a
 * separate `SummaryTile` in MonitorSummaryCards, because it is the HERO-sized
 * variant (icon chip, `text-3xl` value) rather than this compact one; folding
 * the two together is a worthwhile cleanup but has not been done.
 */

/** Neutral signed delta for the secondary strip: the +/- sign carries the
 *  direction (no redundant arrow glyph), muted (activity metrics, not spend),
 *  with the comparison window in the tooltip. */
function CompactDelta({ delta, baseline }: { delta: number | null; baseline: string }) {
  if (delta === null || baseline === '') return null;
  return (
    <Tooltip label={baseline}>
      <span className="text-[11px] text-fg-muted tabular-nums flex-shrink-0">
        {`${delta >= 0 ? '+' : ''}${Math.round(delta * 100)}%`}
      </span>
    </Tooltip>
  );
}

export interface CompactTileProps {
  label: string;
  icon: ReactNode;
  value: string;
  /** Optional styled rendering of `value` (same text content - `value` still
   *  drives the change pulse and the testid's text). */
  valueNode?: ReactNode;
  sub?: string;
  /** What the tile measures, as its tooltip. */
  tip?: string;
  delta?: number | null;
  deltaBaseline?: string;
  resetKey: string;
  testId: string;
  /** No figure yet: the tile keeps its label and size and pulses a bar where
   *  its value goes. The caller's `resetKey` changes with this, so the bar
   *  becoming a number is not a value pulse. */
  loading?: boolean;
}

/** One card of a metric strip: the same chrome as the hero tiles (and every
 *  other surface on the page), just smaller. The icon is a vertically-centered
 *  anchor spanning BOTH text rows, so label and value share one left edge with
 *  nothing floating beside them. */
export function CompactTile({ label, icon, value, valueNode, sub, tip, delta = null, deltaBaseline = '', resetKey, testId, loading = false }: CompactTileProps) {
  const pulseRef = useValuePulse(value, { resetKey });
  return (
    <Tooltip label={loading ? '' : tip ?? ''}>
      <div className="bg-surface-raised border border-edge rounded-lg px-3 py-2.5 min-w-0 flex items-center gap-2.5" aria-busy={loading || undefined} data-testid={testId}>
        <span className="flex-shrink-0 text-fg-muted" aria-hidden>{icon}</span>
        <div className="flex-1 min-w-0">
          {/* Letter spacing in English only: other languages' labels are longer, and it cut some short. */}
          <div className="text-[11px] uppercase tracking-wider [&:not(:lang(en))]:tracking-normal text-fg-muted truncate">{label}</div>
          {/* Two clean columns: value anchored left, quiet signed delta at the
              cell's far edge - a straight line to scan down the strip. */}
          <div className="flex items-baseline justify-between gap-1.5 mt-0.5 min-w-0">
            <span ref={pulseRef} className="text-sm font-semibold text-fg tabular-nums truncate" data-testid={`${testId}-value`}>
              {loading
                ? <span className="inline-block h-3.5 w-10 rounded bg-surface-hover animate-pulse align-middle" aria-hidden />
                : valueNode ?? value}
            </span>
            {!loading && <CompactDelta delta={delta} baseline={deltaBaseline} />}
          </div>
          {/* While loading, the line a sub-text takes is held (its 11px text at
              the page's 1.5 line height), so the strip does not grow when the
              figures land. */}
          {loading
            ? <div className="text-[11px] h-[1.5em]" aria-hidden />
            : sub && <div className="text-[11px] text-fg-muted tabular-nums truncate">{sub}</div>}
        </div>
      </div>
    </Tooltip>
  );
}
