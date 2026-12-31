import React, { memo, useCallback, useMemo, useRef } from 'react';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { SORTABLE_ATTRIBUTES } from '../../../utils/dnd-accessibility';
import { ChevronDown, ChevronRight, Ellipsis } from 'lucide-react';
import { useLingui } from '@lingui/react/macro';
import { SidebarRowCounts } from './SidebarRowCounts';
import { SIDEBAR_ROW_CLASS } from './sidebar-row';
import { SidebarRenameInput } from './SidebarRenameInput';
import { ProjectBoardList } from './ProjectBoardList';
import { useProjectBoardsShown, useProjectRowCounts } from './useSidebarRowCounts';
import { HostChip } from './HostChip';
import { Tooltip } from '../../Tooltip';
import { useConfigStore } from '../../../stores/config-store';
import { useBoardStore } from '../../../stores/board-store';
import { openBoardIdOf, savedOpenBoardId } from '../../../stores/board-store/open-board-slice';
import type { Project, ProjectBoardSummary } from '../../../../shared/types';

/** What a project's sortable carries, for where its drag is and the drop slot it opens. */
export interface ProjectRowDragData {
  /** The project's own row, without the boards under it. */
  rowHeight: () => number | undefined;
}

export interface ProjectListItemProps {
  project: Project;
  isActive: boolean;
  isRenaming: boolean;
  isGrouped: boolean;
  /** The board whose name is being edited, when it is one of this project's. */
  renamingBoardId: string | null;
  onSelect: (id: string) => void;
  onContextMenu: (event: React.MouseEvent, project: Project) => void;
  onRename: (id: string, name: string) => void;
  onCancelRename: () => void;
  /** Jump to this project and reopen its Command Terminal layer. */
  onOpenCommandTerminals: (projectId: string) => void;
  onSelectBoard: (project: Project, boardId: string) => void;
  onBoardContextMenu: (event: React.MouseEvent, project: Project, board: ProjectBoardSummary) => void;
  onRenameBoard: (projectId: string, boardId: string, name: string) => void;
  onReorderBoards: (projectId: string, boardIds: string[]) => void;
}

/** The board this project shows, or null when the project is not open. */
function useOpenBoardId(project: Project, isActive: boolean, boards: ProjectBoardSummary[]): string | null {
  const shownBoardId = useBoardStore((store) => (isActive ? openBoardIdOf(store) : null));
  if (!isActive) return null;
  if (boards.some((board) => board.id === shownBoardId)) return shownBoardId;
  // The project was opened a moment ago and the board store still holds the last one's columns.
  const savedBoardId = savedOpenBoardId(project.id);
  return boards.find((board) => board.id === savedBoardId)?.id ?? boards[0]?.id ?? null;
}

/**
 * A project's row, and its boards under it when it has several. The two are one
 * sortable block, so a drag of the project moves its boards with it, while only
 * the project's own row starts that drag.
 */
