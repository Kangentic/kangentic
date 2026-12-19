/**
 * An artifact's `canvas.json` as main reads and writes it, over the parser the viewer
 * shares (`canvas-manifest.ts`). That module runs in a page too, so it holds no `Buffer`.
 */

import {
  CANVAS_MANIFEST_FILE, MAX_BOARD_WIDTH, MIN_BOARD_WIDTH, parseCanvasManifest, type CanvasBoard, type CanvasManifest,
} from '../../../shared/artifacts/canvas-manifest';
import { latestVersion } from '../../../shared/artifacts/local-artifacts';
import type { LocalArtifact } from '../../../shared/types';
import type { LocalArtifactStore } from './local-artifact-store';
import type { WireframeBoard } from './artifact-messages';

/** The boards a `canvas.json` lists, or none when there is no file or it does not parse. */
export function listedBoards(manifestBytes: Buffer | null): CanvasBoard[] {
  const parsed = manifestBytes ? parseCanvasManifest(manifestBytes.toString('utf8')) : null;
  return parsed && 'manifest' in parsed ? parsed.manifest.boards : [];
}

/** The boards drawn as wireframes (#1488), by their place on the canvas. */
export function wireframeBoardsOf(boards: readonly CanvasBoard[]): WireframeBoard[] {
  return boards.flatMap((board, index) => board.fidelity === 'wireframe' ? [{ index, title: board.title }] : []);
}

/** When an artifact's newest version was saved, or '' when it has none. */
function newestSaveOf(artifact: LocalArtifact): string {
  return artifact.versions[artifact.versions.length - 1]?.savedAt ?? '';
}

/**
 * The boards of the task's newest canvas, as its latest version lists them: the canvas whose
 * newest version was saved last. None when the task has no canvas with a version.
 */
export async function newestCanvasBoards(store: LocalArtifactStore, taskId: string): Promise<CanvasBoard[]> {
  const canvases = (await store.list(taskId)).filter((artifact) => artifact.kind === 'canvas' && latestVersion(artifact) !== null);
  const newest = canvases.sort((left, right) => newestSaveOf(right).localeCompare(newestSaveOf(left)))[0];
  const version = newest ? latestVersion(newest) : null;
  if (!newest || version === null) return [];
  return listedBoards(await store.readFile(taskId, newest.id, version, CANVAS_MANIFEST_FILE));
}

/** The nearest width a board may have, in whole pixels. */
export function allowedBoardWidth(width: number): number {
  return Math.min(MAX_BOARD_WIDTH, Math.max(MIN_BOARD_WIDTH, Math.round(width)));
}

/** A manifest as the `canvas.json` of a version or an Original. */
export function canvasManifestFile(manifest: CanvasManifest): { path: string; bytes: Buffer } {
  return { path: CANVAS_MANIFEST_FILE, bytes: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8') };
}
