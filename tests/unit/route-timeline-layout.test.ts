/**
 * The Route card's timeline lane (`layoutRouteTimeline`): where each band draws once short gaps are
 * joined, uncovered time is filled as no agent, and a long wait folds. A user loses a readable lane
 * if a merge leaves hairlines, a fold hides work, or the segments stop covering the lane.
 */

import { describe, it, expect } from 'vitest';
import {
  FOLDED_WIDTH_MS, layoutRouteTimeline, segmentAtPercent,
} from '../../src/renderer/components/dialogs/task-detail/completed/route-timeline-layout';
import type { TaskReportActivityBand, TaskReportActivityKind, TaskReportRouteColumn } from '../../src/shared/types';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const T0 = Date.parse('2026-11-02T09:00:00.000Z');
const at = (offsetMs: number) => new Date(T0 + offsetMs).toISOString();

function band(kind: TaskReportActivityKind, startMs: number, durationMs: number, swimlaneId: string | null = 'executing'): TaskReportActivityBand {
  return { kind, startedAt: at(startMs), durationMs, swimlaneId };
}

function column(swimlaneId: string, color: string, visits: Array<[startMs: number, durationMs: number]>): TaskReportRouteColumn {
  return {
    swimlaneId, name: swimlaneId, color, icon: null, role: null, totalMs: visits.reduce((sum, [, durationMs]) => sum + durationMs, 0),
    activeMs: null, waitingMs: null,
    visits: visits.map(([startMs, durationMs]) => ({ startedAt: at(startMs), durationMs, activeMs: null, waitingMs: null })),
  };
}

describe('layoutRouteTimeline', () => {
  it('draws nothing with no bands or an empty span', () => {
    expect(layoutRouteTimeline([], [], at(0), at(HOUR))).toBeNull();
    expect(layoutRouteTimeline([band('active', 0, MINUTE)], [], at(0), at(0))).toBeNull();
  });

  it('joins a gap under 90 s to the band before it, and keeps a longer one as no agent', () => {
    const layout = layoutRouteTimeline([
      band('active', 0, 10 * MINUTE),
      band('active', 10 * MINUTE + 60 * SECOND, 5 * MINUTE),
      band('waiting', 20 * MINUTE, 5 * MINUTE),
    ], [], at(0), at(25 * MINUTE));

    expect(layout?.segments.map((segment) => [segment.kind, segment.endMs - segment.startMs])).toEqual([
      ['active', 16 * MINUTE],
      ['none', 4 * MINUTE],
      ['waiting', 5 * MINUTE],
    ]);
  });

  it('measures a joined band by the recorded time of its own kind, so a tip never counts the joined gap', () => {
    // Two waits around a 78 s gap draw as one stretch, which a tip once read as 1m 33s of waiting.
    const layout = layoutRouteTimeline([
      band('active', 0, 2 * MINUTE),
      band('waiting', 2 * MINUTE, 15 * SECOND),
      band('waiting', 2 * MINUTE + 93 * SECOND, 10 * SECOND),
      band('active', 2 * MINUTE + 103 * SECOND, MINUTE),
    ], [], at(0), at(2 * MINUTE + 163 * SECOND));

    expect(layout?.segments.map((segment) => [segment.kind, segment.endMs - segment.startMs, segment.measuredMs])).toEqual([
      ['active', 2 * MINUTE, 2 * MINUTE],
      ['waiting', 103 * SECOND, 25 * SECOND],
      ['active', MINUTE, MINUTE],
    ]);
  });

  it('fills the time before the first band and after the last as no agent, covering the lane end to end', () => {
    const layout = layoutRouteTimeline([band('active', 10 * MINUTE, 10 * MINUTE)], [], at(0), at(30 * MINUTE));
    const segments = layout?.segments ?? [];

    expect(segments.map((segment) => segment.kind)).toEqual(['none', 'active', 'none']);
    expect(segments[0].leftPercent).toBe(0);
    const last = segments[segments.length - 1];
    expect(last.leftPercent + last.widthPercent).toBeCloseTo(100, 6);
    expect(segments.reduce((sum, segment) => sum + segment.widthPercent, 0)).toBeCloseTo(100, 6);
  });

  it('folds a wait or a stretch with no agent over 2 h to a fixed width, and never folds work', () => {
    const layout = layoutRouteTimeline([
      band('active', 0, 3 * HOUR),
      band('waiting', 3 * HOUR, 48 * HOUR),
      band('active', 51 * HOUR, 30 * MINUTE),
    ], [], at(0), at(51 * HOUR + 30 * MINUTE));
    const [work, wait, finish] = layout?.segments ?? [];

    expect(work).toMatchObject({ kind: 'active', folded: false });
    expect(wait).toMatchObject({ kind: 'waiting', folded: true });
    expect(wait.endMs - wait.startMs).toBe(48 * HOUR);
    // The fold draws at its fixed width beside the real lengths around it.
    const totalDrawnMs = 3 * HOUR + FOLDED_WIDTH_MS + 30 * MINUTE;
    expect(wait.widthPercent).toBeCloseTo((FOLDED_WIDTH_MS / totalDrawnMs) * 100, 6);
    expect(finish.widthPercent).toBeCloseTo((30 * MINUTE / totalDrawnMs) * 100, 6);
  });

  it('places each column stay on the strip on the same folded axis', () => {
    const layout = layoutRouteTimeline([
      band('active', 0, HOUR),
      band('waiting', HOUR, 10 * HOUR),
      band('active', 11 * HOUR, HOUR, 'review'),
    ], [column('executing', '#3b82f6', [[0, 11 * HOUR]]), column('review', '#a855f7', [[11 * HOUR, HOUR]])], at(0), at(12 * HOUR));
    const review = layout?.strip.find((stay) => stay.swimlaneId === 'review');
    const lastSegment = layout?.segments[layout.segments.length - 1];

    expect(layout?.strip.map((stay) => stay.swimlaneId)).toEqual(['executing', 'review']);
    expect(review?.leftPercent).toBeCloseTo(lastSegment?.leftPercent ?? -1, 6);
    expect((review?.leftPercent ?? 0) + (review?.widthPercent ?? 0)).toBeCloseTo(100, 6);
  });

  it('keeps the earlier band where two sessions overlap, so the lane stays one line', () => {
    const layout = layoutRouteTimeline([
      band('active', 0, 10 * MINUTE),
      band('waiting', 5 * MINUTE, 10 * MINUTE),
    ], [], at(0), at(15 * MINUTE));

    expect(layout?.segments.map((segment) => [segment.kind, segment.startMs - T0, segment.endMs - T0])).toEqual([
      ['active', 0, 10 * MINUTE],
      ['waiting', 10 * MINUTE, 15 * MINUTE],
    ]);
  });
});

