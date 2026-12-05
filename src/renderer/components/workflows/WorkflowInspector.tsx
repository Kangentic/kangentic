import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, CircleCheckBig, Folder, Layers, Plus, SquareTerminal, Workflow as WorkflowIcon, X } from 'lucide-react';
import { Trans, useLingui } from '@lingui/react/macro';
import type { PlanApproval, Task, WorkflowBoardEnds, WorkflowDetail, WorkflowJoinCandidate, WorkflowRouteStep, WorkflowViewTask } from '../../../shared/types';
import { useWorkflowStore } from '../../stores/workflow-store';
import { FIELD_CONTROL_CLASS } from '../Field';
import { WORKFLOW_REFUSAL_MESSAGES } from '../../../shared/workflow-refusals';
import { translateText } from '../../i18n/translate';
import { agentCannotApprovePlans, normalizeTaskPlanApproval, taskPlanApprovalTip } from '../../../shared/plan-approval';
import { formatDateTime, formatRelativeTime } from '../../lib/datetime';
import { ColumnGlyph } from '../../utils/swimlane-icons';
import { usePopoverPosition } from '../../hooks/usePopoverPosition';
import { ActivityMark } from '../ActivityMark';
import { CountBadge } from '../CountBadge';
import { Tooltip } from '../Tooltip';
import { tipLabel } from '../../utils/tooltip';
import { OverlayPopover } from '../OverlayPopover';
import { ToggleSwitch } from '../settings/shared';
import { InfoTip } from '../settings/settings-card';
import { SegmentedControl, type SegmentedControlOption } from '../SegmentedControl';
import { useTaskCardViewModel } from '../board/task-card-view';
import { formatActivityReasonText } from '../board/activity-reason-text';
import {
  addBlockerRefusal,
  blockerCandidates,
  findTask,
  otherBoardDoneColor,
  removeRefusal,
  runOrder,
  stepRefusal,
  toggledRoute,
  unlinkRefusal,
  workflowColor,
} from './workflow-graph';
import { isAtToDo } from './workflow-track';
import { WorkflowStateChip } from './WorkflowPicker';

/**
 * The Workflows inspector, always open so the canvas never shifts. A workflow
 * opens with its first task selected (the view picks it), so the panel usually
 * shows a task: its route as a rail of steps, what it waits for, what waits
 * for it, and its two actions in the footer. With no task selected (Escape, a
 * click on empty canvas, or a workflow with no tasks yet) it shows the run
 * order: every task, grouped by when it can start, each row selecting its
 * card. There is no "Select a task" prompt (Final 4).
 *
 * Every control is always drawn. One that cannot act is disabled with the
 * reason main would refuse it with (`WORKFLOW_REFUSALS`, through
 * `workflow-graph.ts`), so a control never comes and goes with state.
 *
 * Task detail's workflow panel is this same component (`variant:
 * 'taskDetail'`): no task header (the window has one), the workflow's own row
 * on top, and Open workflow where the inspector has Open task.
 */

export const INSPECTOR_WIDTH = 380;

const DONE_COLOR = 'var(--color-active)';
const RAIL_DONE = 'color-mix(in srgb, var(--color-active) 55%, transparent)';
const RAIL_AHEAD = 'var(--color-edge)';

function tint(color: string, percent: number): string {
  return `color-mix(in srgb, ${color} ${percent}%, transparent)`;
}

/** The card's own Active / Idle mark: a status, not a button. */
function TaskActivityMark({ task, size }: { task: Task; size: number }) {
  const { t } = useLingui();
  const view = useTaskCardViewModel(task);
  if (view.isThinking) {
    const activeLabel = t({ message: 'Active', context: 'task activity' });
    return (
      <Tooltip label={activeLabel}>
        <span className="inline-flex shrink-0 text-active" role="img" aria-label={activeLabel}><ActivityMark mark="agent-working" size={size} /></span>
      </Tooltip>
    );
  }
  if (view.isIdle) {
    // A wait names what it waits for, as the board card's tip does ("Asking
    // you a question for 2m"); a finished turn, or a wait whose reason has not
    // arrived, keeps the plain label.
    const waitReason = view.activityMark !== 'agent-idle' && view.activityReason ? view.activityReason : null;
    const idleLabel = waitReason ? formatActivityReasonText(waitReason) : t({ message: 'Idle', context: 'task activity' });
    return (
      <Tooltip label={idleLabel}>
        <span className="inline-flex shrink-0 text-attention" role="img" aria-label={idleLabel}><ActivityMark mark={view.activityMark} size={size} /></span>
      </Tooltip>
    );
  }
  return null;
}

