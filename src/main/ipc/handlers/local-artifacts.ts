/**
 * The Artifacts view's IPC (#1370): list a task's local artifacts, the URLs to
 * load one from, and the three deletes. Every call names the project the user
 * acted in ([[project-scoped-ipc]]). A remote project's artifacts are read and
 * deleted on its host.
 *
 * A save comes from an agent through MCP (`artifact-commands.ts`); both paths
 * fire `localArtifactEvents`, which this module forwards as `ARTIFACTS_CHANGED`.
 */

import { clipboard, ClipboardItem, ipcMain, webContents, type WebContents } from 'electron';
import { writeClipboardImage } from '../helpers/clipboard-image';
import { previewStaysInBackground } from '../../background-preview';
import { markLiveLinkGuest } from '../../artifacts/local/live-link-guests';
import { pickBoardElement } from '../../artifacts/local/board-pick';
import { IPC } from '../../../shared/ipc-channels';
import { RefusalError } from '../../../shared/error-reporting/refusal';
import { cleanArtifactName, isArtifactTaskId, isLocalArtifactId, linkKey, neverCopied } from '../../../shared/artifacts/local-artifacts';
import type { ArtifactImportProgress, ArtifactLinkCopy, ArtifactPublishing, ArtifactSendResult, LocalArtifact, LocalArtifactUrls, LocalArtifactsChangedEvent } from '../../../shared/types';
import { guideConversationOf, inDeliveryOrder, sendArtifactMessage } from '../../artifacts/local/artifact-delivery';
import { activeArtifactPublisher } from '../../artifacts/local/artifact-publish';
import { buildPublish } from '../../artifacts/local/publish-build';
import { agentRunFolderFor, drawingFolderFor } from '../../artifacts/drawing-folder';
import { publishButtonsShown } from '../../artifacts/local/publish-buttons-shown';
import { linkKind, originalFromAnyLink, originalFromFile, originalFromPath, type OriginalInput } from '../../artifacts/local/artifact-originals';
import { designAgentPublishing, designAgentSessionFor, registerDesignAgentLifecycle, warmDesignAgent } from '../../artifacts/design-agent';
import { registerDesignGuideDelivery } from '../../artifacts/design-guide-delivery';
import { saveEditedDesignGuide } from '../../artifacts/design-guide-store';
import { getProjectDb } from '../../db/database';
import { TaskRepository } from '../../db/repositories/task-repository';
import { agentPathsForProject } from '../../remote/host-paths';
import { announceArtifactsChanged } from '../../artifacts/artifact-linking';
import { artifactServerKey as serverKey } from '../../artifacts/local/artifact-server';
import { artifactPicture, artifactStill } from '../../artifacts/local/artifact-still';
import { imagePng } from '../../artifacts/local/image-png';
import type { PictureCrop } from '../../artifacts/local/picture-size';
import { BLANK_CANVAS_NAME, blankCanvasFiles } from '../../artifacts/local/blank-canvas';
import { artifactPlaceFor, artifactStoreFor, drawingsFsFor, localArtifactEvents, refreshLocalArtifactIndex, type ArtifactPlace } from '../../artifacts/local/local-artifact-service';
import type { LocalArtifactStore } from '../../artifacts/local/local-artifact-store';
import type { IpcContext } from '../ipc-context';
import { broadcast } from '../../pop-out/window-broadcast';
import { withTaskLock } from '../task-lifecycle-lock';
import { removeArtifactParts, servedViewerUrl } from '../../artifacts/local/artifact-actions';

interface Scope {
  projectId: string;
  taskId: string;
  place: ArtifactPlace;
  store: LocalArtifactStore;
  tasks: TaskRepository;
}

function scopeOf(context: IpcContext, projectId: unknown, taskId: unknown): Scope {
  if (typeof projectId !== 'string' || typeof taskId !== 'string' || !isArtifactTaskId(taskId)) {
    throw new RefusalError('That task is not on a board.');
  }
  const project = context.projectRepo.getById(projectId);
  if (!project) throw new RefusalError('That project is no longer open.');
  const place = artifactPlaceFor(project.path, agentPathsForProject(project));
  const tasks = new TaskRepository(getProjectDb(projectId));
  if (!tasks.getById(taskId)) throw new RefusalError('That task is no longer on the board.');
  return { projectId, taskId, place, store: artifactStoreFor(place), tasks };
}

