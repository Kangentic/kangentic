/**
 * A task's local artifacts on disk (#1370), on this computer or a remote
 * project's host (`ArtifactFs`).
 *
 * Every save is a `v<N>/` folder written into a staging folder and renamed in
 * whole, so a reader never sees half a version. A save is a new version, except
 * that one build is one version (#1370 [47]): a save that names the latest
 * version as its build's replaces that folder whole, and once the build's turn
 * ends nothing names it again. The
 * record (`artifact.json`) is written last, so a version that is on disk but
 * not in the record is a save that did not finish; the next save of that
 * artifact removes it. Version numbers only grow (`nextVersion`): a deleted v3
 * leaves v4 as v4.
 *
 * One artifact's writes run one at a time, so two saves never take the same
 * number, and one task's new artifacts are made one at a time, so two never
 * both pass the count.
 */

import { randomBytes } from 'node:crypto';
import {
  CANVAS_MANIFEST_FILE,
  PAGE_ENTRY_FILE,
  isRecord,
  isSafeRelativeFile,
  parseCanvasManifest,
} from '../../../shared/artifacts/canvas-manifest';
import {
  ARTIFACT_RECORD_FILE,
  MAX_ARTIFACT_FILES,
  MAX_ARTIFACT_FILE_BYTES,
  MAX_ARTIFACT_VERSION_BYTES,
  MAX_TASK_LOCAL_ARTIFACTS,
  ORIGINAL_FOLDER,
  cleanArtifactName,
  isArtifactTaskId,
  isLocalArtifactId,
  isOriginalKind,
  isVersionNumber,
  parsePublished,
  versionFolder,
  versionOfFolder,
} from '../../../shared/artifacts/local-artifacts';
import type {
  ArtifactNoteSender,
  LocalArtifact,
  LocalArtifactKind,
  LocalArtifactOriginalKind,
  LocalArtifactPublished,
  LocalArtifactVersion,
} from '../../../shared/types';
import { isViewerPdfFile } from '../../../shared/artifacts/artifact-viewer-protocol';
import { RefusalError } from '../../../shared/error-reporting/refusal';
import { savedPdf } from './file-originals';
import { isAbandonedStaging, mapInBatches, stagingName, type ArtifactCopySource, type ArtifactFileHash, type ArtifactFs, type ArtifactReadHandle } from './artifact-fs';

export type { ArtifactCopySource, ArtifactReadHandle };

/**
 * One file of a save, by its path inside the version folder: bytes made here, or
 * a file copied from where it is. Only bytes count toward the size limits, since
 * they are held in memory. A copied file has none: it is the person's own file,
 * on their own disk, and never passes through this process whole.
 */
export type ArtifactFileInput =
  | { path: string; bytes: Buffer }
  | { path: string; copyFrom: ArtifactCopySource };

/**
 * A refusal the caller hands back as it is: an agent's save it can fix, or a
 * person's delete of something already gone. Never a defect report.
 */
export class LocalArtifactRefusal extends RefusalError {
  constructor(message: string) {
    super(message);
    this.name = 'RefusalError';
  }
}

const RECORD_MAX_BYTES = 1024 * 1024;
/** Reads or writes in flight at once for one call: a host's round trips overlap, and a folder of 400 files never opens 400 at once. */
const IO_CONCURRENCY = 8;
/** The turn key a task's new artifacts share. Not an artifact id, so it never meets one's chain. */
const CREATE_TURN = '+create';

/**
 * Staging folders a save is still filling, outside any turn. A sweep of unfinished
 * saves leaves them alone. A quit forgets them, and a sweep a day later clears them
 * (`isAbandonedStaging`), since another app may be filling one this map never saw.
 */
const stagingInFlight = new Map<string, string>();

/** The largest save compared with the version before it. On an SSH project each file is read back from the host. */
const MAX_COMPARED_BYTES = 64 * 1024 * 1024;

/** Files a save wrote into a staging folder, not yet renamed into place. */
interface StagedFolder {
  taskId: string;
  path: string;
  bytes: number;
  /** The task's delete count when the copy began; a delete since took the copy with it. */
  deletes: number;
}

/**
 * How many times each task's folder was deleted in this run. A save copies its
 * files before its turn, so a task delete can run between the copy and the
 * rename; the save then finds the count moved and is refused, never putting the
 * deleted folder back.
 */
const taskDeleteCounts = new Map<string, number>();

/** A new artifact's Original, copied in and waiting for `commitOriginal`. */
export interface StagedOriginal {
  readonly input: SaveOriginalInput;
  readonly name: string;
  readonly artifactId: string;
  readonly staged: StagedFolder | null;
}

const writeChains = new Map<string, Promise<unknown>>();
/** Writes of each task still running, which a task delete waits for. */
const taskWrites = new Map<string, Set<Promise<void>>>();
/** A task delete in progress, which a write that starts after it waits for. */
const taskDeletes = new Map<string, Promise<void>>();

/**
 * Run `work` after every earlier write under the same key, and never across a
 * delete of the whole task: a write started before the delete finishes first,
 * and one started after it waits for it. Without that, a save still writing when
 * a task was deleted made its folder again.
 */
function inTurn<Result>(taskId: string, turnKey: string, work: () => Promise<Result>): Promise<Result> {
  const key = `${taskId}/${turnKey}`;
  const previous = writeChains.get(key) ?? Promise.resolve();
  const deleting = taskDeletes.get(taskId) ?? Promise.resolve();
  // allSettled: the earlier write's and the delete's own callers received their errors; this one only waits for their end.
  const next = Promise.allSettled([previous, deleting]).then(work);
  // report-ok: only the chain's end is kept; the caller of `next` receives the error itself.
  const settled = next.then(() => undefined, () => undefined);
  writeChains.set(key, settled);
  const running = taskWrites.get(taskId) ?? new Set<Promise<void>>();
  running.add(settled);
  taskWrites.set(taskId, running);
  void settled.then(() => {
    if (writeChains.get(key) === settled) writeChains.delete(key);
    running.delete(settled);
    if (running.size === 0 && taskWrites.get(taskId) === running) taskWrites.delete(taskId);
  });
  return next;
}

