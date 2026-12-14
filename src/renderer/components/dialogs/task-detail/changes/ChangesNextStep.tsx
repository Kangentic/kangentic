import type { ReactNode } from 'react';
import { ArrowDown, ArrowUp, GitCommitHorizontal, GitPullRequest, LoaderCircle, Minus, Plus } from 'lucide-react';
import { useLingui } from '@lingui/react/macro';
import { plural } from '@lingui/core/macro';
import { Tooltip } from '../../../Tooltip';
import type { GitActions } from '../../git/useGitActions';
import { pushableCommitCount } from '../../../../../shared/git/git-work-state';

/** The panel's muted action button. Never an accent fill, which read as the whole window's primary action. */
const BUTTON_CLASS = 'inline-flex h-[26px] flex-shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-md border border-edge/50 bg-surface-hover/30 px-2.5 text-xs text-fg-secondary transition-colors hover:border-edge hover:bg-surface-hover hover:text-fg disabled:cursor-default disabled:opacity-60 disabled:hover:border-edge/50 disabled:hover:bg-surface-hover/30 disabled:hover:text-fg-secondary';

/** The files the Stage file button acts on, and which way. */
export interface ChangesStageTarget {
  paths: readonly string[];
  /** The files are in Staged Changes, so the button unstages them. */
  staged: boolean;
}

/** The Working view's staging, for the commit step. */
export interface ChangesNextStepStaging {
  /** The open file, or the picked rows. Null hides the button. */
  target: ChangesStageTarget | null;
  stagedCount: number;
  changedCount: number;
  busy: boolean;
  disabledReason: string | null;
  onStage: (target: ChangesStageTarget) => void;
}

/**
 * The line under the Changes panel's branch row: what this checkout needs next,
 * one step at a time, and the button that does it. Nothing to do draws nothing.
 * In the Working view the commit step also stages or unstages the open file (or
 * the picked rows) and says how many files are staged.
 */
export function ChangesNextStep({ git, staging = null }: { git: GitActions; staging?: ChangesNextStepStaging | null }) {
  const { t } = useLingui();
  const { state, nextStep, busy, disabledReason, commitDisabledReason, pushDisabledReason, createPullRequestDisabledReason } = git;
  if (!state || nextStep === null) return null;

  const fileCount = state.uncommittedFileCount;
  const commitCount = pushableCommitCount(state);
  let text: string;
  let label: string;
  let icon: ReactNode;
  let onClick: () => void;
  let reason = disabledReason;
  /** What an enabled button's tip says that its label does not: where a fork's push goes or its pull comes from. */
  let tip: string | null = null;
  switch (nextStep) {
    case 'commit':
      if (staging && staging.stagedCount > 0) {
        const stagedCount = staging.stagedCount;
        const changedCount = staging.changedCount;
        text = t`${stagedCount} of ${plural(changedCount, { one: '# file staged', other: '# files staged' })}`;
      } else {
        text = t`${plural(fileCount, { one: '# changed file', other: '# changed files' })}`;
      }
      label = t({ message: 'Commit', context: 'git action' });
      icon = <GitCommitHorizontal size={12} />;
      onClick = git.openCommit;
      reason = commitDisabledReason;
      break;
    case 'pull-pull-request':
      text = t`Pull request has newer commits`;
      label = t({ message: 'Pull', context: 'git action' });
      icon = <ArrowDown size={12} />;
      onClick = git.pullPullRequest;
      reason = git.pullDisabledReason;
      tip = git.pullTip;
      break;
    case 'publish':
      text = t`Branch not published`;
      label = t`Publish branch`;
      icon = <ArrowUp size={12} />;
      onClick = git.push;
      break;
    case 'push':
      text = t`${plural(commitCount, { one: '# local commit', other: '# local commits' })}`;
      label = t({ message: 'Push', context: 'git action' });
      icon = <ArrowUp size={12} />;
      onClick = git.push;
      reason = pushDisabledReason;
      tip = git.pushTip;
      break;
    case 'create-pull-request':
      text = t`No pull request`;
      label = t`Create pull request`;
      icon = <GitPullRequest size={12} />;
      onClick = git.openCreatePullRequest;
      reason = createPullRequestDisabledReason;
      break;
  }

  // Stage file sits left of Commit: only on the commit step, with a file to act on.
  const stageTarget = nextStep === 'commit' ? staging?.target ?? null : null;
  let stageButton: ReactNode = null;
  if (staging && stageTarget) {
    const count = stageTarget.paths.length;
    const stageLabel = count > 1
      ? (stageTarget.staged
        ? t`${plural(count, { one: 'Unstage # file', other: 'Unstage # files' })}`
        : t`${plural(count, { one: 'Stage # file', other: 'Stage # files' })}`)
      : (stageTarget.staged ? t`Unstage file` : t`Stage file`);
    const stageReason = staging.disabledReason;
    stageButton = (
      <Tooltip label={stageReason ?? ''}>
        <button
          type="button"
          onClick={() => staging.onStage(stageTarget)}
          disabled={stageReason !== null || staging.busy}
          className={BUTTON_CLASS}
          data-testid="changes-stage-button"
          data-staged={stageTarget.staged}
        >
          {staging.busy
            ? <LoaderCircle size={12} className="flex-shrink-0 animate-spin" aria-hidden="true" />
            : <span aria-hidden="true" className="flex flex-shrink-0 opacity-70">{stageTarget.staged ? <Minus size={12} /> : <Plus size={12} />}</span>}
          {stageLabel}
        </button>
      </Tooltip>
    );
  }

  return (
    <div className="flex flex-shrink-0 items-center gap-2 border-b border-edge px-2 py-2" data-testid="changes-next-step" data-step={nextStep}>
      <span className="min-w-0 flex-1 truncate text-xs text-fg-muted" data-testid="changes-next-step-text">{text}</span>
      {stageButton}
      <Tooltip label={reason ?? tip ?? ''}>
        <button
          type="button"
          onClick={onClick}
          disabled={reason !== null}
          className={BUTTON_CLASS}
          data-testid="changes-next-step-button"
        >
          {busy !== null
            ? <LoaderCircle size={12} className="flex-shrink-0 animate-spin" aria-hidden="true" />
            : <span aria-hidden="true" className="flex flex-shrink-0 opacity-70">{icon}</span>}
          {label}
        </button>
      </Tooltip>
    </div>
  );
}
