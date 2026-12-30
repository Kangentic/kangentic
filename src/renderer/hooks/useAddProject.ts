import { useCallback } from 'react';
import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import type { Project } from '../../shared/types';
import { PROJECT_FOLDER_NOT_WRITABLE_PREFIX } from '../../shared/ipc-channels';
import { useProjectStore } from '../stores/project-store';
import { useSshStore } from '../stores/ssh-store';
import { useToastStore } from '../stores/toast-store';
import { ipcFailureToastFields } from '../lib/ipc-error';

/** Put a project in a group, and unfold the group so its row shows. */
export async function placeProjectInGroup(projectId: string, groupId: string): Promise<void> {
  const { groups, setProjectGroup, toggleGroupCollapsed } = useProjectStore.getState();
  const group = groups.find((candidate) => candidate.id === groupId);
  // Deleted while the folder was being picked: the project stays ungrouped.
  if (!group) return;
  await setProjectGroup(projectId, groupId);
  if (group.is_collapsed) await toggleGroupCollapsed(groupId);
}

/**
 * Pick a folder and open it as a project, in one step.
 *
 * There is deliberately no confirmation dialog between the folder picker and the board.
 * Everything it used to ask has a better answer than asking:
 *
 * - Git is set up rather than offered. Kangentic runs every task on its own branch in its
 *   own worktree, so a project without git is a broken project; `git init` creates `.git`
 *   and touches nothing else. A folder already covered by a repo (its own or a parent's)
 *   is left alone - see ensureGitRepo, which will not nest a repo inside someone else's.
 * - The name is the folder's own name, and the sidebar renames it in place any time.
 * - The default agent is step 1 of the onboarding walkthrough, which opens on the board
 *   immediately after this. Asking here would ask the same question twice.
 *
 * Re-picking a folder that is already a project just opens it - that is what someone
 * choosing it again is asking for.
 *
 * Failing to set git up never blocks the open. Being unable to run `git init` is a reason
 * to warn, not a reason to lock someone out of their own folder, so the board loads and a
 * toast explains what it costs.
 */
export function useAddProject() {
  const probePath = useProjectStore((state) => state.probePath);
  const ensureGit = useProjectStore((state) => state.ensureGit);
  const openProject = useProjectStore((state) => state.openProject);
  const openProjectByPath = useProjectStore((state) => state.openProjectByPath);

  const startLocalAddProject = useCallback(async (groupId?: string) => {
    const selectedPath = await window.electronAPI.dialog.selectFolder({
      title: i18n._(msg`Choose a project folder`),
      buttonLabel: i18n._(msg`Choose folder`),
      message: i18n._(msg`Pick the folder that holds your code.`),
    });
    if (!selectedPath) return;

    // Every await below reports failure with a toast. This runs straight off a click handler,
    // so an unguarded rejection is not merely unlogged - it leaves the button looking broken:
    // nothing opens and nothing explains why.
    let probe;
    try {
      probe = await probePath(selectedPath);
    } catch (error) {
      useToastStore.getState().addToast({
        title: i18n._(msg`Couldn't read that folder`),
        ...ipcFailureToastFields(error),
        variant: 'error',
      });
      return;
    }

    if (probe.alreadyRegisteredProjectId) {
      // openProject has already reported any failure itself (a toast, or
      // the missing-path dialog); nothing further to raise here.
      const outcome = await openProject(probe.alreadyRegisteredProjectId);
      if (groupId !== undefined && outcome === 'opened') await placeProjectInGroup(probe.alreadyRegisteredProjectId, groupId);
      return;
    }

    if (!probe.exists || !probe.isDirectory) {
      useToastStore.getState().addToast({
        title: i18n._(msg`Couldn't open that folder`),
        message: i18n._(msg`It may have been moved or renamed.`),
        variant: 'error',
      });
      return;
    }

    // A rejection here reads the same as a refusal: git could not be set up, which warns but
    // never blocks the open.
    let git;
    try {
      git = await ensureGit(selectedPath);
    } catch {
      // Never shown: only `ok` and `created` reach the toasts below.
      git = { ok: false, created: false, error: 'Unknown error' };
    }

    let added: Project | null;
    try {
      added = await openProjectByPath(selectedPath, { name: probe.suggestedName });
    } catch (error) {
      // Not describeIpcError for a refused folder: that message IS the sentinel,
      // which it has no reason to know how to strip.
      const folderRefused = error instanceof Error && error.message.includes(PROJECT_FOLDER_NOT_WRITABLE_PREFIX);
      useToastStore.getState().addToast({
        title: i18n._(msg`Couldn't add project`),
        ...(folderRefused
          ? { message: i18n._(msg`Kangentic can't write to that folder.`) }
          : ipcFailureToastFields(error)),
        variant: 'error',
      });
      return;
    }
    // `null` means the already-registered branch's inner `openProject` did
    // not land; that failure has already been reported (a toast, or the
    // missing-path dialog), so stop rather than showing the git toasts
    // below over a board that never opened.
    if (!added) return;
    if (groupId !== undefined) await placeProjectInGroup(added.id, groupId);

    // Raised after the open, so it lands on the board the user is now looking at rather
    // than over the folder picker they have already moved on from.
    if (!git.ok) {
      useToastStore.getState().addToast({
        title: i18n._(msg`Git setup failed`),
        message: i18n._(msg`Tasks will share one working tree in this folder.`),
        variant: 'warning',
      });
      return;
    }
    // A repo we just made has no commits, and a worktree needs something to branch from. Say
    // so once, here, rather than letting the first task move be where they find out.
    if (git.created) {
      useToastStore.getState().addToast({
        title: i18n._(msg`Started a git repo`),
        message: i18n._(msg`Make a first commit so each task gets its own worktree.`),
        variant: 'info',
      });
    }
  }, [probePath, ensureGit, openProject, openProjectByPath]);

  // With a host set up (#913) Add project asks where first: This computer or a host. With none it is
  // the folder picker, exactly as before, so nobody who never adds a host sees a new step.
  const startAddProject = useCallback(async (groupId?: string) => {
    if (useSshStore.getState().hosts.length > 0) {
      useSshStore.getState().openAddProjectChooser(groupId);
      return;
    }
    await startLocalAddProject(groupId);
  }, [startLocalAddProject]);

  return { startAddProject, startLocalAddProject };
}
