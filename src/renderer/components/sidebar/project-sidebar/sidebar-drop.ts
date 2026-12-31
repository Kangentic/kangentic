import { arrayMove } from '@dnd-kit/sortable';
import { sidebarVisualOrder, type SidebarProjectGrouping } from './sidebar-project-order';

/**
 * Where a project dragged in the sidebar lands.
 *
 * Each group's rows, and the ungrouped rows, are their own container with their
 * own `SortableContext`. Inside its own container a drag is dnd-kit's: its
 * sortable parting is the preview, and the drop follows `arrayMove`'s rule.
 * Into another container, the slot comes from where the ghost is against the
 * hovered row (its upper or lower half), so the slot after a group's last row
 * can be reached from below. The preview there is a slot row inside the
 * targeted group; it never moves a row into another group.
 */

/** The container key of the projects in no group. Group containers are keyed by group id. */
export const UNGROUPED_CONTAINER = 'ungrouped';

/**
 * The droppable above the first group while no ungrouped row shows
 * (`UngroupedDropSpot`). As a drop's anchor it stands for the top of the
 * ungrouped rows.
 */
export const UNGROUPED_SPOT_ID = 'ungrouped-spot';

/** The prefix of a group header's droppable id (`groupHeaderId`). */
export const GROUP_HEADER_PREFIX = 'group:';

/** A group header's droppable id, which `GroupHeader` registers and `resolveSidebarDrop` parses. */
export function groupHeaderId(groupId: string): string {
  return `${GROUP_HEADER_PREFIX}${groupId}`;
}

/** The prefix of a group block's sortable id (`groupBlockId`). */
const GROUP_BLOCK_PREFIX = 'group-block:';

/**
 * The sortable id of a whole group, header and projects, which a drag of the
 * group moves. Its own id, because the header stays a droppable for projects.
 */
export function groupBlockId(groupId: string): string {
  return `${GROUP_BLOCK_PREFIX}${groupId}`;
}

/** The group a sortable id stands for, or null when it is not a group block's. */
export function groupIdOfBlock(sortableId: string): string | null {
  return sortableId.startsWith(GROUP_BLOCK_PREFIX) ? sortableId.slice(GROUP_BLOCK_PREFIX.length) : null;
}

/**
 * The block whose place a dragged group takes: one place down for each other
 * group whose middle its header has passed. Never the nearest middle: a tall
 * open group's own middle is far below its header, so a small group above it
 * would give way as soon as the header was picked up.
 */
export function groupBlockAt<Block extends VerticalSpan & { id: string }>(
  headerCenterY: number,
  activeId: string,
  blocks: readonly Block[],
): Block | null {
  const inOrder = [...blocks].sort((first, second) => first.top - second.top);
  const passed = inOrder.filter((block) => block.id !== activeId && block.top + block.height / 2 < headerCenterY);
  return inOrder[passed.length] ?? null;
}

/** The groups in the order a drop leaves them, or null when it moves nothing. */
export function groupOrderAfterDrop(groupIds: readonly string[], activeId: string, overId: string): string[] | null {
  const fromIndex = groupIds.findIndex((groupId) => groupBlockId(groupId) === activeId);
  const toIndex = groupIds.findIndex((groupId) => groupBlockId(groupId) === overId);
  if (fromIndex === -1 || toIndex === -1 || fromIndex === toIndex) return null;
  return arrayMove([...groupIds], fromIndex, toIndex);
}

export interface SidebarContainers {
  /** Containers in sidebar order: the ungrouped rows, then every group by position. */
  containerOrder: string[];
  /** Each container's projects top to bottom, a collapsed group's included. */
  idsByContainer: Map<string, string[]>;
  /** The container each project is drawn in. A project the sidebar does not draw is absent. */
  containerByProjectId: Map<string, string>;
}

/**
 * The containers as the sidebar draws them. Membership comes from the grouping,
 * never from `project.group_id`: with no groups at all, a project whose
 * `group_id` names a deleted group is drawn ungrouped, and a drop beside it must
 * not put the dragged project in that group.
 */
export function sidebarContainers(grouping: SidebarProjectGrouping): SidebarContainers {
  const containerOrder: string[] = [];
  const idsByContainer = new Map<string, string[]>();
  const containerByProjectId = new Map<string, string>();
  const addContainer = (key: string, projectIds: string[]) => {
    containerOrder.push(key);
    idsByContainer.set(key, projectIds);
    for (const projectId of projectIds) containerByProjectId.set(projectId, key);
  };
  addContainer(UNGROUPED_CONTAINER, grouping.ungroupedProjects.map((project) => project.id));
  for (const group of grouping.sortedGroups) {
    addContainer(group.id, (grouping.groupedProjectsMap.get(group.id) ?? []).map((project) => project.id));
  }
  return { containerOrder, idsByContainer, containerByProjectId };
}

