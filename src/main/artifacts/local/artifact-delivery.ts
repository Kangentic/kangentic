/**
 * Deliver what the Artifacts view sends (#1370): notes, an Edit, or a New
 * canvas ask. It goes to the Design agent's session when one is set ([35],
 * `design-agent.ts`), else pasted into the task's running agent, else held for
 * one that is still starting or for the task's next agent, as a Changes comment
 * is (`send-comment.ts`).
 *
 * The view's capture, with each note's numbered mark drawn on it, is written
 * next to the session's other captures and named to the agent by path, and so is each
 * image from the message box. For a project on a host they are copied there
 * (`session-file-delivery.ts`). A held message carries the notes as text only: it has no
 * session to keep a file beside.
 */

import type { IpcContext } from '../../ipc/ipc-context';
import type { ArtifactBoardSize, ArtifactImageInput, ArtifactNoteInput, ArtifactNoteRect, ArtifactSendInput, ArtifactSendResult, LocalArtifact } from '../../../shared/types';
import { CANVAS_MANIFEST_FILE } from '../../../shared/artifacts/canvas-manifest';
import { VIEWER_MAX_STROKES } from '../../../shared/artifacts/artifact-viewer-protocol';
import { MAX_MESSAGE_IMAGES, latestVersion } from '../../../shared/artifacts/local-artifacts';
import { RefusalError } from '../../../shared/error-reporting/refusal';
import { handOverHeldMessages, holdTaskMessage, isHeldRowClaimed } from '../../held-messages/held-messages';
import { AGENT_STARTING_REFUSAL, taskSendTarget, type TaskSendTarget } from '../../held-messages/send-target';
import { getProjectDb } from '../../db/database';
import { SentSessionMessageRepository } from '../../db/repositories/sent-session-message-repository';
import { isPastedImagePath, readPastedImage } from '../../ipc/helpers/clipboard-image';
import { deliverSessionFiles, type SessionFile, type SessionFileOutcome } from '../../ipc/helpers/session-file-delivery';
import { translatePasteSubmitError } from '../../ipc/helpers/paste-error-message';
import { PasteSubmitError } from '../../pty/terminal-submit';
import { agentPathsForProjectPath } from '../../remote/host-paths';
import { agentRegistry } from '../../agent/agent-registry';
import { buildEditMessage, buildNotesMessage, type ArtifactMessageBrief, type ArtifactMessageFiles, type ArtifactMessageImage } from './artifact-messages';
import { closeArtifactBuild } from './artifact-builds';
import { forgetArtifactSend, noteArtifactLanded, noteArtifactSent } from './artifact-answer-turns';
import { listedBoards } from './canvas-manifest-file';
import { designAgentBrief, forgetBriefing } from '../design-agent-prompt';
import { guideDelivery, type GuideConversation } from '../design-guide-delivery';
import { designGuideText } from '../../../shared/artifacts/design-guide';
import { createChokepointReporter } from '../../analytics/handled-report';
import type { LocalArtifactStore } from './local-artifact-store';

const MAX_NOTES = 50;
const MAX_NOTE_CHARS = 4_000;
const MAX_CAPTURE_BYTES = 20 * 1024 * 1024;

/** A held message's conversation: the next agent's, which exists nowhere yet. */
const NO_CONVERSATION: GuideConversation = { id: null, reportsCompaction: false };