describe('layoutRouteTimeline span bounds', () => {
  it('draws nothing when every band lies outside the span', () => {
    expect(layoutRouteTimeline([band('active', 2 * HOUR, HOUR)], [], at(0), at(HOUR))).toBeNull();
    expect(layoutRouteTimeline([band('active', -2 * HOUR, HOUR)], [], at(0), at(HOUR))).toBeNull();
  });

  it('clips a band that starts before the span to the span, measuring only the clipped time', () => {
    const layout = layoutRouteTimeline([band('active', -10 * MINUTE, 20 * MINUTE)], [], at(0), at(30 * MINUTE));

    expect(layout?.segments.map((segment) => [segment.kind, segment.startMs - T0, segment.endMs - T0, segment.measuredMs])).toEqual([
      ['active', 0, 10 * MINUTE, 10 * MINUTE],
      ['none', 10 * MINUTE, 30 * MINUTE, 20 * MINUTE],
    ]);
  });

  it('clips a band that runs past the span end to the span end', () => {
    const layout = layoutRouteTimeline([band('active', 20 * MINUTE, 30 * MINUTE)], [], at(0), at(30 * MINUTE));

    expect(layout?.segments.map((segment) => [segment.kind, segment.endMs - T0])).toEqual([
      ['none', 20 * MINUTE],
      ['active', 30 * MINUTE],
    ]);
  });

  it('runs the lane from the first band start to the last band end when the span is unknown', () => {
    const layout = layoutRouteTimeline([
      band('active', 5 * MINUTE, 10 * MINUTE),
      band('waiting', 25 * MINUTE, 5 * MINUTE),
    ], [], null, null);

    expect(layout?.startMs).toBe(T0 + 5 * MINUTE);
    expect(layout?.endMs).toBe(T0 + 30 * MINUTE);
    expect(layout?.segments.map((segment) => segment.kind)).toEqual(['active', 'none', 'waiting']);
  });

  it('drops a band whose start does not parse and still draws the others, with a span or without', () => {
    const unparseable: TaskReportActivityBand = { kind: 'active', startedAt: 'not a date', durationMs: 5 * MINUTE, swimlaneId: 'executing' };
    const parsed = band('waiting', 5 * MINUTE, 10 * MINUTE);

    for (const [startedAt, endedAt] of [[at(0), at(20 * MINUTE)], [null, null]] as const) {
      const layout = layoutRouteTimeline([unparseable, parsed], [], startedAt, endedAt);

      expect(layout).not.toBeNull();
      expect(Number.isFinite(layout?.startMs)).toBe(true);
      expect(Number.isFinite(layout?.endMs)).toBe(true);
      const segments = layout?.segments ?? [];
      expect(segments.some((segment) => segment.kind === 'waiting')).toBe(true);
      expect(segments.some((segment) => segment.kind === 'active')).toBe(false);
      for (const segment of segments) {
        expect(Number.isFinite(segment.leftPercent)).toBe(true);
        expect(Number.isFinite(segment.widthPercent)).toBe(true);
      }
    }
    expect(layoutRouteTimeline([unparseable], [], null, null)).toBeNull();
  });

  it('omits a route visit that lies entirely outside the span, and carries each strip entry its visit start', () => {
    const layout = layoutRouteTimeline(
      [band('active', 0, 30 * MINUTE)],
      [column('executing', '#3b82f6', [[0, 10 * MINUTE], [20 * MINUTE, 10 * MINUTE], [3 * HOUR, 10 * MINUTE]])],
      at(0), at(30 * MINUTE),
    );

    expect(layout?.strip.map((stay) => stay.startMs)).toEqual([T0, T0 + 20 * MINUTE]);
  });
});