function artifactIdOf(artifactId: unknown): string {
  if (typeof artifactId !== 'string' || !isLocalArtifactId(artifactId)) throw new RefusalError('That artifact is gone.');
  return artifactId;
}

function versionOf(version: unknown): number {
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) throw new RefusalError('That version is gone.');
  return version;
}

/** A selection's box on a board, or undefined for the whole board. */
function cropOf(crop: unknown): PictureCrop | undefined {
  if (crop === undefined || crop === null) return undefined;
  const fields = typeof crop === 'object' ? crop as Record<string, unknown> : {};
  const values = [fields.x, fields.y, fields.width, fields.height];
  if (!values.every((value) => typeof value === 'number' && Number.isFinite(value))) throw new RefusalError('That selection is not on the board.');
  const [x, y, width, height] = values as number[];
  if (x < 0 || y < 0 || width <= 0 || height <= 0) throw new RefusalError('That selection is not on the board.');
  return { x, y, width, height };
}

/** The artifact as its record holds it, refused when it or `version` is gone. */
async function recordedArtifact(scope: Scope, artifactId: string, version?: number): Promise<LocalArtifact> {
  const artifact = await scope.store.get(scope.taskId, artifactId);
  if (!artifact) throw new RefusalError('That artifact is gone.');
  if (version !== undefined && !artifact.versions.some((entry) => entry.number === version)) throw new RefusalError('That version is gone.');
  return artifact;
}

/** After a delete: the index, the board, the open view. */
async function afterChange(context: IpcContext, scope: Scope, artifactId: string): Promise<void> {
  const { changed } = await refreshLocalArtifactIndex(scope.store, scope.tasks, scope.taskId);
  if (changed) announceArtifactsChanged(context, scope.projectId, scope.taskId);
  localArtifactEvents.emit('changed', { projectId: scope.projectId, taskId: scope.taskId, artifactId, version: null });
}

