import { ipcMain } from 'electron';
import { IPC } from '../../../shared/ipc-channels';
import type {
  GitActionResult,
  GitActionTarget,
  GitCommitInput,
  GitCreatePullRequestInput,
  GitDraftInput,
  GitDraftResult,
  GitDiscardFileInput,
  GitFileSnapshot,
  GitStageFilesInput,
} from '../../../shared/git/git-work-state';
import { resolveGitTarget } from '../../git-actions/action-target';
import { commitTarget, createPullRequestForTarget, pullPullRequestForTarget, pushTarget } from '../../git-actions/git-actions';
import { draftGitText } from '../../git-actions/draft-text';
import { discardFileInTarget, snapshotFileInTarget, stageFilesInTarget } from '../../git-actions/stage-files';
import { announceTaskWrite } from '../helpers/task-write-announce';
import type { IpcContext } from '../ipc-context';

/** The tasks an action may have written: its own, or none for a Command Terminal. */
function writtenTaskIds(target: GitActionTarget): string[] {
  return target.kind === 'task' ? [target.taskId] : [];
}

export function registerGitActionHandlers(context: IpcContext): void {
  ipcMain.handle(IPC.GIT_COMMIT, async (event, target: GitActionTarget, input: GitCommitInput, projectId?: string | null): Promise<GitActionResult> => {
    const resolved = resolveGitTarget(context, target, projectId);
    try {
      return await commitTarget(context, resolved, input);
    } finally {
      announceTaskWrite(context, event, resolved.projectId, { change: 'task-updated', ids: writtenTaskIds(target) });
    }
  });

  ipcMain.handle(IPC.GIT_PUSH, async (event, target: GitActionTarget, projectId?: string | null): Promise<GitActionResult> => {
    const resolved = resolveGitTarget(context, target, projectId);
    try {
      return await pushTarget(context, resolved);
    } finally {
      announceTaskWrite(context, event, resolved.projectId, { change: 'task-updated', ids: writtenTaskIds(target) });
    }
  });

  ipcMain.handle(IPC.GIT_PULL_PULL_REQUEST, async (event, target: GitActionTarget, projectId?: string | null): Promise<GitActionResult> => {
    const resolved = resolveGitTarget(context, target, projectId);
    try {
      return await pullPullRequestForTarget(context, resolved);
    } finally {
      announceTaskWrite(context, event, resolved.projectId, { change: 'task-updated', ids: writtenTaskIds(target) });
    }
  });

  ipcMain.handle(IPC.GIT_CREATE_PULL_REQUEST, async (event, target: GitActionTarget, input: GitCreatePullRequestInput, projectId?: string | null): Promise<GitActionResult> => {
    const resolved = resolveGitTarget(context, target, projectId);
    try {
      return await createPullRequestForTarget(context, resolved, input);
    } finally {
      announceTaskWrite(context, event, resolved.projectId, { change: 'task-updated', ids: writtenTaskIds(target) });
    }
  });

  // Stage, unstage and discard write the index or a working-tree file, never a
  // task row, so nothing to announce: the diff watcher shows the change.
  ipcMain.handle(IPC.GIT_STAGE_FILES, async (_event, target: GitActionTarget, input: GitStageFilesInput, projectId?: string | null): Promise<void> => {
    await stageFilesInTarget(resolveGitTarget(context, target, projectId), input);
  });

  // A read, taken when the Discard confirm opens.
  ipcMain.handle(IPC.GIT_FILE_SNAPSHOT, async (_event, target: GitActionTarget, filePath: string, projectId?: string | null): Promise<GitFileSnapshot> => {
    return snapshotFileInTarget(resolveGitTarget(context, target, projectId), filePath);
  });

  ipcMain.handle(IPC.GIT_DISCARD_FILE, async (_event, target: GitActionTarget, input: GitDiscardFileInput, projectId?: string | null): Promise<void> => {
    await discardFileInTarget(resolveGitTarget(context, target, projectId), input);
  });

  // A read: it runs an agent but writes no task row.
  ipcMain.handle(IPC.GIT_DRAFT_TEXT, async (_event, target: GitActionTarget, input: GitDraftInput, projectId?: string | null): Promise<GitDraftResult> => {
    return draftGitText(context, resolveGitTarget(context, target, projectId), input);
  });
}
