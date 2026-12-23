/**
 * The canvas toolbar's last choice (#1370 [79], [80], [83]): Draw when nothing was chosen, then
 * whatever the person left it on, neither included. It is a convenience of this window's
 * browser storage, so a storage that throws or is empty only means Draw again.
 */

import { isViewerTool, type ViewerPressedTool, type ViewerTool, type ViewerZoomKey } from '../../../../shared/artifacts/artifact-viewer-protocol';

const STORAGE_KEY = 'kng-artifact-tool';

export function readArtifactTool(): ViewerTool {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    // Box was its own tool before Select took its drag, so a canvas left on it opens on Select.
    if (stored === 'box') return 'select';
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

/** What a press on a toolbar button or its hotkey leaves on: a lit tool turns off, an unlit one takes over. */
export function nextArtifactTool(current: ViewerTool, pressed: ViewerPressedTool): ViewerTool {
  return current === pressed ? 'none' : pressed;
}

/** Each tool's hotkey, as `KEYBINDINGS` names it (#1370 [82]). */
export const ARTIFACT_TOOL_KEYS: Readonly<Record<ViewerPressedTool, string>> = {
  draw: 'artifacts.toolDraw',
  select: 'artifacts.toolSelect',
};

/** The hotkey of each part of the zoom control (#1523 F1). The overview has no Fit width. */
export const ARTIFACT_ZOOM_KEYS: Readonly<Record<ViewerZoomKey, string>> = {
  reset: 'artifacts.zoomReset',
  width: 'artifacts.fitWidth',
  view: 'artifacts.fitView',
};