/** The group a container stands for: null for the ungrouped rows. */
export function containerGroupId(container: string): string | null {
  return container === UNGROUPED_CONTAINER ? null : container;
}

export interface SidebarDropTarget {
  container: string;
  /** The row the project lands beside, `UNGROUPED_SPOT_ID`, or null for the top of the group (a header drop). */
  anchorId: string | null;
  side: 'before' | 'after';
}

/** A drop beside a row or on the ungrouped spot, the only kinds of target the slot row opens for. */
export type SidebarRowDropTarget = SidebarDropTarget & { anchorId: string };

export function sameDropTarget(first: SidebarDropTarget | null, second: SidebarDropTarget | null): boolean {
  if (first === null || second === null) return first === second;
  return first.container === second.container && first.anchorId === second.anchorId && first.side === second.side;
}

/** A drop beside a row of another container: the case that shows the slot row. */
export function isCrossContainerTarget(
  target: SidebarDropTarget | null,
  activeId: string,
  containers: SidebarContainers,
): boolean {
  if (!target || target.anchorId === null) return false;
  return containers.containerByProjectId.get(activeId) !== target.container;
}

/** A droppable's static top and height, as dnd-kit measured it. */
export interface VerticalSpan {
  top: number;
  height: number;
}

/**
 * The drop target for the droppable the ghost is over. `ghostCenterY` is in the
 * static coordinates of `overRect` (see `toStaticY`). Null when the drop would
 * move nothing or `overId` is not a sidebar droppable.
 */
export function resolveSidebarDrop(input: {
  activeId: string;
  overId: string;
  ghostCenterY: number | null;
  overRect: VerticalSpan | null;
  containers: SidebarContainers;
}): SidebarDropTarget | null {
  const { activeId, overId, ghostCenterY, overRect, containers } = input;
  if (overId.startsWith(GROUP_HEADER_PREFIX)) {
    const container = overId.slice(GROUP_HEADER_PREFIX.length);
    if (!containers.idsByContainer.has(container)) return null;
    return { container, anchorId: null, side: 'before' };
  }
  if (overId === UNGROUPED_SPOT_ID) return { container: UNGROUPED_CONTAINER, anchorId: overId, side: 'after' };
  if (overId === activeId) return null;
  const overContainer = containers.containerByProjectId.get(overId);
  const activeContainer = containers.containerByProjectId.get(activeId);
  if (overContainer === undefined || activeContainer === undefined) return null;

  if (overContainer === activeContainer) {
    // dnd-kit's sortable preview is arrayMove's: dragged down, the row lands
    // after the one it is over; dragged up, before it.
    const order = containers.idsByContainer.get(overContainer) ?? [];
    const side = order.indexOf(activeId) < order.indexOf(overId) ? 'after' : 'before';
    return { container: overContainer, anchorId: overId, side };
  }

  if (ghostCenterY === null || overRect === null) {
    return { container: overContainer, anchorId: overId, side: 'before' };
  }
  const side = ghostCenterY > overRect.top + overRect.height / 2 ? 'after' : 'before';
  return { container: overContainer, anchorId: overId, side };
}

/**
 * The span a point is in, or the nearest edge's when it is in the space between
 * two. Never the nearest middle: a project showing its boards is several rows
 * tall, so a point just inside it is nearer the middle of the header above. The
 * slot row opened there, moved the point's static position, handed the drop to
 * that header, closed, and opened again without end.
 */
export function spanAt<Span extends VerticalSpan>(centerY: number, spans: readonly Span[]): Span | null {
  let nearest: Span | null = null;
  let nearestDistance = Infinity;
  for (const span of spans) {
    const bottom = span.top + span.height;
    const distance = centerY < span.top ? span.top - centerY : Math.max(0, centerY - bottom);
    // A point on the edge two spans share is in the lower one, as `toStaticY` has it.
    if (distance < nearestDistance || (distance === 0 && centerY === span.top)) {
      nearest = span;
      nearestDistance = distance;
    }
  }
  return nearest;
}

/** The slot row while it shows: where it opens in static coordinates, and its height. */
export interface OpenDropSlot {
  top: number;
  height: number;
}

/** Where the slot row opens for a drop beside `anchorRect`. */
export function openSlotFor(target: SidebarDropTarget, anchorRect: VerticalSpan, height: number): OpenDropSlot {
  const top = target.side === 'after' ? anchorRect.top + anchorRect.height : anchorRect.top;
  return { top, height };
}

/** An open slot row, kept as the drop it shows rather than as a position. */
export interface OpenSlotAnchor {
  target: SidebarRowDropTarget;
  heightPx: number;
  /** The anchor's rect when the slot opened, used only when no rect map is at hand. */
  anchorRect: VerticalSpan;
}

