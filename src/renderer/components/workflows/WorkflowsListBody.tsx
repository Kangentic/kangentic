/**
 * The Workflows page's home: every workflow on every project, in four
 * sections by the state each is shown in (`workflowShownState`): Running,
 * Paused, Draft and Finished, each newest first, each in an outlined
 * container. A section with no rows is not drawn. A row opens that workflow
 * full width on the page; the list is the one way to switch between them. A
 * project chip on a row leaves the page for that project's board.
 *
 * Each section's band folds it, and the fold is remembered app-wide
 * (`workflowsRunningFolded`, `workflowsPausedFolded`, `workflowsDraftFolded`,
 * `workflowsFinishedFolded`). A search shows its matches inside a folded
 * section without changing the fold, so a search never leaves a section folded
 * open after it is cleared.
 *
 * The columns follow the list's own width (a container query): below 1140px
 * (the detached window) Projects and Duration go and Progress comes before
 * State; past 1350px (a window past about 1440px) the gaps and the Progress
 * column grow, and each Progress pill stretches to its column.
 *
 * It works with no project open: the page sits above every board.
 */

import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Search, Timer, Workflow as WorkflowIcon } from 'lucide-react';
import { plural } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import type { AppConfig, WorkflowListEntry, WorkflowState } from '../../../shared/types';
import { workflowShownState } from '../../../shared/workflow-shown-state';
import { useWorkflowStore } from '../../stores/workflow-store';
import { useWorkflowsPageStore } from '../../stores/workflows-page-store';
import { useProjectStore } from '../../stores/project-store';
import { useConfigStore } from '../../stores/config-store';
import { useNow } from '../../hooks/useNow';
import { formatPublishTime } from '../../lib/datetime';
import { formatDuration } from '../../utils/format-session';
import { isPopOutWindow } from '../../pop-out/read-descriptor';
import { CountBadge } from '../CountBadge';
import { Pill } from '../Pill';
import { CARD_REST_CLASS } from '../link-pill-classes';
import { Tooltip } from '../Tooltip';
import { ProjectsPicker, type ProjectsPickerItem } from '../ProjectsPicker';
import { WorkflowsPageHeader } from './WorkflowsPageHeader';
import { WorkflowProgressPill } from './WorkflowProgressPill';
import { WorkflowStateChip } from './WorkflowStateChip';
import { NewWorkflowMenu } from './NewWorkflowMenu';
import { NoWorkflowsIllustration } from './NoWorkflowsIllustration';
import { WorkflowGlyph } from './WorkflowStrip';
import { showProjectBoard } from './show-project-board';

/**
 * One line per workflow, by the list's width. Narrow (the detached window):
 * name, progress, state, created, chevron. Full: name, projects, state,
 * progress, created, duration, chevron. Wide: the same with wider columns and
 * 40px gaps. Every class is a complete literal, since Tailwind scans source.
 */
const ROW_GRID = 'grid items-center gap-x-4 grid-cols-[minmax(0,1fr)_210px_96px_118px_16px] '
  + '@[1140px]:grid-cols-[minmax(180px,1fr)_300px_96px_200px_128px_76px_16px] '
  + '@[1350px]:grid-cols-[minmax(180px,1fr)_380px_110px_340px_160px_100px_16px] @[1350px]:gap-x-10';

/** Narrow puts Progress before State and drops Projects and Duration; full and wide keep source order. */
const CELL_NAME = 'order-1 @[1140px]:order-none';
const CELL_PROJECTS = 'hidden @[1140px]:flex';
const CELL_STATE = 'order-3 @[1140px]:order-none';
const CELL_PROGRESS = 'order-2 @[1140px]:order-none';
const CELL_CREATED = 'order-4 @[1140px]:order-none';
const CELL_DURATION = 'hidden @[1140px]:flex';
const CELL_CHEVRON = 'order-5 @[1140px]:order-none';

/** How many project chips a row keeps when every one will not fit. */
const SHOWN_PROJECT_CHIPS = 2;

/** A project chip that opens nothing (a detached window has no board): the link pill's look, without its hover. */
const STATIC_CHIP_CLASS = 'bg-surface-hover/50 text-fg-muted ring-1 ring-fg-muted/20';

