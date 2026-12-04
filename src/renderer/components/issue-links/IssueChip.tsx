import { useCallback, useMemo, useRef, useState, type ComponentType, type MouseEvent } from 'react';
import { Pencil } from 'lucide-react';
import { Trans, useLingui } from '@lingui/react/macro';
import { plural } from '@lingui/core/macro';
import { useLinkOpener } from '../../hooks/useLinkOpener';
import { HeaderActionButton } from '../HeaderActionButton';
import { LinkListMenu, type LinkListEditItem, type LinkListItem } from '../LinkListMenu';
import { Pill } from '../Pill';
import { StackedPill } from '../StackedPill';
import { Tooltip } from '../Tooltip';
import { ArtifactPlatformLogo } from '../VendorMark';
import {
  CARD_FILL_SLOT_CLASS,
  CARD_NATURAL_SLOT_CLASS,
  CARD_PRESSED_CLASS,
  CARD_REST_CLASS,
  CARD_SHEET_CLASS,
  METRIC_CLASS,
  type CardLinkFit,
} from '../link-pill-classes';
import type { IssueTracker } from '../../../shared/issue-reference';
import type { Task, TaskIssueLink } from '../../../shared/types';

/**
 * Where a task's linked issues show (#1317):
 * - `card`: the pill on a board card's link row, between artifacts and the PR.
 * - `header`: an icon button in the task window's header, before Artifacts.
 * - `metric`: a completed task's strip, before Artifacts.
 */
export type IssueChipVariant = 'card' | 'header' | 'metric';

interface IssueChipProps {
  task: Pick<Task, 'id' | 'issue_links'>;
  variant: IssueChipVariant;
  /** Opens the task's edit form at Issues, from the menu's last row. Absent where the task cannot be edited. */
  onEdit?: () => void;
  /** On the card: how the pill takes its room on the link row (`CardLinkFit`). */
  fit?: CardLinkFit;
  testId: string;
}

/**
 * The tracker's mark at a given size, as the component `HeaderActionButton`
 * takes for its icon. Built once per tracker, at module load, so no render makes
 * a new component type.
 */
function trackerIcon(tracker: IssueTracker): ComponentType<{ size?: number }> {
  function TrackerIcon({ size }: { size?: number }) {
    return <ArtifactPlatformLogo platformId={tracker} size={size} />;
  }
  return TrackerIcon;
}

const TRACKER_ICONS: Record<IssueTracker, ComponentType<{ size?: number }>> = {
  github: trackerIcon('github'),
  azuredevops: trackerIcon('azuredevops'),
  jira: trackerIcon('jira'),
  linear: trackerIcon('linear'),
  gitlab: trackerIcon('gitlab'),
  trello: trackerIcon('trello'),
};

/** What an issue is called in a tip: its title once looked up, else its id. */
function issueTipLabel(link: TaskIssueLink): string {
  return link.title ? `${link.display_id} ${link.title}` : link.display_id;
}

/** One issue's row in a menu (the card pill's, the task window's actions flyout): the tracker's mark, the id, the title. */
export function IssueRowContent({ link }: { link: TaskIssueLink }) {
  return (
    <>
      <span className="flex text-fg-muted"><ArtifactPlatformLogo platformId={link.tracker} size={14} /></span>
      <span className="truncate">
        <span className="text-fg-muted">{link.display_id}</span>
        {link.title ? ` ${link.title}` : ''}
      </span>
    </>
  );
}

/**
 * A task's linked issues as one control. Nothing for a task with none.
 *
 * One issue: the control opens it, and its tip names it and says what each
 * click does. Several: the control opens a menu that lists them. A click and
 * Ctrl or Cmd click open the two browsers the same way a PR pill does
 * (`useLinkOpener`).
 *
 * On a card the control sits inside the card's own click and drag target, so
 * its click stops there.
 */
