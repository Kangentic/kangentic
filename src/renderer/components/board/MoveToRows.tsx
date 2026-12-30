import React, { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, SquareKanban } from 'lucide-react';
import { Trans } from '@lingui/react/macro';
import type { Swimlane } from '../../../shared/types';
import { usePopoverPosition } from '../../hooks/usePopoverPosition';
import type { MoveTargets } from '../../utils/move-targets';
import { SwimlaneIcon } from '../../utils/swimlane-icons';
import { OverlayPopover } from '../OverlayPopover';
import { Tooltip } from '../Tooltip';

/**
 * The columns a card can move to: this board's, then a row per other board that
 * opens its columns beside it (#1075). The task menu, the task window's Move to,
 * a backlog row's menu and the backlog's selection toolbar all draw it.
 */

export const MOVE_HEADER_CLASS = 'px-3 py-1.5 text-[11px] font-semibold uppercase tracking-wider text-fg-faint';

interface RowLook {
  row: string;
  live: string;
  open: string;
}

const ROW_LOOKS: Record<'menu' | 'compact', RowLook> = {
  menu: {
    row: 'w-full px-3 py-1.5 text-sm text-left flex items-center gap-2 text-fg-secondary outline-none',
    live: 'hover:bg-surface-hover/40 focus-visible:bg-surface-hover/40',
    open: 'bg-surface-hover/40',
  },
  // The task window's menu, whose rows are smaller.
  compact: {
    row: 'w-full px-3 py-1.5 text-xs text-left flex items-center gap-2 text-fg-tertiary outline-none transition-colors',
    live: 'hover:bg-surface-hover hover:text-fg focus-visible:bg-surface-hover focus-visible:text-fg',
    open: 'bg-surface-hover text-fg',
  },
};

interface MoveToRowsProps {
  targets: MoveTargets;
  onPick: (laneId: string) => void;
  /** Why a column is refused (a workflow's lock); null leaves its row live. */
  refusal?: (laneId: string) => string | null;
  look?: keyof typeof ROW_LOOKS;
  /** Set in a host that is a `role="menu"`. */
  role?: 'menuitem';
  /** The `data-testid` of each column row. */
  rowTestId: string;
}

export function MoveToRows({ targets, onPick, refusal, look = 'menu', role, rowTestId }: MoveToRowsProps) {
  const [openBoardId, setOpenBoardId] = useState<string | null>(null);
  const columnRow = (lane: Swimlane) => (
    <MoveToColumnRow
      key={lane.id}
      lane={lane}
      reason={refusal?.(lane.id) ?? null}
      look={ROW_LOOKS[look]}
      role={role}
      testId={rowTestId}
      onPick={onPick}
    />
  );
  return (
    <>
      {targets.own.map(columnRow)}
      {targets.others.length > 0 && (
        <>
          {targets.own.length > 0 && <div className="border-t border-edge my-1" />}
          <div className={MOVE_HEADER_CLASS}><Trans>Move to board</Trans></div>
          {targets.others.map((board) => (
            <BoardFlyoutRow
              key={board.boardId}
              boardName={board.boardName}
              open={openBoardId === board.boardId}
              onOpenChange={(open) => setOpenBoardId((current) => (open ? board.boardId : current === board.boardId ? null : current))}
              look={ROW_LOOKS[look]}
              role={role}
            >
              {board.lanes.map(columnRow)}
            </BoardFlyoutRow>
          ))}
        </>
      )}
    </>
  );
}

function MoveToColumnRow({ lane, reason, look, role, testId, onPick }: {
  lane: Swimlane;
  reason: string | null;
  look: RowLook;
  role?: 'menuitem';
  testId: string;
  onPick: (laneId: string) => void;
}) {
  return (
    <Tooltip label={reason ?? ''}>
      <button
        type="button"
        role={role}
        onClick={() => { if (!reason) onPick(lane.id); }}
        aria-disabled={reason ? true : undefined}
        className={`${look.row} ${reason ? 'opacity-40 cursor-not-allowed' : look.live}`}
        data-testid={testId}
        data-swimlane-id={lane.id}
      >
        <span className="flex-shrink-0" style={{ color: lane.color }}>
          <SwimlaneIcon swimlane={lane} size={14} dotClassName="w-2 h-2 mx-[3px] rounded-full" />
        </span>
        {lane.name}
      </button>
    </Tooltip>
  );
}

