/**
 * A canvas as one ordinary web page, for a host with no canvas of its own or a board its
 * canvas cannot show: every board under its title, top to bottom in the canvas's order, each its
 * own file in a frame, so its styles and scripts work as they do in the view. The colors are the
 * Artifacts view's (`src/artifact-viewer/viewer.css`).
 */

import { MAX_BOARD_HEIGHT } from '../../../artifact-viewer/view-math';

/** The folder the version's files are in, beside the page. */
export const STACKED_BOARDS_FOLDER = 'boards';

export interface StackedBoard {
  /** The board's file, by its path in the version. */
  file: string;
  title: string;
  width: number;
  height: number;
}

function escaped(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

const LIGHT = '--background:#f4f4f5;--dot:#d4d4d8;--foreground:#18181b;--border:#d4d4d8;color-scheme:light;';
const DARK = '--background:#18181b;--dot:#3f3f46;--foreground:#e4e4e7;--border:#3f3f46;color-scheme:dark;';

const STYLES = `
:root{${DARK}}
@media (prefers-color-scheme:light){:root{${LIGHT}}}
:root[data-theme="light"]{${LIGHT}}
:root[data-theme="dark"]{${DARK}}
body{margin:0;min-height:100vh;background:radial-gradient(circle,var(--dot) 1px,transparent 1px) 0 0/22px 22px var(--background);color:var(--foreground);font:13px/1.4 system-ui,-apple-system,'Segoe UI',sans-serif}
main{display:grid;gap:56px;width:max-content;max-width:100%;box-sizing:border-box;margin:0 auto;padding:32px 24px 64px}
section{min-width:0}
h2{margin:0 0 12px;font-size:14px;font-weight:600;overflow-wrap:anywhere}
.frame{position:relative;max-width:100%;box-sizing:border-box;border-radius:4px;overflow:hidden;background:#fff;box-shadow:0 0 0 1px var(--border)}
iframe{display:block;border:0;transform-origin:0 0}
@media (max-width:640px){main{padding:20px 12px 40px;gap:40px}}
`.trim();

/**
 * Each board at its own size, or smaller when the window is narrower than it. A frame never scrolls,
 * as in the view, so it follows its board (`board-height-reporter.ts`): a change the board made
 * itself, such as a section opened, and a first height taller than the one published, from fonts
 * that differ on the reader's computer. No other report counts, so a board sized by its window
 * cannot chase its own frame.
 */
const FIT_SCRIPT = `
const frames = Array.from(document.querySelectorAll('.frame'));
const fit = () => {
  for (const frame of frames) {
    const board = frame.firstElementChild;
    const scale = Math.min(1, frame.clientWidth / board.width);
    board.style.transform = scale < 1 ? 'scale(' + scale + ')' : '';
    frame.style.height = board.height * scale + 'px';
  }
};
addEventListener('resize', fit);
const heard = new Set();
addEventListener('message', (event) => {
  const height = event.data && event.data.kngBoardHeight;
  const board = frames.map((frame) => frame.firstElementChild).find((element) => element.contentWindow === event.source);
  if (!board || !Number.isFinite(height) || height < 1 || height > ${MAX_BOARD_HEIGHT}) return;
  const first = !heard.has(board);
  heard.add(board);
  if (event.data.kngOwnChange !== true && !(first && height > board.height)) return;
  board.height = height;
  fit();
});
fit();
`.trim();

export function stackedPage(name: string, boards: readonly StackedBoard[]): string {
  const sections = boards.map((board) => {
    const source = [STACKED_BOARDS_FOLDER, ...board.file.split('/')].map(encodeURIComponent).join('/');
    const height = Math.ceil(board.height);
    return `<section><h2>${escaped(board.title)}</h2><div class="frame" style="width:${board.width}px;height:${height}px">`
      + `<iframe src="${source}" title="${escaped(board.title)}" width="${board.width}" height="${height}" scrolling="no" loading="lazy"></iframe></div></section>`;
  });
  return [
    '<!doctype html>',
    '<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escaped(name)}</title>`,
    `<style>${STYLES}</style></head><body><main>`,
    ...sections,
    `</main><script>${FIT_SCRIPT}</script></body></html>`,
    '',
  ].join('\n');
}
