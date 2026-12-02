/**
 * Where the Route card's timeline lane draws each band, on the task's own
 * clock. Pure: the report's bands and visits in, positioned segments out, so
 * its rules are unit tested on plain data.
 *
 * The lane covers the task's span. Time no band covers is "no agent". A gap
 * under `MERGE_GAP_MS` goes to the band before it, so a turn that ended a
 * moment before the next began does not draw a grey hairline. A waiting or
 * no-agent stretch over `FOLD_OVER_MS` draws `FOLDED_WIDTH_MS` wide with a
 * break mark, so a task that waited a weekend still shows its work.
 */

import type { TaskReportActivityBand, TaskReportActivityKind, TaskReportRouteColumn } from '../../../../../shared/types';

/** A gap between bands shorter than this joins the band before it. */
export const MERGE_GAP_MS = 90_000;
/** A waiting or no-agent stretch longer than this folds. */
export const FOLD_OVER_MS = 2 * 60 * 60 * 1000;
/** The width a folded stretch draws at, in the lane's own time. */
export const FOLDED_WIDTH_MS = 25 * 60 * 1000;

/** What a lane segment shows: an activity band, or time with no agent running. */
export type TimelineKind = TaskReportActivityKind | 'none';

/** One stretch of the lane on the task's clock, before it is placed. */
export interface TimelineStretch {
  kind: TimelineKind;
  startMs: number;
  endMs: number;
  swimlaneId: string | null;
  /**
   * The time this stretch's own kind was recorded. It is less than `endMs - startMs` when a gap
   * under `MERGE_GAP_MS` joined it: the join is drawn but never counted, so a tip reads the same
   * time the legend adds up.
   */
  measuredMs: number;
}

export interface TimelineSegment extends TimelineStretch {
  /** Position on the lane, 0 to 100, after folding. */
  leftPercent: number;
  widthPercent: number;
  /** Drawn at `FOLDED_WIDTH_MS` with a break mark; its real length is `endMs - startMs`. */
  folded: boolean;
}

/** One column stay on the strip under the lane, in its pill's color. */
export interface TimelineStripSegment {
  swimlaneId: string;
  /** When the visit began: with the column, what tells two visits apart. */
  startMs: number;
  color: string;
  leftPercent: number;
  widthPercent: number;
}

export interface RouteTimelineLayout {
  startMs: number;
  endMs: number;
  segments: TimelineSegment[];
  strip: TimelineStripSegment[];
}

type Stretch = TimelineStretch;

/** The bands as stretches on one line: clipped, overlaps trimmed, short gaps joined, same neighbours merged. */
function stretchesOf(bands: ReadonlyArray<TaskReportActivityBand>, spanStartMs: number, spanEndMs: number): Stretch[] {
  const sorted = bands
    .map((band) => {
      const startMs = Date.parse(band.startedAt);
      const clippedStartMs = Math.max(startMs, spanStartMs);
      const clippedEndMs = Math.min(startMs + band.durationMs, spanEndMs);
      return { kind: band.kind, startMs: clippedStartMs, endMs: clippedEndMs, swimlaneId: band.swimlaneId, measuredMs: clippedEndMs - clippedStartMs };
    })
    .filter((stretch) => Number.isFinite(stretch.startMs) && stretch.endMs > stretch.startMs)
    .sort((first, second) => first.startMs - second.startMs);

  const merged: Stretch[] = [];
  for (const stretch of sorted) {
    const previous = merged[merged.length - 1];
    if (!previous) {
      merged.push({ ...stretch });
      continue;
    }
    // Two sessions can overlap (an isolated column's own beside the main
    // one). The lane is one line, so the earlier band keeps the overlap.
    const startMs = Math.max(stretch.startMs, previous.endMs);
    if (stretch.endMs <= startMs) continue;
    const gapMs = startMs - previous.endMs;
    if (gapMs > 0 && gapMs < MERGE_GAP_MS) previous.endMs = startMs;
    const touches = previous.endMs === startMs;
    const measuredMs = stretch.endMs - startMs;
    if (touches && previous.kind === stretch.kind && previous.swimlaneId === stretch.swimlaneId) {
      previous.endMs = stretch.endMs;
      previous.measuredMs += measuredMs;
    } else {
      merged.push({ ...stretch, startMs, measuredMs });
    }
  }

  // A short gap after the last band joins it, as a short gap between bands
  // does. One before the first band stays no-agent time: no band comes
  // before it to take it.
  const last = merged[merged.length - 1];
  if (last && spanEndMs > last.endMs && spanEndMs - last.endMs < MERGE_GAP_MS) last.endMs = spanEndMs;

  // What no band covers is time with no agent running.
  const filled: Stretch[] = [];
  let cursorMs = spanStartMs;
  for (const stretch of merged) {
    if (stretch.startMs > cursorMs) filled.push({ kind: 'none', startMs: cursorMs, endMs: stretch.startMs, swimlaneId: null, measuredMs: stretch.startMs - cursorMs });
    filled.push(stretch);
    cursorMs = stretch.endMs;
  }
  if (spanEndMs > cursorMs) filled.push({ kind: 'none', startMs: cursorMs, endMs: spanEndMs, swimlaneId: null, measuredMs: spanEndMs - cursorMs });
  return filled;
}

