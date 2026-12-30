import React, { memo, useMemo, useState } from 'react';
import { closestCenter, DndContext, DragOverlay, PointerSensor, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { arrayMove, SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { Ellipsis } from 'lucide-react';
import { useLingui } from '@lingui/react/macro';
import { useShallow } from 'zustand/react/shallow';
import { boardNameOf } from '../../../../shared/board/project-boards';
import type { Project, ProjectBoardSummary } from '../../../../shared/types';
import { useProjectStore } from '../../../stores/project-store';
import { useSessionStore } from '../../../stores/session-store';
import { DND_ACCESSIBILITY, SORTABLE_ATTRIBUTES } from '../../../utils/dnd-accessibility';
import { POINTER_SENSOR_OPTIONS } from '../../../utils/dnd-sensor-options';
import { useHmrGeneration } from '../../../utils/hmr-generation';
import { Tooltip } from '../../Tooltip';
import { SidebarDragGhost } from './SidebarDragGhost';
import { SidebarRenameInput } from './SidebarRenameInput';
import { SidebarRowCounts } from './SidebarRowCounts';
import { countRunningAgents } from './sidebar-counts';

interface BoardListItemProps {
  project: Project;
  board: ProjectBoardSummary;
  isActive: boolean;
  isGrouped: boolean;
  isRenaming: boolean;
  onSelect: (project: Project, boardId: string) => void;
  onContextMenu: (event: React.MouseEvent, project: Project, board: ProjectBoardSummary) => void;
  onRename: (projectId: string, boardId: string, name: string) => void;
  onCancelRename: () => void;
}

const BoardListItem = memo(function BoardListItem({
  project,
  board,
  isActive,
  isGrouped,
  isRenaming,
  onSelect,
  onContextMenu,
  onRename,
  onCancelRename,
}: BoardListItemProps) {
  const { t } = useLingui();
  const boardName = boardNameOf(board);
  const boardIdByTaskId = useProjectStore((store) => store.boardsByProject[project.id]?.boardIdByTaskId);
  const { idleCount, thinkingCount } = useSessionStore(useShallow((store) => (
    countRunningAgents(store, (session) => (
      session.projectId === project.id && boardIdByTaskId?.[session.taskId] === board.id
    ))
  )));
  const pausedTasks = useProjectStore(useShallow((store) => (
    (store.pausedTasksByProject[project.id] ?? []).filter((task) => task.boardId === board.id)
  )));
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: board.id,
    attributes: SORTABLE_ATTRIBUTES,
  });

  return (
    // select-none-ok: scoped to the board name span below, so it never reaches
    // the rename input this row swaps in.
    <div
      ref={setNodeRef}
      style={{
        transform: CSS.Transform.toString(transform),
        transition: transition || undefined,
        opacity: isDragging ? 0.4 : 1,
      }}
      {...attributes}
      {...listeners}
      role="button"
      tabIndex={0}
      onClick={() => onSelect(project, board.id)}
      onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') onSelect(project, board.id); }}
      onContextMenu={(event) => onContextMenu(event, project, board)}
      data-testid={`board-row-${board.id}`}
      data-active={isActive ? 'true' : 'false'}
      className={`group mx-1 rounded-md text-left py-2 pr-1 text-sm transition-colors cursor-pointer outline-none ${
        isGrouped ? 'pl-[39px]' : 'pl-[31px]'
      } ${
        isActive
          ? 'bg-surface-hover text-fg'
          : 'text-fg-muted hover:bg-surface-hover/50 hover:text-fg-tertiary'
      }`}
    >
      <div className="flex items-center gap-2 min-w-0">
        {isRenaming ? (
          <SidebarRenameInput
            name={boardName}
            textClass="text-sm"
            onRename={(name) => onRename(project.id, board.id, name)}
            onCancel={onCancelRename}
          />
        ) : (
          <span className="flex flex-1 min-w-0 items-center gap-1.5">
            <span
              className={`truncate min-w-0 select-none ${isActive ? 'font-semibold text-fg-secondary' : 'font-normal'}`}
              data-testid={`board-name-${board.id}`}
            >
              {boardName}
            </span>
          </span>
        )}
        <SidebarRowCounts idleCount={idleCount} thinkingCount={thinkingCount} terminals={null} pausedTasks={pausedTasks} />
        <Tooltip label={t`More options`}>
          <button
            type="button"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              onContextMenu(event, project, board);
            }}
            className={`-ml-1 flex-shrink-0 p-1 rounded transition-[opacity,color,background-color] outline-none ${
              isActive
                ? 'opacity-100 text-fg-muted hover:text-fg hover:bg-surface-hover'
                : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100 text-fg-disabled hover:text-fg-muted hover:bg-surface-hover/60'
            }`}
            data-testid={`board-menu-${board.id}`}
            aria-label={t`Open menu for ${boardName}`}
          >
            <Ellipsis size={14} />
          </button>
        </Tooltip>
      </div>
    </div>
  );
});

