import { useLingui } from '@lingui/react/macro';
import type { WorkflowSummary } from '../../../shared/types';
import { workingTaskCount } from '../../../shared/workflows/workflow-shown-state';
import { Tooltip } from '../Tooltip';
import { progressShape, type ProgressBarKind } from './workflow-progress';

/**
 * A workflow's progress, the same pill on a list row and in the open
 * workflow's header: a bar per task (done green, working blue, the rest solid
 * grey), or one bar filled by share past twelve tasks, then the exact count.
 * The canvas says where each task is, so the pill never repeats that.
 *
 * Working counts only tasks whose agent is not paused (`workingTaskCount`),
 * so a workflow shown Paused reads "0 working" and draws no blue bar.
 */

const BAR_CLASS: Record<ProgressBarKind, string> = {
  done: 'bg-active',
  working: 'bg-accent',
  waiting: 'bg-edge-input',
};

export function WorkflowProgressPill({ summary, stretch = false }: {
  summary: WorkflowSummary;
  /**
   * The list's wide layout: past 1350px of list (a container query on the
   * list), the pill fills its column and its bars share the length. The
   * header's pill never stretches.
   */
  stretch?: boolean;
}) {
  const { t } = useLingui();
  const { taskCount, doneCount } = summary;
  const workingCount = workingTaskCount(summary);
  const shape = progressShape(taskCount, doneCount, workingCount);
  const label = t`${doneCount} of ${taskCount} tasks done, ${workingCount} working`;
  const pillStretch = stretch ? '@[1350px]:w-full' : '';
  const barStretch = stretch ? '@[1350px]:flex-1' : '';
  const countStretch = stretch ? '@[1350px]:min-w-[3rem] @[1350px]:text-right' : '';
  return (
    <Tooltip label={label}>
      <span
        className={`inline-flex h-6 shrink-0 items-center gap-2 rounded-full border border-edge px-2.5 ${pillStretch}`}
        role="img"
        aria-label={label}
        data-testid="workflow-progress-pill"
      >
        {shape.kind === 'per-task' ? (
          <span className={`flex h-1.5 items-center gap-0.5 ${barStretch}`} data-testid="workflow-progress-bars">
            {shape.bars.map((bar, index) => (
              <i key={index} className={`block h-full w-2 rounded-sm ${barStretch} ${BAR_CLASS[bar]}`} data-bar={bar} />
            ))}
          </span>
        ) : (
          <span className={`flex h-1.5 w-24 overflow-hidden rounded-sm bg-edge-input ${barStretch}`} data-testid="workflow-progress-share">
            <i className="block h-full bg-active" style={{ width: `${shape.donePercent}%` }} data-bar="done" />
            <i className="block h-full bg-accent" style={{ width: `${shape.workingPercent}%` }} data-bar="working" />
          </span>
        )}
        <span className={`text-xs tabular-nums text-fg-tertiary ${countStretch}`} data-testid="workflow-progress-count">{doneCount}/{taskCount}</span>
      </span>
    </Tooltip>
  );
}
