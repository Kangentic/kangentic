import React from 'react';
import { plural } from '@lingui/core/macro';
import { Plural, Trans } from '@lingui/react/macro';
import type { ProjectPausedTask } from '../../../../shared/types';

/** The tip lists this many cards, then "and N more". */
const PAUSED_TIP_MAX_LINES = 8;

export function pausedTasksLabel(count: number): string {
  return plural(count, { one: '# paused task', other: '# paused tasks' });
}

/** The paused cards a left panel tip lists. */
export function PausedTaskList({ pausedTasks }: { pausedTasks: readonly ProjectPausedTask[] }) {
  const shown = pausedTasks.slice(0, PAUSED_TIP_MAX_LINES);
  const moreCount = pausedTasks.length - shown.length;
  return (
    <div
      className="grid grid-cols-[auto_minmax(0,250px)_auto_auto] items-center gap-x-2.5 gap-y-1 whitespace-nowrap px-2 py-1.5"
      data-testid="sidebar-paused-tip"
    >
      {shown.map((pausedTask) => (
        <React.Fragment key={pausedTask.taskId}>
          <span className="text-tooltip-muted tabular-nums">#{pausedTask.displayId}</span>
          <span className="truncate" data-testid="sidebar-paused-tip-title">{pausedTask.title}</span>
          <span className="text-tooltip-muted">{pausedTask.columnName}</span>
          <span>
            {pausedTask.suspendedBy === 'auto'
              ? <Trans context="Agent status">Paused while idle</Trans>
              : <Trans context="Agent status">Paused</Trans>}
          </span>
        </React.Fragment>
      ))}
      {moreCount > 0 && (
        <span className="col-span-4 text-tooltip-muted" data-testid="sidebar-paused-tip-more">
          {/* A plural with one English form on purpose: Czech, Polish and Russian need theirs. */}
          <Plural value={moreCount} one="and # more" other="and # more" />
        </span>
      )}
    </div>
  );
}
