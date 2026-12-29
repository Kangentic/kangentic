/**
 * The local artifact tools (#1370): an agent saves a page or a canvas into the
 * project, or the app's own page as an Original, lists a task's artifacts, and
 * reads one version's files. With an artifactId, the app's page is instead
 * written into the task's drawing folder as one more board, and no artifact is
 * made or changed (`captureBoardInto`, #1448). Nothing here
 * publishes anywhere: the files stay in the project, and on the host for a
 * remote project.
 *
 * Paths an agent passes and paths a tool answers with are where the agent works
 * ([[mcp-tool-host-values]]): the host's for a remote project.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import {
  CANVAS_MANIFEST_FILE, MAX_BOARD_TITLE_LENGTH, MAX_BOARD_WIDTH, MIN_BOARD_WIDTH, PAGE_ENTRY_FILE, boardLetter, isSafeRelativeFile, pickedOption,
  type CanvasBoard, type CanvasManifest,
} from '../../../shared/artifacts/canvas-manifest';
import { MAX_ARTIFACT_VERSION_BYTES, UNNAMED_ORIGINAL, cleanArtifactName, isLocalArtifactId, latestVersion } from '../../../shared/artifacts/local-artifacts';
import type { LocalArtifact, LocalArtifactVersion, Swimlane, Task } from '../../../shared/types';
import { TaskRepository } from '../../db/repositories/task-repository';
import { SwimlaneRepository } from '../../db/repositories/swimlane-repository';
import { HostTransferError, readHostBytes } from '../../remote/host-transfer';
import { agentPathsOf } from '../../remote/host-paths';
import { agentRunFolderFor, drawingFolderFor } from '../../artifacts/drawing-folder';
import { saveArtifactsOpen } from '../../artifacts/artifacts-view-state';
import type { OriginalInput } from '../../artifacts/local/artifact-originals';
import { readHostSource, readLocalSource } from '../../artifacts/local/artifact-source-files';
import { listedBoards } from '../../artifacts/local/canvas-manifest-file';
import { READABLE_COPY_FILE } from '../../artifacts/local/file-originals';
import { LocalArtifactRefusal, checkVersionFiles, type ArtifactFileInput, type LocalArtifactStore } from '../../artifacts/local/local-artifact-store';
import {
  FRAGMENT_NAME, chooseKitToCopy, copiedKitAnswer, copyKitInto, isAncestorOfHead, kitAnswer, kitStylesBytes, listKitRecords, originKitKey,
  withKitLock, withoutUnusedKit, writeDesignKit, type KitKey, type KitPick, type KitSource,
} from '../../artifacts/local/design-kit';
import { NO_SERVE_LINE, hasServeCommand, servedBuildFor, servedBuilds, type ServedBuild } from '../../design-serve/design-serve';
import type { ArtifactNotesRelayOutcome } from '../../artifacts/local/artifact-notes-relay';
import { MAX_KIT_FRAGMENTS } from '../../artifacts/local/page-serializer';
import { artifactStoreFor, designKitFsFor, hostUnavailableRefusal, localArtifactEvents, refreshLocalArtifactIndex, taskDrawingsFor, type ArtifactPlace } from '../../artifacts/local/local-artifact-service';
import { buildTurnOf, buildVersionFor, noteBuildSave } from '../../artifacts/local/artifact-builds';
import { artifactServerKey, runningArtifactServer } from '../../artifacts/local/artifact-server';
import { removeArtifactParts, servedViewerUrl, withOneOffViewerUrl, type ArtifactRemoval } from '../../artifacts/local/artifact-actions';
import { artifactPicture, draftPicture, motionStrip, type DrawnPicture, type LabeledFrame, PictureCaptureFailed, PictureSelectorMiss, type PictureTarget } from '../../artifacts/local/artifact-still';
import { MotionStepMiss, motionStepsOf, type MotionStep } from '../../artifacts/local/motion-steps';
import { imagePng } from '../../artifacts/local/image-png';
import { shownPicture } from '../../artifacts/local/shown-picture';
import { withCanvasSheet, writeTaskCanvasSheet } from '../../artifacts/local/canvas-sheet';
import { DESIGN_SEND_REFUSALS, artifactRoutingLine, notesRelayReply, readRoutingLine, routesDesigns } from '../../artifacts/design-roles';
import { RefusalError } from '../../../shared/error-reporting/refusal';
import { createChokepointReporter } from '../../analytics/handled-report';
import { resolveTask } from './task-resolver';
import { buildDesignSaveNote } from './task-edit-note';
import type { CommandContext, CommandResponse } from './types';

const artifactToolsReporter = createChokepointReporter('artifact_tools');

function isRefusal(error: unknown): error is LocalArtifactRefusal | HostTransferError {
  return error instanceof LocalArtifactRefusal || error instanceof HostTransferError;
}

/**
 * A tool's answer, and what it says about who draws a design (#1449). `savedDesign`: the call
 * saved a canvas or took an Original, the two shapes that are only ever designs. `own`: the
 * message carries its own line about it. Neither reaches the caller.
 */
interface ArtifactAnswer extends CommandResponse {
  routing?: 'savedDesign' | 'own';
}

/**
 * Run a tool's work, answering a refusal (a limit, a missing file, a host that is gone) as the
 * agent's error. Anything else is thrown. Where the task has a Design agent, an answer to any
 * other agent ends on the line that sends a design to it (`design-roles.ts`).
 */
export async function answering(context: CommandContext, work: () => Promise<ArtifactAnswer>): Promise<CommandResponse> {
  try {
    const { routing, ...response } = await work();
    if (!response.success || response.message === undefined || routing === 'own') return response;
    const savedDesign = routing === 'savedDesign';
    const line = artifactRoutingLine(context.designRole, savedDesign);
    if (line === null) return response;
    // Counted when a design run is measured: the task's agent drew what its Design agent draws.
    if (savedDesign) console.log(`[ARTIFACTS] design saved by the task's agent (session ${(context.callerSessionId ?? 'none').slice(0, 8)})`);
    return { ...response, message: `${response.message}\n${line}` };
  } catch (error) {
    if (isRefusal(error)) return { success: false, error: error.message };
    throw error;
  }
}

function placeOf(context: CommandContext): ArtifactPlace {
  return {
    // host-value-ok: the store maps a remote project to its host folder through agentPaths.
    projectPath: context.getProjectPath(),
    agentPaths: agentPathsOf(context),
    hostAccess: () => context.hostAccess?.() ?? null,
  };
}

export function storeOf(context: CommandContext): LocalArtifactStore {
  return artifactStoreFor(placeOf(context));
}

/**
 * The canvas sheet in the task's drawing folder (#1488), so any agent that draws, with a Design
 * agent or not, finds the framing the guide names. A failure costs the agent its framing, not its
 * call: a save or a picture adds the sheet to the files it reads anyway (`withCanvasSheet`).
 */
async function placeCanvasSheet(context: CommandContext, task: Task): Promise<void> {
  try {
    await writeTaskCanvasSheet(placeOf(context), task);
  } catch (error) {
    // report-warning: the save, Original or kit the call is for still goes ahead, and nothing shows the owner a failure
    artifactToolsReporter.report(error, { tags: { stage: 'canvas_sheet' }, level: 'warning' });
  }
}

/**
 * The version a call names: a number the artifact holds, "original" when it has one, or the
 * newest (the Original before any version) when it names none.
 */
function versionOf(artifact: LocalArtifact, asked: unknown): { version: number | 'original' } | { error: string } {
  if (asked === 'original') {
    return artifact.original ? { version: 'original' } : { error: `"${artifact.name}" has no Original.` };
  }
  if (typeof asked === 'number') {
    return artifact.versions.some((entry) => entry.number === asked)
      ? { version: asked }
      : { error: `"${artifact.name}" has no v${asked}. It has ${versionLine(artifact)}.` };
  }
  // A phone's call is not checked by the MCP schema, so a version given as text lands here.
  if (asked !== undefined && asked !== null) return { error: 'Pass version as a version number, or "original". Omit it for the latest version.' };
  const latest = latestVersion(artifact);
  if (latest === null && !artifact.original) return { error: `"${artifact.name}" has nothing saved yet.` };
  return { version: latest ?? 'original' };
}

function versionLabel(version: number | 'original'): string {
  return version === 'original' ? 'the Original' : `v${version}`;
}

