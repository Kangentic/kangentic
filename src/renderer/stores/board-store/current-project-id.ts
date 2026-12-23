import { useProjectStore } from '../project-store';

/** The open project's id, read when a load or a save starts and again before it publishes. */
export function currentProjectId(): string | null {
  return useProjectStore.getState().currentProject?.id ?? null;
}
