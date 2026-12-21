/**
 * The Artifacts view's way into Settings > Artifacts, where the Design agent is
 * chosen. A popped-out view has no Settings panel, so it asks main, which brings
 * the main window forward and has it open the tab there.
 */
import { useEffect } from 'react';
import { isPopOutWindow } from '../../../pop-out/read-descriptor';
import { useConfigStore } from '../../../stores/config-store';

/** Opens Settings > Artifacts in this window, which has to be the main one. */
export function openArtifactsSettings(): void {
  const store = useConfigStore.getState();
  store.setLastSettingsTab('artifacts');
  store.setSettingsOpen(true);
}

export function openArtifactsAgentSettings(): void {
  if (!isPopOutWindow()) {
    openArtifactsSettings();
    return;
  }
  window.electronAPI.localArtifacts.openSettings().catch(() => {
    // report-ok: main's IPC wrap reports a handler's rejection; the button opens nothing
  });
}

/** The main window's half: opens the tab when a popped-out view asks for it. */
export function useArtifactsSettingsRequests(): void {
  useEffect(() => window.electronAPI.localArtifacts.onSettingsRequested(openArtifactsSettings), []);
}