/** The task a call names, else the caller's own. */
export function taskOf(params: Record<string, unknown>, context: CommandContext): { task: Task; tasks: TaskRepository } | CommandResponse {
  const tasks = new TaskRepository(context.getProjectDb());
  const named = typeof params.taskId === 'string' && params.taskId.trim() !== '' ? params.taskId.trim() : null;
  const reference = named ?? context.callerTaskId ?? null;
  if (!reference) {
    return { success: false, error: 'This session belongs to no task. Pass taskId (a task id or #number) to say whose artifact this is.' };
  }
  const task = resolveTask(tasks, reference);
  if (!task) return { success: false, error: `No task ${reference} on this board. kangentic_find_task finds one by title.` };
  return { task, tasks };
}

/** The column a task sits in, as main has it. The renderer's copy of the board can be behind. */
function laneOf(context: CommandContext, task: Task): Swimlane | null {
  return new SwimlaneRepository(context.getProjectDb()).getById(task.swimlane_id) ?? null;
}

function versionLine(artifact: LocalArtifact): string {
  const versions = artifact.versions.map((version) => `v${version.number} (${version.bytes} bytes, ${version.savedAt})`).join(', ');
  return versions === '' ? 'no versions yet' : versions;
}

/** How long a note runs in a list before it is cut. A read prints it whole. */
const LISTED_NOTE_CHARS = 80;

const RELAYED_MARK = ' (from the task\'s agent)';

/** The notes a version took, each with its sender's mark when the task's agent relayed it. */
function versionNotes(version: LocalArtifactVersion): Array<{ text: string; relayed: boolean }> {
  return (version.prompt ?? []).map((text, index) => ({ text: text.trim(), relayed: version.promptFrom?.[index] === 'task_agent' }));
}

/** A note cut to the list's length, on a word where one is near. */
function cutNote(text: string): string {
  const flat = text.replace(/\s+/g, ' ');
  if (flat.length <= LISTED_NOTE_CHARS) return flat;
  const cut = flat.slice(0, LISTED_NOTE_CHARS);
  const space = cut.lastIndexOf(' ');
  return `${(space > LISTED_NOTE_CHARS / 2 ? cut.slice(0, space) : cut).trimEnd()}...`;
}

/** The versions as a list prints them: each with the owner's notes behind it, cut short. */
function listedVersionLine(artifact: LocalArtifact): string {
  if (artifact.versions.length === 0) return 'no versions yet';
  return artifact.versions.map((version) => {
    const notes = versionNotes(version).map((note) => `"${cutNote(note.text)}"${note.relayed ? RELAYED_MARK : ''}`);
    const noted = notes.length === 0 ? '' : `, notes ${notes.join(', ')}`;
    return `v${version.number} (${version.bytes} bytes, ${version.savedAt}${noted})`;
  }).join(', ');
}

/** The notes a read prints whole, under the version they made. Empty when it took none. */
function readNoteLines(version: LocalArtifactVersion | undefined): string[] {
  const notes = version ? versionNotes(version) : [];
  if (!version || notes.length === 0) return [];
  return [
    `The owner's notes behind v${version.number}:`,
    ...notes.map((note, index) => `${index + 1}. ${note.text}${note.relayed ? RELAYED_MARK : ''}`),
  ];
}

/** The folder a version's files are in, as the agent names it. */
function folderForAgent(store: LocalArtifactStore, context: CommandContext, taskId: string, artifactId: string, version: number | 'original'): string {
  const folder = store.contentFolder(taskId, artifactId, version);
  // A host store already holds host paths; a local one is this computer's, the agent's own.
  return store.location === 'host' ? folder : agentPathsOf(context).toAgent(folder);
}

/** The files at a path where the agent runs: its host for a remote project, else this computer. */
async function filesAtAgentPath(context: CommandContext, sourcePath: string): Promise<ArtifactFileInput[]> {
  if (!agentPathsOf(context).hostId) return readLocalSource(sourcePath);
  // storeOf already refused a host that is gone; this only narrows the type, in the same words.
  const access = context.hostAccess?.() ?? null;
  if (!access) throw hostUnavailableRefusal();
  return readHostSource(access, sourcePath);
}

/**
 * Rewrite the task's index and tell every open view. The files are saved from
 * here on, so a failed index write must not tell the agent the save failed, or it
 * saves again and makes a second one. The next list rewrites the index from disk.
 */
async function announceSave(store: LocalArtifactStore, context: CommandContext, tasks: TaskRepository, taskId: string, saved: { artifactId: string; version: number | null; created: boolean }): Promise<void> {
  const { artifactId, version } = saved;
  let opens = false;
  try {
    const { artifacts } = await refreshLocalArtifactIndex(store, tasks, taskId);
    // The task's first artifact, made by an agent: its window opens on it. A To Do task's
    // window opens on its edit form, so nothing opens the view for it, now or later.
    const saving = tasks.getById(taskId);
    const inTodo = saving !== undefined && laneOf(context, saving)?.role === 'todo';
    opens = saved.created && artifacts.length === 1 && !inTodo;
    if (opens) saveArtifactsOpen(tasks, taskId, artifactId);
    const updated = tasks.getById(taskId);
    if (updated) context.onTaskPrLinkChanged?.(updated);
  } catch (error) {
    artifactToolsReporter.report(error, { tags: { stage: 'index_after_save' } });
  }
  localArtifactEvents.emit('changed', { projectId: context.projectId, taskId, artifactId, version, ...(opens ? { opens: true as const } : {}) });
}

/**
 * The longest name a card takes. A name is the short title a person finds the artifact by,
 * as claude.ai keeps a title apart from the page's heading, never the heading itself.
 */
export const MAX_CARD_NAME_LENGTH = 40;

const CARD_NAME_WORDS = 'two to four words a person finds it by on the card, like "Card links review"';

/** Why `name` is too long for a card, or null when it fits. */
function longCardNameRefusal(name: string | null): string | null {
  if (name === null || name.length <= MAX_CARD_NAME_LENGTH) return null;
  return `"${name}" is too long for the card. Name it in ${CARD_NAME_WORDS}, ${MAX_CARD_NAME_LENGTH} characters at most. The page keeps its own heading.`;
}

/**
 * A new version the Design agent saved after the task left the column v1 was drawn in, as a
 * sign-off moves it on (#1495): the task's agent already planned from the version it read, so it
 * hears about this one, with the owner's notes behind it. Nothing for a replace, a first version,
 * another caller, or a v1 saved before columns were recorded. A failure is reported, never thrown
 * into the save, which already happened.
 */
function noteSaveAfterLaneMoved(
  context: CommandContext,
  tasks: TaskRepository,
  taskId: string,
  saved: Awaited<ReturnType<LocalArtifactStore['saveVersion']>>,
): void {
  if (context.designRole !== 'drawer' || saved.created || saved.replaced) return;
  try {
    const drawnIn = saved.artifact.versions.find((version) => version.number === 1)?.savedInLane;
    if (!drawnIn) return;
    const current = tasks.getById(taskId);
    if (!current || current.swimlane_id === drawnIn || !context.notifyTaskAgentOfEdit) return;
    const version = saved.artifact.versions.find((entry) => entry.number === saved.version);
    const note = buildDesignSaveNote({
      version: saved.version,
      artifactName: saved.artifact.name,
      column: laneOf(context, current)?.name ?? 'another column',
      ownerNotes: version?.prompt ?? [],
    });
    context.notifyTaskAgentOfEdit(current, note);
  } catch (error) {
    artifactToolsReporter.report(error, { tags: { stage: 'save_after_lane_moved' } });
  }
}

