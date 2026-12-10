import { useEffect } from 'react';
import { LoaderCircle } from 'lucide-react';
import { Trans } from '@lingui/react/macro';
import { ArtifactsView } from '../../components/artifacts/view/ArtifactsView';
import { useSessionStore } from '../../stores/session-store';
import { selectMountedShellPaneKey, shellPaneSessionIdsFromKey } from '../../stores/session-store/shell-pane-slice';
import { syncFocusedTerminals } from '../../utils/focused-terminals';
import { usePopOutTaskRow } from '../use-pop-out-task-row';
import type { PopOutTaskParams } from '../../../shared/pop-out/pop-out';

/**
 * Pop-out root for the 'artifacts' surface (#1370): the task's Artifacts view
 * filling the window. The task is read from its own project by params, so a
 * window whose project the board left still shows it.
 */
export function PopOutArtifactsRoot({ params }: { params: PopOutTaskParams }) {
  const { task, loading } = usePopOutTaskRow(params.projectId, params.taskId);
  // Main streams a session's bytes only to the renderers that named it, and this
  // window has no coordinator of its own, so it names the terminal its drawer shows.
  const mountedTerminals = useSessionStore((state) => selectMountedShellPaneKey(state.mountedShellPanes));
  useEffect(() => {
    const focusedIds = shellPaneSessionIdsFromKey(mountedTerminals);
    syncFocusedTerminals(new Set(focusedIds));
    void window.electronAPI.sessions.setFocused(focusedIds);
  }, [mountedTerminals]);
  if (loading) {
    return (
      <div className="flex h-full items-center justify-center">
        <LoaderCircle size={20} className="animate-spin text-fg-muted" />
      </div>
    );
  }
  if (!task) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-fg-disabled" data-testid="popout-artifacts-gone">
        <Trans>This task is no longer on the board</Trans>
      </div>
    );
  }
  return (
    <div className="flex h-full">
      <ArtifactsView task={task} projectId={params.projectId} showing ownsKeys layout="window" />
    </div>
  );
}
