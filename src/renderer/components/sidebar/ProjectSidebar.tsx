import React, { useState, useCallback, useEffect, useMemo } from 'react';
import {
  DndContext,
  DragOverlay,
} from '@dnd-kit/core';
import { SortableContext, verticalListSortingStrategy, arrayMove } from '@dnd-kit/sortable';
import { DND_ACCESSIBILITY } from '../../utils/dnd-accessibility';
import { Folder, PanelLeftClose, Search, X } from 'lucide-react';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { useProjectStore } from '../../stores/project-store';
import { useConfigStore } from '../../stores/config-store';
import { useSessionStore } from '../../stores/session-store';
import { useToastStore } from '../../stores/toast-store';
import { ipcFailureToastFields } from '../../lib/ipc-error';
import { toastProjectFolderLeft } from '../../utils/project-folder-toast';
import { useHmrGeneration } from '../../utils/hmr-generation';
import { useAddProject } from '../../hooks/useAddProject';
import { ConfirmDialog } from '../dialogs/ConfirmDialog';
import { CountBadge } from '../CountBadge';
import { Tooltip } from '../Tooltip';
import { BOARD_TOOLBAR_HEIGHT_PX } from '../layout/app-chrome';
import { boardNameOf } from '../../../shared/board/project-boards';
import type { Project, ProjectBoardSummary, ProjectGroup } from '../../../shared/types';
import { createBoard, deleteBoard, editBoardColumns, openBoard, renameBoard, reorderBoards } from './project-sidebar/sidebar-board-actions';
import { moveProjectByStep, siblingProjects } from './project-sidebar/sidebar-project-order';
import { SIDEBAR_ROW_LIST_CLASS } from './project-sidebar/sidebar-row';
import {
  ProjectListItem,
  SidebarGroupBlock,
  ProjectContextMenu,
  GroupContextMenu,
  BoardContextMenu,
  GroupDragGhost,
  ProjectDragGhost,
  SidebarNameDialog,
  SidebarFooterActions,
  SidebarBackgroundMenu,
  useSidebarDragDrop,
  SidebarDropSlot,
  UngroupedDropSpot,
  UNGROUPED_CONTAINER,
  groupBlockId,
  type SidebarNameSubject,
} from './project-sidebar';

const NO_BOARDS: ProjectBoardSummary[] = [];

interface MenuTarget {
  position: { x: number; y: number };
  id: string;
}

// ─── Main Sidebar ──────────────────────────────────────────────

interface ProjectSidebarProps {
  onToggleSidebar: () => void;
}

