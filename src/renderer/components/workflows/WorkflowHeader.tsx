import React, { useRef, useState } from 'react';
import { plural } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { ChevronDown, CirclePlay, Pencil, Play, Search, Trash2, TriangleExclamationPoint, X } from 'lucide-react';
import type { WorkflowDetail, WorkflowSummary } from '../../../shared/types';
import { WORKFLOW_REFUSAL_MESSAGES } from '../../../shared/workflows/workflow-refusals';
import { translateText } from '../../i18n/translate';
import { ActivityMark } from '../ActivityMark';
import { OverlayPopover } from '../OverlayPopover';
import { Tooltip } from '../Tooltip';
import { tipLabel } from '../../utils/tooltip';
import { usePopoverPosition } from '../../hooks/usePopoverPosition';
import { usePortaledMenuDismiss } from '../../hooks/usePortaledMenuDismiss';
import { WorkflowsPageHeader } from './WorkflowsPageHeader';
import { WorkflowProgressPill } from './WorkflowProgressPill';
import { useWorkflowLiveState } from './useWorkflowLiveState';
import { WorkflowStateChip } from './WorkflowStateChip';
import { WorkflowGlyph } from './WorkflowStrip';
import { WorkflowBreadcrumb } from './WorkflowBreadcrumb';
import type { FirstCrumb } from './workflow-breadcrumb';
import { stalledLine, stalledTip } from './workflow-text';
import { resumeTipSubject, workflowShownState } from '../../../shared/workflows/workflow-shown-state';

/**
 * The open workflow's header, the same 51px row as the list's:
 *
 *   [origin] > Workflows > [name v] | lifecycle  progress      Find a task | Open in new window
 *
 * The left is a breadcrumb (`WorkflowBreadcrumb`): where the workflow was
 * opened from, the list, and the workflow's name, whose chevron holds Rename
 * and Delete. The lifecycle button is one control as before: Start (primary)
 * on a draft, the Running toggle that pauses, Resume (primary) when paused,
 * and a muted Finished tag once done. The header is an overview only: the canvas says
 * where each task is, so nothing here repeats that.
 */

const BUTTON = 'inline-flex items-center justify-center gap-1.5 h-8 shrink-0 rounded border px-3 text-[13px] whitespace-nowrap transition-colors disabled:opacity-45 disabled:cursor-not-allowed';
const PRIMARY = 'border-accent-emphasis bg-accent-emphasis text-accent-on enabled:hover:bg-accent enabled:hover:border-accent';

/** A thin divider. `spaced` adds 6px each side, which with the header's 6px gap is 12px. */
function Rule({ spaced = false }: { spaced?: boolean }) {
  return <span className={`block h-5 w-px shrink-0 bg-edge${spaced ? ' mx-1.5' : ''}`} aria-hidden="true" data-testid="workflow-header-divider" />;
}

/** The boxed name, whose chevron opens Rename and Delete workflow. */
function WorkflowNameMenu({ summary, onRename, onDelete }: { summary: WorkflowSummary; onRename: () => void; onDelete: () => void }) {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const { style, placement } = usePopoverPosition(triggerRef, menuRef, open, {
    mode: 'dropdown',
    strategy: 'fixed',
    preferVertical: 'below',
    preferRight: false,
  });

  usePortaledMenuDismiss(open, () => setOpen(false), triggerRef, menuRef);

  const name = summary.workflow.title;
  const choose = (action: () => void): void => {
    setOpen(false);
    action();
  };
  const itemClass = 'flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm hover:bg-surface-hover focus:bg-surface-hover focus:outline-none';

  return (
    <>
      <Tooltip label={name} enabled={!open}>
        <button
          ref={triggerRef}
          type="button"
          onClick={() => setOpen((current) => !current)}
          aria-haspopup="menu"
          aria-expanded={open}
          // The trail's last crumb: the page the user is on, never a link to itself.
          aria-current="page"
          aria-label={t`${name}, workflow actions`}
          className={`flex h-8 min-w-0 max-w-[320px] items-center gap-2 rounded border bg-surface-control px-2.5 text-sm text-fg transition-colors ${open ? 'border-accent' : 'border-edge-input hover:border-fg-faint/60'}`}
          data-testid="workflow-name"
        >
          <WorkflowGlyph colorSlot={summary.workflow.color_slot} />
          <span className="min-w-0 truncate font-medium" data-testid="workflow-name-text">{name}</span>
          <ChevronDown size={14} className="shrink-0 text-fg-muted" aria-hidden />
        </button>
      </Tooltip>
      <OverlayPopover
        open={open}
        popoverRef={menuRef}
        style={style}
        portal
        transformOrigin={placement.vertical === 'above' ? 'bottom left' : 'top left'}
        className="fixed z-[2147483646] w-48 rounded-md border border-edge-input bg-surface-raised py-1 shadow-xl"
        data-testid="workflow-name-menu"
      >
        <div role="menu" aria-label={t`Workflow actions`}>
          <button type="button" role="menuitem" onClick={() => choose(onRename)} className={`${itemClass} text-fg`} data-testid="workflow-rename">
            <Pencil size={13} className="shrink-0 text-fg-muted" />
            <Trans>Rename</Trans>
          </button>
          <button type="button" role="menuitem" onClick={() => choose(onDelete)} className={`${itemClass} text-danger`} data-testid="workflow-delete">
            <Trash2 size={13} className="shrink-0" />
            <Trans>Delete workflow</Trans>
          </button>
        </div>
      </OverlayPopover>
    </>
  );
}

