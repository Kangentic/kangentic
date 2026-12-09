import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import { englishText } from '../i18n/english';
import type { WorktreeSkipReason } from '../types';

/**
 * Why turning on a worktree for a task made none, in one place. Main refuses
 * with these sentences when `ensureTaskWorktree` skips on purpose and records
 * the reason (Sentry DESKTOP-70), and the task-detail edit form's toast shows
 * the same reason in the session language.
 *
 * `worktree-missing` is left out: only the startup pass records it, so a
 * branch switch that ends with it is a defect, not a refusal.
 *
 * Two forms of one wording, paired the way `workflow-refusals.ts` pairs them.
 * `WORKTREE_REFUSAL_MESSAGES` holds the messages the renderer translates.
 * `WORKTREE_REFUSALS` is the same sentence in English: what main throws and
 * what the renderer matches a thrown refusal against.
 */
export type WorktreeRefusalReason = Exclude<WorktreeSkipReason, 'worktree-missing'>;

export const WORKTREE_REFUSAL_MESSAGES: Readonly<Record<WorktreeRefusalReason, MessageDescriptor>> = {
  // The task's own choice is Worktree by the time main asks, so only the
  // project's Worktrees switch can say no.
  disabled: msg`Worktrees are turned off for this project.`,
  'not-a-repo': msg`The project folder is not a git repository.`,
  'nested-worktree': msg`The project folder is already a git worktree.`,
  'no-commits': msg`The repository has no commits to branch from yet.`,
  'remote-agent': msg`This task's agent runs on a remote server.`,
};

const REFUSAL_REASONS = Object.keys(WORKTREE_REFUSAL_MESSAGES) as WorktreeRefusalReason[];

/**
 * Each refusal in English. A getter, so it resolves when it is read rather than
 * when this module loads: the English catalog is not loaded yet then, and a
 * production renderer's descriptor carries only its id.
 */
export const WORKTREE_REFUSALS: Readonly<Record<WorktreeRefusalReason, string>> = (() => {
  const english: Partial<Record<WorktreeRefusalReason, string>> = {};
  for (const reason of REFUSAL_REASONS) {
    Object.defineProperty(english, reason, { enumerable: true, get: () => englishText(WORKTREE_REFUSAL_MESSAGES[reason]) });
  }
  return english as Record<WorktreeRefusalReason, string>;
})();

export function isWorktreeRefusalReason(value: string | null | undefined): value is WorktreeRefusalReason {
  return value != null && (REFUSAL_REASONS as string[]).includes(value);
}

/** The reason a refusal main threw names, matched exactly in English, or null for any other text. */
export function worktreeRefusalReasonOf(message: string): WorktreeRefusalReason | null {
  return REFUSAL_REASONS.find((reason) => WORKTREE_REFUSALS[reason] === message) ?? null;
}
