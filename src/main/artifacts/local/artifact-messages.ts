/**
 * The messages the Artifacts view sends an agent (#1370), built here in English
 * because an agent reads them (`i18n.md`). Pure: the delivery decides where
 * each goes (`artifact-delivery.ts`).
 */

import type { ArtifactNoteInput, LocalArtifact } from '../../../shared/types';

/** The MCP tools the messages name, spelled once. */
const SAVE_TOOL = 'kangentic_artifact_save';
const READ_TOOL = 'kangentic_artifact_read';

/** The fixed part of every message that ends in a save: keep it in the project. */
const STAYS_LOCAL = 'It stays in the project, off the web. Do not publish it with the Artifact tool or any other hosting tool unless the owner asks for that.';

/** Attribute text for the `<artifact>` tag: no quotes or angle brackets from a name. */
function attribute(value: string): string {
  return value.replace(/[<>"&]/g, (character) => ({ '<': '&lt;', '>': '&gt;', '"': '&quot;', '&': '&amp;' })[character] ?? character);
}

function versionLabel(version: number | 'original' | null): string {
  if (version === 'original') return 'the Original';
  return version === null ? 'the newest version' : `v${version}`;
}

/** One note as a line: its number, where it points, then what it says. */
export function formatNote(note: ArtifactNoteInput): string {
  const where: string[] = [];
  // Written on another version than the message names, so the place is on that one.
  if (note.version !== undefined) where.push(note.version === 'original' ? 'on the Original' : `on v${note.version}`);
  if (note.board !== null) where.push(note.boardTitle ? `board ${note.board + 1} "${note.boardTitle}"` : `board ${note.board + 1}`);
  if (note.selector) where.push(note.elementText ? `element ${note.selector} ("${note.elementText}")` : `element ${note.selector}`);
  else if (note.rect) where.push(`area x ${Math.round(note.rect.x)}, y ${Math.round(note.rect.y)}, ${Math.round(note.rect.width)} by ${Math.round(note.rect.height)}`);
  const place = where.length > 0 ? `[${where.join(', ')}] ` : '';
  return `${note.number}. ${place}${note.text.trim()}`;
}

/** Notes on one version: make the changes and save the next version. */
export function buildNotesMessage(artifact: LocalArtifact, version: number | 'original' | null, notes: readonly ArtifactNoteInput[], capturePath: string | null): string {
  const tag = `<artifact name="${attribute(artifact.name)}" id="${artifact.id}" version="${version ?? ''}">`;
  const lines = [
    tag,
    `The owner left ${notes.length === 1 ? 'a note' : `${notes.length} notes`} on ${versionLabel(version)} of the local artifact "${artifact.name}".`,
    `Read it with ${READ_TOOL} if you need its files, make the changes, then save the result with ${SAVE_TOOL}, taskId "${artifact.taskId}" and artifactId "${artifact.id}", which makes it the next version. Every later save this turn replaces that version, so save as you go. ${STAYS_LOCAL}`,
  ];
  if (capturePath) lines.push(`The view with each note's numbered mark: @${capturePath}`);
  lines.push('', ...notes.map(formatNote), '</artifact>');
  return lines.join('\n');
}

/**
 * The strict v1 instructions (#1370 [34]): rebuild the Original as it is,
 * layout first, before any change. Notes ride along as the first change.
 */
export function buildEditMessage(artifact: LocalArtifact, notes: readonly ArtifactNoteInput[], capturePath: string | null): string {
  const original = artifact.original;
  const tag = `<artifact name="${attribute(artifact.name)}" id="${artifact.id}" version="original">`;
  // A readable copy is checked first: any kind may carry one, and it is the file the agent can open.
  const source = !original
    ? 'It has no Original.'
    : original.readable
      ? `Its Original is the file ${original.file ?? ''} (${original.kind}), which you cannot read as it is. Read ${original.readable} beside it instead, a readable copy of it, with ${READ_TOOL}, version "original".`
      : original.kind === 'figma'
        ? `Its Original is a Figma file: ${original.url ?? ''}. Read it with the Figma tools you have.`
        : original.kind === 'image'
          ? `Its Original is an image. Read it with ${READ_TOOL}, version "original".`
          : original.kind === 'pdf'
            ? `Its Original is a PDF. Read it with ${READ_TOOL}, version "original".`
            : original.kind === 'web' || original.kind === 'claude'
              ? `Its Original is a saved web page${original.url ? ` (${original.url})` : ''}. Read it with ${READ_TOOL}, version "original".`
              : `Its Original is the file ${original.file ?? ''} (${original.kind}). Read it with ${READ_TOOL}, version "original".`;
  const lines = [
    tag,
    `Build v1 of the local artifact "${artifact.name}" from its Original. ${source}`,
    'Match it first: the same sections in the same order, the same sizes, text and colors. v1 is the Original rebuilt as HTML, not a redesign.',
    `A page is one index.html. Several screens are a canvas: canvas.json plus one HTML file per board. Save it with ${SAVE_TOOL}, taskId "${artifact.taskId}" and artifactId "${artifact.id}", which makes it v1. Save as you go: the owner watches each save arrive, and every save this turn replaces v1, so the build stays one version. ${STAYS_LOCAL}`,
  ];
  if (notes.length > 0) {
    lines.push('Once it matches, make these changes too:');
    if (capturePath) lines.push(`The Original with each note's numbered mark: @${capturePath}`);
    lines.push('', ...notes.map(formatNote));
  }
  lines.push('</artifact>');
  return lines.join('\n');
}

/** The empty view's New canvas: draw this task's first canvas. */
export function buildNewCanvasMessage(taskId: string): string {
  return [
    `Draw a design canvas for this task and save it with ${SAVE_TOOL} and taskId "${taskId}": a folder with canvas.json and one HTML file per board.`,
    STAYS_LOCAL,
  ].join(' ');
}
