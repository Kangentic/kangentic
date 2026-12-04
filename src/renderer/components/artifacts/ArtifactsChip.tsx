import { useCallback, useMemo, useRef, useState, type MouseEvent } from 'react';
import { Shapes } from 'lucide-react';
import { useLingui } from '@lingui/react/macro';
import { plural } from '@lingui/core/macro';
import { useLinkOpener } from '../../hooks/useLinkOpener';
import { HeaderActionButton } from '../HeaderActionButton';
import { Pill } from '../Pill';
import { StackedPill } from '../StackedPill';
import { Tooltip } from '../Tooltip';
import { ArtifactPlatformLogo } from '../VendorMark';
import { CARD_PRESSED_CLASS, CARD_REST_CLASS, CARD_SHEET_CLASS, LINK_ROW_GROW_ATTRIBUTE, METRIC_CLASS } from '../link-pill-classes';
import { listArtifacts } from '../../../shared/task-artifacts';
import type { Task } from '../../../shared/types';
import { ArtifactsMenu } from './ArtifactsMenu';
import { useArtifactAccountNames } from './useArtifactAccountNames';

/**
 * Where a task's artifacts show (#1056):
 * - `card`: the chip on a board card's link row, first in it. It fills the room
 *   the issue and PR pills leave (`task-card-view.tsx`).
 * - `header`: an icon button in the task window's header.
 * - `metric`: the count in a completed task's strip.
 */
export type ArtifactsChipVariant = 'card' | 'header' | 'metric';

interface ArtifactsChipProps {
  task: Pick<Task, 'id' | 'artifacts'>;
  variant: ArtifactsChipVariant;
  /** Opens the task's edit form at Artifacts, from the menu's last row. Absent where the task cannot be edited. */
  onEdit?: () => void;
  testId: string;
}

/**
 * A task's artifacts as one control. Nothing for a task with none.
 *
 * One artifact: the control opens it, and its tip names it, says where it goes
 * and what each click does. Several: the control opens the menu, which lists
 * them. A click and Ctrl or Cmd click open the two browsers the same way a PR
 * pill and a terminal link do (`useLinkOpener`).
 *
 * On a card the control sits inside the card's own click and drag target, so
 * its click stops there.
 */
export function ArtifactsChip({ task, variant, onEdit, testId }: ArtifactsChipProps) {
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

  const menu = only ? null : (
    <ArtifactsMenu
      open={menuOpen}
      onClose={closeMenu}
      anchorRef={anchorRef}
      items={items}
      opener={opener}
      onEdit={onEdit}
      testId={`${testId}-menu`}
    />
  );

  if (variant === 'header') {
    return (
      <span ref={anchorRef} className="relative flex flex-shrink-0">
        <HeaderActionButton
          icon={Shapes}
          onClick={handleClick}
          active={menuOpen}
          expanded={only ? undefined : menuOpen}
          tip={only ? `${only.name}, ${only.tool}` : countLabel}
          linkTip={only ? { rows: opener.rows, destination: only.artifact.url } : undefined}
          tipEnabled={!menuOpen}
          ariaLabel={only ? t`Open artifact` : t`Artifacts`}
          testId={testId}
        />
        {menu}
      </span>
    );
  }

  if (variant === 'metric') {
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
            <Shapes size={14} aria-hidden="true" />
            {count}
          </button>
        </Tooltip>
        {menu}
      </span>
    );
  }

  // The card (#1317): the first artifact's mark and name, on a
  // stacked pill when there are more, with no count and no open icon. One
  // artifact's tip names it and says what each click opens; a stack's tip says
  // how many, and its click opens the menu.
  const first = items[0];
  return (
    // Fills the room the issue and PR pills leave at their own width.
    <span ref={anchorRef} className="relative flex min-w-0 flex-1">
      <StackedPill stacked={!only} sheetClassName={CARD_SHEET_CLASS} className="flex-1">
        <Tooltip
          label={only ? `${only.name}, ${only.tool}` : countLabel}
          destination={only?.artifact.url}
          rows={only ? opener.rows : undefined}
          enabled={!menuOpen}
        >
          <Pill
            shape="square"
            size="card"
            justify="start"
            onClick={handleClick}
            aria-expanded={only ? undefined : menuOpen}
            aria-haspopup={only ? undefined : 'menu'}
            className={`w-full min-w-0 transition-colors ${menuOpen ? CARD_PRESSED_CLASS : CARD_REST_CLASS}`}
            data-testid={testId}
            data-artifact-count={count}
            // The PR pill beside it gives up its state icon before this pill
            // goes under its logo (#1330).
            {...{ [LINK_ROW_GROW_ATTRIBUTE]: '' }}
          >
            <ArtifactPlatformLogo platformId={first.platformId} size={13} />
            <span className="min-w-0 truncate">{first.name}</span>
          </Pill>
        </Tooltip>
      </StackedPill>
      {menu}
    </span>
  );
}
