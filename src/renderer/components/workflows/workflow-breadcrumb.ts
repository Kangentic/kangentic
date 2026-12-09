import type { WorkflowOrigin } from '../../stores/workflows-page-store';

/**
 * The open workflow's breadcrumb, as pure decisions:
 *
 *   [origin] > Workflows > [name v]
 *
 * The first crumb is where the user came from, which the page store keeps as
 * `origin`: a project's board, or the Agent Monitor. With none (the list, the
 * rail, a restore), it is the open project when the workflow has tasks on its
 * board, otherwise the workflow's home project. A detached window has no board
 * beside it, so it shows no first crumb.
 */

export type FirstCrumb =
  | { kind: 'monitor' }
  | { kind: 'project'; projectId: string; name: string };

export interface FirstCrumbInput {
  origin: WorkflowOrigin | null;
  detached: boolean;
  currentProjectId: string | null;
  homeProjectId: string;
  /** Every known project's name, by id. */
  projectNames: ReadonlyMap<string, string>;
  /** The workflow has tasks on the open project's board. */
  workflowOnCurrentBoard: boolean;
}

export function resolveFirstCrumb(input: FirstCrumbInput): FirstCrumb | null {
  if (input.detached) return null;
  if (input.origin?.kind === 'monitor') return { kind: 'monitor' };
  let projectId: string;
  if (input.origin?.kind === 'board') projectId = input.origin.projectId;
  else if (input.workflowOnCurrentBoard && input.currentProjectId) projectId = input.currentProjectId;
  else projectId = input.homeProjectId;
  const name = input.projectNames.get(projectId);
  // A project the list no longer knows has no board to go back to.
  return name === undefined ? null : { kind: 'project', projectId, name };
}

/** Where a back step from the open workflow goes. */
export type WorkflowBackTarget =
  | { kind: 'list' }
  | { kind: 'monitor' }
  | { kind: 'project'; projectId: string };

/** Where the first crumb goes when clicked. */
export function firstCrumbBackTarget(crumb: FirstCrumb): WorkflowBackTarget {
  return crumb.kind === 'monitor' ? { kind: 'monitor' } : { kind: 'project', projectId: crumb.projectId };
}

/**
 * What the mouse back button does on an open workflow: back where the user came
 * from when the page knows it, otherwise up to the list. The detached window
 * has only its list to go to, and neither has a board the project list no longer
 * knows, which is where `resolveFirstCrumb` shows no crumb.
 */
export function pageBackTarget(
  origin: WorkflowOrigin | null,
  detached: boolean,
  isKnownProject: (projectId: string) => boolean,
): WorkflowBackTarget {
  if (detached || origin === null) return { kind: 'list' };
  if (origin.kind === 'monitor') return { kind: 'monitor' };
  if (!isKnownProject(origin.projectId)) return { kind: 'list' };
  return { kind: 'project', projectId: origin.projectId };
}

/**
 * The narrowest the name chip may get before the crumbs' words go: about ten
 * characters of a name. A name shorter than that keeps its own width.
 */
export const BREADCRUMB_NAME_FLOOR_PX = 120;

export function breadcrumbNameRoom(naturalNameWidth: number): number {
  return Math.min(naturalNameWidth, BREADCRUMB_NAME_FLOOR_PX);
}

/** The collapse steps: 0 both words, 1 the first crumb's word gone, 2 both gone. */
export const BREADCRUMB_STEP_COUNT = 3;

/** The nav's attribute that holds the rendered step. */
export const CRUMB_STEP_ATTRIBUTE = 'data-crumb-step';

/** The nav's attributes for one step, which the crumbs' word classes key off. */
export function breadcrumbStepAttributes(step: number): Record<`data-${string}`, string | undefined> {
  return {
    [CRUMB_STEP_ATTRIBUTE]: String(step),
    'data-collapse-origin': step >= 1 ? '' : undefined,
    'data-collapse-workflows': step >= 2 ? '' : undefined,
  };
}
