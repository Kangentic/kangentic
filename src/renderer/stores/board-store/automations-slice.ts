import { type StateCreator } from 'zustand';
import type {
  AutomationRunAgainResult,
  AutomationTrigger,
  AutomationWriteInput,
  ColumnAutomation,
} from '../../../shared/types';
import { runnableAutomationCounts, toDraft } from '../../components/dialogs/board-manager/automation-drafts';
import { invalidateProject } from '../project-cache';
import { currentProjectId } from './current-project-id';
import { keepIfSameJson } from './structural-sharing';
import type { BoardStore } from './types';

/**
 * Every column's automations, for the whole board.
 *
 * Board-wide rather than per-column because three consumers need the same
 * numbers at once and must agree: the rail's per-column count, the board
 * column header's glyph, and the All columns table. A per-column fetch would
 * let them drift.
 */
export interface AutomationsSlice {
  automations: ColumnAutomation[];
  automationsLoaded: boolean;
  loadAutomations: () => Promise<void>;
  /**
   * `projectId` is the board the rows were edited for, captured when the edit
   * began (project-scoped-ipc.md). A switch while Save runs would otherwise
   * write them into the wrong project's database. Omitted, the open project.
   */
  replaceAutomationsForColumn: (columnId: string, automations: AutomationWriteInput[], projectId?: string | null) => Promise<void>;
  /**
   * Re-run ONE automation against the task's CURRENT state. The result is the
   * whole answer: nothing in the renderer holds run history any more (the
   * Column Manager row used to print its last run, and no longer does), so
   * there is nothing to re-read afterwards.
   *
   * `projectId` is the failure's project, never the one open at the click: the
   * failure toast is persistent and outlives a project switch, and the open
   * project's board does not hold the automation.
   */
  runAutomationAgain: (automationId: string, taskId: string, projectId: string | null) => Promise<AutomationRunAgainResult>;
}

export const createAutomationsSlice: StateCreator<BoardStore, [], [], AutomationsSlice> = (set, get) => ({
  automations: [],
  automationsLoaded: false,

  loadAutomations: async () => {
    // Asked for by id and checked again, as the board profiles loader does. An
    // answer that lands after a switch is another board's.
    const projectId = currentProjectId();
    try {
      const automations = await window.electronAPI.automations.list(projectId);
      if (currentProjectId() !== projectId) return;
      // Reloaded with every board load: an unchanged list keeps its identity so the
      // column headers' automation glyphs do not re-render each time.
      set((state) => ({ automations: keepIfSameJson(state.automations, automations), automationsLoaded: true }));
    } catch (error) {
      // report-ok: main's IPC wrap reports a handler's rejection, and the last known list
      // stays rather than blanking the board's counts on a transient failure, the same call
      // the board profiles loader makes.
      console.warn('[automations] load failed; keeping the last known list', error);
    }
  },

  replaceAutomationsForColumn: async (columnId, automations, projectId = currentProjectId()) => {
    // Awaited, then re-read from main rather than merged locally: the write
    // assigns each row its position per trigger and mints ids for the new ones,
    // so main's answer is the only correct picture of what was saved.
    await window.electronAPI.automations.replaceForColumn(columnId, automations, projectId);
    // The user has left that board, so its cached copy holds the old rows.
    if (projectId && projectId !== currentProjectId()) invalidateProject(projectId);
    else await get().loadAutomations();
  },

  runAutomationAgain: async (automationId, taskId, projectId) => {
    return window.electronAPI.automations.runAgain(automationId, taskId, projectId);
  },
});

/**
 * What will RUN on a column, by group.
 *
 * The ONE derivation behind the rail count, the board glyph and the overview,
 * so a column cannot read "5" in one place and "3" in another. A switched-off or
 * blocked row is deliberately not counted: this answers "what happens when a
 * task moves", and an off row is visible and fixable one click away.
 *
 * NOT a zustand selector, despite the name it shares with one. It returns a
 * fresh object, and zustand compares snapshots with `Object.is`, so passing it
 * to `useBoardStore` directly makes every store read look like a change and
 * loops the component until React gives up. Select the two arrays and derive
 * this in a `useMemo`, as `useColumnAutomationSentence` does
 * (`components/board/column-automations.tsx`).
 */
export function selectAutomationCounts(
  state: Pick<BoardStore, 'automations' | 'swimlanes'>,
  swimlaneId: string,
  reportsTurnEnd?: boolean,
  reportsUserMessages?: boolean,
): Record<AutomationTrigger, number> {
  const column = state.swimlanes.find((lane) => lane.id === swimlaneId);
  if (!column) return { enter: 0, turn_end: 0, exit: 0 };
  const drafts = state.automations.filter((row) => row.swimlane_id === swimlaneId).map(toDraft);
  // Both facts are the column agent's, resolved by the caller from the agent
  // list. Undefined (the list has not loaded) counts the rows, as
  // `canColumnRun` allows rather than blocks when it cannot tell.
  return runnableAutomationCounts(drafts, { ...column, reportsTurnEnd, reportsUserMessages });
}
