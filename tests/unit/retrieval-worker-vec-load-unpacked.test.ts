/**
 * What the retrieval worker does when a packaged app has no sqlite-vec file (Sentry DESKTOP-4Q:
 * the file and its folder gone, on the first run after an update). It counts how many of the
 * packages that ship beside it are gone too, looks for the file once more after a wait, says
 * whether it had appeared, and loads it if so.
 *
 * Drives the real worker entry over an `app.asar.unpacked` tree on disk, the way main does: it
 * stands in for `process.parentPort` and sends `init`. The late load uses the real extension.
 * The worker keeps its once-per-run latch in the module, so each case imports a fresh entry.
 *
 * Tier: Unit.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { getLoadablePath } from 'sqlite-vec';
import type { FromWorkerMessage, HandledErrorMessage, ReplyMessage } from '../../src/main/retrieval/worker/protocol';
import { UNPACKED_PACKAGES, VEC_RECHECK_DELAY_MS } from '../../src/main/retrieval/worker/unpacked-packages';

type PortListener = (event: { data: unknown }) => void;

const PROJECTS = ['project-first', 'project-second'];
const realExtension = getLoadablePath();
const platformPackage = path.basename(path.dirname(realExtension));
const originalConsole = { log: console.log, info: console.info, warn: console.warn, error: console.error };

let messageListener: PortListener | null = null;
let nextRequestId = 1;
const pendingReplies = new Map<number, (reply: ReplyMessage) => void>();
let handledErrors: HandledErrorMessage[] = [];
let directory: string;
let nodeModules: string;
let vecPath: string;

function callWorker(method: string, params: unknown): Promise<ReplyMessage> {
  if (!messageListener) throw new Error('the worker entry did not register a message listener');
  const id = nextRequestId++;
  const reply = new Promise<ReplyMessage>((resolve) => pendingReplies.set(id, resolve));
  messageListener({ data: { type: 'request', id, method, params } });
  return reply;
}

/** Whether a project's connection can search by meaning, and the error the status line shows. */
async function vecStatus(projectId: string): Promise<{ hasVec: boolean; vecError: string | null }> {
  const reply = await callWorker('status.indexAll', { projectIds: [projectId] });
  if (!reply.ok) throw new Error(reply.error);
  return reply.result as { hasVec: boolean; vecError: string | null };
}

/** The shipped packages' folders, all but `missing` of them, with sqlite-vec's own always gone. */
function installPackages(missing: number): void {
  for (const name of UNPACKED_PACKAGES.slice(missing)) fs.mkdirSync(path.join(nodeModules, name), { recursive: true });
}

function installExtension(): void {
  fs.mkdirSync(path.dirname(vecPath), { recursive: true });
  fs.copyFileSync(realExtension, vecPath);
}

async function startWorker(): Promise<void> {
  vi.resetModules();
  await import('../../src/main/retrieval/worker/retrieval-worker');
  messageListener?.({ data: { type: 'init', projectsDir: directory, vecLoadablePath: vecPath } });
}

