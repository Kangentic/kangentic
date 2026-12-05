/**
 * Restoring a Done card of a running workflow (#1334): a restore is a move out
 * of Done, so `refuseRestoreIfLocked` asks the lock before anything moves.
 * Into To Do the running workflow refuses, with the "Workflow running" toast
 * whose card opens the workflow. Into a working column it is a reopen, which
 * main allows by pausing the workflow first, so the board shows no refusal.
 * The lock's own cases are in board-workflow.test.ts; this pins the wrapper.
 *
 * What a user loses if it breaks: a refused restore moves the card and snaps it
 * back with no word, or a reopen is blocked on the board that main allows.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Workflow, WorkflowSummary } from '../../src/shared/types';

const harness = vi.hoisted(() => ({
  addToast: vi.fn(),
  showLinks: vi.fn(async () => undefined),
}));
vi.mock('../../src/renderer/stores/project-store', () => ({
  useProjectStore: { getState: () => ({ currentProject: { id: 'home' } }) },
}));
vi.mock('../../src/renderer/stores/toast-store', () => ({
  useToastStore: { getState: () => ({ addToast: harness.addToast }) },
}));
vi.mock('../../src/renderer/stores/session-store', () => ({
  useSessionStore: { getState: () => ({ _sessionByTaskId: new Map(), sessionActivity: {}, spawnProgress: {} }) },
}));

const { useWorkflowStore } = await import('../../src/renderer/stores/workflow-store');
const { refuseRestoreIfLocked } = await import('../../src/renderer/utils/workflow-refusal');

function summaryOf(state: Workflow['state']): WorkflowSummary {
  const workflow: Workflow = {
    id: 'w', title: 'Usage budgets', brief: null, source_task_id: null, state, draft: null,
    color_slot: 5, revision: 1, created_at: '', started_at: null, finished_at: null,
  };
  return { workflow, taskCount: 2, doneCount: 1, inProgressCount: 1, queuedCount: 0, blockedCount: 0, boardTasks: {} };
}

const DONE_TASK = { id: 't1', display_id: 1, swimlane_id: 'done', workflow_id: 'w', workflow_project_id: 'home' };
const TODO_LANE = { id: 'todo', role: 'todo' as const };
const WORKING_LANE = { id: 'executing', role: null };

describe('refuseRestoreIfLocked', () => {
  const openWorkflowsView = vi.fn();

  beforeEach(() => {
    harness.addToast.mockClear();
    harness.showLinks.mockClear();
    openWorkflowsView.mockClear();
    useWorkflowStore.setState({ summaries: [summaryOf('running')], homeSummaries: {}, showLinks: harness.showLinks });
  });

  it('refuses a restore to To Do while the workflow runs, with the Workflow running toast', () => {
    expect(refuseRestoreIfLocked(DONE_TASK, TODO_LANE, openWorkflowsView)).toBe(true);

    expect(harness.addToast).toHaveBeenCalledTimes(1);
    expect(harness.addToast).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Workflow running',
      message: 'Pause the workflow to move tasks.',
      onOpen: expect.any(Function),
    }));
    expect(harness.showLinks).toHaveBeenCalledWith('t1', 'home', 'w');
  });

  it('allows a restore to a working column: it is a reopen, and says nothing', () => {
    expect(refuseRestoreIfLocked(DONE_TASK, WORKING_LANE, openWorkflowsView)).toBe(false);

    expect(harness.addToast).not.toHaveBeenCalled();
    expect(harness.showLinks).not.toHaveBeenCalled();
  });

  it('allows a restore to To Do once the workflow is paused, and for a task in no workflow', () => {
    useWorkflowStore.setState({ summaries: [summaryOf('paused')] });
    expect(refuseRestoreIfLocked(DONE_TASK, TODO_LANE, openWorkflowsView)).toBe(false);
    expect(refuseRestoreIfLocked({ ...DONE_TASK, workflow_id: null, workflow_project_id: null }, TODO_LANE, openWorkflowsView)).toBe(false);
    expect(harness.addToast).not.toHaveBeenCalled();
  });
});
