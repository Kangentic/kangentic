import { useRef, useState, useEffect } from 'react';
import { FolderPlus, FolderTree, ChevronUp, SquareKanban, type LucideIcon } from 'lucide-react';
import { Trans, useLingui } from '@lingui/react/macro';
import { OverlayPopover } from '../../OverlayPopover';
import { Tooltip } from '../../Tooltip';
import { usePopoverPosition } from '../../../hooks/usePopoverPosition';
import { tipLabel } from '../../../utils/tooltip';
import { PANEL_FOOTER_HEIGHT_PX } from '../../layout/app-chrome';
import { AddBoardLabel } from './AddBoardLabel';

export interface SidebarFooterActionsProps {
  onAddProject: () => void;
  onAddGroup: () => void;
  onAddBoard: () => void;
  /** The open project, which a new board goes to. Null with none open. */
  openProjectName: string | null;
}

/**
 * The sidebar's footer: one split button.
 *
 * Adding a project is a constant action, a group or a board a rare one, so they
 * are not same-weight buttons competing for the same strip. The primary action
 * fills the footer and the menu behind the caret lists all three,
 * which also removes the hand-tuned icon-button height that had to be kept in
 * sync with the text button's padding by hand.
 */
export function SidebarFooterActions({ onAddProject, onAddGroup, onAddBoard, openProjectName }: SidebarFooterActionsProps) {
  const { t } = useLingui();
  const [menuOpen, setMenuOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const caretRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  // The menu portals to the body: the footer sits below a `overflow-y-auto`
  // list and inside the sidebar's own stacking context, and it opens upward
  // because it is pinned to the bottom of the window.
  //
  // `preferRight` is pinned rather than left at `'auto'`: auto left-aligns any
  // trigger in the viewport's left half, which the sidebar caret always is, so
  // the menu would hang off the sidebar's right edge and float over the board.
  // Right-aligning pins the menu's right edge to the caret's, inside the rail.
  const { style, placement } = usePopoverPosition(caretRef, menuRef, menuOpen, {
    mode: 'dropdown',
    strategy: 'fixed',
    preferVertical: 'above',
    preferRight: true,
  });

  useEffect(() => {
    if (!menuOpen) return;
    // Checks BOTH refs: once portaled, a click inside the menu is no longer a
    // descendant of the trigger and would otherwise read as "outside".
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (menuRef.current?.contains(target) || containerRef.current?.contains(target)) return;
      setMenuOpen(false);
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('mousedown', handlePointerDown, true);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown, true);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [menuOpen]);

  const closeThen = (action: () => void) => () => {
    setMenuOpen(false);
    action();
  };

  return (
    // Held to one height, which the rail's Settings item beside it shares, so
    // Settings starts on this row's line and the two cannot step apart.
    <div className="px-3 py-2 border-t border-edge" style={{ height: PANEL_FOOTER_HEIGHT_PX }} data-testid="sidebar-footer">
      <div
        ref={containerRef}
        className="flex items-stretch rounded-md border border-edge/60 overflow-hidden focus-within:border-edge"
      >
        <button
          type="button"
          // Closes the caret menu too: this button is inside `containerRef`, so
          // the outside-click handler reads a click on it as "inside" and would
          // leave the menu floating behind the folder picker.
          onClick={() => {
            setMenuOpen(false);
            onAddProject();
          }}
          className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium cursor-pointer text-fg-muted hover:text-fg hover:bg-surface-hover/40 transition-colors"
          data-testid="sidebar-new-project-button"
        >
          <FolderPlus size={14} />
          <Trans>Add project</Trans>
        </button>
        <Tooltip label={t`More project actions`} enabled={!menuOpen}>
          <button
            ref={caretRef}
            type="button"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => setMenuOpen((open) => !open)}
            className="flex-shrink-0 inline-flex items-center justify-center w-7 border-l border-edge/60 cursor-pointer text-fg-muted hover:text-fg hover:bg-surface-hover/40 transition-colors"
            aria-label={t`More project actions`}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            data-testid="sidebar-footer-more-button"
          >
            <ChevronUp size={14} />
          </button>
        </Tooltip>
      </div>

      <OverlayPopover
        open={menuOpen}
        popoverRef={menuRef}
        style={style}
        portal
        transformOrigin={placement.vertical === 'above' ? 'bottom center' : 'top center'}
        role="menu"
        data-testid="sidebar-footer-menu"
        className="fixed z-[2147483646] min-w-[170px] max-w-[288px] bg-surface-raised border border-edge-input rounded-md shadow-xl py-1"
      >
        <FooterMenuItem icon={FolderTree} onSelect={closeThen(onAddGroup)} testId="sidebar-new-group-button">
          <Trans>Add group</Trans>
        </FooterMenuItem>
        <FooterMenuItem icon={FolderPlus} onSelect={closeThen(onAddProject)} testId="sidebar-menu-add-project">
          <Trans>Add project</Trans>
        </FooterMenuItem>
        <FooterMenuItem
          icon={SquareKanban}
          disabled={openProjectName === null}
          disabledReason={t`Open a project first`}
          onSelect={closeThen(onAddBoard)}
          testId="sidebar-add-board-button"
        >
          <AddBoardLabel projectName={openProjectName} />
        </FooterMenuItem>
      </OverlayPopover>
    </div>
  );
}

function FooterMenuItem({ icon: Icon, onSelect, disabled, disabledReason, testId, children }: {
  icon: LucideIcon;
  onSelect: () => void;
  disabled?: boolean;
  /** Why it is disabled, in its tip. */
  disabledReason?: string;
  testId: string;
  children: React.ReactNode;
}) {
  return (
    <Tooltip label={tipLabel({ disabled, disabledReason })} side="right">
      <button
        type="button"
        role="menuitem"
        disabled={disabled}
        onMouseDown={(event) => event.preventDefault()}
        onClick={onSelect}
        className="w-full text-left px-3 py-1.5 text-xs transition-colors flex items-center gap-2 text-fg-tertiary enabled:hover:bg-surface-hover enabled:hover:text-fg disabled:opacity-40"
        data-testid={testId}
      >
        <Icon size={14} className="flex-shrink-0 text-fg-faint" />
        <span className="truncate">{children}</span>
      </button>
    </Tooltip>
  );
}
