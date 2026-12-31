import type { Swimlane } from '../../../../shared/types';
import { columnsOnSameBoard } from '../../../../shared/board/columns-on-board';
import { isMoveDestination } from '../../../utils/move-targets';

/** Which way `taskDetail.moveColumnLeft` / `.moveColumnRight` steps. */
export type ColumnStepDirection = 'left' | 'right';

/**
 * The swimlane one step left/right of `currentSwimlaneId`, or `null` at an
 * edge (no wraparound) or if the current lane cannot be found. It stays on the
 * lane's own board: another board's columns are reached from Move to, by name.
 *
 * Candidates pass `isMoveDestination`, the filter the promote and restore lists
 * use. Done is never a hotkey target: a Done move archives the task and closes
 * the window (`useWindowAutoCloseOnDone`), the opposite of what this hotkey is
 * for.
 *
 * Walks the FULL ordered list (not a pre-filtered one) so a task sitting in a
 * ghost/archived lane can still step out to the nearest real neighbour, one
 * position at a time, rather than jumping past several skipped lanes at once.
 */
export function adjacentSwimlane(
  swimlanes: Swimlane[],
  currentSwimlaneId: string,
  direction: ColumnStepDirection,
): Swimlane | null {
  const ordered = columnsOnSameBoard(swimlanes, currentSwimlaneId).sort((laneA, laneB) => laneA.position - laneB.position);
  const currentIndex = ordered.findIndex((lane) => lane.id === currentSwimlaneId);
  if (currentIndex === -1) return null;

  const step = direction === 'left' ? -1 : 1;
  for (let index = currentIndex + step; index >= 0 && index < ordered.length; index += step) {
    const candidate = ordered[index];
    if (isMoveDestination(candidate)) return candidate;
  }
  return null;
}
