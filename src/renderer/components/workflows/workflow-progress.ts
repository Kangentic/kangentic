/**
 * The progress pill's shape, as data. Every task is one of four kinds: done,
 * an agent working on it, an agent waiting on you, or nothing running (not
 * started, queued, or paused). The kinds come from each task's live session,
 * never from the column it sits in, so a paused workflow draws no working dot.
 *
 * Three shapes, all in one fixed 118px track so the pill never changes width as
 * agents start and stop:
 *  - `per-task`, up to twelve tasks: one dot each, done first.
 *  - `split`, past twelve tasks with at most eight live: a green bar for the
 *    done tasks, one dot per live task, then a grey bar for the rest.
 *  - `share`, past eight live: every kind becomes a bar by its share.
 */

/** Past this many tasks a dot per task is too thin to read. */
export const PER_TASK_DOT_LIMIT = 12;
/** Past this many live tasks their dots no longer fit beside the two bars. */
export const LIVE_DOT_LIMIT = 8;

export type ProgressKind = 'done' | 'working' | 'needs-you' | 'idle';

/** One element of the track: a dot for one task, or a bar weighted by its count. */
export interface ProgressSegment {
  kind: ProgressKind;
  /** A dot stands for one task and has a fixed width; a bar grows by `weight`. */
  dot: boolean;
  weight: number;
}

export interface ProgressShape {
  kind: 'per-task' | 'split' | 'share';
  segments: ProgressSegment[];
}

/** How many tasks of a workflow are in each state right now. */
export interface ProgressCounts {
  total: number;
  done: number;
  working: number;
  needsYou: number;
}

const ORDER: readonly ProgressKind[] = ['done', 'working', 'needs-you', 'idle'];

/**
 * Counts past the total are clamped (done first, then working, then waiting),
 * so a summary read mid-change never draws more tasks than the workflow has.
 */
export function progressShape(counts: ProgressCounts): ProgressShape {
  const total = Math.max(0, counts.total);
  const done = Math.min(Math.max(0, counts.done), total);
  const working = Math.min(Math.max(0, counts.working), total - done);
  const needsYou = Math.min(Math.max(0, counts.needsYou), total - done - working);
  const idle = total - done - working - needsYou;
  const byKind: Record<ProgressKind, number> = { done, working, 'needs-you': needsYou, idle };

  if (total <= PER_TASK_DOT_LIMIT) {
    const segments = ORDER.flatMap((kind) => Array.from({ length: byKind[kind] }, () => ({ kind, dot: true, weight: 1 })));
    return { kind: 'per-task', segments };
  }
  if (working + needsYou <= LIVE_DOT_LIMIT) {
    const segments: ProgressSegment[] = [];
    if (done > 0) segments.push({ kind: 'done', dot: false, weight: done });
    for (const kind of ['working', 'needs-you'] as const) {
      for (let index = 0; index < byKind[kind]; index += 1) segments.push({ kind, dot: true, weight: 1 });
    }
    if (idle > 0) segments.push({ kind: 'idle', dot: false, weight: idle });
    return { kind: 'split', segments };
  }
  const segments = ORDER.filter((kind) => byKind[kind] > 0).map((kind) => ({ kind, dot: false, weight: byKind[kind] }));
  return { kind: 'share', segments };
}
