import React from 'react';
import { ActivityMark } from '../../ActivityMark';
import { Tooltip } from '../../Tooltip';
import type { ProjectPausedTask } from '../../../../shared/types';
import { PausedTaskList, pausedTasksLabel } from './PausedTaskList';

export interface SidebarPausedCountProps {
  pausedTasks: readonly ProjectPausedTask[];
}

/**
 * A project row's paused cards (#1366): the cards whose footer reads Paused or Paused while
 * idle, in that project, whichever board is open. A gray mark and a count, last in the row after
 * the running pair and the terminal chip, in the same tabular cluster and at the same 16px.
 *
 * It sits outside `SidebarActivityCounts` so that pair's label and selectors stay as they are.
 * It hides below a 280px project list (`@container` on the list), where the row's name needs
 * the room. It takes no click of its own: a click opens the project, as the rest of the row does.
 */
export const SidebarPausedCount = React.memo(function SidebarPausedCount({ pausedTasks }: SidebarPausedCountProps) {
  const count = pausedTasks.length;
  if (count === 0) return null;

  const label = pausedTasksLabel(count);

  return (
    <Tooltip label={label} list={<PausedTaskList pausedTasks={pausedTasks} />}>
      <span
        className="hidden @[280px]:flex flex-shrink-0 items-center gap-1 text-[11px] tabular-nums text-fg-muted"
        aria-label={label}
        data-testid="sidebar-paused-count"
      >
        <ActivityMark mark="agent-paused" size={16} className="flex-shrink-0" />
        <span
          className="flex items-center justify-center min-w-[1ch] font-semibold"
          style={{ height: 16 }}
          aria-hidden
        >
          {count}
        </span>
      </span>
    </Tooltip>
  );
});
