/**
 * The Workflows progress pill's shape (#1351), on the list rows and the open
 * workflow's header. A user loses the at-a-glance count of what is done and
 * working if the bars drift from the summary, or a mid-change summary draws more
 * bars than the workflow has tasks.
 */

import { describe, expect, it } from 'vitest';
import { PER_TASK_BAR_LIMIT, progressShape } from '../../src/renderer/components/workflows/workflow-progress';

describe('progressShape', () => {
  it('draws one bar per task, done first, then working, then waiting', () => {
    expect(progressShape(5, 2, 1)).toEqual({ kind: 'per-task', bars: ['done', 'done', 'working', 'waiting', 'waiting'] });
  });

  it('keeps a bar per task up to the limit and switches to one shared bar past it', () => {
    const atLimit = progressShape(PER_TASK_BAR_LIMIT, 0, 0);
    expect(atLimit.kind).toBe('per-task');
    expect(atLimit.kind === 'per-task' && atLimit.bars).toHaveLength(PER_TASK_BAR_LIMIT);
    expect(progressShape(PER_TASK_BAR_LIMIT + 8, 5, 5)).toEqual({ kind: 'share', donePercent: 25, workingPercent: 25 });
  });

  it('clamps counts a summary read mid-change can carry past the total', () => {
    expect(progressShape(3, 5, 4)).toEqual({ kind: 'per-task', bars: ['done', 'done', 'done'] });
    expect(progressShape(4, 3, 9)).toEqual({ kind: 'per-task', bars: ['done', 'done', 'done', 'working'] });
    expect(progressShape(20, 18, 9)).toEqual({ kind: 'share', donePercent: 90, workingPercent: 10 });
  });

  it('draws nothing for an empty workflow and ignores negative counts', () => {
    expect(progressShape(0, 0, 0)).toEqual({ kind: 'per-task', bars: [] });
    expect(progressShape(2, -1, -3)).toEqual({ kind: 'per-task', bars: ['waiting', 'waiting'] });
  });
});