/**
 * Where the open slot is now. dnd-kit's droppable rects read their edges
 * through getters that follow the scroll of the list since they were measured,
 * so the slot is placed from the anchor's rect in the current map each time. A
 * top kept from when the slot opened would drift as soon as the list scrolls,
 * and the drop would slide off the slot onto the next group's header.
 */
export function currentOpenSlot(
  anchor: OpenSlotAnchor | null,
  droppableRects: ReadonlyMap<string | number, VerticalSpan> | null,
): OpenDropSlot | null {
  if (!anchor) return null;
  const anchorRect = droppableRects?.get(anchor.target.anchorId) ?? anchor.anchorRect;
  return openSlotFor(anchor.target, anchorRect, anchor.heightPx);
}

/**
 * A group header that took the drop from a closing slot. The slot sat just
 * above it, so closing the slot moves the header up by the slot's height, past
 * the pointer that was aiming at it. The header keeps the drop while the
 * pointer stays in the band it covered: its rect now, stretched down by the
 * slot's height.
 */
export interface HeaderHold {
  headerId: string;
  extendPx: number;
}

/** Whether `centerY` is still in a held header's band. */
export function isInHeaderHold(centerY: number, headerRect: VerticalSpan, hold: HeaderHold): boolean {
  return centerY >= headerRect.top && centerY < headerRect.top + headerRect.height + hold.extendPx;
}

/**
 * Map a point on screen to the static coordinates dnd-kit measured the rows in.
 *
 * The slot row is layout, so everything under it is drawn one slot lower than
 * its measured rect, and the space the slot takes is the measured rect of what
 * used to be under it (the next group's header, when the slot closes a group).
 * Testing hits on screen coordinates would make the slot hand the drop to that
 * header, close, and bring the header back under the cursor. A point above the
 * slot is unchanged, a point below it moves up by its height, and a point on it
 * is `'in-slot'`, where the drop stays where the slot is.
 */
export function toStaticY(visualY: number, slot: OpenDropSlot | null): number | 'in-slot' {
  if (!slot || visualY < slot.top) return visualY;
  if (visualY < slot.top + slot.height) return 'in-slot';
  return visualY - slot.height;
}

/**
 * The full project order after the drop, for `reorderProjects`: the sidebar's
 * visual order (collapsed groups and filtered-out projects included) with the
 * dragged project taken out and put back at the target. Null when the target
 * names a row the order does not hold.
 */
export function applySidebarDrop(
  grouping: SidebarProjectGrouping,
  containers: SidebarContainers,
  activeId: string,
  target: SidebarDropTarget,
): string[] | null {
  const remaining = sidebarVisualOrder(grouping)
    .map((project) => project.id)
    .filter((projectId) => projectId !== activeId);

  let insertAt: number;
  if (target.anchorId !== null && target.anchorId !== UNGROUPED_SPOT_ID) {
    const anchorIndex = remaining.indexOf(target.anchorId);
    if (anchorIndex === -1) return null;
    insertAt = target.side === 'after' ? anchorIndex + 1 : anchorIndex;
  } else {
    const firstInContainer = (containers.idsByContainer.get(target.container) ?? [])
      .find((projectId) => projectId !== activeId);
    if (firstInContainer !== undefined) {
      insertAt = remaining.indexOf(firstInContainer);
    } else {
      // An empty container: where its projects would start, after every earlier
      // container's projects.
      const targetPosition = containers.containerOrder.indexOf(target.container);
      if (targetPosition === -1) return null;
      insertAt = remaining.filter((projectId) => {
        const container = containers.containerByProjectId.get(projectId);
        return container !== undefined && containers.containerOrder.indexOf(container) < targetPosition;
      }).length;
    }
  }

  return [...remaining.slice(0, insertAt), activeId, ...remaining.slice(insertAt)];
}

/** What a drop writes: the full order, and the project's new group when it changed. */
export interface SidebarDropWrites {
  /** The group to move the project to (null for the ungrouped rows), or null when it stays put. */
  groupChange: { groupId: string | null } | null;
  order: string[];
}

/**
 * The writes a drop makes. Null when it would change neither the project's
 * group nor the order, so a drop that moves nothing writes nothing.
 */
export function sidebarDropWrites(
  grouping: SidebarProjectGrouping,
  containers: SidebarContainers,
  activeId: string,
  target: SidebarDropTarget,
): SidebarDropWrites | null {
  const order = applySidebarDrop(grouping, containers, activeId, target);
  if (!order) return null;
  const groupChanged = containers.containerByProjectId.get(activeId) !== target.container;
  const currentOrder = sidebarVisualOrder(grouping).map((project) => project.id);
  const orderChanged = order.some((projectId, index) => projectId !== currentOrder[index]);
  if (!groupChanged && !orderChanged) return null;
  return {
    groupChange: groupChanged ? { groupId: containerGroupId(target.container) } : null,
    order,
  };
}
