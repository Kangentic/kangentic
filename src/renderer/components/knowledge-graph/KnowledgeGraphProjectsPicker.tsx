/**
 * The Knowledge Graph's Projects picker: which projects the map shows and a
 * question is asked across. The shared `ProjectsPicker`, with the graph's rules:
 * only an indexed project can be picked, since there is no map to draw for one
 * that is not, and a selected project whose map is still loading or building
 * says so on its row.
 */

import { useCallback, useMemo } from 'react';
import { useLingui } from '@lingui/react/macro';
import type { KnowledgeGraphProjectSummary } from '../../../shared/types';
import { isIndexedProject } from '../../../shared/retrieval/index-summary';
import { ProjectsPicker, type ProjectsPickerItem } from '../ProjectsPicker';

export interface KnowledgeGraphProjectsPickerProps {
  projects: ReadonlyArray<KnowledgeGraphProjectSummary>;
  openProjectId: string | null;
  /** The projects in scope now: the open one when no scope is set. */
  selectedIds: ReadonlyArray<string>;
  /** Selected projects whose map cannot be drawn yet (loading or building). */
  pendingIds: ReadonlyArray<string>;
  onChange: (projectIds: string[]) => void;
}

export function KnowledgeGraphProjectsPicker({
  projects,
  openProjectId,
  selectedIds,
  pendingIds,
  onChange,
}: KnowledgeGraphProjectsPickerProps) {
  const { t } = useLingui();
  const indexedIds = useMemo(
    () => new Set(projects.filter((project) => isIndexedProject(project.conversations)).map((project) => project.id)),
    [projects],
  );
  const items = useMemo<ProjectsPickerItem[]>(() => projects.map((project) => {
    const conversationCount = project.conversations.toLocaleString();
    const taskRecordCount = project.taskRecords.toLocaleString();
    return {
      id: project.id,
      name: project.name,
      lastActivityMs: project.lastActivityMs,
      // The count is what the map draws; the task records it also searches are named on hover.
      count: project.conversations,
      countTip: t`${conversationCount} conversations, ${taskRecordCount} task records`,
    };
  }), [projects, t]);
  const isSelectable = useCallback((project: ProjectsPickerItem) => indexedIds.has(project.id), [indexedIds]);

  return (
    <ProjectsPicker
      projects={items}
      openProjectId={openProjectId}
      selectedIds={selectedIds}
      onChange={onChange}
      isSelectable={isSelectable}
      unselectableLabel={t`Not indexed`}
      unselectableTip={t`Nothing indexed yet, so there is no map to draw`}
      pendingIds={pendingIds}
      pendingLabel={t`Building`}
      testIdPrefix="knowledge-graph-projects"
    />
  );
}
