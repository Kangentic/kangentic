import { ArrowDown, ArrowUp, Folder } from 'lucide-react';
import { useLingui } from '@lingui/react/macro';
import { Tooltip } from '../../../Tooltip';
import type { GitBranchSummaryResult } from '../../../../../shared/types';

/**
 * The branch row's ahead and behind counts, shared by the task window's surface
 * header and the file tree's BranchHeader so the two cannot disagree. A branch
 * whose content is already in its base draws no up count: its commits carry no
 * change, while the base really has moved on.
 */
export function AheadBehindCounts({ summary, className }: { summary: GitBranchSummaryResult | null | undefined; className: string }) {
  const { t } = useLingui();
  const ahead = summary && !summary.addsNothing ? summary.ahead : 0;
  const behind = summary?.behind ?? 0;
  if (ahead === 0 && behind === 0) return null;
  return (
    <Tooltip label={ahead > 0 ? t`${ahead} ahead, ${behind} behind base branch` : t`${behind} behind base branch`}>
      <span className={className} data-testid="changes-ahead-behind">
        {ahead > 0 && (
          <span className="flex items-center gap-0.5 tabular-nums" data-testid="changes-ahead-count">
            <ArrowUp size={11} className="text-green-400" />
            {ahead}
          </span>
        )}
        {behind > 0 && (
          <span className="flex items-center gap-0.5 tabular-nums" data-testid="changes-behind-count">
            <ArrowDown size={11} className="text-red-400" />
            {behind}
          </span>
        )}
      </span>
    </Tooltip>
  );
}

/**
 * Leads the branch row when a task has no worktree path: the panel then shows
 * the project folder and whatever branch it has out, not a branch of the
 * task's own. Muted like the base label.
 */
export function ProjectFolderChip() {
  const { t } = useLingui();
  return (
    <Tooltip label={t`This task has no worktree of its own`}>
      <span
        className="inline-flex shrink-0 items-center gap-1 rounded border border-edge-subtle px-1 py-px text-[11px] font-medium leading-none text-fg-muted"
        data-testid="changes-project-folder"
      >
        <Folder size={10} aria-hidden />
        {t`Project folder`}
      </span>
    </Tooltip>
  );
}
