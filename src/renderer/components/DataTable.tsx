import React, { useState, useMemo, useRef } from 'react';
import { ArrowUp, ArrowDown, GripVertical } from 'lucide-react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { SORTABLE_ATTRIBUTES } from '../utils/dnd-accessibility';
import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import { Tooltip } from './Tooltip';

export interface DataTableColumn<TRow, TKey extends string = string> {
  key: TKey;
  label: string;
  align?: 'left' | 'right';
  width?: string;
  /**
   * A width in px for a column sized at runtime (from a measured label), applied as an inline
   * style on the header, the cells and the column. Set it or `width`, not both.
   */
  widthPx?: number;
  /** Null for a row with no value: it sorts last in both directions. */
  sortValue?: (row: TRow) => number | string | null;
  /** The direction a first click sorts in. Default: descending for a right-aligned column, else ascending. */
  initialSortDirection?: 'asc' | 'desc';
  render: (row: TRow) => React.ReactNode;
  headerRender?: (data: TRow[]) => React.ReactNode;
  /** Hover explanation for the column header (what the stat means). Leave it
   *  unset when it would only restate the label. Sortable columns get the
   *  Shift+Click line (`sortHint()`) appended automatically. */
  headerTip?: string;
}

/**
 * A band spanning several adjacent columns, drawn as a second header row ABOVE
 * the column labels. Optional and additive: a table that passes none renders
 * exactly as before.
 *
 * Bands must cover every column in order, so the spans sum to `columns.length`.
 * A band with an empty label draws nothing and is how a leading column (the
 * row's name) sits under the group row without being in a group.
 */
export interface DataTableColumnGroup {
  label: string;
  /** How many adjacent columns this band covers. */
  span: number;
  /** Optional leading glyph, rendered at the label's size. */
  icon?: React.ReactNode;
}

interface DataTableProps<TRow, TKey extends string = string> {
  columns: DataTableColumn<TRow, TKey>[];
  /**
   * Bands above the column headers. Their spans must sum to `columns.length`;
   * a mismatch throws in development rather than rendering a silently skewed
   * header, which is the failure mode that is hard to see in a screenshot.
   */
  columnGroups?: DataTableColumnGroup[];
  data: TRow[];
  rowKey: (row: TRow) => string;
  onRowClick?: (row: TRow) => void;
  onRowDoubleClick?: (row: TRow) => void;
  onRowContextMenu?: (row: TRow, event: React.MouseEvent) => void;
  defaultSortKey?: TKey;
  defaultSortDirection?: 'asc' | 'desc';
  emptyMessage?: string;
  rowTestId?: string;
  virtualized?: boolean;
  /** Enable drag-to-reorder rows. Requires wrapping with DndContext + SortableContext. */
  sortableEnabled?: boolean;
  /** Called when sort state changes so parent can detect column-sort vs manual order. */
  onSortChange?: (sortKey: TKey | undefined) => void;
  /**
   * The table's minimum width in px. Past it the scroll container scrolls sideways instead of
   * squeezing a flexible column to nothing.
   */
  minTableWidth?: number;
}

/** A body cell's side padding (its `px-3`), both sides together, for a column sized from its content. */
export const DATA_TABLE_CELL_PADDING_X_PX = 24;
/** The drag handle column a table with `sortableEnabled` adds before its own columns. */
export const DATA_TABLE_GRIP_WIDTH_PX = 32;
const GRIP_COLUMN_STYLE: React.CSSProperties = { width: DATA_TABLE_GRIP_WIDTH_PX };

/** A column's runtime width as an inline style, or nothing for a class-sized column. */
function columnWidthStyle(column: { widthPx?: number }): React.CSSProperties | undefined {
  return column.widthPx !== undefined ? { width: column.widthPx } : undefined;
}

/** The class and style of a body cell in `column`, shared by every row path and a drag overlay row. */
export function columnCellProps(column: Pick<DataTableColumn<unknown>, 'width' | 'widthPx' | 'align'>): {
  className: string;
  style: React.CSSProperties | undefined;
} {
  return {
    className: `px-3 py-2.5 overflow-hidden ${column.width || ''} ${column.align === 'right' ? 'text-right' : ''}`,
    style: columnWidthStyle(column),
  };
}

const ESTIMATED_ROW_HEIGHT = 45;

export interface SortLevel<TKey extends string = string> {
  key: TKey;
  direction: 'asc' | 'desc';
}

