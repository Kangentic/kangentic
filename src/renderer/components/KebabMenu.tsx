import { useState, useRef, useEffect, useLayoutEffect, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import { Ellipsis, Check } from 'lucide-react';
import { useLingui } from '@lingui/react/macro';
import { usePopoverPosition } from '../hooks/usePopoverPosition';
import { OverlayPopover } from './OverlayPopover';
import { Tooltip } from './Tooltip';
import { tipLabel } from '../utils/tooltip';
import { isInMenuFlyout } from '../utils/menu-flyout';

interface KebabMenuProps {
  /** Render menu items. Call `close` to dismiss the menu after an action. */
  children: (close: () => void) => ReactNode;
  /** Trigger glyph. Defaults to the three-dot kebab. Pass another lucide icon
   *  when the menu is a named affordance rather than a generic action list
   *  (e.g. the diff toolbar's "view options" sliders). */
  icon?: ReactNode;
  /** The trigger's name and its tip. Defaults to 'Actions'. */
  label?: string;
  /** Override the trigger's classes so the button can match a host toolbar's
   *  own button styling instead of the default header treatment. */
  triggerClassName?: string;
  /** Test id for the trigger button. */
  triggerTestId?: string;
  /** Test id for the portaled menu surface. */
  menuTestId?: string;
  /**
   * The trigger shows `label` as text (a "Add account" button), so it takes its name from that
   * text and carries no tip, which would only repeat it (one-tooltip.md).
   */
  labelShown?: boolean;
}

/** The least distance a menu keeps from the window's edge. */
const MENU_EDGE_GAP_PX = 8;

const DEFAULT_TRIGGER_CLASS = 'p-1.5 text-fg-faint hover:text-fg-tertiary hover:bg-surface-hover rounded transition-colors';

/**
 * Reusable kebab (three-dot) menu button with click-outside dismissal and
 * smart popover positioning. Used by TaskDetailHeader, CommandBarOverlay, and
 * the Changes diff toolbar's view-options menu.
 */
export function KebabMenu({ children, icon, label: labelProp, triggerClassName, triggerTestId, menuTestId, labelShown }: KebabMenuProps) {
  const { t } = useLingui();
  const label = labelProp ?? t`Actions`;
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  // Fixed positioning + a body portal so the menu (and its flyout submenus) escape
  // a clipping ancestor - a window frame's `overflow-hidden` was cropping the
  // "Move to" / "Commands" flyouts when the task detail became a window.
  const { style } = usePopoverPosition(containerRef, popoverRef, open, { mode: 'dropdown', strategy: 'fixed' });

  // A menu taller than the room under its trigger moves up to stay in the window,
  // over the trigger, as an OS menu does. It cannot scroll instead: its flyouts are
  // its own children, and a scroller clips them. After the hook's own layout effect,
  // which wrote the anchor; `offsetTop` ignores the entrance transform. Again whenever the
  // menu changes size: items whose state is still being read arrive after it opens.
  useLayoutEffect(() => {
    const popover = popoverRef.current;
    if (!open || !popover) return;
    const keepInWindow = (): void => {
      popover.style.marginTop = '';
      const overflow = popover.offsetTop + popover.offsetHeight - (window.innerHeight - MENU_EDGE_GAP_PX);
      if (overflow > 0) popover.style.marginTop = `-${Math.min(overflow, Math.max(0, popover.offsetTop - MENU_EDGE_GAP_PX))}px`;
    };
    keepInWindow();
    const observer = new ResizeObserver(keepInWindow);
    observer.observe(popover);
return () => observer.disconnect();
  }, [open, style]);

  // Close on click outside. The popover is portaled OUT of `containerRef`, so a
  // click inside it must also count as "inside" (else selecting an item, or
  // opening a flyout, would dismiss the menu).
  useEffect(() => {
    if (!open) return;
    const handleClick = (event: MouseEvent) => {
      const target = event.target as Node;
      const insideTrigger = containerRef.current?.contains(target);
      const insidePopover = popoverRef.current?.contains(target) || isInMenuFlyout(target);
      if (!insideTrigger && !insidePopover) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClick, true);
    return () => document.removeEventListener('mousedown', handleClick, true);
  }, [open]);

  // Escape closes the MENU, not the window behind it. An open menu is the
  // transient in-gesture shape `.claude/rules/keybindings-registry.md` calls
  // out: the host dialog / pop-out window dismisses itself on a bubble-phase
  // document Escape, so without a capture-phase intercept the first Escape
  // over an open menu closes the user's whole task window. Gated on `open`, so
  // a plain Escape still reaches the dialog when no menu is showing.
  useEffect(() => {
    if (!open) return;
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      setOpen(false);
    };
    document.addEventListener('keydown', handleEscape, true);
    return () => document.removeEventListener('keydown', handleEscape, true);
  }, [open]);

  const close = () => setOpen(false);

  return (
    <div className="relative flex-shrink-0" ref={containerRef}>
      {/* No tip while the menu it names is open. */}
      <Tooltip label={labelShown ? '' : label} enabled={!open}>
        <button
          onClick={() => setOpen(!open)}
          className={triggerClassName ?? DEFAULT_TRIGGER_CLASS}
          aria-label={labelShown ? undefined : label}
          aria-expanded={open}
          data-testid={triggerTestId}
        >
          {icon ?? <Ellipsis size={16} />}
        </button>
      </Tooltip>
      <OverlayPopover
        open={open}
        popoverRef={popoverRef}
        style={style}
        portal
        role="menu"
        className="fixed min-w-[170px] bg-surface-raised border border-edge-input rounded-md shadow-xl z-[2147483646] py-1"
        data-testid={menuTestId}
      >
        {children(close)}
      </OverlayPopover>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Reusable menu item primitives
// ---------------------------------------------------------------------------

const ITEM_CLASS = 'w-full text-left px-3 py-1.5 [@media(max-height:720px)]:py-1 text-xs transition-colors flex items-center gap-2 text-fg-tertiary hover:bg-surface-hover hover:text-fg';
const DESTRUCTIVE_CLASS = 'w-full text-left px-3 py-1.5 [@media(max-height:720px)]:py-1 text-xs transition-colors flex items-center gap-2 text-red-400 hover:bg-red-400/10 hover:text-red-300';

interface MenuItemProps {
  icon: ReactNode;
  label: string;
  /** The click is passed on for an item that opens a link, which reads its modifiers. */
  onClick: (event: ReactMouseEvent<HTMLButtonElement>) => void;
  destructive?: boolean;
  disabled?: boolean;
  /** Why a disabled item does nothing, as its tip and its description. */
  disabledReason?: string | null;
  /** What an enabled item's tip says that its label does not (where a push goes), or null for none. */
  tip?: string | null;
  'data-testid'?: string;
}

export function KebabMenuItem({ icon, label, onClick, destructive, disabled, disabledReason, tip, ...rest }: MenuItemProps) {
  const button = (
    <button
      onClick={onClick}
      disabled={disabled}
      className={`${destructive ? DESTRUCTIVE_CLASS : ITEM_CLASS}${disabled ? ' opacity-50' : ''}`}
      {...rest}
    >
      {icon}
      {label}
    </button>
  );
  if (disabledReason === undefined && !tip) return button;
  return <Tooltip label={tipLabel({ disabled, disabledReason, tip: tip ?? undefined })}>{button}</Tooltip>;
}

export function KebabMenuDivider() {
  return <div className="my-1 mx-2 border-t border-edge-input/50" />;
}

interface MenuCheckItemProps {
  label: string;
  checked: boolean;
  onChange: () => void;
  disabled?: boolean;
  /** Why a disabled item does nothing, as its tip and its description. */
  disabledReason?: string;
  'data-testid'?: string;
}

/**
 * A checkable menu row: a persistent VIEW OPTION rather than a one-shot action.
 * Exists so preference toggles can live behind one labelled menu instead of a
 * row of icon-only buttons nobody can read without hovering (the pattern VS
 * Code's diff `...` menu and GitHub's diff settings both use). The checkmark
 * column is always reserved so labels align whether or not they are checked.
 */
export function KebabMenuCheckItem({ label, checked, onChange, disabled, disabledReason, ...rest }: MenuCheckItemProps) {
  return (
    <Tooltip label={tipLabel({ disabled, disabledReason })}>
      <button
        role="menuitemcheckbox"
        aria-checked={checked}
        onClick={onChange}
        disabled={disabled}
        className={`${ITEM_CLASS}${disabled ? ' opacity-50 cursor-default hover:bg-transparent hover:text-fg-tertiary' : ''}`}
        {...rest}
      >
        <span className="flex w-3.5 flex-shrink-0 items-center justify-center">
          {checked && <Check size={12} className="text-accent" />}
        </span>
        {label}
      </button>
    </Tooltip>
  );
}
