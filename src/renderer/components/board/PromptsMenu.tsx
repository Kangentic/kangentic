/**
 * The Prompts menu's pieces, shared by every place a saved prompt is picked:
 * the board toolbar (a new Command Terminal), a task window's header button and
 * its ... menu, and a Command Terminal's ... menu (a running agent). One list,
 * so the places cannot offer different prompts or draw them differently.
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { useLingui } from '@lingui/react/macro';
import { ChevronLeft, ChevronRight, Feather, MessageSquareText, Settings } from 'lucide-react';
import { usePopoverPosition } from '../../hooks/usePopoverPosition';
import { useProjectBoardPrompts } from '../../hooks/useProjectBoardPrompts';
import { useConfigStore } from '../../stores/config-store';
import { useProjectStore } from '../../stores/project-store';
import { RegistryIcon } from '../../utils/swimlane-icons';
import { OverlayPopover } from '../OverlayPopover';
import type { BoardPrompt } from '../../../shared/board/board-prompts';

const ITEM_CLASS = 'flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-fg-tertiary hover:bg-surface-hover hover:text-fg focus:bg-surface-hover focus:text-fg focus:outline-none';

/** Settings > Prompts for the menu's own project, which may not be the board on screen. */
function openPromptSettings(projectPath: string): void {
  const project = useProjectStore.getState().projects.find((candidate) => candidate.path === projectPath);
  const projectName = project?.name ?? projectPath.split(/[\\/]/).filter(Boolean).pop() ?? projectPath;
  useConfigStore.getState().openProjectSettings(projectPath, projectName, 'boardPrompts');
}

/**
 * One row per prompt, its icon and name, then a divider and Manage prompts. An
 * empty list says so above Manage prompts, so the menu always has a way in.
 * `listClassName` scrolls the prompts alone, with Manage prompts still showing.
 */
function PromptRows({ prompts, listClassName, onPick, onManage, testIdPrefix }: {
  prompts: BoardPrompt[];
  listClassName?: string;
  onPick: (promptId: string) => void;
  onManage: () => void;
  testIdPrefix: string;
}) {
  const { t } = useLingui();
  return (
    <>
      <div className={listClassName} role="presentation">
        {prompts.length === 0 && (
          <div className="px-3 py-1.5 text-xs text-fg-faint" data-testid={`${testIdPrefix}-empty`}>
            {t`No prompts yet`}
          </div>
        )}
        {prompts.map((prompt) => (
          <button
            key={prompt.id}
            type="button"
            role="menuitem"
            tabIndex={-1}
            className={ITEM_CLASS}
            data-testid={`${testIdPrefix}-${prompt.id}`}
            onClick={() => onPick(prompt.id)}
          >
            <RegistryIcon name={prompt.icon} fallback={MessageSquareText} size={14} className="shrink-0" />
            <span className="truncate">{prompt.name}</span>
          </button>
        ))}
      </div>
      <div className="my-1 shrink-0 border-t border-edge-input/50" role="separator" />
      <button
        type="button"
        role="menuitem"
        tabIndex={-1}
        className={ITEM_CLASS}
        data-testid={`${testIdPrefix}-manage`}
        onClick={onManage}
      >
        {/* The gear: it opens Settings, as the project menu's Settings does. */}
        <Settings size={14} className="shrink-0" />
        <span className="truncate">{t`Manage prompts`}</span>
      </button>
    </>
  );
}

interface PromptsPopoverProps {
  open: boolean;
  onClose: (refocusTrigger: boolean) => void;
  /** The element the menu hangs from; a click inside it is not an outside click. */
  triggerRef: RefObject<HTMLElement | null>;
  menuId: string;
  projectPath: string | null;
  /**
   * Names the menu in a heading over its prompts, for a trigger that does not: the
   * board toolbar's chevron. Every other trigger says Prompts itself.
   */
  showHeading?: boolean;
  onPick: (promptId: string) => void;
  testId: string;
  /** Each row's test id is this prefix, a dash, and the prompt's id. */
  optionTestIdPrefix: string;
  /** Which side of the trigger the menu lines up with. */
  align?: 'left' | 'right';
}

/**
 * The dropdown a Prompts button opens: portaled to the body with a fixed
 * strategy, so no clipping ancestor cuts it (popover-escapes-clipping.md).
 * Arrow keys, Home and End move between rows, and Escape and Tab close it.
 */
