import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChevronRight, type LucideIcon } from 'lucide-react';
import { usePopoverPosition } from '../../../hooks/usePopoverPosition';
import { tipLabel } from '../../../utils/tooltip';
import { Tooltip } from '../../Tooltip';

/** The gap a menu keeps from the window's edge. */
const EDGE_GAP_PX = 8;

const ITEM_CLASS = 'flex items-center gap-2 w-full px-3 py-1.5 text-sm transition-colors text-left disabled:opacity-40 disabled:cursor-not-allowed';
const ITEM_TONE_CLASS = 'text-fg-secondary enabled:hover:bg-surface-hover';
const DANGER_TONE_CLASS = 'text-red-400 enabled:hover:bg-red-400/10';

export interface MenuPoint {
  x: number;
  y: number;
}

export interface SidebarMenuProps {
  position: MenuPoint;
  onClose: () => void;
  testId: string;
  children: React.ReactNode;
}

/**
 * The left panel's menu, shared by its groups, projects, boards and empty
 * space (#1075, D17-C). It opens at the pointer and is `position: fixed`, which
 * `popover-escapes-clipping.md` exempts from the portal rule.
 */
export function SidebarMenu({ position, onClose, testId, children }: SidebarMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [corner, setCorner] = useState({ left: position.x, top: position.y });

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) onClose();
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [onClose]);

  // Measured, because each menu has its own length and a translation its own width.
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    setCorner({
      left: Math.max(EDGE_GAP_PX, Math.min(position.x, window.innerWidth - menu.offsetWidth - EDGE_GAP_PX)),
      top: Math.max(EDGE_GAP_PX, Math.min(position.y, window.innerHeight - menu.offsetHeight - EDGE_GAP_PX)),
    });
  }, [position.x, position.y]);

  return (
    <div
      ref={menuRef}
      role="menu"
      data-testid={testId}
      // `data-dismissable-layer`: renders in flow inside the sidebar, which the board layer
      // owns for light dismiss, so without the marker a click on the menu's own padding
      // would close an open task window behind it.
      data-dismissable-layer
      className="fixed bg-surface-raised border border-edge rounded-md shadow-lg z-50 py-1 min-w-[160px] overlay-popover-in"
      style={{ ...corner, transformOrigin: 'top left' }}
    >
      {children}
    </div>
  );
}

export interface SidebarMenuItemProps {
  icon: LucideIcon;
  onSelect: () => void;
  children: React.ReactNode;
  disabled?: boolean;
  /** Why it is disabled, in its tip. */
  disabledReason?: string;
  danger?: boolean;
  testId?: string;
}

export function SidebarMenuItem({ icon: Icon, onSelect, children, disabled, disabledReason, danger, testId }: SidebarMenuItemProps) {
  return (
    <Tooltip label={tipLabel({ disabled, disabledReason })} side="right">
      <button
        type="button"
        role="menuitem"
        disabled={disabled}
        onClick={onSelect}
        className={`${ITEM_CLASS} ${danger ? DANGER_TONE_CLASS : ITEM_TONE_CLASS}`}
        data-testid={testId}
      >
        <Icon size={14} className={danger ? 'flex-shrink-0' : 'flex-shrink-0 text-fg-faint'} />
        <span className="min-w-0 truncate">{children}</span>
      </button>
    </Tooltip>
  );
}

export function SidebarMenuDivider() {
  return <div className="border-t border-edge my-1" />;
}

export interface SidebarMenuFlyoutProps {
  icon: LucideIcon;
  label: React.ReactNode;
  children: React.ReactNode;
  testId: string;
}

/** An item that opens a second list beside the menu, on hover, a click or the keyboard. */
export function SidebarMenuFlyout({ icon: Icon, label, children, testId }: SidebarMenuFlyoutProps) {
  const [open, setOpen] = useState(false);
  const rowRef = useRef<HTMLDivElement>(null);
  const flyoutRef = useRef<HTMLDivElement>(null);
  const { style } = usePopoverPosition(rowRef, flyoutRef, open, { mode: 'flyout' });

  return (
    <div ref={rowRef} className="relative" onMouseEnter={() => setOpen(true)} onMouseLeave={() => setOpen(false)}>
      <button
        type="button"
        role="menuitem"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(true)}
        className={`${ITEM_CLASS} ${ITEM_TONE_CLASS} ${open ? 'bg-surface-hover' : ''}`}
        data-testid={testId}
      >
        <Icon size={14} className="flex-shrink-0 text-fg-faint" />
        <span className="flex-1 min-w-0 truncate">{label}</span>
        <ChevronRight size={14} className="flex-shrink-0 text-fg-faint" />
      </button>
      {open && (
        <div
          ref={flyoutRef}
          role="menu"
          data-testid={`${testId}-list`}
          className="absolute bg-surface-raised border border-edge rounded-md shadow-lg z-50 py-1 min-w-[160px] max-w-[240px] max-h-[320px] overflow-y-auto"
          style={style}
        >
          {children}
        </div>
      )}
    </div>
  );
}
