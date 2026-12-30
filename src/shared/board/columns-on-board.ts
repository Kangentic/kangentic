/**
 * The columns of one board, out of a project's whole column list.
 *
 * A project can hold several boards, and two boards can have columns of the
 * same name. So a read that depends on a column's order, its role as THE To Do
 * or THE Done, or its name has to look at one board only. A lookup by column id
 * needs no filter, since ids are unique across the project.
 */

/** What the filter reads off a column. */
export interface BoardColumnRef {
  id: string;
  board_id: string;
}

/**
 * The columns on the same board as `columnId`, in the order given.
 *
 * A column that is not in the list (just deleted, or never loaded) says nothing
 * about a board, so every column comes back rather than none.
 */
export function columnsOnSameBoard<Column extends BoardColumnRef>(
  columns: readonly Column[],
  columnId: string | null | undefined,
): Column[] {
  const anchor = columns.find((column) => column.id === columnId);
  if (!anchor) return [...columns];
  return columns.filter((column) => column.board_id === anchor.board_id);
}
