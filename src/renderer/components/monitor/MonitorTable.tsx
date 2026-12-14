import { useMemo } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { DEFAULT_PERMISSIONS, getPermissionLabel } from '../../../shared/types';
import type { AgentDetectionInfo, MonitorSessionRow } from '../../../shared/types';
import { DataTable, type DataTableColumn } from '../DataTable';
import { ElapsedTime } from '../terminal/ElapsedTime';
import { ActivityCellContent } from '../board/ActivityCellContent';
import { AutomationsDisabledGlyph, useAutomationsPausedText } from '../board/AutomationsDisabledStrip';
import { TicketNumber } from '../board/task-card-view';
import { Tooltip } from '../Tooltip';
import { WorkflowGlyph } from '../workflows/WorkflowStrip';
import { agentDisplayName } from '../../utils/agent-display-name';
import { modelRowLabel } from '../../utils/format-tokens';
import { useConfigStore } from '../../stores/config-store';
import { monitorActivitySortValue } from './monitor-view-model';
import { useMonitorActivityLine } from './useMonitorActivityLine';

/**
 * The dense layout: one line per session, sortable, in the shared DataTable.
 *
 * Every column but Task has a fixed width, measured on the widest value it
 * holds, and Task takes what is left. An even split under `table-fixed` left
 * wide gaps between the short columns while the Activity text was cut at the
 * right edge. As the table narrows, columns step out in three tiers, read off
 * the Monitor's `@container` (the table's own width, so the pop-out and an open
 * sidebar lay out by the room they have): below 1560px Agent, Effort and Project,
 * below 1300px Automations and Workflow, below 1040px Permission and Model. At
 * the 964px window floor Task, Column, Runtime, Context and Activity remain,
 * with nothing cut. Each class is a complete literal, since Tailwind scans
 * source text.
 *
 * Sorting here is the table's own column sort, which intentionally overrides the
 * toolbar's sort while this layout is active - clicking a header should do what
 * it says.
 */

/** The Activity cell: the session's mark, calm text and wait chip. */
function MonitorActivityCell({ row }: { row: MonitorSessionRow }) {
  const { line, now } = useMonitorActivityLine(row);
  return <ActivityCellContent line={line} now={now} testId="monitor-table-activity" />;
}

/** The installed agents by name, built once per list so each cell is a map lookup. */
type AgentsByName = ReadonlyMap<string, AgentDetectionInfo>;

function agentInfoFor(agentsByName: AgentsByName, agentName: string | null): AgentDetectionInfo | undefined {
  return agentName ? agentsByName.get(agentName) : undefined;
}

/*
 * Agent, Model and Permission in the Column Manager's words (its overview table
 * computes them in `BoardManagerDialog`): the adapter's own display name, the
 * model's display name, and the agent's own permission label. Each agent words
 * its modes differently, so the lookup is per row. The list arrives from the
 * config store; before it loads, permission falls back to the default list.
 */
function agentLabel(agentsByName: AgentsByName, row: MonitorSessionRow): string {
  return agentInfoFor(agentsByName, row.agentName)?.displayName ?? agentDisplayName(row.agentName);
}

function modelLabel(agentsByName: AgentsByName, row: MonitorSessionRow): string | null {
  if (!row.modelDisplayName) return null;
  return modelRowLabel(row.modelDisplayName, agentInfoFor(agentsByName, row.agentName)?.capabilities?.modelDisplayNames ?? {});
}

function permissionLabel(agentsByName: AgentsByName, row: MonitorSessionRow): string | null {
  if (!row.permissionMode) return null;
  const permissions = agentInfoFor(agentsByName, row.agentName)?.permissions ?? DEFAULT_PERMISSIONS;
  return getPermissionLabel(permissions, row.permissionMode);
}

/**
 * The Automations column's sort: held tasks first, then the rest, and a Command
 * Terminal (no task, so no automations) last with the other blanks.
 */
function automationsSortValue(row: MonitorSessionRow): number | null {
  if (row.isCommandTerminal) return null;
  return row.automationsDisabled ? 0 : 1;
}

/** The Automations cell of a held task: the Column Manager's chip, with the mark's tip. */
function AutomationsPausedChip() {
  const { tip } = useAutomationsPausedText();
  return (
    <Tooltip label={tip}>
      <span
        className="inline-flex h-[22px] max-w-full min-w-0 items-center gap-1 whitespace-nowrap rounded bg-surface-hover/50 px-2 font-medium text-fg"
        data-testid="monitor-table-automations-disabled"
      >
        <AutomationsDisabledGlyph />
        <span className="truncate"><Trans context="automations state">Paused</Trans></span>
      </span>
    </Tooltip>
  );
}

/** A cell value, or the Column Manager's faint "Default" where the agent's own default applies. */
function ValueOrDefault({ value }: { value: string | null }) {
  return value === null
    ? <span className="truncate block text-fg-faint"><Trans context="Default value">Default</Trans></span>
    : <span className="truncate block text-fg-muted">{value}</span>;
}