export function registerLocalArtifactHandlers(context: IpcContext): void {
  // Registered once per run; `context.mainWindow` is read at send time, so a rebuilt window still hears it.
  // To the main window and every pop-out that hosts task windows (the Agent Monitor's).
  localArtifactEvents.on('changed', (event: LocalArtifactsChangedEvent) => broadcast(context.mainWindow, IPC.ARTIFACTS_CHANGED, event));
  registerDesignAgentLifecycle(context);
  registerDesignGuideDelivery(context, (sessionId) => guideConversationOf(context, sessionId));

  ipcMain.handle(IPC.ARTIFACTS_LIST, async (_event, taskId: unknown, projectId: unknown): Promise<LocalArtifact[]> => {
    const scope = scopeOf(context, projectId, taskId);
    // Disk (or the host) is the truth; the task row's index follows it.
    const { artifacts, changed } = await refreshLocalArtifactIndex(scope.store, scope.tasks, scope.taskId);
    if (changed) announceArtifactsChanged(context, scope.projectId, scope.taskId);
    return artifacts;
  });

  ipcMain.handle(IPC.ARTIFACTS_URLS, async (_event, taskId: unknown, artifactId: unknown, projectId: unknown): Promise<LocalArtifactUrls> => {
    const scope = scopeOf(context, projectId, taskId);
    const validArtifactId = artifactIdOf(artifactId);
    const viewerUrl = await servedViewerUrl(scope, validArtifactId);
    return { viewerUrl: viewerUrl({}) };
  });

  // A picture drawn out of sight once per save: what the artifact shows now for its card, or one
  // version at its board's size for the Timeline.
  ipcMain.handle(IPC.ARTIFACTS_STILL, async (_event, taskId: unknown, artifactId: unknown, projectId: unknown, version: unknown): Promise<string | null> => {
    const drawn = version === undefined || version === 'original' ? version : versionOf(version);
    const scope = scopeOf(context, projectId, taskId);
    const validArtifactId = artifactIdOf(artifactId);
    const artifact = await recordedArtifact(scope, validArtifactId);
    return artifactStill(
      serverKey(scope.projectId, scope.taskId, validArtifactId),
      artifact,
      () => servedViewerUrl(scope, validArtifactId),
      drawn,
    );
  });

  // Copy image, from a card's right-click, a board's Copy or a selection's right-click: one board
  // at its own size, or the part a selection covers, drawn out of sight and put on the clipboard
  // here, since the renderer's clipboard refuses a page without focus.
  ipcMain.handle(IPC.ARTIFACTS_COPY_PICTURE, async (_event, taskId: unknown, artifactId: unknown, projectId: unknown, version: unknown, board: unknown, crop: unknown): Promise<boolean> => {
    const drawn = version === 'original' ? version : versionOf(version);
    if (typeof board !== 'number' || !Number.isInteger(board) || board < 0) throw new RefusalError('That board is gone.');
    const validCrop = cropOf(crop);
    const scope = scopeOf(context, projectId, taskId);
    const validArtifactId = artifactIdOf(artifactId);
    const artifact = await recordedArtifact(scope, validArtifactId, drawn === 'original' ? undefined : drawn);
    const picture = await artifactPicture(artifact, () => servedViewerUrl(scope, validArtifactId), drawn, board, 'copy', validCrop);
    if (!picture) return false;
    await writeClipboardImage(picture.image, clipboard, (payloads) => new ClipboardItem(payloads), (image) => imagePng(image, 'copy'));
    return true;
  });

  // New canvas: a blank board to sketch on. Nothing is sent until the person
  // sends what they drew or wrote, and the agent's answer is v2.
  ipcMain.handle(IPC.ARTIFACTS_NEW_CANVAS, async (_event, taskId: unknown, projectId: unknown): Promise<LocalArtifact> => {
    const scope = scopeOf(context, projectId, taskId);
    return withTaskLock(scope.taskId, async () => {
      const { artifact } = await scope.store.saveVersion({ taskId: scope.taskId, name: BLANK_CANVAS_NAME, files: blankCanvasFiles() });
      await afterChange(context, scope, artifact.id);
      return artifact;
    });
  });

  ipcMain.handle(IPC.ARTIFACTS_DELETE_VERSION, async (_event, taskId: unknown, artifactId: unknown, version: unknown, projectId: unknown): Promise<void> => {
    const scope = scopeOf(context, projectId, taskId);
    const validArtifactId = artifactIdOf(artifactId);
    await removeArtifactParts(scope, scope.store, validArtifactId, { kind: 'version', version: versionOf(version) }, () => afterChange(context, scope, validArtifactId));
  });

  ipcMain.handle(IPC.ARTIFACTS_DELETE_PREVIOUS_VERSIONS, async (_event, taskId: unknown, artifactId: unknown, version: unknown, projectId: unknown): Promise<void> => {
    const scope = scopeOf(context, projectId, taskId);
    const validArtifactId = artifactIdOf(artifactId);
    await removeArtifactParts(scope, scope.store, validArtifactId, { kind: 'before', version: versionOf(version) }, () => afterChange(context, scope, validArtifactId));
  });

  ipcMain.handle(IPC.ARTIFACTS_DELETE, async (_event, taskId: unknown, artifactId: unknown, projectId: unknown): Promise<void> => {
    const scope = scopeOf(context, projectId, taskId);
    const validArtifactId = artifactIdOf(artifactId);
    await removeArtifactParts(scope, scope.store, validArtifactId, { kind: 'artifact' }, () => afterChange(context, scope, validArtifactId));
  });

  ipcMain.handle(IPC.ARTIFACTS_SEND, async (_event, taskId: unknown, input: unknown, projectId: unknown): Promise<ArtifactSendResult> => {
    const scope = scopeOf(context, projectId, taskId);
    const project = context.projectRepo.getById(scope.projectId);
    if (!project) throw new RefusalError('That project is no longer open.');
    return sendArtifactMessage(context, {
      projectId: scope.projectId,
      projectPath: project.path,
      taskId: scope.taskId,
      store: scope.store,
      designAgentSession: () => designAgentSessionFor(context, scope.projectId, scope.taskId),
      drawingFolder: () => {
        const task = scope.tasks.getById(scope.taskId);
        return task ? drawingFolderFor(task, project.path) : null;
      },
    }, input);
  });

  // Resolves once the request is in the Design agent's terminal; the outcome is ARTIFACTS_PUBLISH_ENDED.
  // The agent's start and the paste each take their turn behind the task's earlier sends, so it never
  // pastes into the middle of one. The files are written between the two, where no note waits for them.
  ipcMain.handle(IPC.ARTIFACTS_PUBLISH, async (_event, taskId: unknown, artifactId: unknown, version: unknown, projectId: unknown): Promise<void> => {
    const scope = scopeOf(context, projectId, taskId);
    const validArtifactId = artifactIdOf(artifactId);
    const number = versionOf(version);
    const publishing = designAgentPublishing(context, scope.projectId);
    const inTurn = <Result>(run: () => Promise<Result>): Promise<Result> => inDeliveryOrder(scope.projectId, scope.taskId, run);
    await activeArtifactPublisher().publish({
      projectId: scope.projectId,
      taskId: scope.taskId,
      artifactId: validArtifactId,
      version: number,
      store: scope.store,
      build: publishing && ((artifact, unfinished) => {
        const task = scope.tasks.getById(scope.taskId);
        const project = context.projectRepo.getById(scope.projectId);
        if (!task || !project) throw new RefusalError('That task is no longer on the board.');
        return buildPublish({
          artifact,
          version: number,
          store: scope.store,
          publishing,
          drawings: drawingsFsFor(scope.place, agentRunFolderFor(task, project.path)),
          viewerUrl: () => servedViewerUrl(scope, validArtifactId),
          unfinished,
        });
      }),
      designAgentSession: () => inTurn(() => designAgentSessionFor(context, scope.projectId, scope.taskId)),
      inTurn,
    });
  });

  ipcMain.handle(IPC.ARTIFACTS_PUBLISHING, (_event, taskId: unknown, projectId: unknown): ArtifactPublishing[] => {
    const scope = scopeOf(context, projectId, taskId);
    return activeArtifactPublisher().publishing(scope.projectId, scope.taskId);
  });

  ipcMain.handle(IPC.ARTIFACTS_WARM_AGENT, (_event, taskId: unknown, projectId: unknown): void => {
    const scope = scopeOf(context, projectId, taskId);
    warmDesignAgent(context, scope.projectId, scope.taskId);
  });

  ipcMain.handle(IPC.ARTIFACTS_IMPORT_FILE, async (event, taskId: unknown, input: unknown, projectId: unknown): Promise<LocalArtifact> => {
    const scope = scopeOf(context, projectId, taskId);
    const file = typeof input === 'object' && input !== null ? input as Record<string, unknown> : {};
    if (typeof file.sourcePath !== 'string') return saveOriginalOf(context, scope, await originalFromFile(file.fileName, file.dataBase64));
    const importId = typeof file.importId === 'string' && IMPORT_ID_PATTERN.test(file.importId) ? file.importId : null;
    const importKey = importId === null ? null : `${scope.projectId}:${importId}`;
    const controller = new AbortController();
    if (importKey !== null) importsInFlight.set(importKey, controller);
    try {
      const original = await originalFromPath(file.fileName, file.sourcePath, {
        stop: controller.signal,
        onProgress: importId === null ? undefined : progressTo(event.sender, importId),
      });
      return await saveOriginalOf(context, scope, original, controller.signal);
    } finally {
      if (importKey !== null) importsInFlight.delete(importKey);
    }
  });

  // A person's Cancel on a dropped file. The copy stops at its next piece and its
  // `importFile` rejects with this refusal; one already saved is left as it is.
  ipcMain.handle(IPC.ARTIFACTS_CANCEL_IMPORT, (_event, importId: unknown, projectId: unknown): void => {
    if (typeof importId !== 'string' || typeof projectId !== 'string') return;
    importsInFlight.get(`${projectId}:${importId}`)?.abort(new RefusalError('Bringing the file in was canceled.'));
  });

  // One copy per task and link: a request for a link already being copied waits for that copy,
  // and one for a link the task already holds a copy of gets that copy, whichever window asked.
  // A link that can't be opened saves nothing (#1470).
  ipcMain.handle(IPC.ARTIFACTS_SNAPSHOT_ORIGINAL, async (_event, taskId: unknown, url: unknown, projectId: unknown): Promise<ArtifactLinkCopy> => {
    const scope = scopeOf(context, projectId, taskId);
    if (typeof url !== 'string') throw new RefusalError('That is not a web address.');
    const link = linkKind(url);
    // Read and set with no await between, so two requests never both find the map empty.
    const key = `${scope.projectId}:${scope.taskId}:${linkKey(link.url.href)}`;
    const inFlight = copiesInFlight.get(key);
    if (inFlight) return inFlight;
    const copying = (async (): Promise<ArtifactLinkCopy> => {
      const existing = await copyOfLink(scope, link.url.href);
      if (existing && !neverCopied(existing)) return { outcome: 'saved', artifact: existing };
      // The page loads outside the lock: it takes seconds, and a save is its own turn in the store.
      const copy = await originalFromAnyLink({ projectId: scope.projectId, taskId: scope.taskId, url: link.url, kind: link.kind });
      if (copy.outcome === 'unopened') return copy;
      const name = linkNameOnTask(scope, link.url.href) ?? copy.original.name;
      // An older build saved a sign-in or an error page for this link: the copy takes its place, and
      // keeps its id and the name a person gave it. Asked again, since the page took seconds to load.
      const held = existing ? await copyOfLink(scope, link.url.href) : null;
      const artifact = held
        ? await retakeOriginalOf(context, scope, held.id, copy.original, name)
        : await saveOriginalOf(context, scope, { ...copy.original, name });
      return { outcome: 'saved', artifact };
    })().finally(() => {
      if (copiesInFlight.get(key) === copying) copiesInFlight.delete(key);
    });
    copiesInFlight.set(key, copying);
    return copying;
  });

  // A link's Original taken again (#1370 [41]): when the person leaves its live
  // board, and when the overview opens on a link with no version yet.
  ipcMain.handle(IPC.ARTIFACTS_RETAKE_ORIGINAL, async (_event, taskId: unknown, artifactId: unknown, projectId: unknown): Promise<LocalArtifact> => {
    const scope = scopeOf(context, projectId, taskId);
    const validArtifactId = artifactIdOf(artifactId);
    const artifact = await recordedArtifact(scope, validArtifactId);
    const source = artifact.original;
    // A frozen Original (v1 exists, or an agent captured it) or one that is not a link: nothing to load.
    if (!source?.url || source.captured || artifact.versions.length > 0) return artifact;
    const link = linkKind(source.url);
    // The page loads outside the lock; the store checks again that no version
    // landed meanwhile before it writes.
    const copy = await originalFromAnyLink({ projectId: scope.projectId, taskId: scope.taskId, url: link.url, kind: link.kind });
    // A sign-in that lapsed, or a link since deleted: the copy taken while it opened stays.
    if (copy.outcome === 'unopened') return artifact;
    // A copy nobody named follows the link's name on the task, else the page it shows now.
    return retakeOriginalOf(context, scope, validArtifactId, copy.original, linkNameOnTask(scope, source.url) ?? copy.original.name);
  });

  // The webview of a live link board (#1370 [41]). Only a webview guest this
  // window hosts is taken, so a renderer cannot mark another window's pane.
  ipcMain.handle(IPC.ARTIFACTS_LIVE_LINK_GUEST, (event, webContentsId: unknown): void => {
    if (typeof webContentsId !== 'number' || !Number.isInteger(webContentsId)) throw new RefusalError('That is not a page.');
    const guest = webContents.fromId(webContentsId);
    if (!guest || guest.isDestroyed() || guest.getType() !== 'webview' || guest.hostWebContents !== event.sender) {
      throw new RefusalError('That page is not in this window.');
    }
    markLiveLinkGuest(webContentsId);
  });

  // A click on a still board names the element under it (#1370 [17]), and a Box
  // drag the elements it holds whole. Only a viewer guest this window hosts is asked.
  ipcMain.handle(IPC.ARTIFACTS_PICK_ELEMENT, (event, webContentsId: unknown, frameUrl: unknown, x: unknown, y: unknown, width?: unknown, height?: unknown) => (
    pickBoardElement(event.sender, webContentsId, frameUrl, x, y, width, height)
  ));

  // The Publish buttons a window shows, so a page that lands under one raises no toast (#1370 [85]).
  ipcMain.handle(IPC.ARTIFACTS_SHOW_PUBLISH_BUTTONS, (event, keys: unknown): void => {
    if (!Array.isArray(keys) || !keys.every((key): key is string => typeof key === 'string')) {
      throw new RefusalError('That is not a list of Publish buttons.');
    }
    const sender = event.sender;
    const senderId = sender.id;
    watchWindowEnd(sender, watchedPublishButtonWindows, () => publishButtonsShown.sync(senderId, []));
    publishButtonsShown.sync(senderId, keys);
  });

  // A popped-out view's Choose agent. A person clicked it, so the main window comes forward.
  ipcMain.handle(IPC.ARTIFACTS_OPEN_SETTINGS, (): void => {
    const { mainWindow } = context;
    if (mainWindow.isDestroyed()) return;
    if (!(__KANGENTIC_DEV__ && previewStaysInBackground())) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
    mainWindow.webContents.send(IPC.ARTIFACTS_SETTINGS_REQUESTED);
  });

  // Global, like every setting on that tab: it names no project.
  ipcMain.handle(IPC.ARTIFACTS_SAVE_DESIGN_GUIDE, (_event, edit: unknown) => saveEditedDesignGuide(context, edit));
}

