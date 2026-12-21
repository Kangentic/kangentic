/**
 * The canvas framing every design canvas shares (#1488), kept as one stylesheet in the task's
 * drawing folder: the row of Current and its options, their headings and wells, the Recommended
 * badge, and the wireframe look. Before it, every canvas wrote its own (about 10 KB on #1307), and
 * every wireframe looked different from project to project.
 *
 * `kangentic_artifact_original`, `kangentic_artifact_kit` and a Design agent's start write it into
 * the drawing folder. A save and a picture add it wherever a board links it (`withCanvasSheet`).
 * A board links it as a sibling file: the artifact server serves it, and a publish to claude.ai
 * flattens linked sheets (`flat-board.ts`). The rest of the design is in
 * `docs/integrations/mcp-server/artifact-tools.md`.
 *
 * The first comment is the agent's reference, so it names every class and the shape a board
 * takes. English, since an agent reads it (`i18n.md`).
 */

import path from 'node:path';
import { isSafeRelativeFile } from '../../../shared/artifacts/canvas-manifest';
import type { Task } from '../../../shared/types';
import type { ArtifactFs } from './artifact-fs';
import type { ArtifactFileInput } from './local-artifact-store';
import { taskDrawingsFor, type ArtifactPlace } from './local-artifact-service';

/** The sheet's file name in the drawing folder, and the name a board links it by. */
export const CANVAS_SHEET_FILE = 'kangentic-canvas.css';

