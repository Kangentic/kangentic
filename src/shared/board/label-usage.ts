/**
 * Tally the label lists a caller passes, one list per item. The caller picks the
 * items. A caller that lists the board's labels passes its archived (Done) tasks
 * too, because on a mature board most labels are only on those.
 *
 * `counts` counts label USES (a task with three labels contributes to three of
 * them), while `labelledItems` counts items carrying at least one label. The
 * board summary prints both figures.
 *
 * A Map, not an object, because a label is free text and one named `constructor`
 * would read an object's inherited member as its count.
 */
export function tallyLabelUsage(
  itemLabelLists: Iterable<readonly string[] | null | undefined>,
): { counts: Map<string, number>; labelledItems: number } {
  const counts = new Map<string, number>();
  let labelledItems = 0;
  for (const labels of itemLabelLists) {
    if (!labels || labels.length === 0) continue;
    labelledItems++;
    for (const label of labels) {
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
  }
  return { counts, labelledItems };
}

/** What a board in the renderer holds that can name a label. */
export interface BoardLabelSources {
  /** The labels of every item held in full: open cards, backlog items, loaded Done cards. */
  itemLabelLists: Iterable<readonly string[] | null | undefined>;
  /** Counts for the Done cards the board has not loaded (`BoardArchivedPreview`). */
  olderLabelCounts: ReadonlyArray<readonly [label: string, count: number]>;
  /** Labels with a saved color, which stay listed at zero uses. */
  coloredLabels: Iterable<string>;
}

/** Every label the board knows, with how many items carry it. */
export function boardLabelUsage(sources: BoardLabelSources): Map<string, number> {
  const { counts } = tallyLabelUsage(sources.itemLabelLists);
  for (const [label, count] of sources.olderLabelCounts) {
    counts.set(label, (counts.get(label) ?? 0) + count);
  }
  for (const label of sources.coloredLabels) {
    if (!counts.has(label)) counts.set(label, 0);
  }
  return counts;
}
