/**
 * The Workflows page's home: every workflow on every project, Active (draft,
 * running, paused) above Finished, newest first. A row opens that workflow
 * full width on the page; the list is the one way to switch between them.
 *
 * Each section heading folds, and the fold is remembered app-wide
 * (`workflowsActiveFolded` / `workflowsFinishedFolded`). A search shows its
 * matches inside a folded section without changing the fold, so a search never
 * leaves a section folded open after it is cleared.
 *
 * It works with no project open: the page sits above every board.
 */

import { memo, useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Search, Timer, Workflow as WorkflowIcon } from 'lucide-react';
import { plural } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import type { WorkflowListEntry } from '../../../shared/types';
import { useWorkflowStore } from '../../stores/workflow-store';
import { useWorkflowsPageStore } from '../../stores/workflows-page-store';
import { useProjectStore } from '../../stores/project-store';
import { useConfigStore } from '../../stores/config-store';
import { useNow } from '../../hooks/useNow';
import { formatPublishTime } from '../../lib/datetime';
import { formatDuration } from '../../utils/format-session';
import { CountBadge } from '../CountBadge';
import { Tooltip } from '../Tooltip';
import { ProjectsPicker, type ProjectsPickerItem } from '../ProjectsPicker';
import { WorkflowsPageHeader } from './WorkflowsPageHeader';
import { WorkflowProgressPill } from './WorkflowProgressPill';
import { WorkflowStateChip } from './WorkflowStateChip';
import { NewWorkflowMenu } from './NewWorkflowMenu';
import { NoWorkflowsIllustration } from './NoWorkflowsIllustration';
import { WorkflowGlyph } from './WorkflowStrip';

/** Name, projects, progress, state, created: one line per workflow. */
const ROW_GRID = 'grid grid-cols-[minmax(0,1fr)_200px_150px_96px_240px] items-center gap-4';

/** How many project chips a row shows before "+N". */
const SHOWN_PROJECT_CHIPS = 2;

function isActiveEntry(entry: WorkflowListEntry): boolean {
  return entry.summary.workflow.state !== 'done';
}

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

/** The clock a row needs: only a running one moves, so the others skip the tick. */
function rowClock(entry: WorkflowListEntry, now: number): number {
  return entry.summary.workflow.state === 'running' ? now : 0;
}

function ProjectChips({ projectIds, names }: { projectIds: string[]; names: ReadonlyMap<string, string> }) {
  const named = projectIds.map((projectId) => names.get(projectId)).filter((name): name is string => name !== undefined);
  const shown = named.slice(0, SHOWN_PROJECT_CHIPS);
  const hidden = named.slice(SHOWN_PROJECT_CHIPS);
  const hiddenCount = hidden.length;
  return (
    <span className="flex min-w-0 items-center gap-1" data-testid="workflows-row-projects">
      {shown.map((name) => (
        <Tooltip key={name} label={name}>
          <span className="min-w-0 truncate rounded bg-surface-hover/60 px-1.5 py-0.5 text-[11px] text-fg-muted" data-testid="workflows-row-project">{name}</span>
        </Tooltip>
      ))}
      {hiddenCount > 0 && (
        <Tooltip label={hidden.join(', ')}>
          <span className="shrink-0 rounded bg-surface-hover/60 px-1.5 py-0.5 text-[11px] tabular-nums text-fg-muted" data-testid="workflows-row-projects-more">+{hiddenCount}</span>
        </Tooltip>
      )}
    </span>
  );
}

// Memoized: a push keeps each unchanged row's entry (shareEntries), and the
// clock reaches only running rows, so a reload or a tick re-renders the rows
// that changed.
const WorkflowRow = memo(function WorkflowRow({ entry, names, now }: { entry: WorkflowListEntry; names: ReadonlyMap<string, string>; now: number }) {
  const { summary, homeProjectId, projectIds } = entry;
  const { workflow } = summary;
  const spanMs = runSpanMs(entry, now);
  return (
    <button
      type="button"
      onClick={() => useWorkflowsPageStore.getState().openWorkflow(homeProjectId, workflow.id)}
      className={`${ROW_GRID} w-full rounded px-3 py-2 text-left hover:bg-surface-hover/50 focus:outline-none focus-visible:bg-surface-hover/50`}
      data-testid="workflows-row"
      data-workflow-id={workflow.id}
      data-state={workflow.state}
    >
      <span className="flex min-w-0 items-center gap-2">
        <WorkflowGlyph colorSlot={workflow.color_slot} />
        <Tooltip label={workflow.title}>
          <span className="min-w-0 truncate text-sm font-medium text-fg" data-testid="workflows-row-name">{workflow.title}</span>
        </Tooltip>
      </span>
      <ProjectChips projectIds={projectIds} names={names} />
      <span className="flex min-w-0"><WorkflowProgressPill summary={summary} /></span>
      <span className="flex min-w-0"><WorkflowStateChip state={workflow.state} /></span>
      <span className="flex min-w-0 items-center gap-2 text-xs text-fg-tertiary" data-testid="workflows-row-created">
        <span className="w-[118px] shrink-0 truncate tabular-nums">{formatPublishTime(workflow.created_at)}</span>
        {spanMs !== null && (
          <span className="flex min-w-0 items-center gap-1 text-fg-faint tabular-nums" data-testid="workflows-row-duration">
            <Timer size={12} className="shrink-0" aria-hidden />
            {formatDuration(spanMs)}
          </span>
        )}
      </span>
    </button>
  );
});