/** Windows whose end already clears the Publish buttons they show. */
const watchedPublishButtonWindows = new Set<number>();

/** A window that reloads, crashes or closes gives back what it reported: `release` runs then. */
function watchWindowEnd(sender: WebContents, watched: Set<number>, release: () => void): void {
  if (watched.has(sender.id)) return;
  const senderId = sender.id;
  watched.add(senderId);
  sender.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) release();
  });
  sender.on('render-process-gone', release);
  sender.once('destroyed', () => {
    watched.delete(senderId);
    release();
  });
}

/** Links being copied now, by `projectId:taskId:link`, so a second request waits for the first copy. */
const copiesInFlight = new Map<string, Promise<ArtifactLinkCopy>>();

/** The task's copy of `url` already on disk (or the host), newest first, or null. */
async function copyOfLink(scope: Scope, url: string): Promise<LocalArtifact | null> {
  const key = linkKey(url);
  const artifacts = await scope.store.list(scope.taskId);
  const copies = artifacts.filter((artifact) => artifact.original?.url !== undefined && linkKey(artifact.original.url) === key);
  return copies.sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0] ?? null;
}

/** The name the task gives the link `url` (a person's, an agent's or a publish's), or null. */
function linkNameOnTask(scope: Scope, url: string): string | null {
  const key = linkKey(url);
  const row = scope.tasks.getById(scope.taskId)?.artifacts?.find((artifact) => linkKey(artifact.url) === key);
  return cleanArtifactName(row?.name);
}