export const CANVAS_SHEET = `/*
 * kangentic-canvas.css: the canvas framing Kangentic keeps in your drawing folder. Link it from
 * every board, after the app's own stylesheet, and write no framing styles of your own:
 *   <link rel="stylesheet" href="kangentic-canvas.css">
 *
 * A board:
 *   <body class="kng-board">
 *     <div class="kng-row">
 *       <section class="kng-col kng-current">
 *         <div class="kng-heading">Current</div>
 *         <p class="kng-well">What is wrong today.</p>
 *         <div class="kng-drawing">...the screen as it is...</div>
 *       </section>
 *       <section class="kng-col">
 *         <div class="kng-heading">A1 <span class="kng-badge">Recommended</span></div>
 *         <p class="kng-well">Why it beats the others.</p>
 *         <div class="kng-drawing">...the screen with the change made...</div>
 *       </section>
 *     </div>
 *   </body>
 *
 * Classes:
 *   kng-board    on body: the 24px margin on all four sides, and the board's fill.
 *   kng-row      the decision's columns in one row, aligned at the top. Headings, wells and
 *                drawings each line up across columns, and every well gets the tallest one's
 *                height, so no height is set by hand.
 *   kng-stack    with kng-row: the same columns stacked down the board, for a row that would
 *                pass 3840px.
 *   kng-col      one column: a heading, a well, then a drawing.
 *   kng-current  with kng-col: Current. Its heading is muted and a rule follows the column.
 *   kng-heading  a column's code (Current, A1, A2) in a heading size.
 *   kng-badge    the filled Recommended badge in the accent color, inside the heading.
 *   kng-well     the lightly tinted note under a heading.
 *   kng-drawing  the drawing itself, at the real width of the surface it shows.
 *
 * Close-ups, for a change too small to see at fit size: one row at the top of the board, above
 * kng-row, with the changed part cut from each drawing at 2x, in column order:
 *   <div class="kng-closeups">
 *     <figure class="kng-closeup">
 *       <figcaption class="kng-heading">A1</figcaption>
 *       <div class="kng-closeup-cut">...the changed part, drawn at 1x...</div>
 *       <p class="kng-closeup-state">Hover</p>
 *     </figure>
 *   </div>
 *   kng-closeups       the close-up row: one figure per column, side by side, aligned at the top.
 *   kng-closeup        one column's close-up: its code, the cut, then one line per state.
 *   kng-closeup-cut    the cut, scaled to 2x. Draw it at 1x; the class doubles it.
 *   kng-closeup-state  the state the cut shows (Hover, Selected, Error), in the muted color.
 *
 * Code options, for a decision about an API or a config format. In each column's kng-drawing, one
 * pair per place the code appears, with the same example in every option:
 *   <p class="kng-code-place">Declared in plugin.json</p>
 *   <pre class="kng-code">...</pre>
 *   kng-code        a code sample. It wraps nothing, so keep its lines short.
 *   kng-code-place  the line above a sample that says where it goes, in the muted color.
 *
 * Rules as a table, for behavior that depends on several conditions, in the order they are checked:
 *   <table class="kng-table">
 *     <thead><tr><th>Condition</th><th>Result</th><th>What the user sees</th></tr></thead>
 *     <tbody><tr><td>...</td><td>...</td><td>...</td></tr></tbody>
 *   </table>
 *   kng-table       the table: one row per rule, a line under each.
 *
 * A board of states, for a screen with more than three that matter. It has no kng-row:
 *   <div class="kng-states">
 *     <figure class="kng-state">
 *       <figcaption class="kng-state-name">Empty</figcaption>
 *       ...the screen in that state...
 *     </figure>
 *   </div>
 *   kng-states      the panels in rows that wrap at the board's width.
 *   kng-state       one state: its name, then the drawing.
 *   kng-state-name  the state's name.
 *
 * Wireframe parts, for a board drawn as a wireframe (put kng-wf on its kng-row):
 *   kng-wf         gray, plain text, no app colors, icons or fonts.
 *   kng-wf-box     a gray box: a panel, a card, a region.
 *   kng-wf-fill    a darker block: a picture, a chart, media.
 *   kng-wf-line    a bar that stands for a line of text no one needs to read.
 *   kng-wf-text    a real label, in plain text.
 *   kng-wf-button  a button with its real label.
 *   kng-wf-empty   a dashed area: empty or removed space.
 *   kng-wf-stack   children one under another, 8px apart.
 *   kng-wf-split   children side by side, 8px apart.
 *
 * Colors are variables. On a real board, point them at the app's own variables:
 *   --kng-text --kng-muted --kng-accent --kng-accent-text --kng-surface --kng-rule --kng-font
 */

.kng-board {
  --kng-text: #1f2328;
  --kng-muted: #6b7280;
  --kng-accent: #2563eb;
  --kng-accent-text: #ffffff;
  --kng-surface: #ffffff;
  --kng-rule: #d0d7de;
  --kng-font: system-ui, -apple-system, 'Segoe UI', sans-serif;
  box-sizing: border-box;
  margin: 0;
  padding: 24px;
  background: var(--kng-surface);
}

.kng-row {
  display: grid;
  grid-auto-flow: column;
  grid-auto-columns: max-content;
  grid-template-rows: auto auto auto;
  column-gap: 24px;
  align-items: start;
  justify-content: start;
}

.kng-row.kng-stack {
  grid-auto-flow: row;
  grid-auto-columns: auto;
  grid-template-rows: none;
  row-gap: 32px;
}

.kng-col {
  display: grid;
  grid-row: 1 / span 3;
  grid-template-rows: subgrid;
  row-gap: 12px;
  align-content: start;
  min-width: 0;
}

.kng-stack > .kng-col {
  grid-row: auto;
  grid-template-rows: auto auto auto;
}

.kng-current {
  padding-right: 24px;
  border-right: 1px solid var(--kng-rule);
}

.kng-stack > .kng-current {
  padding: 0 0 32px;
  border-right: 0;
  border-bottom: 1px solid var(--kng-rule);
}

.kng-heading {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 0;
  color: var(--kng-text);
  font: 600 22px/1.2 var(--kng-font);
}

.kng-current > .kng-heading {
  color: var(--kng-muted);
}

.kng-badge {
  display: inline-flex;
  align-items: center;
  padding: 3px 8px;
  border-radius: 999px;
  background: var(--kng-accent);
  color: var(--kng-accent-text);
  font: 600 12px/1.2 var(--kng-font);
}

.kng-well {
  box-sizing: border-box;
  margin: 0;
  padding: 10px 12px;
  border-radius: 8px;
  background: color-mix(in srgb, var(--kng-text) 6%, transparent);
  color: var(--kng-text);
  font: 400 14px/1.45 var(--kng-font);
}

.kng-drawing {
  min-width: 0;
}

.kng-closeups {
  display: flex;
  align-items: flex-start;
  gap: 24px;
  margin: 0 0 24px;
  padding: 0 0 24px;
  border-bottom: 1px solid var(--kng-rule);
}

.kng-closeup {
  display: grid;
  row-gap: 8px;
  margin: 0;
}

.kng-closeup-cut {
  width: max-content;
  zoom: 2;
}

.kng-closeup-state {
  margin: 0;
  color: var(--kng-muted);
  font: 400 13px/1.4 var(--kng-font);
}

.kng-code {
  box-sizing: border-box;
  margin: 0 0 16px;
  padding: 12px 14px;
  border: 1px solid var(--kng-rule);
  border-radius: 8px;
  color: var(--kng-text);
  font: 400 13px/1.5 ui-monospace, 'Cascadia Mono', Menlo, Consolas, monospace;
  white-space: pre;
}

.kng-code-place {
  margin: 0 0 6px;
  color: var(--kng-muted);
  font: 400 13px/1.4 var(--kng-font);
}

.kng-table {
  border-collapse: collapse;
  color: var(--kng-text);
  font: 400 14px/1.45 var(--kng-font);
  text-align: left;
}

.kng-table th,
.kng-table td {
  padding: 8px 24px 8px 0;
  border-bottom: 1px solid var(--kng-rule);
  vertical-align: top;
}

.kng-table th {
  color: var(--kng-muted);
  font-weight: 600;
}

.kng-states {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: 32px 24px;
}

.kng-state {
  display: grid;
  row-gap: 8px;
  margin: 0;
}

.kng-state-name {
  color: var(--kng-text);
  font: 600 14px/1.4 var(--kng-font);
}

.kng-wf {
  --kng-wf-ink: #4b4b4b;
  --kng-wf-line: #b5b5b5;
  --kng-wf-box: #f1f1f1;
  --kng-wf-fill: #d6d6d6;
}

.kng-wf .kng-drawing {
  color: var(--kng-wf-ink);
  font: 400 13px/1.4 system-ui, sans-serif;
}

.kng-wf-box,
.kng-wf-fill,
.kng-wf-empty,
.kng-wf-button {
  box-sizing: border-box;
  border-radius: 4px;
}

.kng-wf-box {
  padding: 8px;
  border: 1px solid var(--kng-wf-line, #b5b5b5);
  background: var(--kng-wf-box, #f1f1f1);
}

.kng-wf-fill {
  min-height: 24px;
  background: var(--kng-wf-fill, #d6d6d6);
}

.kng-wf-line {
  height: 8px;
  border-radius: 4px;
  background: var(--kng-wf-line, #b5b5b5);
}

.kng-wf-text {
  margin: 0;
  color: var(--kng-wf-ink, #4b4b4b);
  font: 400 13px/1.4 system-ui, sans-serif;
}

.kng-wf-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 4px 10px;
  border: 1px solid var(--kng-wf-ink, #4b4b4b);
  background: #ffffff;
  color: var(--kng-wf-ink, #4b4b4b);
  font: 500 12px/1.4 system-ui, sans-serif;
}

.kng-wf-empty {
  min-height: 24px;
  border: 1px dashed var(--kng-wf-line, #b5b5b5);
}

.kng-wf-stack,
.kng-wf-split {
  display: flex;
  gap: 8px;
}

.kng-wf-stack {
  flex-direction: column;
}
`;

