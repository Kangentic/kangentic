import type { PlanApproval, WorkflowRouteStep, WorkflowStepWait, WorkflowViewTask } from '../../../shared/types';
import { WORKFLOW_REFUSAL_MESSAGES } from '../../../shared/workflows/workflow-refusals';
import { agentCannotApprovePlans, planStepWaitTip, planStepWaitsForPerson } from '../../../shared/workflows/plan-approval';
import { translateText } from '../../i18n/translate';

/**
 * A plan step's Wait checkbox (#1352, signed-off 1D and 2A). On a step that
 * runs in plan mode the box is the task's plan approval: checked, a person
 * approves the plan; unchecked, Kangentic approves it and the card moves on.
 *
 * A task has one plan approval. The first plan step that can still set it (on
 * the route, not yet passed, not a Board Wait, and run by an agent whose plans
 * Kangentic can approve) is the one that does; every other plan step shows the
 * same value, locked, and names it. Skip that step and the next one takes over.
 */

/** What a plan step's Wait shows: whether it is checked, why it is locked, and the tip while it is not. */
export interface PlanStepWait {
  checked: boolean;
  /** Why it cannot change; null when it can. */
  reason: string | null;
  /** What checking or clearing it does, while it can change. */
  tip: string | null;
}

/** The plan step that sets the task's plan approval, or null when none can. */
export function controllingPlanStep(task: WorkflowViewTask): WorkflowRouteStep | null {
  return task.steps.find((step) => step.plan
    && step.state !== 'skipped'
    && step.state !== 'done'
    && step.wait !== 'board'
    && step.plan.canApprove) ?? null;
}

/** The Wait of `task.steps[stepIndex]`, which runs in plan mode (`step.plan` is set). */
export function planStepWait(task: WorkflowViewTask, stepIndex: number, held: boolean): PlanStepWait {
  const step = task.steps[stepIndex];
  const columnName = step.name;
  const value: PlanApproval = task.planApproval?.value ?? 'manual';
  const checked = step.plan ? planStepWaitsForPerson(step.plan, value) : value === 'manual';
  const locked = (reason: string, lockedChecked = checked): PlanStepWait => ({ checked: lockedChecked, reason, tip: null });

  // A skipped column waits for no one: the card never visits it.
  if (step.state === 'skipped') return locked(translateText(WORKFLOW_REFUSAL_MESSAGES.waitSkipped(columnName)), false);
  // Only a person moves a card out of a Board Wait, so its plan always waits too.
  if (step.wait === 'board') return locked(translateText(WORKFLOW_REFUSAL_MESSAGES.boardWait(columnName)), true);
  if (step.plan && !step.plan.canApprove) return locked(translateText(agentCannotApprovePlans(step.plan.agentName)));
  if (task.place === 'done' || step.state === 'done') return locked(translateText(WORKFLOW_REFUSAL_MESSAGES.planStepPassed(columnName)));
  const controlling = controllingPlanStep(task);
  if (controlling && controlling.swimlaneId !== step.swimlaneId) {
    return locked(translateText(WORKFLOW_REFUSAL_MESSAGES.planStepFollows(controlling.name)));
  }
  if (held) return locked(translateText(WORKFLOW_REFUSAL_MESSAGES.agentWorking));
  return { checked, reason: null, tip: translateText(planStepWaitTip(value)) };
}

/**
 * The `data-wait` a route step's Wait checkbox carries: `plan` for a checked
 * plan step, else the step's own `wait` (`asked`, `board`) or `none`.
 */
export function waitMarker(step: WorkflowRouteStep, planWait: PlanStepWait | null): 'plan' | NonNullable<WorkflowStepWait> | 'none' {
  if (planWait && step.wait !== 'board') return planWait.checked ? 'plan' : 'none';
  return step.wait ?? 'none';
}
