import { memo, useMemo, useState } from 'react';
import type { CSSProperties, PointerEvent } from 'react';
import { useLingui } from '@lingui/react/macro';
import { Tooltip } from '../../../Tooltip';
import { formatSpan } from '../../../../utils/format-session';
import { formatDateTime, formatMonthDayTime, formatShortTime, isSameLocalDay } from '../../../../lib/datetime';
import { layoutRouteTimeline, segmentAtPercent, type TimelineKind, type TimelineSegment } from './route-timeline-layout';
import type { TaskReportActivity, TaskReportRouteColumn } from '../../../../../shared/types';

/** An approval or a question: the waiting tone, hatched. Theme tokens only. */
const APPROVAL_FILL = 'repeating-linear-gradient(135deg, var(--color-attention) 0 3px, color-mix(in srgb, var(--color-attention) 40%, transparent) 3px 6px)';

const KIND_CLASS: Record<TimelineKind, string> = {
  active: 'bg-active',
  waiting: 'bg-attention',
  approval: '',
  none: 'bg-edge',
};

function fillStyle(kind: TimelineKind): CSSProperties | undefined {
  return kind === 'approval' ? { backgroundImage: APPROVAL_FILL } : undefined;
}

/** A legend swatch in a kind's fill. */
export function TimelineSwatch({ kind }: { kind: TimelineKind }) {
  return <span aria-hidden="true" className={`inline-block h-2.5 w-2.5 flex-shrink-0 rounded-[2px] ${KIND_CLASS[kind]}`} style={fillStyle(kind)} />;
}

/**
 * The Route card's timeline: one lane of bands on the task's real clock (the
 * agent working, waiting on you, waiting on an approval, or no agent running),
 * a strip under it in each column's pill color, and the start and end times.
 *
 * One tip serves the whole lane. The lane reads the band under the pointer
 * (`segmentAtPercent`) and draws a marker over it, and the marker carries the
 * tip: a long task has hundreds of bands, and a tip on each would mount
 * hundreds of tip triggers.
 *
 * The lane is not a Tab stop. Its tips are pointer detail, and the legend beside it
 * shows the same totals as text; a focusable lane with no key that moves along it
 * would be a stop that does nothing, since a tip opens only on Tab focus of its trigger.
 */
