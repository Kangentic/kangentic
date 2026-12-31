/**
 * Where a project dragged in the sidebar lands: `sidebar-drop.ts`, which the
 * drag hook uses for both the slot row it shows and the drop it makes. The
 * reported bug was that the slot after a group's last project could not be
 * reached from below; these cases own that logic. `tests/ui/project-groups.spec.ts`
 * proves the wiring with real drags.
 *
 * Tier: Unit (vitest, no browser, no Electron).
 */
import { describe, it, expect } from 'vitest';
import type { Project, ProjectGroup } from '../../src/shared/types';
import { groupSidebarProjects } from '../../src/renderer/components/sidebar/project-sidebar/sidebar-project-order';
import {
  UNGROUPED_CONTAINER,
  UNGROUPED_SPOT_ID,
  applySidebarDrop,
  containerGroupId,
  currentOpenSlot,
  groupBlockAt,
  groupBlockId,
  groupHeaderId,
  groupOrderAfterDrop,
  isCrossContainerTarget,
  isInHeaderHold,
  openSlotFor,
  resolveSidebarDrop,
  sidebarContainers,
  sidebarDropWrites,
  spanAt,
  toStaticY,
  type SidebarDropTarget,
} from '../../src/renderer/components/sidebar/project-sidebar/sidebar-drop';

function makeProject(id: string, groupId: string | null, position: number): Project {
  return {
    id,
    name: id,
    path: `/mock/${id}`,
    github_url: null,
    default_agent: 'claude',
    default_model: null,
    default_effort: null,
    group_id: groupId,
    position,
    last_opened: '2026-12-07T00:00:00.000Z',
    created_at: '2026-12-07T00:00:00.000Z',
  };
}

function makeGroup(id: string, position: number, isCollapsed = false): ProjectGroup {
  return { id, name: id, position, is_collapsed: isCollapsed };
}

/** Ungrouped u1, u2, then group A (a1, a2) and group B (b1, b2). */
function seed(options: { collapseB?: boolean; emptyGroup?: boolean } = {}) {
  const groups = [makeGroup('A', 0), makeGroup('B', 1, options.collapseB ?? false)];
  if (options.emptyGroup) groups.push(makeGroup('E', 2));
  const projects = [
    makeProject('a1', 'A', 0),
    makeProject('a2', 'A', 1),
    makeProject('b1', 'B', 2),
    makeProject('b2', 'B', 3),
    makeProject('u1', null, 4),
    makeProject('u2', null, 5),
  ];
  const grouping = groupSidebarProjects(projects, groups);
  return { grouping, containers: sidebarContainers(grouping) };
}

/** A 40px row whose top is `top`. */
const row = (top: number) => ({ top, height: 40 });

describe('groupBlockAt', () => {
  // A folded group, a tall open one, another folded one, under two ungrouped rows.
  const blocks = [
    { id: 'low', top: 480, height: 40 },
    { id: 'high', top: 80, height: 40 },
    { id: 'tall', top: 120, height: 360 },
  ];

  it('leaves a tall group where it is when its header is picked up, though the group above is nearer', () => {
    expect(groupBlockAt(140, 'tall', blocks)?.id).toBe('tall');
  });

  it('takes a place once the header passes the middle of the group there', () => {
    expect(groupBlockAt(99, 'tall', blocks)?.id).toBe('high');
    expect(groupBlockAt(290, 'high', blocks)?.id).toBe('high');
    expect(groupBlockAt(310, 'high', blocks)?.id).toBe('tall');
    // Low in the tall group the header is nearer the group after it, and has not passed it.
    expect(groupBlockAt(470, 'high', blocks)?.id).toBe('tall');
    expect(groupBlockAt(501, 'high', blocks)?.id).toBe('low');
  });

  it('stays in the list above the first group and below the last', () => {
    expect(groupBlockAt(0, 'low', blocks)?.id).toBe('high');
    expect(groupBlockAt(2000, 'high', blocks)?.id).toBe('low');
  });
});