export function ProjectSidebar({ onToggleSidebar }: ProjectSidebarProps) {
  const { t } = useLingui();
  const projects = useProjectStore((state) => state.projects);
  const groups = useProjectStore((state) => state.groups);
  const currentProject = useProjectStore((state) => state.currentProject);
  const openProject = useProjectStore((state) => state.openProject);
  const deleteProject = useProjectStore((state) => state.deleteProject);
  const reorderProjects = useProjectStore((state) => state.reorderProjects);
  const setProjectGroup = useProjectStore((state) => state.setProjectGroup);
  const createGroup = useProjectStore((state) => state.createGroup);
  const updateGroup = useProjectStore((state) => state.updateGroup);
  const deleteGroup = useProjectStore((state) => state.deleteGroup);
  const reorderGroups = useProjectStore((state) => state.reorderGroups);
  const toggleGroupCollapsed = useProjectStore((state) => state.toggleGroupCollapsed);
  const openProjectSettings = useConfigStore((state) => state.openProjectSettings);
  const { startAddProject } = useAddProject();

  const renameProject = useProjectStore((state) => state.renameProject);
  const boardsByProject = useProjectStore((state) => state.boardsByProject);
  const [projectToDelete, setProjectToDelete] = useState<Project | null>(null);
  const [groupToDelete, setGroupToDelete] = useState<ProjectGroup | null>(null);
  const [boardToDelete, setBoardToDelete] = useState<{ projectId: string; boardId: string } | null>(null);
  const [nameSubject, setNameSubject] = useState<SidebarNameSubject | null>(null);
  const [projectMenu, setProjectMenu] = useState<MenuTarget | null>(null);
  const [groupMenu, setGroupMenu] = useState<MenuTarget | null>(null);
  const [boardMenu, setBoardMenu] = useState<(MenuTarget & { projectId: string }) | null>(null);
  const [backgroundMenu, setBackgroundMenu] = useState<{ x: number; y: number } | null>(null);
  const [renamingProjectId, setRenamingProjectId] = useState<string | null>(null);
  const [renamingGroupId, setRenamingGroupId] = useState<string | null>(null);
  const [renamingBoardId, setRenamingBoardId] = useState<string | null>(null);
  const [search, setSearch] = useState('');

  const {
    sensors,
    collisionDetection,
    grouping,
    sortedGroups,
    groupedProjectsMap,
    ungroupedProjects,
    activeId,
    dropPreview,
    handleDragStart,
    handleDragMove,
    handleDragEnd,
    handleDragCancel,
  } = useSidebarDragDrop(projects, groups, reorderProjects, setProjectGroup, reorderGroups);

  // Re-key DndContext on HMR; see src/renderer/utils/hmr-generation.ts.
  const hmrGeneration = useHmrGeneration();
  // The re-keyed DndContext drops a drag in flight without firing onDragCancel,
  // and the drag state lives here, outside it. Clear it, or the slot row stays.
  useEffect(() => {
    handleDragCancel();
  }, [hmrGeneration, handleDragCancel]);

  const searchTerm = search.trim().toLowerCase();
  const isSearching = searchTerm.length > 0;

  const { filteredGroupedProjects, filteredUngroupedProjects } = useMemo(() => {
    if (!isSearching) {
      return {
        filteredGroupedProjects: groupedProjectsMap,
        filteredUngroupedProjects: ungroupedProjects,
      };
    }
    const match = (project: Project) =>
      project.name.toLowerCase().includes(searchTerm) ||
      project.path.toLowerCase().includes(searchTerm);

    const groupedFiltered = new Map<string, Project[]>();
    groupedProjectsMap.forEach((projectList, groupId) => {
      const kept = projectList.filter(match);
      if (kept.length > 0) groupedFiltered.set(groupId, kept);
    });
    const ungroupedFiltered = ungroupedProjects.filter(match);

    return {
      filteredGroupedProjects: groupedFiltered,
      filteredUngroupedProjects: ungroupedFiltered,
    };
  }, [isSearching, searchTerm, groupedProjectsMap, ungroupedProjects]);

  const totalFilteredCount =
    filteredUngroupedProjects.length +
    Array.from(filteredGroupedProjects.values()).reduce((sum, list) => sum + list.length, 0);

  /** Make what the name dialog asked for. False leaves the dialog open with the typed name. */
  const handleCreateNamed = async (subject: SidebarNameSubject, name: string): Promise<boolean> => {
    if (subject.kind === 'board') return createBoard(subject.projectId, name);
    if (subject.kind === 'duplicate') return createBoard(subject.projectId, name, subject.sourceBoardId);
    try {
      await createGroup({ name });
      return true;
    } catch (error) {
      // report-ok: main's IPC wrap reports the handler's rejection, and the toast shows its reason.
      useToastStore.getState().addToast({ title: t`Couldn't create group`, ...ipcFailureToastFields(error), variant: 'error' });
      return false;
    }
  };

  const handleOpenSettings = (project: Project) => {
    openProjectSettings(project.path, project.name);
  };

  const handleConfirmDelete = async (_dontAskAgain: boolean) => {
    if (!projectToDelete) return;
    const { id, name } = projectToDelete;
    // Closed first: main can take 30 seconds while another program holds the project's folder.
    setProjectToDelete(null);

    try {
      // The store opens the next project itself when this one was open.
      const folderLeft = await deleteProject(id);
      if (folderLeft) {
        toastProjectFolderLeft(folderLeft);
        return;
      }
      useToastStore.getState().addToast({
        title: t`Project deleted`,
        message: t`"${name}"`,
        variant: 'info',
      });
    } catch (error) {
      // report-ok: main's IPC wrap reports the handler's rejection, and the toast shows its reason.
      useToastStore.getState().addToast({
        title: t`Couldn't delete project`,
        ...ipcFailureToastFields(error),
        variant: 'error',
      });
    }
  };

  const handleConfirmDeleteGroup = async (_dontAskAgain: boolean) => {
    if (!groupToDelete) return;
    await deleteGroup(groupToDelete.id);
    setGroupToDelete(null);
  };

  const moveGroup = (groupId: string, step: 1 | -1) => {
    const index = sortedGroups.findIndex((group) => group.id === groupId);
    if (index === -1 || !sortedGroups[index + step]) return;
    reorderGroups(arrayMove(sortedGroups, index, index + step).map((group) => group.id));
  };

  const moveProject = (projectId: string, step: 1 | -1) => {
    const order = moveProjectByStep(grouping, projectId, step);
    if (order) reorderProjects(order);
  };

  const moveBoard = (projectId: string, boardId: string, step: 1 | -1) => {
    const boardIds = (boardsByProject[projectId]?.boards ?? NO_BOARDS).map((board) => board.id);
    const index = boardIds.indexOf(boardId);
    if (index === -1 || !boardIds[index + step]) return;
    void reorderBoards(projectId, arrayMove(boardIds, index, index + step));
  };

  /**
   * Jump to a project and reopen its Command Terminal layer, from the row's
   * terminal indicator. Routes through the same one-shot flag the notification
   * click path uses; `useCommandBar` consumes it once `currentProjectId` settles.
   *
   * The flag is armed only once the switch is CONFIRMED, not merely awaited.
   * Awaiting alone is not enough: `openProject` never throws and RESOLVES with
   * an outcome other than `'opened'` on every failure (a moved/renamed folder
   * routes to the "Locate Folder" dialog; anything else is a toast the store
   * already raised). Arming on a non-`'opened'` outcome would let
   * `useCommandBar`'s effect open the layer on the OUTGOING project.
   *
   * Reads the current project from the store instead of closing over it so this
   * callback stays referentially stable. It is passed to every memoized
   * `ProjectListItem`, so a new identity on each project switch would defeat
   * `memo` for the whole list.
   */
  const handleOpenCommandTerminals = useCallback(async (projectId: string) => {
    if (useProjectStore.getState().currentProject?.id !== projectId) {
      // The store already reported why (a toast, or the missing-path
      // dialog); there is nothing to open, so leave the flag disarmed.
      const outcome = await openProject(projectId);
      if (outcome !== 'opened') return;
    }
    useSessionStore.getState().setPendingOpenCommandTerminal(true);
  }, [openProject]);

  const handleContextMenu = useCallback((event: React.MouseEvent, project: Project) => {
    event.preventDefault();
    event.stopPropagation();
    setProjectMenu({ position: { x: event.clientX, y: event.clientY }, id: project.id });
  }, []);

  const handleGroupContextMenu = useCallback((event: React.MouseEvent, group: ProjectGroup) => {
    event.preventDefault();
    event.stopPropagation();
    setGroupMenu({ position: { x: event.clientX, y: event.clientY }, id: group.id });
  }, []);

  const handleBoardContextMenu = useCallback((event: React.MouseEvent, project: Project, board: ProjectBoardSummary) => {
    event.preventDefault();
    event.stopPropagation();
    setBoardMenu({ position: { x: event.clientX, y: event.clientY }, id: board.id, projectId: project.id });
  }, []);

  const handleSelectBoard = useCallback((project: Project, boardId: string) => {
    void openBoard(project.id, boardId);
  }, []);

  const handleRenameBoard = useCallback((projectId: string, boardId: string, name: string) => {
    setRenamingBoardId(null);
    void renameBoard(projectId, boardId, name);
  }, []);

  const handleReorderBoards = useCallback((projectId: string, boardIds: string[]) => {
    void reorderBoards(projectId, boardIds);
  }, []);

  const handleGroupRenameSubmit = useCallback(async (id: string, name: string) => {
    await updateGroup(id, name);
    setRenamingGroupId(null);
  }, [updateGroup]);

  const handleRenameProject = useCallback((id: string, name: string) => {
    renameProject(id, name);
    setRenamingProjectId(null);
  }, [renameProject]);

  const handleCancelRename = useCallback(() => {
    setRenamingProjectId(null);
    setRenamingBoardId(null);
  }, []);

  const renderProjectItem = (project: Project, isGrouped: boolean) => {
    const isActive = currentProject?.id === project.id;
    return (
      <ProjectListItem
        key={project.id}
        project={project}
        isActive={isActive}
        isRenaming={renamingProjectId === project.id}
        isGrouped={isGrouped}
        renamingBoardId={boardsByProject[project.id]?.boards.some((board) => board.id === renamingBoardId) ? renamingBoardId : null}
        onSelect={openProject}
        onContextMenu={handleContextMenu}
        onRename={handleRenameProject}
        onCancelRename={handleCancelRename}
        onOpenCommandTerminals={handleOpenCommandTerminals}
        onSelectBoard={handleSelectBoard}
        onBoardContextMenu={handleBoardContextMenu}
        onRenameBoard={handleRenameBoard}
        onReorderBoards={handleReorderBoards}
      />
    );
  };

  /** The slot row a drag opens in this container, or null. */
  const renderSlotRow = (container: string, isGrouped: boolean) => {
    if (dropPreview?.container !== container) return null;
    const slotProject = projects.find((project) => project.id === dropPreview.projectId);
    return slotProject
      ? <SidebarDropSlot projectName={slotProject.name} heightPx={dropPreview.heightPx} isGrouped={isGrouped} />
      : null;
  };

  /**
   * One container's rows (a group's, or the ungrouped ones) in a SortableContext
   * of their own, so dnd-kit parts only the container a drag started in and no
   * row slides across a group header. A drag from another container shows its
   * slot row here instead, beside the row it would land next to.
   */
  const renderContainerRows = (container: string, containerProjects: Project[], isGrouped: boolean) => {
    const slotRow = renderSlotRow(container, isGrouped);
    return (
      <SortableContext items={containerProjects.map((project) => project.id)} strategy={verticalListSortingStrategy}>
        <div data-sidebar-group-list={container} className={SIDEBAR_ROW_LIST_CLASS}>
          {containerProjects.map((project) => (
            <React.Fragment key={project.id}>
              {slotRow && dropPreview?.anchorId === project.id && dropPreview.side === 'before' ? slotRow : null}
              {renderProjectItem(project, isGrouped)}
              {slotRow && dropPreview?.anchorId === project.id && dropPreview.side === 'after' ? slotRow : null}
            </React.Fragment>
          ))}
        </div>
      </SortableContext>
    );
  };

  // A search shows only the groups with a match, unfolded.
  const shownGroups = sortedGroups.filter((group) => !isSearching || filteredGroupedProjects.has(group.id));
  const isGroupExpanded = (group: ProjectGroup) => isSearching || !group.is_collapsed;
  const handleAddGroup = () => setNameSubject({ kind: 'group' });
  const handleAddBoard = () => {
    if (currentProject) setNameSubject({ kind: 'board', projectId: currentProject.id });
  };

  return (
    <div className="w-full h-full bg-surface-raised flex flex-col flex-shrink-0">
      {/* The header row is the board toolbar's height, with or without a project
          open, so its line and the toolbar's are one line from the rail to the
          window's edge (#1251, 5A; #1363). The search field sits under it. */}
      <div
        className="flex flex-shrink-0 items-center gap-2 px-3 border-b border-edge box-border"
        style={{ height: BOARD_TOOLBAR_HEIGHT_PX }}
        data-testid="project-sidebar-header"
      >
        <span className="text-xs font-semibold uppercase tracking-wider text-fg-faint">
          <Trans>Projects</Trans>
        </span>
        {projects.length > 0 && (
          <CountBadge count={projects.length} variant="tinted" size="pill" className="text-fg-faint" testId="sidebar-projects-count" />
        )}
        <div className="flex-1 min-w-0" />
        {/* Hide sits at the panel's outer corner, away from the rail's Projects
            item, which does the same thing. At the head of the row the two sat
            side by side. It is the panel icon the Command Terminal's rail folds
            with, and the icon alone: a word here was noise the icon does not
            need. `-mr-1` puts its ink on the search field's right edge. */}
        <Tooltip label={t`Hide projects`} keys="view.toggleSidebar">
          <button
            type="button"
            onClick={onToggleSidebar}
            className="-mr-1 flex-shrink-0 p-1 hover:bg-surface-hover rounded text-fg-muted hover:text-fg transition-colors"
            aria-label={t`Hide projects`}
            data-testid="sidebar-collapse-button"
          >
            <PanelLeftClose size={16} />
          </button>
        </Tooltip>
      </div>
      {/* It stays put while the list scrolls, so its line marks that edge. */}
      <div className="flex-shrink-0 px-3 py-2.5 border-b border-edge">
        <div className="relative">
          <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-fg-disabled pointer-events-none" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                setSearch('');
                (e.target as HTMLInputElement).blur();
              }
            }}
            placeholder={t`Search projects...`}
            data-testid="project-sidebar-search"
            className="w-full h-8 bg-surface/50 border border-edge/50 rounded-md text-xs text-fg placeholder-fg-muted pl-7 pr-7 outline-none focus:border-edge-input transition-colors"
          />
          {search && (
            <Tooltip label={t`Clear search`}>
              <button
                type="button"
                onClick={() => setSearch('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-fg-disabled hover:text-fg-muted transition-colors"
                data-testid="project-sidebar-search-clear"
                aria-label={t`Clear search`}
              >
                <X size={14} />
              </button>
            </Tooltip>
          )}
        </div>
      </div>

      {/* Right-clicking the list's empty space used to fall through to
          Electron's native Copy / Paste / Select All menu, which offers nothing
          a project list can act on. Rows and group headers stopPropagation in
          their own handlers, so this only fires on genuine dead space. */}
      {/* A size container, so a row's paused count hides below a 280px list
          (`@[280px]:flex` in SidebarPausedCount) whatever the window is doing. */}
      <div
        className="@container flex-1 overflow-y-auto"
        data-testid="sidebar-project-list"
        onContextMenu={(event) => {
          event.preventDefault();
          setBackgroundMenu({ x: event.clientX, y: event.clientY });
        }}
      >
        <DndContext
          accessibility={DND_ACCESSIBILITY}
          key={hmrGeneration}
          sensors={sensors}
          collisionDetection={collisionDetection}
          onDragStart={handleDragStart}
          onDragMove={handleDragMove}
          onDragOver={handleDragMove}
          onDragEnd={handleDragEnd}
          onDragCancel={handleDragCancel}
        >
          {/* Ungrouped projects above every group */}
          {filteredUngroupedProjects.length > 0
            ? renderContainerRows(UNGROUPED_CONTAINER, filteredUngroupedProjects, false)
            : <UngroupedDropSpot>{renderSlotRow(UNGROUPED_CONTAINER, false)}</UngroupedDropSpot>}

          {/* Groups with their projects */}
          <SortableContext items={shownGroups.map((group) => groupBlockId(group.id))} strategy={verticalListSortingStrategy}>
            {shownGroups.map((group) => {
              const groupProjects = filteredGroupedProjects.get(group.id) || [];
              const isExpanded = isGroupExpanded(group);
              return (
                <SidebarGroupBlock
                  key={group.id}
                  group={group}
                  projects={groupProjects}
                  isExpanded={isExpanded}
                  isFirstRow={filteredUngroupedProjects.length === 0 && group.id === shownGroups[0].id}
                  isRenaming={renamingGroupId === group.id}
                  onToggleCollapsed={toggleGroupCollapsed}
                  onRename={handleGroupRenameSubmit}
                  onContextMenu={handleGroupContextMenu}
                  onCancelRename={() => setRenamingGroupId(null)}
                  onOpenCommandTerminals={handleOpenCommandTerminals}
                >
                  {isExpanded && groupProjects.length > 0 && renderContainerRows(group.id, groupProjects, true)}
                </SidebarGroupBlock>
              );
            })}
          </SortableContext>

          <DragOverlay>
            {activeId && (() => {
              const group = shownGroups.find((candidate) => groupBlockId(candidate.id) === activeId);
              if (group) {
                return <GroupDragGhost group={group} projects={filteredGroupedProjects.get(group.id) ?? []} isExpanded={isGroupExpanded(group)} />;
              }
              const project = projects.find((project) => project.id === activeId);
              if (!project) return null;
              const isGrouped = !ungroupedProjects.some((candidate) => candidate.id === project.id);
              return <ProjectDragGhost project={project} isActive={currentProject?.id === project.id} isGrouped={isGrouped} />;
            })()}
          </DragOverlay>
        </DndContext>
        {projects.length === 0 && (
          <div className="p-6 text-center">
            <Folder size={32} className="mx-auto text-fg-disabled mb-2" />
            <div className="text-sm text-fg-faint"><Trans>No projects yet</Trans></div>
            <div className="text-xs text-fg-disabled mt-1"><Trans>Use Add project below to open a folder</Trans></div>
          </div>
        )}
        {projects.length > 0 && isSearching && totalFilteredCount === 0 && (
          <div className="p-6 text-center">
            <Search size={24} className="mx-auto text-fg-disabled mb-2" />
            <div className="text-sm text-fg-faint"><Trans>No projects match</Trans></div>
            <div className="text-xs text-fg-disabled mt-1 truncate">{t`"${search}"`}</div>
          </div>
        )}
      </div>

      <SidebarFooterActions
        onAddProject={() => { void startAddProject(); }}
        onAddGroup={handleAddGroup}
        onAddBoard={handleAddBoard}
        openProjectName={currentProject?.name ?? null}
      />

      {backgroundMenu && (
        <SidebarBackgroundMenu
          position={backgroundMenu}
          openProjectName={currentProject?.name ?? null}
          onAddGroup={handleAddGroup}
          onAddProject={() => { void startAddProject(); }}
          onAddBoard={handleAddBoard}
          onClose={() => setBackgroundMenu(null)}
        />
      )}

      {projectMenu && (() => {
        const project = projects.find((candidate) => candidate.id === projectMenu.id);
        if (!project) return null;
        const boards = boardsByProject[project.id]?.boards ?? NO_BOARDS;
        const siblings = siblingProjects(grouping, project.id);
        return (
          <ProjectContextMenu
            position={projectMenu.position}
            project={project}
            groups={sortedGroups}
            hasSeveralBoards={boards.length > 1}
            canDuplicateBoard={boards.length > 0}
            isFirst={siblings[0]?.id === project.id}
            isLast={siblings.at(-1)?.id === project.id}
            onRename={() => setRenamingProjectId(project.id)}
            onEditColumns={() => { void editBoardColumns(project.id, null); }}
            onOpenSettings={() => handleOpenSettings(project)}
            onOpenInExplorer={() => window.electronAPI.shell.openPath(project.path)}
            onAddBoard={() => setNameSubject({ kind: 'board', projectId: project.id })}
            onDuplicateBoard={() => setNameSubject({ kind: 'duplicate', projectId: project.id, sourceBoardId: boards[0].id })}
            onMoveUp={() => moveProject(project.id, -1)}
            onMoveDown={() => moveProject(project.id, 1)}
            onMoveToGroup={(groupId) => setProjectGroup(project.id, groupId)}
            onDelete={() => setProjectToDelete(project)}
            onClose={() => setProjectMenu(null)}
          />
        );
      })()}

      {boardMenu && (() => {
        const { projectId } = boardMenu;
        const project = projects.find((candidate) => candidate.id === projectId);
        const boards = boardsByProject[projectId]?.boards ?? NO_BOARDS;
        const board = boards.find((candidate) => candidate.id === boardMenu.id);
        if (!project || !board) return null;
        return (
          <BoardContextMenu
            position={boardMenu.position}
            isFirst={boards[0].id === board.id}
            isLast={boards.at(-1)?.id === board.id}
            onRename={() => setRenamingBoardId(board.id)}
            onEditColumns={() => { void editBoardColumns(projectId, board.id); }}
            onOpenInExplorer={() => window.electronAPI.shell.openPath(project.path)}
            onDuplicate={() => setNameSubject({ kind: 'duplicate', projectId, sourceBoardId: board.id })}
            onMoveUp={() => moveBoard(projectId, board.id, -1)}
            onMoveDown={() => moveBoard(projectId, board.id, 1)}
            onDelete={() => setBoardToDelete({ projectId, boardId: board.id })}
            onClose={() => setBoardMenu(null)}
          />
        );
      })()}

      {groupMenu && (() => {
        const group = sortedGroups.find((candidate) => candidate.id === groupMenu.id);
        if (!group) return null;
        return (
          <GroupContextMenu
            position={groupMenu.position}
            isFirst={sortedGroups[0].id === group.id}
            isLast={sortedGroups.at(-1)?.id === group.id}
            onRename={() => setRenamingGroupId(group.id)}
            onAddProject={() => { void startAddProject(group.id); }}
            onMoveUp={() => moveGroup(group.id, -1)}
            onMoveDown={() => moveGroup(group.id, 1)}
            onDelete={() => setGroupToDelete(group)}
            onClose={() => setGroupMenu(null)}
          />
        );
      })()}

      {nameSubject && (
        <SidebarNameDialog
          subject={nameSubject}
          boards={nameSubject.kind === 'group' ? NO_BOARDS : boardsByProject[nameSubject.projectId]?.boards ?? NO_BOARDS}
          onCreate={(name) => handleCreateNamed(nameSubject, name)}
          onClose={() => setNameSubject(null)}
        />
      )}

      {boardToDelete && (() => {
        // Read as the dialog shows, so its count follows a task that comes or goes meanwhile.
        const { projectId, boardId } = boardToDelete;
        const board = boardsByProject[projectId]?.boards.find((candidate) => candidate.id === boardId);
        if (!board) return null;
        const boardName = boardNameOf(board);
        const { taskCount } = board;
        return (
          <ConfirmDialog
            title={t`Delete board`}
            message={
              <p>
                {taskCount === 0
                  ? <Trans>Delete <strong>{boardName}</strong>?</Trans>
                  : <Trans>Delete <strong>{boardName}</strong> and its <Plural value={taskCount} one="# task" other="# tasks" />?</Trans>}
              </p>
            }
            confirmLabel={t`Delete`}
            variant="danger"
            onConfirm={() => {
              setBoardToDelete(null);
              void deleteBoard(projectId, boardId);
            }}
            onCancel={() => setBoardToDelete(null)}
          />
        );
      })()}

      {projectToDelete && (() => {
        const projectName = projectToDelete.name;
        return (
        <ConfirmDialog
          title={t`Delete Project`}
          message={
            <p>
              <Trans>Are you sure you want to delete <strong>&quot;{projectName}&quot;</strong>?</Trans>
              {' '}
              <Trans>This will remove the project from Kangentic but won&apos;t delete any files on disk.</Trans>
            </p>
          }
          confirmLabel={t`Delete`}
          variant="danger"
          onConfirm={handleConfirmDelete}
          onCancel={() => setProjectToDelete(null)}
        />
        );
      })()}

      {groupToDelete && (() => {
        const groupProjectCount = projects.filter((project) => project.group_id === groupToDelete.id).length;
        const groupName = groupToDelete.name;
        return (
        <ConfirmDialog
          title={t`Delete Group`}
          message={
            <p>
              <Trans>Delete group <strong>&quot;{groupName}&quot;</strong>?</Trans>
              {' '}
              <Plural
                value={groupProjectCount}
                one="Its # project will become ungrouped."
                other="Its # projects will become ungrouped."
              />
            </p>
          }
          confirmLabel={t`Delete`}
          variant="danger"
          onConfirm={handleConfirmDeleteGroup}
          onCancel={() => setGroupToDelete(null)}
        />
        );
      })()}
    </div>
  );
}
