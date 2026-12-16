/**
 * The Artifacts view's IPC handlers (#1370), run for real over a real
 * LocalArtifactStore on a temp project folder and a real migrated project DB.
 * Pins the delete contracts (a keep-from version that is not recorded must not
 * take every version), the scope refusals, the task index write on list, and
 * the change event every delete fires.
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseCanvasManifest } from '../../src/shared/artifacts/canvas-manifest';

const hoisted = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  projectDb: null as unknown,
  /** The pages `webContents.fromId` knows, by id. */
  guests: new Map<number, { isDestroyed: () => boolean; getType: () => string; hostWebContents: unknown }>(),
  originalFromAnyLink: vi.fn(),
  designAgentPublishing: vi.fn(),
  designAgentSessionFor: vi.fn(),
  buildPublish: vi.fn(),
}));

// A Publish's build and the Design agent are doubled: what is pinned is how the handler wires them.
vi.mock('../../src/main/artifacts/design-agent', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/main/artifacts/design-agent')>(),
  designAgentPublishing: hoisted.designAgentPublishing,
  designAgentSessionFor: hoisted.designAgentSessionFor,
}));
vi.mock('../../src/main/artifacts/local/publish-build', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/main/artifacts/local/publish-build')>(),
  buildPublish: hoisted.buildPublish,
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => Promise<unknown>) => { hoisted.handlers.set(channel, handler); }),
    on: vi.fn(),
  },
  webContents: { fromId: (id: number) => hoisted.guests.get(id) ?? null },
}));
// A link's page is loaded in a real window; the retake guard is what these tests are about.
vi.mock('../../src/main/artifacts/local/artifact-originals', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/main/artifacts/local/artifact-originals')>(),
  originalFromAnyLink: hoisted.originalFromAnyLink,
}));
vi.mock('../../src/main/db/database', () => ({
  getProjectDb: () => hoisted.projectDb,
}));
vi.mock('../../src/main/ipc/send-to-renderer', () => ({ sendToRenderer: vi.fn() }));
vi.mock('../../src/main/pop-out/window-broadcast', () => ({ broadcast: vi.fn() }));

const { registerLocalArtifactHandlers } = await import('../../src/main/ipc/handlers/local-artifacts');
const { localArtifactEvents, artifactPlaceFor, artifactStoreFor } = await import('../../src/main/artifacts/local/local-artifact-service');
const { closeArtifactServer } = await import('../../src/main/artifacts/local/artifact-server');
const { runProjectMigrations } = await import('../../src/main/db/migrations');
const { isLiveLinkGuest } = await import('../../src/main/artifacts/local/live-link-guests');
const { IPC } = await import('../../src/shared/ipc-channels');
const { RefusalError } = await import('../../src/shared/error-reporting/refusal');
const { withTaskLock } = await import('../../src/main/ipc/task-lifecycle-lock');
const { createArtifactPublisher, setActiveArtifactPublisher, NO_PUBLISHING_AGENT } = await import('../../src/main/artifacts/local/artifact-publish');
const { inDeliveryOrder } = await import('../../src/main/artifacts/local/artifact-delivery');

import type { IpcContext } from '../../src/main/ipc/ipc-context';
import type { ArtifactPublishing, LocalArtifact, LocalArtifactsChangedEvent } from '../../src/shared/types';
import type { PublishRequest } from '../../src/main/artifacts/local/artifact-publish';
import type { PublishBuildInput } from '../../src/main/artifacts/local/publish-build';

const { broadcast } = await import('../../src/main/pop-out/window-broadcast');

/** Stands in for the main window: the handler only hands it to `broadcast`, which is doubled. */
const mainWindowStub = { id: 'main-window-stub' };

const PROJECT_ID = 'project-1';
const TASK_ID = 'e6c16486-2e84-4348-85f6-a36480245a20';
const MISSING_TASK_ID = '11111111-2e84-4348-85f6-a36480245a20';

let projectDirectory: string;
let database: Database.Database;
let events: LocalArtifactsChangedEvent[];
let recordEvent: (event: LocalArtifactsChangedEvent) => void;

function context(): IpcContext {
  return {
    mainWindow: mainWindowStub,
    boardEvents: { emitBoardChanged: vi.fn() },
    // The Design agent's lifecycle listeners register on it; these tests run no agent.
    sessionManager: { on: vi.fn() },
    projectRepo: {
      getById: (projectId: string) => (projectId === PROJECT_ID ? { id: PROJECT_ID, path: projectDirectory, remote: null } : null),
    },
  } as unknown as IpcContext;
}

function call(channel: string, ...args: unknown[]): Promise<unknown> {
  const handler = hoisted.handlers.get(channel);
  if (!handler) throw new Error(`no handler for ${channel}`);
  return handler({}, ...args);
}

/** A call that arrives from a given window, as the live link host check reads `event.sender`. */
function callFrom(sender: unknown, channel: string, ...args: unknown[]): Promise<unknown> {
  const handler = hoisted.handlers.get(channel);
  if (!handler) throw new Error(`no handler for ${channel}`);
  return Promise.resolve().then(() => handler({ sender }, ...args));
}

function store() {
  return artifactStoreFor(artifactPlaceFor(projectDirectory));
}

/** A new artifact holding `versionCount` versions (1..n). */
async function seedArtifact(versionCount: number): Promise<string> {
  const first = await store().saveVersion({ taskId: TASK_ID, name: 'Pricing', files: [{ path: 'index.html', bytes: Buffer.from('<p>1</p>') }] });
  for (let number = 2; number <= versionCount; number += 1) {
    await store().saveVersion({ taskId: TASK_ID, artifactId: first.artifact.id, files: [{ path: 'index.html', bytes: Buffer.from(`<p>${number}</p>`) }] });
  }
  return first.artifact.id;
}

