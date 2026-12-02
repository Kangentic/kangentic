import { useCallback, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useLingui } from '@lingui/react/macro';
import { useToastStore } from '../../../stores/toast-store';
import { refreshGitWorkState } from '../../../hooks/useGitWorkState';
import { ipcFailureToastFields } from '../../../lib/ipc-error';
import { ConfirmDialog } from '../ConfirmDialog';
import type { GitCheckout } from './useGitActions';

export interface StagingActions {
  /** Whether this checkout can be staged at all (a live checkout, not history). */
  available: boolean;
  /** A stage, unstage or discard of ours is running in this panel. */
  busy: boolean;
  /** Why staging is off now, or null. */
  disabledReason: string | null;
  /** Stage (`staged: true`) or unstage the named files, or every file. */
  stage: (paths: readonly string[] | 'all', staged: boolean) => void;
  /** Ask to put one file back: to the last commit, to its staged version, or (a new file) away. */
  requestDiscard: (path: string, restoresTo: DiscardRestoresTo) => void;
  /** The discard confirmation, for the host to render. */
  dialogs: ReactNode;
}

interface PendingDiscard {
  checkout: GitCheckout;
  path: string;
  objectId: string | null;
  restoresTo: DiscardRestoresTo;
}

/** What a discarded file becomes: the committed file, the staged file, or nothing (an untracked file). */
export type DiscardRestoresTo = 'commit' | 'staged' | 'deleted';

function folderOf(checkout: GitCheckout): string {
  return checkout.worktreePath ?? checkout.projectPath;
}

function baseName(filePath: string): string {
  return filePath.split('/').pop() ?? filePath;
}

/**
 * Whole-file stage, unstage and discard for the Changes panel. These run while
 * the agent works (main queues them per folder and refuses a discard of a file
 * that changed since it was shown). A commit or push in the same folder goes
 * first, so they wait on `gitBusy`. Nothing toasts on success: the file moves
 * between the groups on screen.
 */
export function useStagingActions(checkout: GitCheckout | null, gitBusy: boolean, onChanged: () => void): StagingActions {
  const { t } = useLingui();
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [pending, setPending] = useState<PendingDiscard | null>(null);

  const disabledReason = !checkout ? null
    : gitBusy ? t`A git action is running`
      : null;

  const runChange = useCallback(async (targetCheckout: GitCheckout, failureTitle: string, change: () => Promise<void>): Promise<void> => {
    busyRef.current = true;
    setBusy(true);
    try {
      await change();
    } catch (error) { // report-ok: main's IPC wrap reports an unexpected rejection; a refusal is shown to the user
      useToastStore.getState().addToast({ title: failureTitle, ...ipcFailureToastFields(error), variant: 'error' });
    } finally {
      busyRef.current = false;
      setBusy(false);
      // Staging writes only .git/index, which the folder's watcher may not report.
      refreshGitWorkState(folderOf(targetCheckout));
      onChanged();
    }
  }, [onChanged]);

  const stage = useCallback((paths: readonly string[] | 'all', staged: boolean) => {
    // Read live: a second click can land before the buttons repaint as busy.
    if (!checkout || busyRef.current || gitBusy) return;
    if (paths !== 'all' && paths.length === 0) return;
    const input = { paths: paths === 'all' ? 'all' as const : [...paths], staged };
    void runChange(checkout, staged ? t`Couldn't stage changes` : t`Couldn't unstage changes`, () => (
      window.electronAPI.git.stageFiles(checkout.target, input, checkout.projectId)
    ));
  }, [checkout, gitBusy, runChange, t]);

  // A snapshot read in flight: a second Discard click waits for the first confirm.
  const snapshotPendingRef = useRef(false);

  const requestDiscard = useCallback((path: string, restoresTo: DiscardRestoresTo) => {
    if (!checkout || busyRef.current || gitBusy || snapshotPendingRef.current) return;
    const targetCheckout = checkout;
    snapshotPendingRef.current = true;
    // What the file is now, read as the confirm opens: main refuses the discard
    // if the agent writes the file again before the user confirms.
    window.electronAPI.git.fileSnapshot(targetCheckout.target, path, targetCheckout.projectId).then(
      (snapshot) => {
        snapshotPendingRef.current = false;
        setPending({ checkout: targetCheckout, path, objectId: snapshot.objectId, restoresTo });
      },
      (error: unknown) => {
        // report-ok: main's IPC wrap reports a handler's rejection, and the toast shows the reason.
        snapshotPendingRef.current = false;
        useToastStore.getState().addToast({ title: t`Couldn't discard changes`, ...ipcFailureToastFields(error), variant: 'error' });
      },
    );
  }, [checkout, gitBusy, t]);

  const confirmDiscard = useCallback(() => {
    if (!pending) return;
    const { checkout: targetCheckout, path, objectId } = pending;
    setPending(null);
    // A stage that started while the confirm was open goes first: main queues both per folder.
    void runChange(targetCheckout, t`Couldn't discard changes`, () => (
      window.electronAPI.git.discardFile(targetCheckout.target, { path, expectedObjectId: objectId }, targetCheckout.projectId)
    ));
  }, [pending, runChange, t]);

  const pendingName = pending ? baseName(pending.path) : '';
  const dialog = pending ? (
    <ConfirmDialog
      title={t`Discard changes to ${pendingName}?`}
      message={pending.restoresTo === 'staged'
        ? t`${pendingName} goes back to its staged version. This can't be undone.`
        : pending.restoresTo === 'deleted'
          ? t`${pendingName} is a new file, so it is deleted. This can't be undone.`
          : t`${pendingName} goes back to the last commit. This can't be undone.`}
      confirmLabel={t`Discard`}
      variant="danger"
      testId="changes-discard-confirm"
      onConfirm={confirmDiscard}
      onCancel={() => setPending(null)}
    />
  ) : null;

  return {
    available: checkout !== null,
    busy,
    disabledReason,
    stage,
    requestDiscard,
    // To the body, as the git dialogs go: the Command Terminal's panel is transformed.
    dialogs: dialog ? createPortal(dialog, document.body) : null,
  };
}