type FoldKey = Extract<keyof AppConfig, 'workflowsRunningFolded' | 'workflowsPausedFolded' | 'workflowsDraftFolded' | 'workflowsFinishedFolded'>;

/** The sections, in the order the list draws them. */
const SECTIONS: ReadonlyArray<{ state: WorkflowState; testId: string; foldKey: FoldKey }> = [
  { state: 'running', testId: 'workflows-running', foldKey: 'workflowsRunningFolded' },
  { state: 'paused', testId: 'workflows-paused', foldKey: 'workflowsPausedFolded' },
  { state: 'draft', testId: 'workflows-draft', foldKey: 'workflowsDraftFolded' },
  { state: 'done', testId: 'workflows-finished', foldKey: 'workflowsFinishedFolded' },
];

/** Newest first, by when each was made. */
function newestFirst(left: WorkflowListEntry, right: WorkflowListEntry): number {
  return right.summary.workflow.created_at.localeCompare(left.summary.workflow.created_at);
}

/**
 * Wall-clock time since Start: to Finish, to the Pause that holds it, or to
 * now. A draft has none. Only a running workflow reads `now`.
 */
function runSpanMs(entry: WorkflowListEntry, now: number): number | null {
  const { started_at: startedAt, finished_at: finishedAt, paused_at: pausedAt } = entry.summary.workflow;
  if (!startedAt) return null;
  const stoppedAt = finishedAt ?? pausedAt;
  const end = stoppedAt ? Date.parse(stoppedAt) : now;
  return Math.max(0, end - Date.parse(startedAt));
}

/**
 * The clock a row needs: only a running one moves, so the others skip the
 * tick. A workflow shown Paused because its tasks paused is still running
 * underneath, with no Pause time to stop at, so its duration keeps counting.
 */
function rowClock(entry: WorkflowListEntry, now: number): number {
  return entry.summary.workflow.state === 'running' ? now : 0;
}

/**
 * A row's project chips: every one when they fit the column, else the first
 * two and "+N". Each opens that project's board, except in a detached window.
 * Fitting is measured against an invisible copy of every chip, so a column
 * that grows shows them all again.
 */
function ProjectChips({ projects, linked }: { projects: ReadonlyArray<{ id: string; name: string }>; linked: boolean }) {
  const cellRef = useRef<HTMLSpanElement>(null);
  const measureRef = useRef<HTMLSpanElement>(null);
  const [collapsed, setCollapsed] = useState(false);
  const canCollapse = projects.length > SHOWN_PROJECT_CHIPS;
  const projectKey = projects.map((project) => project.name).join('\n');
  useLayoutEffect(() => {
    const cell = cellRef.current;
    const measure = measureRef.current;
    if (!canCollapse || !cell || !measure) {
      setCollapsed(false);
      return;
    }
    const check = (): void => setCollapsed(measure.scrollWidth > cell.clientWidth + 0.5);
    check();
    const observer = new ResizeObserver(check);
    observer.observe(cell);
    return () => observer.disconnect();
  }, [canCollapse, projectKey]);
  const shown = collapsed ? projects.slice(0, SHOWN_PROJECT_CHIPS) : projects;
  const hidden = collapsed ? projects.slice(SHOWN_PROJECT_CHIPS) : [];
  const chipClass = `min-w-0 max-w-full whitespace-nowrap transition-colors ${linked ? CARD_REST_CLASS : STATIC_CHIP_CLASS}`;
  return (
    <span ref={cellRef} className="relative flex min-w-0 items-center gap-1 overflow-hidden" data-testid="workflows-row-projects">
      {shown.map((project) => (
        <Pill
          key={project.id}
          shape="square"
          size="card"
          className={chipClass}
          data-testid="workflows-row-project"
          data-project-id={project.id}
          {...(linked ? {
            onClick: (event: React.MouseEvent) => {
              // The row opens the workflow; the chip leaves for the board instead.
              event.stopPropagation();
              showProjectBoard(project.id);
            },
          } : {})}
        >
          <span className="min-w-0 truncate">{project.name}</span>
        </Pill>
      ))}
      {hidden.length > 0 && (
        <Tooltip label={hidden.map((project) => project.name).join(', ')}>
          <Pill shape="square" size="card" className={`shrink-0 tabular-nums ${STATIC_CHIP_CLASS}`} data-testid="workflows-row-projects-more">
            +{hidden.length}
          </Pill>
        </Tooltip>
      )}
      {canCollapse && (
        <span ref={measureRef} className="pointer-events-none invisible absolute left-0 top-0 flex items-center gap-1 whitespace-nowrap" aria-hidden>
          {projects.map((project) => (
            <Pill key={project.id} shape="square" size="card" className={STATIC_CHIP_CLASS}>{project.name}</Pill>
          ))}
        </span>
      )}
    </span>
  );
}