async function recordedVersions(artifactId: string): Promise<number[]> {
  const artifact = await store().get(TASK_ID, artifactId);
  return artifact ? artifact.versions.map((version) => version.number) : [];
}

function indexColumn(): unknown {
  const row = database.prepare('SELECT local_artifacts FROM tasks WHERE id = ?').get(TASK_ID) as { local_artifacts: string };
  return JSON.parse(row.local_artifacts);
}

beforeEach(() => {
  projectDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-local-artifacts-ipc-'));
  database = new Database(':memory:');
  runProjectMigrations(database);
  database.prepare(`INSERT INTO swimlanes (id, name, position, created_at) VALUES ('lane-1', 'Executing', 0, '2026-01-01T00:00:00.000Z')`).run();
  database.prepare(`INSERT INTO tasks (id, display_id, title, description, swimlane_id, position, created_at, updated_at) VALUES (?, 1, 'Task', '', 'lane-1', 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`).run(TASK_ID);
  hoisted.projectDb = database;
  hoisted.handlers.clear();
  hoisted.guests.clear();
  hoisted.originalFromAnyLink.mockReset();
  hoisted.designAgentPublishing.mockReset();
  hoisted.designAgentSessionFor.mockReset();
  hoisted.buildPublish.mockReset();
  events = [];
  recordEvent = (event) => { events.push(event); };
  localArtifactEvents.on('changed', recordEvent);
  registerLocalArtifactHandlers(context());
});

afterEach(() => {
  setActiveArtifactPublisher(null);
  localArtifactEvents.removeAllListeners('changed');
  database.close();
  fs.rmSync(projectDirectory, { recursive: true, force: true, maxRetries: 3 });
});

describe('ARTIFACTS_DELETE_PREVIOUS_VERSIONS', () => {
  it('removes only the versions before the kept one', async () => {
    const artifactId = await seedArtifact(3);
    await call(IPC.ARTIFACTS_DELETE_PREVIOUS_VERSIONS, TASK_ID, artifactId, 2, PROJECT_ID);
    expect(await recordedVersions(artifactId)).toEqual([2, 3]);
    expect(events).toEqual([{ projectId: PROJECT_ID, taskId: TASK_ID, artifactId, version: null }]);
  });

  it('refuses a keep-from version that is not recorded and removes nothing', async () => {
    const artifactId = await seedArtifact(3);
    await expect(call(IPC.ARTIFACTS_DELETE_PREVIOUS_VERSIONS, TASK_ID, artifactId, 99, PROJECT_ID)).rejects.toThrow('That version is gone.');
    await expect(call(IPC.ARTIFACTS_DELETE_PREVIOUS_VERSIONS, TASK_ID, artifactId, 99, PROJECT_ID)).rejects.toBeInstanceOf(RefusalError);
    expect(await recordedVersions(artifactId)).toEqual([1, 2, 3]);
    expect(events).toEqual([]);
  });

  it('removes nothing when the oldest version is the one kept', async () => {
    const artifactId = await seedArtifact(3);
    await call(IPC.ARTIFACTS_DELETE_PREVIOUS_VERSIONS, TASK_ID, artifactId, 1, PROJECT_ID);
    expect(await recordedVersions(artifactId)).toEqual([1, 2, 3]);
  });
});

describe('ARTIFACTS_NEW_CANVAS', () => {
  it('saves a canvas the viewer can open as v1, lists it on the task and announces it', async () => {
    const artifact = await call(IPC.ARTIFACTS_NEW_CANVAS, TASK_ID, PROJECT_ID) as { id: string; kind: string };
    expect(artifact.kind).toBe('canvas');
    expect(await recordedVersions(artifact.id)).toEqual([1]);
    const folder = path.join(store().artifactFolder(TASK_ID, artifact.id), 'v1');
    const manifest = parseCanvasManifest(fs.readFileSync(path.join(folder, 'canvas.json'), 'utf8'));
    if ('error' in manifest) throw new Error(manifest.error);
    expect(fs.existsSync(path.join(folder, manifest.manifest.boards[0].file))).toBe(true);
    expect(indexColumn()).toEqual([expect.objectContaining({ id: artifact.id, latestVersion: 1 })]);
    expect(events).toEqual([{ projectId: PROJECT_ID, taskId: TASK_ID, artifactId: artifact.id, version: null }]);
  });
});

describe('ARTIFACTS_DELETE_VERSION', () => {
  it('deletes a recorded version and fires the change event', async () => {
    const artifactId = await seedArtifact(2);
    await call(IPC.ARTIFACTS_DELETE_VERSION, TASK_ID, artifactId, 1, PROJECT_ID);
    expect(await recordedVersions(artifactId)).toEqual([2]);
    expect(events).toEqual([{ projectId: PROJECT_ID, taskId: TASK_ID, artifactId, version: null }]);
  });

  it('refuses a version that is not recorded', async () => {
    const artifactId = await seedArtifact(2);
    await expect(call(IPC.ARTIFACTS_DELETE_VERSION, TASK_ID, artifactId, 7, PROJECT_ID)).rejects.toThrow('That version is gone.');
    expect(await recordedVersions(artifactId)).toEqual([1, 2]);
    expect(events).toEqual([]);
  });
});

describe('ARTIFACTS_DELETE', () => {
  it('removes the artifact folder and fires the change event', async () => {
    const artifactId = await seedArtifact(1);
    const folder = store().artifactFolder(TASK_ID, artifactId);
    expect(fs.existsSync(folder)).toBe(true);
    await call(IPC.ARTIFACTS_DELETE, TASK_ID, artifactId, PROJECT_ID);
    expect(fs.existsSync(folder)).toBe(false);
    expect(events).toEqual([{ projectId: PROJECT_ID, taskId: TASK_ID, artifactId, version: null }]);
  });
});

