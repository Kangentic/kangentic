import { useLingui } from '@lingui/react/macro';
import type { WorkflowSummary } from '../../../shared/types';
import { Tooltip } from '../Tooltip';
import { progressShape, type ProgressBarKind } from './workflow-progress';

/**
 * A workflow's progress, the same pill on a list row and in the open
 * workflow's header: a bar per task (done green, working blue, the rest solid
 * grey), or one bar filled by share past twelve tasks, then the exact count.
 * The canvas says where each task is, so the pill never repeats that.
 */

const BAR_CLASS: Record<ProgressBarKind, string> = {
  done: 'bg-active',
  working: 'bg-accent',
  waiting: 'bg-edge-input',
};

export function WorkflowProgressPill({ summary }: { summary: WorkflowSummary }) {
  const { t } = useLingui();
  const { taskCount, doneCount, inProgressCount } = summary;
  const shape = progressShape(taskCount, doneCount, inProgressCount);
  const label = t`${doneCount} of ${taskCount} tasks done, ${inProgressCount} working`;
  return (
    <Tooltip label={label}>
      <span
        className="inline-flex h-6 shrink-0 items-center gap-2 rounded-full border border-edge px-2.5"
        role="img"
        aria-label={label}
        data-testid="workflow-progress-pill"
      >
        {shape.kind === 'per-task' ? (
          <span className="flex h-1.5 items-center gap-0.5" data-testid="workflow-progress-bars">
            {shape.bars.map((bar, index) => (
              <i key={index} className={`block h-full w-2 rounded-sm ${BAR_CLASS[bar]}`} data-bar={bar} />
            ))}
          </span>
        ) : (
          <span className="flex h-1.5 w-24 overflow-hidden rounded-sm bg-edge-input" data-testid="workflow-progress-share">
            <i className="block h-full bg-active" style={{ width: `${shape.donePercent}%` }} data-bar="done" />
            <i className="block h-full bg-accent" style={{ width: `${shape.workingPercent}%` }} data-bar="working" />
          </span>
        )}
        <span className="text-xs tabular-nums text-fg-tertiary" data-testid="workflow-progress-count">{doneCount}/{taskCount}</span>
      </span>
    </Tooltip>
  );
}