describe('groupOrderAfterDrop', () => {
  it('keeps every group, the ones between and around the two included', () => {
    expect(groupOrderAfterDrop(['A', 'B', 'C', 'D'], groupBlockId('A'), groupBlockId('C'))).toEqual(['B', 'C', 'A', 'D']);
    expect(groupOrderAfterDrop(['A', 'B', 'C', 'D'], groupBlockId('D'), groupBlockId('B'))).toEqual(['A', 'D', 'B', 'C']);
  });

  it('writes nothing on its own place or on a group that is gone', () => {
    expect(groupOrderAfterDrop(['A', 'B'], groupBlockId('A'), groupBlockId('A'))).toBeNull();
    expect(groupOrderAfterDrop(['A', 'B'], groupBlockId('A'), groupBlockId('gone'))).toBeNull();
  });
});

describe('the spot above the first group', () => {
  const dropOnSpot = (projects: Project[]) => {
    const grouping = groupSidebarProjects(projects, [makeGroup('A', 0), makeGroup('B', 1)]);
    const containers = sidebarContainers(grouping);
    const target = resolveSidebarDrop({ activeId: 'b1', overId: UNGROUPED_SPOT_ID, ghostCenterY: 0, overRect: { top: 0, height: 0 }, containers });
    if (!target) throw new Error('The spot took no drop');
    expect(isCrossContainerTarget(target, 'b1', containers)).toBe(true);
    return sidebarDropWrites(grouping, containers, 'b1', target);
  };

  it('takes a project out of its group when every project is in one', () => {
    expect(dropOnSpot([makeProject('a1', 'A', 0), makeProject('b1', 'B', 1), makeProject('b2', 'B', 2)]))
      .toEqual({ groupChange: { groupId: null }, order: ['b1', 'a1', 'b2'] });
  });

  it('lands above the ungrouped projects a search hides', () => {
    expect(dropOnSpot([makeProject('u1', null, 0), makeProject('a1', 'A', 1), makeProject('b1', 'B', 2)]))
      .toEqual({ groupChange: { groupId: null }, order: ['b1', 'u1', 'a1'] });
  });
});

describe('sidebarContainers', () => {
  it('lists the ungrouped rows, then each group by id, a collapsed group included', () => {
    const { containers } = seed({ collapseB: true });
    expect(containers.containerOrder).toEqual([UNGROUPED_CONTAINER, 'A', 'B']);
    expect(containers.idsByContainer.get('B')).toEqual(['b1', 'b2']);
    expect(containers.containerByProjectId.get('u1')).toBe(UNGROUPED_CONTAINER);
  });

  it('puts a project whose group was deleted in the ungrouped rows when no group is left', () => {
    // With no groups the sidebar draws every project ungrouped. A drop beside
    // that row must not hand the dragged project the deleted group's id.
    const grouping = groupSidebarProjects([makeProject('stale', 'gone', 0), makeProject('plain', null, 1)], []);
    const containers = sidebarContainers(grouping);
    expect(containers.containerByProjectId.get('stale')).toBe(UNGROUPED_CONTAINER);
    const target = resolveSidebarDrop({
      activeId: 'plain', overId: 'stale', ghostCenterY: 0, overRect: row(0), containers,
    });
    expect(target?.container).toBe(UNGROUPED_CONTAINER);
    expect(isCrossContainerTarget(target, 'plain', containers)).toBe(false);
  });

  it('names no group for the ungrouped container', () => {
    expect(containerGroupId(UNGROUPED_CONTAINER)).toBeNull();
    expect(containerGroupId('A')).toBe('A');
  });
});

