/**
 * The canvas toolbar's last choice (#1370 [79], [80], [83]): Draw when nothing was chosen, then
 * whatever the person left it on, neither included. It is a convenience of this window's
 * browser storage, so a storage that throws or is empty only means Draw again.
 */

import { isViewerTool, type ViewerTool } from '../../../../shared/artifacts/artifact-viewer-protocol';

const STORAGE_KEY = 'kng-artifact-tool';

export function readArtifactTool(): ViewerTool {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    return isViewerTool(stored) ? stored : 'draw';
  } catch {
    // report-ok: storage that cannot be read (blocked or full) only means the canvas opens on Draw.
    return 'draw';
  }
}

export function storeArtifactTool(tool: ViewerTool): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, tool);
  } catch {
    // report-ok: a choice that cannot be kept lasts until the window closes, and the next opens on Draw.
  }
}

/** What a press on a toolbar button leaves on: a lit button turns off, an unlit one takes over. */
export function nextArtifactTool(current: ViewerTool, pressed: Exclude<ViewerTool, 'none'>): ViewerTool {
  return current === pressed ? 'none' : pressed;
}
