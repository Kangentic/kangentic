import { useState, useCallback, useMemo, useRef } from 'react';
import {
  closestCenter,
  PointerSensor,
  useSensor,
  useSensors,
  type Active,
  type ClientRect,
  type Collision,
  type DragEndEvent,
  type DragMoveEvent,
  type DragStartEvent,
  type CollisionDetection,
  type DroppableContainer,
  type UniqueIdentifier,
} from '@dnd-kit/core';
import { POINTER_SENSOR_OPTIONS } from '../../../utils/dnd-sensor-options';
import type { Project, ProjectGroup } from '../../../../shared/types';
import type { SidebarRowDragData } from './sidebar-row';
import { groupSidebarProjects } from './sidebar-project-order';
import {
  UNGROUPED_CONTAINER,
  UNGROUPED_SPOT_ID,
  currentOpenSlot,
  groupBlockAt,
  groupHeaderId,
  groupIdOfBlock,
  groupOrderAfterDrop,
  isCrossContainerTarget,
  isInHeaderHold,
  resolveSidebarDrop,
  sameDropTarget,
  sidebarContainers,
  sidebarDropWrites,
  spanAt,
  toStaticY,
  type HeaderHold,
  type OpenSlotAnchor,
  type SidebarDropTarget,
} from './sidebar-drop';

/** The slot row a drag into another group shows, beside the row it lands next to. */
export interface SidebarDropPreview {
  container: string;
  anchorId: string;
  side: 'before' | 'after';
  projectId: string;
  heightPx: number;
}

/** A collision result that hands the drop to one droppable outright. */
function pinnedCollision(droppable: DroppableContainer): Collision[] {
  return [{ id: droppable.id, data: { droppableContainer: droppable, value: 0 } }];
}

/**
 * The height of the dragged project's own row, or the dragged group's header.
 * The sortable block also holds the boards or projects under it, and the ghost
 * is one row tall, so a drag is where that row's middle is, not where the
 * block's is.
 */
function draggedRowHeight(active: Active): number {
  const { rowHeight } = (active.data.current ?? {}) as Partial<SidebarRowDragData>;
  return rowHeight?.() ?? active.rect.current.initial?.height ?? 0;
}

