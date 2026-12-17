/**
 * A Select click or box on a still board, answered as main answers it (src/main/artifacts/local/
 * board-pick.ts). Main finds the board's frame in the viewer guest and runs `pickScript` there. A
 * board is a sandboxed frame with an opaque origin, so no page script can read it. Its file is
 * served on the demo's own origin, though, so this loads the same file again in a frame the page
 * can read: the board's own width and height, off screen, never sandboxed. It runs main's own
 * script there and passes the answer through main's own check, so the element, its selector, its
 * text and the box fitted around it are what the desktop marks.
 *
 * The copy carries the board's height reporter, which posts to its parent, this page. boot.js hears
 * only its own parent, so the report goes nowhere.
 */
import { isPicked, pickScript } from '../src/main/artifacts/local/board-pick-script';
import type { ArtifactPickedElement } from '../src/shared/artifacts/artifact-viewer-protocol';

/** The <webview> stand-in demo/webview-shim.js decorates, with the one method this reads. */
interface DemoWebview extends HTMLElement {
  getWebContentsId(): number;
}

/** One readable copy of a board's page, per address, and the size it was laid out at. */
interface BoardCopy {
  frame: HTMLIFrameElement;
  ready: Promise<void>;
}

const copies = new Map<string, BoardCopy>();

/** The viewer guest a webview stand-in hosts, as main finds it by its web contents id. */
function viewerDocument(webContentsId: number): Document | null {
  for (const node of Array.from(document.querySelectorAll('webview'))) {
    const webview = node as DemoWebview;
    if (typeof webview.getWebContentsId !== 'function' || webview.getWebContentsId() !== webContentsId) continue;
    const guest = webview.querySelector('iframe');
    return guest?.contentDocument ?? null;
  }
  return null;
}

/** The board frame whose address is `frameUrl`, in that guest. */
function boardFrame(guest: Document, frameUrl: string): HTMLIFrameElement | null {
  for (const frame of Array.from(guest.querySelectorAll('iframe'))) {
    if (frame.src === frameUrl) return frame;
  }
  return null;
}

/** The board's own size: the width it is drawn at and the height the viewer gave its frame. */
function boardSize(frame: HTMLIFrameElement): { width: number; height: number } {
  const width = Number(frame.width) || frame.offsetWidth;
  const height = parseFloat(frame.style.height) || frame.offsetHeight;
  return { width, height };
}

/** A copy of the board at its size, loaded and drawn in the demo's faces. */
function copyOf(frameUrl: string, size: { width: number; height: number }): BoardCopy {
  let copy = copies.get(frameUrl);
  if (!copy) {
    const frame = document.createElement('iframe');
    frame.setAttribute('aria-hidden', 'true');
    frame.setAttribute('tabindex', '-1');
    frame.setAttribute('data-demo-board-copy', '');
    frame.setAttribute('scrolling', 'no');
    frame.style.cssText = 'position:fixed;left:-100000px;top:0;border:0;opacity:0;pointer-events:none';
    const ready = new Promise<void>((resolve, reject) => {
      frame.addEventListener('load', () => {
        const fonts = frame.contentDocument?.fonts;
        (fonts ? fonts.ready.then(() => undefined) : Promise.resolve()).then(resolve, resolve);
      }, { once: true });
      frame.addEventListener('error', () => reject(new Error('the board did not load')), { once: true });
    });
    frame.src = frameUrl;
    document.body.appendChild(frame);
    copy = { frame, ready };
    copies.set(frameUrl, copy);
  }
  // The viewer grows a board's frame as its page reports, so the copy follows the frame it stands for.
  copy.frame.style.width = `${size.width}px`;
  copy.frame.style.height = `${size.height}px`;
  return copy;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** `localArtifacts.pickElement`, with main's argument checks and its answer. */
export async function pickBoardElement(
  webContentsId: number,
  frameUrl: string,
  x: number,
  y: number,
  width?: number,
  height?: number,
): Promise<ArtifactPickedElement | null> {
  if (!Number.isInteger(webContentsId)) throw new Error('That is not a page.');
  if (typeof frameUrl !== 'string' || !isFiniteNumber(x) || !isFiniteNumber(y)) throw new Error('That is not a point on a board.');
  const sized = (value: unknown): value is number => isFiniteNumber(value) && value > 0;
  const absent = (value: unknown) => value === undefined || value === null;
  if (!(absent(width) && absent(height)) && !(sized(width) && sized(height))) throw new Error('That is not a box on a board.');
  const box = sized(width) && sized(height) ? { width, height } : null;
  const guest = viewerDocument(webContentsId);
  if (!guest) throw new Error('That page is not in this window.');
  const frame = boardFrame(guest, frameUrl);
  if (!frame) return null;
  const copy = copyOf(frameUrl, boardSize(frame));
  await copy.ready;
  const copyWindow = copy.frame.contentWindow as (Window & { eval(code: string): unknown }) | null;
  if (!copyWindow) return null;
  const picked: unknown = copyWindow.eval(pickScript(x, y, box));
  return isPicked(picked) ? picked : null;
}