export function IssueChip({ task, variant, onEdit, fit = 'natural', testId }: IssueChipProps) {
  const { t } = useLingui();
  const links = useMemo(() => task.issue_links ?? [], [task.issue_links]);
  const opener = useLinkOpener(task.id);
  const [menuOpen, setMenuOpen] = useState(false);
  const anchorRef = useRef<HTMLSpanElement>(null);
  const closeMenu = useCallback(() => setMenuOpen(false), []);
  const count = links.length;
  const countLabel = t`${plural(count, { one: '# issue', other: '# issues' })}`;
  const menuItems = useMemo<LinkListItem[]>(() => links.map((link) => ({
    url: link.url,
    tipLabel: issueTipLabel(link),
    content: <IssueRowContent link={link} />,
    dataAttributes: { 'data-issue-url': link.url, 'data-issue-tracker': link.tracker },
  })), [links]);
  const editItem = useMemo<LinkListEditItem | undefined>(() => (onEdit
    ? { icon: <Pencil size={14} />, label: <Trans>Edit issues</Trans>, onSelect: onEdit }
    : undefined), [onEdit]);

  if (count === 0) return null;

  const first = links[0];
  const only = count === 1 ? first : null;
  const displayId = only?.display_id ?? '';
  const openLabel = t`Open issue ${displayId}`;

  const handleClick = (event: MouseEvent<HTMLElement>) => {
    event.stopPropagation();
    if (only) opener.open(only.url, event);
    else setMenuOpen((open) => !open);
  };

  const menu = only ? null : (
    <LinkListMenu
      open={menuOpen}
      onClose={closeMenu}
      anchorRef={anchorRef}
      items={menuItems}
      opener={opener}
      editItem={editItem}
      testId={`${testId}-menu`}
    />
  );

  if (variant === 'header') {
    return (
      <span ref={anchorRef} className="relative flex flex-shrink-0">
        <HeaderActionButton
          icon={TRACKER_ICONS[first.tracker]}
          onClick={handleClick}
          active={menuOpen}
          expanded={only ? undefined : menuOpen}
          tip={only ? issueTipLabel(only) : countLabel}
          linkTip={only ? { rows: opener.rows, destination: only.url } : undefined}
          tipEnabled={!menuOpen}
          ariaLabel={only ? openLabel : t`Issues`}
          testId={testId}
        />
        {menu}
      </span>
    );
  }

  // A completed task's strip: the tracker's mark and the id, or the count when
  // there are several, as the Artifacts metric beside it shows its count. Under
  // the strip's 1035px step one issue keeps only the mark, as Changes and Pull
  // request give up their second part there; the id stays in the tip.
  if (variant === 'metric') {
    return (
      <span ref={anchorRef} className="relative inline-flex">
        <Tooltip
          label={only ? issueTipLabel(only) : countLabel}
          destination={only?.url}
          rows={only ? opener.rows : undefined}
          enabled={!menuOpen}
        >
          <button
            type="button"
            onClick={handleClick}
            aria-expanded={only ? undefined : menuOpen}
            aria-label={only ? openLabel : t`Issues`}
            className={METRIC_CLASS}
            data-testid={testId}
          >
            <ArtifactPlatformLogo platformId={first.tracker} size={14} />
            {only ? <span className="hidden @[1035px]:inline">{only.display_id}</span> : count}
          </button>
        </Tooltip>
        {menu}
      </span>
    );
  }

  // The card: the tracker's mark and the issue's own id, stacked
  // when there are more, with no count and no open icon. A `fill` pill takes
  // an equal share of the row with its id centered, the stack's sheet inside
  // that share (#1330).
  const fills = fit === 'fill';
  return (
    <span ref={anchorRef} className={fills ? CARD_FILL_SLOT_CLASS : CARD_NATURAL_SLOT_CLASS}>
      <StackedPill stacked={!only} sheetClassName={CARD_SHEET_CLASS} className={fills ? 'flex-1' : undefined}>
        <Tooltip
          label={only ? issueTipLabel(only) : countLabel}
          destination={only?.url}
          rows={only ? opener.rows : undefined}
          enabled={!menuOpen}
        >
          <Pill
            shape="square"
            size="card"
            onClick={handleClick}
            aria-expanded={only ? undefined : menuOpen}
            aria-haspopup={only ? undefined : 'menu'}
            aria-label={only ? openLabel : countLabel}
            className={`min-w-0 whitespace-nowrap transition-colors ${fills ? 'w-full' : ''} ${menuOpen ? CARD_PRESSED_CLASS : CARD_REST_CLASS}`}
            data-testid={testId}
            data-issue-count={count}
            data-issue-tracker={first.tracker}
          >
            <ArtifactPlatformLogo platformId={first.tracker} size={13} />
            {first.display_id}
          </Pill>
        </Tooltip>
      </StackedPill>
      {menu}
    </span>
  );
}