export async function handleArtifactSave(params: Record<string, unknown>, context: CommandContext): Promise<CommandResponse> {
  const sourcePath = typeof params.path === 'string' ? params.path.trim() : '';
  if (sourcePath === '') return { success: false, error: 'Pass path: an .html file or any other single file, or a folder holding a canvas.json or an index.html.' };
  const artifactId = typeof params.artifactId === 'string' && params.artifactId.trim() !== '' ? params.artifactId.trim() : undefined;
  if (artifactId !== undefined && !isLocalArtifactId(artifactId)) {
    return { success: false, error: `"${artifactId}" is not an artifact id. kangentic_artifact_list names each artifact's id; omit artifactId to make a new artifact.` };
  }
  const name = typeof params.name === 'string' ? params.name : undefined;
  if (artifactId === undefined && (name === undefined || name.trim() === '')) {
    return { success: false, error: `A new artifact needs a name: ${CARD_NAME_WORDS}.` };
  }
  const tooLong = name === undefined ? null : longCardNameRefusal(cleanArtifactName(name));
  if (tooLong) return { success: false, error: tooLong };

  const resolved = taskOf(params, context);
  if ('success' in resolved) return resolved;
  const { task, tasks } = resolved;

  return answering(context, async () => {
    const store = storeOf(context);
    const paths = agentPathsOf(context);
    // A board that links the canvas sheet keeps it, from whatever folder it is saved (#1488).
    const files = withoutUnusedKit(withCanvasSheet(await filesAtAgentPath(context, sourcePath)));
    // One build is one version (#1370 [47]): a save in the turn that already saved
    // this artifact replaces that turn's version.
    const turn = buildTurnOf(context.callerSessionId, (sessionId) => context.getSessionTurnStartedAt?.(sessionId) ?? null);
    // Read once the save has its turn: notes that reach the agent during the copy close the build.
    const replaceVersion = artifactId ? () => buildVersionFor(context.projectId, task.id, artifactId, turn) : undefined;
    const saved = await store.saveVersion({ taskId: task.id, artifactId, name, files, replaceVersion, savedInLane: task.swimlane_id });
    noteBuildSave(context.projectId, task.id, saved.artifact.id, turn, saved.version);
    if (saved.replaced) runningArtifactServer()?.forgetVersion(artifactServerKey(context.projectId, task.id, saved.artifact.id), saved.version);
    await announceSave(store, context, tasks, task.id, { artifactId: saved.artifact.id, version: saved.version, created: saved.created });
    noteSaveAfterLaneMoved(context, tasks, task.id, saved);
    const what = saved.artifact.kind === 'canvas' ? 'canvas' : 'page';
    const lead = saved.created
      ? `Saved "${saved.artifact.name}" as a new ${what}, v1 (artifact ${saved.artifact.id}).`
      : saved.replaced
        ? `Saved over v${saved.version} of "${saved.artifact.name}" (artifact ${saved.artifact.id}), the version this turn is building.`
        : `Saved v${saved.version} of "${saved.artifact.name}" (artifact ${saved.artifact.id}).`;
    const same = !saved.unchanged
      ? ''
      : saved.replaced
        ? ' Every file is the same as the save it replaced, so nothing changed. If you meant to change something, check that your files were written, then save again.'
        : ` Every file is the same as the version before it, so v${saved.version} changes nothing. If you meant to change something, check that your files were written, then save again.`;
    const next = turn
      ? `Until your turn ends, or the owner's notes reach you, each save with artifactId ${saved.artifact.id} replaces v${saved.version}; the first save after that makes a new version.`
      : `Pass artifactId ${saved.artifact.id} to save the next version.`;
    return {
      success: true,
      message: `${lead}${same} It is in the project, in the task's Artifacts view, and was not published anywhere. ${next}`,
      data: {
        artifactId: saved.artifact.id,
        version: saved.version,
        folder: folderForAgent(store, context, task.id, saved.artifact.id, saved.version),
        location: paths.location,
      },
      routing: saved.artifact.kind === 'canvas' ? 'savedDesign' : undefined,
    };
  });
}

const SCREENSHOT_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

/** The longest file name a captured board gets, before its `.html`. */
const MAX_BOARD_FILE_STEM = 60;

/** A board file's name from its title: lowercase words joined by dashes. A title with no Latin letter or digit is `screen`. */
function boardFileName(title: string): string {
  const stem = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, MAX_BOARD_FILE_STEM).replace(/-+$/, '');
  return `${stem === '' ? 'screen' : stem}.html`;
}

/** The captured page and the width it was read at, from a pane capture's files. */
function capturedPageOf(captured: OriginalInput): { bytes: Buffer; width: number } {
  const page = captured.files.find((file) => file.path === PAGE_ENTRY_FILE);
  const manifestFile = captured.files.find((file) => file.path === CANVAS_MANIFEST_FILE);
  const width = listedBoards(manifestFile && 'bytes' in manifestFile ? manifestFile.bytes : null)[0]?.width;
  if (!page || !('bytes' in page) || width === undefined) throw new Error('A pane capture came without its page or its width.');
  return { bytes: page.bytes, width };
}

/**
 * The page in the agent's own browser as one more board of an artifact it already has (#1448):
 * written into the task's drawing folder, where the agent keeps the canvas it saves from. Nothing
 * is saved and no artifact is made, so no view hears of it.
 */
async function captureBoardInto(
  params: Record<string, unknown>,
  context: CommandContext,
  task: Task,
  captured: OriginalInput,
): Promise<ArtifactAnswer> {
  const named = await namedArtifact(params, storeOf(context), task);
  if ('success' in named) return named;
  const { artifact } = named;
  const paths = agentPathsOf(context);
  const given = typeof params.name === 'string' ? cleanArtifactName(params.name) : null;
  const title = (given ?? captured.name).slice(0, MAX_BOARD_TITLE_LENGTH);
  const fileName = boardFileName(title);
  const page = capturedPageOf(captured);
  // taskDrawingsFor maps the folder to the host's through agentPaths.
  const { drawings, folder } = taskDrawingsFor(placeOf(context), task);
  const taken = (await drawings.listDir(folder))?.some((entry) => entry.name.toLowerCase() === fileName) ?? false;
  if (taken) {
    return { success: false, error: `The drawing folder already has ${fileName}. Pass name: a different short title for this screen.` };
  }
  const filePath = drawings.join(folder, fileName);
  await drawings.writeFile(filePath, page.bytes);
  // A host fs already names host paths; a local one is this computer's, the agent's own.
  const forAgent = (target: string): string => (drawings.location === 'host' ? target : paths.toAgent(target));
  const board = { file: fileName, title, width: page.width };
  return {
    success: true,
    message: [
      `Saved the page in your browser as ${forAgent(filePath)}. No artifact was made and nothing was saved to "${artifact.name}" yet.`,
      `Add this board to the ${CANVAS_MANIFEST_FILE} in ${forAgent(folder)}: ${JSON.stringify(board)}`,
      `Change the copy as the design needs, then save the folder with kangentic_artifact_save and artifactId ${artifact.id}.`,
    ].join('\n'),
    data: { artifactId: artifact.id, file: forAgent(filePath), drawingFolder: forAgent(folder), board, location: paths.location },
    routing: 'savedDesign',
  };
}

/**
 * An agent's own capture of the app. With no artifactId it is a new artifact's Original: its
 * browser's page, or a screenshot it took. With one, that page joins that artifact's drawing.
 */
export async function handleArtifactOriginal(params: Record<string, unknown>, context: CommandContext): Promise<CommandResponse> {
  const sourcePath = typeof params.path === 'string' ? params.path.trim() : '';
  // A host path is POSIX and a local one this computer's; win32 parses both.
  const { ext, name: baseName } = path.win32.parse(sourcePath);
  const captured = context.capturedOriginal;
  const intoArtifact = typeof params.artifactId === 'string' && params.artifactId.trim() !== '';
  if (intoArtifact && sourcePath !== '') {
    return { success: false, error: 'artifactId adds the page in your browser to that artifact\'s drawing, so it takes no path. A screenshot you already have is a file: copy it into the drawing folder yourself.' };
  }
  if (sourcePath === '' && !captured) return { success: false, error: 'Open the app\'s page in your browser first (kangentic_browser_open_pane), or pass path to a screenshot of the app.' };
  if (sourcePath !== '' && !SCREENSHOT_EXTENSIONS.has(ext.toLowerCase())) {
    return { success: false, error: 'path must be a screenshot of the app: a .png, .jpg, .webp or .gif file. kangentic_artifact_save saves any other file.' };
  }
  const resolved = taskOf(params, context);
  if ('success' in resolved) return resolved;
  const { task, tasks } = resolved;

  return answering(context, async () => {
    if (intoArtifact) {
      const answer = await captureBoardInto(params, context, task, captured!);
      // Only beside a capture that landed: a refused one writes nothing in the drawing folder.
      if (answer.success) await placeCanvasSheet(context, task);
      return answer;
    }
    const store = storeOf(context);
    const paths = agentPathsOf(context);
    const source: OriginalInput = sourcePath !== ''
      ? { name: cleanArtifactName(baseName) ?? UNNAMED_ORIGINAL, kind: 'image', captured: true, files: await filesAtAgentPath(context, sourcePath) }
      : captured!;
    const given = typeof params.name === 'string' ? cleanArtifactName(params.name) : null;
    const name = given ?? source.name;
    // A page's own title is often its long heading, so with no name given it is refused the same way.
    const tooLong = longCardNameRefusal(name);
    if (tooLong) return { success: false, error: given ? tooLong : `${tooLong} Pass name.` };
    const artifact = await store.saveOriginal({ ...source, taskId: task.id, name });
    await announceSave(store, context, tasks, task.id, { artifactId: artifact.id, version: null, created: true });
    await placeCanvasSheet(context, task);
    const folder = folderForAgent(store, context, task.id, artifact.id, 'original');
    const drawingFolder = paths.toAgent(drawingFolderFor(task, context.getProjectPath()));
    return {
      success: true,
      message: [
        `Saved the Original of "${artifact.name}" (artifact ${artifact.id}). It is in the project, in the task's Artifacts view, and was not published anywhere. Its files are in ${folder}`,
        `Copy them to ${drawingFolder}, change the copy, and save it with kangentic_artifact_save and artifactId ${artifact.id}. The Original itself never changes.`,
      ].join('\n'),
      data: { artifactId: artifact.id, folder, drawingFolder, location: paths.location },
      routing: 'savedDesign',
    };
  });
}