function now(): string {
  return new Date().toISOString();
}

function newArtifactId(): string {
  // 12 base-36 characters from 8 random bytes.
  return BigInt(`0x${randomBytes(8).toString('hex')}`).toString(36).padStart(13, '0').slice(-12);
}

/** Notes waiting for a version to take them. An artifact nobody saves keeps only the newest. */
const MAX_PENDING_PROMPTS = 50;

/** Recorded notes read back, or undefined for a record with none, as an older file has. */
function parsePrompt(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const notes = value.filter((note): note is string => typeof note === 'string' && note !== '');
  return notes.length > 0 ? notes : undefined;
}

function isNoteSender(value: unknown): value is ArtifactNoteSender {
  return value === 'owner' || value === 'task_agent';
}

/**
 * Who sent each recorded note, read back beside the notes it names. Undefined when the record has
 * none, when its length is not the notes' or an entry is not a sender, so a damaged list reads as
 * the owner's notes rather than marking the wrong one, and when the owner sent every note.
 */
function parsePromptFrom(value: unknown, notes: readonly string[] | undefined): ArtifactNoteSender[] | undefined {
  if (!Array.isArray(value) || notes === undefined || value.length !== notes.length) return undefined;
  if (!value.every(isNoteSender)) return undefined;
  return compactSenders(value);
}

/**
 * Whether the record names senders that do not fit its notes. The view shows such notes as the
 * owner's, but a rule for the design guide needs to know (`design-guide-commands.ts`), so the
 * record keeps the mark: a rewrite drops the damaged list, which would then read as "the owner
 * sent all".
 */
function sendersUnreadable(value: unknown, mark: unknown, notes: readonly string[] | undefined): boolean {
  if (notes === undefined) return false;
  if (mark === true) return true;
  return value !== undefined && !(Array.isArray(value) && value.length === notes.length && value.every(isNoteSender));
}

/** The senders as a record keeps them: undefined when the owner sent every note. */
function compactSenders(senders: readonly ArtifactNoteSender[]): ArtifactNoteSender[] | undefined {
  return senders.some((sender) => sender !== 'owner') ? [...senders] : undefined;
}

/** One waiting note and who sent it. */
interface PendingNote {
  text: string;
  from: ArtifactNoteSender;
}

/** A save's column, as a new version records it. */
function laneOf(input: { savedInLane?: string }): { savedInLane?: string } {
  return input.savedInLane ? { savedInLane: input.savedInLane } : {};
}

/** A record read back from disk, checked field by field. Null for anything that is not one. */
function parseRecord(text: string, taskId: string, artifactId: string): LocalArtifact | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch { // report-ok: a torn or hand-edited record reads as no artifact; the folder stays for the sweep
    return null;
  }
  if (!isRecord(value)) return null;
  if (value.id !== artifactId || value.taskId !== taskId) return null;
  if (typeof value.name !== 'string' || (value.kind !== 'page' && value.kind !== 'canvas')) return null;
  if (!Array.isArray(value.versions) || typeof value.nextVersion !== 'number' || !Number.isSafeInteger(value.nextVersion)) return null;
  const versions: LocalArtifactVersion[] = [];
  for (const version of value.versions) {
    // Only a number a folder can have: anything else would name no folder, or another one.
    if (!isRecord(version) || !isVersionNumber(version.number) || typeof version.savedAt !== 'string') continue;
    const prompt = parsePrompt(version.prompt);
    const promptFrom = parsePromptFrom(version.promptFrom, prompt);
    versions.push({
      number: version.number,
      savedAt: version.savedAt,
      bytes: typeof version.bytes === 'number' ? version.bytes : 0,
      ...(isViewerPdfFile(version.pdf) ? { pdf: version.pdf } : {}),
      ...(prompt ? { prompt } : {}),
      ...(promptFrom ? { promptFrom } : {}),
      ...(sendersUnreadable(version.promptFrom, version.promptFromUnknown, prompt) ? { promptFromUnknown: true as const } : {}),
      ...(typeof version.savedInLane === 'string' && version.savedInLane !== '' ? { savedInLane: version.savedInLane } : {}),
    });
  }
  versions.sort((left, right) => left.number - right.number);
  const original = isRecord(value.original) && isOriginalKind(value.original.kind)
    ? {
      kind: value.original.kind,
      ...(typeof value.original.url === 'string' ? { url: value.original.url } : {}),
      ...(typeof value.original.file === 'string' ? { file: value.original.file } : {}),
      ...(typeof value.original.readable === 'string' && isSafeRelativeFile(value.original.readable) ? { readable: value.original.readable } : {}),
      ...(value.original.captured === true ? { captured: true as const } : {}),
      ...(value.original.provisional === true ? { provisional: true as const } : {}),
      ...(value.original.standIn === true ? { standIn: true as const } : {}),
      bytes: typeof value.original.bytes === 'number' ? value.original.bytes : 0,
      savedAt: typeof value.original.savedAt === 'string' ? value.original.savedAt : now(),
    }
    : null;
  const pendingPrompt = parsePrompt(value.pendingPrompt);
  const pendingPromptFrom = parsePromptFrom(value.pendingPromptFrom, pendingPrompt);
  const published = parsePublished(value.published);
  return {
    id: artifactId,
    taskId,
    name: value.name,
    ...(value.nameChosen === true ? { nameChosen: true as const } : {}),
    kind: value.kind,
    original,
    versions,
    nextVersion: Math.max(value.nextVersion, (versions[versions.length - 1]?.number ?? 0) + 1),
    ...(pendingPrompt ? { pendingPrompt } : {}),
    ...(pendingPromptFrom ? { pendingPromptFrom } : {}),
    ...(sendersUnreadable(value.pendingPromptFrom, value.pendingPromptFromUnknown, pendingPrompt) ? { pendingPromptFromUnknown: true as const } : {}),
    ...(published ? { published } : {}),
    createdAt: typeof value.createdAt === 'string' ? value.createdAt : now(),
    updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : now(),
  };
}

