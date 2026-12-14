import { useRef, useState } from 'react';
import { Check, Clock } from 'lucide-react';
import { ActivityMark } from '../ActivityMark';
import { IconSlot } from '../IconSlot';
import { Tooltip, type TooltipRow } from '../Tooltip';
import { formatCoarseDuration } from '../../utils/format-session';
import { activityLineMarkClass, activityLineTextClass, type ActivityLine } from './activity-line';

/** A tip that lists more than the cell shows: a head line over one fact per row. */
export interface ActivityCellTip {
  label: string;
  rows: readonly TooltipRow[];
}

/** The chip's border: the row's amber at 40%, so the chip reads as part of the line. */
const CHIP_BORDER_STYLE = { borderColor: 'color-mix(in srgb, currentColor 40%, transparent)' } as const;

/**
 * The Activity cell, shared by the Agent Monitor's table and a Workflows row:
 * the state mark at 16px, the calm text in the line's tone, and on a wait the
 * amber clock chip with how long it has waited.
 *
 * The mark sits in an `IconSlot` because it changes element type (the check a
 * finished session wears is lucide) inside a clickable row. The tip opens only
 * when it adds something: the text is cut, the line's full text says more than
 * the cell (a working tool's time), or the caller lists more than one task.
 */
export function ActivityCellContent({
  line,
  now,
  tip,
  testId,
  showMark = true,
}: {
  line: ActivityLine;
  /** The shared minute clock (`useMinuteNow`), for the chip. */
  now: number;
  tip?: ActivityCellTip | null;
  testId?: string;
  /** False where the row already draws the mark (the Monitor's list row). */
  showMark?: boolean;
}) {
  const textRef = useRef<HTMLSpanElement>(null);
  const [cut, setCut] = useState(false);
  const measureCut = (): void => {
    const span = textRef.current;
    if (span) setCut(span.scrollWidth > span.clientWidth);
  };
  const chip = line.waitSince === null ? null : formatCoarseDuration(now - line.waitSince);
  const tipOpens = Boolean(tip) || cut || line.tipText !== line.text;
  const glyph = line.mark === 'finished'
    ? <Check size={14} className="text-fg-disabled" aria-label={line.text} />
    : <ActivityMark mark={line.mark} size={16} className={activityLineMarkClass(line.tone)} aria-label={line.text} />;
  return (
    <Tooltip
      label={tip ? tip.label : line.tipText}
      rows={tip ? tip.rows : undefined}
      enabled={tipOpens}
    >
      <span
        className="flex min-w-0 items-center gap-1.5"
        data-testid={testId}
        data-activity-state={line.state}
        onPointerEnter={measureCut}
        onFocus={measureCut}
      >
        {showMark && <IconSlot size={16} className="shrink-0">{glyph}</IconSlot>}
        <span ref={textRef} className={`min-w-0 truncate select-text ${activityLineTextClass(line.tone)}`}>
          {line.text}
        </span>
        {chip && (
          <span
            className="inline-flex h-5 shrink-0 items-center gap-1 rounded-full border px-1.5 text-xs tabular-nums text-attention"
            style={CHIP_BORDER_STYLE}
            data-testid="activity-wait-chip"
          >
            <Clock size={12} aria-hidden />
            {chip}
          </span>
        )}
      </span>
    </Tooltip>
  );
}