function foldsAway(stretch: Stretch): boolean {
  return stretch.kind !== 'active' && stretch.endMs - stretch.startMs > FOLD_OVER_MS;
}

/**
 * The lane's layout, or null when there is nothing to draw (no bands, or a
 * span that is empty or unknown).
 */
export function layoutRouteTimeline(
  bands: ReadonlyArray<TaskReportActivityBand>,
  route: ReadonlyArray<TaskReportRouteColumn>,
  startedAt: string | null,
  endedAt: string | null,
): RouteTimelineLayout | null {
  if (bands.length === 0) return null;
  // With no span, the lane runs from the first band to the last. A band whose
  // date does not parse takes no part, and a loop (not a spread) keeps a
  // long task's thousands of bands off the call stack.
  let firstBandMs = Number.POSITIVE_INFINITY;
  let lastBandMs = Number.NEGATIVE_INFINITY;
  for (const band of bands) {
    const bandStartMs = Date.parse(band.startedAt);
    if (!Number.isFinite(bandStartMs)) continue;
    firstBandMs = Math.min(firstBandMs, bandStartMs);
    lastBandMs = Math.max(lastBandMs, bandStartMs + band.durationMs);
  }
  const parsedStartMs = startedAt ? Date.parse(startedAt) : Number.NaN;
  const parsedEndMs = endedAt ? Date.parse(endedAt) : Number.NaN;
  const startMs = Number.isFinite(parsedStartMs) ? parsedStartMs : firstBandMs;
  const endMs = Number.isFinite(parsedEndMs) ? parsedEndMs : lastBandMs;
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || !(endMs > startMs)) return null;

  const stretches = stretchesOf(bands, startMs, endMs);
  if (stretches.every((stretch) => stretch.kind === 'none')) return null;
  const drawnMs = stretches.map((stretch) => (foldsAway(stretch) ? FOLDED_WIDTH_MS : stretch.endMs - stretch.startMs));
  const totalDrawnMs = drawnMs.reduce((sum, value) => sum + value, 0);

  const segments: TimelineSegment[] = [];
  let leftMs = 0;
  stretches.forEach((stretch, index) => {
    segments.push({
      ...stretch,
      leftPercent: (leftMs / totalDrawnMs) * 100,
      widthPercent: (drawnMs[index] / totalDrawnMs) * 100,
      folded: foldsAway(stretch),
    });
    leftMs += drawnMs[index];
  });

  const percentAt = (timeMs: number): number => {
    const clampedMs = Math.min(Math.max(timeMs, startMs), endMs);
    const segment = segments.find((candidate) => clampedMs <= candidate.endMs) ?? segments[segments.length - 1];
    const lengthMs = segment.endMs - segment.startMs;
    const fraction = lengthMs > 0 ? (clampedMs - segment.startMs) / lengthMs : 0;
    return segment.leftPercent + fraction * segment.widthPercent;
  };

  const strip: TimelineStripSegment[] = [];
  for (const column of route) {
    for (const visit of column.visits) {
      const visitStartMs = Date.parse(visit.startedAt);
      if (!Number.isFinite(visitStartMs)) continue;
      const visitEndMs = visitStartMs + visit.durationMs;
      if (visitEndMs <= startMs || visitStartMs >= endMs) continue;
      const leftPercent = percentAt(visitStartMs);
      const widthPercent = percentAt(visitEndMs) - leftPercent;
      if (widthPercent <= 0) continue;
      strip.push({ swimlaneId: column.swimlaneId, startMs: visitStartMs, color: column.color, leftPercent, widthPercent });
    }
  }
  strip.sort((first, second) => first.leftPercent - second.leftPercent);

  return { startMs, endMs, segments, strip };
}

/** The segment under a point on the lane, 0 to 100: a binary search, since a long task has hundreds. */
export function segmentAtPercent(segments: ReadonlyArray<TimelineSegment>, percent: number): TimelineSegment | null {
  if (segments.length === 0) return null;
  let low = 0;
  let high = segments.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (segments[middle].leftPercent <= percent) low = middle;
    else high = middle - 1;
  }
  return segments[low];
}
