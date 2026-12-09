/**
 * The Workflows progress pill's shape (#1351, redrawn from live state in #1407),
 * on the list rows and the open workflow's header. A user loses the at-a-glance
 * read of what is done, working and waiting on them if the dots drift from the
 * counts, if a mid-change summary draws more tasks than the workflow has, or if a
 * big workflow stops showing its live tasks one by one.
 */

import { describe, expect, it } from 'vitest';
import {
  LIVE_DOT_LIMIT,
  PER_TASK_DOT_LIMIT,
  progressShape,
  type ProgressShape,
} from '../../src/renderer/components/workflows/workflow-progress';

/** A shape as a string: a dot is its kind's letter, a bar is the letter and its weight. */
function sketch(shape: ProgressShape): string {
  const letter = { done: 'D', working: 'W', 'needs-you': 'N', idle: 'I' } as const;
  return shape.segments.map((segment) => (segment.dot ? letter[segment.kind] : `${letter[segment.kind]}${segment.weight}`)).join(' ');
}

describe('progressShape', () => {
  it('draws one dot per task: done, working, waiting on you, then nothing running', () => {
    const shape = progressShape({ total: 6, done: 2, working: 1, needsYou: 1 });
    expect(shape.kind).toBe('per-task');
    expect(sketch(shape)).toBe('D D W N I I');
  });

  it('keeps a dot per task up to the limit, then splits done and idle into bars around the live dots', () => {
    expect(progressShape({ total: PER_TASK_DOT_LIMIT, done: 0, working: 0, needsYou: 0 }).kind).toBe('per-task');
    const split = progressShape({ total: PER_TASK_DOT_LIMIT + 1, done: 5, working: 2, needsYou: 1 });
    expect(split.kind).toBe('split');
    expect(sketch(split)).toBe('D5 W W N I5');
  });

  it('turns every kind into a bar by share once the live dots no longer fit', () => {
    const atLimit = progressShape({ total: 40, done: 10, working: LIVE_DOT_LIMIT - 1, needsYou: 1 });
    expect(atLimit.kind).toBe('split');
    const share = progressShape({ total: 40, done: 10, working: 10, needsYou: 10 });
    expect(share.kind).toBe('share');
    expect(sketch(share)).toBe('D10 W10 N10 I10');
  });

  it('leaves out a bar for a kind with no tasks', () => {
    expect(sketch(progressShape({ total: 20, done: 0, working: 3, needsYou: 0 }))).toBe('W W W I17');
    expect(sketch(progressShape({ total: 20, done: 20, working: 0, needsYou: 0 }))).toBe('D20');
  });

  it('clamps counts a summary read mid-change can carry past the total', () => {
    expect(sketch(progressShape({ total: 3, done: 5, working: 4, needsYou: 2 }))).toBe('D D D');
    expect(sketch(progressShape({ total: 4, done: 3, working: 9, needsYou: 9 }))).toBe('D D D W');
  });

  it('draws nothing for an empty workflow and ignores negative counts', () => {
    expect(progressShape({ total: 0, done: 0, working: 0, needsYou: 0 }).segments).toEqual([]);
    expect(sketch(progressShape({ total: 2, done: -1, working: -3, needsYou: -2 }))).toBe('I I');
  });
});