describe('the change event reaches the windows', () => {
  it('broadcasts the event on ARTIFACTS_CHANGED to the main window after a delete through the handler', async () => {
    const artifactId = await seedArtifact(1);
    vi.mocked(broadcast).mockClear();

    await call(IPC.ARTIFACTS_DELETE, TASK_ID, artifactId, PROJECT_ID);

    const event = { projectId: PROJECT_ID, taskId: TASK_ID, artifactId, version: null };
    expect(broadcast).toHaveBeenCalledWith(mainWindowStub, IPC.ARTIFACTS_CHANGED, event);
  });

  it('broadcasts an event emitted directly, as the Done delete and the save path emit it', () => {
    vi.mocked(broadcast).mockClear();
    const event = { projectId: PROJECT_ID, taskId: TASK_ID, artifactId: null, version: null };

    localArtifactEvents.emit('changed', event);

    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(broadcast).toHaveBeenCalledWith(mainWindowStub, IPC.ARTIFACTS_CHANGED, event);
  });
});

describe('ARTIFACTS_LIST', () => {
  it('returns the artifacts on disk and writes the task index from them', async () => {
    expect(indexColumn()).toEqual([]);
    const artifactId = await seedArtifact(2);
    const listed = await call(IPC.ARTIFACTS_LIST, TASK_ID, PROJECT_ID) as Array<{ id: string }>;
    expect(listed.map((artifact) => artifact.id)).toEqual([artifactId]);
    const index = indexColumn() as Array<{ id: string; name: string; latestVersion: number }>;
    expect(index).toHaveLength(1);
    expect(index[0]).toMatchObject({ id: artifactId, name: 'Pricing', latestVersion: 2 });
  });

  it('empties the index once the artifacts are gone from disk', async () => {
    const artifactId = await seedArtifact(1);
    await call(IPC.ARTIFACTS_LIST, TASK_ID, PROJECT_ID);
    expect(indexColumn()).toHaveLength(1);
    fs.rmSync(store().artifactFolder(TASK_ID, artifactId), { recursive: true, force: true, maxRetries: 3 });
    expect(await call(IPC.ARTIFACTS_LIST, TASK_ID, PROJECT_ID)).toEqual([]);
    expect(indexColumn()).toEqual([]);
  });
});

describe('ARTIFACTS_URLS', () => {
  afterEach(() => {
    closeArtifactServer();
  });

  function get(url: string): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      http.get(url, (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      }).on('error', reject);
    });
  }

  it('returns a viewer URL whose token serves the artifact\'s files from the same origin', async () => {
    const artifactId = await seedArtifact(1);
    const urls = await call(IPC.ARTIFACTS_URLS, TASK_ID, artifactId, PROJECT_ID) as { viewerUrl: string };
    const viewer = new URL(urls.viewerUrl);
    expect(viewer.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(viewer.pathname.startsWith('/viewer/')).toBe(true);
    const token = viewer.searchParams.get('a');
    expect(token).toMatch(/^[0-9a-f]{48}$/);
    const baseUrl = `${viewer.origin}/a/${token}/`;

    const served = await get(`${baseUrl}v1/index.html`);
    expect(served.status).toBe(200);
    expect(served.body).toContain('<p>1</p>');
    // A version the artifact does not hold is not served.
    expect((await get(`${baseUrl}v9/index.html`)).status).toBe(404);
  });

  it('refuses an id that is not an artifact id, an unknown project and a task not on the board', async () => {
    await expect(call(IPC.ARTIFACTS_URLS, TASK_ID, '../x', PROJECT_ID)).rejects.toBeInstanceOf(RefusalError);
    await expect(call(IPC.ARTIFACTS_URLS, TASK_ID, 'abcdef012345', 'no-such-project')).rejects.toBeInstanceOf(RefusalError);
    await expect(call(IPC.ARTIFACTS_URLS, MISSING_TASK_ID, 'abcdef012345', PROJECT_ID)).rejects.toBeInstanceOf(RefusalError);
  });
});