describe('layoutRouteTimeline short gaps at the span edges', () => {
  it('joins a trailing gap under 90 s to the last band, which still measures only its recorded time', () => {
    const layout = layoutRouteTimeline([band('active', 0, 10 * MINUTE)], [], at(0), at(10 * MINUTE + 60 * SECOND));

    expect(layout?.segments).toHaveLength(1);
    expect(layout?.segments[0]).toMatchObject({ kind: 'active', measuredMs: 10 * MINUTE });
    expect(layout?.segments[0].endMs - layout?.segments[0].startMs).toBe(10 * MINUTE + 60 * SECOND);
  });

  it('keeps a trailing gap of 90 s or more as no agent', () => {
    const layout = layoutRouteTimeline([band('active', 0, 10 * MINUTE)], [], at(0), at(10 * MINUTE + 90 * SECOND));

    expect(layout?.segments.map((segment) => [segment.kind, segment.endMs - segment.startMs])).toEqual([
      ['active', 10 * MINUTE],
      ['none', 90 * SECOND],
    ]);
  });

  it('keeps a short gap before the first band as no agent, since no band comes before it to take it', () => {
    const layout = layoutRouteTimeline([band('active', 30 * SECOND, 10 * MINUTE)], [], at(0), at(10 * MINUTE + 30 * SECOND));

    expect(layout?.segments.map((segment) => [segment.kind, segment.endMs - segment.startMs])).toEqual([
      ['none', 30 * SECOND],
      ['active', 10 * MINUTE],
    ]);
  });
});

describe('segmentAtPercent', () => {
  it('finds the segment under a point, including its left edge and the lane end', () => {
    const layout = layoutRouteTimeline([
      band('active', 0, 10 * MINUTE),
      band('waiting', 10 * MINUTE, 10 * MINUTE),
      band('approval', 20 * MINUTE, 20 * MINUTE),
    ], [], at(0), at(40 * MINUTE));
    const segments = layout?.segments ?? [];

    expect(segmentAtPercent(segments, 0)?.kind).toBe('active');
    expect(segmentAtPercent(segments, 25)?.kind).toBe('waiting');
    expect(segmentAtPercent(segments, 49.9)?.kind).toBe('waiting');
    expect(segmentAtPercent(segments, 50)?.kind).toBe('approval');
    expect(segmentAtPercent(segments, 100)?.kind).toBe('approval');
    expect(segmentAtPercent([], 10)).toBeNull();
  });
});
