import React, { useEffect, useMemo, useRef } from 'react';
import { Columns3, ListTodo, Plus, Settings2 } from 'lucide-react';
import { Trans, useLingui } from '@lingui/react/macro';
import { plural } from '@lingui/core/macro';
import { CountBadge } from '../CountBadge';
import { Tooltip } from '../Tooltip';
import { SegmentedControl } from '../SegmentedControl';
import { ToolbarSearchFilter } from '../ToolbarSearchFilter';
import { ImportPopover } from '../backlog/ImportPopover';
import { CommandTerminalButton } from './CommandTerminalButton';
import { PromptsButton } from './PromptsButton';
import { LabelsPopover } from '../backlog/manage-labels/LabelsPopover';
import { PrioritiesPopover } from '../backlog/manage-labels/PrioritiesPopover';
import { useBoardStore } from '../../stores/board-store';
import { useBacklogStore } from '../../stores/backlog-store';
import { useConfigStore } from '../../stores/config-store';
import { useProjectStore } from '../../stores/project-store';
import { useWorkflowStore } from '../../stores/workflow-store';
import { BOARD_TOOLBAR_HEIGHT_PX } from '../layout/app-chrome';
import {
  BACKLOG_TOOLBAR_COLLAPSE,
  TOOLBAR_COLLAPSE,
  TOOLBAR_ROW_CLASS,
  collapseStepAttributes,
  filtersCollapsed,
  primaryCollapsed,
  switcherCollapsed,
  useToolbarCollapseStep,
} from './toolbar-collapse';

interface ViewToggleProps {
  /** Starts a saved prompt in a new Command Terminal. */
  onLaunchPrompt: (projectId: string, promptId: string) => void;
  /** The prompt whose Command Terminal is starting, if any. */
  pendingPromptId?: string;
  /** Opens the Command Terminal panel, or hides it. */
  onToggleCommandTerminal: () => void;
  /** Whether the Command Terminal panel is showing. */
  commandTerminalOpen: boolean;
}