/** The open workflow's pill, from each task's live session, as the list row draws it. */
function HeaderProgressPill({ summary }: { summary: WorkflowSummary }) {
  const { counts } = useWorkflowLiveState(summary);
  return <WorkflowProgressPill counts={counts} />;
}

interface WorkflowHeaderProps {
  summary: WorkflowSummary | null;
  detail: WorkflowDetail | null;
  /** The workflow agent's turn is running: what would change its plan waits (Start). */
  planHeld: boolean;
  /** The open workflow, for Open in new window. */
  homeProjectId: string | null;
  workflowId: string | null;
  /** Find a task: filters the canvas by title or number. */
  findQuery: string;
  onFindChange: (query: string) => void;
  /** The trail's first crumb: where the workflow was opened from, or null (detached). */
  firstCrumb: FirstCrumb | null;
  onFirstCrumb: () => void;
  /** The Workflows crumb: up to the list. */
  onWorkflows: () => void;
  onRename: () => void;
  onStart: () => void;
  onPause: () => void;
  onResume: () => void;
  onDelete: () => void;
}

/**
 * Running and Resume swap in place on Pause and Resume, so both buttons hold the
 * width of the wider word in the session's language: both labels share one grid
 * cell and the one not showing is `invisible` (also out of the accessible name),
 * and both icons sit in one 16px slot. The progress pill beside them never moves.
 */
function PauseResumeLabel({ showing }: { showing: 'running' | 'resume' }) {
  return (
    <span className="grid">
      <span className={`col-start-1 row-start-1 ${showing === 'running' ? '' : 'invisible'}`}>
        <Trans context="workflow state">Running</Trans>
      </span>
      <span className={`col-start-1 row-start-1 ${showing === 'resume' ? '' : 'invisible'}`}>
        <Trans context="workflow action">Resume</Trans>
      </span>
    </span>
  );
}

