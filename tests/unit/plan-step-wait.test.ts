/**
 * A plan step's Wait checkbox is the task's plan approval (#1352, signed-off
 * 1D and 2A): what it shows, when it locks and why, and which plan step sets
 * the task's one value. The inspector draws exactly what `planStepWait` says.
 */
import { describe, it, expect } from 'vitest';
import type { PlanApproval, TaskPlanApproval, WorkflowRouteStep, WorkflowStepPlan, WorkflowTaskPlace, WorkflowViewTask } from '../../src/shared/types';
import { controllingPlanStep, planStepWait } from '../../src/renderer/components/workflows/plan-step-wait';

const CLAUDE: WorkflowStepPlan = { canApprove: true, agentName: 'Claude Code' };
const CODEX: WorkflowStepPlan = { canApprove: false, agentName: 'Codex CLI' };

function step(name: string, state: WorkflowRouteStep['state'], plan: WorkflowStepPlan | null = null, wait: WorkflowRouteStep['wait'] = null): WorkflowRouteStep {
  return { swimlaneId: name.toLowerCase(), name, color: null, icon: null, state, finishedAt: null, wait, plan };
}

function planApproval(value: PlanApproval): TaskPlanApproval {
  return {
    set: null, value, columnValue: value, canApprove: true,
    column: { name: 'Planning', boardName: 'kangentic' }, agentName: null, waitingAgentName: null, passed: false,
  };
}

function task(place: WorkflowTaskPlace, steps: WorkflowRouteStep[], value: PlanApproval = 'manual'): WorkflowViewTask {
  return {
    key: 't', projectId: 'p', task: null, planned: null, title: 'Task', displayId: 7, place,
    swimlaneId: null, steps, canvasX: null, canvasY: null, unnamedBlockerCount: 0, planApproval: planApproval(value),
  };
}

const indexOf = (viewTask: WorkflowViewTask, name: string) => viewTask.steps.findIndex((candidate) => candidate.name === name);
const waitOf = (viewTask: WorkflowViewTask, name: string, held = false) => planStepWait(viewTask, indexOf(viewTask, name), held);

describe('planStepWait', () => {
  it('is checked for Manual and clear for Automatic, editable, with the tip for each', () => {
    const route = [step('Planning', 'ahead', CLAUDE), step('Executing', 'ahead')];
    expect(waitOf(task('todo', route, 'manual'), 'Planning')).toEqual({
      checked: true, reason: null, tip: 'You approve the plan. Approving moves the card on.',
    });
    expect(waitOf(task('todo', route, 'automatic'), 'Planning')).toEqual({
      checked: false, reason: null, tip: 'Kangentic approves the plan, and the card moves on.',
    });
  });

  it('stays editable while the task is in its plan column', () => {
    const route = [step('Planning', 'current', CLAUDE), step('Executing', 'ahead')];
    expect(waitOf(task('working', route), 'Planning').reason).toBeNull();
  });

  it('a skipped plan step is clear and locked, and keeps its flag so the reason can say how to get it back', () => {
    const route = [step('Planning', 'skipped', CLAUDE), step('Executing', 'ahead')];
    expect(waitOf(task('todo', route, 'manual'), 'Planning')).toEqual({
      checked: false, reason: 'Turn on Run for Planning to wait there.', tip: null,
    });
  });

  it('a Board Wait plan step is checked and locked with the board\'s reason, even when the task is Automatic', () => {
    const route = [step('Planning', 'ahead', CLAUDE, 'board')];
    expect(waitOf(task('todo', route, 'automatic'), 'Planning')).toEqual({
      checked: true, reason: 'Only a person moves a card out of Planning.', tip: null,
    });
  });

  it('a plan step whose agent cannot approve plans is checked and locked, naming the agent', () => {
    const route = [step('Planning', 'ahead', CODEX)];
    expect(waitOf(task('todo', route, 'automatic'), 'Planning')).toEqual({
      checked: true, reason: 'Kangentic can\'t approve Codex CLI\'s plans, so they wait for you.', tip: null,
    });
  });

  it('a plan step the task has passed shows its value, locked', () => {
    const route = [step('Planning', 'done', CLAUDE), step('Executing', 'current')];
    expect(waitOf(task('working', route, 'automatic'), 'Planning')).toEqual({
      checked: false, reason: 'It has passed Planning, so it can no longer change.', tip: null,
    });
    const done = [step('Planning', 'done', CLAUDE)];
    expect(waitOf(task('done', done, 'manual'), 'Planning')).toEqual({
      checked: true, reason: 'It has passed Planning, so it can no longer change.', tip: null,
    });
  });

  it('2A: a later plan step mirrors the first, locked, and names it', () => {
    const route = [step('Planning', 'ahead', CLAUDE), step('Executing', 'ahead'), step('Replan', 'ahead', CLAUDE)];
    expect(waitOf(task('todo', route, 'automatic'), 'Replan')).toEqual({
      checked: false, reason: 'Follows Planning. A task has one plan approval.', tip: null,
    });
    expect(waitOf(task('todo', route, 'automatic'), 'Planning').reason).toBeNull();
  });

  it('2A: with the first plan step skipped, the next one sets the value', () => {
    const route = [step('Planning', 'skipped', CLAUDE), step('Replan', 'ahead', CLAUDE)];
    const viewTask = task('todo', route, 'manual');
    expect(controllingPlanStep(viewTask)?.name).toBe('Replan');
    expect(waitOf(viewTask, 'Replan')).toEqual({ checked: true, reason: null, tip: 'You approve the plan. Approving moves the card on.' });
  });

  it('2A: once the task passes the first plan step, a later one takes over', () => {
    const route = [step('Planning', 'done', CLAUDE), step('Executing', 'current'), step('Replan', 'ahead', CLAUDE)];
    expect(waitOf(task('working', route), 'Replan').reason).toBeNull();
  });

  it('2A: a later plan step on an agent that cannot approve stays checked whatever the task is', () => {
    const route = [step('Planning', 'ahead', CLAUDE), step('Replan', 'ahead', CODEX)];
    const viewTask = task('todo', route, 'automatic');
    expect(waitOf(viewTask, 'Planning')).toMatchObject({ checked: false, reason: null });
    expect(waitOf(viewTask, 'Replan')).toMatchObject({ checked: true, reason: 'Kangentic can\'t approve Codex CLI\'s plans, so they wait for you.' });
  });

  it('a Board Wait or an agent that cannot approve never controls: the next plan step does', () => {
    const route = [step('Planning', 'ahead', CODEX), step('Replan', 'ahead', CLAUDE)];
    expect(controllingPlanStep(task('todo', route))?.name).toBe('Replan');
    const boardRoute = [step('Planning', 'ahead', CLAUDE, 'board'), step('Replan', 'ahead', CLAUDE)];
    expect(controllingPlanStep(task('todo', boardRoute))?.name).toBe('Replan');
  });

  it('locks while the workflow agent works', () => {
    const route = [step('Planning', 'ahead', CLAUDE)];
    expect(waitOf(task('todo', route), 'Planning', true)).toEqual({
      checked: true, reason: 'Available when the workflow agent finishes', tip: null,
    });
  });
});