/**
 * The page in the agent's own browser, captured into the project's design kit and copied into the
 * task's drawing folder (#1488). The answer is an index of the files, never their contents.
 */
export async function handleArtifactKit(params: Record<string, unknown>, context: CommandContext): Promise<CommandResponse> {
  const captured = context.capturedKit;
  const resolved = taskOf(params, context);
  if ('success' in resolved) return resolved;
  const { task } = resolved;
  const picks = Array.isArray(params.picks) ? params.picks.filter((pick): pick is KitPick => (
    typeof pick === 'object' && pick !== null && typeof (pick as KitPick).name === 'string' && typeof (pick as KitPick).selector === 'string'
  )) : [];
  // The registration checks these too, with the agent's own words; a name here becomes a file name.
  if (picks.length > MAX_KIT_FRAGMENTS) return { success: false, error: `Name at most ${MAX_KIT_FRAGMENTS} fragments in one capture.` };
  const badName = picks.find((pick) => !FRAGMENT_NAME.test(pick.name));
  if (badName) return { success: false, error: `"${badName.name}" is not a fragment name. Use lowercase letters, digits and dashes, like "task-card".` };

  return answering(context, async () => {
    const place = placeOf(context);
    const kitFs = designKitFsFor(place);
    const paths = agentPathsOf(context);
    // A build that failed to start may never have read its worktree, so it keys nothing. Every
    // other build has read it: only a failed one carries an empty key.
    const servedNow = servedBuildFor(task.id);
    const served = servedNow && servedNow.state !== 'failed' ? servedNow : null;
    // A host fs already names host paths; a local one is this computer's, the agent's own.
    const agentFolder = (drawings: { location: string }, folder: string): string => (drawings.location === 'host' ? folder : paths.toAgent(folder));
    if (!captured || !captured.ok) {
      if (served?.state === 'starting') {
        return { success: false, error: `Kangentic is still starting this task's serve command at ${served.url}. Call kangentic_artifact_kit again in a moment: it opens the page in your browser once the build serves it.` };
      }
      // host-value-ok: the checkout is read through gitAt, which runs a remote project's git on its host.
      const checkout = agentRunFolderFor(task, context.getProjectPath());
      const copied = await withKitLock(kitFs, async () => {
        const choice = await chooseKitToCopy(await listKitRecords(kitFs), served?.buildKey ?? null, (commit) => isAncestorOfHead(checkout, commit));
        if (!choice) return null;
        const taskDrawings = taskDrawingsFor(place, task);
        await copyKitInto(kitFs, choice.record.key, taskDrawings.drawings, taskDrawings.folder);
        return { choice, stylesBytes: await kitStylesBytes(kitFs, choice.record.key), ...taskDrawings };
      });
      if (!copied) {
        // host-value-ok: only asks whether the project's board config names a serve command.
        const noServe = !hasServeCommand(context.getProjectPath());
        // The same words the brief carries, and why no page was read when the pane said so.
        const error = noServe
          ? `${NO_SERVE_LINE}${captured?.detail ? ` ${captured.detail}` : ''}`
          : (captured?.detail ?? 'Open the app\'s page in your browser first (kangentic_browser_open_pane).');
        return { success: false, error };
      }
      await writeTaskCanvasSheet(place, task);
      const drawingFolder = agentFolder(copied.drawings, copied.folder);
      return {
        success: true,
        message: copiedKitAnswer(copied.choice, drawingFolder, copied.stylesBytes),
        data: { drawingFolder, captured: false, kit: copied.choice.record.key, onBranch: copied.choice.onBranch, location: paths.location },
      };
    }
    const { key, source } = kitKeyFor(captured.url, task.id, served);
    const [{ result, drawings, folder }] = await Promise.all([
      withKitLock(kitFs, async () => {
        const written = await writeDesignKit(kitFs, { url: captured.url, kit: captured.kit, picks }, key);
        const taskDrawings = taskDrawingsFor(place, task);
        await copyKitInto(kitFs, key.key, taskDrawings.drawings, taskDrawings.folder);
        return { result: written, ...taskDrawings };
      }),
      writeTaskCanvasSheet(place, task),
    ]);
    const drawingFolder = agentFolder(drawings, folder);
    return {
      success: true,
      message: kitAnswer(result, drawingFolder, source),
      data: { drawingFolder, url: captured.url, captured: true, kit: key.key, location: paths.location },
    };
  });
}

const originOf = (url: string): string | null => (URL.canParse(url) ? new URL(url).origin : null);

/**
 * Where a capture is filed: under the build Kangentic serves for this task when the page is
 * that server's, under another task's served build when it is that one's, else under its origin.
 */
function kitKeyFor(url: string, taskId: string, served: ServedBuild | null): { key: KitKey; source: KitSource } {
  const origin = originOf(url);
  const buildKey = (build: ServedBuild): KitKey => ({ key: build.buildKey, build: { commit: build.commit, dirty: build.dirty } });
  if (served && origin !== null && originOf(served.url) === origin) {
    return { key: buildKey(served), source: { kind: 'served', startedAt: served.startedAt } };
  }
  const other = origin === null ? undefined : servedBuilds().find((build) => build.taskId !== taskId && originOf(build.url) === origin);
  if (other) return { key: buildKey(other), source: { kind: 'other-task' } };
  return { key: { key: originKitKey(url), build: null }, source: { kind: 'origin' } };
}

/**
 * Why kangentic_move_task_to_project must refuse a task for its local artifacts,
 * or null. The artifacts live in this project's folder under the task's id, and
 * the move makes a new task. Read from the disk, not the task row's index, which
 * can lag a refresh that failed after a save. A host that cannot be reached
 * refuses the move, since it cannot say the folder is empty.
 */
export async function localArtifactsMoveRefusal(taskReference: string, context: CommandContext): Promise<string | null> {
  const task = resolveTask(new TaskRepository(context.getProjectDb()), taskReference);
  // The move's own handler answers a task it cannot find.
  if (!task) return null;
  try {
    const artifacts = await storeOf(context).list(task.id);
    if (artifacts.length === 0) return null;
  } catch (error) {
    if (isRefusal(error)) {
      return `Task #${task.display_id}'s local artifacts could not be checked, so it was not moved: ${error.message}`;
    }
    throw error;
  }
  return `Task #${task.display_id} has local artifacts, which cannot move to another project. Keep the task here, or ask the owner to delete its artifacts first.`;
}

/** What an Original is to an agent: a canvas when it lists several boards, a page when it is a saved web page, else its own kind. */
async function originalKind(store: LocalArtifactStore, artifact: LocalArtifact): Promise<string> {
  if (!artifact.original) return artifact.kind;
  if (artifact.original.kind !== 'web' && artifact.original.kind !== 'claude') return artifact.original.kind;
  const boards = listedBoards(await store.readFile(artifact.taskId, artifact.id, 'original', CANVAS_MANIFEST_FILE));
  return boards.length > 1 ? 'canvas' : 'page';
}

/** An artifact's kind as a list names it. The record says `page` until a version is saved, whatever the Original is. */
async function shownKind(store: LocalArtifactStore, artifact: LocalArtifact): Promise<string> {
  return artifact.versions.length > 0 ? artifact.kind : originalKind(store, artifact);
}

