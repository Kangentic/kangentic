import type { IpcContext } from '../../ipc/ipc-context';
import type { Project, ProjectGroup } from '../../../shared/types';
import { RefusalError } from '../../../shared/error-reporting/refusal';

/** Groups and places in the left panel, as an agent names them (#1075). */

function isSameName(left: string, right: string): boolean {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

/** The group a caller named by name or id, or a refusal listing them. */
export function requireGroup(context: Pick<IpcContext, 'projectGroupRepo'>, selector: string): ProjectGroup {
  const groups = context.projectGroupRepo.list();
  const byId = groups.find((group) => group.id === selector.trim());
  if (byId) return byId;
  // The left panel lets two groups share a name.
  const named = groups.filter((group) => isSameName(group.name, selector));
  if (named.length === 1) return named[0];
  const listed = (listing: readonly ProjectGroup[]): string => listing.map((group) => `"${group.name}" (id: ${group.id})`).join(', ');
  if (named.length > 1) throw new RefusalError(`Several groups are called "${selector}": ${listed(named)}. Pass the id of the one you mean.`);
  throw new RefusalError(groups.length === 0
    ? 'There are no groups. Make one with kangentic_create_group.'
    : `No group matching "${selector}". Groups: ${listed(groups)}.`);
}

/** A group name no other group has. An agent finds a group by its name, so it may not make two alike. */
export function requireFreeGroupName(context: Pick<IpcContext, 'projectGroupRepo'>, name: string, exceptGroupId?: string): string {
  const trimmed = name.trim();
  if (!trimmed) throw new RefusalError('A group needs a name.');
  const taken = context.projectGroupRepo.list().find((group) => group.id !== exceptGroupId && isSameName(group.name, trimmed));
  if (taken) throw new RefusalError(`A group named "${taken.name}" already exists (id: ${taken.id}).`);
  return trimmed;
}

/** The ids with one moved to a 1-based place. A place past the end is the end. */
export function movedTo(ids: readonly string[], id: string, position: number): string[] {
  const rest = ids.filter((candidate) => candidate !== id);
  rest.splice(position - 1, 0, id);
  return rest;
}

/**
 * Every project's order with one moved to a place among its group, or among the
 * ungrouped ones. The others keep their places, hidden projects included, so a
 * host that comes back finds them where they were.
 */
export function projectOrderWith(projects: readonly Project[], projectId: string, position: number, isShown: (project: Project) => boolean): string[] {
  const groupId = projects.find((project) => project.id === projectId)?.group_id ?? null;
  const isSibling = (project: Project): boolean => (project.group_id ?? null) === groupId && isShown(project);
  const siblings = movedTo(projects.filter(isSibling).map((project) => project.id), projectId, position);
  return projects.map((project) => (isSibling(project) ? siblings.shift() ?? project.id : project.id));
}
