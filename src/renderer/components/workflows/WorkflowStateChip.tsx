import { Trans } from '@lingui/react/macro';
import { CircleCheckBig, CirclePause, PencilSparkles } from 'lucide-react';
import type { WorkflowState } from '../../../shared/types';
import { ActivityMark } from '../ActivityMark';

/**
 * A workflow's state as a tag: Draft, Running, Paused or Finished. The Workflows
 * page's list rows and the inspector say it this way; the open workflow's header
 * says it with its lifecycle button instead. A tint and a ring, so it never
 * reads as a button. Finished is muted, since nothing about it moves.
 */
export function WorkflowStateChip({ state }: { state: WorkflowState }) {
  const shape = 'inline-flex items-center gap-1 h-5 px-1.5 rounded text-[11px] font-medium whitespace-nowrap shrink-0';
  if (state === 'running') {
    return (
      <span className={`${shape} text-active bg-active/10 ring-1 ring-inset ring-active/25`} data-testid="workflow-state-chip" data-state={state}>
        <ActivityMark mark="agent-working" size={12} /><Trans context="workflow state">Running</Trans>
      </span>
    );
  }
  // Paused and Draft: the Running chip's tint and ring, in grey.
  const grey = `${shape} text-fg-muted bg-fg-muted/10 ring-1 ring-inset ring-fg-muted/25`;
  if (state === 'paused') {
    return <span className={grey} data-testid="workflow-state-chip" data-state={state}><CirclePause size={12} /><Trans context="workflow state">Paused</Trans></span>;
  }
  if (state === 'done') {
    return <span className={`${shape} text-fg-muted bg-surface-hover/60`} data-testid="workflow-state-chip" data-state={state}><CircleCheckBig size={12} /><Trans context="workflow state">Finished</Trans></span>;
  }
  return <span className={grey} data-testid="workflow-state-chip" data-state={state}><PencilSparkles size={12} /><Trans context="workflow state">Draft</Trans></span>;
}
