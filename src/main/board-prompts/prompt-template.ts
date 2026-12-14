/**
 * Task template variables in a saved prompt (#1403). A prompt may say
 * `{{title}}` or `{{branchName}}`, which resolve against the task whose agent
 * gets it, as a spawn prompt's do (`interpolateTaskTemplate`: an empty or
 * unknown variable is dropped). A prompt sent to a Command Terminal has no task,
 * so every variable is dropped.
 *
 * A prompt held for a task with no agent is stored as written and resolved when
 * an agent gets it (`claimHeldMessages`), so it names the task as it is then.
 */

import type { IpcContext } from '../ipc/ipc-context';
import type { Task } from '../../shared/types';
import { interpolateTaskTemplate, resolveTaskTemplateVars } from '../agent/shared';
import { resolveDefaultBaseBranch } from '../ipc/handlers/git-stats-capture';
import { getDevPortForTask } from '../dev-ports/dev-port-allocator';
import { getProjectRepos } from '../ipc/helpers/project-repos';
import { readWorkflowPromptFacts } from '../workflows/workflow-prompt-facts';
import { configuredDesignGuide } from '../artifacts/design-guide-delivery';

/** The task variables a saved prompt sent to `task` resolves with. No move: a prompt is not one. */
export function promptTemplateVarsForTask(context: IpcContext, projectId: string, task: Task): Record<string, string> {
  const project = context.projectRepo.getById(projectId);
  const projectPath = project?.path ?? null;
  return resolveTaskTemplateVars({
    task,
    defaultBaseBranch: resolveDefaultBaseBranch(context, projectPath),
    attachmentPaths: getProjectRepos(context, projectId).attachments.getPathsForTask(task.id),
    devPort: getDevPortForTask(task.id),
    projectPath,
    projectName: project?.name ?? null,
    move: null,
    workflow: readWorkflowPromptFacts(task, projectId),
    designGuide: configuredDesignGuide(context.configManager, projectPath),
  });
}

/** A saved prompt's text for `task`'s agent. */
export function interpolatePromptForTask(context: IpcContext, projectId: string, task: Task, body: string): string {
  return interpolateTaskTemplate(body, promptTemplateVarsForTask(context, projectId, task));
}

/** A saved prompt's text for a Command Terminal, which has no task: every variable is dropped. */
export function interpolatePromptWithoutTask(body: string): string {
  return interpolateTaskTemplate(body, {});
}
