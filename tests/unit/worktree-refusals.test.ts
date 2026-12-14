/**
 * The worktree refusals main throws and the edit form matches (Sentry DESKTOP-70).
 * The English is pinned literally: the renderer matches a thrown refusal against
 * this text exactly, so a reworded message that main and the renderer no longer
 * agree on would show the plain "Couldn't switch branch" toast instead.
 */
import { describe, it, expect } from 'vitest';
import {
  WORKTREE_REFUSALS,
  WORKTREE_REFUSAL_MESSAGES,
  isWorktreeRefusalReason,
  worktreeRefusalReasonOf,
  type WorktreeRefusalReason,
} from '../../src/shared/git/worktree-refusals';
import { translateText } from '../../src/renderer/i18n/translate';

const EXPECTED_ENGLISH: Record<WorktreeRefusalReason, string> = {
  disabled: 'Worktrees are turned off for this project.',
  'not-a-repo': 'The project folder is not a git repository.',
  'nested-worktree': 'The project folder is already a git worktree.',
  'no-commits': 'The repository has no commits to branch from yet.',
  'remote-agent': "This task's agent runs on a remote server.",
};

describe('worktree refusals', () => {
  it('words each refusal in English, and the UI message reads the same in English', () => {
    expect({ ...WORKTREE_REFUSALS }).toEqual(EXPECTED_ENGLISH);
    for (const reason of Object.keys(EXPECTED_ENGLISH) as WorktreeRefusalReason[]) {
      expect(translateText(WORKTREE_REFUSAL_MESSAGES[reason])).toBe(EXPECTED_ENGLISH[reason]);
    }
  });

  it('matches each thrown refusal back to its reason, exactly', () => {
    for (const [reason, english] of Object.entries(EXPECTED_ENGLISH)) {
      expect(worktreeRefusalReasonOf(english)).toBe(reason);
    }
    expect(worktreeRefusalReasonOf('')).toBeNull();
    expect(worktreeRefusalReasonOf('the project folder is not a git repository.')).toBeNull();
    expect(worktreeRefusalReasonOf(' The project folder is not a git repository.')).toBeNull();
    expect(worktreeRefusalReasonOf(`RefusalError: ${EXPECTED_ENGLISH['not-a-repo']}`)).toBeNull();
    expect(worktreeRefusalReasonOf('Failed to create worktree')).toBeNull();
  });

  it('treats worktree-missing as a defect, not a refusal', () => {
    // Only the startup pass records it, so a branch switch that ends with it is a bug to report.
    expect(isWorktreeRefusalReason('worktree-missing')).toBe(false);
    expect(isWorktreeRefusalReason(null)).toBe(false);
    expect(isWorktreeRefusalReason(undefined)).toBe(false);
    expect(isWorktreeRefusalReason('reused')).toBe(false);
    for (const reason of Object.keys(EXPECTED_ENGLISH)) {
      expect(isWorktreeRefusalReason(reason)).toBe(true);
    }
  });
});
