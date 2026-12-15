import React, { useState, useRef, useEffect, memo } from 'react';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { SORTABLE_ATTRIBUTES } from '../../../utils/dnd-accessibility';
import { useShallow } from 'zustand/react/shallow';
import { Ellipsis } from 'lucide-react';
import { useLingui } from '@lingui/react/macro';
import { SidebarActivityCounts } from './SidebarActivityCounts';
import { SidebarCommandTerminalIndicator } from './SidebarCommandTerminalIndicator';
import { SidebarPausedCount } from './SidebarPausedCount';
import { HostChip } from './HostChip';
import { Tooltip } from '../../Tooltip';
import { useSessionStore } from '../../../stores/session-store';
import { useProjectStore } from '../../../stores/project-store';
import { selectCommandTerminalSummary } from '../../../stores/session-store/transient-session-slice';
import { shownActivitySessionId } from '../../../stores/session-store/design-agent-session';
import { requiresUserInteraction } from '../../../../shared/activity-engine/activity-state';
import type { Project, ProjectPausedTask } from '../../../../shared/types';

/** One stable empty list, so a project with no paused cards never re-renders its row. */
const NO_PAUSED_TASKS: readonly ProjectPausedTask[] = Object.freeze([]);

export interface ProjectListItemProps {
  project: Project;
  isActive: boolean;
  isRenaming: boolean;
  isGrouped: boolean;
  onSelect: (id: string) => void;
  onContextMenu: (e: React.MouseEvent, project: Project) => void;
  onRename: (id: string, name: string) => void;
  onCancelRename: () => void;
  /** Jump to this project and reopen its Command Terminal layer. */
  onOpenCommandTerminals: (projectId: string) => void;
}