// Memoized: a push keeps each unchanged row's entry (shareEntries), and the
// clock reaches only running rows, so a reload or a tick re-renders the rows
// that changed.
const WorkflowRow = memo(function WorkflowRow({ entry, shownState, names, linked, now }: {
  entry: WorkflowListEntry;
  shownState: WorkflowState;
  names: ReadonlyMap<string, string>;
  /** False in a detached window, where a project chip has no board to open. */
  linked: boolean;
  now: number;
}) {
  const { summary, homeProjectId, projectIds } = entry;
  const { workflow } = summary;
  const spanMs = runSpanMs(entry, now);
  const projects = useMemo(
    () => projectIds.flatMap((projectId) => {
      const name = names.get(projectId);
      return name === undefined ? [] : [{ id: projectId, name }];
    }),
    [projectIds, names],
  );
  // The whole row opens the workflow. The name is its button, so Tab and
  // Enter reach it, and a click anywhere else on the row lands here too.
  const open = (): void => useWorkflowsPageStore.getState().openWorkflow(homeProjectId, workflow.id);
  return (
    <div
      onClick={open}
      className={`${ROW_GRID} group/row h-10 cursor-pointer select-none px-3 hover:bg-surface-hover/50 focus-within:bg-surface-hover/50`}
      data-testid="workflows-row"
      data-workflow-id={workflow.id}
      data-state={shownState}
    >
      <span className={`flex min-w-0 items-center gap-2 ${CELL_NAME}`}>
        <WorkflowGlyph colorSlot={workflow.color_slot} />
        <Tooltip label={workflow.title}>
          <button type="button" className="min-w-0 truncate text-left text-sm font-medium text-fg focus:outline-none" data-testid="workflows-row-name">
            {workflow.title}
          </button>
        </Tooltip>
      </span>
      <span className={`min-w-0 ${CELL_PROJECTS}`}>
        <ProjectChips projects={projects} linked={linked} />
      </span>
      <span className={`flex min-w-0 ${CELL_STATE}`}><WorkflowStateChip state={shownState} /></span>
      <span className={`flex min-w-0 ${CELL_PROGRESS}`}><WorkflowProgressPill summary={summary} stretch /></span>
      <span className={`min-w-0 truncate text-xs tabular-nums text-fg-tertiary ${CELL_CREATED}`} data-testid="workflows-row-created">
        {formatPublishTime(workflow.created_at)}
      </span>
      <span className={`min-w-0 items-center gap-1 text-xs tabular-nums text-fg-faint ${CELL_DURATION}`}>
        {spanMs !== null && (
          <span className="flex min-w-0 items-center gap-1" data-testid="workflows-row-duration">
            <Timer size={12} className="shrink-0" aria-hidden />
            {formatDuration(spanMs)}
          </span>
        )}
      </span>
      <span className={`flex items-center ${CELL_CHEVRON}`}>
        <ChevronRight size={16} className="text-fg-faint/60 transition-colors group-hover/row:text-fg-muted" aria-hidden data-testid="workflows-row-chevron" />
      </span>
    </div>
  );
});