function ProjectListItemImpl({
  project,
  isActive,
  isRenaming,
  isGrouped,
  renamingBoardId,
  onSelect,
  onContextMenu,
  onRename,
  onCancelRename,
  onOpenCommandTerminals,
  onSelectBoard,
  onBoardContextMenu,
  onRenameBoard,
  onReorderBoards,
}: ProjectListItemProps) {
  const { t } = useLingui();
  const projectName = project.name;
  const { boards, hasSeveralBoards, isFolded, showsBoards } = useProjectBoardsShown(project.id);
  const setProjectFolded = useConfigStore((store) => store.setProjectFolded);
  const openBoardId = useOpenBoardId(project, isActive, boards);
  // With its boards in view, the open board's row is the selected one.
  const isSelected = isActive && !showsBoards;
  const counts = useProjectRowCounts(project, showsBoards, onOpenCommandTerminals);

  const rowRef = useRef<HTMLDivElement | null>(null);
  const dragData = useMemo<ProjectRowDragData>(() => ({ rowHeight: () => rowRef.current?.offsetHeight }), []);
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: project.id, attributes: SORTABLE_ATTRIBUTES, data: dragData });
  const setRowRef = useCallback((element: HTMLDivElement | null) => {
    rowRef.current = element;
    setActivatorNodeRef(element);
  }, [setActivatorNodeRef]);

  // A project with several boards holds them the way a group holds projects, so
  // its row folds and its boards are what a click opens.
  const activateRow = () => {
    if (hasSeveralBoards) setProjectFolded(project.id, !isFolded);
    else onSelect(project.id);
  };

  const indentClass = hasSeveralBoards
    ? (isGrouped ? 'pl-[9px]' : 'pl-px')
    : (isGrouped ? 'pl-[31px]' : 'pl-[23px]');

  return (
    <div
      ref={setNodeRef}
      data-testid={`project-block-${project.id}`}
      style={{
        transform: CSS.Transform.toString(transform),
        transition: transition || undefined,
        opacity: isDragging ? 0.4 : 1,
      }}
    >
      {/* select-none-ok: scoped to the project name span below, so it never reaches
          the rename input this row swaps in. */}
      <div
        ref={setRowRef}
        {...attributes}
        {...listeners}
        role="button"
        tabIndex={0}
        aria-expanded={hasSeveralBoards ? !isFolded : undefined}
        onClick={activateRow}
        onKeyDown={(event) => {
          // A key on a button inside the row is that button's.
          if (event.target !== event.currentTarget) return;
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            activateRow();
          }
        }}
        onContextMenu={(event) => onContextMenu(event, project)}
        data-testid={`project-row-${project.id}`}
        data-active={isActive ? 'true' : 'false'}
        // The selected row is an inset tile, the app rail's own selected look, with
        // no accent strip: the strip sat on the rail's 1px border and was the only
        // selected state on the page that used the accent (#1251, 1C). Hover is half
        // the fill with a dimmer name (`ui-conventions.md`).
        className={`group ${SIDEBAR_ROW_CLASS} transition-colors cursor-pointer outline-none ${indentClass} ${
          isSelected
            ? 'bg-surface-hover text-fg'
            : 'text-fg-muted hover:bg-surface-hover/50 hover:text-fg-tertiary'
        }`}
      >
        <div className="flex items-center gap-2 min-w-0">
          {hasSeveralBoards && (
            <span className="-mr-1 flex-shrink-0 p-0.5 text-fg-muted" data-testid={`project-fold-${project.id}`}>
              {isFolded ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
            </span>
          )}
          {isRenaming ? (
            <SidebarRenameInput
              name={project.name}
              textClass="text-sm font-medium"
              onRename={(name) => onRename(project.id, name)}
              onCancel={onCancelRename}
            />
          ) : (
            /* select-none sits on the name span rather than on the clickable row, so it never
               reaches the rename input the row swaps in above. Same placement as GroupHeader. */
            <span className="flex flex-1 min-w-0 items-center gap-1.5">
              <span
                className={`truncate min-w-0 select-none ${isSelected ? 'font-semibold text-fg-secondary' : 'font-medium text-fg-tertiary'}`}
                data-testid={`project-name-${project.id}`}
              >
                {project.name}
              </span>
              {project.remote ? <HostChip hostId={project.remote.hostId} /> : null}
            </span>
          )}
          <SidebarRowCounts {...counts} />
          <Tooltip label={t`More options`}>
            <button
              type="button"
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                onContextMenu(event, project);
              }}
              className={`-ml-1 flex-shrink-0 p-1 rounded transition-[opacity,color,background-color] outline-none ${
                isSelected
                  ? 'opacity-100 text-fg-muted hover:text-fg hover:bg-surface-hover'
                  : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100 text-fg-disabled hover:text-fg-muted hover:bg-surface-hover/60'
              }`}
              data-testid={`project-menu-${project.id}`}
              aria-label={t`Open menu for ${projectName}`}
            >
              <Ellipsis size={14} />
            </button>
          </Tooltip>
        </div>
      </div>
      {showsBoards && (
        <ProjectBoardList
          project={project}
          boards={boards}
          openBoardId={openBoardId}
          isGrouped={isGrouped}
          renamingBoardId={renamingBoardId}
          onSelectBoard={onSelectBoard}
          onBoardContextMenu={onBoardContextMenu}
          onRenameBoard={onRenameBoard}
          onCancelRename={onCancelRename}
          onReorderBoards={onReorderBoards}
        />
      )}
    </div>
  );
}

export const ProjectListItem = memo(ProjectListItemImpl);
