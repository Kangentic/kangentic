import { createElement, type ReactNode } from 'react';
import { Bot, CircleArrowUp, Columns3Cog, MessageSquare } from 'lucide-react';
import { useLingui } from '@lingui/react/macro';
import { DataTable, type DataTableColumn, type DataTableColumnGroup } from '../../DataTable';
import { Tooltip } from '../../Tooltip';
import { Pill } from '../../Pill';
import { ToggleSwitch } from '../../settings/shared';
import { ROLE_DEFAULTS, useRegistryIcon } from '../../../utils/swimlane-icons';
import type { SwimlaneRole } from '../../../../shared/types';

/**
 * The board at a glance: one row per column, one cell per setting, read from the
 * live drafts so unsaved edits show. Read-only. Clicking a row opens that
 * column.
 *
 * ONE cell vocabulary, and it is the point of this file. Nothing is ever blank
 * and nothing is a bare glyph; every cell prints the REAL value, and the
 * emphasis says whether anyone changed it:
 *
 *   - changed on this column, or set by the selected Board Profile: the value
 *     in a low-contrast chip
 *   - still what the column came with (or, under a profile, what the column
 *     itself holds): the same word, muted, no chip
 *   - does not apply here: a muted dash with the reason in its tip
 *
 * The word is always the actual value, never a stand-in. Agent, Model, Effort
 * and Permissions read "Default" because that is literally the option their
 * select sits on; an automation count reads "0". That rule is what caught the
 * old Session cells, which printed "Default" for two selects that had no
 * project-default option to sit on.
 *
 * A boolean shows the CONTROL that sets it, not a word: a disabled, read-only
 * `ToggleSwitch` at its value, so the row reads like the card the user set it
 * on. A column that has no such setting at all renders the same muted dash and
 * NOT a ghost switch, because a switch in the off position would claim the
 * setting exists and is off.
 */

/** The names a new board gives its two fixed columns. They are stored, so they stay English. */
const ROLE_COLUMN_NAMES: Record<SwimlaneRole, string> = { todo: 'To Do', done: 'Done' };

/**
 * Does the column's own name already say its role? Then the role pill says
 * nothing more, and beside it the narrow cell cut the name to one letter.
 */
function isNamedForItsRole(name: string, role: SwimlaneRole): boolean {
  return name.trim().toLowerCase() === ROLE_COLUMN_NAMES[role].toLowerCase();
}

/** One value cell: what it says, and whether anyone chose it. */
export interface OverviewValue {
  /** The real value's own wording. Never a stand-in. */
  label: string;
  /**
   * Someone set this on this column, as opposed to it being what the column came
   * with. With a Board Profile selected: the profile sets it on this column.
   */
  changed: boolean;
  /** False when the setting does not exist for this column at all. */
  applicable: boolean;
  /** Why it does not apply. Required when `applicable` is false; becomes the cell's tip. */
  reason?: string;
  /** Hover text when it should say more than `label` (a floating model alias names the version it runs). */
  tip?: string;
  /** A newer version of the value is known, e.g. "Sonnet 5.5" for a column pinned to Sonnet 5. */
  newer?: string;
  /** Drawn before the label in a chip, e.g. the Split icon that leads "Isolated". */
  icon?: ReactNode;
}

/** One boolean cell, rendered as the read-only control that sets it. */
export interface OverviewFlag {
  on: boolean;
  applicable: boolean;
  reason?: string;
  /** Announced name, since a disabled switch has no label beside it. */
  ariaLabel: string;
}

/** One precomputed row for the overview grid (derived from the dialog's drafts). */
export interface OverviewRow {
  id: string;
  name: string;
  color: string;
  icon: string | null;
  role: SwimlaneRole | null;
  dirty: boolean;
  autoSpawn: OverviewFlag;
  agent: OverviewValue;
  model: OverviewValue;
  effort: OverviewValue;
  permission: OverviewValue;
  handoff: OverviewFlag;
  session: OverviewValue;
  oneAtATime: OverviewFlag;
  onEnter: OverviewValue;
  onTurnEnd: OverviewValue;
  onExit: OverviewValue;
}

interface ColumnsOverviewProps {
  rows: OverviewRow[];
  onSelect: (id: string) => void;
}