export const ViewToggle = React.memo(function ViewToggle({
  onLaunchPrompt, pendingPromptId, onToggleCommandTerminal, commandTerminalOpen,
}: ViewToggleProps) {
  const { t } = useLingui();
  const activeView = useBoardStore((state) => state.activeView);
  const setActiveView = useBoardStore((state) => state.setActiveView);
  const openBoardManager = useBoardStore((state) => state.openBoardManager);

  // Board search/filter state (shared with KanbanBoard.tasksPerLane).
  const boardTasks = useBoardStore((state) => state.tasks);
  const boardSearchQuery = useBoardStore((state) => state.boardSearchQuery);
  const setBoardSearchQuery = useBoardStore((state) => state.setBoardSearchQuery);
  const boardSearchFocusNonce = useBoardStore((state) => state.boardSearchFocusNonce);
  const boardPriorityFilters = useBoardStore((state) => state.priorityFilters);
  const boardLabelFilters = useBoardStore((state) => state.labelFilters);
  const toggleBoardPriority = useBoardStore((state) => state.togglePriorityFilter);
  const toggleBoardLabel = useBoardStore((state) => state.toggleLabelFilter);
  const clearBoardFilters = useBoardStore((state) => state.clearBoardFilters);

  // Backlog search/filter state (shared with BacklogView.filteredItems) + actions.
  const backlogItems = useBacklogStore((state) => state.items);
  const backlogSearchQuery = useBacklogStore((state) => state.backlogSearchQuery);
  const setBacklogSearchQuery = useBacklogStore((state) => state.setBacklogSearchQuery);
  const backlogPriorityFilters = useBacklogStore((state) => state.backlogPriorityFilters);
  const backlogLabelFilters = useBacklogStore((state) => state.backlogLabelFilters);
  const toggleBacklogPriority = useBacklogStore((state) => state.toggleBacklogPriorityFilter);
  const toggleBacklogLabel = useBacklogStore((state) => state.toggleBacklogLabelFilter);
  const clearBacklogFilters = useBacklogStore((state) => state.clearBacklogFilters);
  const openNewDialog = useBacklogStore((state) => state.openNewDialog);
  const setImportSource = useBacklogStore((state) => state.setImportSource);

  const priorities = useConfigStore((state) => state.config.backlog.priorities);
  const labelColors = useConfigStore((state) => state.config.backlog.labelColors);

  // The board's own workflows, for its cards' strips and locks. Loaded per
  // project here, since this row is mounted whenever a project is.
  const currentProjectId = useProjectStore((state) => state.currentProject?.id ?? null);
  // "Backlog, 21 items": the count a screen reader hears in place of the pill.
  // Raw, as printed before: a `#` would group a count past 999 ("1,234").
  const backlogItemCount = backlogItems.length;
  const backlogItemCountText = String(backlogItemCount);
  const backlogAriaLabel = backlogItemCount > 0
    ? plural(backlogItemCount, { one: `Backlog, ${backlogItemCountText} item`, other: `Backlog, ${backlogItemCountText} items` })
    : t`Backlog`;
  useEffect(() => {
    if (currentProjectId) void useWorkflowStore.getState().loadWorkflows();
  }, [currentProjectId]);
  // A card on this board whose workflow lives in another project names and locks
  // by that project's list. Keyed by the set of homes, so a board reload that
  // changes no home loads nothing.
  const foreignHomes = useMemo(() => {
    const homes = new Set<string>();
    for (const task of boardTasks) {
      if (task.workflow_id && task.workflow_project_id && task.workflow_project_id !== currentProjectId) homes.add(task.workflow_project_id);
    }
    return [...homes].sort().join('\n');
  }, [boardTasks, currentProjectId]);
  useEffect(() => {
    void useWorkflowStore.getState().loadHomeSummaries(foreignHomes ? foreignHomes.split('\n') : []);
  }, [foreignHomes]);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  // The row measures where each branch runs out of room, since that depends on
  // its content and its language. The ladder is in toolbar-collapse.ts.
  const collapseStep = useToolbarCollapseStep(rowRef);
  const collapse = activeView === 'backlog' ? BACKLOG_TOOLBAR_COLLAPSE : TOOLBAR_COLLAPSE;
  // A control's tip is its label, so it shows only while the step hides the
  // label, as Tabs.tsx does for an icon-alone tab.
  const switcherLabelsHidden = switcherCollapsed(collapseStep);
  const filterLabelsHidden = filtersCollapsed(collapseStep);
  const primaryLabelHidden = primaryCollapsed(collapseStep);
  const boardSearch = activeView !== 'backlog';

  const boardLabels = useMemo(() => {
    const labelSet = new Set<string>();
    for (const task of boardTasks) {
      for (const label of (task.labels ?? [])) labelSet.add(label);
    }
    return [...labelSet].sort();
  }, [boardTasks]);

  // Backlog filter spans backlog + board labels (a label may live on either).
  const backlogLabels = useMemo(() => {
    const labelSet = new Set<string>();
    for (const item of backlogItems) {
      for (const label of item.labels) labelSet.add(label);
    }
    for (const task of boardTasks) {
      for (const label of (task.labels ?? [])) labelSet.add(label);
    }
    return [...labelSet].sort();
  }, [backlogItems, boardTasks]);

  // Plain Ctrl+F (owned by useSearchPalette, routed through AppLayout) bumps the
  // focus nonce so the board search takes focus without a cross-component ref.
  // Track the last-handled nonce: this effect also re-runs on every activeView
  // change, so without the guard a backlog->board switch would re-steal focus on
  // an unchanged nonce. Only act when the nonce itself actually advanced.
  const lastHandledFocusNonce = useRef(0);
  useEffect(() => {
    if (
      boardSearchFocusNonce > 0 &&
      boardSearchFocusNonce !== lastHandledFocusNonce.current &&
      activeView !== 'backlog'
    ) {
      lastHandledFocusNonce.current = boardSearchFocusNonce;
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    }
  }, [boardSearchFocusNonce, activeView]);

  // The two that start or show a conversation, at the row's right end on both views.
  const commandTerminalButton = (
    <CommandTerminalButton
      collapse={collapse.commandTerminalControl}
      labelHidden={filterLabelsHidden}
      panelOpen={commandTerminalOpen}
      onToggle={onToggleCommandTerminal}
    />
  );
  const promptsButton = (
    <PromptsButton collapse={collapse.promptsControl} labelHidden={filterLabelsHidden} pendingPromptId={pendingPromptId} onLaunch={onLaunchPrompt} />
  );

  return (
    // Every control below sheds its text on the step this row measured for its
    // own width (sidebar already subtracted), not the window's. The whole ladder
    // is in toolbar-collapse.ts. The row is held to the header row's height, which
    // the project panel's header, the rail's Projects item and the rail pages'
    // headers share, so all of their lines are this row's line.
    <div
      ref={rowRef}
      className={`flex items-center px-4 pt-2 pb-2 border-b border-edge min-w-0 ${TOOLBAR_ROW_CLASS}`}
      style={{ height: BOARD_TOOLBAR_HEIGHT_PX }}
      data-testid="view-toggle"
      {...collapseStepAttributes(collapseStep)}
    >
      {/* `ground="raised"`: this sits on the app ground, not in a form row, so the
          thumb takes `surface-raised` (lighter than its track in every theme)
          rather than the `surface-hover` fill the settings-row variant shares
          with `Select`. See the token note in SegmentedControl. */}
      <SegmentedControl
        ground="raised"
        ariaLabel={t`View`}
        testId="view-toggle-group"
        className="shrink-0"
        labelClassName={collapse.viewSwitcherLabel}
        optionSpacingClassName={collapse.viewSwitcherSpacing}
        value={activeView}
        onChange={setActiveView}
        options={[
          {
            value: 'board' as const,
            label: t`Board`,
            testId: 'view-toggle-board',
            // Columns-against-list is the least self-evident glyph pair on this
            // row, and once the step hides the label it is all that is left of
            // the switcher. While the label shows, a tip would only repeat it.
            tip: switcherLabelsHidden ? t`Board` : undefined,
            // The icon is the label's replacement, not an addition, so it shows
            // only once the collapse step hides the label. Its `h-5` restores the
            // 20px content height the label's line box had, so the option keeps
            // its padding-derived 34px once the text goes. Without it the content
            // is the 16px glyph and the option derives 30px instead.
            icon: <span className={collapse.viewSwitcherIcon}><Columns3 size={16} /></span>,
          },
          {
            value: 'backlog' as const,
            label: t`Backlog`,
            testId: 'view-toggle-backlog',
            tip: switcherLabelsHidden ? t`Backlog` : undefined,
            // The option's accessible name is set from `ariaLabel`, so the badge
            // below contributes nothing to it. Spell the count out here or it is
            // lost to a screen reader at every width, not just the collapsed one.
            ariaLabel: backlogAriaLabel,
            icon: <span className={collapse.viewSwitcherIcon}><ListTodo size={16} /></span>,
            // The count stays through every step: it is the one thing the switcher
            // says that an icon cannot. Tinted from the option's own text tone, so
            // it follows the tab from idle to selected with no variant of its own.
            trailing: backlogItems.length > 0
              ? <CountBadge count={backlogItems.length} variant="tinted" size="pill" testId="view-toggle-backlog-count" />
              : undefined,
          },
        ]}
      />

      <div className={collapse.divider} />

      {/* What shapes the board's cards and columns. Priorities before Labels, the order
          a card and the task window draw them in, then Column Manager, which is the
          board's alone. */}
      <div className="flex items-center gap-1.5 shrink-0">
        <PrioritiesPopover collapse={collapse.filterControl} labelHidden={filterLabelsHidden} />
        <LabelsPopover collapse={collapse.filterControl} labelHidden={filterLabelsHidden} />
        {activeView === 'board' && (
          // Opens the Column Manager on All columns (#1368). It wears the Filter button's
          // outline, so it reads as a control of the board, and adding a column is the
          // manager rail's Add column row.
          <Tooltip label={primaryLabelHidden ? t`Column Manager` : ''}>
            <button
              type="button"
              onClick={() => openBoardManager(null)}
              aria-label={t`Column Manager`}
              className={`flex items-center gap-1.5 py-1.5 text-sm border rounded text-fg-muted hover:text-fg border-edge/50 hover:bg-surface-hover/40 transition-colors whitespace-nowrap ${collapse.primaryAction.button}`}
              data-testid="column-manager-button"
            >
              <Settings2 size={14} className="shrink-0" />
              <span className={collapse.primaryAction.label}><Trans>Column Manager</Trans></span>
            </button>
          </Tooltip>
        )}
      </div>

      <div className={collapse.divider} />

      {/* Keyed per view: without a `key`, React reconciles ONE
          `ToolbarSearchFilter` instance across the view swap instead of
          unmounting it, so its Filter button's `transition-colors` (fill
          and border both change when `hasActiveFilters` differs between the
          two views' independent filter sets) interpolates from the old
          view's palette instead of painting the new one immediately. */}
      {boardSearch ? (
        <ToolbarSearchFilter
          key="board-search"
          searchValue={boardSearchQuery}
          onSearchChange={setBoardSearchQuery}
          searchPlaceholder={t`Search board...`}
          searchInputRef={searchInputRef}
          searchTestId="board-search"
          searchClearTestId="board-search-clear"
          filterTestId="board-filter-btn"
          priorities={priorities}
          priorityFilters={boardPriorityFilters}
          onTogglePriority={toggleBoardPriority}
          allLabels={boardLabels}
          labelColors={labelColors}
          labelFilters={boardLabelFilters}
          onToggleLabel={toggleBoardLabel}
          onClearFilters={clearBoardFilters}
          filterCollapse={collapse.filterControl}
          filterLabelHidden={filterLabelsHidden}
        />
      ) : (
        <ToolbarSearchFilter
          key="backlog-search"
          searchValue={backlogSearchQuery}
          onSearchChange={setBacklogSearchQuery}
          searchPlaceholder={t`Search backlog...`}
          searchTestId="backlog-search"
          searchClearTestId="backlog-search-clear"
          filterTestId="backlog-filter-btn"
          priorities={priorities}
          priorityFilters={backlogPriorityFilters}
          onTogglePriority={toggleBacklogPriority}
          allLabels={backlogLabels}
          labelColors={labelColors}
          labelFilters={backlogLabelFilters}
          onToggleLabel={toggleBacklogLabel}
          onClearFilters={clearBacklogFilters}
          filterCollapse={collapse.filterControl}
          filterLabelHidden={filterLabelsHidden}
        />
      )}

      {/* Keyed per view for the reason above. Here the surviving node is the
          action button itself, so its colours cross-fade from the old view's
          palette while its label, padding, and icon size jump instantly. */}
      {/* `ml-2`, not `ml-auto`. An auto margin absorbs free space BEFORE
          `flex-grow` distributes it, so `ml-auto` here would stop the search
          field growing at all. The search's own `flex-1` is what pushes this
          cluster to the right now. An auto margin or a spacer would also make every
          collapse step measure as the full row, since `measureStepCosts` reads this
          cluster's right edge. */}
      {activeView === 'board' ? (
        <div key="board-actions" className="ml-2 flex items-center gap-2 shrink-0">
          {commandTerminalButton}
          {promptsButton}
        </div>
      ) : (
        <div key="backlog-actions" className="ml-2 flex items-center gap-2 shrink-0">
          <Tooltip label={primaryLabelHidden ? t`New Task` : ''}>
            <button
              type="button"
              onClick={openNewDialog}
              aria-label={t`New Task`}
              className={`flex items-center gap-1.5 py-1.5 text-sm font-medium bg-accent-emphasis hover:bg-accent text-accent-on rounded transition-colors whitespace-nowrap ${collapse.primaryAction.button}`}
              data-testid="new-backlog-task-btn"
            >
              <Plus size={14} className="shrink-0" />
              <span className={collapse.primaryAction.label}><Trans>New Task</Trans></span>
            </button>
          </Tooltip>
          <ImportPopover onOpenImportDialog={setImportSource} collapse={collapse.filterControl} labelHidden={filterLabelsHidden} />
          {commandTerminalButton}
          {promptsButton}
        </div>
      )}
    </div>
  );
});
