/**
 * How far each card has to slide when a column's order changes, as the offset
 * it starts from (its old place, seen from its new one). Only the cards in both
 * orders count, so one that joined or left the column slides nothing on its
 * own, and a card whose place among the rest is unchanged is left out.
 *
 * Both places come from the cards' heights as they are now, so no layout has to
 * be read before the change.
 */
export function slideOffsets(
  before: readonly string[],
  after: readonly string[],
  heightOf: (taskId: string) => number | null,
  gapPx: number,
): Map<string, number> {
  const stayed = new Set(after.filter((taskId) => before.includes(taskId) && heightOf(taskId) !== null));
  const tops = (order: readonly string[]): Map<string, number> => {
    const topById = new Map<string, number>();
    let top = 0;
    for (const taskId of order) {
      if (!stayed.has(taskId)) continue;
      topById.set(taskId, top);
      top += (heightOf(taskId) ?? 0) + gapPx;
    }
    return topById;
  };
  const oldTops = tops(before);
  const offsets = new Map<string, number>();
  for (const [taskId, newTop] of tops(after)) {
    const offset = (oldTops.get(taskId) ?? newTop) - newTop;
    if (offset !== 0) offsets.set(taskId, offset);
  }
  return offsets;
}