/** Subset of DataTableColumn the sort algorithms need. */
export interface SortableColumn<TRow, TKey extends string> {
  key: TKey;
  align?: 'left' | 'right';
  /** Null for a row with no value: it sorts last in both directions. */
  sortValue?: (row: TRow) => number | string | null;
  initialSortDirection?: 'asc' | 'desc';
}

/**
 * The hint every sortable header carries, here and in the completed task view's Usage tables, in
 * the session's language. It names only the Shift+Click gesture: the clickable header already
 * says a plain click sorts.
 */
export function sortHint(): string {
  return i18n._(msg`Shift+Click adds a secondary sort`);
}

/**
 * A sortable header's indicator: the arrow slot, reserved even with no sort so
 * the label never shifts when one turns on, then the tie-break priority once
 * two or more levels are active. `sortIndex` is the column's place in `sorts`,
 * or -1. A right-aligned header lays it out with `flex-row-reverse`, so the
 * label stays flush with the numbers under it.
 */
export function SortIndicator<TKey extends string>({ sorts, sortIndex }: { sorts: Array<SortLevel<TKey>>; sortIndex: number }) {
  const level = sortIndex >= 0 ? sorts[sortIndex] : null;
  return (
    <>
      <span className="w-3 h-3 flex items-center justify-center">
        {level && (level.direction === 'asc'
          ? <ArrowUp size={12} className="text-accent-fg" />
          : <ArrowDown size={12} className="text-accent-fg" />)}
      </span>
      {level && sorts.length > 1 && (
        <span className="text-[11px] text-accent-fg tabular-nums" data-testid="sort-priority">{sortIndex + 1}</span>
      )}
    </>
  );
}

/**
 * A header's `aria-sort`: its direction when it is the primary sort, otherwise no attribute.
 * WAI-ARIA puts the attribute on one header at a time, and the APG sortable table removes it
 * from every header but the sorted one.
 */
export function sortStateOf(primaryDirection: 'asc' | 'desc' | null): 'ascending' | 'descending' | undefined {
  if (primaryDirection === 'asc') return 'ascending';
  if (primaryDirection === 'desc') return 'descending';
  return undefined;
}

/**
 * Computes the next ordered sort-level array for a header click. Pure and
 * exported so the direction-anchored asc/desc/clear cycle and Shift+Click
 * multi-sort transitions can be unit tested without mounting the table.
 *
 * - Numeric (right-aligned) columns start descending, text columns
 *   ascending, unless the column sets `initialSortDirection`; a repeat
 *   plain click flips, a third clears back to manual/position order.
 * - Shift+Click adds the column as a tie-break level (or flips its
 *   direction if it is already a level) and never clears.
 * - A plain click on a column other than the sole active sort collapses to
 *   a single sort on the clicked column.
 */
export function computeNextSorts<TRow, TKey extends string>(
  sorts: Array<SortLevel<TKey>>,
  column: SortableColumn<TRow, TKey>,
  shiftKey: boolean,
): Array<SortLevel<TKey>> {
  const initialDirection: 'asc' | 'desc' = column.initialSortDirection ?? (column.align === 'right' ? 'desc' : 'asc');
  const existingIndex = sorts.findIndex((level) => level.key === column.key);

  if (shiftKey && sorts.length > 0) {
    return existingIndex >= 0
      ? sorts.map((level, index) => (index === existingIndex
          ? { ...level, direction: level.direction === 'asc' ? 'desc' : 'asc' }
          : level))
      : [...sorts, { key: column.key, direction: initialDirection }];
  }
  if (existingIndex === 0 && sorts.length === 1) {
    return sorts[0].direction === initialDirection
      ? [{ key: column.key, direction: initialDirection === 'asc' ? 'desc' : 'asc' }]
      : [];
  }
  return [{ key: column.key, direction: initialDirection }];
}

/**
 * Applies ordered sort levels to `data`. Index 0 is the primary sort; later
 * levels break ties left to right. A row whose value is null (nothing
 * reported) sorts last whichever way the level runs, so "highest first" never
 * opens on a blank. Pure and exported for the same reason as
 * `computeNextSorts`.
 */