/**
 * The one renderer for every value cell, so the three states cannot drift column
 * by column. `data-state` is what a spec asserts against.
 *
 * A value that does not fit its column ends in an ellipsis and keeps its whole
 * text in its tip. The cell is `overflow-hidden`, so without the truncate a long
 * value (a permission label, an agent name) was cut mid-glyph with nothing to
 * say anything was missing.
 */
function OverviewCell({ value }: { value: OverviewValue }) {
  if (!value.applicable) {
    // A dash, not an empty cell: an empty cell is indistinguishable from a value
    // that failed to load, and there would be nothing to hover for the reason.
    return (
      <Tooltip label={value.reason ?? ''}>
        <span data-state="not-applicable" className="text-fg-disabled">
          -
        </span>
      </Tooltip>
    );
  }
  if (value.changed) {
    // The pill hangs its 8px padding to the left (`-ml-2`), so its text starts
    // where its header and the plain values in the column do (#872, canvas
    // board F1c): a 2 sits over the 0s beside it.
    return (
      <Tooltip label={value.tip ?? value.label}>
        <span
          data-state="changed"
          className={`-ml-2 inline-flex h-[22px] max-w-full min-w-0 items-center whitespace-nowrap rounded bg-surface-hover/50 px-2 font-medium text-fg${value.icon ? ' gap-1' : ''}`}
        >
          {value.icon}
          <span className="truncate">{value.label}</span>
          <NewerMark newer={value.newer} />
        </span>
      </Tooltip>
    );
  }
  return (
    <Tooltip label={value.tip ?? value.label}>
      <span
        data-state="unchanged"
        className="inline-block max-w-full truncate align-middle text-fg-faint"
      >
        {value.label}
        <NewerMark newer={value.newer} />
      </span>
    </Tooltip>
  );
}

/**
 * A small upgrade mark after a value a newer version has superseded. It is a
 * fixed part of the cell, never a button: the update itself is picking the
 * newer model in the column's own Model field.
 */
function NewerMark({ newer }: { newer?: string }) {
  const { t } = useLingui();
  if (!newer) return null;
  return (
    <Tooltip label={t`${newer} available`}>
      <span
        data-overview-newer
        role="img"
        aria-label={t`${newer} available`}
        className="ml-1 inline-flex flex-shrink-0 align-middle text-fg-faint"
      >
        <CircleArrowUp size={12} />
      </span>
    </Tooltip>
  );
}

/** A boolean cell: the same switch the column page uses, read-only. */
function OverviewToggle({ flag }: { flag: OverviewFlag }) {
  if (!flag.applicable) {
    return (
      <Tooltip label={flag.reason ?? ''}>
        <span data-state="not-applicable" className="text-fg-disabled">
          -
        </span>
      </Tooltip>
    );
  }
  return (
    <span data-state={flag.on ? 'changed' : 'unchanged'}>
      {/* BOTH `disabled` and `readOnly`, and they say different things. This is
          a read-only view, and the user's rule for one is that it carries no
          edit affordances, so a switch that takes a click and silently does
          nothing is the exact thing to avoid: `disabled` is what actually makes
          it inert and skips it in the tab order. `aria-readonly` is then what
          tells a screen reader the value is REAL and worth reading rather than
          unavailable, which is the honest reading of a mirrored setting. */}
      <ToggleSwitch
        checked={flag.on}
        onChange={() => { /* read-only: the column page is the one editing home */ }}
        disabled
        readOnly
        ariaLabel={flag.ariaLabel}
      />
    </span>
  );
}

/**
 * The column's own icon, else its role default, else a dot. Unlike the board's header, a custom icon
 * that does not resolve shows the dot rather than the role default, so a bad name stands out here.
 */
function OverviewColumnIcon({ row }: { row: OverviewRow }) {
  const custom = useRegistryIcon(row.icon);
  const component = row.icon ? custom : (row.role ? ROLE_DEFAULTS[row.role] : undefined);
  if (!component) {
    return <span className="w-2.5 h-2.5 rounded-full flex-shrink-0" style={{ backgroundColor: row.color }} />;
  }
  return createElement(component, { size: 14, strokeWidth: 1.75, style: { color: row.color }, className: 'flex-shrink-0' });
}