describe('ARTIFACTS_IMPORT_FILE and its Cancel', () => {
  const IMPORT_ID = '0b1d6f3e-5c2a-4f8e-9d7b-3a1c2e4f6a8b';

  function droppedFile(): string {
    const sourcePath = path.join(projectDirectory, 'dropped.txt');
    fs.writeFileSync(sourcePath, 'a dropped file');
    return sourcePath;
  }

  it('keeps nothing when the Cancel lands after the copy finished but before the artifact was made', async () => {
    const sourcePath = droppedFile();
    // Holding the task's lock parks the import between its copy and its commit,
    // which is the window a Cancel after the last piece lands in.
    let releaseLock!: () => void;
    const lockHeld = new Promise<void>((resolve) => { releaseLock = resolve; });
    let lockTaken!: () => void;
    const taken = new Promise<void>((resolve) => { lockTaken = resolve; });
    const holder = withTaskLock(TASK_ID, async () => { lockTaken(); await lockHeld; });
    await taken;

    const importing = call(IPC.ARTIFACTS_IMPORT_FILE, TASK_ID, { fileName: 'dropped.txt', sourcePath, importId: IMPORT_ID }, PROJECT_ID);
    // Let the copy finish and the commit queue behind the held lock.
    await vi.waitFor(async () => {
      const stagingFolders = fs.readdirSync(path.join(projectDirectory, '.kangentic', 'artifacts', TASK_ID), { recursive: true }).map(String);
      expect(stagingFolders.some((entry) => entry.endsWith('dropped.txt'))).toBe(true);
    });
    await call(IPC.ARTIFACTS_CANCEL_IMPORT, IMPORT_ID, PROJECT_ID);
    releaseLock();
    await holder;

    await expect(importing).rejects.toThrow('Bringing the file in was canceled.');
    await expect(importing).rejects.toBeInstanceOf(RefusalError);
    expect(await store().list(TASK_ID)).toEqual([]);
    const left = fs.readdirSync(path.join(projectDirectory, '.kangentic', 'artifacts', TASK_ID), { recursive: true }).map(String);
    expect(left.filter((entry) => entry.endsWith('dropped.txt'))).toEqual([]);
    expect(events).toEqual([]);
  });

  it('does not track an import whose id is not an id, so a Cancel naming it cannot stop it', async () => {
    const sourcePath = droppedFile();
    let releaseLock!: () => void;
    const lockHeld = new Promise<void>((resolve) => { releaseLock = resolve; });
    let lockTaken!: () => void;
    const taken = new Promise<void>((resolve) => { lockTaken = resolve; });
    const holder = withTaskLock(TASK_ID, async () => { lockTaken(); await lockHeld; });
    await taken;

    const importing = call(IPC.ARTIFACTS_IMPORT_FILE, TASK_ID, { fileName: 'dropped.txt', sourcePath, importId: 'short' }, PROJECT_ID);
    await vi.waitFor(() => {
      const stagingFolders = fs.readdirSync(path.join(projectDirectory, '.kangentic', 'artifacts', TASK_ID), { recursive: true }).map(String);
      expect(stagingFolders.some((entry) => entry.endsWith('dropped.txt'))).toBe(true);
    });
    await call(IPC.ARTIFACTS_CANCEL_IMPORT, 'short', PROJECT_ID);
    releaseLock();
    await holder;

    const artifact = await importing as { id: string };
    expect((await store().list(TASK_ID)).map((entry) => entry.id)).toEqual([artifact.id]);
  });

  it('ignores a Cancel that is not two strings', async () => {
    await expect(callFrom({}, IPC.ARTIFACTS_CANCEL_IMPORT, 42, PROJECT_ID)).resolves.toBeUndefined();
    await expect(callFrom({}, IPC.ARTIFACTS_CANCEL_IMPORT, IMPORT_ID, undefined)).resolves.toBeUndefined();
  });

  it('ignores a Cancel naming another project, so the import lands', async () => {
    const sourcePath = droppedFile();
    await call(IPC.ARTIFACTS_CANCEL_IMPORT, IMPORT_ID, 'another-project');
    const artifact = await call(IPC.ARTIFACTS_IMPORT_FILE, TASK_ID, { fileName: 'dropped.txt', sourcePath, importId: IMPORT_ID }, PROJECT_ID) as { id: string };
    expect((await store().list(TASK_ID)).map((entry) => entry.id)).toEqual([artifact.id]);
  });
});

describe('ARTIFACTS_COPY_PICTURE refusals', () => {
  const ARTIFACT_ID = 'abcdef012345';

  const refuses = (message: string, ...args: unknown[]) => (
    expect(call(IPC.ARTIFACTS_COPY_PICTURE, TASK_ID, ARTIFACT_ID, PROJECT_ID, ...args)).rejects.toThrow(message)
  );

  it('refuses a version that is not a whole number from 1, and a board that is not a whole number from 0', async () => {
    await refuses('That version is gone.', 0, 0);
    await refuses('That version is gone.', 1.5, 0);
    await refuses('That version is gone.', 'latest', 0);
    await refuses('That board is gone.', 1, -1);
    await refuses('That board is gone.', 1, 0.5);
    await refuses('That board is gone.', 1, '0');
  });

  it('refuses a selection that is not a box on the board, before it looks the artifact up', async () => {
    const notOnTheBoard = 'That selection is not on the board.';
    await refuses(notOnTheBoard, 1, 0, 'a box');
    await refuses(notOnTheBoard, 1, 0, {});
    await refuses(notOnTheBoard, 1, 0, { x: 0, y: 0, width: 10 });
    await refuses(notOnTheBoard, 1, 0, { x: -1, y: 0, width: 10, height: 10 });
    await refuses(notOnTheBoard, 1, 0, { x: 0, y: -1, width: 10, height: 10 });
    await refuses(notOnTheBoard, 1, 0, { x: 0, y: 0, width: 0, height: 10 });
    await refuses(notOnTheBoard, 1, 0, { x: 0, y: 0, width: 10, height: 0 });
    await refuses(notOnTheBoard, 1, 0, { x: 0, y: 0, width: Number.NaN, height: 10 });
    await refuses(notOnTheBoard, 1, 0, { x: 0, y: 0, width: Number.POSITIVE_INFINITY, height: 10 });
  });

  it('lets a box on the board, no box and the original through to the artifact lookup', async () => {
    // The artifact does not exist, so getting this far is what "accepted" looks like here.
    await refuses('That artifact is gone.', 1, 0, { x: 0, y: 0, width: 10, height: 10 });
    await refuses('That artifact is gone.', 1, 0);
    await refuses('That artifact is gone.', 1, 0, null);
    await refuses('That artifact is gone.', 'original', 0);
  });

  it('refuses a version the artifact does not record, but not for the original', async () => {
    const artifactId = await seedArtifact(1);
    await expect(call(IPC.ARTIFACTS_COPY_PICTURE, TASK_ID, artifactId, PROJECT_ID, 2, 0)).rejects.toThrow('That version is gone.');
  });
});