function SectionHeading({ children, count, trailing }: { children: React.ReactNode; count?: number; trailing?: React.ReactNode }) {
  return (
    <div className="flex items-center gap-2 mb-2.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-fg-faint">
      {children}
      {/* Tinted from the heading's faint tone. `tracking-normal` keeps the
          heading's letter-spacing off the digits. */}
      {count !== undefined && (
        <CountBadge count={count} variant="tinted" size="pill" className="tracking-normal" />
      )}
      {trailing}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Route
// ---------------------------------------------------------------------------

function RailNode({ kind, color }: { kind: 'done' | 'current' | 'ahead' | 'end' | null; color: string }) {
  if (kind === 'done') {
    return (
      <span className="inline-flex items-center justify-center w-4 h-4 rounded-full text-surface" style={{ background: DONE_COLOR }}>
        <Check size={10} strokeWidth={3.5} />
      </span>
    );
  }
  if (kind === 'current') {
    return (
      <span className="inline-flex items-center justify-center w-4 h-4 rounded-full bg-surface-raised" style={{ boxShadow: `inset 0 0 0 2px ${color}, 0 0 0 3px ${tint(color, 22)}` }}>
        <span className="w-1.5 h-1.5 rounded-full" style={{ background: color }} />
      </span>
    );
  }
  if (kind === 'ahead') return <span className="w-2.5 h-2.5 rounded-full bg-surface-raised" style={{ boxShadow: 'inset 0 0 0 2px var(--color-edge-input)' }} />;
  if (kind === 'end') return <span className="w-3 h-3 rounded-full bg-surface-raised" style={{ boxShadow: `inset 0 0 0 2px ${color}` }} />;
  return null;
}

function Rail({ above, below, aboveColor, belowColor, node }: { above: boolean; below: boolean; aboveColor: string; belowColor: string; node: React.ReactNode }) {
  return (
    <span className="relative self-stretch w-4 shrink-0 flex items-center justify-center">
      {above && <span className="absolute left-[7px] top-0 h-1/2 w-0.5" style={{ background: aboveColor }} />}
      {below && <span className="absolute left-[7px] top-1/2 bottom-0 w-0.5" style={{ background: belowColor }} />}
      <span className="relative inline-flex">{node}</span>
    </span>
  );
}

/**
 * One end of the rail: the board's To Do column on top, its Done column at the
 * bottom. Locked on, since every route starts and ends there. Current while the
 * task is at that end; otherwise To Do reads as left behind and Done as ahead.
 */
function EndRow({ end, current, color, icon, name }: {
  end: 'todo' | 'done';
  current: boolean;
  color: string;
  icon: string | null;
  name: string;
}) {
  const { t } = useLingui();
  const rail = end === 'todo'
    ? <Rail above={false} below aboveColor={RAIL_AHEAD} belowColor={current ? RAIL_AHEAD : RAIL_DONE} node={<RailNode kind={current ? 'current' : 'done'} color={color} />} />
    : <Rail above below={false} aboveColor={current ? RAIL_DONE : RAIL_AHEAD} belowColor={RAIL_AHEAD} node={<RailNode kind={current ? 'current' : 'end'} color={color} />} />;
  const elsewhereState = end === 'todo' ? 'done' : 'ahead';
  return (
    <div
      className="flex items-center gap-2.5 w-full h-[34px] px-2 rounded-md text-[13px]"
      style={current ? { background: tint(color, 10) } : undefined}
      data-testid={`workflow-route-${end}`}
      data-step-state={current ? 'current' : elsewhereState}
    >
      {rail}
      <ColumnGlyph column={{ icon, role: end }} size={14} color={color} />
      <Tooltip label={name}>
        <span className="flex-1 min-w-0 truncate text-fg-secondary">{name}</span>
      </Tooltip>
      <span className="flex items-center gap-6">
        <span className={ROUTE_CELL_CLASS}>
          <ToggleSwitch
            checked
            onChange={() => undefined}
            disabled
            disabledReason={end === 'todo' ? t`Every route starts in ${name}` : t`Every route ends in ${name}`}
            ariaLabel={name}
          />
        </span>
        {/* No Wait here: a card waits in To Do until it starts, and Done ends it. */}
        <span className={ROUTE_CELL_CLASS} aria-hidden="true" />
      </span>
    </div>
  );
}

/** One of the route's two control columns, Run and Wait, so the header labels sit over their controls. */
const ROUTE_CELL_CLASS = 'flex w-11 shrink-0 justify-center';

/** The Run and Wait headings over the route's controls, each with its tip. */
function RouteColumnsHeader() {
  const { t } = useLingui();
  const runLabel = t({ message: 'Run', context: 'workflow route column' });
  const waitLabel = t({ message: 'Wait', context: 'workflow route column' });
  return (
    <div className="flex items-center justify-end h-6 px-2 text-xs text-fg-muted" data-testid="workflow-route-columns">
      <span className="flex items-center gap-6">
        <span className={`${ROUTE_CELL_CLASS} items-center gap-1`}>
          {runLabel}
          <InfoTip label={runLabel} text={t`Off skips this column.`} />
        </span>
        <span className={`${ROUTE_CELL_CLASS} items-center gap-1`}>
          {waitLabel}
          <InfoTip label={waitLabel} text={t`When its agent is done, the card waits for you.`} />
        </span>
      </span>
    </div>
  );
}

/**
 * A step's Wait checkbox (#1333). It takes its own click, so it never flips
 * the row's Run switch. A column whose own rows make it a person's gate (a
 * Board Wait) is checked and locked; a skipped step has nothing to wait in.
 */
function WaitCheckbox({ step, refusal, onToggle }: {
  step: WorkflowRouteStep;
  refusal: string | null;
  onToggle: (step: WorkflowRouteStep) => void;
}) {
  const { t } = useLingui();
  const columnName = step.name;
  const reason = step.wait === 'board'
    ? translateText(WORKFLOW_REFUSAL_MESSAGES.boardWait(columnName))
    : step.state === 'skipped'
      ? translateText(WORKFLOW_REFUSAL_MESSAGES.waitSkipped(columnName))
      : refusal;
  const disabled = reason !== null;
  return (
    <Tooltip label={reason ?? ''}>
      {/* The span takes the hover a disabled input does not, and stops the
          click before the row reads it as a Run toggle. */}
      <span className={`${ROUTE_CELL_CLASS} items-center h-5`} onClick={(event) => event.stopPropagation()}>
        <input
          type="checkbox"
          checked={step.wait !== null}
          disabled={disabled}
          onChange={() => onToggle(step)}
          aria-label={t`Wait in ${columnName}`}
          className={`accent-accent ${disabled ? 'opacity-60 cursor-not-allowed pointer-events-none' : 'cursor-pointer'}`}
          data-testid={`workflow-route-wait-${step.swimlaneId}`}
          data-wait={step.wait ?? 'none'}
        />
      </span>
    </Tooltip>
  );
}

/**
 * The task's journey as a rail, the same stops its card's track draws
 * (sign-off T2, 2026-10-07): the board's To Do column, one row per route
 * column (a skipped one struck through, with its switch off), the board's Done
 * column. To Do and Done are locked on: every route starts and ends there.
 */
function RouteRows({ task, held, onToggle, onToggleWait, doneColumnColor, ends }: {
  task: WorkflowViewTask;
  held: boolean;
  onToggle: (step: WorkflowRouteStep) => void;
  onToggleWait: (step: WorkflowRouteStep) => void;
  doneColumnColor: string;
  ends: WorkflowBoardEnds | null;
}) {
  const { t } = useLingui();
  const steps = task.steps;
  const firstOn = steps.findIndex((step) => step.state !== 'skipped');
  // The furthest row the task has reached: its current column, every row for a
  // task in Done, none before it starts. The rail is green up to there.
  const reached = task.place === 'done'
    ? steps.length - 1
    : steps.findIndex((step) => step.state === 'current');
  const todo = ends?.todo ?? null;
  // With a To Do row on top the rail runs through every row, the skipped ones
  // before the first column on the route included.
  const railFrom = todo ? 0 : firstOn;
  return (
    <div className="-mx-2">
      <RouteColumnsHeader />
      {todo && (
        <EndRow end="todo" current={isAtToDo(task.place)} color={todo.color ?? 'var(--color-fg-faint)'} icon={todo.icon} name={todo.name} />
      )}
      {steps.map((step, index) => {
        const on = step.state !== 'skipped';
        const refusal = held ? translateText(WORKFLOW_REFUSAL_MESSAGES.agentWorking) : stepRefusal(task, index);
        // Named, so the translator reads {stepName}, not a member expression.
        const stepName = step.name;
        const toggleLabel = on ? t`Skip ${stepName}` : t`Include ${stepName}`;
        const color = step.color ?? 'var(--color-fg-faint)';
        const kind = !on ? null : step.state === 'done' ? 'done' : step.state === 'current' ? 'current' : 'ahead';
        const interactive = refusal === null;
        const finished = step.state === 'done' && step.finishedAt;
        return (
          // A click anywhere on a live row flips it, as on a settings row; the
          // switch is the keyboard's way to it, so the row is not a second control.
          <div
            key={step.swimlaneId}
            onClick={interactive ? () => onToggle(step) : undefined}
            className={`flex items-center gap-2.5 w-full h-[34px] px-2 rounded-md text-[13px] text-left select-none ${interactive ? 'cursor-pointer hover:bg-surface-hover/40' : ''}`}
            style={step.state === 'current' ? { background: tint(color, 10) } : undefined}
            data-testid="workflow-route-row"
            data-step-state={step.state}
          >
            <Rail
              above={railFrom >= 0 && (index > railFrom || (todo !== null && index === 0))}
              below={railFrom >= 0 && index >= railFrom}
              aboveColor={index <= reached ? RAIL_DONE : RAIL_AHEAD}
              belowColor={index < reached ? RAIL_DONE : RAIL_AHEAD}
              node={<RailNode kind={kind} color={color} />}
            />
            <ColumnGlyph column={{ icon: step.icon, role: null }} size={14} color={on ? color : 'var(--color-fg-disabled)'} />
            <Tooltip label={step.name}>
              <span className={`flex-1 min-w-0 truncate ${on ? 'text-fg-secondary' : 'text-fg-faint line-through decoration-fg-faint decoration-[1.5px]'}`}>{step.name}</span>
            </Tooltip>
            {finished && (
              <Tooltip label={formatDateTime(step.finishedAt!)}>
                <span className="shrink-0 text-xs text-fg-faint whitespace-nowrap">
                  {formatRelativeTime(step.finishedAt!)}
                </span>
              </Tooltip>
            )}
            <span className="flex items-center gap-6">
              <span className={ROUTE_CELL_CLASS} onClick={(event) => event.stopPropagation()}>
                <ToggleSwitch
                  checked={on}
                  onChange={() => onToggle(step)}
                  disabled={!interactive}
                  tip={toggleLabel}
                  disabledReason={refusal ?? undefined}
                  ariaLabel={toggleLabel}
                  testId={`workflow-route-switch-${step.swimlaneId}`}
                />
              </span>
              <WaitCheckbox step={step} refusal={refusal} onToggle={onToggleWait} />
            </span>
          </div>
        );
      })}
      <EndRow end="done" current={task.place === 'done'} color={doneColumnColor} icon={ends?.done?.icon ?? null} name={ends?.done?.name ?? t({ message: 'Done', context: 'column role' })} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------

/** Where a linked task is, as its card strip names it: To Do until it starts, its column while it works. */
/** A row's column: a started task's column with its glyph, or To Do when `column` is null. */
function ColumnLabel({ column, projectName }: {
  column: { name: string; color: string | null; icon: string | null } | null;
  projectName: string | null;
}) {
  const { t } = useLingui();
  const prefix = projectName ? `${projectName} / ` : '';
  if (column) {
    return (
      <span className="inline-flex items-center gap-1 text-xs text-fg-muted">
        <ColumnGlyph column={{ icon: column.icon, role: null }} size={11} color={column.color} />
        {prefix}{column.name}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 text-xs text-fg-muted">
      <Layers size={11} strokeWidth={1.75} className="text-fg-faint" />
      {prefix}{t({ message: 'To Do', context: 'column role' })}
    </span>
  );
}

function LinkColumn({ task, projectName }: { task: WorkflowViewTask; projectName: string | null }) {
  const current = task.steps.find((step) => step.state === 'current');
  return <ColumnLabel column={task.place === 'working' && current ? current : null} projectName={projectName} />;
}

function LinkRow({ linked, projectName, removeRefusal, onSelect, onRemove }: {
  linked: WorkflowViewTask;
  projectName: string | null;
  removeRefusal: string | null;
  onSelect: () => void;
  onRemove: () => void;
}) {
  const { t } = useLingui();
  const removeLinkLabel = t`Remove link`;
  const number = linked.displayId ? <span className="shrink-0 font-mono text-xs text-fg-muted" data-testid="workflow-link-number">#{linked.displayId}</span> : null;
  return (
    <div className="flex items-stretch min-h-9 border border-edge/60 rounded-md bg-surface/35 overflow-hidden" data-testid="workflow-link-row" data-task-key={linked.key}>
      <button type="button" onClick={onSelect} className="flex-1 min-w-0 flex flex-col justify-center gap-0.5 px-2.5 py-1.5 text-left hover:bg-surface-hover/30 transition-colors">
        {linked.place === 'done' ? (
          <span className="flex items-center gap-2 min-w-0">
            <CircleCheckBig size={14} strokeWidth={1.75} className="shrink-0" style={{ color: DONE_COLOR }} />
            <span className="flex-1 min-w-0 truncate text-[13px] font-medium text-fg" data-testid="workflow-link-title">{linked.title}</span>
            {number}
          </span>
        ) : (
          <>
            <span className="flex items-baseline gap-2 min-w-0">
              <span className="flex-1 min-w-0 truncate text-[13px] font-medium text-fg" data-testid="workflow-link-title">{linked.title}</span>
              {number}
            </span>
            <LinkColumn task={linked} projectName={projectName} />
          </>
        )}
      </button>
      <Tooltip label={tipLabel({ disabled: removeRefusal !== null, disabledReason: removeRefusal, tip: removeLinkLabel })}>
        <button
          type="button"
          onClick={onRemove}
          disabled={removeRefusal !== null}
          aria-label={removeLinkLabel}
          className="w-9 shrink-0 flex items-center justify-center border-l border-edge/60 text-fg-muted enabled:hover:text-fg enabled:hover:bg-surface-hover/40 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
          data-testid="workflow-unlink"
        >
          <X size={14} />
        </button>
      </Tooltip>
    </div>
  );
}

/** Does a row match what was typed in Find: its title, or its number with or without `#`? */
function matchesFind(query: string, title: string, displayId: number | null): boolean {
  const wanted = query.trim().toLowerCase();
  if (!wanted) return true;
  if (title.toLowerCase().includes(wanted)) return true;
  const number = wanted.replace(/^#/, '');
  return displayId !== null && number.length > 0 && String(displayId).startsWith(number);
}

/** A board task's column, as `LinkColumn` draws a workflow task's. */
function CandidateColumn({ candidate, projectName }: { candidate: WorkflowJoinCandidate; projectName: string | null }) {
  return <ColumnLabel column={candidate.place === 'working' ? candidate.column : null} projectName={projectName} />;
}

const ADD_BLOCKER_ROW_CLASS = 'flex flex-col gap-0.5 w-full px-2.5 py-1.5 rounded text-left hover:bg-surface-hover/60';

/**
 * The dashed Add blocker button and its list of what this task can wait for:
 * the workflow's own tasks, then under a divider the tasks on this task's
 * board outside the workflow. Picking one of those makes it wait for that
 * task, which joins the workflow where it is. Find narrows both lists.
 */
function AddBlocker({ detail, task, refusal, onAdd, projectNameOf }: {
  detail: WorkflowDetail;
  task: WorkflowViewTask;
  refusal: string | null;
  onAdd: (blockerKey: string) => void;
  projectNameOf: (viewTask: WorkflowViewTask) => string | null;
}) {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  // The board's tasks outside the workflow, read when the menu opens; null until they arrive.
  const [boardTasks, setBoardTasks] = useState<WorkflowJoinCandidate[] | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const candidates = useMemo(() => (open ? blockerCandidates(detail, task.key) : []), [open, detail, task.key]);
  const shownMembers = candidates.filter((candidate) => matchesFind(query, candidate.title, candidate.displayId));
  const shownBoardTasks = (boardTasks ?? []).filter((candidate) => matchesFind(query, candidate.title, candidate.displayId));
  const { style, placement } = usePopoverPosition(triggerRef, menuRef, open, { mode: 'dropdown', strategy: 'fixed', matchTriggerWidth: true });
  const homeProjectId = detail.homeProjectId;
  const workflowId = detail.workflow.id;
  const boardProjectId = task.projectId;
  const boardName = projectNameOf(task);

  useEffect(() => {
    if (!open) return;
    let current = true;
    void useWorkflowStore.getState().listJoinCandidates(homeProjectId, workflowId, boardProjectId).then((found) => {
      if (current) setBoardTasks(found);
    });
    return () => { current = false; };
  }, [open, homeProjectId, workflowId, boardProjectId]);

  useEffect(() => {
    if (!open) return;
    const handleMouseDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      setOpen(false);
    };
    document.addEventListener('mousedown', handleMouseDown, true);
    document.addEventListener('keydown', handleEscape, true);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown, true);
      document.removeEventListener('keydown', handleEscape, true);
    };
  }, [open]);

  return (
    <>
      <Tooltip label={tipLabel({ disabled: refusal !== null, disabledReason: refusal, tip: t`Make this task wait for another` })} enabled={!open}>
        <button
          ref={triggerRef}
          type="button"
          onClick={() => {
            // Each open starts with an empty Find and reads the board again.
            if (!open) {
              setQuery('');
              setBoardTasks(null);
            }
            setOpen(!open);
          }}
          disabled={refusal !== null}
          className="flex items-center justify-center gap-1.5 w-full h-[30px] mt-2 rounded border border-dashed border-edge text-xs text-fg-faint enabled:hover:text-fg-muted enabled:hover:border-edge-input disabled:opacity-45 disabled:cursor-not-allowed transition-colors"
          data-testid="workflow-add-blocker"
        >
          <Plus size={13} /><Trans>Add blocker</Trans>
        </button>
      </Tooltip>
      <OverlayPopover
        open={open}
        popoverRef={menuRef}
        style={style}
        portal
        transformOrigin={placement.vertical === 'above' ? 'bottom center' : 'top center'}
        // The board's tasks arrive after the menu opens, so it caps itself by
        // the room on its side (popover-escapes-clipping.md).
        className="fixed z-[2147483646] max-h-[min(18rem,var(--popover-available-height,18rem))] overflow-y-auto bg-surface-raised border border-edge-input rounded-md shadow-xl p-1"
        data-testid="workflow-add-blocker-menu"
      >
        <div className="sticky top-0 z-10 bg-surface-raised p-1 pb-1.5">
          <input
            type="text"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t`Find a task`}
            aria-label={t`Find a task`}
            autoFocus
            className={FIELD_CONTROL_CLASS}
            data-testid="workflow-add-blocker-find"
          />
        </div>
        {shownMembers.map((candidate) => (
          <button
            key={candidate.key}
            type="button"
            onClick={() => {
              setOpen(false);
              onAdd(candidate.key);
            }}
            className={ADD_BLOCKER_ROW_CLASS}
            data-testid="workflow-add-blocker-option"
            data-task-key={candidate.key}
          >
            <span className="flex items-baseline gap-2 min-w-0">
              <span className="flex-1 min-w-0 truncate text-[13px] text-fg">{candidate.title}</span>
              {candidate.displayId ? <span className="shrink-0 text-xs text-fg-muted">#{candidate.displayId}</span> : null}
            </span>
            <LinkColumn task={candidate} projectName={projectNameOf(candidate)} />
          </button>
        ))}
        {shownMembers.length > 0 && shownBoardTasks.length > 0 && (
          <div role="separator" className="my-1 mx-1.5 border-t border-edge/60" data-testid="workflow-add-blocker-divider" />
        )}
        {shownBoardTasks.map((candidate) => (
          <button
            key={candidate.taskId}
            type="button"
            onClick={() => {
              setOpen(false);
              void useWorkflowStore.getState().addCardBlockerIn(homeProjectId, workflowId, task.key, candidate);
            }}
            className={ADD_BLOCKER_ROW_CLASS}
            data-testid="workflow-add-blocker-board-task"
            data-task-id={candidate.taskId}
          >
            <span className="flex items-baseline gap-2 min-w-0">
              <span className="flex-1 min-w-0 truncate text-[13px] text-fg">{candidate.title}</span>
              <span className="shrink-0 text-xs text-fg-muted">#{candidate.displayId}</span>
            </span>
            <CandidateColumn candidate={candidate} projectName={boardName} />
          </button>
        ))}
        {boardTasks !== null && shownMembers.length === 0 && shownBoardTasks.length === 0 && (
          <div className="px-2.5 py-1.5 text-[13px] text-fg-muted" data-testid="workflow-add-blocker-empty">
            {query.trim() ? <Trans>No task matches.</Trans> : translateText(WORKFLOW_REFUSAL_MESSAGES.noBlockerCandidates)}
          </div>
        )}
      </OverlayPopover>
    </>
  );
}

// ---------------------------------------------------------------------------
// The panel
// ---------------------------------------------------------------------------

export interface WorkflowInspectorProps {
  detail: WorkflowDetail;
  selectedTaskKey: string | null;
  /** The workflow agent's turn is running: what would change its plan waits. */
  planHeld: boolean;
  /**
   * The Done column's color on the workflow's home board, for the rail's last
   * row. A task on another board wears that board's (`otherBoardDoneColor`).
   */
  doneColumnColor: string;
  /** Tasks the board's search and filter leave showing; null shows all. */
  visibleKeys: ReadonlySet<string> | null;
  variant?: 'canvas' | 'taskDetail';
  onSelectTask: (key: string | null) => void;
  onOpenTask: (key: string) => void;
  onRequestRemove: (key: string) => void;
  onSetRoute: (key: string, columns: string[]) => void;
  /** The columns where a task's card waits for the user (its Asked Waits), by swimlane id. */
  onSetWait: (key: string, columns: string[]) => void;
  onSetLink: (blockerKey: string, blockedKey: string, linked: boolean) => void;
  onRefuse: (message: string) => void;
  /** taskDetail only: the footer's Open workflow. */
  onOpenWorkflow?: () => void;
  /** Who approves one task's plans; null follows its plan columns. The control is read-only without it. */
  onSetTaskPlanApproval?: (key: string, planApproval: PlanApproval | null) => void;
}

export function WorkflowInspector(props: WorkflowInspectorProps) {
  const { detail, selectedTaskKey, variant = 'canvas' } = props;
  const task = selectedTaskKey ? findTask(detail, selectedTaskKey) : null;
  const frame = variant === 'canvas'
    ? 'shrink-0 border-l border-edge bg-surface-raised'
    : 'flex-1 min-h-0 bg-surface-raised';
  return (
    <aside
      className={`${frame} flex flex-col overflow-hidden`}
      style={variant === 'canvas' ? { width: INSPECTOR_WIDTH } : undefined}
      data-testid="workflow-inspector"
    >
      {task ? <TaskPanel {...props} task={task} /> : <RunOrderPanel {...props} />}
    </aside>
  );
}

function RunOrderRowMark({ task }: { task: Task }) {
  const { t } = useLingui();
  const view = useTaskCardViewModel(task);
  if (!view.isIdle) return null;
  const waitingLabel = t`Waiting for you`;
  return (
    <Tooltip label={waitingLabel}>
      <span className="inline-flex shrink-0 text-attention" role="img" aria-label={waitingLabel}><ActivityMark mark={view.activityMark} size={14} /></span>
    </Tooltip>
  );
}

/**
 * A task's own plan approval, above its route. What is lit is what happens:
 * left alone, the value the plan columns on its route give
 * (`TaskPlanApproval.columnValue`); picking the other option sets it on the
 * task, and picking the columns' value again goes back to following them. The
 * lit option's tip says which, so the section carries no line of its own.
 *
 * Shown only while it can decide something: the route has a plan column and the
 * task has not passed it. Automatic is off where no plan column's agent can
 * approve plans, and the whole control waits while the workflow agent works.
 */
function TaskPlanApprovalSection({ task, held, onSetTaskPlanApproval }: {
  task: WorkflowViewTask;
  held: boolean;
  onSetTaskPlanApproval?: (key: string, planApproval: PlanApproval | null) => void;
}) {
  const { t } = useLingui();
  const view = task.planApproval;
  // Memoized: SegmentedControl keys its measuring effect on the options array.
  const options = useMemo((): SegmentedControlOption<PlanApproval>[] => {
    if (!view) return [];
    const litTip = translateText(taskPlanApprovalTip(view));
    const heldReason = held ? translateText(WORKFLOW_REFUSAL_MESSAGES.agentWorking) : undefined;
    const automaticOff = !view.canApprove && view.agentName ? translateText(agentCannotApprovePlans(view.agentName)) : undefined;
    return [
      {
        value: 'automatic',
        label: t({ message: 'Automatic', context: 'plan approval' }),
        tip: view.value === 'automatic' ? litTip : t`Approve this task's plans for you. Questions the agent asks still wait.`,
        testId: 'workflow-task-plan-approval-automatic',
        disabled: held || !view.canApprove,
        disabledReason: heldReason ?? automaticOff,
      },
      {
        value: 'manual',
        label: t({ message: 'Manual', context: 'plan approval' }),
        tip: view.value === 'manual' ? litTip : t`You approve this task's plans.`,
        testId: 'workflow-task-plan-approval-manual',
        disabled: held,
        disabledReason: heldReason,
      },
    ];
  }, [view, held, t]);
  if (!view || view.passed) return null;
  return (
    <section
      className="px-4 py-3.5 border-b border-edge/60"
      data-testid="workflow-task-plan-approval-section"
      data-set={view.set ?? 'columns'}
    >
      <SectionHeading><Trans>Plan approval</Trans></SectionHeading>
      <SegmentedControl
        options={options}
        value={view.value}
        onChange={(next) => {
          // Against what is stored, not what is lit: a task set to Automatic on
          // an agent that cannot approve plans reads Manual, and picking Manual
          // must still clear it. Main normalizes too; this only skips a no-op call.
          const stored = normalizeTaskPlanApproval(next, view.columnValue);
          if (stored === view.set) return;
          onSetTaskPlanApproval?.(task.key, stored);
        }}
        disabled={held || !onSetTaskPlanApproval}
        fullWidth
        quiet
        ariaLabel={t`Plan approval`}
        testId="workflow-task-plan-approval"
      />
    </section>
  );
}

function RunOrderPanel({ detail, visibleKeys, onSelectTask }: WorkflowInspectorProps) {
  const { t } = useLingui();
  const groups = useMemo(() => runOrder(detail)
    .map((group) => group.filter((task) => !visibleKeys || visibleKeys.has(task.key)))
    .filter((group) => group.length > 0), [detail, visibleKeys]);
  return (
    <>
      <div className="shrink-0 px-4 pt-3.5 pb-2.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-fg-faint"><Trans>Run order</Trans></div>
      <div className="flex-1 min-h-0 overflow-y-auto px-4 pb-3" data-testid="workflow-run-order">
        {groups.length === 0 && (
          <div className="px-2 py-1.5 text-sm text-fg-faint">{detail.tasks.length === 0 ? t`No tasks yet.` : t`No task matches the search.`}</div>
        )}
        {groups.map((group, index) => (
          <div key={group[0].key} className="relative flex gap-2 pb-3">
            {index < groups.length - 1 && <span className="absolute left-[9px] top-5 -bottom-3 w-0.5 bg-edge" aria-hidden="true" />}
            <div className="shrink-0 pt-[5px]">
              <span
                className={`relative z-[1] inline-flex items-center justify-center w-5 h-5 rounded-full bg-surface-raised text-[11px] font-semibold ${index === 0 ? 'text-accent-fg' : 'text-fg-muted'}`}
                style={{ boxShadow: `inset 0 0 0 1.5px ${index === 0 ? 'var(--color-accent)' : 'var(--color-edge-input)'}` }}
              >
                {index + 1}
              </span>
            </div>
            <div className="flex-1 min-w-0">
              {group.map((task) => (
                <button
                  key={task.key}
                  type="button"
                  onClick={() => onSelectTask(task.key)}
                  className="flex items-center gap-2.5 w-full h-[30px] px-2 rounded-md text-left hover:bg-surface-hover/50 transition-colors"
                  data-testid="workflow-run-order-row"
                  data-task-key={task.key}
                >
                  {/* The title truncates, so its tip is the whole title. */}
                  <Tooltip label={task.title}>
                    <span className="flex-1 min-w-0 truncate text-[13px] text-fg-secondary">{task.title}</span>
                  </Tooltip>
                  {task.task && <RunOrderRowMark task={task.task} />}
                </button>
              ))}
            </div>
          </div>
        ))}
      </div>
    </>
  );
}

function TaskPanel({
  detail,
  task,
  planHeld,
  doneColumnColor,
  variant = 'canvas',
  onSelectTask,
  onOpenTask,
  onRequestRemove,
  onSetRoute,
  onSetWait,
  onSetLink,
  onRefuse,
  onOpenWorkflow,
  onSetTaskPlanApproval,
}: WorkflowInspectorProps & { task: WorkflowViewTask }) {
  const { t } = useLingui();
  const acrossBoards = detail.tasks.some((other) => other.projectId !== detail.homeProjectId);
  const projectNameOf = (viewTask: WorkflowViewTask): string | null => (acrossBoards ? detail.projectNames[viewTask.projectId] ?? null : null);
  const blockedBy = detail.links.filter((link) => link.blockedKey === task.key).map((link) => findTask(detail, link.blockerKey)).filter((linked): linked is WorkflowViewTask => linked !== null);
  const blocking = detail.links.filter((link) => link.blockerKey === task.key).map((link) => findTask(detail, link.blockedKey)).filter((linked): linked is WorkflowViewTask => linked !== null);
  const held = planHeld;
  const addRefusal = held ? translateText(WORKFLOW_REFUSAL_MESSAGES.agentWorking) : addBlockerRefusal(task);
  const removeReason = held ? translateText(WORKFLOW_REFUSAL_MESSAGES.agentWorking) : removeRefusal(task);
  const onAnotherBoard = task.projectId !== detail.homeProjectId;
  // A board's name is data; the stand-in names a board the read could not.
  const otherBoardName = detail.projectNames[task.projectId] ?? t({ message: 'its board', context: 'stand-in for a project name' });
  const openLabel = variant === 'taskDetail' ? t`Open workflow` : onAnotherBoard ? t`Open on ${otherBoardName}` : t`Open task`;
  // A finished workflow has left the picker, so there is nothing to open; the
  // panel stays as the task's history, its controls disabled by their guards.
  const workflowTitle = detail.workflow.title;
  const openRefusal = variant !== 'taskDetail'
    ? null
    : detail.workflow.state === 'done'
      ? t`${workflowTitle} is complete.`
      : onOpenWorkflow ? null : t`Open the main window to see the workflow.`;
  const boardName = detail.projectNames[task.projectId] ?? '';

  const toggleStep = (step: WorkflowRouteStep) => {
    const next = toggledRoute(task.steps, step.swimlaneId);
    if ('refusal' in next) onRefuse(next.refusal);
    else onSetRoute(task.key, next.columns);
  };

  // The task's Asked Waits with one flipped. A Board Wait is not stored, so it is never sent.
  const toggleWait = (step: WorkflowRouteStep) => {
    const asked = task.steps.filter((candidate) => candidate.wait === 'asked').map((candidate) => candidate.swimlaneId);
    const next = asked.includes(step.swimlaneId)
      ? asked.filter((id) => id !== step.swimlaneId)
      : [...asked, step.swimlaneId];
    onSetWait(task.key, next);
  };

  // Which board the route's columns are on, once the workflow spans boards.
  const boardLine = acrossBoards ? (
    <Tooltip label={boardName ? t`Columns on the ${boardName} board` : t`Columns on its board`}>
      <span
        className="flex items-center gap-1 min-w-0 text-xs text-fg-muted"
        data-testid="workflow-route-board"
      >
        <Folder size={12} className="shrink-0" /><span className="truncate">{boardName}</span>
      </span>
    </Tooltip>
  ) : null;

  return (
    <>
      {variant === 'canvas' && (
        <div className={`flex flex-col justify-center gap-0.5 shrink-0 px-4 border-b border-edge/60 ${boardLine ? 'py-2.5' : 'h-[54px]'}`} data-testid="workflow-inspector-title">
          {boardLine}
          <div className="flex items-center gap-2.5">
            {task.task && <TaskActivityMark task={task.task} size={16} />}
            <Tooltip label={task.title}>
              <span className="flex-1 min-w-0 truncate text-base font-semibold text-fg">{task.title}</span>
            </Tooltip>
            {task.displayId ? <span className="shrink-0 text-[13px] text-fg-muted tabular-nums">#{task.displayId}</span> : null}
          </div>
        </div>
      )}
      {variant === 'taskDetail' && (
        <div className={`flex flex-col justify-center gap-0.5 shrink-0 px-4 border-b border-edge/60 ${boardLine ? 'py-2' : 'h-11'}`} data-testid="workflow-panel-workflow">
          {boardLine}
          <div className="flex items-center gap-2">
            <WorkflowIcon size={16} className="shrink-0" style={{ color: workflowColor(detail.workflow.color_slot) }} />
            <Tooltip label={detail.workflow.title}>
              <span className="flex-1 min-w-0 truncate text-sm font-semibold text-fg">{detail.workflow.title}</span>
            </Tooltip>
            <WorkflowStateChip state={detail.workflow.state} />
          </div>
        </div>
      )}
      <div className="flex-1 min-h-0 overflow-y-auto">
        <TaskPlanApprovalSection task={task} held={held} onSetTaskPlanApproval={onSetTaskPlanApproval} />
        <section className="px-4 py-3.5 border-b border-edge/60">
          <SectionHeading>
            <Trans context="workflow section">Route</Trans>
          </SectionHeading>
          <RouteRows task={task} held={held} onToggle={toggleStep} onToggleWait={toggleWait} doneColumnColor={otherBoardDoneColor(detail, task) ?? doneColumnColor} ends={detail.boardEnds[task.projectId] ?? null} />
        </section>
        <section className={`px-4 py-3.5 ${blocking.length > 0 ? 'border-b border-edge/60' : ''}`}>
          <SectionHeading count={blockedBy.length}><Trans context="workflow section">Blocked by</Trans></SectionHeading>
          <div className="flex flex-col gap-1.5">
            {blockedBy.map((linked) => (
              <LinkRow
                key={linked.key}
                linked={linked}
                projectName={projectNameOf(linked)}
                removeRefusal={held ? translateText(WORKFLOW_REFUSAL_MESSAGES.agentWorking) : unlinkRefusal(detail, linked.key, task.key)}
                onSelect={() => onSelectTask(linked.key)}
                onRemove={() => onSetLink(linked.key, task.key, false)}
              />
            ))}
          </div>
          {/* Keyed on its refusal, so a list that empties (or a guard that
              lands) while the menu is open closes it rather than leaving an
              empty menu on screen. */}
          <AddBlocker key={addRefusal ?? 'live'} detail={detail} task={task} refusal={addRefusal} onAdd={(blockerKey) => onSetLink(blockerKey, task.key, true)} projectNameOf={projectNameOf} />
        </section>
        {blocking.length > 0 && (
          <section className="px-4 py-3.5">
            <SectionHeading count={blocking.length}><Trans context="workflow section">Blocking</Trans></SectionHeading>
            <div className="flex flex-col gap-1.5">
              {blocking.map((linked) => (
                <LinkRow
                  key={linked.key}
                  linked={linked}
                  projectName={projectNameOf(linked)}
                  removeRefusal={held ? translateText(WORKFLOW_REFUSAL_MESSAGES.agentWorking) : unlinkRefusal(detail, task.key, linked.key)}
                  onSelect={() => onSelectTask(linked.key)}
                  onRemove={() => onSetLink(task.key, linked.key, false)}
                />
              ))}
            </div>
          </section>
        )}
      </div>
      <div className="grid grid-cols-2 gap-2 shrink-0 px-4 py-3.5 whitespace-nowrap" data-testid="workflow-inspector-footer">
        <Tooltip label={tipLabel({ disabled: removeReason !== null, disabledReason: removeReason, tip: t`Take this task out of the workflow` })}>
          <button
            type="button"
            onClick={() => onRequestRemove(task.key)}
            disabled={removeReason !== null}
            className="inline-flex items-center justify-center gap-1.5 py-2 rounded border border-edge-input text-[13px] text-fg-secondary enabled:hover:bg-surface-hover/40 disabled:opacity-45 disabled:cursor-not-allowed transition-colors"
            data-testid="workflow-remove-task"
          >
            <X size={14} /><Trans>Remove</Trans>
          </button>
        </Tooltip>
        {/* The tip is the full label, which the button can cut short, or the
            reason it is off. Only the reason is read, since the label is
            already the button's name. */}
        <Tooltip label={tipLabel({ disabled: openRefusal !== null, disabledReason: openRefusal, tip: openLabel })} describe={openRefusal !== null}>
          <button
            type="button"
            onClick={() => (variant === 'taskDetail' ? onOpenWorkflow?.() : onOpenTask(task.key))}
            disabled={openRefusal !== null}
            // The panel's main action wears the accent tint (as Add task does on
            // the canvas), not a fill: the view's one filled button is Start or Resume.
            className="inline-flex items-center justify-center gap-1.5 min-w-0 py-2 rounded border border-accent/40 bg-accent/20 enabled:hover:bg-accent/30 text-accent-fg text-[13px] disabled:opacity-45 disabled:cursor-not-allowed transition-colors"
            data-testid="workflow-open-task"
          >
            {variant === 'taskDetail' ? <WorkflowIcon size={14} className="shrink-0" /> : <SquareTerminal size={14} className="shrink-0" />}
            <span className="truncate">{openLabel}</span>
          </button>
        </Tooltip>
      </div>
    </>
  );
}
