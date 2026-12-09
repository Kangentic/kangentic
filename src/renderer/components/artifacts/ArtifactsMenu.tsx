import { useMemo, type RefObject } from 'react';
import { Pencil } from 'lucide-react';
import { Trans } from '@lingui/react/macro';
import type { LinkOpener } from '../../hooks/useLinkOpener';
import { LINK_ROW_LAYOUT_CLASS, LinkListMenu, type LinkListEditItem, type LinkListItem } from '../LinkListMenu';
import { ArtifactPlatformLogo } from '../VendorMark';
import type { ArtifactListItem } from '../../../shared/artifacts/task-artifacts';
import { formatPublishTime } from '../../lib/datetime';

interface ArtifactsMenuProps {
  open: boolean;
  onClose: () => void;
  /** The control the menu hangs from: positions it, and takes focus back when a key closes it. */
  anchorRef: RefObject<HTMLElement | null>;
  items: readonly ArtifactListItem[];
  opener: LinkOpener;
  /** Opens the task's edit form at Artifacts. Absent where the task cannot be edited. */
  onEdit?: () => void;
  testId: string;
}

/**
 * One artifact row's grid: the tool's mark, then the name. Shared with the task
 * window's actions menu, whose Artifacts flyout draws the same row
 * (`ArtifactsKebabItems`). The mark names the tool, so the row spells it out
 * only in its tip (task #1248).
 */
export const ARTIFACT_ROW_LAYOUT_CLASS = LINK_ROW_LAYOUT_CLASS;

/**
 * What an artifact row holds, in the menu and in the actions menu's flyout: the
 * mark and the name, and under the name, for links published from two or more
 * accounts, the account and when it was published (task #1248).
 */
export function ArtifactRowContent({ item }: { item: ArtifactListItem }) {
  return (
    <>
      <span className="flex text-fg-muted"><ArtifactPlatformLogo platformId={item.platformId} size={14} /></span>
      {item.account ? (
        <span className="flex min-w-0 flex-col">
          <span className="truncate">{item.name}</span>
          <span className="flex min-w-0 items-baseline gap-2 text-[11px] leading-[14px] text-fg-faint" data-testid="artifact-row-account">
            <span className="min-w-0 flex-1 truncate">{item.account.name}</span>
            <span className="whitespace-nowrap">{formatPublishTime(item.account.publishedAt)}</span>
          </span>
        </span>
      ) : (
        <span className="truncate">{item.name}</span>
      )}
    </>
  );
}

/**
 * A task's artifacts as a menu (#1056): one row each, in the order added, with
 * the tool's own mark and the artifact's name; the tip names the tool. The menu
 * itself is the shared `LinkListMenu`, which the issue pill opens too.
 */
export function ArtifactsMenu({ open, onClose, anchorRef, items, opener, onEdit, testId }: ArtifactsMenuProps) {
  const links = useMemo<LinkListItem[]>(() => items.map((item) => ({
    url: item.artifact.url,
    tipLabel: `${item.name}, ${item.tool}`,
    content: <ArtifactRowContent item={item} />,
    dataAttributes: { 'data-artifact-url': item.artifact.url, 'data-artifact-platform': item.platformId ?? '' },
  })), [items]);
  const editItem = useMemo<LinkListEditItem | undefined>(() => (onEdit
    ? { icon: <Pencil size={14} />, label: <Trans>Edit artifacts</Trans>, onSelect: onEdit }
    : undefined), [onEdit]);
  return (
    <LinkListMenu
      open={open}
      onClose={onClose}
      anchorRef={anchorRef}
      items={links}
      opener={opener}
      editItem={editItem}
      testId={testId}
    />
  );
}