export async function handleArtifactList(params: Record<string, unknown>, context: CommandContext): Promise<CommandResponse> {
  const resolved = taskOf(params, context);
  if ('success' in resolved) return resolved;
  const { task } = resolved;
  return answering(context, async () => {
    const store = storeOf(context);
    const artifacts = await store.list(task.id);
    if (artifacts.length === 0) {
      return { success: true, message: `Task #${task.display_id} has no local artifacts. kangentic_artifact_save saves one.`, data: { artifacts: [] } };
    }
    const kinds = await Promise.all(artifacts.map((artifact) => shownKind(store, artifact)));
    const lines = artifacts.map((artifact, index) => {
      const original = artifact.original ? ` Original: ${artifact.original.kind}${artifact.original.url ? ` from ${artifact.original.url}` : ''}.` : '';
      return `- ${artifact.id}: "${artifact.name}" (${kinds[index]}), ${listedVersionLine(artifact)}.${original}`;
    });
    return {
      success: true,
      message: [`Task #${task.display_id} has ${artifacts.length} local ${artifacts.length === 1 ? 'artifact' : 'artifacts'}:`, ...lines].join('\n'),
      data: {
        artifacts: artifacts.map((artifact, index) => ({ id: artifact.id, name: artifact.name, kind: kinds[index], latestVersion: latestVersion(artifact), versions: artifact.versions })),
        location: store.location,
      },
    };
  });
}

export async function handleArtifactRead(params: Record<string, unknown>, context: CommandContext): Promise<CommandResponse> {
  const resolved = taskOf(params, context);
  if ('success' in resolved) return resolved;
  const { task } = resolved;
  return answering(context, async () => {
    const store = storeOf(context);
    const named = await namedArtifact(params, store, task);
    if ('success' in named) return named;
    const { artifact } = named;

    const picked = versionOf(artifact, params.version);
    if ('error' in picked) return { success: false, error: picked.error };
    const { version } = picked;

    const folder = folderForAgent(store, context, task.id, artifact.id, version);
    const label = versionLabel(version);
    const kind = version === 'original' ? await originalKind(store, artifact) : artifact.kind;
    const lines = [`"${artifact.name}" (${kind}), ${label}. Its files are in ${folder}`];
    if (version === 'original' && artifact.original) {
      lines.push(`The Original is ${artifact.original.kind}${artifact.original.url ? ` from ${artifact.original.url}` : ''}${artifact.original.file ? `, file ${artifact.original.file}` : ''}.`);
      if (artifact.original.readable) lines.push(`You cannot read that file as it is. Read ${artifact.original.readable} beside it, a readable copy of it.`);
      // A claude.ai canvas link is saved with a file per board. Any other Original is one page.
      const boards = listedBoards(await store.readFile(task.id, artifact.id, version, CANVAS_MANIFEST_FILE));
      if (boards.length > 1) lines.push(...boardLines(boards));
    } else if (artifact.kind === 'canvas') {
      const boards = listedBoards(await store.readFile(task.id, artifact.id, version, CANVAS_MANIFEST_FILE));
      if (boards.length > 0) lines.push(...boardLines(boards));
    } else {
      lines.push(`The page is ${PAGE_ENTRY_FILE}.`);
      // A version saved from an Office file keeps the same readable copy beside it.
      if (await store.readFile(task.id, artifact.id, version, READABLE_COPY_FILE)) {
        lines.push(`${READABLE_COPY_FILE} beside it is a readable copy of a file you cannot read as it is.`);
      }
    }
    if (version !== 'original') lines.push(...readNoteLines(artifact.versions.find((entry) => entry.number === version)));
    // Where the task has a Design agent, a change to what was read is its work, not the reader's.
    const readRouting = readRoutingLine(context.designRole);
    lines.push(readRouting
      ?? 'Copy the folder somewhere of your own to change it, then save the result with kangentic_artifact_save and this artifactId. A saved version never changes.');
    return {
      success: true,
      message: lines.join('\n'),
      data: { artifactId: artifact.id, version, folder, location: agentPathsOf(context).location },
      routing: readRouting !== null ? 'own' : undefined,
    };
  });
}

/** The longest relay the tool takes, the Artifacts view's own cap on one note. */
const MAX_RELAYED_NOTES_CHARS = 4_000;

/**
 * kangentic_artifact_notes (#1495): the task's own agent relays the owner's pick or notes on one
 * saved version to its Design agent, through the Artifacts view's Send. Who may relay is decided
 * here, in the order the design send decides it (`steering-tools.ts`); whether the Design agent
 * can take it, by the relay itself (`artifact-notes-relay.ts`).
 */
export async function handleArtifactNotes(params: Record<string, unknown>, context: CommandContext): Promise<CommandResponse> {
  const role = context.designRole;
  if (role === 'drawer') return { success: false, error: DESIGN_SEND_REFUSALS.fromDesignAgent };
  if (role !== 'task_agent' && role !== 'outside') return { success: false, error: DESIGN_SEND_REFUSALS.noneSet };
  const notes = typeof params.notes === 'string' ? params.notes.trim() : '';
  if (notes === '') return { success: false, error: 'Pass notes: the owner\'s words about the version, as they wrote them.' };
  if (notes.length > MAX_RELAYED_NOTES_CHARS) return { success: false, error: `The notes are ${notes.length} characters; a relay holds at most ${MAX_RELAYED_NOTES_CHARS}. Send the rest in a second call.` };
  const forEvaluation = params.forEvaluation === true;
  const named = typeof params.taskId === 'string' && params.taskId.trim() !== '';
  if (role === 'outside' && !named) return { success: false, error: DESIGN_SEND_REFUSALS.noTask };

  const resolved = taskOf(params, context);
  if ('success' in resolved) return resolved;
  const { task } = resolved;
  const notOwnTask = role === 'outside' || task.id !== context.callerTaskId;
  if (notOwnTask && !forEvaluation) return { success: false, error: DESIGN_SEND_REFUSALS.notYourTask(task.display_id) };
  // Counted when a design run is measured, as the design send's evaluation path is.
  if (notOwnTask) console.log(`[DESIGN-AGENT] outside notes relay for evaluation (task #${task.display_id}, session ${(context.callerSessionId ?? 'none').slice(0, 8)})`);

  return answering(context, async () => {
    const found = await namedArtifact(params, storeOf(context), task);
    if ('success' in found) return found;
    const { artifact } = found;
    if (params.version !== undefined && params.version !== null && typeof params.version !== 'number') {
      return { success: false, error: 'Pass version as a version number. Omit it for the latest version.' };
    }
    const asked = typeof params.version === 'number' ? params.version : latestVersion(artifact);
    if (asked === null) return { success: false, error: `"${artifact.name}" has no saved version yet, so there is nothing to relay notes on.` };
    if (!artifact.versions.some((entry) => entry.number === asked)) {
      return { success: false, error: `"${artifact.name}" has no v${asked}. It has ${versionLine(artifact)}.` };
    }
    if (!context.relayArtifactNotes) return { success: false, error: 'This connection cannot reach a Design agent.' };
    let outcome: ArtifactNotesRelayOutcome;
    try {
      outcome = await context.relayArtifactNotes(task, { artifactId: artifact.id, version: asked, notes });
    } catch (error) {
      if (error instanceof RefusalError) return { success: false, error: error.message };
      throw error;
    }
    return {
      success: true,
      message: notesRelayReply(task.display_id, asked, artifact.name, outcome === 'starting'),
      data: { artifactId: artifact.id, version: asked, arrival: outcome },
      routing: 'own',
    };
  });
}

/** The artifact a call names on its task, or the response that says why there is none. */
async function namedArtifact(
  params: Record<string, unknown>,
  store: LocalArtifactStore,
  task: Task,
): Promise<{ artifact: LocalArtifact } | CommandResponse> {
  const artifactId = typeof params.artifactId === 'string' ? params.artifactId.trim() : '';
  if (!isLocalArtifactId(artifactId)) return { success: false, error: 'Pass artifactId. kangentic_artifact_list names each artifact\'s id.' };
  const artifact = await store.get(task.id, artifactId);
  if (!artifact) return { success: false, error: `Task #${task.display_id} has no artifact ${artifactId}. kangentic_artifact_list names its artifacts.` };
  return { artifact };
}

/** An option label's code, like the B of "B1 Copy the saved kit". */
const OPTION_CODE_LETTERS = /^([A-Z]+)\d/;

