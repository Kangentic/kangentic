/**
 * Where an agent draws a task's artifact before it saves one (#1370 [60, 63]):
 * `.kangentic/drawings/<taskId>` in the folder the agent runs in. The Original's
 * answer names it, and a Design agent's edit hook allows writes there.
 *
 * A worktree takes its drawings with it. With no worktree they are in the project
 * folder, and a task's delete removes them with its artifacts
 * (`local-artifact-service.ts`).
 */

import path from 'node:path';
import { resolveProjectRoot } from '../../shared/git/git-utils';
import type { Task } from '../../shared/types';

export const DRAWINGS_FOLDER = 'drawings';

/** The folder on this computer. A remote project's caller maps it to the host's with `AgentPaths.toAgent`. */
export function drawingFolderFor(task: Pick<Task, 'id' | 'worktree_path'>, projectPath: string): string {
  return path.join(task.worktree_path ?? resolveProjectRoot(projectPath), '.kangentic', DRAWINGS_FOLDER, task.id);
}
