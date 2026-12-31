/**
 * The messages the Artifacts view sends an agent (#1370), built here in English
 * because an agent reads them (`i18n.md`). Pure: the delivery decides where
 * each goes (`artifact-delivery.ts`).
 */

import { MAX_CANVAS_BOARDS, boardLetter } from '../../../shared/artifacts/canvas-manifest';
import { latestVersion } from '../../../shared/artifacts/local-artifacts';
import type { ArtifactBoardSize, ArtifactNoteInput, ArtifactNoteRect, LocalArtifact, LocalArtifactOriginalKind } from '../../../shared/types';
import { escapeHtml } from '../../shared/escape-html';
import { designGuideBlockLines } from '../design-guide-block';
import { DESIGN_GUIDE_TOOL } from '../design-roles';

/** The MCP tools the messages name, spelled once. */
const SAVE_TOOL = 'kangentic_artifact_save';
const READ_TOOL = 'kangentic_artifact_read';

/** The fixed part of every message that ends in a save: keep it in the project. */
const STAYS_LOCAL = 'It stays in the project, off the web. Do not publish it with the Artifact tool or any other hosting tool unless the owner asks for that.';

function versionLabel(version: number | 'original' | null): string {
  if (version === 'original') return 'the Original';
  return version === null ? 'the newest version' : `v${version}`;
}

/** How far a drawn shape reaches past each edge of its board, in words, or '' when it stays on it. */
function pastEdges(shape: ArtifactNoteRect, board: ArtifactBoardSize | undefined): string {
  if (!board) return '';
  const reach = [
    { size: -shape.x, side: 'left of' },
    { size: -shape.y, side: 'above' },
    { size: shape.x + shape.width - board.width, side: 'right of' },
    { size: shape.y + shape.height - board.height, side: 'below' },
  ].filter((edge) => Math.round(edge.size) >= 1).map((edge) => `${Math.round(edge.size)} px ${edge.side}`);
  return reach.length > 0 ? ` (reaches ${reach.join(' and ')} the board)` : '';
}

/** One shape the note drew: the box around it, and what of it is past the board. */
function formatShape(shape: ArtifactNoteRect, board: ArtifactBoardSize | undefined): string {
  const left = Math.round(shape.x);
  const top = Math.round(shape.y);
  return `drawn at x ${left} to ${left + Math.round(shape.width)}, y ${top} to ${top + Math.round(shape.height)}${pastEdges(shape, board)}`;
}

/** One note as a line: its number, where it points, then what it says. */
export function formatNote(note: ArtifactNoteInput, boardFiles: readonly string[] = []): string {
  const where: string[] = [];
  // Written on another version than the message names, so the place is on that one.
  if (note.version !== undefined) where.push(note.version === 'original' ? 'on the Original' : `on v${note.version}`);
  // By the letter the view shows, so a note's "A2" and its place name the same board.
  // Its file too, unless the note is on a version whose files these are not.
  if (note.board !== null) {
    const file = note.version === undefined ? boardFiles[note.board] : undefined;
    where.push(`board ${boardLetter(note.board)}${note.boardTitle ? ` "${note.boardTitle}"` : ''}${file ? ` in ${file}` : ''}`);
  }
  if (note.selector) where.push(note.elementText ? `element ${note.selector} ("${note.elementText}")` : `element ${note.selector}`);
  // A drawing goes beside the element it marks, never in its place: a line drawn in from past the board says where it came from.
  for (const shape of note.drawn ?? []) where.push(formatShape(shape, note.boardSize));
  if (!note.selector && !note.drawn && note.rect) where.push(`area x ${Math.round(note.rect.x)}, y ${Math.round(note.rect.y)}, ${Math.round(note.rect.width)} by ${Math.round(note.rect.height)}`);
  const place = where.length > 0 ? `[${where.join(', ')}] ` : '';
  return `${note.number}. ${place}${note.text.trim()}`;
}