function Section({ title, testId, rows, folded, searching, onToggle, names, linked, now }: {
  title: string;
  testId: string;
  rows: ReadonlyArray<{ entry: WorkflowListEntry; shownState: WorkflowState }>;
  folded: boolean;
  /** A search shows its matches through a fold without changing it. */
  searching: boolean;
  onToggle: () => void;
  names: ReadonlyMap<string, string>;
  linked: boolean;
  now: number;
}) {
  const showRows = !folded || searching;
  const Chevron = showRows ? ChevronDown : ChevronRight;
  return (
    <section className="overflow-hidden rounded-lg border border-edge" data-testid={testId} data-folded={folded ? 'true' : 'false'}>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={showRows}
        className="flex h-10 w-full items-center gap-2 bg-surface-hover/30 px-3 text-left text-sm font-semibold text-fg hover:bg-surface-raised"
        data-testid={`${testId}-toggle`}
      >
        <Chevron size={14} className="shrink-0 text-fg-muted" aria-hidden />
        <span>{title}</span>
        <CountBadge count={rows.length} variant="tinted" size="pill" className="text-fg-muted" testId={`${testId}-count`} />
      </button>
      {showRows && (
        <div className="border-t border-edge">
          {rows.map(({ entry, shownState }) => (
            <WorkflowRow
              key={`${entry.homeProjectId}:${entry.summary.workflow.id}`}
              entry={entry}
              shownState={shownState}
              names={names}
              linked={linked}
              now={rowClock(entry, now)}
            />
          ))}
        </div>
      )}
    </section>
  );
}

