/**
 * A click on a still board picks the element under it (#1370 [17]). The board
 * is a sandboxed frame with an opaque origin, so neither the viewer page nor
 * the renderer can read it. Main can: it finds the board's frame in the
 * viewer guest and runs one script there that names the element at the point.
 */

import { webContents, type WebContents, type WebFrameMain } from 'electron';
import { RefusalError } from '../../../shared/error-reporting/refusal';
import type { ArtifactPickedElement } from '../../../shared/artifacts/artifact-viewer-protocol';
import { checkedPickRequest, isPicked, pickScript } from './board-pick-script';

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
  const checked = checkedPickRequest(webContentsId, frameUrl, x, y, width, height);
  if ('refused' in checked) throw new RefusalError(checked.refused);
  const { request } = checked;
  const guest = webContents.fromId(request.webContentsId);
  if (!guest || guest.isDestroyed() || guest.getType() !== 'webview' || guest.hostWebContents !== sender) {
    throw new RefusalError('That page is not in this window.');
  }
  const frame = boardFrame(guest.mainFrame, request.frameUrl);
  if (!frame) return null;
  const picked: unknown = await frame.executeJavaScript(pickScript(request.x, request.y, request.box));
  return isPicked(picked) ? picked : null;
}