/** Dropped files copying now, by `projectId:importId`, so a Cancel can reach one. */
const importsInFlight = new Map<string, AbortController>();
/** The renderer names an import with a UUID. */
const IMPORT_ID_PATTERN = /^[A-Za-z0-9-]{8,64}$/;
/** At most this often a progress push, plus the last one: a chunk lands several times a second. */
const IMPORT_PROGRESS_INTERVAL_MS = 250;

/** A copy's progress, pushed to the window that dropped the file while it is open. */
function progressTo(sender: WebContents, importId: string): (sentBytes: number, totalBytes: number) => void {
  let lastPushAt = 0;
  return (sentBytes, totalBytes) => {
    const now = Date.now();
    if (sentBytes < totalBytes && now - lastPushAt < IMPORT_PROGRESS_INTERVAL_MS) return;
    lastPushAt = now;
    if (sender.isDestroyed()) return;
    const progress: ArtifactImportProgress = { importId, sentBytes, totalBytes };
    sender.send(IPC.ARTIFACTS_IMPORT_PROGRESS, progress);
  };
}

/** A link's copy taken over the one `artifactId` holds, then the index, the board and the open view. */
async function retakeOriginalOf(context: IpcContext, scope: Scope, artifactId: string, original: OriginalInput, name: string): Promise<LocalArtifact> {
  return withTaskLock(scope.taskId, async () => {
    const { artifact, retaken, renamed } = await scope.store.retakeOriginal(scope.taskId, artifactId, original.files, name, original.provisional === true);
    // The server never caches `original/`, so the next read is the new copy. A new name is in the
    // task row's index too, which the card reads.
    if (renamed) await afterChange(context, scope, artifactId);
    else if (retaken) localArtifactEvents.emit('changed', { projectId: scope.projectId, taskId: scope.taskId, artifactId, version: null });
    return artifact;
  });
}

/** A new artifact from what the person brought, then the index, the board and the open view. */
async function saveOriginalOf(context: IpcContext, scope: Scope, original: OriginalInput, stop?: AbortSignal): Promise<LocalArtifact> {
  // The copy runs before the task's lock: a large file can take minutes, or longer to
  // a host, and the task's moves and saves must not wait for it.
  const staged = await scope.store.stageOriginal({ taskId: scope.taskId, ...original });
  return withTaskLock(scope.taskId, async () => {
    // A Cancel that came after the last piece: the copy is thrown away, not opened.
    if (stop?.aborted) {
      await scope.store.discardOriginal(staged);
      throw stop.reason;
    }
    const artifact = await scope.store.commitOriginal(staged);
    await afterChange(context, scope, artifact.id);
    return artifact;
  });
}