export function WorkflowsListBody() {
  const { t } = useLingui();
  const entries = useWorkflowStore((state) => state.entries);
  const entriesLoaded = useWorkflowStore((state) => state.entriesLoaded);
  const projects = useProjectStore((state) => state.projects);
  const openProjectId = useProjectStore((state) => state.currentProject?.id ?? null);
  const runningFolded = useConfigStore((state) => state.config.workflowsRunningFolded === true);
  const pausedFolded = useConfigStore((state) => state.config.workflowsPausedFolded === true);
  const draftFolded = useConfigStore((state) => state.config.workflowsDraftFolded === true);
  const finishedFolded = useConfigStore((state) => state.config.workflowsFinishedFolded === true);
  const [query, setQuery] = useState('');
  // Null is every project. The picker's own None needs a set, so the first
  // change from the picker makes it one.
  const [projectFilter, setProjectFilter] = useState<string[] | null>(null);
  // A running row's duration keeps up while the page shows.
  const hasRunning = entries.some((entry) => entry.summary.workflow.state === 'running');
  const now = useNow(30_000, hasRunning);
  // A detached window has no board beside it, so its project chips open nothing.
  const linked = !isPopOutWindow();

  // Every project's list, once: pushes keep it current from then on.
  useEffect(() => {
    if (!useWorkflowStore.getState().entriesLoaded) void useWorkflowStore.getState().loadAllWorkflows();
  }, []);

  const names = useMemo(() => new Map(projects.map((project) => [project.id, project.name])), [projects]);
  const pickerItems = useMemo<ProjectsPickerItem[]>(() => projects.map((project) => {
    const count = entries.filter((entry) => entry.projectIds.includes(project.id)).length;
    return {
      id: project.id,
      name: project.name,
      lastActivityMs: Date.parse(project.last_opened) || 0,
      count,
      countTip: plural(count, { one: '# workflow', other: '# workflows' }),
    };
  }), [projects, entries]);
  const allProjectIds = useMemo(() => projects.map((project) => project.id), [projects]);
  // A project removed since it was picked drops out of the filter, so the
  // picker's count and the "every project" test read only projects that exist.
  const liveFilter = useMemo(
    () => (projectFilter ? projectFilter.filter((projectId) => allProjectIds.includes(projectId)) : null),
    [projectFilter, allProjectIds],
  );
  const selectedProjectIds = liveFilter ?? allProjectIds;

  const trimmedQuery = query.trim().toLowerCase();
  const searching = trimmedQuery.length > 0;
  const rowsByState = useMemo(() => {
    const byState = new Map<WorkflowState, Array<{ entry: WorkflowListEntry; shownState: WorkflowState }>>();
    const visible = entries
      .filter((entry) => {
        if (liveFilter && !entry.projectIds.some((projectId) => liveFilter.includes(projectId))) return false;
        if (!searching) return true;
        return entry.summary.workflow.title.toLowerCase().includes(trimmedQuery);
      })
      .sort(newestFirst);
    for (const entry of visible) {
      const shownState = workflowShownState(entry.summary);
      const rows = byState.get(shownState) ?? [];
      rows.push({ entry, shownState });
      byState.set(shownState, rows);
    }
    return byState;
  }, [entries, liveFilter, searching, trimmedQuery]);

  const folds: Record<FoldKey, boolean> = {
    workflowsRunningFolded: runningFolded,
    workflowsPausedFolded: pausedFolded,
    workflowsDraftFolded: draftFolded,
    workflowsFinishedFolded: finishedFolded,
  };
  const sectionTitle = (state: WorkflowState): string => {
    if (state === 'running') return t({ message: 'Running', context: 'workflow list section' });
    if (state === 'paused') return t({ message: 'Paused', context: 'workflow list section' });
    if (state === 'draft') return t({ message: 'Draft', context: 'workflow list section' });
    return t({ message: 'Finished', context: 'workflow list section' });
  };

  const header = (
    <WorkflowsPageHeader params={{}}>
      {/* The same 32px slot and x as the open workflow's back arrow, so the
          word never moves between the two. */}
      <span className="flex h-8 items-center gap-2 px-1">
        <WorkflowIcon size={18} className="shrink-0 text-fg-muted" aria-hidden />
        <h1 className="text-[15px] font-semibold text-fg"><Trans>Workflows</Trans></h1>
      </span>
    </WorkflowsPageHeader>
  );

  if (entriesLoaded && entries.length === 0) {
    return (
      <div className="flex h-full min-h-0 flex-col" data-testid="workflows-list">
        {header}
        <div className="flex flex-1 min-h-0 flex-col items-center justify-center px-8 text-center" data-testid="workflows-empty">
          <NoWorkflowsIllustration />
          <div className="mt-[18px] text-lg font-semibold text-fg"><Trans>No workflows</Trans></div>
          <div className="mt-1.5 max-w-[460px] text-sm text-fg-muted" data-testid="workflows-empty-line">
            <Trans>Linked tasks that run through your board on their own.</Trans>
          </div>
          <NewWorkflowMenu variant="empty" />
          <div className="mt-3 text-sm text-fg-faint" data-testid="workflows-empty-hint">
            <Trans>Or right-click a task and choose New workflow.</Trans>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="workflows-list">
      {header}
      <div className="flex shrink-0 items-center gap-2 px-4 pb-[14px] pt-4" data-testid="workflows-toolbar">
        <ProjectsPicker
          projects={pickerItems}
          openProjectId={openProjectId}
          selectedIds={selectedProjectIds}
          onChange={(projectIds) => setProjectFilter(projectIds.length === allProjectIds.length ? null : projectIds)}
          testIdPrefix="workflows-projects"
          triggerClassName="w-56 shrink-0"
        />
        <div className="relative min-w-0 flex-1">
          <Search size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-fg-muted" aria-hidden />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t`Search workflows`}
            aria-label={t`Search workflows`}
            className="h-8 w-full max-w-sm rounded border border-edge-input bg-surface-control pl-8 pr-2 text-sm text-fg placeholder:text-fg-muted outline-none focus:border-accent"
            data-testid="workflows-search"
          />
        </div>
        <NewWorkflowMenu variant="toolbar" />
      </div>
      {/* The container the columns read their width from: the list, not the window. */}
      <div className="@container flex min-h-0 flex-1 flex-col px-4" data-testid="workflows-columns">
        <div className={`${ROW_GRID} shrink-0 px-[13px] pb-2.5 text-[11px] font-semibold uppercase tracking-wide text-fg-faint`} data-testid="workflows-column-headers">
          <span className={CELL_NAME}><Trans>Name</Trans></span>
          <span className={CELL_PROJECTS}><Trans>Projects</Trans></span>
          <span className={CELL_STATE}><Trans context="workflow list column">State</Trans></span>
          <span className={CELL_PROGRESS}><Trans>Progress</Trans></span>
          <span className={CELL_CREATED}><Trans>Created</Trans></span>
          <span className={CELL_DURATION}><Trans context="workflow list column">Duration</Trans></span>
          <span className={CELL_CHEVRON} aria-hidden />
        </div>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto pb-4" data-testid="workflows-sections">
          {SECTIONS.map(({ state, testId, foldKey }) => {
            const rows = rowsByState.get(state) ?? [];
            if (rows.length === 0) return null;
            return (
              <Section
                key={testId}
                title={sectionTitle(state)}
                testId={testId}
                rows={rows}
                folded={folds[foldKey]}
                searching={searching}
                onToggle={() => useConfigStore.getState().updateConfig({ [foldKey]: !folds[foldKey] })}
                names={names}
                linked={linked}
                now={now}
              />
            );
          })}
        </div>
      </div>
    </div>
  );
}