describe('ARTIFACTS_RETAKE_ORIGINAL', () => {
  const LINK = 'https://example.test/pricing';
  const link = (overrides: Record<string, unknown> = {}) => store().saveOriginal({
    taskId: TASK_ID,
    name: 'Pricing page',
    kind: 'web',
    url: LINK,
    files: [{ path: 'index.html', bytes: Buffer.from('<p>old</p>') }],
    ...overrides,
  });

  beforeEach(() => {
    hoisted.originalFromAnyLink.mockResolvedValue({
      name: 'Pricing page',
      kind: 'web',
      url: LINK,
      files: [{ path: 'index.html', bytes: Buffer.from('<p>the page as it is now</p>') }],
    });
  });

  it('takes a link\'s copy again while the link has no version, and announces it', async () => {
    const artifact = await link();
    const retaken = await call(IPC.ARTIFACTS_RETAKE_ORIGINAL, TASK_ID, artifact.id, PROJECT_ID) as { original: { bytes: number } };
    expect(hoisted.originalFromAnyLink).toHaveBeenCalledTimes(1);
    expect(retaken.original.bytes).toBe(Buffer.byteLength('<p>the page as it is now</p>'));
    expect(events).toHaveLength(1);
  });

  it('leaves an Original an agent captured as it is, and loads nothing', async () => {
    const artifact = await link({ captured: true });
    const returned = await call(IPC.ARTIFACTS_RETAKE_ORIGINAL, TASK_ID, artifact.id, PROJECT_ID) as { original: { bytes: number } };
    expect(hoisted.originalFromAnyLink).not.toHaveBeenCalled();
    expect(returned.original.bytes).toBe(artifact.original?.bytes);
    expect(events).toEqual([]);
  });

  it('leaves an Original frozen by a first version as it is, and loads nothing', async () => {
    const artifact = await link();
    await store().saveVersion({ taskId: TASK_ID, artifactId: artifact.id, files: [{ path: 'index.html', bytes: Buffer.from('<p>v1</p>') }] });
    const returned = await call(IPC.ARTIFACTS_RETAKE_ORIGINAL, TASK_ID, artifact.id, PROJECT_ID) as { original: { bytes: number }; versions: unknown[] };
    expect(hoisted.originalFromAnyLink).not.toHaveBeenCalled();
    expect(returned.versions).toHaveLength(1);
    expect(returned.original.bytes).toBe(artifact.original?.bytes);
    expect(events).toEqual([]);
  });

  it('leaves an Original that is a file, not a link, and loads nothing', async () => {
    const artifact = await link({ kind: 'file', url: undefined });
    await call(IPC.ARTIFACTS_RETAKE_ORIGINAL, TASK_ID, artifact.id, PROJECT_ID);
    expect(hoisted.originalFromAnyLink).not.toHaveBeenCalled();
  });

  it('keeps the copy it has, and announces nothing, when the page only stands in for the link', async () => {
    const artifact = await link();
    hoisted.originalFromAnyLink.mockResolvedValue({
      name: 'Not found', kind: 'web', url: LINK, standIn: true, files: [{ path: 'index.html', bytes: Buffer.from('<p>404</p>') }],
    });
    const returned = await call(IPC.ARTIFACTS_RETAKE_ORIGINAL, TASK_ID, artifact.id, PROJECT_ID) as { name: string; original: { bytes: number } };
    expect(returned).toMatchObject({ name: 'Pricing page', original: { bytes: artifact.original?.bytes } });
    expect(events).toEqual([]);
  });

  // #1452: a copy taken while the page showed a sign-in kept that page's title after the retake.
  it('renames a copy nobody named to the page it shows now, and refreshes the card index', async () => {
    const artifact = await link({ name: 'Sign in - Claude' });
    hoisted.originalFromAnyLink.mockResolvedValue({
      name: 'Checkout review', kind: 'web', url: LINK, files: [{ path: 'index.html', bytes: Buffer.from('<p>review</p>') }],
    });
    const retaken = await call(IPC.ARTIFACTS_RETAKE_ORIGINAL, TASK_ID, artifact.id, PROJECT_ID) as { name: string };
    expect(retaken.name).toBe('Checkout review');
    expect((await store().get(TASK_ID, artifact.id))?.name).toBe('Checkout review');
    expect(indexColumn()).toEqual([expect.objectContaining({ id: artifact.id, name: 'Checkout review' })]);
  });

  it('names a retaken copy after the link\'s own name on the task before the page title', async () => {
    database.prepare('UPDATE tasks SET artifacts = ? WHERE id = ?').run(
      JSON.stringify([{ url: LINK, name: 'Pricing review', source: 'user', added_at: '2026-01-01T00:00:00.000Z' }]),
      TASK_ID,
    );
    const artifact = await link({ name: 'Sign in - Claude' });
    const retaken = await call(IPC.ARTIFACTS_RETAKE_ORIGINAL, TASK_ID, artifact.id, PROJECT_ID) as { name: string };
    expect(retaken.name).toBe('Pricing review');
  });

  it('keeps a name a person or an agent chose when the copy is taken again', async () => {
    const artifact = await link({ name: 'Sign in - Claude' });
    await store().rename(TASK_ID, artifact.id, 'Checkout pricing');
    const retaken = await call(IPC.ARTIFACTS_RETAKE_ORIGINAL, TASK_ID, artifact.id, PROJECT_ID) as { name: string; original: { bytes: number } };
    expect(retaken.original.bytes).toBe(Buffer.byteLength('<p>the page as it is now</p>'));
    expect(retaken.name).toBe('Checkout pricing');
  });
});