/**
 * The checks every folder written to disk passes: plain relative paths, no file
 * twice (by a name Windows and macOS would read as the same file), the per-file
 * and whole-folder byte limits. Returns the set of paths.
 */
function checkFileInputs(files: readonly ArtifactFileInput[]): Set<string> {
  if (files.length > MAX_ARTIFACT_FILES) {
    throw new LocalArtifactRefusal(`The save holds ${files.length} files; one version holds at most ${MAX_ARTIFACT_FILES}.`);
  }
  let total = 0;
  const names = new Set<string>();
  const foldedNames = new Set<string>();
  for (const file of files) {
    if (!isSafeRelativeFile(file.path)) throw new LocalArtifactRefusal(`"${file.path}" is not a plain relative path inside the artifact folder.`);
    // A case-insensitive file system would write the second over the first.
    const folded = file.path.toLowerCase();
    if (foldedNames.has(folded)) throw new LocalArtifactRefusal(`"${file.path}" is in the save twice (names that differ only in case are one file on Windows and macOS).`);
    foldedNames.add(folded);
    names.add(file.path);
    if (!('bytes' in file)) continue;
    if (file.bytes.length > MAX_ARTIFACT_FILE_BYTES) {
      throw new LocalArtifactRefusal(`"${file.path}" is ${file.bytes.length} bytes; one file holds at most ${MAX_ARTIFACT_FILE_BYTES}.`);
    }
    total += file.bytes.length;
  }
  if (total > MAX_ARTIFACT_VERSION_BYTES) {
    throw new LocalArtifactRefusal(`The save is ${total} bytes; one version holds at most ${MAX_ARTIFACT_VERSION_BYTES}.`);
  }
  return names;
}

/** Check what one save holds, and say what kind it is. Throws a refusal naming what to fix. */
export function checkVersionFiles(files: readonly ArtifactFileInput[]): LocalArtifactKind {
  if (files.length === 0) throw new LocalArtifactRefusal('The save holds no files.');
  const names = checkFileInputs(files);
  const manifestFile = files.find((file) => file.path === CANVAS_MANIFEST_FILE);
  if (manifestFile) {
    if (!('bytes' in manifestFile)) throw new LocalArtifactRefusal(`${CANVAS_MANIFEST_FILE} is too large to be a canvas manifest.`);
    const parsed = parseCanvasManifest(manifestFile.bytes.toString('utf8'));
    if ('error' in parsed) throw new LocalArtifactRefusal(parsed.error);
    const missing = parsed.manifest.boards.filter((board) => !names.has(board.file)).map((board) => board.file);
    if (missing.length > 0) throw new LocalArtifactRefusal(`${CANVAS_MANIFEST_FILE} lists boards the folder does not hold: ${missing.join(', ')}.`);
    return 'canvas';
  }
  if (names.has(PAGE_ENTRY_FILE)) return 'page';
  throw new LocalArtifactRefusal(`The save needs an ${PAGE_ENTRY_FILE} (a page) or a ${CANVAS_MANIFEST_FILE} (a canvas) at its top.`);
}

function checkIds(taskId: string, artifactId?: string): void {
  if (!isArtifactTaskId(taskId)) throw new LocalArtifactRefusal('That task id is not one Kangentic made.');
  if (artifactId !== undefined && !isLocalArtifactId(artifactId)) {
    throw new LocalArtifactRefusal(`"${artifactId}" is not an artifact id. kangentic_artifact_list names each artifact's id.`);
  }
}

export interface SaveVersionInput {
  taskId: string;
  /** Omit to make a new artifact. */
  artifactId?: string;
  /** Required for a new artifact; renames an existing one when given. */
  name?: string;
  files: readonly ArtifactFileInput[];
  /**
   * The version this save's build is drawing (#1370 [47]): the save replaces it
   * instead of adding one, when it is still the artifact's latest. Anything else,
   * a deleted version or a newer one, makes a new version as usual. A function is
   * read inside the artifact's turn, after the copy: the owner's notes can close
   * the build while a large copy runs, and the save must not replace the version
   * they were written on.
   */
  replaceVersion?: number | (() => number | undefined);
  /** The id of the column the task is in now, kept on a new version as its `savedInLane`. */
  savedInLane?: string;
}

export interface SaveOriginalInput {
  taskId: string;
  name: string;
  kind: LocalArtifactOriginalKind;
  url?: string;
  /** What `original/` holds. Empty for a link kept as a link (Figma). */
  files: readonly ArtifactFileInput[];
  /** Which of `files` is the copy an agent reads, for a file it cannot read. */
  readable?: string;
  /** An agent captured these files, so a link's copy is never taken again over them. */
  captured?: true;
  /** The page may not be the one the link means, so any later copy replaces it. */
  provisional?: true;
}

export class LocalArtifactStore {
  constructor(private readonly fileSystem: ArtifactFs) {}

  get location(): ArtifactFs['location'] {
    return this.fileSystem.location;
  }

  taskFolder(taskId: string): string {
    checkIds(taskId);
    return this.fileSystem.join(this.fileSystem.root, taskId);
  }

  artifactFolder(taskId: string, artifactId: string): string {
    checkIds(taskId, artifactId);
    return this.fileSystem.join(this.fileSystem.root, taskId, artifactId);
  }