export function PromptsPopover({ open, onClose, triggerRef, menuId, projectPath, showHeading = false, onPick, testId, optionTestIdPrefix, align = 'right' }: PromptsPopoverProps) {
  const { t } = useLingui();
  const prompts = useProjectBoardPrompts(projectPath, open);
  const popoverRef = useRef<HTMLDivElement>(null);
  const { style, placement } = usePopoverPosition(triggerRef, popoverRef, open, { mode: 'dropdown', strategy: 'fixed' });

  useLayoutEffect(() => {
    if (open) popoverRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onOutside = (event: MouseEvent): void => {
      const target = event.target as Node;
      if (!triggerRef.current?.contains(target) && !popoverRef.current?.contains(target)) onClose(false);
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        onClose(true);
        return;
      }
      const popover = popoverRef.current;
      if (!popover?.contains(document.activeElement)) return;
      if (event.key === 'Tab') {
        onClose(true);
        return;
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      const items = [...popover.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
      if (items.length === 0) return;
      event.preventDefault();
      const current = items.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.key === 'Home' ? 0
        : event.key === 'End' ? items.length - 1
          : (current + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      items[next]?.focus();
    };
    document.addEventListener('mousedown', onOutside, true);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', onOutside, true);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [open, onClose, triggerRef]);

  const vertical = placement.vertical === 'above' ? 'bottom' : 'top';
  return (
    <OverlayPopover
      open={open}
      inert={!open}
      popoverRef={popoverRef}
      style={style}
      portal
      role="menu"
      id={menuId}
      transformOrigin={`${vertical} ${align}`}
      className="fixed z-[2147483646] w-64 max-h-[min(24rem,var(--popover-available-height,24rem))] overflow-y-auto rounded-md border border-edge-input bg-surface-raised py-1 shadow-xl"
      data-testid={testId}
    >
      {showHeading && (
        <div
          role="presentation"
          className="flex items-center gap-1.5 px-3 py-1.5 text-[11px] font-semibold uppercase tracking-wider text-fg-faint select-none"
          data-testid={`${testId}-heading`}
        >
          <Feather size={11} className="shrink-0" />
          {t`Prompts`}
        </div>
      )}
      <PromptRows
        prompts={prompts}
        onPick={onPick}
        onManage={() => {
          onClose(false);
          if (projectPath) openPromptSettings(projectPath);
        }}
        testIdPrefix={optionTestIdPrefix}
      />
    </OverlayPopover>
  );
}

/** Five rows of the flyout's list, at a row's 28px. The rest scroll. */
const FLYOUT_LIST_CLASS = 'max-h-[140px] min-h-0 overflow-y-auto';

/**
 * The Prompts row of a ... menu, with its prompts in a flyout beside it, drawn
 * the way Move to is. It lives inside a portaled menu (KebabMenu, a context
 * menu), so its flyout is positioned against that menu, not portaled itself.
 * The flyout stays within that menu's top and bottom edges, however many
 * prompts are saved: it shows five and scrolls.
 */
export function PromptsFlyout({ projectPath, onPick, onClose, testIdPrefix }: {
  projectPath: string | null;
  onPick: (promptId: string) => void;
  /** Closes the menu the flyout lives in, before Manage prompts opens Settings. */
  onClose: () => void;
  testIdPrefix: string;
}) {
  const { t } = useLingui();
  const prompts = useProjectBoardPrompts(projectPath);
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLDivElement>(null);
  const flyoutRef = useRef<HTMLDivElement>(null);
  const { placement } = usePopoverPosition(triggerRef, flyoutRef, open, { mode: 'flyout' });
  const flyoutStyle = useMemo<CSSProperties>(() => ({
    transformOrigin: placement.horizontal === 'left' ? 'right center' : 'left center',
  }), [placement.horizontal]);
  // After the hook's own layout effect, which anchors the flyout's top to its row and knows
  // only the window's edge. Again when the prompts arrive, which changes the flyout's height.
  useLayoutEffect(() => {
    const trigger = triggerRef.current;
    const flyout = flyoutRef.current;
    const menu = trigger?.offsetParent;
    if (!open || !trigger || !flyout || !(menu instanceof HTMLElement)) return;
    flyout.style.maxHeight = `${menu.clientHeight}px`;
    const pastBottom = trigger.offsetTop + flyout.offsetHeight - menu.clientHeight;
    flyout.style.top = `${-Math.min(Math.max(0, pastBottom), trigger.offsetTop)}px`;
  }, [open, prompts.length]);
  // An empty list still shows the row: its flyout says so and leads to Settings.
  if (!projectPath) return null;
  return (
    <div
      ref={triggerRef}
      className="relative"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-haspopup="menu"
        aria-expanded={open}
        className={`w-full text-left px-3 py-1.5 [@media(max-height:720px)]:py-1 text-xs text-fg-tertiary hover:bg-surface-hover hover:text-fg transition-colors flex items-center gap-2 ${open ? 'bg-surface-hover text-fg' : ''}`}
        data-testid={`${testIdPrefix}-prompts`}
      >
        <Feather size={14} />
        <span className="flex-1">{t`Prompts`}</span>
        {placement.horizontal === 'left' ? <ChevronLeft size={14} /> : <ChevronRight size={14} />}
      </button>
      {open && (
        <div
          ref={flyoutRef}
          role="menu"
          style={flyoutStyle}
          className="absolute flex w-56 flex-col bg-surface-raised border border-edge-input rounded-md shadow-xl z-50 py-1 overlay-popover-in"
          data-testid={`${testIdPrefix}-prompts-menu`}
        >
          <PromptRows
            prompts={prompts}
            listClassName={FLYOUT_LIST_CLASS}
            onPick={onPick}
            onManage={() => {
              onClose();
              openPromptSettings(projectPath);
            }}
            testIdPrefix={`${testIdPrefix}-prompt`}
          />
        </div>
      )}
    </div>
  );
}
