/**
 * The files a Publish puts on the web, written into the task's drawing folder on the machine its
 * agent runs on. Kangentic makes every one of them, so the agent copies nothing: a page is
 * its version's own files, and a canvas is the host's canvas when each board can be drawn there,
 * else one page with every board on it. Never a list of links.
 */

import { randomBytes } from 'node:crypto';
import type { WebContents } from 'electron';
import type { ArtifactPublishing, FlatBoard, PublishCalls, PublishFile } from '../../agent/shared/artifact-publishing';
import { beforeBodyEnd, boardHeightReporter } from '../../../artifact-viewer/board-height-reporter';
import { withArtifactStillPage } from '../../browser/browser-lane-manager';
import { RefusalError } from '../../../shared/error-reporting/refusal';
import { CANVAS_MANIFEST_FILE, PAGE_ENTRY_FILE, parseCanvasManifest, type CanvasBoard } from '../../../shared/artifacts/canvas-manifest';
import { versionRevision } from '../../../shared/artifacts/local-artifacts';
import type { LocalArtifact, LocalArtifactPublishedForm } from '../../../shared/types';
import { mapInBatches, type ArtifactCopySource, type ArtifactFs } from './artifact-fs';
import { inCaptureOrder } from './artifact-still';
import { readBoards, type ReadBoard } from './drawn-boards';
import { flatBoard } from './flat-board';
import type { LocalArtifactStore } from './local-artifact-store';
import { DRAWINGS_FOLDER, PUBLISH_FOLDER_SUFFIX } from '../drawing-folder';
import { STACKED_BOARDS_FOLDER, stackedPage } from './stacked-page';

export const BOARDS_NOT_DRAWN = 'The boards could not be drawn. Try Publish again.';

/** The hidden page the boards are read in: as wide as a card's picture is drawn. */
const READ_PAGE = { width: 1280, height: 700 };
const COPY_CONCURRENCY = 4;

/** A file to publish: made here, or one of the version's, copied as it is. */
type BuiltFile = PublishFile | { path: string; source: ArtifactCopySource };

export interface PublishBuild {
  form: LocalArtifactPublishedForm;
  /** Every file, by its path in the folder. */
  files: string[];
  /** The page this updates in place, or null for a new one. */
  previousUrl: string | null;
  calls: PublishCalls;
}

export interface PublishBuildInput {
  artifact: LocalArtifact;
  version: number;
  store: LocalArtifactStore;
  publishing: ArtifactPublishing;
  /** The drawings folder of where the agent runs (`drawingsFsFor`). */
  drawings: ArtifactFs;
  /** Where the viewer page serves this artifact. */
  viewerUrl: () => Promise<(query: Record<string, string>) => string>;
  /** A page an earlier try made and did not finish filling, which this one fills instead of leaving it behind. */
  unfinished: { url: string; form: LocalArtifactPublishedForm; files: string[] } | null;
  /** Reads the boards the page shows. A test hands in its own. */
  read?: (url: string, work: (guest: WebContents) => Promise<ReadBoard[] | null>) => Promise<ReadBoard[] | null>;
}

function sizeOf(file: BuiltFile): number {
  return 'bytes' in file ? file.bytes.length : file.source.size;
}

/** The boards of a canvas version, or a refusal: a save checks the manifest, so one that does not read is damage. */
async function boardsOf(input: PublishBuildInput): Promise<CanvasBoard[]> {
  const bytes = await input.store.readFile(input.artifact.taskId, input.artifact.id, input.version, CANVAS_MANIFEST_FILE);
  const parsed = bytes ? parseCanvasManifest(bytes.toString('utf8')) : { error: `${CANVAS_MANIFEST_FILE} is missing.` };
  if ('error' in parsed) throw new RefusalError(`v${input.version} cannot be published: ${parsed.error}`);
  return parsed.manifest.boards;
}

async function readDrawnBoards(input: PublishBuildInput, boards: readonly CanvasBoard[], nonce: string): Promise<ReadBoard[]> {
  const savedAt = input.artifact.versions.find((entry) => entry.number === input.version)?.savedAt ?? '';
  const revision = versionRevision(savedAt);
  const urlFor = await input.viewerUrl();
  const url = urlFor({ v: String(input.version), ...(revision ? { r: revision } : {}), still: '1' });
  const read = input.read ?? ((address, work) => inCaptureOrder(() => withArtifactStillPage({ url: address, ...READ_PAGE }, work)));
  const drawn = await read(url, (guest) => readBoards(guest, boards.length, nonce));
  if (!drawn) throw new RefusalError(BOARDS_NOT_DRAWN);
  return drawn;
}