  /** The folder a version's or the Original's files are served from. */
  contentFolder(taskId: string, artifactId: string, version: number | 'original'): string {
    const folder = version === 'original' ? ORIGINAL_FOLDER : versionFolder(version);
    return this.fileSystem.join(this.artifactFolder(taskId, artifactId), folder);
  }

  private recordPath(taskId: string, artifactId: string): string {
    return this.fileSystem.join(this.artifactFolder(taskId, artifactId), ARTIFACT_RECORD_FILE);
  }

  async get(taskId: string, artifactId: string): Promise<LocalArtifact | null> {
    const bytes = await this.fileSystem.readFile(this.recordPath(taskId, artifactId), RECORD_MAX_BYTES);
    return bytes ? parseRecord(bytes.toString('utf8'), taskId, artifactId) : null;
  }

  /** Every artifact of a task, oldest first. */
  async list(taskId: string): Promise<LocalArtifact[]> {
    const entries = await this.fileSystem.listDir(this.taskFolder(taskId));
    if (!entries) return [];
    const artifactIds = entries.filter((entry) => entry.isDirectory && isLocalArtifactId(entry.name)).map((entry) => entry.name);
    // The records are read a few at a time: on a remote host each one is a round trip.
    const records = await mapInBatches(artifactIds, IO_CONCURRENCY, (artifactId) => this.get(taskId, artifactId));
    const artifacts = records.filter((artifact): artifact is LocalArtifact => artifact !== null);
    const unrecorded = artifactIds.filter((_artifactId, index) => records[index] === null);
    for (const artifactId of unrecorded) await this.removeAbandonedArtifact(taskId, artifactId);
    return artifacts.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  }

  /**
   * A folder with no record that holds nothing but the staging of a save no
   * longer running: a new artifact whose copy was cut off by a quit. Anything else
   * in it (a version, an Original) keeps the folder, since a torn record must not
   * cost the files beside it.
   */
  private async removeAbandonedArtifact(taskId: string, artifactId: string): Promise<void> {
    const folder = this.artifactFolder(taskId, artifactId);
    const entries = await this.fileSystem.listDir(folder);
    if (!entries) return;
    // A save still filling a staging folder here keeps the folder, even before its first file lands.
    if ([...stagingInFlight.values()].includes(folder)) return;
    if (entries.every((entry) => entry.isDirectory && isAbandonedStaging(entry.name))) await this.fileSystem.removeTree(folder);
  }

  /** A file of a version or of the Original, or null when it is not there. */
  async readFile(taskId: string, artifactId: string, version: number | 'original', relativePath: string): Promise<Buffer | null> {
    if (!isSafeRelativeFile(relativePath)) return null;
    const folder = this.contentFolder(taskId, artifactId, version);
    return this.fileSystem.readFile(this.fileSystem.join(folder, ...relativePath.split('/')), MAX_ARTIFACT_FILE_BYTES);
  }

  /** A file of a version or of the Original opened for ranged reads, at any size, or null when it is not there. */
  async openFile(taskId: string, artifactId: string, version: number | 'original', relativePath: string): Promise<ArtifactReadHandle | null> {
    if (!isSafeRelativeFile(relativePath)) return null;
    const folder = this.contentFolder(taskId, artifactId, version);
    return this.fileSystem.openRead(this.fileSystem.join(folder, ...relativePath.split('/')));
  }

  /** Every file of a version, by its path in it, to copy from where it is. Refused when the version's folder is gone. */
  async versionFiles(taskId: string, artifactId: string, version: number): Promise<{ path: string; source: ArtifactCopySource }[]> {
    return this.filesUnder(this.contentFolder(taskId, artifactId, version));
  }

  /**
   * Every file of a version with its size, and its SHA-256 where the machine that holds it hashes it
   * in the same ask (a host). A null hash is the caller's to work out. Refused when the version's folder is gone.
   */
  async versionListing(taskId: string, artifactId: string, version: number): Promise<ArtifactFileHash[]> {
    if (!this.fileSystem.hashTree) {
      const files = await this.versionFiles(taskId, artifactId, version);
      return files.map((file) => ({ path: file.path, size: file.source.size, hash: null }));
    }
    const listed = await this.fileSystem.hashTree(this.contentFolder(taskId, artifactId, version));
    if (listed === null) throw new LocalArtifactRefusal('That version is gone.');
    return listed;
  }

  private async filesUnder(root: string): Promise<{ path: string; source: ArtifactCopySource }[]> {
    const files: { path: string; source: ArtifactCopySource }[] = [];
    const walk = async (folder: string, prefix: string): Promise<void> => {
      const entries = await this.fileSystem.listDir(folder);
      if (entries === null) throw new LocalArtifactRefusal('That version is gone.');
      const found = await mapInBatches(entries.filter((entry) => !entry.isDirectory), IO_CONCURRENCY, async (entry) => {
        const filePath = this.fileSystem.join(folder, entry.name);
        const handle = await this.fileSystem.openRead(filePath);
        // A link, which no save writes, opens as nothing.
        if (!handle) return null;
        await handle.close();
        return { path: `${prefix}${entry.name}`, source: { place: this.fileSystem.location, path: filePath, size: handle.size } };
      });
      files.push(...found.filter((file) => file !== null));
      for (const entry of entries.filter((candidate) => candidate.isDirectory)) {
        await walk(this.fileSystem.join(folder, entry.name), `${prefix}${entry.name}/`);
      }
    };
    await walk(root, '');
    return files;
  }

  private async writeRecord(artifact: LocalArtifact): Promise<void> {
    await this.fileSystem.writeFile(this.recordPath(artifact.taskId, artifact.id), Buffer.from(`${JSON.stringify(artifact, null, 2)}\n`, 'utf8'));
  }

  private async writeInput(folder: string, file: ArtifactFileInput): Promise<number> {
    const target = this.fileSystem.join(folder, ...file.path.split('/'));
    if ('copyFrom' in file) return this.fileSystem.copyIn(target, file.copyFrom);
    await this.fileSystem.writeFile(target, file.bytes);
    return file.bytes.length;
  }