/**
 * The letter a board's options are coded by. The guide moves a settled board to the end of the
 * canvas and it keeps its letter, so a board's place does not give it: its options' labels do.
 * The place is the fallback for options whose labels carry no code.
 */
function decisionLetterOf(board: CanvasBoard, boardIndex: number): string {
  const coded = board.options?.[0]?.label.trim().match(OPTION_CODE_LETTERS);
  return coded ? coded[1] : boardLetter(boardIndex);
}

/** A decision board's state: settled with the owner's pick, or open with its options. Empty for a board with no options. */
function decisionState(board: CanvasBoard, boardIndex: number): string {
  if (!board.options || board.options.length === 0) return '';
  const letter = decisionLetterOf(board, boardIndex);
  const picked = pickedOption(board);
  if (picked) return `. Board ${letter}, settled: picked "${picked.option.label.trim()}"`;
  const options = board.options.map((option) => `"${option.label.trim()}"${option.recommended ? ' (recommended)' : ''}`);
  return `. Board ${letter}, open: ${options.join(', ')}`;
}

/** A canvas's boards as a read lists them, each decision board open or settled with its pick. */
function boardLines(boards: readonly CanvasBoard[]): string[] {
  return [
    `${CANVAS_MANIFEST_FILE} lists ${boards.length} boards:`,
    ...boards.map((board, index) => `- ${board.file}: "${board.title}", ${board.width}px wide${decisionState(board, index)}`),
  ];
}

/** A canvas's boards, in order. A page is one board with no title, and so is an Original with one. */
async function boardsOf(store: LocalArtifactStore, taskId: string, artifact: LocalArtifact, version: number | 'original'): Promise<Array<{ title: string }>> {
  if (version !== 'original' && artifact.kind !== 'canvas') return [{ title: '' }];
  const boards = listedBoards(await store.readFile(taskId, artifact.id, version, CANVAS_MANIFEST_FILE));
  if (boards.length === 0 || (version === 'original' && boards.length === 1)) return [{ title: '' }];
  return boards.map((board) => ({ title: board.title }));
}

/** A crop in a board's own pixels, the element a selector finds, nothing for the whole board, or the error to return. */
function pictureTargetOf(params: Record<string, unknown>): { target?: PictureTarget } | { error: string } {
  const selector = typeof params.selector === 'string' && params.selector.trim() !== '' ? params.selector.trim() : null;
  const crop = params.crop;
  if (selector !== null && crop !== undefined && crop !== null) return { error: 'Pass selector or crop, not both.' };
  if (selector !== null) return { target: { selector } };
  if (crop === undefined || crop === null) return {};
  const fields = typeof crop === 'object' ? crop as Record<string, unknown> : {};
  const values = [fields.x, fields.y, fields.width, fields.height];
  if (!values.every((value) => typeof value === 'number' && Number.isFinite(value))) return { error: 'crop needs x, y, width and height, in the board\'s own pixels.' };
  const [x, y, width, height] = values as number[];
  if (x < 0 || y < 0 || width <= 0 || height <= 0) return { error: 'crop must sit on the board: x and y at 0 or more, width and height above 0.' };
  return { target: { x, y, width, height } };
}

/** The width a file pictured as a board of its own is drawn at when nothing says its width. */
const LONE_BOARD_WIDTH = 1280;

/** Which board a picture is of: one by its place on the canvas, or one HTML file as a board of its own. */
type BoardPick = { board: number } | { file: string; width: number | null };

function boardPickOf(params: Record<string, unknown>): { pick: BoardPick } | { error: string } {
  const file = typeof params.file === 'string' && params.file.trim() !== '' ? params.file.trim() : null;
  const hasBoard = params.board !== undefined && params.board !== null;
  const hasWidth = params.width !== undefined && params.width !== null;
  if (file === null) {
    if (hasWidth) return { error: 'width goes with file. A canvas board is drawn at the width its canvas.json gives it.' };
    const board = params.board ?? 0;
    if (typeof board !== 'number' || !Number.isInteger(board) || board < 0) return { error: 'board is a board\'s place on the canvas, counted from 0. Omit it for the first.' };
    return { pick: { board } };
  }
  if (hasBoard) return { error: 'Pass board or file, not both.' };
  if (!isSafeRelativeFile(file) || !/\.html?$/i.test(file)) return { error: 'file is an .html file by its path inside the folder, like "frames/header.html".' };
  const width = params.width;
  if (hasWidth && (typeof width !== 'number' || !Number.isInteger(width) || width < MIN_BOARD_WIDTH || width > MAX_BOARD_WIDTH)) {
    return { error: `width is a whole number of pixels from ${MIN_BOARD_WIDTH} to ${MAX_BOARD_WIDTH}.` };
  }
  return { pick: { file, width: typeof width === 'number' ? width : null } };
}

/** A `canvas.json` whose one board is `file`, at the width asked for, else the one `listed` gives it. */
function loneBoardManifest(file: string, width: number | null, listed: readonly CanvasBoard[]): Buffer {
  const known = listed.find((board) => board.file === file);
  const title = (known?.title ?? file).slice(0, MAX_BOARD_TITLE_LENGTH);
  const manifest: CanvasManifest = { boards: [{ file, title, width: width ?? known?.width ?? LONE_BOARD_WIDTH }] };
  return Buffer.from(JSON.stringify(manifest), 'utf8');
}

/** One file of an unsaved folder: its bytes, or a file too large to hold read from where it is. */
async function draftFileBytes(context: CommandContext, file: ArtifactFileInput): Promise<Buffer | null> {
  if ('bytes' in file) return file.bytes;
  const { place, path: filePath, size } = file.copyFrom;
  // A picture needs it whole, in memory. Past a version's limit it is left out of the picture.
  if (size > MAX_ARTIFACT_VERSION_BYTES) return null;
  if (place === 'local') {
    try {
      return await fs.readFile(filePath);
    } catch { // report-ok: a file the agent removed since the folder was listed is left out of its own picture
      return null;
    }
  }
  const access = context.hostAccess?.() ?? null;
  if (!access) return null;
  const read = await readHostBytes(access, filePath, MAX_ARTIFACT_VERSION_BYTES);
  return read.kind === 'bytes' ? read.bytes : null;
}

/** What one picture call draws, and the words its reply uses. */
interface PictureSubject {
  /** What the picture is of: `"Pricing" v2`, or the path of what is not saved. */
  label: string;
  /** The board's place and title, or empty for a page. */
  where: string;
  draw: () => Promise<DrawnPicture | null>;
  /** Where the agent finds the board's HTML, for a selector that matched nothing. */
  selectorHint: string;
  /** Said after the picture's own line. */
  note: string;
}

/**
 * Draw the subject, write the picture through the caller's capture folder, and answer. An agent that
 * draws also sees it in the answer, which saves it a second step to open the file (3 to 5 s).
 * A task's own agent pictures a design to attach it somewhere, so it gets the file alone.
 */
async function pictured(context: CommandContext, subject: PictureSubject, target: PictureTarget | undefined, savePicture: NonNullable<CommandContext['savePicture']>): Promise<CommandResponse> {
  let drawn: DrawnPicture | null;
  try {
    drawn = await subject.draw();
  } catch (error) {
    if (error instanceof PictureSelectorMiss || error instanceof MotionStepMiss) return { success: false, error: `${error.message} ${subject.selectorHint}` };
    if (error instanceof PictureCaptureFailed) {
      // The agent gets a sentence it can act on, so the failure is reported here or nowhere.
      // report-warning: the agent's tool call got the failed picture; nothing on the user's screen changed
      artifactToolsReporter.report(error, { tags: { stage: 'picture_capture', capture_cause: error.reason }, level: 'warning' });
      return { success: false, error: 'The picture could not be drawn this time. Call kangentic_artifact_picture again for this board.' };
    }
    throw error;
  }
  if (!drawn) {
    return { success: false, error: `${subject.label} has no picture: it is a PDF, audio or a plain file, its page did not draw, or the crop is off the board.` };
  }
  if (drawn.frames) return picturedMotion(context, subject, target, drawn.frames, drawn.failedFrames, savePicture);
  const { image, failedFrames } = drawn;
  const png = await imagePng(image, 'agent');
  const delivered = await savePicture(png);
  const size = image.getSize();
  const shown = routesDesigns(context.designRole) ? null : await shownPicture(image, async () => png, agentPathsOf(context).hostId !== null);
  const look = !shown
    ? 'Read it with your own Read tool, or copy it where you need it.'
    : shown.width === size.width
      ? 'It is shown below.'
      : `It is shown below at ${shown.width}x${shown.height}. Pass selector or crop to see a part of it at full size.`;
  const part = target === undefined ? 'the whole board' : 'selector' in target ? `the element ${target.selector} finds` : 'the crop you named';
  return {
    success: true,
    message: `Saved a picture of ${subject.label},${subject.where} ${part}, to ${delivered.filePath} (${size.width}x${size.height} pixels). ${look} ${subject.note}${failedFramesNote(failedFrames)}`,
    data: {
      filePath: delivered.filePath,
      location: delivered.location,
      ...(delivered.localFilePath ? { localFilePath: delivered.localFilePath } : {}),
      width: size.width,
      height: size.height,
      bytes: delivered.bytes,
      ...(failedFrames.length > 0 ? { failedFrames } : {}),
    },
    ...(shown ? { picture: { base64: shown.base64, mimeType: shown.mimeType } } : {}),
  };
}