export function sortRows<TRow, TKey extends string>(
  data: TRow[],
  sorts: Array<SortLevel<TKey>>,
  columns: Array<SortableColumn<TRow, TKey>>,
): TRow[] {
  if (sorts.length === 0) return data;
  const levels = sorts
    .map((level) => ({ direction: level.direction, extractValue: columns.find((column) => column.key === level.key)?.sortValue }))
    .filter((level): level is { direction: 'asc' | 'desc'; extractValue: (row: TRow) => number | string | null } => !!level.extractValue);
  if (levels.length === 0) return data;

  return [...data].sort((rowA, rowB) => {
    for (const level of levels) {
      const valueA = level.extractValue(rowA);
      const valueB = level.extractValue(rowB);
      if (valueA === null || valueB === null) {
        if (valueA === valueB) continue;
        return valueA === null ? 1 : -1;
      }
      const comparison = typeof valueA === 'string' && typeof valueB === 'string'
        ? valueA.localeCompare(valueB)
        : (valueA as number) - (valueB as number);
      if (comparison !== 0) return level.direction === 'asc' ? comparison : -comparison;
    }
    return 0;
  });
}

/** Sortable row wrapper - renders a drag handle and applies transform/transition styles. */
function SortableRow<TRow, TKey extends string>({
  row,
  rowId,
  columns,
  onRowClick,
  onRowDoubleClick,
  onRowContextMenu,
  rowTestId,
}: {
  row: TRow;
  rowId: string;
  columns: DataTableColumn<TRow, TKey>[];
  onRowClick?: (row: TRow) => void;
  onRowDoubleClick?: (row: TRow) => void;
  onRowContextMenu?: (row: TRow, event: React.MouseEvent) => void;
  rowTestId?: string;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: rowId, attributes: SORTABLE_ATTRIBUTES });
  const { t } = useLingui();

  const style: React.CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.4 : 1,
    position: 'relative',
    zIndex: isDragging ? 10 : undefined,
  };

  return (
    <tr
      ref={setNodeRef}
      style={style}
      className={`border-b border-edge/30 transition-colors even:bg-surface/20 ${onRowClick || onRowDoubleClick ? 'hover:bg-surface-hover/30 cursor-pointer select-none' : ''}`}
      onClick={onRowClick ? () => onRowClick(row) : undefined}
      onDoubleClick={onRowDoubleClick ? () => onRowDoubleClick(row) : undefined}
      onContextMenu={onRowContextMenu ? (event) => { event.preventDefault(); onRowContextMenu(row, event); } : undefined}
      data-testid={rowTestId}
      data-row-id={rowId}
    >
      {/* Drag handle cell. `data-no-dismiss`: `cursor-grab` OVERRIDES the row's inherited
          `cursor-pointer`, so the row's own light-dismiss exemption does not reach this
          handle - and it lights up on hover, so a click that dismissed a task window instead
          of grabbing would be a promise the UI does not keep. Same shape as the swimlane
          column header's drag handle. */}
      <td className="px-1 py-2.5" style={GRIP_COLUMN_STYLE}>
        <Tooltip label={t`Drag to reorder`}>
          <div
            {...attributes}
            {...listeners}
            className="flex items-center justify-center text-fg-disabled hover:text-fg-muted cursor-grab active:cursor-grabbing"
            aria-label={t`Drag to reorder`}
            data-testid="row-drag-handle"
            data-no-dismiss
          >
            <GripVertical size={14} />
          </div>
        </Tooltip>
      </td>
      {columns.map((column, columnIndex) => (
        <td key={`${column.key}-${columnIndex}`} {...columnCellProps(column)}>
          {column.render(row)}
        </td>
      ))}
    </tr>
  );
}

