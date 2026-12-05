/**
 * The progress pill's shape, as data: one bar per task while a workflow is
 * small enough for each to read, then one bar filled by share.
 */

/** Past this many tasks a bar per task is too thin to read, so the pill draws one bar. */
export const PER_TASK_BAR_LIMIT = 12;

export type ProgressBarKind = 'done' | 'working' | 'waiting';

export type ProgressShape =
  | { kind: 'per-task'; bars: ProgressBarKind[] }
  | { kind: 'share'; donePercent: number; workingPercent: number };

/**
 * Done tasks first, then the working ones, then the rest. Counts past the total
 * are clamped, so a summary read mid-change never draws more bars than tasks.
 */
export function progressShape(taskCount: number, doneCount: number, workingCount: number): ProgressShape {
  const total = Math.max(0, taskCount);
  const done = Math.min(Math.max(0, doneCount), total);
  const working = Math.min(Math.max(0, workingCount), total - done);
  if (total <= PER_TASK_BAR_LIMIT) {
    const bars: ProgressBarKind[] = [];
    for (let index = 0; index < total; index += 1) {
      if (index < done) bars.push('done');
      else if (index < done + working) bars.push('working');
      else bars.push('waiting');
    }
    return { kind: 'per-task', bars };
  }
  return { kind: 'share', donePercent: (100 * done) / total, workingPercent: (100 * working) / total };
}