/** What a drawn place is measured from, said once when a note drew. */
const DRAWN_PLACES = 'A drawn place is in the board\'s pixels, from its top left corner. A drawing can reach past the board\'s edges, into the canvas around it.';

function noteLines(marked: readonly ArtifactNoteInput[], boardFiles: readonly string[] = []): string[] {
  const drew = marked.some((note) => (note.drawn?.length ?? 0) > 0);
  return ['', ...(drew ? [DRAWN_PLACES] : []), ...marked.map((note) => formatNote(note, boardFiles))];
}

/**
 * What a message says about its agent's job and how to draw: the Design agent's brief, then the
 * design guide in its own tag when the session does not have it yet (`design-guide-delivery.ts`).
 */
export interface ArtifactMessageBrief {
  brief?: string | null;
  guide?: string | null;
  /** For an Edit: how many boards the Original holds. A claude.ai canvas is saved with a file per board. */
  originalBoards?: number;
  /** For notes: where the version's files are, so the agent asks no tool for them. Absent when they could not be read. */
  files?: ArtifactMessageFiles | null;
  /** The one folder a Design agent may draw in (`drawing-folder.ts`), as the agent reads it. */
  drawingFolder?: string | null;
  /** The agent runs one response's calls in order (`AgentAdapter.runsCallsInOrder`). */
  callsRunInOrder?: boolean;
  /** The noted version's boards drawn as wireframes (#1488), by their place on the canvas. */
  wireframeBoards?: readonly WireframeBoard[];
  /** The line naming the project's design kit (`design-kit.ts`), when it has one. */
  designKit?: string | null;
  /** For notes: the task's agent relayed the owner's words (`kangentic_artifact_notes`), and the message says so. */
  relayedByTaskAgent?: boolean;
  /** Each note's id (`design-note-id.ts`), in the notes' order, for a rule made from one. None for relayed notes, which make no rule. */
  noteIds?: readonly string[];
}

/** A board of the noted version drawn as a wireframe. */
export interface WireframeBoard {
  index: number;
  title: string;
}

/**
 * Carrying a pick forward in code (#1488): a pick on a wireframe board is drawn real next,
 * whether or not the agent remembers the guide's line about it.
 */
export function wireframeLine(boards: readonly WireframeBoard[]): string | null {
  if (boards.length === 0) return null;
  const named = boards.map((board) => `${boardLetter(board.index)} "${board.title}"`);
  const list = named.length === 1 ? named[0] : `${named.slice(0, -1).join(', ')} and ${named[named.length - 1]}`;
  const subject = boards.length === 1 ? `Board ${list} is a wireframe` : `Boards ${list} are wireframes`;
  return `${subject}. Where a note picks an option on one, draw the pick real in this version, and every board that follows from it, without being asked. Draw a board real by capturing the real screen, never from source code.`;
}

function aboutLines({ wireframeBoards, designKit }: ArtifactMessageBrief): string[] {
  const wireframes = wireframeLine(wireframeBoards ?? []);
  return [...(wireframes ? [wireframes] : []), ...(designKit ? [designKit] : [])];
}

/**
 * The ids a rule for the design guide needs, and when a note is one (#1510). Inside the tag, so
 * the owner's own words still open the message. It goes with every note, so it says only when. How a
 * rule is written is in the tool's description (`design-roles.ts`). Both were picked by measurement, so
 * measure a change to either with `scripts/eval-design-guide.mjs` before it ships.
 */
