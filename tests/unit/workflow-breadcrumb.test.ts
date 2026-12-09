/**
 * The open workflow's breadcrumb (#1401): which crumb comes first, where the
 * mouse back button goes, and when the crumbs' words give way to the name chip.
 * A wrong first crumb sends the user to a board they never came from.
 */
import { describe, it, expect } from 'vitest';
import {
  BREADCRUMB_NAME_FLOOR_PX,
  breadcrumbNameRoom,
  breadcrumbStepAttributes,
  firstCrumbBackTarget,
  pageBackTarget,
  resolveFirstCrumb,
  type FirstCrumbInput,
} from '../../src/renderer/components/workflows/workflow-breadcrumb';
import { chooseCollapseStep } from '../../src/renderer/components/board/toolbar-collapse';

const NAMES = new Map([
  ['open', 'kangentic'],
  ['home', 'kangentic-mobile'],
  ['other', 'kangentic-relay'],
]);

function input(overrides: Partial<FirstCrumbInput>): FirstCrumbInput {
  return {
    origin: null,
    detached: false,
    currentProjectId: 'open',
    homeProjectId: 'home',
    projectNames: NAMES,
    workflowOnCurrentBoard: false,
    ...overrides,
  };
}

describe('resolveFirstCrumb', () => {
  it('names the board the workflow was opened from', () => {
    expect(resolveFirstCrumb(input({ origin: { kind: 'board', projectId: 'other' } })))
      .toEqual({ kind: 'project', projectId: 'other', name: 'kangentic-relay' });
  });

  it('names the Agent Monitor when it was opened from there', () => {
    expect(resolveFirstCrumb(input({ origin: { kind: 'monitor' } }))).toEqual({ kind: 'monitor' });
  });

  it('with no origin, is the open project when the workflow has tasks on its board', () => {
    expect(resolveFirstCrumb(input({ workflowOnCurrentBoard: true })))
      .toEqual({ kind: 'project', projectId: 'open', name: 'kangentic' });
  });

  it('with no origin and no tasks on the open board, is the home project', () => {
    expect(resolveFirstCrumb(input({ workflowOnCurrentBoard: false })))
      .toEqual({ kind: 'project', projectId: 'home', name: 'kangentic-mobile' });
  });

  it('with no project open, is the home project', () => {
    expect(resolveFirstCrumb(input({ currentProjectId: null, workflowOnCurrentBoard: true })))
      .toEqual({ kind: 'project', projectId: 'home', name: 'kangentic-mobile' });
  });

  it('is nothing in the detached window, whatever the origin', () => {
    expect(resolveFirstCrumb(input({ detached: true, origin: { kind: 'monitor' } }))).toBeNull();
    expect(resolveFirstCrumb(input({ detached: true }))).toBeNull();
  });

  it('is nothing for a project the list does not know', () => {
    expect(resolveFirstCrumb(input({ origin: { kind: 'board', projectId: 'gone' } }))).toBeNull();
  });
});

describe('firstCrumbBackTarget', () => {
  it('goes to the crumb\'s board or the Monitor', () => {
    expect(firstCrumbBackTarget({ kind: 'project', projectId: 'other', name: 'kangentic-relay' }))
      .toEqual({ kind: 'project', projectId: 'other' });
    expect(firstCrumbBackTarget({ kind: 'monitor' })).toEqual({ kind: 'monitor' });
  });
});

describe('pageBackTarget', () => {
  const known = (projectId: string): boolean => NAMES.has(projectId);

  it('goes back to the board or the Monitor the workflow came from', () => {
    expect(pageBackTarget({ kind: 'board', projectId: 'open' }, false, known)).toEqual({ kind: 'project', projectId: 'open' });
    expect(pageBackTarget({ kind: 'monitor' }, false, known)).toEqual({ kind: 'monitor' });
  });

  it('goes up to the list when the list or the rail opened it', () => {
    expect(pageBackTarget(null, false, known)).toEqual({ kind: 'list' });
  });

  it('goes to the list in the detached window', () => {
    expect(pageBackTarget({ kind: 'board', projectId: 'open' }, true, known)).toEqual({ kind: 'list' });
  });

  it('goes to the list when the origin board\'s project is gone, where the crumb shows none', () => {
    expect(pageBackTarget({ kind: 'board', projectId: 'gone' }, false, known)).toEqual({ kind: 'list' });
  });
});

describe('collapse', () => {
  // What the left group takes at each step, less the name chip.
  const costs = [420, 340, 260];

  it('keeps both words while the name has its room', () => {
    expect(chooseCollapseStep(costs, 420 + 150, breadcrumbNameRoom(150))).toBe(0);
  });

  it('drops the first crumb\'s word first, then the Workflows word', () => {
    const room = breadcrumbNameRoom(300);
    expect(room).toBe(BREADCRUMB_NAME_FLOOR_PX);
    expect(chooseCollapseStep(costs, 420 + room - 1, room)).toBe(1);
    expect(chooseCollapseStep(costs, 340 + room - 1, room)).toBe(2);
  });

  it('fits exactly at the boundary', () => {
    expect(chooseCollapseStep(costs, 340 + BREADCRUMB_NAME_FLOOR_PX, BREADCRUMB_NAME_FLOOR_PX)).toBe(1);
  });

  it('a short name needs only its own width', () => {
    expect(breadcrumbNameRoom(80)).toBe(80);
    expect(chooseCollapseStep(costs, 420 + 80, breadcrumbNameRoom(80))).toBe(0);
  });

  it('stays at the last step when nothing fits', () => {
    expect(chooseCollapseStep(costs, 100, BREADCRUMB_NAME_FLOOR_PX)).toBe(2);
  });

  it('marks each step on the nav for the word classes', () => {
    expect(breadcrumbStepAttributes(0)).toEqual({ 'data-crumb-step': '0', 'data-collapse-origin': undefined, 'data-collapse-workflows': undefined });
    expect(breadcrumbStepAttributes(1)).toEqual({ 'data-crumb-step': '1', 'data-collapse-origin': '', 'data-collapse-workflows': undefined });
    expect(breadcrumbStepAttributes(2)).toEqual({ 'data-crumb-step': '2', 'data-collapse-origin': '', 'data-collapse-workflows': '' });
  });
});
