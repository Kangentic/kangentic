import React, { useState, useCallback, useRef, useEffect, useMemo } from 'react';
import {
  DndContext,
  DragOverlay,
} from '@dnd-kit/core';
import { SortableContext, verticalListSortingStrategy, arrayMove } from '@dnd-kit/sortable';
import { DND_ACCESSIBILITY } from '../../utils/dnd-accessibility';
import {
  Folder, FolderTree, PanelLeftClose, Search, X,
} from 'lucide-react';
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
import type { Project, ProjectGroup } from '../../../shared/types';
import {
  ProjectListItem,
  GroupHeader,
  ProjectContextMenu,
  GroupContextMenu,
  SidebarFooterActions,
  SidebarBackgroundMenu,
  useSidebarDragDrop,
  SidebarDropSlot,
  UNGROUPED_CONTAINER,
} from './project-sidebar';

// ─── Main Sidebar ──────────────────────────────────────────────

interface ProjectSidebarProps {
  onToggleSidebar: () => void;
}

export function ProjectSidebar({ onToggleSidebar }: ProjectSidebarProps) {
  const { t } = useLingui();
  const projects = useProjectStore((s) => s.projects);
  const groups = useProjectStore((s) => s.groups);
  const currentProject = useProjectStore((s) => s.currentProject);
  const openProject = useProjectStore((s) => s.openProject);
  const deleteProject = useProjectStore((s) => s.deleteProject);
  const reorderProjects = useProjectStore((s) => s.reorderProjects);
  const setProjectGroup = useProjectStore((s) => s.setProjectGroup);
  const createGroup = useProjectStore((s) => s.createGroup);
  const updateGroup = useProjectStore((s) => s.updateGroup);
  const deleteGroup = useProjectStore((s) => s.deleteGroup);
  const reorderGroups = useProjectStore((s) => s.reorderGroups);
  const toggleGroupCollapsed = useProjectStore((s) => s.toggleGroupCollapsed);
  const openProjectSettings = useConfigStore((state) => state.openProjectSettings);
  const { startAddProject } = useAddProject();

  const renameProject = useProjectStore((s) => s.renameProject);
  const [projectToDelete, setProjectToDelete] = useState<Project | null>(null);
  const [groupToDelete, setGroupToDelete] = useState<ProjectGroup | null>(null);
  const [creatingGroup, setCreatingGroup] = useState(false);
  const [newGroupName, setNewGroupName] = useState('');
  const newGroupInputRef = useRef<HTMLInputElement>(null);
  const [contextMenu, setContextMenu] = useState<{ position: { x: number; y: number }; project: Project } | null>(null);
  const [groupContextMenu, setGroupContextMenu] = useState<{ position: { x: number; y: number }; group: ProjectGroup } | null>(null);
  const [backgroundMenu, setBackgroundMenu] = useState<{ x: number; y: number } | null>(null);
  const [renamingProjectId, setRenamingProjectId] = useState<string | null>(null);
  const [renamingGroupId, setRenamingGroupId] = useState<string | null>(null);
  const [search, setSearch] = useState('');

  const {
    sensors,
    collisionDetection,
    sortedGroups,
    groupedProjectsMap,
    ungroupedProjects,
    activeId,
    dropPreview,
    handleDragStart,
    handleDragMove,
    handleDragEnd,
    handleDragCancel,
  } = useSidebarDragDrop(projects, groups, reorderProjects, setProjectGroup);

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

  useEffect(() => {
    if (creatingGroup && newGroupInputRef.current) {
      newGroupInputRef.current.focus();
    }
  }, [creatingGroup]);

  const handleNewGroup = () => {
    setCreatingGroup(!creatingGroup);
    setNewGroupName('');
  };

  const handleSubmitNewGroup = async () => {
    const trimmed = newGroupName.trim();
    if (trimmed) {
      await createGroup({ name: trimmed });
    }
    setCreatingGroup(false);
    setNewGroupName('');
  };

  const handleOpenSettings = (project: Project) => {
    openProjectSettings(project.path, project.name);
  };

  const handleDeleteClick = (project: Project) => {
    setProjectToDelete(project);
  };

  const handleConfirmDelete = async (_dontAskAgain: boolean) => {
    if (!projectToDelete) return;
    const wasActive = currentProject?.id === projectToDelete.id;
    const { id, name } = projectToDelete;
    // Closed first: main can take 30 seconds while another program holds the project's folder.
    setProjectToDelete(null);

    // Auto-select the first remaining project if the deleted one was active
    const openFirstRemaining = () => {
      if (!wasActive) return;
      const remaining = useProjectStore.getState().projects;
      if (remaining.length > 0) {
        openProject(remaining[0].id);
      }
    };

    try {
      const folderLeft = await deleteProject(id, openFirstRemaining);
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

  const handleGroupMoveUp = useCallback((groupId: string) => {
    const index = sortedGroups.findIndex((g) => g.id === groupId);
    if (index <= 0) return;
    const reordered = arrayMove(sortedGroups, index, index - 1);
    reorderGroups(reordered.map((g) => g.id));
  }, [sortedGroups, reorderGroups]);

  const handleGroupMoveDown = useCallback((groupId: string) => {
    const index = sortedGroups.findIndex((g) => g.id === groupId);
    if (index === -1 || index >= sortedGroups.length - 1) return;
    const reordered = arrayMove(sortedGroups, index, index + 1);
    reorderGroups(reordered.map((g) => g.id));
  }, [sortedGroups, reorderGroups]);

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
    setContextMenu({ position: { x: event.clientX, y: event.clientY }, project });
  }, []);

  const handleGroupContextMenu = useCallback((event: React.MouseEvent, group: ProjectGroup) => {
    event.preventDefault();
    event.stopPropagation();
    setGroupContextMenu({ position: { x: event.clientX, y: event.clientY }, group });
  }, []);

  const handleGroupRenameSubmit = useCallback(async (id: string, name: string) => {
    await updateGroup(id, name);
    setRenamingGroupId(null);
  }, [updateGroup]);

  const handleRenameProject = useCallback((id: string, name: string) => {
    renameProject(id, name);
    setRenamingProjectId(null);
  }, [renameProject]);

  const handleContextMenuMoveToGroup = useCallback((projectId: string, groupId: string) => {
    setProjectGroup(projectId, groupId);
  }, [setProjectGroup]);

  const handleContextMenuRemoveFromGroup = useCallback((projectId: string) => {
    setProjectGroup(projectId, null);
  }, [setProjectGroup]);

  const handleCancelRename = useCallback(() => setRenamingProjectId(null), []);

  const renderProjectItem = (project: Project, isGrouped: boolean) => {
    const isActive = currentProject?.id === project.id;
    return (
      <ProjectListItem
        key={project.id}
        project={project}
        isActive={isActive}
        isRenaming={renamingProjectId === project.id}
        isGrouped={isGrouped}
        onSelect={openProject}
        onContextMenu={handleContextMenu}
        onRename={handleRenameProject}
        onCancelRename={handleCancelRename}
        onOpenCommandTerminals={handleOpenCommandTerminals}
      />
    );
  };

  /**
   * One container's rows (a group's, or the ungrouped ones) in a SortableContext
   * of their own, so dnd-kit parts only the container a drag started in and no
   * row slides across a group header. A drag from another container shows its
   * slot row here instead, beside the row it would land next to.
   */
  const renderContainerRows = (container: string, containerProjects: Project[], isGrouped: boolean) => {
    const slot = dropPreview?.container === container ? dropPreview : null;
    const slotProject = slot ? projects.find((project) => project.id === slot.projectId) : undefined;
    const slotRow = slot && slotProject
      ? <SidebarDropSlot projectName={slotProject.name} heightPx={slot.heightPx} isGrouped={isGrouped} />
      : null;
    return (
      <SortableContext items={containerProjects.map((project) => project.id)} strategy={verticalListSortingStrategy}>
        <div data-sidebar-group-list={container}>
          {containerProjects.map((project) => (
            <React.Fragment key={project.id}>
              {slotRow && slot?.anchorId === project.id && slot.side === 'before' ? slotRow : null}
              {renderProjectItem(project, isGrouped)}
              {slotRow && slot?.anchorId === project.id && slot.side === 'after' ? slotRow : null}
            </React.Fragment>
          ))}
        </div>
      </SortableContext>
    );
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
      <div className="flex-shrink-0 px-3 py-2.5">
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
          {/* Groups with their projects */}
          {sortedGroups.map((group, groupIndex) => {
            const groupProjects = filteredGroupedProjects.get(group.id) || [];
            if (isSearching && groupProjects.length === 0) return null;
            const forceExpanded = isSearching && groupProjects.length > 0;
            const isExpanded = forceExpanded || !group.is_collapsed;
            return (
              <React.Fragment key={group.id}>
                <GroupHeader
                  group={group}
                  projectCount={groupProjects.length}
                  isRenaming={renamingGroupId === group.id}
                  onToggleCollapsed={toggleGroupCollapsed}
                  onRename={handleGroupRenameSubmit}
                  onContextMenu={handleGroupContextMenu}
                  onCancelRename={() => setRenamingGroupId(null)}
                />
                {isExpanded && groupProjects.length > 0 && renderContainerRows(group.id, groupProjects, true)}
                {groupIndex === sortedGroups.length - 1 && filteredUngroupedProjects.length > 0 && isExpanded && groupProjects.length > 0 && (
                  <div className="my-1.5 mx-3 border-b border-fg-disabled/50" />
                )}
              </React.Fragment>
            );
          })}

          {/* Ungrouped projects below all groups */}
          {filteredUngroupedProjects.length > 0 && renderContainerRows(UNGROUPED_CONTAINER, filteredUngroupedProjects, false)}

          {/* Inline group creation input */}
          {creatingGroup && (
            <div className="mx-2 my-1.5 flex items-center gap-2 px-3 py-2.5 rounded-md border border-accent/50 bg-surface-hover/30">
              <FolderTree size={16} className="text-accent-fg flex-shrink-0" />
              <input
                ref={newGroupInputRef}
                value={newGroupName}
                onChange={(event) => setNewGroupName(event.target.value)}
                // Keeps the native Copy / Paste menu on the text field: the
                // list container's own handler would otherwise swallow it.
                onContextMenu={(event) => event.stopPropagation()}
                onBlur={() => {
                  setCreatingGroup(false);
                  setNewGroupName('');
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') handleSubmitNewGroup();
                  if (event.key === 'Escape') {
                    setCreatingGroup(false);
                    setNewGroupName('');
                  }
                }}
                placeholder={t`Group name`}
                className="flex-1 min-w-0 text-sm bg-transparent text-fg outline-none placeholder:text-fg-disabled"
              />
            </div>
          )}

          <DragOverlay>
            {activeId && (() => {
              const project = projects.find((p) => p.id === activeId);
              if (!project) return null;
              const isActive = currentProject?.id === project.id;
              return (
                <div className={`bg-surface-raised border rounded px-3 py-1.5 text-sm shadow-lg opacity-90 ${
                  isActive ? 'border-accent text-fg' : 'border-edge text-fg-muted'
                }`}>
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="flex-shrink-0 w-1.5 h-1.5 rounded-full bg-fg-faint" />
                    <span className="truncate font-medium">{project.name}</span>
                  </div>
                </div>
              );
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

      <SidebarFooterActions onAddProject={startAddProject} onNewGroup={handleNewGroup} />

      {backgroundMenu && (
        <SidebarBackgroundMenu
          position={backgroundMenu}
          onAddProject={startAddProject}
          onNewGroup={handleNewGroup}
          onClose={() => setBackgroundMenu(null)}
        />
      )}

      {/* Project context menu */}
      {contextMenu && (
        <ProjectContextMenu
          position={contextMenu.position}
          project={contextMenu.project}
          groups={sortedGroups}
          onRename={(project) => setRenamingProjectId(project.id)}
          onOpenInExplorer={(project) => window.electronAPI.shell.openPath(project.path)}
          onOpenSettings={handleOpenSettings}
          onDelete={handleDeleteClick}
          onMoveToGroup={handleContextMenuMoveToGroup}
          onRemoveFromGroup={handleContextMenuRemoveFromGroup}
          onClose={() => setContextMenu(null)}
        />
      )}

      {/* Group context menu */}
      {groupContextMenu && (() => {
        const groupIndex = sortedGroups.findIndex((g) => g.id === groupContextMenu.group.id);
        return (
          <GroupContextMenu
            position={groupContextMenu.position}
            group={groupContextMenu.group}
            isFirst={groupIndex === 0}
            isLast={groupIndex === sortedGroups.length - 1}
            onRename={(group) => setRenamingGroupId(group.id)}
            onMoveUp={(group) => handleGroupMoveUp(group.id)}
            onMoveDown={(group) => handleGroupMoveDown(group.id)}
            onDelete={(group) => setGroupToDelete(group)}
            onClose={() => setGroupContextMenu(null)}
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
        const groupProjectCount = projects.filter((p) => p.group_id === groupToDelete.id).length;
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