export function DataTable<TRow, TKey extends string = string>({
  columns,
  columnGroups,
  data,
  rowKey,
  onRowClick,
  onRowDoubleClick,
  onRowContextMenu,
  defaultSortKey,
  defaultSortDirection = 'desc',
  emptyMessage: emptyMessageProp,
  rowTestId,
  virtualized = false,
  sortableEnabled = false,
  onSortChange,
  minTableWidth,
}: DataTableProps<TRow, TKey>) {
  const tableStyle = minTableWidth !== undefined ? { minWidth: minTableWidth } : undefined;
  const { t } = useLingui();
  const emptyMessage = emptyMessageProp ?? t`No data`;
  // Ordered sort levels: index 0 is the primary sort, later entries break
  // ties (added via Shift+Click).
  const [sorts, setSorts] = useState<Array<{ key: TKey; direction: 'asc' | 'desc' }>>(
    defaultSortKey ? [{ key: defaultSortKey, direction: defaultSortDirection }] : [],
  );
  const scrollContainerRef = useRef<HTMLDivElement>(null);

  const handleHeaderClick = (column: DataTableColumn<TRow, TKey>, shiftKey: boolean) => {
    if (!column.sortValue) return;
    const newSorts = computeNextSorts(sorts, column, shiftKey);
    setSorts(newSorts);
    onSortChange?.(newSorts[0]?.key);
  };

  const sortedData = useMemo(() => sortRows(data, sorts, columns), [data, sorts, columns]);

  const virtualizer = useVirtualizer({
    count: sortedData.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => ESTIMATED_ROW_HEIGHT,
    overscan: 10,
    enabled: virtualized,
  });

  // The optional band row. Rendered only when groups are supplied, so every
  // existing table is byte-identical.
  const groupRow = columnGroups ? (() => {
    const covered = columnGroups.reduce((total, group) => total + group.span, 0);
    if (covered !== columns.length) {
      throw new Error(
        `DataTable columnGroups cover ${covered} columns but there are ${columns.length}`,
      );
    }
    return (
      <tr className="bg-surface-raised">
        {sortableEnabled && <th style={GRIP_COLUMN_STYLE} />}
        {columnGroups.map((group, groupIndex) => (
          <th
            key={`${group.label}-${groupIndex}`}
            colSpan={group.span}
            className="px-3 pt-2 pb-1 text-left align-bottom"
          >
            {group.label && (
              <span className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-fg-faint">
                {group.icon}
                {group.label}
              </span>
            )}
          </th>
        ))}
      </tr>
    );
  })() : null;

  // Column widths for a GROUPED table. Under `table-fixed` the table's FIRST row
  // decides every column's width, and with bands that row is the band row,
  // whose colspan cells carry none: the table split evenly and each column's
  // `width` class on the label row below was silently ignored (the All columns
  // table rendered ten equal columns and clipped its longer values). A
  // <colgroup> is what fixed layout reads first. Emitted only alongside the
  // bands, so an ungrouped table stays byte-identical.
  const colGroup = columnGroups ? (
    <colgroup>
      {sortableEnabled && <col style={GRIP_COLUMN_STYLE} />}
      {columns.map((column, columnIndex) => (
        <col key={`${column.key}-${columnIndex}`} className={column.width} style={columnWidthStyle(column)} />
      ))}
    </colgroup>
  ) : null;

  const headerRow = (
    <tr className="border-b-2 border-edge bg-surface-raised">
      {/* Drag handle header cell (empty) */}
      {sortableEnabled && <th style={GRIP_COLUMN_STYLE} />}
      {columns.map((column, columnIndex) => {
        const isSortable = !!column.sortValue;
        const sortIndex = sorts.findIndex((level) => level.key === column.key);
        const headerTip = [
          column.headerTip,
          isSortable ? sortHint() : undefined,
        ].filter(Boolean).join('\n');
        return (
          // The tip goes on the cell itself: Tooltip adds no element, so the
          // header row keeps its table layout.
          <Tooltip key={`${column.key}-${columnIndex}`} label={headerTip}>
            <th
              className={`px-3 py-2 text-[11px] font-semibold uppercase tracking-wider text-fg-faint select-none transition-colors ${column.width || ''} ${column.align === 'right' ? 'text-right' : 'text-left'} ${isSortable ? 'cursor-pointer hover:text-fg-muted' : ''}`}
              style={columnWidthStyle(column)}
              onClick={isSortable ? (event) => handleHeaderClick(column, event.shiftKey) : undefined}
              data-column-key={column.key}
              aria-sort={sortStateOf(isSortable && sortIndex === 0 ? sorts[0].direction : null)}
            >
              {column.headerRender ? (
                column.headerRender(sortedData)
              ) : (
                // For right-aligned columns the sort indicator must sit to the
                // LEFT of the label, otherwise the label's right edge is offset
                // by the indicator slot's width and visibly drifts left of the
                // numeric values below it.
                <span className={`inline-flex items-center gap-1 ${column.align === 'right' ? 'flex-row-reverse' : ''}`}>
                  {column.label}
                  {isSortable && <SortIndicator sorts={sorts} sortIndex={sortIndex} />}
                </span>
              )}
            </th>
          </Tooltip>
        );
      })}
    </tr>
  );

  if (virtualized) {
    const virtualItems = virtualizer.getVirtualItems();

    return (
      <div ref={scrollContainerRef} className="flex-1 min-h-0 overflow-auto">
        <table className="w-full table-fixed text-sm" style={tableStyle}>
          {colGroup}
          <thead className="sticky top-0 z-10">
            {groupRow}
            {headerRow}
          </thead>
          <tbody>
            {sortedData.length === 0 ? (
              <tr>
                <td colSpan={columns.length + (sortableEnabled ? 1 : 0)} className="px-3 py-8 text-center text-fg-disabled text-sm">
                  {emptyMessage}
                </td>
              </tr>
            ) : (
              <>
                {virtualItems.length > 0 && virtualItems[0].start > 0 && (
                  <tr>
                    <td colSpan={columns.length + (sortableEnabled ? 1 : 0)} style={{ height: virtualItems[0].start, padding: 0 }} />
                  </tr>
                )}
                {virtualItems.map((virtualRow) => {
                  const row = sortedData[virtualRow.index];
                  const id = rowKey(row);

                  if (sortableEnabled) {
                    return (
                      <SortableRow
                        key={id}
                        row={row}
                        rowId={id}
                        columns={columns}
                        onRowClick={onRowClick}
                        onRowDoubleClick={onRowDoubleClick}
                        onRowContextMenu={onRowContextMenu}
                        rowTestId={rowTestId}
                      />
                    );
                  }

                  return (
                    <tr
                      key={id}
                      data-index={virtualRow.index}
                      ref={virtualizer.measureElement}
                      className={`border-b border-edge/30 transition-colors even:bg-surface/20 ${onRowClick || onRowDoubleClick ? 'hover:bg-surface-hover/30 cursor-pointer select-none' : ''}`}
                      onClick={onRowClick ? () => onRowClick(row) : undefined}
                      onDoubleClick={onRowDoubleClick ? () => onRowDoubleClick(row) : undefined}
                      onContextMenu={onRowContextMenu ? (event) => { event.preventDefault(); onRowContextMenu(row, event); } : undefined}
                      data-testid={rowTestId}
                      data-row-id={id}
                    >
                      {columns.map((column, columnIndex) => (
                        <td key={`${column.key}-${columnIndex}`} {...columnCellProps(column)}>
                          {column.render(row)}
                        </td>
                      ))}
                    </tr>
                  );
                })}
                {virtualItems.length > 0 && (
                  <tr>
                    <td
                      colSpan={columns.length + (sortableEnabled ? 1 : 0)}
                      style={{
                        height: virtualizer.getTotalSize() - (virtualItems[virtualItems.length - 1].end),
                        padding: 0,
                      }}
                    />
                  </tr>
                )}
              </>
            )}
          </tbody>
        </table>
      </div>
    );
  }

  // Non-virtualized (default) path
  return (
    <div className="flex-1 min-h-0 overflow-auto">
      <table className="w-full table-fixed text-sm" style={tableStyle}>
        {colGroup}
        <thead className="sticky top-0 z-10">
          {groupRow}
          {headerRow}
        </thead>
        <tbody>
          {sortedData.map((row) => {
            if (sortableEnabled) {
              const id = rowKey(row);
              return (
                <SortableRow
                  key={id}
                  row={row}
                  rowId={id}
                  columns={columns}
                  onRowClick={onRowClick}
                  onRowDoubleClick={onRowDoubleClick}
                  onRowContextMenu={onRowContextMenu}
                  rowTestId={rowTestId}
                />
              );
            }
            return (
              <tr
                key={rowKey(row)}
                className={`border-b border-edge/30 transition-colors even:bg-surface/20 ${onRowClick || onRowDoubleClick ? 'hover:bg-surface-hover/30 cursor-pointer select-none' : ''}`}
                onClick={onRowClick ? () => onRowClick(row) : undefined}
                onDoubleClick={onRowDoubleClick ? () => onRowDoubleClick(row) : undefined}
                onContextMenu={onRowContextMenu ? (event) => { event.preventDefault(); onRowContextMenu(row, event); } : undefined}
                data-testid={rowTestId}
                data-row-id={rowKey(row)}
              >
                {columns.map((column, columnIndex) => (
                  <td key={`${column.key}-${columnIndex}`} {...columnCellProps(column)}>
                    {column.render(row)}
                  </td>
                ))}
              </tr>
            );
          })}
          {sortedData.length === 0 && (
            <tr>
              <td colSpan={columns.length + (sortableEnabled ? 1 : 0)} className="px-3 py-8 text-center text-fg-disabled text-sm">
                {emptyMessage}
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
