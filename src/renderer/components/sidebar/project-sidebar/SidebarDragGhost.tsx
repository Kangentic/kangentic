import { boardNameOf } from '../../../../shared/board/project-boards';
import type { Project, ProjectBoardSummary } from '../../../../shared/types';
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