function guideRuleLines(notes: readonly ArtifactNoteInput[], place: 'above' | 'below', noteIds: readonly string[] | undefined): string[] {
  if (!noteIds || noteIds.length === 0 || noteIds.length !== notes.length) return [];
  const unmarkedCount = notes.filter((note) => note.board === null).length;
  let unmarkedSeen = 0;
  const named = notes.map((note, index) => {
    if (note.board !== null) return `note ${note.number} is ${noteIds[index]}`;
    unmarkedSeen += 1;
    return `the text ${place}${unmarkedCount > 1 ? ` (part ${unmarkedSeen})` : ''} is ${noteIds[index]}`;
  });
  return [`Judge each note yourself, and never ask the owner about it. A note about how the canvas is presented (its order, its size, how much detail it holds, how options compare) is a lasting preference even when it is about this canvas: also save it with ${DESIGN_GUIDE_TOOL}, rewritten as a general rule. A pick, feedback on the app being designed, and a request for this one design are not. A note that could be about the screens of the app itself is about the app. When unsure, save nothing. Its noteId: ${named.join(', ')}.`];
}

/** A version's folder where the agent works, and each board's file in it, in order. */
export interface ArtifactMessageFiles {
  folder: string;
  boardFiles: readonly string[];
}

function briefLines({ brief, guide }: ArtifactMessageBrief): string[] {
  return [
    ...(brief ? [brief] : []),
    ...(guide ? designGuideBlockLines(guide) : []),
  ];
}

/**
 * A message the task's own agent sends its Design agent (#1449): what the Design agent is told
 * about its job, the design guide when its conversation lacks it, then the message as written.
 */
export function buildBriefMessage(message: string, about: ArtifactMessageBrief = {}): string {
  const lead = [...briefLines(about), ...aboutLines(about)];
  return lead.length === 0 ? message : `${lead.join('\n')}\n\n${message}`;
}