export function WorkflowHeader({
  summary,
  detail,
  planHeld,
  homeProjectId,
  workflowId,
  findQuery,
  onFindChange,
  firstCrumb,
  onFirstCrumb,
  onWorkflows,
  onRename,
  onStart,
  onPause,
  onResume,
  onDelete,
}: WorkflowHeaderProps) {
  const { t } = useLingui();
  // The shown state: a running workflow whose every working task is paused
  // offers Resume, which wakes those agents (`workflowShownState`).
  const state = summary ? workflowShownState(summary) : null;
  const tipSubject = summary ? resumeTipSubject(summary) : null;
  let resumeTip = '';
  // activity-state-ok: 'idle' here is a ResumeTipSubject kind (a task paused by the idle timeout), not an ActivityState bucket
  if (tipSubject?.kind === 'idle') {
    const { displayId, columnName } = tipSubject;
    resumeTip = t`#${displayId} paused while idle in ${columnName}. Resume wakes it.`;
  } else if (tipSubject?.kind === 'user') {
    const { displayId } = tipSubject;
    resumeTip = t`You paused #${displayId}. Resume starts it again.`;
  } else if (tipSubject?.kind === 'several') {
    resumeTip = plural(tipSubject.count, {
      one: '# task is paused. Resume starts it again.',
      other: '# tasks are paused. Resume starts them again.',
    });
  }

  let lifecycle: React.ReactNode = null;
  if (state === 'running') {
    const pauseLabel = t`Running. Pause workflow`;
    lifecycle = (
      <Tooltip label={pauseLabel}>
        <button
          type="button"
          onClick={onPause}
          aria-label={pauseLabel}
          className={`${BUTTON} border-active/40 text-active hover:bg-active/10`}
          data-testid="workflow-pause"
        >
          <span className="inline-flex w-4 shrink-0 justify-center"><ActivityMark mark="control-pause-working" size={16} /></span>
          <PauseResumeLabel showing="running" />
        </button>
      </Tooltip>
    );
  } else if (state === 'paused') {
    lifecycle = (
      <Tooltip label={resumeTip}>
        <button type="button" onClick={onResume} className={`${BUTTON} ${PRIMARY}`} data-testid="workflow-resume">
          <span className="inline-flex w-4 shrink-0 justify-center"><CirclePlay size={14} /></span>
          <PauseResumeLabel showing="resume" />
        </button>
      </Tooltip>
    );
  } else if (state === 'done') {
    lifecycle = <WorkflowStateChip state="done" />;
  } else if (state === 'draft') {
    const empty = (detail?.tasks.length ?? 0) === 0;
    const reason = planHeld ? translateText(WORKFLOW_REFUSAL_MESSAGES.agentWorking) : empty ? t`This workflow has no tasks yet.` : null;
    lifecycle = (
      <Tooltip label={tipLabel({ disabled: reason !== null, disabledReason: reason, tip: '' })}>
        <button
          type="button"
          onClick={onStart}
          disabled={reason !== null}
          className={`${BUTTON} ${PRIMARY}`}
          data-testid="workflow-start"
        >
          <Play size={12} className="shrink-0" />
          <span><Trans context="workflow action">Start</Trans></span>
        </button>
      </Tooltip>
    );
  }

  const findLabel = t`Find a task`;
  const actions = (
    <>
      <div className="relative w-52 shrink-0">
        <Search size={13} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-fg-muted" aria-hidden />
        <input
          value={findQuery}
          onChange={(event) => onFindChange(event.target.value)}
          placeholder={findLabel}
          aria-label={findLabel}
          className="h-8 w-full rounded border border-edge-input bg-surface-control pl-8 pr-7 text-sm text-fg placeholder:text-fg-muted outline-none focus:border-accent"
          data-testid="workflow-find"
        />
        {findQuery && (
          <button
            type="button"
            onClick={() => onFindChange('')}
            aria-label={t`Clear`}
            className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-fg-muted hover:text-fg"
            data-testid="workflow-find-clear"
          >
            <X size={12} />
          </button>
        )}
      </div>
      <Rule />
    </>
  );

  return (
    <div data-testid="workflow-header">
      <WorkflowsPageHeader params={{ homeProjectId: homeProjectId ?? undefined, workflowId: workflowId ?? undefined }} actions={actions}>
        <WorkflowBreadcrumb firstCrumb={firstCrumb} onFirstCrumb={onFirstCrumb} onWorkflows={onWorkflows}>
          {summary && <WorkflowNameMenu summary={summary} onRename={onRename} onDelete={onDelete} />}
        </WorkflowBreadcrumb>
        {summary && (
          <>
            <Rule spaced />
            {lifecycle}
            <HeaderProgressPill summary={summary} />
            {summary.stalledTasks.length > 0 && (
              <Tooltip label={stalledTip(summary.stalledTasks)}>
                <span
                  className="inline-flex shrink-0 items-center text-attention"
                  role="status"
                  aria-label={stalledLine(summary.stalledTasks)}
                  data-testid="workflow-stalled"
                >
                  <TriangleExclamationPoint size={14} className="shrink-0" />
                </span>
              </Tooltip>
            )}
          </>
        )}
      </WorkflowsPageHeader>
    </div>
  );
}