async function canvasBuild(input: PublishBuildInput): Promise<{ form: LocalArtifactPublishedForm; files: BuiltFile[] }> {
  const { artifact, version, store, publishing } = input;
  const boards = await boardsOf(input);
  const nonce = randomBytes(8).toString('hex');
  const drawn = await readDrawnBoards(input, boards, nonce);

  // A host cannot turn a page into a canvas, so one already published as a page stays one and keeps its link.
  const staysPage = (artifact.published ?? input.unfinished)?.form === 'page';
  if (publishing.canvasFiles && !staysPage) {
    const flat: FlatBoard[] = [];
    for (const [index, board] of boards.entries()) {
      const copied = await flatBoard({
        title: board.title,
        width: board.width,
        read: drawn[index],
        nonce,
        readFile: (file) => store.readFile(artifact.taskId, artifact.id, version, file),
      });
      if (!copied) break;
      flat.push(copied);
    }
    const files = flat.length === boards.length ? publishing.canvasFiles(artifact.name, flat) : null;
    if (files) return { form: 'canvas', files };
  }

  const page = stackedPage(artifact.name, boards.map((board, index) => ({ ...board, height: drawn[index].height })));
  const own = await store.versionFiles(artifact.taskId, artifact.id, version);
  const boardFiles = new Set(boards.map((board) => board.file));
  const files = await mapInBatches(own.filter((file) => file.path !== CANVAS_MANIFEST_FILE), COPY_CONCURRENCY, async (file): Promise<BuiltFile> => {
    const target = `${STACKED_BOARDS_FOLDER}/${file.path}`;
    const html = boardFiles.has(file.path) ? await store.readFile(artifact.taskId, artifact.id, version, file.path) : null;
    return html
      ? { path: target, bytes: Buffer.from(beforeBodyEnd(html.toString('utf8'), boardHeightReporter('*', { gestures: false })), 'utf8') }
      : { ...file, path: target };
  });
  return { form: 'page', files: [{ path: PAGE_ENTRY_FILE, bytes: Buffer.from(page, 'utf8') }, ...files] };
}

/** Write the publish folder afresh, an earlier publish's cleared with it, and say which calls upload it. */
export async function buildPublish(input: PublishBuildInput): Promise<PublishBuild> {
  const { artifact, version, store, publishing, drawings } = input;
  const { form, files } = artifact.kind === 'canvas'
    ? await canvasBuild(input)
    : { form: 'page' as const, files: await store.versionFiles(artifact.taskId, artifact.id, version) as BuiltFile[] };

  const tooLarge = files.find((file) => sizeOf(file) > publishing.limits.fileBytes);
  if (tooLarge) {
    const megabytes = Math.floor(publishing.limits.fileBytes / (1024 * 1024));
    throw new RefusalError(`${tooLarge.path} is too large to publish. A published file holds up to ${megabytes} MB.`);
  }

  const publishFolder = `${artifact.taskId}${PUBLISH_FOLDER_SUFFIX}`;
  // Named after what it holds: told to upload from the folder of an earlier publish, an agent took
  // it for that one's files and refused.
  const versionFolder = `${artifact.id}-v${version}`;
  await drawings.removeTree(drawings.join(drawings.root, publishFolder));
  const folder = drawings.join(drawings.root, publishFolder, versionFolder);
  await mapInBatches(files, COPY_CONCURRENCY, async (file) => {
    const target = drawings.join(folder, ...file.path.split('/'));
    if ('bytes' in file) await drawings.writeFile(target, file.bytes);
    else await drawings.copyIn(target, file.source);
  });

  const paths = files.map((file) => file.path);
  const held = new Set(paths);
  // A page from before the form was recorded says none: it is a list of links or a copy of one page, and stays as it is.
  const earlier = [artifact.published, input.unfinished].find((page) => page?.form === form);
  const previous = earlier ? { url: earlier.url, removedFiles: (earlier.files ?? []).filter((file) => !held.has(file)) } : null;
  const calls = publishing.calls({
    form,
    folder: `.kangentic/${DRAWINGS_FOLDER}/${publishFolder}/${versionFolder}`,
    title: artifact.name,
    files: files.map((file) => ({ path: file.path, bytes: sizeOf(file) })),
    previous,
  });
  return { form, files: paths, previousUrl: previous?.url ?? null, calls };
}