describe('resolveSidebarDrop', () => {
  const { containers } = seed();

  it('a group header is the top of that group', () => {
    expect(resolveSidebarDrop({
      activeId: 'u1', overId: 'group:B', ghostCenterY: 500, overRect: row(480), containers,
    })).toEqual({ container: 'B', anchorId: null, side: 'before' });
  });

  it('within a group, follows dnd-kit: after the row when dragged down, before it when dragged up', () => {
    expect(resolveSidebarDrop({
      activeId: 'a1', overId: 'a2', ghostCenterY: 0, overRect: row(40), containers,
    })).toEqual({ container: 'A', anchorId: 'a2', side: 'after' });
    expect(resolveSidebarDrop({
      activeId: 'a2', overId: 'a1', ghostCenterY: 999, overRect: row(0), containers,
    })).toEqual({ container: 'A', anchorId: 'a1', side: 'before' });
  });

  it('from another group, the lower half of the last row is the slot after it', () => {
    // a2 spans 40..80. Dragged up from B, the ghost's center at 70 is below a2's
    // center, so the project lands last in A: the case arrayMove could not reach.
    expect(resolveSidebarDrop({
      activeId: 'b1', overId: 'a2', ghostCenterY: 70, overRect: row(40), containers,
    })).toEqual({ container: 'A', anchorId: 'a2', side: 'after' });
  });

  it('from another group, the upper half of a row is the slot before it', () => {
    expect(resolveSidebarDrop({
      activeId: 'u1', overId: 'a2', ghostCenterY: 50, overRect: row(40), containers,
    })).toEqual({ container: 'A', anchorId: 'a2', side: 'before' });
  });

  it('dropping on itself moves nothing', () => {
    expect(resolveSidebarDrop({
      activeId: 'a1', overId: 'a1', ghostCenterY: 0, overRect: row(0), containers,
    })).toBeNull();
  });

  it('from another group, with no ghost position or no row rect, falls back to before the row', () => {
    // Even a point that would read as the lower half cannot be used without both.
    expect(resolveSidebarDrop({
      activeId: 'b1', overId: 'a2', ghostCenterY: null, overRect: row(40), containers,
    })).toEqual({ container: 'A', anchorId: 'a2', side: 'before' });
    expect(resolveSidebarDrop({
      activeId: 'b1', overId: 'a2', ghostCenterY: 999, overRect: null, containers,
    })).toEqual({ container: 'A', anchorId: 'a2', side: 'before' });
  });

  it('parses the id groupHeaderId builds as the top of that group', () => {
    expect(groupHeaderId('B')).toBe('group:B');
    expect(resolveSidebarDrop({
      activeId: 'u1', overId: groupHeaderId('B'), ghostCenterY: 0, overRect: row(0), containers,
    })).toEqual({ container: 'B', anchorId: null, side: 'before' });
  });

  it('ignores a header id for a group the sidebar does not hold', () => {
    expect(resolveSidebarDrop({
      activeId: 'u1', overId: groupHeaderId('missing'), ghostCenterY: 0, overRect: row(0), containers,
    })).toBeNull();
  });
});

describe('isCrossContainerTarget', () => {
  const { containers } = seed();

  it('is true for a row in another container', () => {
    expect(isCrossContainerTarget({ container: 'A', anchorId: 'a2', side: 'after' }, 'b1', containers)).toBe(true);
    expect(isCrossContainerTarget({ container: 'B', anchorId: 'b1', side: 'before' }, 'u1', containers)).toBe(true);
  });

  it('is false for a row in the dragged project\'s own container', () => {
    expect(isCrossContainerTarget({ container: 'A', anchorId: 'a2', side: 'after' }, 'a1', containers)).toBe(false);
  });

  it('is false for a header target, which opens no slot row, and for no target', () => {
    expect(isCrossContainerTarget({ container: 'B', anchorId: null, side: 'before' }, 'a1', containers)).toBe(false);
    expect(isCrossContainerTarget(null, 'a1', containers)).toBe(false);
  });
});