describe('ARTIFACTS_SNAPSHOT_ORIGINAL', () => {
  const LINK = 'https://claude.ai/artifact/ExampleLink1234';
  const page = { name: 'Checkout review', kind: 'claude', url: LINK, files: [{ path: 'index.html', bytes: Buffer.from('<p>review</p>') }] };

  // #1452: two requests ten seconds apart while the first page still loaded made two copies.
  it('makes one copy for two requests of one link while the first is still loading', async () => {
    let finishLoad: (value: typeof page) => void = () => undefined;
    hoisted.originalFromAnyLink.mockImplementation(() => new Promise((resolve) => { finishLoad = resolve; }));
    const first = call(IPC.ARTIFACTS_SNAPSHOT_ORIGINAL, TASK_ID, LINK, PROJECT_ID) as Promise<{ id: string }>;
    const second = call(IPC.ARTIFACTS_SNAPSHOT_ORIGINAL, TASK_ID, LINK, PROJECT_ID) as Promise<{ id: string }>;
    await vi.waitFor(() => expect(hoisted.originalFromAnyLink).toHaveBeenCalledTimes(1));
    finishLoad(page);
    const [firstCopy, secondCopy] = await Promise.all([first, second]);
    expect(secondCopy.id).toBe(firstCopy.id);
    expect(await store().list(TASK_ID)).toHaveLength(1);
    expect(hoisted.originalFromAnyLink).toHaveBeenCalledTimes(1);
  });

  it('hands back the copy the task already holds, and loads nothing', async () => {
    hoisted.originalFromAnyLink.mockResolvedValue(page);
    const copy = await call(IPC.ARTIFACTS_SNAPSHOT_ORIGINAL, TASK_ID, LINK, PROJECT_ID) as { id: string };
    hoisted.originalFromAnyLink.mockClear();
    const again = await call(IPC.ARTIFACTS_SNAPSHOT_ORIGINAL, TASK_ID, LINK, PROJECT_ID) as { id: string };
    expect(again.id).toBe(copy.id);
    expect(hoisted.originalFromAnyLink).not.toHaveBeenCalled();
    expect(await store().list(TASK_ID)).toHaveLength(1);
  });

  it('names the copy after the link\'s name on the task, else the page title', async () => {
    hoisted.originalFromAnyLink.mockResolvedValue({ ...page, name: 'Sign in - Claude' });
    const untitled = await call(IPC.ARTIFACTS_SNAPSHOT_ORIGINAL, TASK_ID, LINK, PROJECT_ID) as { id: string; name: string; nameChosen?: true };
    expect(untitled.name).toBe('Sign in - Claude');
    expect(untitled.nameChosen).toBeUndefined();

    const named = 'https://claude.ai/artifact/NamedLink1234';
    database.prepare('UPDATE tasks SET artifacts = ? WHERE id = ?').run(
      JSON.stringify([{ url: named, name: 'Checkout review', name_from: 'publish', source: 'publish', added_at: '2026-01-01T00:00:00.000Z' }]),
      TASK_ID,
    );
    hoisted.originalFromAnyLink.mockResolvedValue({ ...page, url: named, name: 'Sign in - Claude' });
    const copy = await call(IPC.ARTIFACTS_SNAPSHOT_ORIGINAL, TASK_ID, named, PROJECT_ID) as { name: string };
    expect(copy.name).toBe('Checkout review');
  });

  it('clears a failed load, so the next request for the same link loads again', async () => {
    hoisted.originalFromAnyLink.mockRejectedValueOnce(new Error('page did not load'));
    hoisted.originalFromAnyLink.mockResolvedValueOnce(page);
    await expect(call(IPC.ARTIFACTS_SNAPSHOT_ORIGINAL, TASK_ID, LINK, PROJECT_ID)).rejects.toThrow('page did not load');
    const retried = await call(IPC.ARTIFACTS_SNAPSHOT_ORIGINAL, TASK_ID, LINK, PROJECT_ID) as { id: string };
    expect(retried.id).toEqual(expect.any(String));
    expect(hoisted.originalFromAnyLink).toHaveBeenCalledTimes(2);
    expect(await store().list(TASK_ID)).toHaveLength(1);
  });

  it('does not merge requests for two different links on one task', async () => {
    const other = 'https://claude.ai/artifact/OtherLink5678';
    const finishers: Array<() => void> = [];
    hoisted.originalFromAnyLink.mockImplementation((request: { url: URL }) => new Promise((resolve) => {
      finishers.push(() => resolve({ ...page, url: request.url.href }));
    }));
    const first = call(IPC.ARTIFACTS_SNAPSHOT_ORIGINAL, TASK_ID, LINK, PROJECT_ID) as Promise<{ id: string }>;
    const second = call(IPC.ARTIFACTS_SNAPSHOT_ORIGINAL, TASK_ID, other, PROJECT_ID) as Promise<{ id: string }>;
    await vi.waitFor(() => expect(hoisted.originalFromAnyLink).toHaveBeenCalledTimes(2));
    for (const finish of finishers) finish();
    const [firstCopy, secondCopy] = await Promise.all([first, second]);
    expect(secondCopy.id).not.toBe(firstCopy.id);
    expect(await store().list(TASK_ID)).toHaveLength(2);
  });

  // One copy per task and link: a second card asking while the first card's page still loads
  // must not be handed the first card's artifact.
  it('gives each task its own copy when two tasks ask for one link at once', async () => {
    const otherTaskId = '22222222-2e84-4348-85f6-a36480245a20';
    database.prepare(`INSERT INTO tasks (id, display_id, title, description, swimlane_id, position, created_at, updated_at) VALUES (?, 2, 'Other task', '', 'lane-1', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`).run(otherTaskId);
    const finishers: Array<() => void> = [];
    hoisted.originalFromAnyLink.mockImplementation(() => new Promise((resolve) => {
      finishers.push(() => resolve(page));
    }));
    const first = call(IPC.ARTIFACTS_SNAPSHOT_ORIGINAL, TASK_ID, LINK, PROJECT_ID) as Promise<{ id: string; taskId: string }>;
    const second = call(IPC.ARTIFACTS_SNAPSHOT_ORIGINAL, otherTaskId, LINK, PROJECT_ID) as Promise<{ id: string; taskId: string }>;
    // Every load that starts is finished, so no promise stays in the handler's map for a later test.
    const finish = setInterval(() => { for (const done of finishers.splice(0)) done(); }, 5);
    const [firstCopy, secondCopy] = await Promise.all([first, second]).finally(() => clearInterval(finish));

    expect(secondCopy.taskId).toBe(otherTaskId);
    expect(secondCopy.id).not.toBe(firstCopy.id);
    expect((await store().list(TASK_ID)).map((entry) => entry.id)).toEqual([firstCopy.id]);
    expect((await store().list(otherTaskId)).map((entry) => entry.id)).toEqual([secondCopy.id]);
  });

  it('finds the existing copy through the link key, whatever way the same address is written', async () => {
    // The copy on disk keeps the address as it was written then; the request is the normalized form.
    const copy = await store().saveOriginal({
      taskId: TASK_ID, name: 'Written copy', kind: 'web', url: 'HTTPS://Example.com/a',
      files: [{ path: 'index.html', bytes: Buffer.from('<p>a</p>') }],
    });
    const again = await call(IPC.ARTIFACTS_SNAPSHOT_ORIGINAL, TASK_ID, '  https://example.com/a ', PROJECT_ID) as { id: string };
    expect(again.id).toBe(copy.id);
    expect(hoisted.originalFromAnyLink).not.toHaveBeenCalled();
    expect(await store().list(TASK_ID)).toHaveLength(1);
  });
});