/**
 * Another board, with its columns beside it. The flyout is portaled: a menu
 * taller than the window scrolls, and a scroller would clip it. React still
 * counts it as inside this row, so the pointer moving onto it leaves it open. A
 * host that closes on an outside press asks `isInMenuFlyout` about the target.
 */
function BoardFlyoutRow({ boardName, open, onOpenChange, look, role, children }: {
  boardName: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  look: RowLook;
  role?: 'menuitem';
  children: React.ReactNode;
}) {
  const rowRef = useRef<HTMLButtonElement>(null);
  const flyoutRef = useRef<HTMLDivElement>(null);
  // Opened from the keyboard, the flyout takes focus. Under the pointer it does not.
  const focusFirstRef = useRef(false);
  const { style, placement } = usePopoverPosition(rowRef, flyoutRef, open, { mode: 'flyout', strategy: 'fixed' });
  const opensLeft = placement.horizontal === 'left';

  useEffect(() => {
    if (!open || !focusFirstRef.current) return;
    focusFirstRef.current = false;
    flyoutRef.current?.querySelector<HTMLElement>('button')?.focus();
  }, [open]);

  const openAndFocus = () => {
    if (open) {
      flyoutRef.current?.querySelector<HTMLElement>('button')?.focus();
      return;
    }
    focusFirstRef.current = true;
    onOpenChange(true);
  };

  const handleFlyoutKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const rows = Array.from(flyoutRef.current?.querySelectorAll<HTMLElement>('button') ?? []);
    const currentIndex = rows.indexOf(document.activeElement as HTMLElement);
    if (event.key === 'ArrowLeft') {
      onOpenChange(false);
      rowRef.current?.focus();
    } else if (event.key === 'ArrowDown') {
      rows[(currentIndex + 1) % rows.length]?.focus();
    } else if (event.key === 'ArrowUp') {
      rows[currentIndex <= 0 ? rows.length - 1 : currentIndex - 1]?.focus();
    } else if (event.key === 'Home') {
      rows[0]?.focus();
    } else if (event.key === 'End') {
      rows[rows.length - 1]?.focus();
    } else {
      return;
    }
    // The host menu moves its own rows on these keys, and React hands it this event too.
    event.preventDefault();
    event.stopPropagation();
  };

  return (
    <div onMouseEnter={() => onOpenChange(true)} onMouseLeave={() => onOpenChange(false)}>
      <button
        ref={rowRef}
        type="button"
        role={role}
        aria-haspopup="menu"
        aria-expanded={open}
        // A keyboard press has no click count. A mouse press is already over an open flyout.
        onClick={(event) => { if (event.detail === 0) openAndFocus(); else onOpenChange(true); }}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowRight') return;
          event.preventDefault();
          openAndFocus();
        }}
        className={`${look.row} ${look.live} ${open ? look.open : ''}`}
        data-testid="move-to-board"
      >
        <SquareKanban size={14} className="text-fg-faint flex-shrink-0" />
        <span className="flex-1">{boardName}</span>
        {opensLeft
          ? <ChevronLeft size={14} className="text-fg-faint flex-shrink-0" />
          : <ChevronRight size={14} className="text-fg-faint flex-shrink-0" />}
      </button>
      <OverlayPopover
        open={open}
        popoverRef={flyoutRef}
        style={style}
        portal
        role={role ? 'menu' : undefined}
        transformOrigin={opensLeft ? 'right top' : 'left top'}
        className="fixed z-[2147483646] min-w-[150px] max-h-[calc(100vh-16px)] overflow-y-auto bg-surface-raised border border-edge-input rounded-md shadow-xl py-1"
        data-testid="move-to-board-flyout"
        data-menu-flyout=""
      >
        <div onKeyDown={handleFlyoutKeyDown}>{children}</div>
      </OverlayPopover>
    </div>
  );
}
