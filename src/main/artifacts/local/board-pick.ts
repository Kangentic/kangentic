/**
 * A click on a still board picks the element under it (#1370 [17]). The board
 * is a sandboxed frame with an opaque origin, so neither the viewer page nor
 * the renderer can read it. Main can: it finds the board's frame in the
 * viewer guest and runs one script there that names the element at the point.
 */

import { webContents, type WebContents, type WebFrameMain } from 'electron';
import { RefusalError } from '../../../shared/error-reporting/refusal';
import type { ArtifactPickedElement } from '../../../shared/artifacts/artifact-viewer-protocol';
import { MAX_BOX_ELEMENTS, pickScript } from './board-pick-script';

/** The longest selector one element may come back with. A box names up to `MAX_BOX_ELEMENTS` of them in one. */
const MAX_SELECTOR_CHARACTERS = 500;

function isPicked(value: unknown): value is ArtifactPickedElement {
  if (typeof value !== 'object' || value === null) return false;
  const picked = value as Record<string, unknown>;
  const rect = picked.rect as Record<string, unknown> | undefined;
  return typeof picked.selector === 'string'
    && picked.selector.length > 0
    && picked.selector.length <= MAX_SELECTOR_CHARACTERS * MAX_BOX_ELEMENTS
    && typeof picked.text === 'string'
    && typeof rect === 'object' && rect !== null
    && [rect.x, rect.y, rect.width, rect.height].every((part) => typeof part === 'number' && Number.isFinite(part));
}

/** The board frame whose address is `frameUrl`, never the viewer page itself. */
function boardFrame(root: WebFrameMain, frameUrl: string): WebFrameMain | null {
  return root.framesInSubtree.find((frame) => frame !== root && frame.url === frameUrl) ?? null;
}

/**
 * The element under (x, y) on the board `frameUrl` names, in the viewer guest
 * `webContentsId`. With a width and height, (x, y) is a box's top left corner
 * and the answer is what Box picks in it. Only a viewer this window hosts is
 * asked. Null when the point or box holds no element or the board has gone.
 */
export async function pickBoardElement(
  sender: WebContents,
  webContentsId: unknown,
  frameUrl: unknown,
  x: unknown,
  y: unknown,
  width?: unknown,
  height?: unknown,
): Promise<ArtifactPickedElement | null> {
  if (typeof webContentsId !== 'number' || !Number.isInteger(webContentsId)) throw new RefusalError('That is not a page.');
  if (typeof frameUrl !== 'string' || typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
    throw new RefusalError('That is not a point on a board.');
  }
  const sized = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;
  const absent = (value: unknown) => value === undefined || value === null;
  if (!(absent(width) && absent(height)) && !(sized(width) && sized(height))) throw new RefusalError('That is not a box on a board.');
  const box = sized(width) && sized(height) ? { width, height } : null;
  const guest = webContents.fromId(webContentsId);
  if (!guest || guest.isDestroyed() || guest.getType() !== 'webview' || guest.hostWebContents !== sender) {
    throw new RefusalError('That page is not in this window.');
  }
  const frame = boardFrame(guest.mainFrame, frameUrl);
  if (!frame) return null;
  const picked: unknown = await frame.executeJavaScript(pickScript(x, y, box));
  return isPicked(picked) ? picked : null;
}