export interface ArtifactDeliveryScope {
  projectId: string;
  projectPath: string;
  taskId: string;
  store: LocalArtifactStore;
  /** The Design agent's session to paste into, started when there is none yet; null when no Design agent is set. */
  designAgentSession: () => Promise<string | null>;
  /** The folder a Design agent draws in, on this computer (`drawingFolderFor`). Read once its session is up, since the start can make the worktree. */
  drawingFolder?: () => string | null;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function checkedRect(value: unknown): ArtifactNoteRect | undefined {
  const rect = typeof value === 'object' && value !== null ? value as Record<string, unknown> : null;
  return rect && isFiniteNumber(rect.x) && isFiniteNumber(rect.y) && isFiniteNumber(rect.width) && isFiniteNumber(rect.height)
    ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
    : undefined;
}

function checkedBoardSize(value: unknown): ArtifactBoardSize | undefined {
  const size = typeof value === 'object' && value !== null ? value as Record<string, unknown> : null;
  return size && isFiniteNumber(size.width) && isFiniteNumber(size.height) && size.width > 0 && size.height > 0
    ? { width: size.width, height: size.height }
    : undefined;
}

/** The renderer's notes, checked: a malformed note never reaches the agent's prompt. */
export function checkedNotes(value: unknown): ArtifactNoteInput[] {
  if (!Array.isArray(value)) return [];
  const notes: ArtifactNoteInput[] = [];
  for (const entry of value.slice(0, MAX_NOTES)) {
    if (typeof entry !== 'object' || entry === null) continue;
    const note = entry as Record<string, unknown>;
    if (typeof note.text !== 'string' || note.text.trim() === '' || !isFiniteNumber(note.number)) continue;
    const board = isFiniteNumber(note.board) && note.board >= 0 ? Math.floor(note.board) : null;
    const rect = checkedRect(note.rect);
    const drawn = Array.isArray(note.drawn)
      ? note.drawn.slice(0, VIEWER_MAX_STROKES).map(checkedRect).filter((shape): shape is ArtifactNoteRect => shape !== undefined)
      : [];
    const boardSize = drawn.length > 0 ? checkedBoardSize(note.boardSize) : undefined;
    notes.push({
      number: Math.floor(note.number),
      text: note.text.slice(0, MAX_NOTE_CHARS),
      board,
      ...(typeof note.boardTitle === 'string' ? { boardTitle: note.boardTitle.slice(0, 200) } : {}),
      ...(typeof note.selector === 'string' ? { selector: note.selector.slice(0, 300) } : {}),
      ...(typeof note.elementText === 'string' ? { elementText: note.elementText.slice(0, 120) } : {}),
      ...(rect ? { rect } : {}),
      ...(drawn.length > 0 ? { drawn } : {}),
      ...(boardSize ? { boardSize } : {}),
      ...(note.version === 'original' || (isFiniteNumber(note.version) && note.version >= 1) ? { version: note.version === 'original' ? 'original' as const : Math.floor(note.version) } : {}),
    });
  }
  return notes;
}

interface CheckedSendInput extends ArtifactSendInput {
  images: ArtifactImageInput[];
  /** The numbers of the images that are never read, which the answer names so they stay in the box. */
  refusedImages: number[];
}

/** The message box's images, checked: only a file this app saved as a pasted image is ever read and sent. */
function checkedImages(value: unknown): Pick<CheckedSendInput, 'images' | 'refusedImages'> {
  const images: ArtifactImageInput[] = [];
  const refusedImages: number[] = [];
  for (const entry of Array.isArray(value) ? value as unknown[] : []) {
    const image = typeof entry === 'object' && entry !== null ? entry as Record<string, unknown> : {};
    if (!isFiniteNumber(image.number)) continue;
    const number = Math.floor(image.number);
    if (images.length < MAX_MESSAGE_IMAGES && isPastedImagePath(image.path)) images.push({ number, path: image.path });
    else refusedImages.push(number);
  }
  return { images, refusedImages };
}

function checkedInput(raw: unknown): CheckedSendInput {
  if (typeof raw !== 'object' || raw === null) throw new RefusalError('Write a note first');
  const input = raw as Record<string, unknown>;
  const kind = input.kind;
  if (kind !== 'notes' && kind !== 'edit') throw new RefusalError('Write a note first');
  const artifactId = typeof input.artifactId === 'string' ? input.artifactId : null;
  const version = input.version === 'original' ? 'original' as const : isFiniteNumber(input.version) && input.version >= 1 ? Math.floor(input.version) : null;
  const notes = checkedNotes(input.notes);
  const { images, refusedImages } = checkedImages(input.images);
  if (kind === 'notes' && notes.length === 0 && images.length === 0) throw new RefusalError('Write a note first');
  if (artifactId === null) throw new RefusalError('That artifact is gone.');
  const capture = typeof input.capturePngBase64 === 'string' && input.capturePngBase64.length > 0 ? input.capturePngBase64 : undefined;
  return { kind, artifactId, version, notes, images, refusedImages, ...(capture ? { capturePngBase64: capture } : {}) };
}

type DeliveredFile = Extract<SessionFileOutcome, { kind: 'delivered' }>;

interface MessageFiles {
  capture: DeliveredFile | null;
  images: { number: number; file: DeliveredFile }[];
  /** The numbers of the images that could not be put where the agent reads. */
  imagesNotSent: number[];
}

/**
 * The view's capture and the owner's images, put where the session's agent opens them. A capture
 * that did not reach a host is left out, since the notes name their places in words. An image that
 * did not go is counted, since nothing else in the message says what it showed.
 */
async function deliverMessageFiles(context: IpcContext, projectPath: string, sessionId: string, input: CheckedSendInput): Promise<MessageFiles> {
  const target = { projectPath, sessionId, agentCwd: context.sessionManager.getSessionCommandCwd(sessionId) ?? projectPath };
  const stamp = Date.now();
  const files: MessageFiles = { capture: null, images: [], imagesNotSent: [...input.refusedImages] };
  // Each file, with the number of the image it is, or null for the capture.
  const toDeliver: { number: number | null; file: SessionFile }[] = [];
  const captureBytes = Buffer.from(input.capturePngBase64 ?? '', 'base64');
  if (captureBytes.length > 0 && captureBytes.length <= MAX_CAPTURE_BYTES) {
    toDeliver.push({ number: null, file: { name: `artifact-${stamp}.png`, content: captureBytes } });
  }
  for (const { number, path } of input.images) {
    const content = await readPastedImage(path);
    if (content) toDeliver.push({ number, file: { name: `artifact-image-${number}-${stamp}.png`, content } });
    else files.imagesNotSent.push(number);
  }
  const outcomes = await deliverSessionFiles(target, toDeliver.map((entry) => entry.file));
  for (const [index, { number }] of toDeliver.entries()) {
    const outcome = outcomes[index];
    if (outcome.kind === 'delivered') {
      if (number === null) files.capture = outcome;
      else files.images.push({ number, file: outcome });
    } else if (number !== null) files.imagesNotSent.push(number);
  }
  return files;
}

/** Take back files no message ended up naming. */
async function removeMessageFiles(files: MessageFiles): Promise<void> {
  await Promise.all([files.capture, ...files.images.map((image) => image.file)].map((file) => file?.remove()));
}

/** How many boards the Original's `canvas.json` lists, or none when it has no readable one. */
async function originalBoardCount(scope: ArtifactDeliveryScope, artifact: LocalArtifact): Promise<number> {
  if (artifact.original?.kind !== 'claude') return 0;
  try {
    return listedBoards(await scope.store.readFile(scope.taskId, artifact.id, 'original', CANVAS_MANIFEST_FILE)).length;
  } catch {
    // report-ok: the count only words the message. Without it the Edit still sends, and the agent finds the boards when it reads the Original
    return 0;
  }
}

/**
 * Where the agent finds the files of the version the notes are on, and each board's file. Null for
 * an Original, whose readable copy only kangentic_artifact_read explains, and when nothing is saved.
 */
async function notedFiles(scope: ArtifactDeliveryScope, artifact: LocalArtifact, input: ArtifactSendInput): Promise<ArtifactMessageFiles | null> {
  const version = input.version ?? latestVersion(artifact);
  if (input.kind !== 'notes' || typeof version !== 'number' || !artifact.versions.some((entry) => entry.number === version)) return null;
  const { store } = scope;
  const folder = store.contentFolder(scope.taskId, artifact.id, version);
  // A host store already holds host paths; a local one is this computer's, the agent's own.
  const agentFolder = store.location === 'host' ? folder : agentPathsForProjectPath(scope.projectPath).toAgent(folder);
  let boardFiles: string[] = [];
  try {
    boardFiles = listedBoards(await store.readFile(scope.taskId, artifact.id, version, CANVAS_MANIFEST_FILE)).map((board) => board.file);
  } catch {
    // report-ok: the board files only save the agent a look. Without them it finds each board in the folder named above
  }
  return { folder: agentFolder, boardFiles };
}

/** The Design agent's drawing folder as it reads it: the host's for a project on one. Edits anywhere else are refused. */
function agentDrawingFolder(scope: ArtifactDeliveryScope): string | null {
  const folder = scope.drawingFolder?.() ?? null;
  return folder && agentPathsForProjectPath(scope.projectPath).toAgent(folder);
}

function messageFor(input: ArtifactSendInput, artifact: LocalArtifact, capturePath: string | null, about: ArtifactMessageBrief, images: readonly ArtifactMessageImage[] = []): string {
  if (input.kind === 'edit') return buildEditMessage(artifact, input.notes, capturePath, about, images);
  return buildNotesMessage(artifact, input.version, input.notes, capturePath, about, images);
}

/** The conversation a session's messages go to, for the guide's delivery record. */
export function guideConversationOf(context: IpcContext, sessionId: string): GuideConversation {
  const agentName = context.sessionManager.getSessionAgentName(sessionId);
  const adapter = agentName ? agentRegistry.get(agentName) : undefined;
  return {
    id: context.sessionManager.getSession(sessionId)?.agentSessionId ?? null,
    reportsCompaction: adapter?.reportsCompaction === true,
  };
}

const artifactPromptReporter = createChokepointReporter('local_artifacts');

/**
 * Deliver with the notes kept as the next version's prompt, which the Timeline shows. They are
 * written first, since an agent may save before the send returns, and taken back when it fails.
 * A prompt that could not be written never stops the send: the version then says "No prompt".
 */
async function keepingPrompt(scope: ArtifactDeliveryScope, input: ArtifactSendInput & { artifactId: string }, deliver: () => Promise<void>): Promise<void> {
  const notes = input.notes.map((note) => note.text.trim());
  const keep = async (work: () => Promise<void>): Promise<void> => {
    if (notes.length === 0) return;
    try {
      await work();
    } catch (error) {
      artifactPromptReporter.report(error, { tags: { stage: 'prompt' } });
    }
  };
  await keep(() => scope.store.addPendingPrompt(scope.taskId, input.artifactId, notes));
  try {
    await deliver();
  } catch (caught) {
    await keep(() => scope.store.dropPendingPrompt(scope.taskId, input.artifactId, notes));
    throw caught;
  }
}

/** The last delivery asked for, per project and task. */
const lastDelivery = new Map<string, Promise<unknown>>();

/**
 * Deliver what the view sent, after what it sent before (`inDeliveryOrder`). The view never waits
 * on a send, so several can be asked for while the agent is still starting.
 * They reach it one at a time and in order, or two pastes would mix in its
 * prompt. One that fails does not stop the next.
 */
export function sendArtifactMessage(context: IpcContext, scope: ArtifactDeliveryScope, rawInput: unknown): Promise<ArtifactSendResult> {
  return inDeliveryOrder(scope.projectId, scope.taskId, () => deliverArtifactMessage(context, scope, rawInput));
}

/** Run `deliver` after every delivery asked for before it on the task, a Publish's paste included. */
export function inDeliveryOrder<T>(projectId: string, taskId: string, deliver: () => Promise<T>): Promise<T> {
  const key = `${projectId}:${taskId}`;
  const previous = lastDelivery.get(key);
  // report-ok: each delivery's rejection goes to its own caller, the IPC handler, which reports it
  const delivery = previous ? previous.then(deliver, deliver) : deliver();
  lastDelivery.set(key, delivery);
  const forget = (): void => {
    if (lastDelivery.get(key) === delivery) lastDelivery.delete(key);
  };
  // report-ok: the same rejection goes to the caller, which reports it
  delivery.then(forget, forget);
  return delivery;
}

/**
 * Where the task's own agent takes a message. One that exited and left its shell open is retired as
 * the absence sweep would, so the message waits for the task's next agent rather than running in
 * that shell.
 */
async function taskAgentTarget(context: IpcContext, taskId: string): Promise<TaskSendTarget> {
  const { sessionManager } = context;
  const liveSessionId = sessionManager.findLiveSessionByTaskId(taskId)?.id;
  if (liveSessionId !== undefined && sessionManager.isWritable(liveSessionId) && await sessionManager.hasAgentLeft(liveSessionId)) {
    sessionManager.retireAgentlessSession(liveSessionId);
    if (sessionManager.isWritable(liveSessionId)) throw new RefusalError('The agent just exited. Try again in a minute.');
  }
  return taskSendTarget(context, taskId);
}

async function deliverArtifactMessage(context: IpcContext, scope: ArtifactDeliveryScope, rawInput: unknown): Promise<ArtifactSendResult> {
  const input = checkedInput(rawInput);
  const artifact = await scope.store.get(scope.taskId, input.artifactId);
  if (!artifact) throw new RefusalError('That artifact is gone.');
  if (input.kind === 'edit' && !artifact.original) throw new RefusalError('That artifact has no Original to build from.');

  // The Design agent first, whose session is past its start, then the task's own running agent.
  const designSessionId = await scope.designAgentSession();
  const target: TaskSendTarget = designSessionId ? { kind: 'paste', sessionId: designSessionId } : await taskAgentTarget(context, scope.taskId);

  const guide = designGuideText(context.configManager.load().artifacts?.designGuide);
  const originalBoards = input.kind === 'edit' ? await originalBoardCount(scope, artifact) : 0;
  const imageNumbers = [...input.images.map((image) => image.number), ...input.refusedImages];
  if (target.kind === 'hold') {
    if (input.kind === 'notes' && input.notes.length === 0) {
      throw new RefusalError(target.outcome === 'sent' ? AGENT_STARTING_REFUSAL : 'An image needs a running agent. Start the task first.');
    }
    const message = messageFor(input, artifact, null, { guide: guideDelivery(scope.projectId, null, guide, NO_CONVERSATION).guide, originalBoards });
    // A second press of Edit before an agent runs asks for the same thing
    // again. The next agent gets one copy, not two.
    const alreadyHeld = new SentSessionMessageRepository(getProjectDb(scope.projectId))
      .listHeldForTask(scope.taskId)
      .find((held) => held.message === message);
    const held: ArtifactSendResult = {
      outcome: target.outcome,
      sessionId: target.outcome === 'sent' ? target.sessionId ?? null : null,
      ...(imageNumbers.length > 0 ? { imagesNotSent: imageNumbers } : {}),
    };
    const hold = { projectId: scope.projectId, taskId: scope.taskId, sentToSession: target.sessionId };
    // Notes sent to an agent that is still starting ask for a new version as a pasted note does, so
    // a save before they are delivered must not replace the version they were written on.
    if (target.outcome === 'sent') closeArtifactBuild(scope.projectId, scope.taskId, input.artifactId);
    // It lands with the held-message paste that carries its row, once the agent is idle, never in
    // its opening turn. Noted before that paste can enter: the paste waits for the agent.
    const noteHeldSend = (heldRowId: string): void => {
      if (target.outcome !== 'sent' || !target.sessionId) return;
      noteArtifactSent({ projectId: scope.projectId, taskId: scope.taskId, artifactId: input.artifactId, sessionId: target.sessionId, heldRowId });
    };
    if (alreadyHeld) {
      // A row a delivery already carries (the agent's opening message, or a paste under way) lands
      // with no paste this send could see. An earlier send of it keeps its own wait, and this one
      // starts no build of its own.
      if (isHeldRowClaimed(scope.taskId, alreadyHeld.id)) return { ...held, sessionId: null };
      noteHeldSend(alreadyHeld.id);
      handOverHeldMessages(context, hold);
      return held;
    }
    await keepingPrompt(scope, input, async () => {
      const outcome = holdTaskMessage(context, { ...hold, message });
      if (outcome.status === 'refused') throw new RefusalError(outcome.error);
      noteHeldSend(outcome.rowId);
    });
    return held;
  }
  const { sessionId } = target;

  const files = await deliverMessageFiles(context, scope.projectPath, sessionId, input);
  if (input.kind === 'notes' && input.notes.length === 0 && files.images.length === 0) {
    await removeMessageFiles(files);
    throw new RefusalError(imageNumbers.length === 1 ? 'The image could not be sent. Paste it again.' : 'The images could not be sent. Paste them again.');
  }
  const agentName = context.sessionManager.getSessionAgentName(sessionId);
  const adapter = agentName ? agentRegistry.get(agentName) : undefined;
  const guideNow = guideDelivery(scope.projectId, sessionId, guide, guideConversationOf(context, sessionId));
  const payload = messageFor(input, artifact, files.capture?.agentPath ?? null, {
    brief: designSessionId ? designAgentBrief(designSessionId) : null,
    guide: guideNow.guide,
    originalBoards,
    files: await notedFiles(scope, artifact, input),
    drawingFolder: designSessionId ? agentDrawingFolder(scope) : null,
    callsRunInOrder: adapter?.runsCallsInOrder === true,
  }, files.images.map((image) => ({ number: image.number, path: image.file.agentPath })));
  const verifier = adapter?.getSubmissionVerifier?.('paste') ?? undefined;
  // The notes ask for a new version, even when the agent takes them inside the turn it is in.
  // Before the paste, whose confirmation can come after the agent's answering save.
  closeArtifactBuild(scope.projectId, scope.taskId, input.artifactId);
  // Which turn end answers this send (`artifact-answer-turns.ts`): it lands at the Enter.
  const answerSend = { projectId: scope.projectId, taskId: scope.taskId, artifactId: input.artifactId, sessionId };
  noteArtifactSent(answerSend);
  try {
    await keepingPrompt(scope, input, () => context.terminalSubmit.submitContent(sessionId, payload, {
      bracketed: true,
      source: 'artifact-notes',
      // A person's own notes on an artifact they are looking at. An Edit with none is Kangentic's text.
      ...(input.notes.length > 0 || files.images.length > 0 ? { origin: 'person' as const } : {}),
      verifier,
      // At the Enter, not the resolve: the proof it submitted can come after the tool result that took it.
      onEntered: () => noteArtifactLanded(answerSend),
    }));
  } catch (caught) {
    forgetArtifactSend(answerSend);
    // An Edit with no notes is Kangentic's text, recorded with its guide before the paste. The
    // paste's own failure takes that record back (`TerminalSubmit`, `recordKangenticTypedFailed`).
    await removeMessageFiles(files);
    if (caught instanceof PasteSubmitError) {
      // refusal-wrap-ok: classified as the paste engine's own refusal just above.
      throw new RefusalError(translatePasteSubmitError(caught), { cause: caught });
    }
    throw caught;
  }
  if (designSessionId) forgetBriefing(designSessionId);
  guideNow.delivered();
  return { outcome: 'sent', sessionId, ...(files.imagesNotSent.length > 0 ? { imagesNotSent: files.imagesNotSent } : {}) };
}