export function ColumnsOverview({ rows, onSelect }: ColumnsOverviewProps) {
  const { t } = useLingui();
  // The bands mirror the column page's cards and their order exactly, so "On
  // enter" appears once on the screen and means one thing. Their icons are the
  // same glyphs the SectionCard headers and the rail count use, and they are the
  // only icons in the table.
  const columnGroups: DataTableColumnGroup[] = [
    { label: '', span: 1 },
    { label: t({ message: 'Agent', context: 'board overview group' }), span: 5, icon: <Bot size={12} strokeWidth={1.75} /> },
    { label: t`Sessions`, span: 3, icon: <MessageSquare size={12} strokeWidth={1.75} /> },
    { label: t`Automations`, span: 3, icon: <Columns3Cog size={12} strokeWidth={1.75} /> },
  ];

  // The widths reach the table through DataTable's <colgroup>; a grouped
  // table's first row is the band row, which carries none. They are sized so a
  // realistic per-column setup reads whole at the site's 1600px frame: an agent
  // as long as "GitHub Copilot CLI", a label as long as "Plan (Read-Only)",
  // with room left for a font wider than Segoe UI (the posters are shot on
  // Linux). Conversation is 10% so "Isolated" reads whole beside the Split icon
  // that leads it. Anything longer ellipsizes in OverviewCell.
  const columns: DataTableColumn<OverviewRow>[] = [
    {
      key: 'name',
      label: t({ message: 'Column', context: 'board overview column header' }),
      width: 'w-[11%]',
      render: (row) => (
        <span className="flex items-center gap-2 min-w-0">
          <OverviewColumnIcon row={row} />
          <span className="truncate text-fg">{row.name || t`Untitled`}</span>
          {row.role && !isNamedForItsRole(row.name, row.role) && (
            <Pill size="sm" className="bg-surface-hover/60 text-fg-faint flex-shrink-0">
              {row.role === 'todo' ? t({ message: 'To Do', context: 'column role' }) : t({ message: 'Done', context: 'column role' })}
            </Pill>
          )}
          {row.dirty && (
            <span aria-label={t`unsaved changes`} className="w-1.5 h-1.5 rounded-full bg-accent flex-shrink-0" />
          )}
        </span>
      ),
    },
    { key: 'autoSpawn', label: t({ message: 'Start', context: 'board overview column header' }), width: 'w-[5%]', render: (row) => <OverviewToggle flag={row.autoSpawn} /> },
    { key: 'agent', label: t({ message: 'Agent', context: 'board overview column header' }), width: 'w-[13%]', render: (row) => <OverviewCell value={row.agent} /> },
    { key: 'model', label: t({ message: 'Model', context: 'board overview column header' }), width: 'w-[9%]', render: (row) => <OverviewCell value={row.model} /> },
    { key: 'effort', label: t({ message: 'Effort', context: 'board overview column header' }), width: 'w-[6%]', render: (row) => <OverviewCell value={row.effort} /> },
    { key: 'permission', label: t({ message: 'Permissions', context: 'board overview column header' }), width: 'w-[12%]', render: (row) => <OverviewCell value={row.permission} /> },
    { key: 'handoff', label: t({ message: 'Handoff', context: 'board overview column header' }), width: 'w-[6%]', render: (row) => <OverviewToggle flag={row.handoff} /> },
    { key: 'session', label: t({ message: 'Conversation', context: 'board overview column header' }), width: 'w-[10%]', render: (row) => <OverviewCell value={row.session} /> },
    { key: 'oneAtATime', label: t({ message: 'One at a time', context: 'board overview column header' }), width: 'w-[7%]', render: (row) => <OverviewToggle flag={row.oneAtATime} /> },
    {
      key: 'onEnter',
      label: t`On enter`,
      width: 'w-[7%]',
      render: (row) => <span data-enter={row.onEnter.label}><OverviewCell value={row.onEnter} /></span>,
    },
    {
      key: 'onTurnEnd',
      label: t`On turn end`,
      width: 'w-[8%]',
      render: (row) => <span data-turn-end={row.onTurnEnd.label}><OverviewCell value={row.onTurnEnd} /></span>,
    },
    {
      key: 'onExit',
      label: t`On exit`,
      width: 'w-[6%]',
      render: (row) => <span data-exit={row.onExit.label}><OverviewCell value={row.onExit} /></span>,
    },
  ];

  return (
    <div className="flex-1 min-w-0 flex flex-col">
      <DataTable
        columns={columns}
        columnGroups={columnGroups}
        data={rows}
        rowKey={(row) => row.id}
        onRowClick={(row) => onSelect(row.id)}
        rowTestId="board-manager-overview-row"
      />
    </div>
  );
}