/**
 * A motion check's answer (#1508): every picture written through the capture folder in step order,
 * each listed with its label in the answer (the file name carries no label), and one strip of them
 * all, so the agent sees every moment in one image.
 */
async function picturedMotion(
  context: CommandContext,
  subject: PictureSubject,
  target: PictureTarget | undefined,
  frames: readonly LabeledFrame[],
  failedFrames: readonly string[],
  savePicture: NonNullable<CommandContext['savePicture']>,
): Promise<CommandResponse> {
  const saved: Array<{ label: string; filePath: string; location: string; localFilePath?: string; width: number; height: number; lateMs?: number }> = [];
  for (const frame of frames) {
    const delivered = await savePicture(await imagePng(frame.image, 'motion_step'));
    const size = frame.image.getSize();
    saved.push({ label: frame.label, filePath: delivered.filePath, location: delivered.location, ...(delivered.localFilePath ? { localFilePath: delivered.localFilePath } : {}), width: size.width, height: size.height, ...(frame.lateMs === undefined ? {} : { lateMs: frame.lateMs }) });
  }
  const strip = routesDesigns(context.designRole) ? null : motionStrip(frames);
  const shown = strip ? await shownPicture(strip, () => imagePng(strip, 'motion_strip'), agentPathsOf(context).hostId !== null) : null;
  const look = shown
    ? 'They are shown below side by side, in step order.'
    : 'Read each with your own Read tool.';
  const part = target === undefined ? 'the whole board' : 'selector' in target ? `the element ${target.selector} finds` : 'the crop you named';
  const listed = saved.map((frame) => `"${frame.label}" ${frame.filePath} (${frame.width}x${frame.height}${frame.lateMs === undefined ? '' : `, taken ${frame.lateMs} ms late`})`).join('; ');
  const lateNote = saved.some((frame) => frame.lateMs !== undefined)
    ? ' Chromium failed the first try at a picture marked late, so it and every picture after it show a later moment than the steps say. '
      + 'Run the check again if the timing matters.'
    : '';
  return {
    success: true,
    message: `Ran the steps on ${subject.label},${subject.where} and saved ${saved.length} ${saved.length === 1 ? 'picture' : 'pictures'} of ${part}: ${listed}.${lateNote} ${look} ${subject.note}${failedFramesNote(failedFrames)}`,
    data: { frames: saved, ...(failedFrames.length > 0 ? { failedFrames } : {}) },
    ...(shown ? { picture: { base64: shown.base64, mimeType: shown.mimeType } } : {}),
  };
}

/** How many of a board's failed frames the reply names. */
const MAX_NAMED_FRAMES = 5;

/** What the picture's reply says about frames that did not load, so the agent does not send a board with a blank in it. */
function failedFramesNote(failedFrames: readonly string[]): string {
  if (failedFrames.length === 0) return '';
  const named = failedFrames.slice(0, MAX_NAMED_FRAMES).join(', ');
  const more = failedFrames.length > MAX_NAMED_FRAMES ? ` and ${failedFrames.length - MAX_NAMED_FRAMES} more` : '';
  const count = `${failedFrames.length} ${failedFrames.length === 1 ? 'frame' : 'frames'}`;
  return ` ${count} on this board did not load: ${named}${more}. A board cannot frame another file or a site: put the frame's markup in the board itself.`;
}

function boardCountLine(count: number): string {
  return `${count} ${count === 1 ? 'board' : 'boards'}, counted from 0`;
}

function whereOf(board: number, title: string): string {
  return title === '' ? '' : ` board ${board} "${title}",`;
}

/** A picture of a file or folder that is not saved (#1449): served for this one call, saved nowhere. */
async function draftPictureOf(
  context: CommandContext,
  sourcePath: string,
  pick: BoardPick,
  target: PictureTarget | undefined,
  steps: MotionStep[] | undefined,
  savePicture: NonNullable<CommandContext['savePicture']>,
): Promise<CommandResponse> {
  // Pictured as a save would keep it, the canvas sheet included where a board links it.
  const files = withoutUnusedKit(withCanvasSheet(await filesAtAgentPath(context, sourcePath)));
  const byPath = new Map(files.map((file) => [file.path, file]));
  const manifestFile = byPath.get(CANVAS_MANIFEST_FILE);
  const listed = listedBoards(manifestFile && 'bytes' in manifestFile ? manifestFile.bytes : null);
  const htmlFiles = files.map((file) => file.path).filter((file) => /\.html?$/i.test(file)).sort();
  let board = 0;
  let where: string;
  let manifestBytes: Buffer | null = null;
  if ('file' in pick) {
    if (!byPath.has(pick.file)) {
      return { success: false, error: `${sourcePath} holds no ${pick.file}. Its HTML files: ${htmlFiles.length === 0 ? 'none' : htmlFiles.join(', ')}.` };
    }
    manifestBytes = loneBoardManifest(pick.file, pick.width, listed);
    where = ` ${pick.file},`;
  } else {
    if (!manifestFile && !byPath.has(PAGE_ENTRY_FILE)) {
      return { success: false, error: `${sourcePath} has no ${CANVAS_MANIFEST_FILE} and no ${PAGE_ENTRY_FILE}. Pass file to picture one of its HTML files: ${htmlFiles.length === 0 ? 'it holds none' : htmlFiles.join(', ')}.` };
    }
    // The checks a save makes, so a picture never shows what a save would refuse.
    const kind = checkVersionFiles(files);
    const count = kind === 'canvas' ? listed.length : 1;
    if (pick.board >= count) return { success: false, error: `${sourcePath} has ${boardCountLine(count)}.` };
    board = pick.board;
    where = whereOf(board, kind === 'canvas' ? listed[board]?.title ?? '' : '');
  }
  const read = async (file: string): Promise<Buffer | null> => {
    if (manifestBytes && file === CANVAS_MANIFEST_FILE) return manifestBytes;
    const held = byPath.get(file);
    return held ? draftFileBytes(context, held) : null;
  };
  return pictured(context, {
    label: sourcePath,
    where,
    draw: () => withOneOffViewerUrl(read, (urlFor) => draftPicture(urlFor, board, target, steps)),
    selectorHint: 'Read the board\'s HTML file for a selector.',
    note: 'Nothing was saved: this is a picture of your own files.',
  }, target, savePicture);
}