export interface ProjectBoardListProps {
  project: Project;
  boards: ProjectBoardSummary[];
  /** The board on screen, or null when this project is not the open one. */
  openBoardId: string | null;
  isGrouped: boolean;
  renamingBoardId: string | null;
  onSelectBoard: (project: Project, boardId: string) => void;
  onBoardContextMenu: (event: React.MouseEvent, project: Project, board: ProjectBoardSummary) => void;
  onRenameBoard: (projectId: string, boardId: string, name: string) => void;
  onCancelRename: () => void;
  onReorderBoards: (projectId: string, boardIds: string[]) => void;
}

/**
 * A project's boards, one step in from its own row. They sort among themselves
 * in a drag context of their own, so a board can never be dropped on another
 * project and a project's drag never lands between two boards. Pointer only,
 * like the project rows: Enter and Space on a row open it.
 */
export function ProjectBoardList({
  project,
  boards,
  openBoardId,
  isGrouped,
  renamingBoardId,
  onSelectBoard,
  onBoardContextMenu,
  onRenameBoard,
  onCancelRename,
  onReorderBoards,
}: ProjectBoardListProps) {
  // Re-key DndContext on HMR; see src/renderer/utils/hmr-generation.ts.
  const hmrGeneration = useHmrGeneration();
  const [draggedBoardId, setDraggedBoardId] = useState<string | null>(null);
  const sensors = useSensors(useSensor(PointerSensor, POINTER_SENSOR_OPTIONS));
  const boardIds = useMemo(() => boards.map((board) => board.id), [boards]);
  const draggedBoard = boards.find((board) => board.id === draggedBoardId);

  const handleDragEnd = ({ active, over }: DragEndEvent) => {
    setDraggedBoardId(null);
    if (!over || active.id === over.id) return;
    const fromIndex = boardIds.indexOf(String(active.id));
    const toIndex = boardIds.indexOf(String(over.id));
    if (fromIndex === -1 || toIndex === -1) return;
    onReorderBoards(project.id, arrayMove(boardIds, fromIndex, toIndex));
  };

  return (
    <DndContext
      accessibility={DND_ACCESSIBILITY}
      key={hmrGeneration}
      sensors={sensors}
      collisionDetection={closestCenter}
      onDragStart={({ active }) => setDraggedBoardId(String(active.id))}
      onDragEnd={handleDragEnd}
      onDragCancel={() => setDraggedBoardId(null)}
    >
      <SortableContext items={boardIds} strategy={verticalListSortingStrategy}>
        <div data-testid={`project-boards-${project.id}`}>
          {boards.map((board) => (
            <BoardListItem
              key={board.id}
              project={project}
              board={board}
              isActive={board.id === openBoardId}
              isGrouped={isGrouped}
              isRenaming={board.id === renamingBoardId}
              onSelect={onSelectBoard}
              onContextMenu={onBoardContextMenu}
              onRename={onRenameBoard}
              onCancelRename={onCancelRename}
            />
          ))}
        </div>
      </SortableContext>
      <DragOverlay>
        {draggedBoard && <SidebarDragGhost name={boardNameOf(draggedBoard)} isActive={draggedBoard.id === openBoardId} />}
      </DragOverlay>
    </DndContext>
  );
}