  /**
   * Rename `source` in as `parent/target`, replacing a folder already there. The old one is
   * renamed aside first and back again when the rename in fails, so a failure never leaves a
   * recorded version with half its files: on Windows a file the viewer is reading can refuse
   * the delete. An aside the delete leaves is a staging folder, which a save's sweep takes a
   * day later.
   */
  private async replaceFolder(source: string, parent: string, target: string): Promise<void> {
    const destination = this.fileSystem.join(parent, target);
    const existing = await this.fileSystem.listDir(destination);
    if (existing === null) {
      await this.fileSystem.renameFolder(source, destination);
      return;
    }
    const aside = this.fileSystem.join(parent, stagingName(`${target}.old`));
    await this.fileSystem.renameFolder(destination, aside);
    try {
      await this.fileSystem.renameFolder(source, destination);
    } catch (error) {
      // report-ok: the rename's own error is thrown next; a failed move back leaves the old files in the aside, swept later
      await this.fileSystem.renameFolder(aside, destination).catch(() => undefined);
      throw error;
    }
    // report-ok: the new files are in place; the aside is a staging folder the next save's sweep removes
    await this.fileSystem.removeTree(aside).catch(() => undefined);
  }

  /** Write `files` into a staging folder beside `target`, then rename it in whole. Returns its bytes. */
  private async writeFolder(parent: string, target: string, files: readonly ArtifactFileInput[]): Promise<number> {
    const staging = this.fileSystem.join(parent, stagingName(target));
    try {
      const sizes = await mapInBatches(files, IO_CONCURRENCY, (file) => this.writeInput(staging, file));
      await this.replaceFolder(staging, parent, target);
      return sizes.reduce((total, size) => total + size, 0);
    } catch (error) {
      await this.fileSystem.removeTree(staging).catch(() => undefined); // report-ok: the write's own error is thrown next
      throw error;
    }
  }

  /**
   * Write `files` into a new staging folder in `parent`, before the save takes its
   * turn, so a long copy (a video, a file sent to a host) never holds up the task's
   * other saves. It runs in a turn of its own, which a task delete still waits for.
   */
  private async stageFolder(taskId: string, parent: string, files: readonly ArtifactFileInput[], before?: () => Promise<void>): Promise<StagedFolder> {
    const staging = this.fileSystem.join(parent, stagingName('save'));
    stagingInFlight.set(staging, parent);
    let deletes = 0;
    try {
      const sizes = await inTurn(taskId, `+stage:${staging}`, async () => {
        // In the turn, so it runs after a task delete asked for first, and a delete asked for later waits for the copy.
        await before?.();
        deletes = taskDeleteCounts.get(taskId) ?? 0;
        return mapInBatches(files, IO_CONCURRENCY, (file) => this.writeInput(staging, file));
      });
      return { taskId, path: staging, bytes: sizes.reduce((total, size) => total + size, 0), deletes };
    } catch (error) {
      await this.discardStaged({ taskId, path: staging, bytes: 0, deletes });
      throw error;
    }
  }

  /** Rename a staged folder in as `target`, inside the save's turn. */
  private async placeStaged(staged: StagedFolder, parent: string, target: string): Promise<void> {
    if ((taskDeleteCounts.get(staged.taskId) ?? 0) !== staged.deletes) {
      throw new LocalArtifactRefusal('This task was deleted while the files were being saved.');
    }
    await this.replaceFolder(staged.path, parent, target);
    stagingInFlight.delete(staged.path);
  }

  /**
   * Whether the staged files are the ones `version` already holds, so a save can say it changed
   * nothing. Files are read only when every path and size agrees, and one difference ends it.
   */
  private async holdsSameFiles(staged: StagedFolder, parent: string, version: LocalArtifactVersion): Promise<boolean> {
    if (staged.bytes !== version.bytes || staged.bytes > MAX_COMPARED_BYTES) return false;
    try {
      const byPath = (files: { path: string; source: ArtifactCopySource }[]) => files.sort((first, second) => (first.path < second.path ? -1 : 1));
      const [incoming, saved] = await Promise.all([this.filesUnder(staged.path), this.filesUnder(this.fileSystem.join(parent, versionFolder(version.number)))]);
      byPath(incoming);
      byPath(saved);
      if (incoming.length !== saved.length) return false;
      if (incoming.some((file, index) => file.path !== saved[index].path || file.source.size !== saved[index].source.size)) return false;
      for (const [index, file] of incoming.entries()) {
        const [next, before] = await Promise.all([file, saved[index]].map((each) => this.fileSystem.readFile(each.source.path, MAX_ARTIFACT_FILE_BYTES)));
        if (!next || !before || !next.equals(before)) return false;
      }
      return true;
    } catch { // report-ok: the save goes on either way, and only loses the line that says nothing changed
      return false;
    }
  }

  private async discardStaged(staged: StagedFolder): Promise<void> {
    try {
      await this.fileSystem.removeTree(staged.path);
    } catch { // report-ok: the save's own error is what its caller receives; the next sweep clears what this left
    } finally {
      stagingInFlight.delete(staged.path);
    }
  }

  /** A new artifact's folder after a save of it failed: what it held is the failed save's alone. */
  private async discardNewArtifact(taskId: string, artifactId: string, staged: StagedFolder | null): Promise<void> {
    if (staged) await this.discardStaged(staged);
    // report-ok: the save's own error is what its caller receives. A folder left with no record lists as no artifact,
    // and a list removes it once it holds nothing but staging a day old (removeAbandonedArtifact).
    await this.fileSystem.removeTree(this.artifactFolder(taskId, artifactId)).catch(() => undefined);
  }

