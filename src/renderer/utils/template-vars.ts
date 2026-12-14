import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import { stripShellMetacharacters } from '../../shared/templates/template-escape';

export interface ShortcutContext {
  cwd: string;
  branchName: string;
  taskTitle: string;
  projectPath: string;
}

/** A variable a template field offers: its chip and a one-line description. */
export interface TemplateVariableOption {
  name: string;
  chip: string;
  /** Resolve it where it renders (`translateText`). */
  description: MessageDescriptor;
  /** Shown under a value that is usually empty. */
  availability?: MessageDescriptor;
}

/**
 * The variables a shortcut's command takes, for its field's picker and
 * highlight. Kept beside `resolveShortcutCommand`, which resolves exactly these,
 * and apart from the task template catalog, which is a different system.
 */
export const SHORTCUT_TEMPLATE_VARS: readonly TemplateVariableOption[] = [
  { name: 'cwd', chip: '{{cwd}}', description: msg`The folder the shortcut runs in: the task's worktree, else the project.` },
  { name: 'branchName', chip: '{{branchName}}', description: msg`The task's branch, or the terminals' branch in a Command Terminal.` },
  { name: 'taskTitle', chip: '{{taskTitle}}', description: msg`The task's title. Empty in a Command Terminal.` },
  { name: 'projectPath', chip: '{{projectPath}}', description: msg`The project's folder.` },
];

/**
 * Replace template variables in a shortcut command string.
 * Supported variables: {{cwd}}, {{branchName}}, {{taskTitle}}, {{projectPath}}
 *
 * The paths (cwd, projectPath) are substituted literally, since they come from
 * controlled sources and a real path may hold `&` or `(`. The task title and the
 * branch name are stripped of shell metacharacters: a title can be a stranger's
 * (an imported issue), and git allows `;`, `$`, `&` and backticks in a ref
 * name, so a branch a cloned repo carries could chain a second command.
 */
export function resolveShortcutCommand(template: string, context: ShortcutContext): string {
  return template
    .replace(/\{\{cwd\}\}/g, context.cwd)
    .replace(/\{\{branchName\}\}/g, stripShellMetacharacters(context.branchName))
    .replace(/\{\{taskTitle\}\}/g, stripShellMetacharacters(context.taskTitle))
    .replace(/\{\{projectPath\}\}/g, context.projectPath);
}
