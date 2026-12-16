/**
 * An artifact's `canvas.json` as main reads and writes it, over the parser the viewer
 * shares (`canvas-manifest.ts`). That module runs in a page too, so it holds no `Buffer`.
 */

import {
  CANVAS_MANIFEST_FILE, MAX_BOARD_WIDTH, MIN_BOARD_WIDTH, parseCanvasManifest, type CanvasBoard, type CanvasManifest,
} from '../../../shared/artifacts/canvas-manifest';

/** The boards a `canvas.json` lists, or none when there is no file or it does not parse. */
export function listedBoards(manifestBytes: Buffer | null): CanvasBoard[] {
  const parsed = manifestBytes ? parseCanvasManifest(manifestBytes.toString('utf8')) : null;
  return parsed && 'manifest' in parsed ? parsed.manifest.boards : [];
}

/** The nearest width a board may have, in whole pixels. */
export function allowedBoardWidth(width: number): number {
  return Math.min(MAX_BOARD_WIDTH, Math.max(MIN_BOARD_WIDTH, Math.round(width)));
}

/** A manifest as the `canvas.json` of a version or an Original. */
export function canvasManifestFile(manifest: CanvasManifest): { path: string; bytes: Buffer } {
  return { path: CANVAS_MANIFEST_FILE, bytes: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8') };
}