  /** Version folders on disk the record does not list: saves that never finished. */
  private async removeUnrecordedVersions(artifact: LocalArtifact): Promise<void> {
    const folder = this.artifactFolder(artifact.taskId, artifact.id);
    const entries = await this.fileSystem.listDir(folder);
    if (!entries) return;
    const recorded = new Set(artifact.versions.map((version) => version.number));
    for (const entry of entries) {
      const number = versionOfFolder(entry.name);
      const staging = this.fileSystem.join(folder, entry.name);
      const unfinished = (number !== null && !recorded.has(number)) || (isAbandonedStaging(entry.name) && !stagingInFlight.has(staging));
      if (entry.isDirectory && unfinished) await this.fileSystem.removeTree(this.fileSystem.join(folder, entry.name));
    }
  }

  /** The refusal for a task already holding the most artifacts it may, read inside the create turn. */
  private async refuseWhenFull(taskId: string, advice: string): Promise<void> {
    const existing = await this.list(taskId);
    if (existing.length >= MAX_TASK_LOCAL_ARTIFACTS) {
      throw new LocalArtifactRefusal(`This task already has ${existing.length} artifacts, the most one task holds.${advice}`);
    }
  }

  /**
   * Save a new version: a new artifact when `artifactId` is omitted. With
   * `replaceVersion` naming the latest version, the save replaces that version's
   * files instead, and `replaced` says so. `unchanged` says the files are the ones
   * the version before this save already held.
   */
  async saveVersion(input: SaveVersionInput): Promise<{ artifact: LocalArtifact; version: number; created: boolean; replaced: boolean; unchanged: boolean }> {
    checkIds(input.taskId, input.artifactId);
    const kind = checkVersionFiles(input.files);
    const pdfFile = savedPdf(input.files);
    const pdf = pdfFile !== null ? { pdf: pdfFile } : {};
    const name = input.name === undefined ? null : cleanArtifactName(input.name);
    if (input.name !== undefined && name === null) throw new LocalArtifactRefusal('The name is empty. Give the artifact a short name.');

    if (input.artifactId === undefined) {
      if (name === null) throw new LocalArtifactRefusal('A new artifact needs a name.');
      const artifactId = newArtifactId();
      const folder = this.artifactFolder(input.taskId, artifactId);
      const staged = await this.stageFolder(input.taskId, folder, input.files);
      // One task's creates share one turn, so the count read here is still true at
      // the write, and a task delete never runs between them.
      return inTurn(input.taskId, CREATE_TURN, async () => {
        await this.refuseWhenFull(input.taskId, ' Save a new version of one of them, or ask the owner to delete one.');
        await this.placeStaged(staged, folder, versionFolder(1));
        const bytes = staged.bytes;
        const savedAt = now();
        const artifact: LocalArtifact = {
          id: artifactId,
          taskId: input.taskId,
          name,
          kind,
          original: null,
          versions: [{ number: 1, savedAt, bytes, ...pdf, ...laneOf(input) }],
          nextVersion: 2,
          createdAt: savedAt,
          updatedAt: savedAt,
        };
        await this.writeRecord(artifact);
        return { artifact, version: 1, created: true, replaced: false, unchanged: false };
      }).catch(async (error: unknown) => {
        await this.discardNewArtifact(input.taskId, artifactId, staged);
        throw error;
      });
    }

    const artifactId = input.artifactId;
    const missing = () => new LocalArtifactRefusal(`This task has no artifact ${artifactId}. kangentic_artifact_list names its artifacts; omit artifactId to make a new one.`);
    const folder = this.artifactFolder(input.taskId, artifactId);
    // Checked before the copy, so a wrong id never makes a folder; checked again in the turn.
    const staged = await this.stageFolder(input.taskId, folder, input.files, async () => {
      if (!(await this.get(input.taskId, artifactId))) throw missing();
    });
    return inTurn(input.taskId, artifactId, async () => {
      const current = await this.get(input.taskId, artifactId);
      if (!current) throw missing();
      await this.removeUnrecordedVersions(current);
      const latest = current.versions[current.versions.length - 1] ?? null;
      const unchanged = latest !== null && await this.holdsSameFiles(staged, folder, latest);
      // Read after the comparison: notes that reach the agent while it runs still close the build.
      const replaceVersion = typeof input.replaceVersion === 'function' ? input.replaceVersion() : input.replaceVersion;
      if (latest && replaceVersion === latest.number) {
        // The build's own version: its files are replaced whole, as a save places any version.
        await this.placeStaged(staged, folder, versionFolder(latest.number));
        const savedAt = now();
        const { pdf: _earlierPdf, ...kept } = latest;
        const artifact: LocalArtifact = {
          ...current,
          ...(name !== null ? { name, nameChosen: true as const } : {}),
          kind,
          versions: [...current.versions.slice(0, -1), { ...kept, savedAt, bytes: staged.bytes, ...pdf }],
          updatedAt: savedAt,
        };
        await this.writeRecord(artifact);
        return { artifact, version: latest.number, created: false, replaced: true, unchanged };
      }
      const number = current.nextVersion;
      if (!isVersionNumber(number)) throw new LocalArtifactRefusal('This artifact has had as many versions as one may. Save a new artifact instead.');
      await this.placeStaged(staged, folder, versionFolder(number));
      const bytes = staged.bytes;
      const savedAt = now();
      // The notes and who sent each move to the new version together, so the two lists stay in step.
      const { pendingPrompt: prompt, pendingPromptFrom: promptFrom, pendingPromptFromUnknown: promptFromUnknown, ...rest } = current;
      const artifact: LocalArtifact = {
        ...rest,
        ...(name !== null ? { name, nameChosen: true as const } : {}),
        kind,
        versions: [...current.versions, {
          number,
          savedAt,
          bytes,
          ...pdf,
          ...(prompt ? { prompt } : {}),
          ...(prompt && promptFrom ? { promptFrom } : {}),
          ...(prompt && promptFromUnknown ? { promptFromUnknown } : {}),
          ...laneOf(input),
        }],
        nextVersion: number + 1,
        updatedAt: savedAt,
      };
      await this.writeRecord(artifact);
      return { artifact, version: number, created: false, replaced: false, unchanged };
    }).catch(async (error: unknown) => {
      await this.discardStaged(staged);
      throw error;
    });
  }