export async function handleArtifactPicture(params: Record<string, unknown>, context: CommandContext): Promise<CommandResponse> {
  const savePicture = context.savePicture;
  if (!savePicture) return { success: false, error: 'This connection cannot save pictures. Call kangentic_artifact_picture from an agent Kangentic started.' };
  const targetOf = pictureTargetOf(params);
  if ('error' in targetOf) return { success: false, error: targetOf.error };
  const { target } = targetOf;
  const pickOf = boardPickOf(params);
  if ('error' in pickOf) return { success: false, error: pickOf.error };
  const { pick } = pickOf;
  const stepsOf = motionStepsOf(params.steps);
  if ('error' in stepsOf) return { success: false, error: stepsOf.error };
  const { steps } = stepsOf;
  const sourcePath = typeof params.path === 'string' ? params.path.trim() : '';
  const namesArtifact = params.artifactId !== undefined && params.artifactId !== null && params.artifactId !== '';
  if (sourcePath !== '') {
    if (namesArtifact) return { success: false, error: 'Pass artifactId for a saved version, or path for files you have not saved, not both.' };
    if (params.version !== undefined && params.version !== null) return { success: false, error: 'version goes with artifactId. A path has no versions.' };
    return answering(context, () => draftPictureOf(context, sourcePath, pick, target, steps, savePicture));
  }
  if (!namesArtifact) {
    return { success: false, error: 'Pass artifactId for a saved version (kangentic_artifact_list names each artifact\'s id), or path for a file or folder you have not saved.' };
  }
  const resolved = taskOf(params, context);
  if ('success' in resolved) return resolved;
  const { task } = resolved;
  return answering(context, async () => {
    const store = storeOf(context);
    const named = await namedArtifact(params, store, task);
    if ('success' in named) return named;
    const { artifact } = named;
    const picked = versionOf(artifact, params.version);
    if ('error' in picked) return { success: false, error: picked.error };
    const { version } = picked;
    const label = `"${artifact.name}" ${versionLabel(version)}`;
    const selectorHint = 'kangentic_artifact_read names the version\'s files, so you can read the board\'s HTML for a selector.';
    const note = 'The owner\'s clipboard was not touched.';
    if ('file' in pick) {
      const boardFile = pick.file;
      if (!await store.readFile(task.id, artifact.id, version, boardFile)) {
        return { success: false, error: `${versionLabel(version)} of "${artifact.name}" holds no ${boardFile}. kangentic_artifact_read names its files.` };
      }
      const lone = loneBoardManifest(boardFile, pick.width, listedBoards(await store.readFile(task.id, artifact.id, version, CANVAS_MANIFEST_FILE)));
      // Under a key of its own: the artifact's own address keeps serving its real canvas.json.
      const read = (file: string): Promise<Buffer | null> => (file === CANVAS_MANIFEST_FILE
        ? Promise.resolve(lone)
        : store.readFile(task.id, artifact.id, version, file));
      return pictured(context, {
        label,
        where: ` ${boardFile},`,
        draw: () => withOneOffViewerUrl(read, (urlFor) => draftPicture(urlFor, 0, target, steps)),
        selectorHint,
        note,
      }, target, savePicture);
    }
    const boards = await boardsOf(store, task.id, artifact, version);
    if (pick.board >= boards.length) {
      return { success: false, error: `${versionLabel(version)} of "${artifact.name}" has ${boardCountLine(boards.length)}.` };
    }
    const scope = { projectId: context.projectId, taskId: task.id, place: placeOf(context) };
    return pictured(context, {
      label,
      where: whereOf(pick.board, boards[pick.board]?.title ?? ''),
      draw: () => artifactPicture(artifact, () => servedViewerUrl(scope, artifact.id), version, pick.board, 'agent', target, steps),
      selectorHint,
      note,
    }, target, savePicture);
  });
}

export async function handleArtifactRename(params: Record<string, unknown>, context: CommandContext): Promise<CommandResponse> {
  const name = typeof params.name === 'string' ? cleanArtifactName(params.name) : null;
  if (name === null) return { success: false, error: `Pass name: ${CARD_NAME_WORDS}.` };
  const tooLong = longCardNameRefusal(name);
  if (tooLong) return { success: false, error: tooLong };
  const resolved = taskOf(params, context);
  if ('success' in resolved) return resolved;
  const { task, tasks } = resolved;
  return answering(context, async () => {
    const store = storeOf(context);
    const named = await namedArtifact(params, store, task);
    if ('success' in named) return named;
    const renamed = await store.rename(task.id, named.artifact.id, name);
    if (!renamed) return { success: false, error: `Task #${task.display_id} has no artifact ${named.artifact.id}. kangentic_artifact_list names its artifacts.` };
    await announceSave(store, context, tasks, task.id, { artifactId: renamed.id, version: null, created: false });
    return { success: true, message: `Renamed "${named.artifact.name}" to "${renamed.name}" (artifact ${renamed.id}). Its versions did not change.`, data: { artifactId: renamed.id, name: renamed.name } };
  });
}

function isVersionNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

export async function handleArtifactDelete(params: Record<string, unknown>, context: CommandContext): Promise<CommandResponse> {
  const given = (value: unknown) => value !== undefined && value !== null;
  const { version, olderThan } = params;
  if (given(version) && given(olderThan)) return { success: false, error: 'Pass version or olderThan, not both.' };
  if (given(version) && !isVersionNumber(version)) return { success: false, error: 'version is a version number. Omit version and olderThan to delete the whole artifact.' };
  if (given(olderThan) && !isVersionNumber(olderThan)) return { success: false, error: 'olderThan is a version number: every version before it goes.' };
  const resolved = taskOf(params, context);
  if ('success' in resolved) return resolved;
  const { task, tasks } = resolved;
  return answering(context, async () => {
    const store = storeOf(context);
    const named = await namedArtifact(params, store, task);
    if ('success' in named) return named;
    const { artifact } = named;
    const missing = (number: number): CommandResponse => ({ success: false, error: `"${artifact.name}" has no v${number}. It has ${versionLine(artifact)}.` });
    let removal: ArtifactRemoval = { kind: 'artifact' };
    if (isVersionNumber(version)) {
      if (!artifact.versions.some((entry) => entry.number === version)) return missing(version);
      // An artifact with nothing left is an empty card, so its last thing goes with the artifact.
      if (artifact.versions.length === 1 && !artifact.original) {
        return { success: false, error: `v${version} is all "${artifact.name}" holds. Omit version to delete the whole artifact.` };
      }
      removal = { kind: 'version', version };
    } else if (isVersionNumber(olderThan)) {
      if (!artifact.versions.some((entry) => entry.number === olderThan)) return missing(olderThan);
      removal = { kind: 'before', version: olderThan };
    }
    const scope = { projectId: context.projectId, taskId: task.id, place: placeOf(context) };
    const announce = () => announceSave(store, context, tasks, task.id, { artifactId: artifact.id, version: null, created: false });
    const removed = await removeArtifactParts(scope, store, artifact.id, removal, announce);
    if (removed.kind === 'artifact') {
      const what = artifact.original ? 'every version and its Original' : 'every version';
      return { success: true, message: `Deleted "${artifact.name}" (artifact ${artifact.id}): ${what}. This cannot be undone.`, data: { artifactId: artifact.id, deleted: 'artifact' } };
    }
    if (removed.numbers.length === 0) {
      return { success: true, message: `"${artifact.name}" has no version before v${String(olderThan)}, so nothing was deleted.`, data: { artifactId: artifact.id, deleted: [] } };
    }
    return {
      success: true,
      message: `Deleted ${removed.numbers.map((number) => `v${number}`).join(', ')} of "${artifact.name}" (artifact ${artifact.id}). This cannot be undone, and those numbers are never used again.`,
      data: { artifactId: artifact.id, deleted: removed.numbers },
    };
  });
}

export async function handleArtifactOpen(params: Record<string, unknown>, context: CommandContext): Promise<CommandResponse> {
  const resolved = taskOf(params, context);
  if ('success' in resolved) return resolved;
  const { task, tasks } = resolved;
  // To Do and Done run no agent. A To Do window opens on its edit form, and nothing but the
  // owner switches either to the Artifacts view.
  const lane = laneOf(context, task);
  if (lane?.role === 'todo' || lane?.role === 'done') {
    return {
      success: false,
      error: `Task #${task.display_id} is in ${lane.name}, which runs no agent, so nothing switches its window to the Artifacts view. The owner opens its artifacts from the Artifacts chip on its card. Tell the owner which artifact to look at instead.`,
    };
  }
  return answering(context, async () => {
    const store = storeOf(context);
    const named = await namedArtifact(params, store, task);
    if ('success' in named) return named;
    const { artifact } = named;
    let version: number | 'original' | null = null;
    if (params.version !== undefined && params.version !== null) {
      const picked = versionOf(artifact, params.version);
      if ('error' in picked) return { success: false, error: picked.error };
      version = picked.version;
    }
    // For a window no renderer has loaded yet; one that has hears the event and switches itself.
    saveArtifactsOpen(tasks, task.id, artifact.id);
    localArtifactEvents.emit('changed', { projectId: context.projectId, taskId: task.id, artifactId: artifact.id, version: null, shows: { version } });
    const shown = version === null ? 'its newest version' : versionLabel(version);
    return {
      success: true,
      message: `Task #${task.display_id}'s window shows "${artifact.name}" (${shown}) in its Artifacts view: now if the owner has the task open, else when they next open it. No window was opened or brought forward.`,
      data: { artifactId: artifact.id, version },
    };
  });
}
