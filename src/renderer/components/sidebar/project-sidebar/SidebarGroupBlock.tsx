import React, { useCallback, useMemo, useRef } from 'react';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { SORTABLE_ATTRIBUTES } from '../../../utils/dnd-accessibility';
import { GroupHeader, type GroupHeaderProps } from './GroupHeader';
import type { SidebarRowDragData } from './sidebar-row';
import { groupBlockId } from './sidebar-drop';

interface SidebarGroupBlockProps extends Omit<GroupHeaderProps, 'dragHandle'> {
  /** The rows of the group's projects, or nothing while it is folded or empty. */
  children: React.ReactNode;
}

/**
 * A group's header with its projects under it. The two are one sortable block,
 * so a drag of the group moves its projects with it, while only the header
 * starts that drag. The header stays a droppable of its own for a dragged
 * project. Pointer only, like the project rows: the group's menu has Move up
 * and Move down.
 */
export function SidebarGroupBlock({ children, ...headerProps }: SidebarGroupBlockProps) {
  const headerRef = useRef<HTMLDivElement | null>(null);
  const dragData = useMemo<SidebarRowDragData>(() => ({ rowHeight: () => headerRef.current?.offsetHeight }), []);
  const { listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({
    id: groupBlockId(headerProps.group.id),
    attributes: SORTABLE_ATTRIBUTES,
    data: dragData,
    // A press in the rename input selects its text.
    disabled: { draggable: headerProps.isRenaming },
  });
  const setHeaderRef = useCallback((element: HTMLDivElement | null) => {
    headerRef.current = element;
    setActivatorNodeRef(element);
  }, [setActivatorNodeRef]);

  return (
    <div
      ref={setNodeRef}
      data-testid={`group-block-${headerProps.group.id}`}
      className="sidebar-group-block"
      style={{
        transform: CSS.Transform.toString(transform),
        transition: transition || undefined,
        opacity: isDragging ? 0.4 : 1,
      }}
    >
      <GroupHeader {...headerProps} dragHandle={{ ref: setHeaderRef, listeners }} />
      {children}
    </div>
  );
}