  /** Start an artifact from what a person brought: a file, or a link saved as a page. */
  async saveOriginal(input: SaveOriginalInput): Promise<LocalArtifact> {
    return this.commitOriginal(await this.stageOriginal(input));
  }

  /**
   * Copy a new Original's files in, before any lock or turn: a large file can take
   * minutes to copy, or to send to a host, and nothing else of the task waits on it.
   * `commitOriginal` makes it an artifact; `discardOriginal` throws it away.
   */
  async stageOriginal(input: SaveOriginalInput): Promise<StagedOriginal> {
    checkIds(input.taskId);
    const name = cleanArtifactName(input.name);
    if (name === null) throw new LocalArtifactRefusal('The name is empty.');
    checkFileInputs(input.files);
    const artifactId = newArtifactId();
    const staged = input.files.length > 0 ? await this.stageFolder(input.taskId, this.artifactFolder(input.taskId, artifactId), input.files) : null;
    return { input, name, artifactId, staged };
  }

  async discardOriginal(staged: StagedOriginal): Promise<void> {
    await this.discardNewArtifact(staged.input.taskId, staged.artifactId, staged.staged);
  }

  async commitOriginal(stagedOriginal: StagedOriginal): Promise<LocalArtifact> {
    const { input, name, artifactId, staged } = stagedOriginal;
    return inTurn(input.taskId, CREATE_TURN, async () => {
      await this.refuseWhenFull(input.taskId, '');
      const folder = this.artifactFolder(input.taskId, artifactId);
      if (staged) await this.placeStaged(staged, folder, ORIGINAL_FOLDER);
      const bytes = staged?.bytes ?? 0;
      const savedAt = now();
      const artifact: LocalArtifact = {
        id: artifactId,
        taskId: input.taskId,
        name,
        // What v1 will be. The agent's first save says for sure.
        kind: 'page',
        original: {
          kind: input.kind,
          ...(input.url ? { url: input.url } : {}),
          ...(input.files[0] ? { file: input.files[0].path } : {}),
          ...(input.readable && input.files.some((file) => file.path === input.readable) ? { readable: input.readable } : {}),
          ...(input.captured ? { captured: true as const } : {}),
          ...(input.provisional ? { provisional: true as const } : {}),
          bytes,
          savedAt,
        },
        versions: [],
        nextVersion: 1,
        createdAt: savedAt,
        updatedAt: savedAt,
      };
      await this.writeRecord(artifact);
      return artifact;
    }).catch(async (error: unknown) => {
      await this.discardNewArtifact(input.taskId, artifactId, staged);
      throw error;
    });
  }

  /**
   * Take a link's Original again: what the page shows now replaces what it
   * showed before (#1370 [41]). Only while the artifact has no version: once v1
   * exists, it was built from the Original as it stood, so that copy stays, and
   * deleting every version lets it refresh again. Checked inside the artifact's
   * turn, so an agent's save that lands first wins. `retaken` says which. Never
   * over an Original an agent captured: the page it saw may need a sign-in or a
   * click this load would not have. And a `provisional` copy (it may be a sign-in
   * that lapsed) replaces only another one or a stand-in, never a copy known to be
   * the link's own page, so opening the view loses nothing. Any copy taken over a
   * stand-in clears its mark: the link has been copied now.
   * The artifact's `updatedAt` stays: a copy taken again is no new work, and the
   * overview orders and labels cards by it. `name` renames it too, unless a person
   * or an agent already named it (`nameChosen`); `renamed` says whether it did.
   */
  async retakeOriginal(
    taskId: string,
    artifactId: string,
    files: readonly ArtifactFileInput[],
    givenName?: string,
    provisional = false,
  ): Promise<{ artifact: LocalArtifact; retaken: boolean; renamed: boolean }> {
    checkIds(taskId, artifactId);
    checkFileInputs(files);
    const name = givenName === undefined ? null : cleanArtifactName(givenName);
    return inTurn(taskId, artifactId, async () => {
      const current = await this.get(taskId, artifactId);
      if (!current) throw new LocalArtifactRefusal('That artifact is already gone.');
      if (!current.original?.url || current.original.captured || current.versions.length > 0 || files.length === 0) {
        return { artifact: current, retaken: false, renamed: false };
      }
      const { standIn: heldStandIn, provisional: heldProvisional, ...held } = current.original;
      if (provisional && !heldStandIn && !heldProvisional) return { artifact: current, retaken: false, renamed: false };
      const bytes = await this.writeFolder(this.artifactFolder(taskId, artifactId), ORIGINAL_FOLDER, files);
      const renamed = name !== null && !current.nameChosen && name !== current.name;
      const artifact: LocalArtifact = {
        ...current,
        ...(renamed ? { name } : {}),
        original: { ...held, ...(provisional ? { provisional: true as const } : {}), file: files[0].path, bytes, savedAt: now() },
      };
      await this.writeRecord(artifact);
      return { artifact, retaken: true, renamed };
    });
  }

  /**
   * Keep notes the owner sent until the next new version takes them. Kept in the record, so a
   * restart between the two keeps them. The artifact itself did not change.
   */
  async addPendingPrompt(taskId: string, artifactId: string, notes: readonly string[], from: ArtifactNoteSender = 'owner'): Promise<void> {
    const added = notes.map((text) => ({ text, from }));
    await this.changePendingPrompt(taskId, artifactId, (pending) => [...pending, ...added].slice(-MAX_PENDING_PROMPTS));
  }