describe('spanAt', () => {
  // A group's header, a project showing three boards, then a one-row project.
  const header = { name: 'header', top: 0, height: 40 };
  const tall = { name: 'tall', top: 42, height: 160 };
  const next = { name: 'next', top: 202, height: 40 };
  const nameAt = (centerY: number) => spanAt(centerY, [header, tall, next])?.name;

  it('is the block the point is in, however far its middle is', () => {
    expect(nameAt(45)).toBe('tall');
    expect(nameAt(200)).toBe('tall');
    expect(nameAt(39)).toBe('header');
  });

  it('gives a shared edge to the lower block, in either order', () => {
    expect(nameAt(202)).toBe('next');
    expect(spanAt(202, [next, tall])?.name).toBe('next');
  });

  it('takes the nearest edge between two blocks and past the ends', () => {
    expect(nameAt(40.5)).toBe('header');
    expect(nameAt(41.5)).toBe('tall');
    expect(nameAt(-50)).toBe('header');
    expect(nameAt(900)).toBe('next');
    expect(spanAt(10, [])).toBeNull();
  });
});

describe('toStaticY', () => {
  const slot = openSlotFor({ container: 'A', anchorId: 'a2', side: 'after' }, row(40), 40);

  it('opens the slot at the anchor edge the drop is on', () => {
    expect(slot).toEqual({ top: 80, height: 40 });
    expect(openSlotFor({ container: 'A', anchorId: 'a2', side: 'before' }, row(40), 40).top).toBe(40);
  });

  it('leaves a point above the slot alone', () => {
    expect(toStaticY(79, slot)).toBe(79);
  });

  it('holds a point on the slot row where the slot is', () => {
    // Without this, the slot sits on the next group's measured header rect and
    // a point on it would hand the drop to that header.
    expect(toStaticY(80, slot)).toBe('in-slot');
    expect(toStaticY(119, slot)).toBe('in-slot');
  });

  it('moves a point below the slot up by its height', () => {
    expect(toStaticY(130, slot)).toBe(90);
  });

  it('changes nothing while no slot shows', () => {
    expect(toStaticY(130, null)).toBe(130);
  });
});

describe('isInHeaderHold', () => {
  // A header that moved up to top 100 (height 40) when a 34px slot above it closed.
  const hold = { headerId: 'group:B', extendPx: 34 };
  const header = { top: 100, height: 40 };

  it('keeps the drop over the header and the band it covered before the slot closed', () => {
    expect(isInHeaderHold(100, header, hold)).toBe(true);
    expect(isInHeaderHold(139, header, hold)).toBe(true);
    expect(isInHeaderHold(173, header, hold)).toBe(true);
  });

  it('lets go above the header and below the band', () => {
    expect(isInHeaderHold(99, header, hold)).toBe(false);
    expect(isInHeaderHold(174, header, hold)).toBe(false);
  });
});

describe('currentOpenSlot', () => {
  const anchor = {
    target: { container: 'A', anchorId: 'a2', side: 'after' as const },
    heightPx: 40,
    anchorRect: row(40),
  };

  it('places the slot from the anchor rect dnd-kit reports now, so a scroll moves it', () => {
    // dnd-kit's rects follow the list's scroll. After a 30px scroll, a2 reads
    // 30px higher, and the slot must follow it rather than stay where it opened.
    const scrolledRects = new Map<string, { top: number; height: number }>([['a2', row(10)]]);
    expect(currentOpenSlot(anchor, scrolledRects)).toEqual({ top: 50, height: 40 });
  });

  it('falls back to the rect it opened with when no rect map is at hand', () => {
    expect(currentOpenSlot(anchor, null)).toEqual({ top: 80, height: 40 });
  });

  it('is null while no slot is open', () => {
    expect(currentOpenSlot(null, new Map())).toBeNull();
  });
});