export function RouteTimeline({ activity, route, startedAt, endedAt, ariaLabel }: {
  activity: TaskReportActivity;
  route: ReadonlyArray<TaskReportRouteColumn>;
  startedAt: string | null;
  endedAt: string | null;
  /** The lane's accessible name: the three totals the legend shows. */
  ariaLabel: string;
}) {
  const { t } = useLingui();
  const layout = useMemo(
    () => layoutRouteTimeline(activity.bands, route, startedAt, endedAt),
    [activity.bands, route, startedAt, endedAt],
  );
  const [hovered, setHovered] = useState<TimelineSegment | null>(null);
  const columnNames = useMemo(() => new Map(route.map((column) => [column.swimlaneId, column.name])), [route]);

  if (!layout) return null;

  const tipFor = (segment: TimelineSegment): string => {
    // The measured time of the kind it names, never the drawn width: a short gap the band joined
    // is drawn in its color but never counted, so the tip agrees with the legend.
    const lengthText = formatSpan(segment.measuredMs);
    if (segment.folded) {
      const fromText = formatDateTime(segment.startMs);
      const toText = formatDateTime(segment.endMs);
      return segment.kind === 'none'
        ? t`No agent for ${lengthText}, ${fromText} to ${toText}`
        : t`Waited ${lengthText} on you, ${fromText} to ${toText}`;
    }
    const timeText = formatMonthDayTime(segment.startMs);
    const columnName = segment.swimlaneId ? columnNames.get(segment.swimlaneId) : undefined;
    if (columnName) {
      switch (segment.kind) {
        case 'active': return t`${columnName}, ${timeText}: active, ${lengthText}`;
        case 'waiting': return t`${columnName}, ${timeText}: waiting on you, ${lengthText}`;
        case 'approval': return t`${columnName}, ${timeText}: waiting on an approval, ${lengthText}`;
        case 'none': return t`${columnName}, ${timeText}: no agent, ${lengthText}`;
      }
    }
    switch (segment.kind) {
      case 'active': return t`${timeText}: active, ${lengthText}`;
      case 'waiting': return t`${timeText}: waiting on you, ${lengthText}`;
      case 'approval': return t`${timeText}: waiting on an approval, ${lengthText}`;
      case 'none': return t`${timeText}: no agent, ${lengthText}`;
    }
  };

  // The lane's two ends: times alone when the task began and ended on one day, else with the date.
  const sameDay = isSameLocalDay(layout.startMs, layout.endMs);
  const endLabel = (milliseconds: number): string => (sameDay ? formatShortTime(milliseconds) : formatMonthDayTime(milliseconds));

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const bounds = event.currentTarget.getBoundingClientRect();
    if (bounds.width <= 0) return;
    const percent = ((event.clientX - bounds.left) / bounds.width) * 100;
    const segment = segmentAtPercent(layout.segments, percent);
    if (segment !== hovered) setHovered(segment);
  };

  return (
    <div className="mb-3 flex flex-col gap-1" data-testid="route-timeline">
      <div
        role="group"
        aria-label={ariaLabel}
        className="relative h-[14px] w-full overflow-hidden rounded-[3px]"
        onPointerMove={onPointerMove}
        onPointerLeave={() => setHovered(null)}
        data-testid="route-timeline-lane"
      >
        <TimelineBands segments={layout.segments} />
        {hovered && (
          <Tooltip key={`${hovered.startMs}-${hovered.kind}`} label={tipFor(hovered)}>
            <div
              className="absolute top-0 h-full min-w-[4px] rounded-[2px] ring-1 ring-inset ring-fg"
              style={{ left: `${hovered.leftPercent}%`, width: `${hovered.widthPercent}%` }}
              data-testid="route-timeline-hover"
            />
          </Tooltip>
        )}
      </div>
      <div className="relative h-1 w-full overflow-hidden rounded-[2px] bg-edge/40" aria-hidden="true" data-testid="route-timeline-strip">
        {layout.strip.map((stay) => (
          <div
            key={`${stay.swimlaneId}-${stay.startMs}`}
            className="absolute top-0 h-full"
            style={{ left: `${stay.leftPercent}%`, width: `${stay.widthPercent}%`, backgroundColor: stay.color }}
          />
        ))}
      </div>
      <div className="flex justify-between text-[11px] tabular-nums text-fg-faint">
        <span>{endLabel(layout.startMs)}</span>
        <span>{endLabel(layout.endMs)}</span>
      </div>
    </div>
  );
}

/**
 * The lane's bands. Memoized on the layout's segment array, so moving the
 * pointer along the lane re-renders only the hover marker, not every band.
 */
const TimelineBands = memo(function TimelineBands({ segments }: { segments: ReadonlyArray<TimelineSegment> }) {
  return (
    <>
      {segments.map((segment) => (
        <div
          key={`${segment.startMs}-${segment.kind}`}
          className={`absolute top-0 h-full ${KIND_CLASS[segment.kind]}`}
          style={{ left: `${segment.leftPercent}%`, width: `${segment.widthPercent}%`, ...fillStyle(segment.kind) }}
          data-kind={segment.kind}
          data-testid="route-timeline-band"
        >
          {segment.folded && <FoldMark lengthMs={segment.measuredMs} />}
        </div>
      ))}
    </>
  );
});

/** A folded stretch's break mark: two slashes and its real length. */
function FoldMark({ lengthMs }: { lengthMs: number }) {
  return (
    <div className="absolute inset-0 flex items-center justify-center gap-[3px] overflow-hidden bg-surface-hover/70" data-testid="route-timeline-fold">
      <span aria-hidden="true" className="h-full w-px -skew-x-[20deg] bg-fg-muted" />
      <span className="whitespace-nowrap px-0.5 text-[11px] leading-[14px] text-fg-secondary">{formatSpan(lengthMs)}</span>
      <span aria-hidden="true" className="h-full w-px -skew-x-[20deg] bg-fg-muted" />
    </div>
  );
}