function setUpPackagedTree(): void {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-vec-unpacked-'));
  nodeModules = path.join(directory, 'app.asar.unpacked', 'node_modules');
  fs.mkdirSync(nodeModules, { recursive: true });
  vecPath = path.join(nodeModules, platformPackage, path.basename(realExtension));
  for (const projectId of PROJECTS) {
    const setup = new Database(path.join(directory, `${projectId}.db`));
    setup.pragma('journal_mode = WAL');
    setup.close();
  }
  handledErrors = [];
  messageListener = null;
  Object.defineProperty(process, 'parentPort', {
    configurable: true,
    value: {
      on: (eventName: string, listener: PortListener) => {
        if (eventName === 'message') messageListener = listener;
      },
      postMessage: (message: FromWorkerMessage) => {
        if (message.type === 'reply') pendingReplies.get(message.id)?.(message);
        if (message.type === 'handledError') handledErrors.push(message);
      },
    },
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
}

async function tearDownWorker(): Promise<void> {
  vi.useRealTimers();
  // Windows refuses to unlink an open database, or an extension a connection still has loaded.
  for (const projectId of PROJECTS) await callWorker('project.close', { projectId });
  Object.assign(console, originalConsole);
  Reflect.deleteProperty(process, 'parentPort');
  await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

describe('retrieval worker: no sqlite-vec file in a packaged app', () => {
  beforeEach(setUpPackagedTree);
  afterEach(tearDownWorker);

  it('waits, then reports once for two databases that the file never came', async () => {
    installPackages(0);
    await startWorker();
    for (const projectId of PROJECTS) await vecStatus(projectId);
    expect(handledErrors).toEqual([]);

    await vi.advanceTimersByTimeAsync(VEC_RECHECK_DELAY_MS);
    await vi.advanceTimersByTimeAsync(VEC_RECHECK_DELAY_MS);

    expect(handledErrors).toHaveLength(1);
    expect(handledErrors[0]).toMatchObject({
      code: 'sqlite_vec_load', fileExists: false, dirExists: false, unpackedMissing: '1', fileAppeared: false,
    });
    // Buckets and yes or no only: no path and no package name crosses.
    const wire = JSON.stringify(handledErrors[0]);
    for (const name of [...UNPACKED_PACKAGES, platformPackage, 'app.asar', 'kangentic-vec-unpacked']) expect(wire).not.toContain(name);
    expect((await vecStatus(PROJECTS[0])).hasVec).toBe(false);
  });

  it.each([
    [1, '2-4'],
    [3, '2-4'],
    [4, '>=5'],
    [UNPACKED_PACKAGES.length, '>=5'],
  ])('counts %i more missing packages beside sqlite-vec as %s', async (missing, bucket) => {
    installPackages(missing);
    await startWorker();
    await vecStatus(PROJECTS[0]);
    await vi.advanceTimersByTimeAsync(VEC_RECHECK_DELAY_MS);

    expect(handledErrors.map((report) => report.unpackedMissing)).toEqual([bucket]);
  });

  it('counts none missing when only the file is gone from its folder', async () => {
    installPackages(0);
    fs.mkdirSync(path.dirname(vecPath));
    await startWorker();
    await vecStatus(PROJECTS[0]);
    await vi.advanceTimersByTimeAsync(VEC_RECHECK_DELAY_MS);

    expect(handledErrors).toHaveLength(1);
    expect(handledErrors[0]).toMatchObject({ fileExists: false, dirExists: true, unpackedMissing: '0', fileAppeared: false });
  });

  it('loads a file that appeared into every open database, and reports what was missing before it did', async () => {
    installPackages(2);
    await startWorker();
    for (const projectId of PROJECTS) {
      expect(await vecStatus(projectId)).toMatchObject({ hasVec: false, vecError: expect.any(String) });
    }
    installExtension();
    installPackages(0);

    await vi.advanceTimersByTimeAsync(VEC_RECHECK_DELAY_MS);

    expect(handledErrors).toHaveLength(1);
    expect(handledErrors[0]).toMatchObject({ fileExists: false, dirExists: false, unpackedMissing: '2-4', fileAppeared: true, lateLoad: 'loaded' });
    for (const projectId of PROJECTS) expect(await vecStatus(projectId)).toMatchObject({ hasVec: true, vecError: null });
  });

  // One database's failure neither stops the others nor hides behind one that loaded, in either order.
  it.each(PROJECTS)('tries every open database and reports the failure when %s will not take the late file', async (failingProjectId) => {
    installPackages(0);
    await startWorker();
    for (const projectId of PROJECTS) await vecStatus(projectId);
    installExtension();
    const attempted: string[] = [];
    const originalLoadExtension = Database.prototype.loadExtension;
    const loadSpy = vi.spyOn(Database.prototype, 'loadExtension').mockImplementation(function (this: Database.Database, file: string) {
      const projectId = path.basename(this.name, '.db');
      attempted.push(projectId);
      if (projectId === failingProjectId) throw new Error('Access is denied.');
      return originalLoadExtension.call(this, file);
    });
    try {
      await vi.advanceTimersByTimeAsync(VEC_RECHECK_DELAY_MS);
    } finally {
      loadSpy.mockRestore();
    }

    expect(attempted).toEqual(PROJECTS);
    expect(handledErrors).toHaveLength(1);
    expect(handledErrors[0]).toMatchObject({ fileAppeared: true, lateLoad: 'access_denied' });
    for (const projectId of PROJECTS) {
      expect(await vecStatus(projectId)).toMatchObject({ hasVec: projectId !== failingProjectId, vecError: expect.any(String) });
    }
  });

  it('says nothing of a late load when no database is open to take the file', async () => {
    installPackages(0);
    await startWorker();
    await vecStatus(PROJECTS[0]);
    await callWorker('project.close', { projectId: PROJECTS[0] });
    installExtension();

    await vi.advanceTimersByTimeAsync(VEC_RECHECK_DELAY_MS);

    expect(handledErrors).toHaveLength(1);
    expect(handledErrors[0]).toMatchObject({ fileAppeared: true });
    expect(handledErrors[0]).not.toHaveProperty('lateLoad');
  });

  it('keeps the error on the status line when the file that appeared will not load', async () => {
    installPackages(0);
    await startWorker();
    await vecStatus(PROJECTS[0]);
    fs.mkdirSync(path.dirname(vecPath));
    fs.writeFileSync(vecPath, Buffer.alloc(4096, 0x5a));

    await vi.advanceTimersByTimeAsync(VEC_RECHECK_DELAY_MS);

    expect(handledErrors).toHaveLength(1);
    // Two causes: the file was not found at start, and the one that came is not a library.
    expect(handledErrors[0]).toMatchObject({ loadCause: 'not_found', fileExists: false, fileAppeared: true, lateLoad: 'bad_image' });
    expect(await vecStatus(PROJECTS[0])).toMatchObject({ hasVec: false, vecError: expect.any(String) });
  });

  it('reports a file that is there and will not load at once, with neither new fact', async () => {
    fs.mkdirSync(path.dirname(vecPath), { recursive: true });
    fs.writeFileSync(vecPath, Buffer.alloc(4096, 0x5a));
    await startWorker();
    await vecStatus(PROJECTS[0]);

    expect(handledErrors).toHaveLength(1);
    expect(handledErrors[0]).toMatchObject({ fileExists: true });
    expect(handledErrors[0]).not.toHaveProperty('unpackedMissing');
    expect(handledErrors[0]).not.toHaveProperty('fileAppeared');
  });
});

describe('the packages counted', () => {
  // Red when a package joins or leaves asarUnpack without the list following it.
  it('are the ones electron-builder.yml unpacks by exact name', () => {
    const config = fs.readFileSync(path.resolve(__dirname, '../../electron-builder.yml'), 'utf-8').replace(/\r\n/g, '\n');
    const block = /\nasarUnpack:\n((?:[ \t].*\n)*)/.exec(config);
    if (!block) throw new Error('electron-builder.yml has no asarUnpack list');
    // A name with a wildcard is a platform package: which one ships differs per build.
    const exactNames = [...block[1].matchAll(/^\s*- "node_modules\/([^"*]+)\/\*\*"$/gm)].map((entry) => entry[1]);

    expect(exactNames.length).toBeGreaterThan(5);
    expect([...UNPACKED_PACKAGES].sort()).toEqual(exactNames.sort());
  });
});
