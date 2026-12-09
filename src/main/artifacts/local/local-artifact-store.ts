/**
 * A task's local artifacts on disk (#1370), on this computer or a remote
 * project's host (`ArtifactFs`).
 *
 * Every save is a new `v<N>/` folder that never changes, written into a staging
 * folder and renamed in whole, so a reader never sees half a version. The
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
} from '../../../shared/canvas-manifest';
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
  versionFolder,
  versionOfFolder,
} from '../../../shared/local-artifacts';
import type {
  LocalArtifact,
  LocalArtifactKind,
  LocalArtifactOriginalKind,
  LocalArtifactVersion,
} from '../../../shared/types';
import { RefusalError } from '../../../shared/refusal';
import { mapInBatches, stagingName, type ArtifactFs } from './artifact-fs';

/** One file of a save, by its path inside the version folder. */
export interface ArtifactFileInput {
  path: string;
  bytes: Buffer;
}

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
    versions.push({ number: version.number, savedAt: version.savedAt, bytes: typeof version.bytes === 'number' ? version.bytes : 0 });
  }
  versions.sort((left, right) => left.number - right.number);
  const original = isRecord(value.original) && isOriginalKind(value.original.kind)
    ? {
      kind: value.original.kind,
      ...(typeof value.original.url === 'string' ? { url: value.original.url } : {}),
      ...(typeof value.original.file === 'string' ? { file: value.original.file } : {}),
      ...(typeof value.original.readable === 'string' && isSafeRelativeFile(value.original.readable) ? { readable: value.original.readable } : {}),
      bytes: typeof value.original.bytes === 'number' ? value.original.bytes : 0,
      savedAt: typeof value.original.savedAt === 'string' ? value.original.savedAt : now(),
    }
    : null;
  return {
    id: artifactId,
    taskId,
    name: value.name,
    kind: value.kind,
    original,
    versions,
    nextVersion: Math.max(value.nextVersion, (versions[versions.length - 1]?.number ?? 0) + 1),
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
    return artifacts.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  }

  /** A file of a version or of the Original, or null when it is not there. */
  async readFile(taskId: string, artifactId: string, version: number | 'original', relativePath: string): Promise<Buffer | null> {
    if (!isSafeRelativeFile(relativePath)) return null;
    const folder = this.contentFolder(taskId, artifactId, version);
    return this.fileSystem.readFile(this.fileSystem.join(folder, ...relativePath.split('/')), MAX_ARTIFACT_FILE_BYTES);
  }

  private async writeRecord(artifact: LocalArtifact): Promise<void> {
    await this.fileSystem.writeFile(this.recordPath(artifact.taskId, artifact.id), Buffer.from(`${JSON.stringify(artifact, null, 2)}\n`, 'utf8'));
  }

  /** Write `files` into a staging folder beside `target`, then rename it in whole. Returns its bytes. */
  private async writeFolder(parent: string, target: string, files: readonly ArtifactFileInput[]): Promise<number> {
    const staging = this.fileSystem.join(parent, stagingName(target));
    try {
      await mapInBatches(files, IO_CONCURRENCY, (file) => this.fileSystem.writeFile(this.fileSystem.join(staging, ...file.path.split('/')), file.bytes));
      await this.fileSystem.removeTree(this.fileSystem.join(parent, target));
      await this.fileSystem.renameFolder(staging, this.fileSystem.join(parent, target));
      return files.reduce((total, file) => total + file.bytes.length, 0);
    } catch (error) {
      await this.fileSystem.removeTree(staging).catch(() => undefined); // report-ok: the write's own error is thrown next
      throw error;
    }
  }

  /** Version folders on disk the record does not list: saves that never finished. */
  private async removeUnrecordedVersions(artifact: LocalArtifact): Promise<void> {
    const folder = this.artifactFolder(artifact.taskId, artifact.id);
    const entries = await this.fileSystem.listDir(folder);
    if (!entries) return;
    const recorded = new Set(artifact.versions.map((version) => version.number));
    for (const entry of entries) {
      const number = versionOfFolder(entry.name);
      const unfinished = (number !== null && !recorded.has(number)) || /^\..*\.staging-[0-9a-f]+$/.test(entry.name);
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

  /** Save a new version: a new artifact when `artifactId` is omitted. */
  async saveVersion(input: SaveVersionInput): Promise<{ artifact: LocalArtifact; version: number; created: boolean }> {
    checkIds(input.taskId, input.artifactId);
    const kind = checkVersionFiles(input.files);
    const name = input.name === undefined ? null : cleanArtifactName(input.name);
    if (input.name !== undefined && name === null) throw new LocalArtifactRefusal('The name is empty. Give the artifact a short name.');

    if (input.artifactId === undefined) {
      if (name === null) throw new LocalArtifactRefusal('A new artifact needs a name.');
      const artifactId = newArtifactId();
      // One task's creates share one turn, so the count read here is still true at
      // the write, and a task delete never runs between them.
      return inTurn(input.taskId, CREATE_TURN, async () => {
        await this.refuseWhenFull(input.taskId, ' Save a new version of one of them, or ask the owner to delete one.');
        const folder = this.artifactFolder(input.taskId, artifactId);
        const bytes = await this.writeFolder(folder, versionFolder(1), input.files);
        const savedAt = now();
        const artifact: LocalArtifact = {
          id: artifactId,
          taskId: input.taskId,
          name,
          kind,
          original: null,
          versions: [{ number: 1, savedAt, bytes }],
          nextVersion: 2,
          createdAt: savedAt,
          updatedAt: savedAt,
        };
        await this.writeRecord(artifact);
        return { artifact, version: 1, created: true };
      });
    }

    const artifactId = input.artifactId;
    return inTurn(input.taskId, artifactId, async () => {
      const current = await this.get(input.taskId, artifactId);
      if (!current) throw new LocalArtifactRefusal(`This task has no artifact ${artifactId}. kangentic_artifact_list names its artifacts; omit artifactId to make a new one.`);
      await this.removeUnrecordedVersions(current);
      const number = current.nextVersion;
      if (!isVersionNumber(number)) throw new LocalArtifactRefusal('This artifact has had as many versions as one may. Save a new artifact instead.');
      const folder = this.artifactFolder(input.taskId, artifactId);
      const bytes = await this.writeFolder(folder, versionFolder(number), input.files);
      const savedAt = now();
      const artifact: LocalArtifact = {
        ...current,
        name: name ?? current.name,
        kind,
        versions: [...current.versions, { number, savedAt, bytes }],
        nextVersion: number + 1,
        updatedAt: savedAt,
      };
      await this.writeRecord(artifact);
      return { artifact, version: number, created: false };
    });
  }

  /** Start an artifact from what a person brought: a file, or a link saved as a page. */
  async saveOriginal(input: SaveOriginalInput): Promise<LocalArtifact> {
    checkIds(input.taskId);
    const name = cleanArtifactName(input.name);
    if (name === null) throw new LocalArtifactRefusal('The name is empty.');
    checkFileInputs(input.files);
    const artifactId = newArtifactId();
    return inTurn(input.taskId, CREATE_TURN, async () => {
      await this.refuseWhenFull(input.taskId, '');
      const folder = this.artifactFolder(input.taskId, artifactId);
      const bytes = input.files.length > 0 ? await this.writeFolder(folder, ORIGINAL_FOLDER, input.files) : 0;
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
    });
  }

  /**
   * Take a link's Original again: what the page shows now replaces what it
   * showed before (#1370 [41]). Only while the artifact has no version: once v1
   * exists, it was built from the Original as it stood, so that copy stays, and
   * deleting every version lets it refresh again. Checked inside the artifact's
   * turn, so an agent's save that lands first wins. `retaken` says which.
   * The artifact's `updatedAt` stays: a copy taken again is no new work, and the
   * overview orders and labels cards by it.
   */
  async retakeOriginal(taskId: string, artifactId: string, files: readonly ArtifactFileInput[]): Promise<{ artifact: LocalArtifact; retaken: boolean }> {
    checkIds(taskId, artifactId);
    checkFileInputs(files);
    return inTurn(taskId, artifactId, async () => {
      const current = await this.get(taskId, artifactId);
      if (!current) throw new LocalArtifactRefusal('That artifact is already gone.');
      if (!current.original?.url || current.versions.length > 0 || files.length === 0) return { artifact: current, retaken: false };
      const bytes = await this.writeFolder(this.artifactFolder(taskId, artifactId), ORIGINAL_FOLDER, files);
      const artifact: LocalArtifact = {
        ...current,
        original: { ...current.original, file: files[0].path, bytes, savedAt: now() },
      };
      await this.writeRecord(artifact);
      return { artifact, retaken: true };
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
    const run = Promise.allSettled(started).then(() => this.fileSystem.removeTree(this.taskFolder(taskId)));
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
