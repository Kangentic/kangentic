/**
 * A workflow task as its board card reads it (`src/renderer/utils/board-workflow.ts`):
 * which list names it, what its footer says in To Do, and why a person may not
 * move it, in main's own words through main's own predicate.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { i18n, type MessageDescriptor } from '@lingui/core';
import { compileMessage } from '@lingui/message-utils/compileMessage';
import type { Workflow, WorkflowSummary } from '../../src/shared/types';
import {
  boardMoveRefusal,
  boardWaiting,
  boardWorkflowOf,
  isLockedOnBoard,
  isWorkflowLockMessage,
  sendAwayRefusal,
  translatedWorkflowRefusal,
  type BoardWorkflow,
} from '../../src/renderer/utils/board-workflow';
import { WORKFLOW_REFUSALS, WORKFLOW_REFUSAL_MESSAGES } from '../../src/shared/workflows/workflow-refusals';

function workflowRow(id: string, state: Workflow['state']): Workflow {
  return {
    id, title: 'Usage budgets', brief: null, source_task_id: null, state, draft: null,
    color_slot: 5, revision: 1, created_at: '', started_at: null, finished_at: null,
  };
}

function summary(id: string, state: Workflow['state'], boardTasks: WorkflowSummary['boardTasks'] = {}): WorkflowSummary {
  return { workflow: workflowRow(id, state), taskCount: 2, doneCount: 0, inProgressCount: 1, queuedCount: 0, blockedCount: 1, boardTasks };
}

function boardWorkflow(overrides: Partial<BoardWorkflow> = {}): BoardWorkflow {
  return {
    workflowId: 'w', homeProjectId: 'home', title: 'Usage budgets', colorSlot: 5, state: 'running',
    waitingFor: [], hasLinks: true, stallReason: null, ...overrides,
  };
}

const TASK = { id: 't414', display_id: 414, swimlane_id: 'executing', automations_disabled: false };

describe('boardWorkflowOf', () => {
  const own = summary('w', 'running', { t414: { waitingFor: ['#413'], hasLinks: true } });
  const foreign = summary('w2', 'paused');

  it('reads a card on its home board from the board project\'s list', () => {
    const read = boardWorkflowOf([own], {}, { id: 't414', workflow_id: 'w', workflow_project_id: 'home' }, 'home');
    expect(read).toMatchObject({ workflowId: 'w', homeProjectId: 'home', state: 'running', waitingFor: ['#413'], hasLinks: true });
    // A home task may carry no project id of its own.
    expect(boardWorkflowOf([own], {}, { id: 't414', workflow_id: 'w', workflow_project_id: null }, 'home')?.workflowId).toBe('w');
  });

  it('reads a card whose workflow lives in another project from that project\'s list', () => {
    const read = boardWorkflowOf([own], { mobile: [foreign] }, { id: 't9', workflow_id: 'w2', workflow_project_id: 'mobile' }, 'home');
    // No facts for the card yet: no links to show until the summary says so.
    expect(read).toMatchObject({ workflowId: 'w2', homeProjectId: 'mobile', state: 'paused', waitingFor: [], hasLinks: false });
  });

  it('names nothing for an ordinary task, or a workflow not in any list', () => {
    expect(boardWorkflowOf([own], {}, { id: 'x', workflow_id: null, workflow_project_id: null }, 'home')).toBeNull();
    expect(boardWorkflowOf([own], {}, { id: 'x', workflow_id: 'gone', workflow_project_id: 'home' }, 'home')).toBeNull();
  });
});

describe('the footer of a card in To Do', () => {
  it('names one blocker, counts several, else says paused or queued', () => {
    expect(boardWaiting(boardWorkflow({ waitingFor: ['#413'] }), TASK)).toEqual({ label: 'Blocked by #413...', paused: false });
    expect(boardWaiting(boardWorkflow({ waitingFor: ['#1', '#2', '#3'] }), TASK)).toEqual({ label: 'Blocked by 3 tasks...', paused: false });
    // A blocker whose board could not be read is named in plain words, never by where it is.
    expect(boardWaiting(boardWorkflow({ waitingFor: ['a task'] }), TASK)).toEqual({ label: 'Blocked by a task...', paused: false });
    expect(boardWaiting(boardWorkflow({ state: 'paused', waitingFor: ['#413', 'a task'] }), TASK)).toEqual({ label: 'Blocked by 2 tasks...', paused: false });
    expect(boardWaiting(boardWorkflow({ state: 'paused' }), TASK)).toEqual({ label: 'Paused', paused: true });
    expect(boardWaiting(boardWorkflow(), TASK)).toEqual({ label: 'Queued...', paused: false });
    expect(boardWaiting(null, TASK)).toBeNull();
  });
});

describe('the lock on the board', () => {
  const PAUSE_TO_MOVE = 'Pause the workflow to move tasks.';

  it('refuses every move of a running workflow card in motion with pause-to-move, To Do included', () => {
    const workflow = boardWorkflow();
    // Locked: a drag of it stays in its own column.
    expect(isLockedOnBoard(workflow, false, null)).toBe(true);
    expect(boardMoveRefusal(workflow, TASK, { id: 'review', role: null }, false, null)).toBe(PAUSE_TO_MOVE);
    expect(boardMoveRefusal(workflow, TASK, { id: 'todo', role: 'todo' }, false, null)).toBe(PAUSE_TO_MOVE);
    // Reordering in its own column is never refused.
    expect(boardMoveRefusal(workflow, TASK, { id: 'executing', role: null }, false, null)).toBeNull();
  });

  it('lets a person take a running workflow card out of Done, but not into To Do', () => {
    const workflow = boardWorkflow();
    const doneTask = { ...TASK, swimlane_id: 'done' };
    expect(isLockedOnBoard(workflow, false, 'done')).toBe(false);
    expect(boardMoveRefusal(workflow, doneTask, { id: 'review', role: null }, false, 'done')).toBeNull();
    expect(boardMoveRefusal(workflow, doneTask, { id: 'todo', role: 'todo' }, false, 'done')).toBe(PAUSE_TO_MOVE);
  });

  it('lets a person move a stopped card to any column but To Do', () => {
    const workflow = boardWorkflow();
    expect(isLockedOnBoard(workflow, true, null)).toBe(false);
    expect(boardMoveRefusal(workflow, TASK, { id: 'review', role: null }, true, null)).toBeNull();
    expect(boardMoveRefusal(workflow, TASK, { id: 'testing', role: null }, true, null)).toBeNull();
    expect(boardMoveRefusal(workflow, TASK, { id: 'done', role: 'done' }, true, null)).toBeNull();
    expect(boardMoveRefusal(workflow, TASK, { id: 'todo', role: 'todo' }, true, null)).toBe(PAUSE_TO_MOVE);
  });

  it('tells a stopped card to remove it first for Backlog and Archive, not that it is locked', () => {
    expect(sendAwayRefusal(boardWorkflow(), TASK, true)).toBe('Remove #414 from Usage budgets first.');
  });

  it('lets a paused workflow card move by hand, To Do included', () => {
    const workflow = boardWorkflow({ state: 'paused' });
    expect(isLockedOnBoard(workflow, false, null)).toBe(false);
    expect(boardMoveRefusal(workflow, TASK, { id: 'review', role: null }, false, null)).toBeNull();
    expect(boardMoveRefusal(workflow, TASK, { id: 'todo', role: 'todo' }, false, null)).toBeNull();
  });

  it('keeps Backlog and Archive from taking a task out of its workflow', () => {
    expect(sendAwayRefusal(boardWorkflow(), TASK)).toBe('#414 is locked while Usage budgets runs.');
    expect(sendAwayRefusal(boardWorkflow({ state: 'paused' }), TASK)).toBe('Remove #414 from Usage budgets first.');
    expect(sendAwayRefusal(null, TASK)).toBeNull();
  });

  it('tells the lock refusals main writes from any other failure', () => {
    const workflow = boardWorkflow();
    expect(isWorkflowLockMessage(PAUSE_TO_MOVE, TASK, workflow)).toBe(true);
    expect(isWorkflowLockMessage('#414 is locked while Usage budgets runs.', TASK, workflow)).toBe(true);
    expect(isWorkflowLockMessage('#414 is in Usage budgets, which is paused. Resume it to move its tasks.', TASK, workflow)).toBe(true);
    expect(isWorkflowLockMessage('Worktree is dirty', TASK, workflow)).toBe(false);
    expect(isWorkflowLockMessage(PAUSE_TO_MOVE, TASK, null)).toBe(false);
  });
});

// Main refuses a move in English. The window that shows it may hold no board,
// so the sentence alone has to give back the translated one.
describe('translatedWorkflowRefusal', () => {
  function activateFrench(): void {
    const entries: [MessageDescriptor, string][] = [
      [WORKFLOW_REFUSAL_MESSAGES.pauseToMove, 'Mettez le workflow en pause.'],
      [WORKFLOW_REFUSAL_MESSAGES.removeFirst('', ''), "Retirez d'abord {label} de {workflowTitle}."],
    ];
    const messages: Record<string, ReturnType<typeof compileMessage>> = {};
    for (const [descriptor, translation] of entries) {
      if (!descriptor.id) throw new Error('A descriptor with no id cannot key a translation');
      messages[descriptor.id] = compileMessage(translation);
    }
    i18n.loadAndActivate({ locale: 'fr', messages });
  }

  afterEach(() => {
    i18n.activate('en');
  });

  it('translates the pause-to-move refusal', () => {
    activateFrench();
    expect(translatedWorkflowRefusal(WORKFLOW_REFUSALS.pauseToMove, 414)).toBe('Mettez le workflow en pause.');
  });

  it.each(['Usage budgets', 'Move from A first. Then from B first.'])(
    'translates the remove-first refusal and keeps the title "%s"',
    (title) => {
      activateFrench();
      expect(translatedWorkflowRefusal(WORKFLOW_REFUSALS.removeFirst('#414', title), 414))
        .toBe(`Retirez d'abord #414 de ${title}.`);
    },
  );

  it("returns null for another task's refusal and for any other error", () => {
    expect(translatedWorkflowRefusal(WORKFLOW_REFUSALS.removeFirst('#12', 'Usage budgets'), 1)).toBeNull();
    expect(translatedWorkflowRefusal(WORKFLOW_REFUSALS.removeFirst('#1', 'Usage budgets'), 12)).toBeNull();
    expect(translatedWorkflowRefusal('Remove #414 from the list', 414)).toBeNull();
    expect(translatedWorkflowRefusal('database is locked', 414)).toBeNull();
    expect(translatedWorkflowRefusal('', 414)).toBeNull();
  });
});