const SHEET_BYTES = Buffer.from(CANVAS_SHEET, 'utf8');

/** The most bytes read back to compare: well past the sheet, so an edited copy still compares. */
const MAX_COMPARED_BYTES = 256 * 1024;

/**
 * Put the sheet in a drawing folder, writing only when the copy there differs, so a save that
 * re-checks it costs one read. Returns the file's path on the machine the folder is on.
 */
export async function writeCanvasSheet(drawings: ArtifactFs, folder: string): Promise<string> {
  const filePath = drawings.join(folder, CANVAS_SHEET_FILE);
  let present: Buffer | null = null;
  try {
    present = await drawings.readFile(filePath, MAX_COMPARED_BYTES);
  } catch {
    // report-ok: a copy too large to compare is not this sheet, so it is written over like a changed one
  }
  if (present === null || !present.equals(SHEET_BYTES)) await drawings.writeFile(filePath, SHEET_BYTES);
  return filePath;
}

/** The sheet in a task's drawing folder, on the machine the folder is on. Returns the folder. */
export async function writeTaskCanvasSheet(place: ArtifactPlace, task: Task): Promise<{ drawings: ArtifactFs; folder: string }> {
  const taskDrawings = taskDrawingsFor(place, task);
  await writeCanvasSheet(taskDrawings.drawings, taskDrawings.folder);
  return taskDrawings;
}

/** A board's link to the sheet: the address before any query or fragment. */
const SHEET_LINK = /\bhref\s*=\s*["']([^"'?#]*)(?:[?#][^"']*)?["']/gi;

/**
 * The files a save or a picture reads, with the sheet added wherever a board links it and the
 * folder holds no file there. A save from any folder then keeps working framing, and a copy the
 * agent changed on purpose is kept as it is.
 */
export function withCanvasSheet(files: readonly ArtifactFileInput[]): ArtifactFileInput[] {
  const held = new Set(files.map((file) => file.path.toLowerCase()));
  const added: ArtifactFileInput[] = [];
  for (const file of files) {
    if (!('bytes' in file) || !/\.html?$/i.test(file.path)) continue;
    for (const match of file.bytes.toString('utf8').matchAll(SHEET_LINK)) {
      const address = match[1].trim();
      if (path.posix.basename(address) !== CANVAS_SHEET_FILE || address.includes(':') || address.startsWith('/')) continue;
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file.path), address));
      if (!isSafeRelativeFile(resolved) || held.has(resolved.toLowerCase())) continue;
      held.add(resolved.toLowerCase());
      added.push({ path: resolved, bytes: SHEET_BYTES });
    }
  }
  return added.length === 0 ? [...files] : [...files, ...added];
}
