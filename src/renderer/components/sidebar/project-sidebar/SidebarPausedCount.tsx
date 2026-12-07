import React from 'react';
import { plural } from '@lingui/core/macro';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { ActivityMark } from '../../ActivityMark';
import { Tooltip } from '../../Tooltip';
import type { ProjectPausedTask } from '../../../../shared/types';

/** The tip lists this many cards, then "and N more". */
const PAUSED_TIP_MAX_LINES = 8;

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
  const { t } = useLingui();
  const count = pausedTasks.length;
  if (count === 0) return null;

  const shown = pausedTasks.slice(0, PAUSED_TIP_MAX_LINES);
  const moreCount = count - shown.length;
  const label = t`${plural(count, { one: '# paused task', other: '# paused tasks' })}`;

  const list = (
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

  return (
    <Tooltip label={label} list={list}>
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
