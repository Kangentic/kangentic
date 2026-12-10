import { useToastStore } from '../../../stores/toast-store';
import { ipcFailureToastFields } from '../../../lib/ipc-error';
import type { LocalArtifact } from '../../../../shared/types';
import type { ViewerVersionRef } from '../../../../shared/artifacts/artifact-viewer-protocol';
import { latestVersion, versionRevision } from '../../../../shared/artifacts/local-artifacts';

/** A local artifact in the default browser, at its loopback address, as a page with no comment box. */
export async function openInDefaultBrowser(projectId: string, taskId: string, artifact: LocalArtifact, failedTitle: string, version?: ViewerVersionRef): Promise<void> {
  const shown = version ?? latestVersion(artifact) ?? 'original';
  try {
    const { viewerUrl } = await window.electronAPI.localArtifacts.urls(taskId, artifact.id, projectId);
    const url = new URL(viewerUrl);
    url.searchParams.set('v', String(shown));
    const savedAt = shown === 'original' ? null : artifact.versions.find((entry) => entry.number === shown)?.savedAt ?? null;
    const revision = savedAt ? versionRevision(savedAt) : null;
    if (revision) url.searchParams.set('r', revision);
    if (shown === 'original' && artifact.original?.kind === 'pdf' && artifact.original.file) url.searchParams.set('pdf', artifact.original.file);
    await window.electronAPI.shell.openExternal(url.href);
  } catch (error) {
    // report-ok: main's IPC wrap reports a handler's rejection; the toast says why it failed.
    useToastStore.getState().addToast({ title: failedTitle, ...ipcFailureToastFields(error), variant: 'error' });
  }
}
