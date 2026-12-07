import { useBoardStore } from '../stores/board-store';
import { useProjectStore } from '../stores/project-store';
import { usePrSignInStore } from '../stores/pr-sign-in-store';
import { reportRendererFailure } from './renderer-failure';

/**
 * After a Connect dialog in Import saves a sign-in: ask again which PR links' hosts
 * have none, so a tip's Connect line goes, and re-read the PR of every task on the
 * board whose host just got one, so its pill shows the state now readable instead of
 * waiting for the background refresh. Every Connect dialog's save comes through here.
 */
export async function afterSignInSaved(): Promise<void> {
  const before = usePrSignInStore.getState().missingByUrl;
  await usePrSignInStore.getState().loadSignIns();
  const after = usePrSignInStore.getState().missingByUrl;
  const connectedUrls = new Set(Object.keys(before).filter((prUrl) => before[prUrl] !== null && after[prUrl] === null));
  if (connectedUrls.size === 0) return;
  const projectId = useProjectStore.getState().currentProject?.id ?? null;
  const tasks = useBoardStore.getState().tasks.filter((task) => task.pr_url !== null && connectedUrls.has(task.pr_url));
  await Promise.all(tasks.map(async (task) => {
    try {
      await window.electronAPI.tasks.resolvePr(task.id, projectId);
    } catch (error) {
      reportRendererFailure('pr-sign-in', 'resolve', error);
    }
  }));
}