function Section({ title, testId, entries, folded, searching, onToggle, names, now }: {
  title: string;
  testId: string;
  entries: WorkflowListEntry[];
  folded: boolean;
  /** A search shows its matches through a fold without changing it. */
  searching: boolean;
  onToggle: () => void;
  names: ReadonlyMap<string, string>;
  now: number;
}) {
  const Chevron = folded && !searching ? ChevronRight : ChevronDown;
  const showRows = !folded || searching;
  return (
    <section className="mb-4" data-testid={testId} data-folded={folded ? 'true' : 'false'}>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={showRows}
        className="flex items-center gap-1.5 px-3 py-1 text-xs font-semibold uppercase tracking-wide text-fg-muted hover:text-fg"
        data-testid={`${testId}-toggle`}
      >
        <Chevron size={13} className="shrink-0" aria-hidden />
        <span>{title}</span>
        <CountBadge count={entries.length} variant="tinted" size="pill" className="text-fg-muted" testId={`${testId}-count`} />
      </button>
      {showRows && entries.map((entry) => (
        <WorkflowRow key={`${entry.homeProjectId}:${entry.summary.workflow.id}`} entry={entry} names={names} now={rowClock(entry, now)} />
      ))}
    </section>
  );
}

export function WorkflowsListBody() {
  const { t } = useLingui();
  const entries = useWorkflowStore((state) => state.entries);
  const entriesLoaded = useWorkflowStore((state) => state.entriesLoaded);
  const projects = useProjectStore((state) => state.projects);
  const openProjectId = useProjectStore((state) => state.currentProject?.id ?? null);
  const activeFolded = useConfigStore((state) => state.config.workflowsActiveFolded === true);
  const finishedFolded = useConfigStore((state) => state.config.workflowsFinishedFolded === true);
  const [query, setQuery] = useState('');
  // Null is every project. The picker's own None needs a set, so the first
  // change from the picker makes it one.
  const [projectFilter, setProjectFilter] = useState<string[] | null>(null);
  // A running row's duration keeps up while the page shows.
  const hasRunning = entries.some((entry) => entry.summary.workflow.state === 'running');
  const now = useNow(30_000, hasRunning);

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
  const visible = useMemo(() => entries.filter((entry) => {
    if (liveFilter && !entry.projectIds.some((projectId) => liveFilter.includes(projectId))) return false;
    if (!searching) return true;
    return entry.summary.workflow.title.toLowerCase().includes(trimmedQuery);
  }), [entries, liveFilter, searching, trimmedQuery]);
  const active = useMemo(() => visible.filter(isActiveEntry).sort(newestFirst), [visible]);
  const finished = useMemo(() => visible.filter((entry) => !isActiveEntry(entry)).sort(newestFirst), [visible]);

  const setFold = (key: 'workflowsActiveFolded' | 'workflowsFinishedFolded', folded: boolean): void => {
    useConfigStore.getState().updateConfig({ [key]: folded });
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
      <div className="flex shrink-0 items-center gap-2 px-4 py-2" data-testid="workflows-toolbar">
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
      <div className={`${ROW_GRID} shrink-0 border-b border-edge px-7 pb-1.5 text-[11px] font-semibold uppercase tracking-wide text-fg-faint`}>
        <span><Trans>Name</Trans></span>
        <span><Trans>Projects</Trans></span>
        <span><Trans>Progress</Trans></span>
        <span><Trans context="workflow list column">State</Trans></span>
        <span><Trans>Created</Trans></span>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 pt-3" data-testid="workflows-sections">
        <Section
          title={t({ message: 'Active', context: 'workflow list section' })}
          testId="workflows-active"
          entries={active}
          folded={activeFolded}
          searching={searching}
          onToggle={() => setFold('workflowsActiveFolded', !activeFolded)}
          names={names}
          now={now}
        />
        <Section
          title={t({ message: 'Finished', context: 'workflow list section' })}
          testId="workflows-finished"
          entries={finished}
          folded={finishedFolded}
          searching={searching}
          onToggle={() => setFold('workflowsFinishedFolded', !finishedFolded)}
          names={names}
          now={now}
        />
      </div>
    </div>
  );
}
