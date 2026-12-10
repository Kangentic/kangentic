import { useMemo, type MouseEvent } from 'react';
import { Wallpaper } from 'lucide-react';
import { useLingui } from '@lingui/react/macro';
import { plural } from '@lingui/core/macro';
import { Pill } from '../Pill';
import { StackChevron } from '../StackChevron';
import { Tooltip } from '../Tooltip';
import { CARD_REST_CLASS, CARD_SLOT_CLASS, METRIC_CLASS } from '../link-pill-classes';
import { listArtifacts } from '../../../shared/artifacts/task-artifacts';
import { pairLinksWithCopies } from '../../../shared/artifacts/local-artifacts';
import type { Task } from '../../../shared/types';
import { openArtifactsView } from './artifacts-focus';
import { useArtifactAccountNames } from './useArtifactAccountNames';

/** A task's own local artifacts: a copy a link's first open made counts as that link, as the overview draws it (#1370 [20]). */
function ownLocalArtifacts(task: Pick<Task, 'artifacts' | 'local_artifacts'>) {
  return pairLinksWithCopies((task.artifacts ?? []).map((artifact) => artifact.url), task.local_artifacts ?? [], (summary) => summary.originalUrl).ownCards;
}

/** How many artifacts the Artifacts view's overview shows for a task. */
export function taskArtifactCount(task: Pick<Task, 'artifacts' | 'local_artifacts'>): number {
  return ownLocalArtifacts(task).length + (task.artifacts ?? []).length;
}

interface ArtifactsChipProps {
  task: Pick<Task, 'id' | 'artifacts' | 'local_artifacts'>;
  testId: string;
}

/**
 * A completed task's artifacts, as the count in its strip (#1056). Nothing for
 * a task with none. A click opens the Artifacts view, as the card's chip does
 * (#1370).
 */
export function ArtifactsChip({ task, testId }: ArtifactsChipProps) {
  const { t } = useLingui();
  const count = taskArtifactCount(task);
  if (count === 0) return null;
  const handleClick = (event: MouseEvent<HTMLElement>) => {
    event.stopPropagation();
    const ownLocal = ownLocalArtifacts(task);
    openArtifactsView(task.id, count === 1 ? ownLocal[0]?.id ?? null : null);
  };
  return (
    <Tooltip label={t`Show artifacts`}>
      <button type="button" onClick={handleClick} aria-label={t`Artifacts`} className={METRIC_CLASS} data-testid={testId}>
        <Wallpaper size={14} aria-hidden="true" />
        {count}
      </button>
    </Tooltip>
  );
}

interface ArtifactsCardChipProps {
  task: Pick<Task, 'id' | 'artifacts' | 'local_artifacts'>;
  testId: string;
}

/**
 * A task's artifacts on its board card (#1317, #1370): the Wallpaper mark and
 * the first artifact's name, then a chevron when there are more (#1349). Local
 * artifacts come first, as the Artifacts view's overview lists them. A click
 * opens the task's window on the Artifacts view, never a menu of links. The
 * pill centers a name that fits its share of the row and cuts one that does
 * not at the right (#1342); the chevron stays.
 *
 * The chip sits inside the card's own click and drag target, so its click
 * stops there.
 */
export function ArtifactsCardChip({ task, testId }: ArtifactsCardChipProps) {
  const { t } = useLingui();
  const accountNameOf = useArtifactAccountNames(task.artifacts);
  const linkItems = useMemo(() => listArtifacts(task.artifacts ?? [], accountNameOf), [task.artifacts, accountNameOf]);
  const ownLocal = ownLocalArtifacts(task);
  const localNames = ownLocal.map((artifact) => artifact.name);
  // A link reads by the name the overview gives it ("My File" for a Figma URL), never its raw URL.
  const linkNames = linkItems.map((item) => item.name);
  const names = [...localNames, ...linkNames];
  const count = names.length;
  if (count === 0) return null;

  const countLabel = t`${plural(count, { one: '# artifact', other: '# artifacts' })}`;
  const handleClick = (event: MouseEvent<HTMLElement>) => {
    event.stopPropagation();
    const onlyLocal = count === 1 && localNames.length === 1 ? ownLocal[0]?.id ?? null : null;
    openArtifactsView(task.id, onlyLocal);
  };
  return (
    <span className={CARD_SLOT_CLASS}>
      <Tooltip label={count === 1 ? t`Show artifacts` : t`Show ${countLabel}`}>
        <Pill
          shape="square"
          size="card"
          onClick={handleClick}
          className={`w-full min-w-0 transition-colors ${CARD_REST_CLASS}`}
          data-testid={testId}
          data-artifact-count={count}
        >
          <Wallpaper size={13} aria-hidden="true" className="flex-shrink-0" />
          <span className="min-w-0 truncate">{names[0]}</span>
          {count > 1 && <StackChevron />}
        </Pill>
      </Tooltip>
    </span>
  );
}