describe('ARTIFACTS_LIVE_LINK_GUEST', () => {
  const HOST = { id: 'host-contents' };
  const guestOf = (overrides: Record<string, unknown> = {}) => ({
    isDestroyed: () => false,
    getType: () => 'webview',
    hostWebContents: HOST,
    ...overrides,
  });

  it('takes a webview this window hosts, so main can send its Escape back', async () => {
    hoisted.guests.set(901, guestOf());
    await callFrom(HOST, IPC.ARTIFACTS_LIVE_LINK_GUEST, 901);
    expect(isLiveLinkGuest(901)).toBe(true);
  });

  it('refuses a page another window hosts, a page that is not a webview, a destroyed page and an unknown id', async () => {
    hoisted.guests.set(902, guestOf({ hostWebContents: { id: 'another-window' } }));
    hoisted.guests.set(903, guestOf({ getType: () => 'window' }));
    hoisted.guests.set(904, guestOf({ isDestroyed: () => true }));
    for (const id of [902, 903, 904, 905]) {
      await expect(callFrom(HOST, IPC.ARTIFACTS_LIVE_LINK_GUEST, id)).rejects.toThrow('That page is not in this window.');
      expect(isLiveLinkGuest(id)).toBe(false);
    }
  });

  it('refuses an id that is not a whole number', async () => {
    await expect(callFrom(HOST, IPC.ARTIFACTS_LIVE_LINK_GUEST, '901')).rejects.toThrow('That is not a page.');
    await expect(callFrom(HOST, IPC.ARTIFACTS_LIVE_LINK_GUEST, 9.5)).rejects.toThrow('That is not a page.');
  });
});

describe('scope refusals', () => {
  it('refuses an unknown project, a bad task id, a task not on the board and a bad artifact id', async () => {
    const artifactId = await seedArtifact(1);
    await expect(call(IPC.ARTIFACTS_LIST, TASK_ID, 'no-such-project')).rejects.toBeInstanceOf(RefusalError);
    await expect(call(IPC.ARTIFACTS_LIST, '../escape', PROJECT_ID)).rejects.toBeInstanceOf(RefusalError);
    await expect(call(IPC.ARTIFACTS_LIST, MISSING_TASK_ID, PROJECT_ID)).rejects.toBeInstanceOf(RefusalError);
    await expect(call(IPC.ARTIFACTS_DELETE, TASK_ID, '../x', PROJECT_ID)).rejects.toBeInstanceOf(RefusalError);
    await expect(call(IPC.ARTIFACTS_DELETE_VERSION, TASK_ID, 42, 1, PROJECT_ID)).rejects.toThrow('That artifact is gone.');
    await expect(call(IPC.ARTIFACTS_DELETE_VERSION, TASK_ID, artifactId, 0, PROJECT_ID)).rejects.toThrow('That version is gone.');
    // Nothing above reached the store.
    expect(await recordedVersions(artifactId)).toEqual([1]);
    expect(events).toEqual([]);
  });
});

