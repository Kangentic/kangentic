import type { KeyboardEvent } from 'react';

/**
 * The box of a project's or a board's row in the left panel. The tint of a
 * hovered or selected row stops 2px short of the row's top and bottom (a
 * transparent border the background does not paint under), so two tints side by
 * side stay 4px apart, the same as at the panel's edges. The space belongs to
 * the row: it takes the click, and a drag measures it.
 */
export const SIDEBAR_ROW_CLASS = 'mx-1 border-y-2 border-transparent bg-clip-padding rounded-[6px/8px] py-1.5 pr-1 text-left text-sm';

/** Where a project's name starts, on its row, in its drag ghost and in the slot it will drop into. */
export function projectRowIndent(isGrouped: boolean): string {
  return isGrouped ? 'pl-[31px]' : 'pl-[23px]';
}

/** Where a board's name starts, one step in from its project's. */
export function boardRowIndent(isGrouped: boolean): string {
  return isGrouped ? 'pl-[39px]' : 'pl-[31px]';
}

export function projectNameClass(isSelected: boolean): string {
  return isSelected ? 'font-semibold text-fg-secondary' : 'font-medium text-fg-tertiary';
}

export function boardNameClass(isSelected: boolean): string {
  return isSelected ? 'font-semibold text-fg-secondary' : 'font-normal';
}

/** Enter and Space on a row do what a click does. A key on a button inside the row is that button's. */
export function activateRowOnKey(event: KeyboardEvent, activate: () => void): void {
  if (event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ')) return;
  // Space would scroll the sidebar.
  event.preventDefault();
  activate();
}

/** What a project's or a group's sortable carries, for where its drag is. */
export interface SidebarRowDragData {
  /** The project's own row without its boards, or the group's header without its projects. */
  rowHeight: () => number | undefined;
}

/** Around a container's rows, so the first and last tint clear a group's header by the same 4px. */
export const SIDEBAR_ROW_LIST_CLASS = 'py-0.5';