/** Characters an agent's prompt reads as a command when a message opens with one. */
const OPENS_A_COMMAND = /^[/!#&]/;

/** An image the owner sent with a message, by the path the agent opens. */
export interface ArtifactMessageImage {
  number: number;
  path: string;
}

/** One line per image, named by the number its row shows in the message box. */
function imageLines(images: readonly ArtifactMessageImage[]): string[] {
  return images.length === 0 ? [] : [
    images.length === 1 ? 'The owner attached an image:' : 'The owner attached these images:',
    ...images.map((image) => `Image ${image.number}: @${image.path}`),
  ];
}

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

/** Every step the agent takes alone costs the owner 2 to 5 seconds of waiting. */
const IN_ONE_RESPONSE = 'Your calls run in the order you send them, so send your edits, the save and the picture that checks them together in one response.';

/** What to do with the notes, and where the files are. Naming them saves the agent a step to ask. */
function changeLine(artifact: LocalArtifact, hasMarks: boolean, saves: string, { files, drawingFolder }: ArtifactMessageBrief): string {
  const change = hasMarks ? 'make the changes' : 'make the change';
  if (files) return `Its files are in ${files.folder}. ${hasMarks ? 'Copy' : 'If it asks for a change, copy'} them${drawingFolder ? ` into ${drawingFolder}` : ''}, ${change} in the copy, then ${saves}`;
  if (latestVersion(artifact) === null && !artifact.original) return `It is blank, with no files to read. Draw what is asked for${drawingFolder ? ` in ${drawingFolder}` : ''}, then ${saves}`;
  return hasMarks
    ? `Read it with ${READ_TOOL} if you need its files, ${change}, then ${saves}`
    : `If it asks for a change, read the artifact with ${READ_TOOL} if you need its files, ${change}, then ${saves}`;
}

/**
 * Notes on one version: make the changes and save the next version. `about` is
 * what a Design agent is told about its job (`design-agent-prompt.ts`) and the
 * design guide.
 */
export function buildNotesMessage(artifact: LocalArtifact, version: number | 'original' | null, notes: readonly ArtifactNoteInput[], capturePath: string | null, about: ArtifactMessageBrief = {}, images: readonly ArtifactMessageImage[] = []): string {
  const split = splitNotes(notes);
  const { marked, unmarked, place } = split;
  const where = `${versionLabel(version)} of the local artifact "${artifact.name}"`;
  const saves = `save the result with ${SAVE_TOOL}, taskId "${artifact.taskId}" and artifactId "${artifact.id}", which makes it the next version. Every later save this turn replaces that version, so save as you go. ${STAYS_LOCAL}`;
  const tag = `<artifact name="${escapeHtml(artifact.name)}" id="${artifact.id}" version="${version ?? ''}">`;
  const lines = [
    tag,
    ...briefLines(about),
    notes.length === 0
      ? `The owner sent ${images.length === 1 ? 'an image' : 'images'} about ${where}, with no text.`
      : marked.length === 0
      ? `The owner wrote the text ${place} about ${where}.`
      : `The owner left ${marked.length === 1 ? 'a note' : `${marked.length} notes`} on ${where}${unmarked.length > 0 ? `, and wrote the text ${place}` : ''}.`,
    ...(about.relayedByTaskAgent && notes.length > 0
      ? [`The owner's words ${marked.length > 0 && unmarked.length === 0 ? 'below' : place} came from the task's agent, which relayed them about ${versionLabel(version)} of "${artifact.name}".`]
      : []),
    changeLine(artifact, marked.length > 0, saves, about),
    ...(about.callsRunInOrder ? [IN_ONE_RESPONSE] : []),
    ...aboutLines(about),
    ...guideRuleLines(notes, place, about.noteIds),
  ];
  const newest = latestVersion(artifact);
  if (version !== null && newest !== null && version !== newest) {
    lines.push(`Start from the files of ${versionLabel(version)}, not v${newest}. Your save still becomes the newest version.`);
  }
  const otherVersions = [...new Set(unmarked.flatMap((note) => note.version === undefined ? [] : [versionLabel(note.version)]))];
  if (otherVersions.length > 0) lines.push(`Some of the text ${place} is about ${otherVersions.join(' and ')}.`);
  if (capturePath) lines.push(marked.length > 0 ? `The view with each note's numbered mark: @${capturePath}` : `The view as the owner saw it: @${capturePath}`);
  lines.push(...imageLines(images));
  if (marked.length > 0) lines.push(...noteLines(marked, about.files?.boardFiles));
  lines.push('</artifact>');
  return withOwnersWords(lines, split);
}

/**
 * The owner pressed Publish (#1370 [85]): put one version on the web with the agent's publish
 * tool. Fixed text: it carries no note of the owner's and makes no version. `calls` are the
 * adapter's own, over files Kangentic already wrote (`publish-build.ts`), so the agent copies and
 * decides nothing. Only a page this artifact was published to before is updated in place, never
 * the link its Original came from ([89B]: Publish always makes a new page).
 */
export function buildPublishMessage(artifact: LocalArtifact, version: number, calls: readonly string[], brief: string | null = null): string {
  return [
    `<artifact name="${escapeHtml(artifact.name)}" id="${artifact.id}" version="${version}">`,
    ...(brief ? [brief] : []),
    `The owner pressed Publish on v${version} of the local artifact "${artifact.name}". That is their go-ahead to put it on the web, so make the calls below as they are written and ask nothing.`,
    // Each of these was doubted by an agent that then published nothing.
    `Kangentic has just written the files to upload for v${version}, and cleared what an earlier publish left there. Git ignores their folder, so a file search can say it is empty or missing when it is not.`,
    ...calls,
    `Save no version with ${SAVE_TOOL}. If a call fails, try it once more, then say why it failed.`,
    'When it is published, answer with its link and nothing else.',
    '</artifact>',
  ].join('\n');
}

/** Originals that are one picture themselves, so v1 has to draw what they show. */
const PICTURE_ORIGINALS: ReadonlySet<LocalArtifactOriginalKind> = new Set(['image', 'pdf', 'figma']);

/**
 * The strict v1 instructions (#1370 [34]): rebuild the Original as it is,
 * layout first, before any change. Notes ride along as the first change.
 */
export function buildEditMessage(artifact: LocalArtifact, notes: readonly ArtifactNoteInput[], capturePath: string | null, about: ArtifactMessageBrief = {}, images: readonly ArtifactMessageImage[] = []): string {
  const split = splitNotes(notes);
  const { marked, unmarked, place } = split;
  const original = artifact.original;
  const tag = `<artifact name="${escapeHtml(artifact.name)}" id="${artifact.id}" version="original">`;
  // A readable copy is checked first: any kind may carry one, and it is the file the agent can open.
  const source = !original
    ? 'It has no Original.'
    : original.readable
      ? `Its Original is the file ${original.file ?? ''} (${original.kind}), which you cannot read as it is. Read ${original.readable} beside it instead, a readable copy of it, with ${READ_TOOL}, version "original".`
      : original.kind === 'figma'
        ? `Its Original is a Figma file: ${original.url ?? ''}. Read it with the Figma tools you have.`
        : original.kind === 'image'
          ? `Its Original is an image. Read it with ${READ_TOOL}, version "original". A screen, a document or a diagram in it is rebuilt as HTML. A photo or an illustration stays the picture it is: copy its file into v1. The board is as wide as the image, with nothing around it.`
          : original.kind === 'pdf'
            ? `Its Original is a PDF. Read it with ${READ_TOOL}, version "original". Build v1 as a canvas with one board per page of the PDF, in order, titled "Page 1", "Page 2" and so on. Each board is the size of its page at 96 pixels an inch (816 by 1056 for Letter, 794 by 1123 for A4), with nothing around the page. A PDF of one page, or of more than ${MAX_CANVAS_BOARDS}, is one index.html that wide, its pages one under another.`
            : (about.originalBoards ?? 0) > 1
              ? `Its Original is a canvas${original.url ? ` saved from ${original.url}` : ''}: canvas.json lists its ${about.originalBoards} boards in order, each an HTML file of its own. Read it with ${READ_TOOL}, version "original", and build v1 as a canvas with the same boards.`
              : original.kind === 'web' || original.kind === 'claude'
                ? `Its Original is a saved web page${original.url ? ` (${original.url})` : ''}. Read it with ${READ_TOOL}, version "original".`
                : `Its Original is the file ${original.file ?? ''} (${original.kind}). Read it with ${READ_TOOL}, version "original".`;
  const lines = [
    tag,
    ...briefLines(about),
    `Build v1 of the local artifact "${artifact.name}" from its Original. ${source}`,
    'Match it first: the same sections in the same order, the same sizes, text and colors, and any option codes it has, such as 2A or 6B, as they are. v1 is the Original rebuilt as HTML, not a redesign.',
    ...(original && PICTURE_ORIGINALS.has(original.kind)
      ? []
      : ['Keep every picture in it as the picture it is: copy its file or its data: address into v1. Redraw one as HTML only when a note asks for a change to what it shows.']),
    `A page is one index.html. Several screens are a canvas: canvas.json plus one HTML file per board. Save it with ${SAVE_TOOL}, taskId "${artifact.taskId}" and artifactId "${artifact.id}", which makes it v1. Save as you go: the owner watches each save arrive, and every save this turn replaces v1, so the build stays one version. ${STAYS_LOCAL}`,
    ...aboutLines(about),
    ...guideRuleLines(notes, place, about.noteIds),
  ];
  if (notes.length > 0) {
    lines.push(marked.length === 0
      ? `Once it matches, make the changes in the text ${place} too.`
      : `Once it matches, make ${unmarked.length > 0 ? `the changes in the text ${place} and these` : 'these changes'} too:`);
    if (capturePath) lines.push(marked.length > 0 ? `The Original with each note's numbered mark: @${capturePath}` : `The Original as the owner saw it: @${capturePath}`);
    lines.push(...imageLines(images));
    if (marked.length > 0) lines.push(...noteLines(marked));
  } else if (images.length > 0) {
    lines.push(`Once it matches, make what the owner's ${images.length === 1 ? 'image shows' : 'images show'} too.`, ...imageLines(images));
  }
  lines.push('</artifact>');
  return withOwnersWords(lines, split);
}
