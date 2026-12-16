import { CANVAS_MANIFEST_FILE } from '../../../shared/artifacts/canvas-manifest';
import type { ArtifactFileInput } from './local-artifact-store';

/** The name a new canvas starts with. English, as the agent that reads it is. */
export const BLANK_CANVAS_NAME = 'Untitled canvas';

const BOARD_FILE = 'board-1.html';
const BOARD_WIDTH = 1280;

/** What New canvas saves as v1: one white board to sketch on (#1370). Its title stays English, as the canvas's name does. */
export function blankCanvasFiles(): ArtifactFileInput[] {
  const manifest = { boards: [{ file: BOARD_FILE, title: 'Board 1', width: BOARD_WIDTH }] };
  const board = '<!doctype html>\n<html lang="en">\n<meta charset="utf-8">\n<title>Board 1</title>\n<style>html, body { margin: 0; background: #ffffff; } body { height: 800px; }</style>\n</html>\n';
  return [
    { path: CANVAS_MANIFEST_FILE, bytes: Buffer.from(JSON.stringify(manifest, null, 2)) },
    { path: BOARD_FILE, bytes: Buffer.from(board) },
  ];
}
