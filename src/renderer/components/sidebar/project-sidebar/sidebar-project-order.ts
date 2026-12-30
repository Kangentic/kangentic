import type { Project, ProjectGroup } from '../../../../shared/types';

export interface SidebarProjectGrouping {
  /** Groups in their sidebar order (by position). */
  sortedGroups: ProjectGroup[];
  /** Projects in no group, in store order, listed above every group. */
  ungroupedProjects: Project[];
  /** Each group's projects, by position. Empty when there are no groups. */
  groupedProjectsMap: Map<string, Project[]>;
}

/**
 * How the sidebar lays its projects out: the ungrouped projects, then groups by
 * position, each group's projects by position. With no groups at all, every
 * project is ungrouped and keeps store order.
 */
export function groupSidebarProjects(projects: Project[], groups: ProjectGroup[]): SidebarProjectGrouping {
  const hasGroups = groups.length > 0;
  const sortedGroups = [...groups].sort((firstGroup, secondGroup) => firstGroup.position - secondGroup.position);
  const ungroupedProjects = hasGroups
    ? projects.filter((project) => !project.group_id)
    : projects;
  const groupedProjectsMap = new Map<string, Project[]>();
  if (hasGroups) {
    for (const group of sortedGroups) {
      groupedProjectsMap.set(
        group.id,
        projects
          .filter((project) => project.group_id === group.id)
          .sort((firstProject, secondProject) => firstProject.position - secondProject.position),
      );
    }
  }
  return { sortedGroups, ungroupedProjects, groupedProjectsMap };
}

/**
 * The sidebar's full visual order: the ungrouped projects, then every group's
 * projects (collapsed groups included) in group order. A project whose
 * `group_id` names a group that no longer exists is in neither list, so it is
 * absent here, exactly as it is absent from the sidebar.
 */
export function sidebarVisualOrder(grouping: SidebarProjectGrouping): Project[] {
  const order: Project[] = [...grouping.ungroupedProjects];
  for (const group of grouping.sortedGroups) {
    order.push(...(grouping.groupedProjectsMap.get(group.id) ?? []));
  }
  return order;
}

/** The rows a project sorts among: its group's, or the ungrouped ones. */
export function siblingProjects(grouping: SidebarProjectGrouping, projectId: string): Project[] {
  const containers = [grouping.ungroupedProjects, ...grouping.groupedProjectsMap.values()];
  return containers.find((container) => container.some((project) => project.id === projectId)) ?? [];
}

/**
 * The full project order after a menu's Move up (-1) or Move down (1), for
 * `reorderProjects`. Null when the project is already at that end of its group.
 */
export function moveProjectByStep(grouping: SidebarProjectGrouping, projectId: string, step: 1 | -1): string[] | null {
  const siblings = siblingProjects(grouping, projectId);
  const index = siblings.findIndex((project) => project.id === projectId);
  const neighborId = siblings[index + step]?.id;
  if (index === -1 || neighborId === undefined) return null;
  return sidebarVisualOrder(grouping).map((project) => {
    if (project.id === projectId) return neighborId;
    return project.id === neighborId ? projectId : project.id;
  });
}