export function useSidebarDragDrop(
  projects: Project[],
  groups: ProjectGroup[],
  reorderProjects: (ids: string[]) => void,
  setProjectGroup: (projectId: string, groupId: string | null) => void,
  reorderGroups: (ids: string[]) => void,
) {
  const [activeId, setActiveId] = useState<string | null>(null);
  const [dropPreview, setDropPreview] = useState<SidebarDropPreview | null>(null);
  // The drag's current target and open slot. Refs, because collision detection
  // reads them on every pointer move outside React's render.
  const dropTargetRef = useRef<SidebarDropTarget | null>(null);
  // The open slot, kept as its anchor rather than a position (`currentOpenSlot`
  // in sidebar-drop.ts says why).
  const openSlotRef = useRef<OpenSlotAnchor | null>(null);
  // The rect map of the latest collision pass, which runs before each move
  // event, so the slot is read from the same rects the collision used.
  const droppableRectsRef = useRef<Map<UniqueIdentifier, ClientRect> | null>(null);
  // A header that took the drop from a closing slot (`HeaderHold` says why).
  const headerHoldRef = useRef<HeaderHold | null>(null);

  /** Where the open slot is now, from its anchor's live rect. */
  const openSlotNow = useCallback(
    () => currentOpenSlot(openSlotRef.current, droppableRectsRef.current),
    [],
  );

  const sensors = useSensors(
    useSensor(PointerSensor, POINTER_SENSOR_OPTIONS),
  );

  // Build sorted groups and project maps. Shared with the project cycle keys,
  // which walk the same order.
  const grouping = useMemo(() => groupSidebarProjects(projects, groups), [projects, groups]);
  const { sortedGroups, ungroupedProjects, groupedProjectsMap } = grouping;
  const containers = useMemo(() => sidebarContainers(grouping), [grouping]);

  // A dragged group only ever takes another group's place (`groupBlockAt`).
  // For a dragged project, collision detection over static rects, in three steps:
  // - While the slot row shows, a point on screen is mapped to the coordinates
  //   dnd-kit measured the rows in (`toStaticY` says why). On the slot itself,
  //   the drop stays beside its anchor row.
  // - A header that took the drop from a closing slot keeps it while the
  //   pointer stays in its held band.
  // - Then the droppable the point is in takes the drop (`spanAt`). The dragged
  //   project's own group header is skipped, so a reorder within the group
  //   targets sibling rows instead of the header. Among those siblings the
  //   nearest middle wins, so a row parts once it is half passed.
  const activeContainer = activeId ? containers.containerByProjectId.get(activeId) : undefined;
  const collisionDetection: CollisionDetection = useMemo(() => {
    const ownGroupHeaderId = activeContainer && activeContainer !== UNGROUPED_CONTAINER
      ? groupHeaderId(activeContainer)
      : null;
    return (args) => {
      droppableRectsRef.current = args.droppableRects;
      const rowHeight = draggedRowHeight(args.active);
      const centerY = args.collisionRect.top + rowHeight / 2;
      if (groupIdOfBlock(String(args.active.id)) !== null) {
        const blocks = args.droppableContainers.flatMap((droppable) => {
          const id = String(droppable.id);
          const rect = args.droppableRects.get(droppable.id);
          return rect && groupIdOfBlock(id) !== null ? [{ droppable, id, top: rect.top, height: rect.height }] : [];
        });
        const block = groupBlockAt(centerY, String(args.active.id), blocks);
        return block ? pinnedCollision(block.droppable) : [];
      }
      let staticY = centerY;
      const openSlotAnchor = openSlotRef.current;
      const openSlot = openSlotNow();
      if (openSlot && openSlotAnchor) {
        const staticCenterY = toStaticY(centerY, openSlot);
        if (staticCenterY === 'in-slot') {
          const anchor = args.droppableContainers.find((container) => container.id === openSlotAnchor.target.anchorId);
          if (anchor) return pinnedCollision(anchor);
        } else {
          staticY = staticCenterY;
        }
      }
      // Only reached with no slot open, so `centerY` is still the unshifted one.
      const hold = headerHoldRef.current;
      if (!openSlot && hold) {
        const headerRect = args.droppableRects.get(hold.headerId);
        const header = args.droppableContainers.find((container) => container.id === hold.headerId);
        if (headerRect && header && isInHeaderHold(centerY, headerRect, hold)) return pinnedCollision(header);
        headerHoldRef.current = null;
      }
      // With no ungrouped row showing, the upper half of the first header and
      // everything above it takes the project out of its group.
      const spot = args.droppableContainers.find((container) => container.id === UNGROUPED_SPOT_ID);
      const spotRect = spot && args.droppableRects.get(spot.id);
      if (spot && spotRect && staticY < spotRect.top + rowHeight / 2) return pinnedCollision(spot);
      const spans = args.droppableContainers.flatMap((droppable) => {
        const rect = args.droppableRects.get(droppable.id);
        // A group's block lies under its header and rows, so it would take every hit.
        return rect && droppable.id !== UNGROUPED_SPOT_ID && String(droppable.id) !== ownGroupHeaderId && groupIdOfBlock(String(droppable.id)) === null
          ? [{ droppable, top: rect.top, height: rect.height }]
          : [];
      });
      const hit = spanAt(staticY, spans)?.droppable;
      if (!hit) return [];
      const isSibling = (droppable: DroppableContainer) => (
        activeContainer !== undefined && containers.containerByProjectId.get(String(droppable.id)) === activeContainer
      );
      if (hit.id === args.active.id || !isSibling(hit)) return pinnedCollision(hit);
      const rowRect: ClientRect = {
        ...args.collisionRect,
        top: staticY - rowHeight / 2,
        bottom: staticY + rowHeight / 2,
        height: rowHeight,
      };
      return closestCenter({ ...args, collisionRect: rowRect, droppableContainers: args.droppableContainers.filter(isSibling) });
    };
  }, [activeContainer, containers, openSlotNow]);

  /** Forget the drag's target, slot, rects and hold, and close the slot row. */
  const resetDropState = useCallback(() => {
    dropTargetRef.current = null;
    openSlotRef.current = null;
    droppableRectsRef.current = null;
    headerHoldRef.current = null;
    setDropPreview(null);
  }, []);

  const clearDrag = useCallback(() => {
    resetDropState();
    setActiveId(null);
  }, [resetDropState]);

  /**
   * Resolve the drop target for this point of the drag and, when it changed,
   * open, move or close the slot row. The preview and the drop both come from
   * here, so the project lands where the slot showed.
   */
  const updateDropTarget = useCallback((event: Pick<DragMoveEvent, 'active' | 'over'>): SidebarDropTarget | null => {
    const { active, over } = event;
    const draggedId = String(active.id);
    let target: SidebarDropTarget | null = null;
    if (over) {
      const ghost = active.rect.current.translated;
      let ghostCenterY: number | null = null;
      if (ghost) {
        const staticCenterY = toStaticY(ghost.top + draggedRowHeight(active) / 2, openSlotNow());
        // On the slot row: the drop stays where the slot is.
        if (staticCenterY === 'in-slot') return dropTargetRef.current;
        ghostCenterY = staticCenterY;
      }
      target = resolveSidebarDrop({
        activeId: draggedId,
        overId: String(over.id),
        ghostCenterY,
        overRect: over.rect,
        containers,
      });
    }

    if (sameDropTarget(target, dropTargetRef.current)) return target;
    dropTargetRef.current = target;
    const closingSlot = openSlotRef.current;
    const anchorId = target?.anchorId ?? null;
    headerHoldRef.current = target && anchorId === null && closingSlot
      ? { headerId: groupHeaderId(target.container), extendPx: closingSlot.heightPx }
      : null;
    if (target && anchorId !== null && over && isCrossContainerTarget(target, draggedId, containers)) {
      // The slot row takes the dragged project's own row height, without the
      // boards under it, and the static map moves everything below by the same.
      const heightPx = draggedRowHeight(active);
      openSlotRef.current = { target: { ...target, anchorId }, heightPx, anchorRect: over.rect };
      setDropPreview({
        container: target.container,
        anchorId,
        side: target.side,
        projectId: draggedId,
        heightPx,
      });
    } else {
      openSlotRef.current = null;
      setDropPreview(null);
    }
    return target;
  }, [containers, openSlotNow]);

  const handleDragStart = useCallback((event: DragStartEvent) => {
    resetDropState();
    setActiveId(String(event.active.id));
  }, [resetDropState]);

  const handleDragMove = useCallback((event: DragMoveEvent) => {
    if (groupIdOfBlock(String(event.active.id)) === null) updateDropTarget(event);
  }, [updateDropTarget]);

  // The drop writes what `sidebarDropWrites` says: the full visual order,
  // collapsed groups' projects included, and the group only when it changed.
  const handleDragEnd = useCallback((event: DragEndEvent) => {
    const draggedId = String(event.active.id);
    if (groupIdOfBlock(draggedId) !== null) {
      clearDrag();
      // Every group's id, the ones a search hides included.
      const order = event.over
        ? groupOrderAfterDrop(sortedGroups.map((group) => group.id), draggedId, String(event.over.id))
        : null;
      if (order) reorderGroups(order);
      return;
    }
    const target = updateDropTarget(event);
    clearDrag();
    if (!target) return;

    const writes = sidebarDropWrites(grouping, containers, draggedId, target);
    if (!writes) return;
    if (writes.groupChange) setProjectGroup(draggedId, writes.groupChange.groupId);
    reorderProjects(writes.order);
  }, [grouping, containers, sortedGroups, updateDropTarget, clearDrag, reorderProjects, setProjectGroup, reorderGroups]);

  return {
    sensors,
    collisionDetection,
    grouping,
    sortedGroups,
    groupedProjectsMap,
    ungroupedProjects,
    activeId,
    dropPreview,
    handleDragStart,
    handleDragMove,
    handleDragEnd,
    handleDragCancel: clearDrag,
  };
}
