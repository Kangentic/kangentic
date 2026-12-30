import React, { useEffect, useRef } from 'react';
import { Trans } from '@lingui/react/macro';
import { usePopoverPosition } from '../../hooks/usePopoverPosition';
import { OverlayPopover } from '../OverlayPopover';
import { isInMenuFlyout } from '../../utils/menu-flyout';
import type { MoveTargets } from '../../utils/move-targets';
import { MOVE_HEADER_CLASS, MoveToRows } from '../board/MoveToRows';

interface PromotePopoverProps {
  triggerRef: React.RefObject<HTMLElement | null>;
  /** Where the items can go: the open board's columns, then the other boards'. */
  targets: MoveTargets;
  onSelect: (swimlaneId: string) => void;
  onClose: () => void;
}

export function PromotePopover({ triggerRef, targets, onSelect, onClose }: PromotePopoverProps) {
  const popoverRef = useRef<HTMLDivElement>(null);
  // Portal + fixed: the selection toolbar mounts this inside the backlog content
  // well, which clips. It once mounted in a DataTable `<td>` too, which is
  // `overflow-hidden` and clipped an in-flow popover to one ~40px row.
  const { style: popoverStyle } = usePopoverPosition(triggerRef, popoverRef, true, {
    mode: 'dropdown',
    strategy: 'fixed',
  });

  // Close on click outside
  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (
        popoverRef.current && !popoverRef.current.contains(event.target as Node) &&
        triggerRef.current && !triggerRef.current.contains(event.target as Node) &&
        !isInMenuFlyout(event.target)
      ) {
        onClose();
      }
    }
    document.addEventListener('mousedown', handleClickOutside, true);
    return () => document.removeEventListener('mousedown', handleClickOutside, true);
  }, [onClose, triggerRef]);

  // Close on Escape
  useEffect(() => {
    function handleEscape(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    }
    document.addEventListener('keydown', handleEscape, true);
    return () => document.removeEventListener('keydown', handleEscape, true);
  }, [onClose]);

  return (
    <OverlayPopover
      open
      popoverRef={popoverRef}
      style={popoverStyle}
      portal
      transformOrigin="top center"
      className="fixed z-[2147483646] bg-surface-raised border border-edge rounded-lg shadow-xl py-1 min-w-[160px]"
      data-testid="promote-popover"
    >
      <div className={MOVE_HEADER_CLASS}><Trans>Move to</Trans></div>
      <MoveToRows targets={targets} onPick={onSelect} rowTestId="promote-move-to" />
    </OverlayPopover>
  );
}