describe('ARTIFACTS_PUBLISH', () => {
  const PUBLISHING = { limits: { fileBytes: 1024 } } as unknown as ArtifactPublishing;
  const BUILT = { form: 'page', files: ['index.html'], previousUrl: null, calls: { lines: ['upload index.html'], resultsToCreate: 1, resultsToUpdate: 1 } };

  function deferred<Value = void>() {
    let resolve!: (value: Value) => void;
    const promise = new Promise<Value>((settle) => { resolve = settle; });
    return { promise, resolve };
  }

  /** The real publisher over doubled edges: the paste is `submit`, everything else is inert. */
  function publisherSubmitting(submit: (sessionId: string, payload: string) => Promise<void>) {
    return createArtifactPublisher({
      now: () => 1,
      setTimer: () => null,
      clearTimer: () => undefined,
      submit,
      briefFor: () => '',
      briefed: () => undefined,
      accountOf: () => null,
      taskTitleOf: () => 'Task',
      buttonShown: () => false,
      bind: async () => undefined,
      ended: () => undefined,
      report: () => undefined,
      reportNoLink: () => undefined,
    });
  }

  it('hands the build the version, the artifact, its store and the drawings of the folder the agent runs in', async () => {
    const worktree = path.join(projectDirectory, 'worktree-a');
    database.prepare('UPDATE tasks SET worktree_path = ? WHERE id = ?').run(worktree, TASK_ID);
    const artifactId = await seedArtifact(2);
    hoisted.designAgentPublishing.mockReturnValue(PUBLISHING);
    hoisted.buildPublish.mockResolvedValue(BUILT);
    const unfinished = { url: 'https://example.com/page', form: 'page' as const, files: ['index.html'] };
    let request: PublishRequest | undefined;
    setActiveArtifactPublisher({
      publish: async (given: PublishRequest) => { request = given; await given.build?.(await given.store.get(TASK_ID, artifactId) as LocalArtifact, unfinished); },
    } as unknown as ReturnType<typeof createArtifactPublisher>);

    await call(IPC.ARTIFACTS_PUBLISH, TASK_ID, artifactId, 1, PROJECT_ID);

    expect(request).toMatchObject({ projectId: PROJECT_ID, taskId: TASK_ID, artifactId, version: 1 });
    expect(hoisted.buildPublish).toHaveBeenCalledTimes(1);
    const input = hoisted.buildPublish.mock.calls[0][0] as PublishBuildInput;
    expect(input.version).toBe(1);
    expect(input.artifact.id).toBe(artifactId);
    expect(input.store).toBe(request?.store);
    expect(input.publishing).toBe(PUBLISHING);
    expect(input.unfinished).toBe(unfinished);
    // The worktree's own drawings, not the project folder's.
    expect(input.drawings.root).toBe(path.join(worktree, '.kangentic', 'drawings'));
  });

  it('builds for the version the person chose, not the latest', async () => {
    const artifactId = await seedArtifact(3);
    hoisted.designAgentPublishing.mockReturnValue(PUBLISHING);
    hoisted.buildPublish.mockResolvedValue(BUILT);
    setActiveArtifactPublisher({
      publish: async (given: PublishRequest) => { await given.build?.(await given.store.get(TASK_ID, artifactId) as LocalArtifact, null); },
    } as unknown as ReturnType<typeof createArtifactPublisher>);

    await call(IPC.ARTIFACTS_PUBLISH, TASK_ID, artifactId, 2, PROJECT_ID);

    expect((hoisted.buildPublish.mock.calls[0][0] as PublishBuildInput).version).toBe(2);
  });

  it('offers no build when no Design agent can publish, so the publisher refuses and nothing is written', async () => {
    const artifactId = await seedArtifact(1);
    hoisted.designAgentPublishing.mockReturnValue(null);
    setActiveArtifactPublisher(publisherSubmitting(async () => undefined));

    await expect(call(IPC.ARTIFACTS_PUBLISH, TASK_ID, artifactId, 1, PROJECT_ID)).rejects.toThrow(NO_PUBLISHING_AGENT);
    await expect(call(IPC.ARTIFACTS_PUBLISH, TASK_ID, artifactId, 1, PROJECT_ID)).rejects.toBeInstanceOf(RefusalError);
    expect(hoisted.buildPublish).not.toHaveBeenCalled();
    expect(hoisted.designAgentSessionFor).not.toHaveBeenCalled();
  });

  it('refuses a build for a task that left the board while the Publish waited', async () => {
    const artifactId = await seedArtifact(1);
    hoisted.designAgentPublishing.mockReturnValue(PUBLISHING);
    setActiveArtifactPublisher({
      publish: async (given: PublishRequest) => {
        database.prepare('DELETE FROM tasks WHERE id = ?').run(TASK_ID);
        await given.build?.(await given.store.get(TASK_ID, artifactId) as LocalArtifact, null);
      },
    } as unknown as ReturnType<typeof createArtifactPublisher>);

    await expect(call(IPC.ARTIFACTS_PUBLISH, TASK_ID, artifactId, 1, PROJECT_ID)).rejects.toThrow('That task is no longer on the board.');
    expect(hoisted.buildPublish).not.toHaveBeenCalled();
  });

  /** A Publish through the real publisher, its build held until `releaseBuild`. */
  async function publishWithBuildHeld() {
    const artifactId = await seedArtifact(1);
    hoisted.designAgentPublishing.mockReturnValue(PUBLISHING);
    hoisted.designAgentSessionFor.mockResolvedValue('design-session');
    const buildHeld = deferred();
    hoisted.buildPublish.mockImplementation(async () => { await buildHeld.promise; return BUILT; });
    const submitted: string[] = [];
    setActiveArtifactPublisher(publisherSubmitting(async (sessionId) => { submitted.push(sessionId); }));
    const publishing = call(IPC.ARTIFACTS_PUBLISH, TASK_ID, artifactId, 1, PROJECT_ID);
    // The build has started once the session is resolved and the artifact read.
    await vi.waitFor(() => expect(hoisted.buildPublish).toHaveBeenCalledTimes(1));
    return { publishing, submitted, releaseBuild: buildHeld.resolve };
  }

  it('builds outside the task\'s delivery queue, so a message sent meanwhile goes in first', async () => {
    const { publishing, submitted, releaseBuild } = await publishWithBuildHeld();
    const order: string[] = [];
    const message = inDeliveryOrder(PROJECT_ID, TASK_ID, async () => { order.push('message'); });
    // A negative assertion has no condition to poll: the message either ran while the build was held or it did not.
    const winner = await Promise.race([message.then(() => 'message'), new Promise<string>((settle) => { setTimeout(() => settle('waited'), 100); })]);
    expect(winner).toBe('message');
    expect(submitted).toEqual([]);

    releaseBuild();
    await publishing;
    await message;
    expect(order).toEqual(['message']);
    expect(submitted).toEqual(['design-session']);
  });

  it('pastes inside the task\'s delivery queue, behind a message already waiting', async () => {
    const { publishing, submitted, releaseBuild } = await publishWithBuildHeld();
    const messageRunning = deferred();
    const messageStarted = deferred();
    const message = inDeliveryOrder(PROJECT_ID, TASK_ID, async () => { messageStarted.resolve(); await messageRunning.promise; });
    await messageStarted.promise;

    releaseBuild();
    // Nothing to poll for a paste that must not happen yet: give it the time it would need.
    await new Promise<void>((settle) => { setTimeout(settle, 100); });
    expect(submitted).toEqual([]);

    messageRunning.resolve();
    await message;
    await publishing;
    expect(submitted).toEqual(['design-session']);
  });
});
