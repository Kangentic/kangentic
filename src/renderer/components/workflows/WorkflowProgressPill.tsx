import { useLayoutEffect, useRef } from 'react';
import { plural } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import { Tooltip } from '../Tooltip';
import { progressShape, type ProgressKind, type ProgressCounts } from './workflow-progress';

/**
 * A workflow's progress, the same pill on a list row and in the open
 * workflow's header: one dot per task (done green, working blue, waiting on
 * you amber, nothing running grey), then past twelve tasks a green bar, a dot
 * per live task and a grey bar, and past eight live tasks a bar per kind by
 * share. The exact count follows. The canvas says where each task is, so the
 * pill never repeats that.
 *
 * The counts come from each task's live session (`useWorkflowLiveState`), so a
 * paused workflow draws no working dot. A working dot breathes
 * (`.kng-pill-breathe`); a dot waiting on you holds still.
 */

const BAR_CLASS: Record<ProgressKind, string> = {
  done: 'bg-active',
  working: 'bg-accent kng-pill-breathe',
  'needs-you': 'bg-attention',
  idle: 'bg-edge-input',
};

export function WorkflowProgressPill({ counts, stretch = false }: {
  counts: ProgressCounts;
  /**
   * The list's wide layout: past 1550px of list (a container query on the
   * list), the pill fills its column and its dots and bars share the length.
   * The header's pill never stretches.
   */
  stretch?: boolean;
}) {
  const { t } = useLingui();
  const trackRef = useRef<HTMLSpanElement>(null);
  const shape = progressShape(counts);
  const doneCount = counts.done;
  const taskCount = counts.total;
  const workingCount = counts.working;
  const needsYouCount = counts.needsYou;
  const label = needsYouCount > 0
    ? t`${doneCount} of ${plural(taskCount, { one: '# task', other: '# tasks' })} done, ${workingCount} working, ${needsYouCount} waiting on you`
    : t`${doneCount} of ${plural(taskCount, { one: '# task', other: '# tasks' })} done, ${workingCount} working`;
  // Anchor every working dot to the document timeline, as PrLink does for its
  // pulse and ActivityMark for the marks, so every working dot on screen
  // breathes in phase and a re-mount (a project switch, the detached window)
  // continues the cycle instead of replaying it from the start.
  // Keyed on every segment's kind, not the working count: a task finishing
  // moves each working dot one place along, which starts a new animation on a
  // dot the count alone would not re-anchor.
  const segmentKinds = shape.segments.map((segment) => segment.kind).join(',');
  useLayoutEffect(() => {
    const track = trackRef.current;
    if (!track || typeof track.getAnimations !== 'function') return;
    for (const animation of track.getAnimations({ subtree: true })) animation.startTime = 0;
  }, [segmentKinds, shape.kind]);

  const pillStretch = stretch ? '@[1550px]:w-full' : '';
  const trackStretch = stretch ? '@[1550px]:w-auto @[1550px]:flex-1' : '';
  const dotStretch = stretch && shape.kind === 'per-task' ? '@[1550px]:flex-1' : '';
  const countStretch = stretch ? '@[1550px]:min-w-[3rem] @[1550px]:text-right' : '';
  return (
    <Tooltip label={label}>
      <span
        className={`inline-flex h-6 shrink-0 items-center gap-2 rounded-full border border-edge px-2.5 ${pillStretch}`}
        role="img"
        aria-label={label}
        data-testid="workflow-progress-pill"
        data-shape={shape.kind}
      >
        <span
          ref={trackRef}
          className={`flex h-1.5 items-center gap-0.5 ${shape.kind === 'per-task' ? '' : 'w-[118px]'} ${trackStretch}`}
          data-testid="workflow-progress-bars"
        >
          {shape.segments.map((segment, index) => (
            <i
              key={index}
              className={`block h-full rounded-sm ${segment.dot ? `w-2 shrink-0 ${dotStretch}` : 'min-w-1'} ${BAR_CLASS[segment.kind]}`}
              style={segment.dot ? undefined : { flexGrow: segment.weight, flexBasis: 0 }}
              data-bar={segment.kind}
              data-dot={segment.dot ? 'true' : undefined}
            />
          ))}
        </span>
        <span className={`text-xs tabular-nums text-fg-tertiary ${countStretch}`} data-testid="workflow-progress-count">{doneCount}/{taskCount}</span>
      </span>
    </Tooltip>
  );
}