  /** Take back notes whose send failed. Notes a save has already taken stay with its version. */
  async dropPendingPrompt(taskId: string, artifactId: string, notes: readonly string[], from: ArtifactNoteSender = 'owner'): Promise<void> {
    await this.changePendingPrompt(taskId, artifactId, (pending) => {
      for (let start = pending.length - notes.length; start >= 0; start -= 1) {
        const matches = notes.every((note, index) => pending[start + index].text === note && pending[start + index].from === from);
        if (matches) return [...pending.slice(0, start), ...pending.slice(start + notes.length)];
      }
      return pending;
    });
  }

  /**
   * Change the waiting notes as pairs of text and sender, so the record's two lists can never
   * fall out of step. A record written before senders were kept reads as the owner's notes.
   */
  private async changePendingPrompt(taskId: string, artifactId: string, change: (pending: PendingNote[]) => PendingNote[]): Promise<void> {
    checkIds(taskId, artifactId);
    await inTurn(taskId, artifactId, async () => {
      const current = await this.get(taskId, artifactId);
      if (!current) return;
      const { pendingPrompt: beforeText, pendingPromptFrom: beforeFrom, pendingPromptFromUnknown, ...rest } = current;
      const before = (beforeText ?? []).map((text, index) => ({ text, from: beforeFrom?.[index] ?? 'owner' as const }));
      const after = change(before);
      if (after.length === 0) {
        await this.writeRecord(rest);
        return;
      }
      const pendingPromptFrom = compactSenders(after.map((note) => note.from));
      await this.writeRecord({
        ...rest,
        pendingPrompt: after.map((note) => note.text),
        ...(pendingPromptFrom ? { pendingPromptFrom } : {}),
        ...(pendingPromptFromUnknown ? { pendingPromptFromUnknown } : {}),
      });
    });
  }

  /**
   * Keep where the Design agent published the artifact (#1370 [85]). The artifact itself did not
   * change, so `updatedAt` stays: a publish never reorders the card menu or resets its age.
   * Null when the artifact is gone.
   */
  async setPublished(taskId: string, artifactId: string, published: LocalArtifactPublished): Promise<LocalArtifact | null> {
    checkIds(taskId, artifactId);
    return inTurn(taskId, artifactId, async () => {
      const current = await this.get(taskId, artifactId);
      if (!current) return null;
      const artifact: LocalArtifact = { ...current, published };
      await this.writeRecord(artifact);
      return artifact;
    });
  }

  /**
   * Give the artifact a new name, the card's title. Its versions are untouched, so `updatedAt`
   * stays and the card keeps its place. The name is chosen from then on, so a retake of a
   * link's copy keeps it. Null when the artifact is gone.
   */
  async rename(taskId: string, artifactId: string, givenName: string): Promise<LocalArtifact | null> {
    checkIds(taskId, artifactId);
    const name = cleanArtifactName(givenName);
    if (name === null) throw new LocalArtifactRefusal('The name is empty. Give the artifact a short name.');
    return inTurn(taskId, artifactId, async () => {
      const current = await this.get(taskId, artifactId);
      if (!current) return null;
      const artifact: LocalArtifact = { ...current, name, nameChosen: true };
      await this.writeRecord(artifact);
      return artifact;
    });
  }

  /** Delete some versions. The record lists what is left; the numbers never come back. */
  async deleteVersions(taskId: string, artifactId: string, numbers: readonly number[]): Promise<LocalArtifact> {
    checkIds(taskId, artifactId);
    // A number that names no version folder would name another path to remove.
    const invalid = numbers.find((number) => !isVersionNumber(number));
    if (invalid !== undefined) throw new LocalArtifactRefusal('That version is gone.');
    return inTurn(taskId, artifactId, async () => {
      const current = await this.get(taskId, artifactId);
      if (!current) throw new LocalArtifactRefusal('That artifact is already gone.');
      const doomed = new Set(numbers);
      const artifact: LocalArtifact = { ...current, versions: current.versions.filter((version) => !doomed.has(version.number)), updatedAt: now() };
      // The record first: a version folder left behind by a failed removal is an
      // unrecorded one, which the next save clears.
      await this.writeRecord(artifact);
      const folder = this.artifactFolder(taskId, artifactId);
      for (const number of doomed) await this.fileSystem.removeTree(this.fileSystem.join(folder, versionFolder(number)));
      return artifact;
    });
  }

  async deleteArtifact(taskId: string, artifactId: string): Promise<void> {
    checkIds(taskId, artifactId);
    await inTurn(taskId, artifactId, () => this.fileSystem.removeTree(this.artifactFolder(taskId, artifactId)));
  }

  /**
   * Everything a task has, when the task is deleted. Runs after every write of
   * the task already started, and holds back any that starts while it runs
   * (`inTurn`), so no save can put the folder back mid-delete.
   */
  async deleteTask(taskId: string): Promise<void> {
    checkIds(taskId);
    const started = [...(taskWrites.get(taskId) ?? []), taskDeletes.get(taskId) ?? Promise.resolve()];
    const run = Promise.allSettled(started).then(() => {
      taskDeleteCounts.set(taskId, (taskDeleteCounts.get(taskId) ?? 0) + 1);
      return this.fileSystem.removeTree(this.taskFolder(taskId));
    });
    // report-ok: only the delete's end is kept for later writes to wait on; this method's caller receives the error itself.
    const settled = run.then(() => undefined, () => undefined);
    taskDeletes.set(taskId, settled);
    void settled.then(() => {
      if (taskDeletes.get(taskId) === settled) taskDeletes.delete(taskId);
    });
    await run;
  }

  /** Bytes a version or the Original holds on disk, for the delete modal. */
  async contentBytes(taskId: string, artifactId: string, version: number | 'original'): Promise<number> {
    return this.fileSystem.treeBytes(this.contentFolder(taskId, artifactId, version));
  }
}