function ProjectListItemImpl({
  project,
  isActive,
  isRenaming,
  isGrouped,
  onSelect,
  onContextMenu,
  onRename,
  onCancelRename,
  onOpenCommandTerminals,
}: ProjectListItemProps) {
  const { t } = useLingui();
  const projectName = project.name;
  // Subscribe per-project to agent thinking/idle counts AND the Command Terminal
  // aggregate. Selector body iterates sessions on every store update, but useShallow
  // on the result means this item only re-renders when ITS OWN values change - not on
  // every activity transition for unrelated projects. Both live in ONE subscription
  // for that reason; a second useSessionStore call would re-render the row on any
  // store change the first selector happened to ignore.
  const { thinkingCount, idleCount, terminalCount, terminalTone } = useSessionStore(
    useShallow((store) => {
      let thinkingSessionsCount = 0;
      let idleSessionsCount = 0;
      for (const session of store.sessions) {
        // Transient (Command Terminal) sessions are deliberately excluded here and
        // surfaced by their own indicator instead: a Command Terminal is not a task
        // agent, and the two must stay readable side by side.
        if (session.status !== 'running' || session.transient) continue;
        if (session.projectId !== project.id) continue;
        if (requiresUserInteraction(store.sessionActivity[shownActivitySessionId(store, session.taskId, session.id)])) {
          idleSessionsCount += 1;
        } else {
          thinkingSessionsCount += 1;
        }
      }
      const terminals = selectCommandTerminalSummary(store.sessions, store.sessionActivity, project.id);
      return {
        thinkingCount: thinkingSessionsCount,
        idleCount: idleSessionsCount,
        terminalCount: terminals.count,
        terminalTone: terminals.tone,
      };
    }),
  );
  // Main builds every project's paused cards (the renderer has no task rows for a board that
  // is not open). The store keeps a project's array while its cards stay the same.
  const pausedTasks = useProjectStore((store) => store.pausedTasksByProject[project.id] ?? NO_PAUSED_TASKS);
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: project.id, attributes: SORTABLE_ATTRIBUTES });

  const [editName, setEditName] = useState(project.name);
  const renameInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (isRenaming && renameInputRef.current) {
      setEditName(project.name);
      renameInputRef.current.focus();
      renameInputRef.current.select();
    }
  }, [isRenaming, project.name]);

  const handleSubmitRename = () => {
    const trimmed = editName.trim();
    if (trimmed && trimmed !== project.name) {
      onRename(project.id, trimmed);
    } else {
      onCancelRename();
    }
  };

  const style: React.CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition: transition || undefined,
    opacity: isDragging ? 0.4 : 1,
  };

  return (
    // select-none-ok: scoped to the project name span below, so it never reaches
    // the rename input this row swaps in.
    <div
      ref={setNodeRef}
      style={style}
      {...attributes}
      {...listeners}
      role="button"
      tabIndex={0}
      onClick={() => onSelect(project.id)}
      onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') onSelect(project.id); }}
      onContextMenu={(event) => onContextMenu(event, project)}
      data-testid={`project-row-${project.id}`}
      data-active={isActive ? 'true' : 'false'}
      // The selected row is an inset tile, the app rail's own selected look, with
      // no accent strip: the strip sat on the rail's 1px border and was the only
      // selected state on the page that used the accent (#1251, 1C). The padding
      // makes up the 6px margin, so names and counts stay on the group headers'
      // lines. Hover is half the fill with a dimmer name (`ui-conventions.md`).
      className={`group mx-1.5 rounded-md text-left py-2.5 pr-1.5 text-sm transition-colors cursor-pointer outline-none ${
        isGrouped ? 'pl-6' : 'pl-2'
      } ${
        isActive
          ? 'bg-surface-hover text-fg'
          : 'text-fg-muted hover:bg-surface-hover/50 hover:text-fg-tertiary'
      }`}
    >
      <div className="flex items-center gap-2 min-w-0">
        {isRenaming ? (
          <input
            ref={renameInputRef}
            value={editName}
            onChange={(event) => setEditName(event.target.value)}
            onBlur={handleSubmitRename}
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.key === 'Enter') handleSubmitRename();
              if (event.key === 'Escape') {
                setEditName(project.name);
                onCancelRename();
              }
            }}
            className="flex-1 min-w-0 text-sm font-medium bg-transparent border-b border-accent text-fg outline-none px-0.5"
          />
        ) : (
          /* select-none sits on the name span rather than on the clickable row, so it never
             reaches the rename input the row swaps in above. Same placement as GroupHeader. */
          <span className="flex flex-1 min-w-0 items-center gap-1.5">
            <span className="truncate font-medium min-w-0 select-none" data-testid={`project-name-${project.id}`}>{project.name}</span>
            {project.remote ? <HostChip hostId={project.remote.hostId} /> : null}
          </span>
        )}
        <SidebarActivityCounts thinkingCount={thinkingCount} idleCount={idleCount} />
        {/* Stays in the right-aligned cluster rather than riding the project name.
            Names vary from "kangentic" to "acme-website-operations-dashboard", so a
            name-adjacent glyph lands at a different x on every row and cuts across
            the tidy count column; right-aligned, the indicators stack into one
            tabular column. It also sits AFTER the counts so the envelope and spinner
            stay `.first()` for the specs that resolve them positionally. */}
        <SidebarCommandTerminalIndicator
          projectId={project.id}
          projectName={project.name}
          count={terminalCount}
          tone={terminalTone}
          onOpen={onOpenCommandTerminals}
        />
        {/* The paused cards come last, in gray, after everything live: they are the one state
            at rest that waits on nobody. They hide below a 280px list. */}
        <SidebarPausedCount pausedTasks={pausedTasks} />
        <Tooltip label={t`More options`}>
          <button
            type="button"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              onContextMenu(event, project);
            }}
            className={`flex-shrink-0 p-1 rounded transition-[opacity,color,background-color] outline-none ${
              isActive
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
  );
}

export const ProjectListItem = memo(ProjectListItemImpl);
