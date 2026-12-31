/**
 * The box of a project's or a board's row in the left panel. The tint of a
 * hovered or selected row stops 2px short of the row's top and bottom (a
 * transparent border the background does not paint under), so two tints side by
 * side stay 4px apart, the same as at the panel's edges. The space belongs to
 * the row: it takes the click, and a drag measures it.
 */
export const SIDEBAR_ROW_CLASS = 'mx-1 border-y-2 border-transparent bg-clip-padding rounded-[6px/8px] py-1.5 pr-1 text-left text-sm';

/** What a project's or a group's sortable carries, for where its drag is. */
export interface SidebarRowDragData {
  /** The project's own row without its boards, or the group's header without its projects. */
  rowHeight: () => number | undefined;
}

/** Around a container's rows, so the first and last tint clear a group's header by the same 4px. */
export const SIDEBAR_ROW_LIST_CLASS = 'py-0.5';
