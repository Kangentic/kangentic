/**
 * The sidebar drag hook's collision detection while the slot row is open
 * (`useSidebarDragDrop.ts`). `sidebar-drop.test.ts` owns the pure maths
 * (`toStaticY`, `currentOpenSlot`); this file proves the hook feeds it:
 *
 *   - The slot follows the list's scroll. Collision detection stores dnd-kit's
 *     live rect map, and the slot is placed from the anchor's rect in it. Drop
 *     the `droppableRectsRef.current = args.droppableRects` line and the slot
 *     stays where it opened, so a point on the scrolled slot goes to the header
 *     under it.
 *   - A point drawn below the slot is tested where dnd-kit measured the rows.
 *     Drop the collision rect shift and the same point goes to the row drawn
 *     there instead.
 *
 * The vitest config has no DOM, so `react` is mocked the way use-now.test.ts
 * does it, reduced to one render: refs persist, callbacks and memos run as
 * written, and state setters are no-ops. dnd-kit's own `closestCenter` runs for
 * real.
 *
 * Tier: Unit (vitest, no browser, no Electron).
 */
import { describe, it, expect, vi } from 'vitest';
import type { ClientRect, CollisionDetection, DragMoveEvent } from '@dnd-kit/core';
import type { Project, ProjectGroup } from '../../src/shared/types';

vi.mock('react', () => ({
  useState: (initial: unknown) => [typeof initial === 'function' ? (initial as () => unknown)() : initial, () => {}],
  useCallback: (callback: unknown) => callback,
  useMemo: (factory: () => unknown) => factory(),
  useRef: (initial: unknown) => ({ current: initial }),
}));

vi.mock('@dnd-kit/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@dnd-kit/core')>()),
  useSensor: () => null,
  useSensors: () => [],
}));

const { useSidebarDragDrop } = await import(
  '../../src/renderer/components/sidebar/project-sidebar/useSidebarDragDrop'
);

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

function makeGroup(id: string, position: number): ProjectGroup {
  return { id, name: id, position, is_collapsed: false };
}

/** A 40px-tall, 200px-wide rect whose top is `top`. */
function rect(top: number): ClientRect {
  return { top, bottom: top + 40, height: 40, left: 0, right: 200, width: 200 };
}

/** Group A (a1, a2), group B (b1, b2): one render of the hook. */
function useRenderedHook() {
  const projects = [
    makeProject('a1', 'A', 0),
    makeProject('a2', 'A', 1),
    makeProject('b1', 'B', 2),
    makeProject('b2', 'B', 3),
  ];
  return useSidebarDragDrop(projects, [makeGroup('A', 0), makeGroup('B', 1)], () => {}, () => {}, () => {});
}

/**
 * Drag b1 up over the lower half of a2 (measured at top 40), which opens the
 * slot after a2: static top 80, height 40.
 */
function openSlotAfterA2(hook: ReturnType<typeof useRenderedHook>): void {
  hook.handleDragMove({
    active: { id: 'b1', data: { current: undefined }, rect: { current: { initial: rect(160), translated: rect(50) } } },
    over: { id: 'a2', rect: rect(40) },
  } as unknown as DragMoveEvent);
}

/** Collision detection's input: the dragged row's rect centered on `centerY`, against `rects`. */
function collisionArgs(centerY: number, rects: Record<string, ClientRect>): Parameters<CollisionDetection>[0] {
  const droppableRects = new Map(Object.entries(rects));
  const droppableContainers = Object.keys(rects).map((id) => ({ id, rect: { current: rects[id] } }));
  return {
    active: { id: 'b1', data: { current: undefined }, rect: { current: { initial: rect(160), translated: null } } },
    collisionRect: rect(centerY - 20),
    droppableRects,
    droppableContainers,
  } as unknown as Parameters<CollisionDetection>[0];
}

describe('useSidebarDragDrop collision detection with the slot open', () => {
  it('places the slot from the live rects, so after a scroll a point on the slot still holds the drop', () => {
    const hook = useRenderedHook();
    openSlotAfterA2(hook);
    // The list scrolled 30px: a2 now reads top 10, so the slot sits at 50..90.
    // A point at 60 is on it. Kept where it opened (80..120), the slot would
    // miss the point, and the closest center would be group B's header at 70.
    const collisions = hook.collisionDetection(collisionArgs(60, {
      a1: rect(-30),
      a2: rect(10),
      'group:B': rect(50),
      b2: rect(130),
    }));
    expect(collisions[0]?.id).toBe('a2');
  });

  it('tests a point below the slot where dnd-kit measured the rows', () => {
    const hook = useRenderedHook();
    openSlotAfterA2(hook);
    // Drawn at 130, the point is under the 40px slot (80..120), so in measured
    // coordinates it is at 90: group B's header (80..120, center 100). On screen,
    // the row drawn there is b2 (125..165, center 145).
    const collisions = hook.collisionDetection(collisionArgs(130, {
      a1: rect(0),
      a2: rect(40),
      'group:B': rect(80),
      b2: rect(125),
    }));
    expect(collisions[0]?.id).toBe('group:B');
  });
});

describe('useSidebarDragDrop collision detection around group blocks', () => {
  it('keeps a dragged project off the block that lies under a group\'s header and rows', () => {
    const hook = useRenderedHook();
    const collisions = hook.collisionDetection(collisionArgs(60, {
      'group-block:A': { ...rect(0), bottom: 120, height: 120 },
      'group:A': rect(0),
      a1: rect(40),
      a2: rect(80),
    }));
    expect(collisions[0]?.id).toBe('a1');
  });
});
