import { useCallback, useMemo, useRef, useState, type MouseEvent } from 'react';
import { Shapes, Wallpaper } from 'lucide-react';
import { useLingui } from '@lingui/react/macro';
import { plural } from '@lingui/core/macro';
import { useLinkOpener } from '../../hooks/useLinkOpener';
import { Pill } from '../Pill';
import { StackChevron } from '../StackChevron';
import { Tooltip } from '../Tooltip';
import { CARD_REST_CLASS, CARD_SLOT_CLASS, METRIC_CLASS } from '../link-pill-classes';
import { listArtifacts } from '../../../shared/artifacts/task-artifacts';
import { pairLinksWithCopies } from '../../../shared/artifacts/local-artifacts';
import type { Task } from '../../../shared/types';
import { ArtifactsMenu } from './ArtifactsMenu';
import { openArtifactsView } from './artifacts-focus';
import { useArtifactAccountNames } from './useArtifactAccountNames';

interface ArtifactsChipProps {
  task: Pick<Task, 'id' | 'artifacts'>;
  /** Opens the task's edit form at Artifacts, from the menu's last row. Absent where the task cannot be edited. */
  onEdit?: () => void;
  testId: string;
}

/**
 * A completed task's artifact links, as the count in its strip (#1056).
 * Nothing for a task with none.
 *
 * One artifact: the control opens it, and its tip names it, says where it goes
 * and what each click does. Several: the control opens the menu, which lists
 * them. A click and Ctrl or Cmd click open the two browsers the same way a PR
 * pill and a terminal link do (`useLinkOpener`).
 */
export function ArtifactsChip({ task, onEdit, testId }: ArtifactsChipProps) {
  const { t } = useLingui();
  const accountNameOf = useArtifactAccountNames(task.artifacts);
  const items = useMemo(() => listArtifacts(task.artifacts ?? [], accountNameOf), [task.artifacts, accountNameOf]);
  const opener = useLinkOpener(task.id);
  const [menuOpen, setMenuOpen] = useState(false);
  const anchorRef = useRef<HTMLSpanElement>(null);
  const closeMenu = useCallback(() => setMenuOpen(false), []);
  const count = items.length;
  const countLabel = t`${plural(count, { one: '# artifact', other: '# artifacts' })}`;

  if (count === 0) return null;

  const only = count === 1 ? items[0] : null;

  const handleClick = (event: MouseEvent<HTMLElement>) => {
    event.stopPropagation();
    if (only) opener.open(only.artifact.url, event);
    else setMenuOpen((open) => !open);
  };

  return (
    <span ref={anchorRef} className="relative inline-flex">
      <Tooltip
        label={only ? `${only.name}, ${only.tool}` : countLabel}
        destination={only?.artifact.url}
        rows={only ? opener.rows : undefined}
        enabled={!menuOpen}
      >
        <button
          type="button"
          onClick={handleClick}
          aria-expanded={only ? undefined : menuOpen}
          aria-label={only ? t`Open artifact` : t`Artifacts`}
          className={METRIC_CLASS}
          data-testid={testId}
        >
          {/* Shapes, not the Artifacts view's Wallpaper: this chip opens published artifacts by their link, not the view. */}
          <Shapes size={14} aria-hidden="true" />
          {count}
        </button>
      </Tooltip>
      {only ? null : (
        <ArtifactsMenu
          open={menuOpen}
          onClose={closeMenu}
          anchorRef={anchorRef}
          items={items}
          opener={opener}
          onEdit={onEdit}
          testId={`${testId}-menu`}
        />
      )}
    </span>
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
  // A copy a link's first open made counts as that link, as the overview draws it (#1370 [20]).
  const ownLocal = pairLinksWithCopies((task.artifacts ?? []).map((artifact) => artifact.url), task.local_artifacts ?? [], (summary) => summary.originalUrl).ownCards;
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
