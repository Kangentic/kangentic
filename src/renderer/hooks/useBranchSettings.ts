import { useState, useEffect, useMemo, useCallback } from 'react';
import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import { fetchGitBranches } from '../utils/git-branches';
import { shortRefLabel, useBaseRefKind } from './useBaseRefKind';
import { fetchProjectProbe } from '../utils/project-probe';
import type { ReactNode } from 'react';
import { computeBranchHint, resolveWorktreeBlocker, type WorktreeBlocker } from '../utils/worktree-placement';
import { isValidGitBranchName } from '../../shared/git/git-utils';
import { slugify, computeAutoBranchName } from '../../shared/utils/slugify';
import { taskUsesWorktree } from '../../shared/git/worktree-choice';
import type { ProjectPathProbe } from '../../shared/types';

export interface BranchSettingsInitial {
  baseBranch: string;
  customBranchName: string;
  /** Tri-state: null means Worktree while the project's Worktrees switch is on. */
  useWorktree: boolean | null;
}

export interface UseBranchSettingsOptions {
  /** Drives the auto-branch placeholder. */
  title: string;
  initial: BranchSettingsInitial;
  worktreesEnabled: boolean;
  defaultBaseBranch: string;
  /**
   * Whether the settings are still editable. While true the hook fetches the
   * branch list (for the exists check). The folder probe follows `probesFolder`.
   */
  active: boolean;
  /**
   * Whether to probe the project folder for the structural blockers. Defaults
   * to `active`. The edit form also probes past To Do while the task has no
   * worktree, because it still offers the Worktree option there (DESKTOP-70).
   */
  probesFolder?: boolean;
  /** The HOSTING project's path, never assumed to be the open board's. */
  projectPath: string | null;
  /**
   * The hosting project's id, whose branches the exists check reads. Omitted,
   * the open project's (every host but a workflow's planned task on another
   * board, whose form names it).
   */
  projectId?: string | null;
  /** The resolved agent runs against a remote server directory. */
  remoteAgent: boolean;
}

/**
 * The Branch row's state and every derived value under it, shared by the New
 * Task dialog and the task-detail edit form so the two cannot drift (they
 * used to hold byte-identical copies of the hint, the placeholder, the
 * exists check, and the name validation). Store-free on purpose: the
 * task-detail host may be showing a task from a project that is not the open
 * board, so every project-scoped input arrives as an argument.
 */
export function useBranchSettings(options: UseBranchSettingsOptions) {
  const { title, initial, worktreesEnabled, defaultBaseBranch, active, projectPath, remoteAgent, projectId = null } = options;
  const probesFolder = options.probesFolder ?? active;

  const [baseBranch, setBaseBranch] = useState(initial.baseBranch);
  const [customBranchName, setCustomBranchName] = useState(initial.customBranchName);
  const [useWorktree, setUseWorktree] = useState<boolean | null>(initial.useWorktree);
  const [knownBranches, setKnownBranches] = useState<Set<string>>(new Set());
  const [probe, setProbe] = useState<ProjectPathProbe | null>(null);

  // The same rule `ensureWorktree` applies, so the hint never promises a
  // worktree the spawn will skip.
  const effectiveWorktree = taskUsesWorktree(worktreesEnabled, useWorktree);
  const effectiveBaseBranch = baseBranch.trim() || defaultBaseBranch || 'main';

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    fetchGitBranches(projectId)
      // Local-only branches count too: a custom name that matches one is checked
      // out rather than created.
      .then((branches) => { if (!cancelled) setKnownBranches(new Set(branches.map((branch) => branch.name))); })
      .catch(() => { if (!cancelled) setKnownBranches(new Set()); });
    return () => { cancelled = true; };
  }, [active, projectId]);

  useEffect(() => {
    if (!probesFolder || !projectPath) return;
    let cancelled = false;
    fetchProjectProbe(projectPath)
      .then((result) => { if (!cancelled) setProbe(result); })
      .catch(() => { if (!cancelled) setProbe(null); });
    return () => { cancelled = true; };
  }, [probesFolder, projectPath]);

  const blocker = useMemo<WorktreeBlocker | null>(
    () => resolveWorktreeBlocker({ probe, remoteAgent }),
    [probe, remoteAgent],
  );

  const branchExists = useMemo(
    () => customBranchName.trim() ? knownBranches.has(customBranchName.trim()) : false,
    [customBranchName, knownBranches],
  );

  // A tag or commit base in the project folder needs a branch name to cut
  // from it: checking either out there would detach the folder's HEAD, and
  // main refuses the start (`ensureTaskBranchCheckout`). Said here, where the
  // user can still name a branch or pick Worktree.
  const baseRef = useBaseRefKind(baseBranch, projectId, active && baseBranch.trim() !== '');
  const runsInProjectFolder = !effectiveWorktree || blocker !== null;

  const branchNameError = useMemo(() => {
    const trimmedName = customBranchName.trim();
    if (trimmedName && !isValidGitBranchName(trimmedName)) return i18n._(msg`Invalid git branch name`);
    if (trimmedName || !runsInProjectFolder || !baseRef || baseRef.kind === 'branch') return '';
    return baseRef.kind === 'tag'
      ? i18n._(msg`Name a branch to start from a tag in the project folder`)
      : i18n._(msg`Name a branch to start from a commit in the project folder`);
  }, [customBranchName, runsInProjectFolder, baseRef]);

  const branchPlaceholder = useMemo(() => {
    if (effectiveWorktree && !blocker) {
      return computeAutoBranchName(slugify(title.trim()) || 'task-title', 'ab12cd34');
    }
    return effectiveBaseBranch;
  }, [effectiveWorktree, blocker, title, effectiveBaseBranch]);

  const branchHint = useMemo<ReactNode>(() => computeBranchHint({
    customBranchName,
    branchExists,
    effectiveWorktree,
    // A commit base reads as its short SHA, as git shows one.
    effectiveBaseBranch: shortRefLabel(effectiveBaseBranch, baseRef?.kind),
    baseBranchPinned: baseBranch.trim() !== '',
    currentBranch: probe?.currentBranch ?? null,
    blocker,
  }), [customBranchName, branchExists, effectiveWorktree, effectiveBaseBranch, baseRef, baseBranch, probe, blocker]);

  const reset = useCallback((next: BranchSettingsInitial) => {
    setBaseBranch(next.baseBranch);
    setCustomBranchName(next.customBranchName);
    setUseWorktree(next.useWorktree);
  }, []);

  return {
    baseBranch,
    setBaseBranch,
    customBranchName,
    setCustomBranchName,
    useWorktree,
    setUseWorktree,
    effectiveWorktree,
    /** The project's Worktrees switch. Off, the Worktree | Project choice is hidden. */
    worktreesEnabled,
    effectiveBaseBranch,
    defaultBaseBranch,
    branchPlaceholder,
    branchHint,
    branchExists,
    branchNameError,
    blocker,
    reset,
  };
}

export type BranchSettingsState = ReturnType<typeof useBranchSettings>;