describe('applySidebarDrop', () => {
  const after = (container: string, anchorId: string): SidebarDropTarget => ({ container, anchorId, side: 'after' });

  it('puts a project from the group below last in the group above', () => {
    const { grouping, containers } = seed();
    expect(applySidebarDrop(grouping, containers, 'b1', after('A', 'a2')))
      .toEqual(['u1', 'u2', 'a1', 'a2', 'b1', 'b2']);
  });

  it('puts an ungrouped project last in the last group', () => {
    const { grouping, containers } = seed();
    expect(applySidebarDrop(grouping, containers, 'u2', after('B', 'b2')))
      .toEqual(['u1', 'a1', 'a2', 'b1', 'b2', 'u2']);
  });

  it('keeps a within-group move from the top to the bottom working', () => {
    const { grouping, containers } = seed();
    expect(applySidebarDrop(grouping, containers, 'b1', after('B', 'b2')))
      .toEqual(['u1', 'u2', 'a1', 'a2', 'b2', 'b1']);
  });

  it('a header drop goes to the top of the group, collapsed or not', () => {
    const { grouping, containers } = seed({ collapseB: true });
    expect(applySidebarDrop(grouping, containers, 'u1', { container: 'B', anchorId: null, side: 'before' }))
      .toEqual(['u2', 'a1', 'a2', 'u1', 'b1', 'b2']);
  });

  it('a header drop on an empty group lands after every earlier group', () => {
    const { grouping, containers } = seed({ emptyGroup: true });
    expect(applySidebarDrop(grouping, containers, 'a1', { container: 'E', anchorId: null, side: 'before' }))
      .toEqual(['u1', 'u2', 'a2', 'b1', 'b2', 'a1']);
  });

  it('lands beside the anchor in the full order when a search hides its neighbours', () => {
    // A search that shows only a1 and u1 still drops into the full order, so
    // a2 (hidden) keeps its place after a1.
    const { grouping, containers } = seed();
    expect(applySidebarDrop(grouping, containers, 'u1', { container: 'A', anchorId: 'a1', side: 'before' }))
      .toEqual(['u2', 'u1', 'a1', 'a2', 'b1', 'b2']);
  });

  it('refuses an anchor the sidebar does not hold', () => {
    const { grouping, containers } = seed();
    expect(applySidebarDrop(grouping, containers, 'u1', after('A', 'missing'))).toBeNull();
  });
});

describe('sidebarDropWrites', () => {
  const at = (container: string, anchorId: string, side: 'before' | 'after'): SidebarDropTarget => ({
    container, anchorId, side,
  });

  it('writes nothing for a drop that changes neither the group nor the order', () => {
    // b2 already sits after b1, so the drop moves nothing and must not save.
    const { grouping, containers } = seed();
    expect(sidebarDropWrites(grouping, containers, 'b2', at('B', 'b1', 'after'))).toBeNull();
  });

  it('writes the group, and the unchanged order, for a move that only changes the group', () => {
    // a2 dropped before b1 keeps its place in the full order but joins group B.
    const { grouping, containers } = seed();
    expect(sidebarDropWrites(grouping, containers, 'a2', at('B', 'b1', 'before'))).toEqual({
      groupChange: { groupId: 'B' },
      order: ['u1', 'u2', 'a1', 'a2', 'b1', 'b2'],
    });
  });

  it('names no group when the project leaves its group for the ungrouped rows', () => {
    const { grouping, containers } = seed();
    expect(sidebarDropWrites(grouping, containers, 'b2', at(UNGROUPED_CONTAINER, 'u1', 'before'))).toEqual({
      groupChange: { groupId: null },
      order: ['b2', 'u1', 'u2', 'a1', 'a2', 'b1'],
    });
  });

  it('writes only the order for a move within one group', () => {
    const { grouping, containers } = seed();
    expect(sidebarDropWrites(grouping, containers, 'b1', at('B', 'b2', 'after'))).toEqual({
      groupChange: null,
      order: ['u1', 'u2', 'a1', 'a2', 'b2', 'b1'],
    });
  });

  it('writes nothing when the anchor is gone', () => {
    const { grouping, containers } = seed();
    expect(sidebarDropWrites(grouping, containers, 'u1', at('A', 'missing', 'after'))).toBeNull();
  });
});
