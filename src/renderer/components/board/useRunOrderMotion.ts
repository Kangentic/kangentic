import { useEffect, useLayoutEffect, useRef } from 'react';
import type { Task } from '../../../shared/types';
import { CARD_GAP_PX, laneTaskList } from '../../utils/board-drop-preview';
import { motionReduced } from '../../utils/motion-reduced';
import { slideOffsets } from '../../utils/run-order-slide';
import { LANE_WIDTH_MOTION_EASING, LANE_WIDTH_MOTION_MS } from './lane-widths';

/**
 * After the board mounts or the project changes, the first reloads settle what
 * the board shows. Those are an arrival, not a live change, so nothing slides
 * until this has passed (`restore-no-animation-replay.md`).
 */
const ARRIVAL_QUIET_MS = 1000;

/** How far a card mid-slide is drawn from its place. */
function currentOffset(card: HTMLElement): number {
  const { transform } = getComputedStyle(card);
  return transform === 'none' ? 0 : new DOMMatrixReadOnly(transform).m42;
}

/**
 * Slides a limited column's cards to their new places when its run order
 * changes: an agent finishes and the next one starts, a task is paused or
 * resumed. Only the cards that moved, once, for 200ms.
 *
 * It never plays on the first paint, for a moment after a project switch,
 * during a drag, on the drop that ends one (dnd-kit has already drawn the cards
 * where they land), or with Animations off.
 */
export function useRunOrderMotion(options: {
  /** Every column's cards as drawn (`tasksPerLane`). */
  lanes: ReadonlyMap<string, readonly Task[]>;
  /** The columns that sort by run order. */
  runOrderLanes: ReadonlyMap<string, unknown>;
  /** The project the board shows. A change is an arrival. */
  projectId: string | null;
  dragging: boolean;
}): void {
  const { lanes, runOrderLanes, projectId, dragging } = options;
  const previousRef = useRef<{ orders: Map<string, string[]>; projectId: string | null; dragging: boolean } | null>(null);
  const quietUntilRef = useRef(0);
  const animationsRef = useRef<Map<HTMLElement, Animation>>(new Map());

  useLayoutEffect(() => {
    const previous = previousRef.current;
    const orders = new Map<string, string[]>();
    for (const laneId of runOrderLanes.keys()) {
      orders.set(laneId, (lanes.get(laneId) ?? []).map((task) => task.id));
    }
    previousRef.current = { orders, projectId, dragging };

    const arrived = !previous || previous.projectId !== projectId;
    if (arrived) quietUntilRef.current = performance.now() + ARRIVAL_QUIET_MS;

    const running = animationsRef.current;
    if (arrived || dragging || previous.dragging || motionReduced() || performance.now() < quietUntilRef.current) {
      for (const animation of running.values()) animation.cancel();
      running.clear();
      return;
    }

    for (const [laneId, order] of orders) {
      const before = previous.orders.get(laneId);
      if (!before || before.join(',') === order.join(',')) continue;
      const list = laneTaskList(laneId);
      if (!list) continue;
      const cards = new Map<string, HTMLElement>();
      for (const card of list.querySelectorAll<HTMLElement>(':scope > [data-task-id]')) {
        if (card.dataset.taskId !== undefined) cards.set(card.dataset.taskId, card);
      }
      const offsets = slideOffsets(before, order, (taskId) => cards.get(taskId)?.offsetHeight ?? null, CARD_GAP_PX);
      for (const [taskId, offset] of offsets) {
        const card = cards.get(taskId);
        if (!card) continue;
        // A change that lands mid-slide starts each card from where it is.
        const sliding = running.get(card);
        const from = offset + (sliding ? currentOffset(card) : 0);
        sliding?.cancel();
        const animation = card.animate(
          [{ transform: `translate3d(0, ${from}px, 0)` }, { transform: 'translate3d(0, 0, 0)' }],
          { duration: LANE_WIDTH_MOTION_MS, easing: LANE_WIDTH_MOTION_EASING },
        );
        running.set(card, animation);
        const forget = (): void => {
          if (running.get(card) === animation) running.delete(card);
        };
        animation.addEventListener('finish', forget);
        animation.addEventListener('cancel', forget);
      }
    }
  }, [lanes, runOrderLanes, projectId, dragging]);

  useEffect(() => {
    const running = animationsRef.current;
    return () => {
      for (const animation of running.values()) animation.cancel();
      running.clear();
    };
  }, []);
}