export function MonitorTable({
  rows, onOpen, hideProjectColumn = false,
}: {
  rows: MonitorSessionRow[];
  onOpen: (row: MonitorSessionRow) => void;
  /** Set when the tables are already grouped BY project, where a Project column
   *  would just repeat the group's own heading on every row. */
  hideProjectColumn?: boolean;
}) {
  const { t } = useLingui();
  const agentList = useConfigStore((state) => state.agentList);
  const showTaskNumbers = useConfigStore((state) => state.config.showTaskNumbers);
  const agentsByName = useMemo<AgentsByName>(
    () => new Map(agentList.map((agent) => [agent.name, agent])),
    [agentList],
  );
  const columns = useMemo<DataTableColumn<MonitorSessionRow>[]>(() => [
    ...(hideProjectColumn ? [] : [{
      key: 'project',
      label: t`Project`,
      width: 'w-[140px] hidden @[1560px]:table-cell',
      sortValue: (row: MonitorSessionRow) => row.projectName,
      render: (row: MonitorSessionRow) => <span className="truncate block text-fg-muted">{row.projectName}</span>,
    }]),
    {
      key: 'task',
      label: t`Task`,
      sortValue: (row) => row.taskTitle,
      render: (row) => (
        <span className="flex items-center gap-1.5 min-w-0">
          {/* Gated on the Ticket Numbers setting, as the card and the list row are. */}
          {showTaskNumbers && row.displayId !== null && (
            <TicketNumber displayId={row.displayId} testId="monitor-table-display-id" className="select-text" />
          )}
          <span className="truncate text-fg">{row.taskTitle}</span>
        </span>
      ),
    },
    {
      key: 'column',
      label: t`Column`,
      width: 'w-[112px]',
      sortValue: (row) => row.columnName,
      render: (row) => <span className="truncate block text-fg-muted">{row.columnName}</span>,
    },
    {
      // No track here: the Column cell beside it already says where the task is.
      key: 'workflow',
      label: t`Workflow`,
      width: 'w-[150px] hidden @[1300px]:table-cell',
      sortValue: (row) => row.workflow?.title ?? null,
      render: (row) => (row.workflow
        ? (
          <span className="flex items-center gap-[5px] min-w-0 text-fg-muted" data-testid="monitor-table-workflow">
            <WorkflowGlyph colorSlot={row.workflow.colorSlot} />
            <span className="truncate">{row.workflow.title}</span>
          </span>
        )
        : <span className="text-fg-faint">-</span>),
    },
    {
      // Paused is the non-default value, so it gets the Column Manager's chip
      // for a value set on purpose; On stays its faint, inherited text.
      key: 'automations',
      label: t`Automations`,
      width: 'w-[112px] hidden @[1300px]:table-cell',
      sortValue: automationsSortValue,
      render: (row) => {
        if (row.isCommandTerminal) return <span className="text-fg-disabled">-</span>;
        if (row.automationsDisabled) return <AutomationsPausedChip />;
        return <span className="truncate block text-fg-faint"><Trans context="automations state">On</Trans></span>;
      },
      headerTip: t`Whether the column's automations run for the task`,
    },
    {
      key: 'agent',
      label: t`Agent`,
      width: 'w-[116px] hidden @[1560px]:table-cell',
      sortValue: (row) => agentLabel(agentsByName, row),
      render: (row) => <span className="truncate block text-fg-muted">{agentLabel(agentsByName, row)}</span>,
    },
    {
      key: 'model',
      label: t`Model`,
      width: 'w-[104px] hidden @[1040px]:table-cell',
      sortValue: (row) => modelLabel(agentsByName, row),
      render: (row) => <ValueOrDefault value={modelLabel(agentsByName, row)} />,
    },
    {
      key: 'effort',
      label: t`Effort`,
      width: 'w-[80px] hidden @[1560px]:table-cell',
      sortValue: (row) => row.effort,
      render: (row) => <ValueOrDefault value={row.effort} />,
      headerTip: t`Reasoning effort the session is running with`,
    },
    {
      key: 'permission',
      label: t`Permission`,
      width: 'w-[140px] hidden @[1040px]:table-cell',
      sortValue: (row) => permissionLabel(agentsByName, row),
      render: (row) => <ValueOrDefault value={permissionLabel(agentsByName, row)} />,
      headerTip: t`Permission mode the session was spawned under`,
    },
    {
      key: 'runtime',
      label: t`Runtime`,
      width: 'w-[88px]',
      align: 'right',
      sortValue: (row) => Date.parse(row.startedAt) || 0,
      render: (row) => (row.status === 'exited'
        ? <span className="text-fg-faint">-</span>
        : <ElapsedTime startedAt={row.startedAt} className="tabular-nums text-fg-muted" />),
    },
    {
      key: 'context',
      label: t`Context`,
      width: 'w-[80px]',
      align: 'right',
      sortValue: (row) => row.contextPercent ?? -1,
      render: (row) => (row.contextPercent === null
        ? <span className="text-fg-faint">-</span>
        : <span className="tabular-nums text-fg-muted">{Math.round(row.contextPercent)}%</span>),
    },
    {
      key: 'activity',
      label: t({ message: 'Activity', context: 'activity column' }),
      width: 'w-[280px]',
      // By state, waits first and the oldest wait on top, rather than by text.
      sortValue: (row) => monitorActivitySortValue(row),
      initialSortDirection: 'asc',
      render: (row) => <MonitorActivityCell row={row} />,
      headerTip: t`What the agent is doing, or how long it has waited on you`,
    },
  // `agentsByName` is a dependency: the labels change once the list loads, which
  // a popped-out monitor does after mount.
  ], [hideProjectColumn, agentsByName, showTaskNumbers, t]);

  return (
    <DataTable
      columns={columns}
      data={rows}
      rowKey={(row) => row.sessionId}
      onRowClick={onOpen}
      rowTestId="monitor-table-row"
      emptyMessage={t`No sessions match the current filters.`}
      virtualized
    />
  );
}
