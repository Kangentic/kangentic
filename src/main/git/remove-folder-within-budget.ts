import { deleteTreeWithoutFollowingLinks } from './removed-worktrees';
import { isRemovalTimeoutError, removeWithRetry } from './rm-with-retry';
import { isShuttingDown } from '../shutdown-state';

/** How long a project delete keeps trying a folder another program holds. */
const FOLDER_REMOVAL_BUDGET_MS = 30_000;

/**
 * Delete a deleted project's folder without blocking main, trying again while
 * another program holds something in it. Resolves once the folder is gone, or
 * once nobody waits for it: `signal` aborted, or the app is quitting. Rejects
 * with the last pass's own failure when the budget runs out.
 */
export async function removeFolderWithinBudget(folder: string, signal?: AbortSignal): Promise<void> {
  try {
    await removeWithRetry(folder, {
      budgetMs: FOLDER_REMOVAL_BUDGET_MS,
      signal,
      // Never `fs.rm`: this walker enters no link, not even one made during the wait.
      removePass: async () => {
        await deleteTreeWithoutFollowingLinks(folder, {
          beforeBatch: async () => !signal?.aborted && !isShuttingDown(),
          onRemoved: () => undefined,
        });
      },
    });
  } catch (error) {
    if (signal?.aborted || isShuttingDown()) return;
    // The errno the last pass met, so a report groups on it and not on the wrapper.
    throw isRemovalTimeoutError(error) ? (error.cause ?? error) : error;
  }
}
