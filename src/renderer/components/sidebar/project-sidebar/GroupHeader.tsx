import React, { useCallback } from 'react';
import { useDroppable, type DraggableSyntheticListeners } from '@dnd-kit/core';
import { ChevronDown, ChevronRight, Ellipsis } from 'lucide-react';
import { useLingui } from '@lingui/react/macro';
import { useShallow } from 'zustand/react/shallow';
import { Tooltip } from '../../Tooltip';
import { useProjectStore } from '../../../stores/project-store';
import { useSessionStore } from '../../../stores/session-store';
import type { Project, ProjectGroup } from '../../../../shared/types';
import { SidebarRenameInput } from './SidebarRenameInput';
import { SidebarRowCounts } from './SidebarRowCounts';
import { countRunningAgents, rollUpCommandTerminals } from './sidebar-counts';
import { groupHeaderId } from './sidebar-drop';

export interface GroupHeaderProps {
  group: ProjectGroup;
  /** The projects a folded group counts for. */
  projects: Project[];
  isExpanded: boolean;
  /** First in the list, where the search box's own line stands in for this row's. */
  isFirstRow: boolean;
  isRenaming: boolean;
  onToggleCollapsed: (id: string) => void;
  onRename: (id: string, name: string) => void;
  onContextMenu: (event: React.MouseEvent, group: ProjectGroup) => void;
  onCancelRename: () => void;
  onOpenCommandTerminals: (projectId: string) => void;
  /** Makes the header what drags its group (`SidebarGroupBlock`). */
  dragHandle: {
    ref: (element: HTMLDivElement | null) => void;
    listeners: DraggableSyntheticListeners;
  };
}

export const GROUP_NAME_CLASS = 'text-xs font-semibold uppercase tracking-wider';

export function GroupHeader({
  group,
  projects,
  isExpanded,
  isFirstRow,
  isRenaming,
  onToggleCollapsed,
  onRename,
  onContextMenu,
  onCancelRename,
  onOpenCommandTerminals,
  dragHandle,
}: GroupHeaderProps) {
  const { t } = useLingui();
  const groupName = group.name;
  const { setNodeRef, isOver } = useDroppable({ id: groupHeaderId(group.id) });
  const { ref: setHandleRef, listeners } = dragHandle;
  const setHeaderRef = useCallback((element: HTMLDivElement | null) => {
    setNodeRef(element);
    setHandleRef(element);
  }, [setNodeRef, setHandleRef]);

  const handleRowClick = (event: React.MouseEvent) => {
    if (isRenaming) return;
    const target = event.target as HTMLElement;
    if (target.closest('button') || target.closest('[data-group-actions]')) return;
    onToggleCollapsed(group.id);
  };

  return (
    // select-none-ok: scoped to the group name span below, so it never reaches
    // the rename input this row swaps in.
    <div
      ref={setHeaderRef}
      {...listeners}
      onClick={handleRowClick}
      onContextMenu={(event) => onContextMenu(event, group)}
      data-testid={`project-group-${group.id}`}
      className={`sidebar-group-row group flex items-center gap-1.5 pl-[5px] pr-3 py-2 cursor-pointer transition-colors ${
        isFirstRow ? 'border-t-0' : ''
      } ${isOver ? 'bg-accent/10 ring-1 ring-inset ring-accent/50' : ''}`}
    >
      {/* Chevron indicator */}
      <span className="-mr-0.5 flex-shrink-0 p-0.5 text-fg-muted">
        {isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
      </span>

      <div className="flex-1 min-w-0 flex items-center gap-1.5">
        {isRenaming ? (
          <SidebarRenameInput
            name={group.name}
            textClass={GROUP_NAME_CLASS}
            onRename={(name) => onRename(group.id, name)}
            onCancel={onCancelRename}
          />
        ) : (
          <span className={`min-w-0 text-fg truncate select-none ${GROUP_NAME_CLASS}`}>{group.name}</span>
        )}
      </div>

      {!isExpanded && <GroupCounts groupName={groupName} projects={projects} onOpenCommandTerminals={onOpenCommandTerminals} />}

      <Tooltip label={t`Group options (or right-click)`}>
        <button
          type="button"
          data-group-actions
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            onContextMenu(event, group);
          }}
          className="flex-shrink-0 p-1 rounded text-fg-disabled hover:text-fg-muted hover:bg-surface-hover/60 transition-[opacity,color,background-color] opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
          data-testid={`group-menu-${group.id}`}
          aria-label={t`Open menu for group ${groupName}`}
        >
          <Ellipsis size={14} />
        </button>
      </Tooltip>
    </div>
  );
}

/** What is going on in a folded group: the counts its projects' rows would show, added up. */
export function GroupCounts({ groupName, projects, onOpenCommandTerminals }: {
  groupName: string;
  projects: Project[];
  onOpenCommandTerminals: (projectId: string) => void;
}) {
  const { idleCount, thinkingCount, terminalCount, terminalTone, terminalProjectId } = useSessionStore(
    useShallow((store) => {
      const projectIds = projects.map((project) => project.id);
      return {
        ...countRunningAgents(store, (session) => projectIds.includes(session.projectId)),
        ...rollUpCommandTerminals(store, projectIds),
      };
    }),
  );
  const pausedTasks = useProjectStore(useShallow((store) => (
    projects.flatMap((project) => store.pausedTasksByProject[project.id] ?? [])
  )));
  return (
    <span className="-mr-1.5 flex flex-shrink-0 items-center gap-2">
      <SidebarRowCounts
        idleCount={idleCount}
        thinkingCount={thinkingCount}
        terminals={terminalProjectId === null ? null : {
          projectId: terminalProjectId,
          ownerName: groupName,
          count: terminalCount,
          tone: terminalTone,
          onOpen: onOpenCommandTerminals,
        }}
        pausedTasks={pausedTasks}
      />
    </span>
  );
}
