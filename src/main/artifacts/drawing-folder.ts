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

/**
 * Ends the name of the folder a Publish is uploaded from (`publish-build.ts`), beside the task's
 * drawings and never in them: an agent saves its whole drawing folder as a version.
 */
export const PUBLISH_FOLDER_SUFFIX = '-publish';

/** The folder the task's agent runs in, on this computer: its worktree, else the project's own folder. */
export function agentRunFolderFor(task: Pick<Task, 'worktree_path'>, projectPath: string): string {
  return task.worktree_path ?? resolveProjectRoot(projectPath);
}

/** The folder on this computer. A remote project's caller maps it to the host's with `AgentPaths.toAgent`. */
export function drawingFolderFor(task: Pick<Task, 'id' | 'worktree_path'>, projectPath: string): string {
  return path.join(agentRunFolderFor(task, projectPath), '.kangentic', DRAWINGS_FOLDER, task.id);
}
