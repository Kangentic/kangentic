import { useMemo } from 'react';
import { useBacklogStore } from '../stores/backlog-store';
import { useBoardStore } from '../stores/board-store';
import { useConfigStore } from '../stores/config-store';
import { boardLabelUsage } from '../../shared/board/label-usage';

/**
 * Every label the open project knows, with how many items carry it: open cards,
 * Done cards (the ones the board has not loaded included), backlog items, and
 * labels that only have a saved color, at zero.
 *
 * The one source for a list of labels, so the suggestions and the Labels popover
 * cannot disagree. A label stays in it until someone deletes it.
 */
export function useLabelUsage(): Map<string, number> {
  const backlogItems = useBacklogStore((state) => state.items);
  const boardTasks = useBoardStore((state) => state.tasks);
  const archivedTasks = useBoardStore((state) => state.archivedTasks);
  const olderLabelCounts = useBoardStore((state) => state.olderLabelCounts);
  const labelColors = useConfigStore((state) => state.config.backlog?.labelColors);

  return useMemo(() => boardLabelUsage({
    itemLabelLists: [...backlogItems, ...boardTasks, ...archivedTasks].map((item) => item.labels),
    // Absent only under `npm start`, when a hot update brings this renderer to a main process or
    // a cached project from before the field. The lists then miss older Done cards until a restart.
    olderLabelCounts: olderLabelCounts ?? [],
    coloredLabels: Object.keys(labelColors ?? {}),
  }), [backlogItems, boardTasks, archivedTasks, olderLabelCounts, labelColors]);
}
