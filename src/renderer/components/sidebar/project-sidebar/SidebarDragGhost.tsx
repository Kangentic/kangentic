import { boardNameOf } from '../../../../shared/board/project-boards';
import type { Project, ProjectBoardSummary, ProjectGroup } from '../../../../shared/types';
import { GROUP_NAME_CLASS, GroupCounts } from './GroupHeader';
import { SidebarRowCounts, type SidebarRowCountsProps } from './SidebarRowCounts';
import { useBoardRowCounts, useProjectBoardsShown, useProjectRowCounts } from './useSidebarRowCounts';

interface SidebarDragGhostProps {
  name: string;
  nameClass: string;
  /** The row's indent, and its side margin where the dragged element is the block around the row. */
  boxClass: string;
  isSelected: boolean;
  counts: SidebarRowCountsProps;
}

/**
 * What follows the pointer while a project or a board is dragged: its row as it
 * was, with the name and the counts in their places and without the controls.
 * The counts are a picture here, so nothing in it takes a click.
 */
function SidebarDragGhost({ name, nameClass, boxClass, isSelected, counts }: SidebarDragGhostProps) {
  return (
    <div
      aria-hidden
      data-testid="sidebar-drag-ghost"
      className={`pointer-events-none rounded-md py-2 pr-1 text-left text-sm shadow-lg ring-1 ring-edge ${boxClass} ${
        isSelected ? 'bg-surface-hover text-fg' : 'bg-surface-raised text-fg-muted'
      }`}
    >
      <div className="flex min-w-0 items-center gap-2">
        <span className={`min-w-0 flex-1 truncate ${nameClass}`}>{name}</span>
        <SidebarRowCounts {...counts} />
        {/* The menu button's room, so the counts stay where the row has them. */}
        <span className="-ml-1 h-[22px] w-[22px] flex-shrink-0" />
      </div>
    </div>
  );
}

const IGNORE_OPEN = () => {};

export function ProjectDragGhost({ project, isActive, isGrouped }: { project: Project; isActive: boolean; isGrouped: boolean }) {
  const { showsBoards } = useProjectBoardsShown(project.id);
  const counts = useProjectRowCounts(project, showsBoards, IGNORE_OPEN);
  const isSelected = isActive && !showsBoards;
  return (
    <SidebarDragGhost
      name={project.name}
      nameClass={isSelected ? 'font-semibold text-fg-secondary' : 'font-medium text-fg-tertiary'}
      boxClass={isGrouped ? 'mx-1 pl-[31px]' : 'mx-1 pl-[23px]'}
      isSelected={isSelected}
      counts={counts}
    />
  );
}

/** A dragged group's header: its name, and its counts while it is folded, each where the header has them. */
export function GroupDragGhost({ group, projects, isExpanded }: { group: ProjectGroup; projects: Project[]; isExpanded: boolean }) {
  return (
    <div
      aria-hidden
      data-testid="sidebar-drag-ghost"
      className="sidebar-group-row pointer-events-none flex items-center gap-1.5 py-2 pl-[5px] pr-3 shadow-lg ring-1 ring-edge"
    >
      {/* The chevron's room, then the menu button's below, so nothing shifts. */}
      <span className="-mr-0.5 h-[18px] w-[18px] flex-shrink-0" />
      <span className={`min-w-0 flex-1 truncate text-fg ${GROUP_NAME_CLASS}`}>{group.name}</span>
      {!isExpanded && <GroupCounts groupName={group.name} projects={projects} onOpenCommandTerminals={IGNORE_OPEN} />}
      <span className="h-[22px] w-[22px] flex-shrink-0" />
    </div>
  );
}

export interface BoardDragGhostProps {
  projectId: string;
  board: ProjectBoardSummary;
  isActive: boolean;
  isGrouped: boolean;
}

export function BoardDragGhost({ projectId, board, isActive, isGrouped }: BoardDragGhostProps) {
  const counts = useBoardRowCounts(projectId, board.id);
  return (
    <SidebarDragGhost
      name={boardNameOf(board)}
      nameClass={isActive ? 'font-semibold text-fg-secondary' : 'font-normal'}
      boxClass={isGrouped ? 'pl-[39px]' : 'pl-[31px]'}
      isSelected={isActive}
      counts={counts}
    />
  );
}
