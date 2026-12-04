import { useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Link, ListTodo } from 'lucide-react';
import { useLingui } from '@lingui/react/macro';
import { useLinkOpener } from '../../hooks/useLinkOpener';
import { usePopoverPosition } from '../../hooks/usePopoverPosition';
import { KebabMenuItem } from '../KebabMenu';
import { LINK_ROW_LAYOUT_CLASS } from '../LinkListMenu';
import { ArtifactPlatformLogo } from '../VendorMark';
import { IssueRowContent } from './IssueChip';
import type { Task } from '../../../shared/types';

interface IssueKebabItemsProps {
  task: Pick<Task, 'id' | 'issue_links'>;
  close: () => void;
  /** Opens the task's edit form at Issues with the add input up. Absent where the task cannot be edited. */
  onLinkIssue?: () => void;
}

/**
 * A task's issue items in the task window's actions menu (#1317):
 * "Link issue...", then "Open issue #n" when the task has one, or an "Issues"
 * flyout when it has several, built like the Artifacts flyout. A row opens the
 * way the header button does: the chosen browser on a click, the other on Ctrl
 * or Cmd click.
 */
export function IssueKebabItems({ task, close, onLinkIssue }: IssueKebabItemsProps) {
  const { t } = useLingui();
  const links = task.issue_links ?? [];
  const opener = useLinkOpener(task.id);
  const [flyoutOpen, setFlyoutOpen] = useState(false);
  const triggerRef = useRef<HTMLDivElement>(null);
  const flyoutRef = useRef<HTMLDivElement>(null);
  const { placement } = usePopoverPosition(triggerRef, flyoutRef, flyoutOpen, { mode: 'flyout' });

  const linkItem = onLinkIssue ? (
    <KebabMenuItem
      icon={<Link size={14} />}
      label={t`Link issue...`}
      onClick={() => { close(); onLinkIssue(); }}
      data-testid="kebab-link-issue"
    />
  ) : null;

  if (links.length === 0) return linkItem;

  if (links.length === 1) {
    const only = links[0];
    const displayId = only.display_id;
    return (
      <>
        {linkItem}
        <KebabMenuItem
          icon={<ArtifactPlatformLogo platformId={only.tracker} size={14} />}
          label={t`Open issue ${displayId}`}
          onClick={(event) => { close(); opener.open(only.url, event); }}
          data-testid="kebab-open-issue"
        />
      </>
    );
  }

  return (
    <>
      {linkItem}
      <div
        ref={triggerRef}
        className="relative"
        onMouseEnter={() => setFlyoutOpen(true)}
        onMouseLeave={() => setFlyoutOpen(false)}
      >
        <button
          onClick={() => setFlyoutOpen(!flyoutOpen)}
          className={`w-full text-left px-3 py-1.5 text-xs text-fg-tertiary hover:bg-surface-hover hover:text-fg transition-colors flex items-center gap-2 ${flyoutOpen ? 'bg-surface-hover text-fg' : ''}`}
          aria-expanded={flyoutOpen}
          data-testid="kebab-issues-button"
        >
          <ListTodo size={14} />
          <span className="flex-1">{t`Issues`}</span>
          {placement.horizontal === 'left' ? <ChevronLeft size={14} /> : <ChevronRight size={14} />}
        </button>
        {flyoutOpen && (
          <div
            ref={flyoutRef}
            style={{ transformOrigin: placement.horizontal === 'left' ? 'right center' : 'left center' }}
            className="absolute z-50 flex max-h-[256px] w-[260px] flex-col overflow-y-auto rounded-md border border-edge-input bg-surface-raised py-1 shadow-xl overlay-popover-in"
            data-testid="kebab-issues-flyout"
          >
            {links.map((link) => (
              <button
                key={link.url}
                onClick={(event) => { close(); opener.open(link.url, event); }}
                className={LINK_ROW_LAYOUT_CLASS}
                data-issue-url={link.url}
              >
                <IssueRowContent link={link} />
              </button>
            ))}
          </div>
        )}
      </div>
    </>
  );
}
