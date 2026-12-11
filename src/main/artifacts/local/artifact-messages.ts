/**
 * The messages the Artifacts view sends an agent (#1370), built here in English
 * because an agent reads them (`i18n.md`). Pure: the delivery decides where
 * each goes (`artifact-delivery.ts`).
 */

import { latestVersion } from '../../../shared/artifacts/local-artifacts';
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

/** Characters an agent's prompt reads as a command when a message opens with one. */
const OPENS_A_COMMAND = /^[/!#&]/;

/** The notes of one message: the marked ones, and what the owner typed with no mark. */
function splitNotes(notes: readonly ArtifactNoteInput[]): { marked: ArtifactNoteInput[]; unmarked: ArtifactNoteInput[]; place: 'above' | 'below' } {
  const unmarked = notes.filter((note) => note.board === null);
  return {
    marked: notes.filter((note) => note.board !== null),
    unmarked,
    place: unmarked.length > 0 && OPENS_A_COMMAND.test(unmarked[0].text.trim()) ? 'below' : 'above',
  };
}

/**
 * The owner's own words, then Kangentic's. A column that reads the owner's
 * message (the Design column's "signed off*") matches it from its start, so
 * what they typed goes first, as they typed it. The exception is text a CLI
 * would run as a command, which follows the tag instead.
 */
function withOwnersWords(wrapper: readonly string[], { unmarked, place }: ReturnType<typeof splitNotes>): string {
  if (unmarked.length === 0) return wrapper.join('\n');
  const words = unmarked.map((note) => note.text.trim()).join('\n\n');
  return place === 'above' ? `${words}\n\n${wrapper.join('\n')}` : `${wrapper.join('\n')}\n\n${words}`;
}

/**
 * Notes on one version: make the changes and save the next version. `brief` is
 * what a Design agent is told about its job (`design-agent-prompt.ts`).
 */
export function buildNotesMessage(artifact: LocalArtifact, version: number | 'original' | null, notes: readonly ArtifactNoteInput[], capturePath: string | null, brief: string | null = null): string {
  const split = splitNotes(notes);
  const { marked, unmarked, place } = split;
  const where = `${versionLabel(version)} of the local artifact "${artifact.name}"`;
  const saves = `save the result with ${SAVE_TOOL}, taskId "${artifact.taskId}" and artifactId "${artifact.id}", which makes it the next version. Every later save this turn replaces that version, so save as you go. ${STAYS_LOCAL}`;
  const tag = `<artifact name="${attribute(artifact.name)}" id="${artifact.id}" version="${version ?? ''}">`;
  const lines = [
    tag,
    ...(brief ? [brief] : []),
    marked.length === 0
      ? `The owner wrote the text ${place} about ${where}.`
      : `The owner left ${marked.length === 1 ? 'a note' : `${marked.length} notes`} on ${where}${unmarked.length > 0 ? `, and wrote the text ${place}` : ''}.`,
    marked.length === 0
      ? `If it asks for a change, read the artifact with ${READ_TOOL} if you need its files, make the change, then ${saves}`
      : `Read it with ${READ_TOOL} if you need its files, make the changes, then ${saves}`,
  ];
  const newest = latestVersion(artifact);
  if (version !== null && newest !== null && version !== newest) {
    lines.push(`Start from the files of ${versionLabel(version)}, not v${newest}. Your save still becomes the newest version.`);
  }
  const otherVersions = [...new Set(unmarked.flatMap((note) => note.version === undefined ? [] : [versionLabel(note.version)]))];
  if (otherVersions.length > 0) lines.push(`Some of the text ${place} is about ${otherVersions.join(' and ')}.`);
  if (capturePath) lines.push(marked.length > 0 ? `The view with each note's numbered mark: @${capturePath}` : `The view as the owner saw it: @${capturePath}`);
  if (marked.length > 0) lines.push('', ...marked.map(formatNote));
  lines.push('</artifact>');
  return withOwnersWords(lines, split);
}

/**
 * The strict v1 instructions (#1370 [34]): rebuild the Original as it is,
 * layout first, before any change. Notes ride along as the first change.
 */
export function buildEditMessage(artifact: LocalArtifact, notes: readonly ArtifactNoteInput[], capturePath: string | null, brief: string | null = null): string {
  const split = splitNotes(notes);
  const { marked, unmarked, place } = split;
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
    ...(brief ? [brief] : []),
    `Build v1 of the local artifact "${artifact.name}" from its Original. ${source}`,
    'Match it first: the same sections in the same order, the same sizes, text and colors. v1 is the Original rebuilt as HTML, not a redesign.',
    `A page is one index.html. Several screens are a canvas: canvas.json plus one HTML file per board. Save it with ${SAVE_TOOL}, taskId "${artifact.taskId}" and artifactId "${artifact.id}", which makes it v1. Save as you go: the owner watches each save arrive, and every save this turn replaces v1, so the build stays one version. ${STAYS_LOCAL}`,
  ];
  if (notes.length > 0) {
    lines.push(marked.length === 0
      ? `Once it matches, make the changes in the text ${place} too.`
      : `Once it matches, make ${unmarked.length > 0 ? `the changes in the text ${place} and these` : 'these changes'} too:`);
    if (capturePath) lines.push(marked.length > 0 ? `The Original with each note's numbered mark: @${capturePath}` : `The Original as the owner saw it: @${capturePath}`);
    if (marked.length > 0) lines.push('', ...marked.map(formatNote));
  }
  lines.push('</artifact>');
  return withOwnersWords(lines, split);
}
