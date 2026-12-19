/**
 * Local artifacts (#1370): the edges the store, its file layer and the shared
 * helpers refuse or repair. A hand-edited record, a save past a limit, two saves
 * racing for the last slot, a link out of the artifacts folder, and the pure
 * path and manifest checks an agent's input passes through.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ABANDONED_STAGING_MS, isInsideRoot, localArtifactFs, mapInBatches, stagingName } from '../../src/main/artifacts/local/artifact-fs';
import { listedBoards } from '../../src/main/artifacts/local/canvas-manifest-file';
import { LocalArtifactRefusal, LocalArtifactStore, checkVersionFiles } from '../../src/main/artifacts/local/local-artifact-store';
import { isSafeRelativeFile, parseCanvasManifest, pickedOption } from '../../src/shared/artifacts/canvas-manifest';
import {
  MAX_ARTIFACT_FILES,
  MAX_ARTIFACT_FILE_BYTES,
  MAX_ARTIFACT_VERSION_BYTES,
  MAX_TASK_LOCAL_ARTIFACTS,
  isOriginalKind,
  isVersionNumber,
  parseLocalArtifactSummaries,
  versionsBefore,
} from '../../src/shared/artifacts/local-artifacts';

const TASK_ID = 'e6c16486-2e84-4348-85f6-a36480245a20';
const HAND_ARTIFACT_ID = 'abcdef012345';
const SAVED_AT = '2026-01-01T00:00:00.000Z';

function page(html = '<h1>Pricing</h1>') {
  return [{ path: 'index.html', bytes: Buffer.from(html) }];
}

describe('local artifact store: records read back from disk', () => {
  let projectPath: string;
  let store: LocalArtifactStore;

  beforeEach(() => {
    projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-artifact-limits-'));
    store = new LocalArtifactStore(localArtifactFs(projectPath));
  });

  afterEach(() => {
    fs.rmSync(projectPath, { recursive: true, force: true, maxRetries: 3 });
  });

  function handRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      id: HAND_ARTIFACT_ID,
      taskId: TASK_ID,
      name: 'Hand written',
      kind: 'page',
      original: null,
      versions: [{ number: 1, savedAt: SAVED_AT, bytes: 3 }],
      nextVersion: 2,
      createdAt: SAVED_AT,
      updatedAt: SAVED_AT,
      ...overrides,
    };
  }

  function writeHandRecord(record: Record<string, unknown>, folderArtifactId = HAND_ARTIFACT_ID, folderTaskId = TASK_ID): void {
    const folder = path.join(projectPath, '.kangentic', 'artifacts', folderTaskId, folderArtifactId);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'artifact.json'), JSON.stringify(record));
  }

  it('drops a version whose number no folder can have, and keeps a real one', async () => {
    const stamp = { savedAt: SAVED_AT, bytes: 1 };
    writeHandRecord(handRecord({
      versions: [{ number: 1.5, ...stamp }, { number: 0, ...stamp }, { number: -1, ...stamp }, { number: 1e9, ...stamp }, { number: 2, ...stamp }],
      nextVersion: 3,
    }));
    const artifact = await store.get(TASK_ID, HAND_ARTIFACT_ID);
    expect(artifact?.versions.map((version) => version.number)).toEqual([2]);
  });

  it('reads an unknown original kind as no original, and a known one as it is', async () => {
    writeHandRecord(handRecord({ original: { kind: 'sketchbook', bytes: 4, savedAt: SAVED_AT } }));
    expect((await store.get(TASK_ID, HAND_ARTIFACT_ID))?.original).toBeNull();
    writeHandRecord(handRecord({ original: { kind: 'figma', url: 'https://example.com/file', bytes: 0, savedAt: SAVED_AT } }));
    expect((await store.get(TASK_ID, HAND_ARTIFACT_ID))?.original).toMatchObject({ kind: 'figma', url: 'https://example.com/file' });
  });

  it('raises a nextVersion that is below the latest version, and leaves a higher one alone', async () => {
    const stamp = { savedAt: SAVED_AT, bytes: 1 };
    const threeVersions = [{ number: 1, ...stamp }, { number: 2, ...stamp }, { number: 3, ...stamp }];
    writeHandRecord(handRecord({ versions: threeVersions, nextVersion: 2 }));
    expect((await store.get(TASK_ID, HAND_ARTIFACT_ID))?.nextVersion).toBe(4);
    writeHandRecord(handRecord({ versions: threeVersions, nextVersion: 10 }));
    expect((await store.get(TASK_ID, HAND_ARTIFACT_ID))?.nextVersion).toBe(10);
  });

  it('reads a record with a non-integer nextVersion as no artifact', async () => {
    writeHandRecord(handRecord({ nextVersion: 2.5 }));
    expect(await store.get(TASK_ID, HAND_ARTIFACT_ID)).toBeNull();
  });

  it('reads a record whose id or task does not match its folder as no artifact', async () => {
    writeHandRecord(handRecord({ id: 'zzzzzzzzzzzz' }));
    expect(await store.get(TASK_ID, HAND_ARTIFACT_ID)).toBeNull();
    writeHandRecord(handRecord({ taskId: 'another-task' }));
    expect(await store.get(TASK_ID, HAND_ARTIFACT_ID)).toBeNull();
    // Control: the same record with matching ids is read.
    writeHandRecord(handRecord());
    expect((await store.get(TASK_ID, HAND_ARTIFACT_ID))?.name).toBe('Hand written');
  });
});

describe('local artifact store: unfinished saves and refused deletes', () => {
  let projectPath: string;
  let store: LocalArtifactStore;

  beforeEach(() => {
    projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-artifact-cleanup-'));
    store = new LocalArtifactStore(localArtifactFs(projectPath));
  });

  afterEach(() => {
    fs.rmSync(projectPath, { recursive: true, force: true, maxRetries: 3 });
  });

  it('removes a version folder the record does not list and a stray staging folder on the next save', async () => {
    const { artifact } = await store.saveVersion({ taskId: TASK_ID, name: 'Board', files: page() });
    const artifactFolder = store.artifactFolder(TASK_ID, artifact.id);
    const unrecorded = store.contentFolder(TASK_ID, artifact.id, 9);
    // A staging folder from a save that stopped long ago, past the wait a live copy gets.
    const staging = path.join(artifactFolder, stagingName('v3', Date.now() - ABANDONED_STAGING_MS - 60_000));
    for (const folder of [unrecorded, staging]) {
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, 'index.html'), 'half');
    }
    const next = await store.saveVersion({ taskId: TASK_ID, artifactId: artifact.id, files: page('<p>two</p>') });
    expect(next.version).toBe(2);
    expect(fs.existsSync(unrecorded)).toBe(false);
    expect(fs.existsSync(staging)).toBe(false);
    // The recorded versions are untouched.
    expect(fs.existsSync(store.contentFolder(TASK_ID, artifact.id, 1))).toBe(true);
    expect((await store.readFile(TASK_ID, artifact.id, 2, 'index.html'))?.toString()).toBe('<p>two</p>');
  });

  it('refuses a number that is not a version number and removes nothing', async () => {
    const { artifact } = await store.saveVersion({ taskId: TASK_ID, name: 'Board', files: page() });
    await store.saveVersion({ taskId: TASK_ID, artifactId: artifact.id, files: page() });
    for (const bad of [0, 1.5, Number.NaN]) {
      // Listed after a real version, so a refusal that checked only the first would still delete v1.
      await expect(store.deleteVersions(TASK_ID, artifact.id, [1, bad])).rejects.toMatchObject({ message: 'That version is gone.' });
      await expect(store.deleteVersions(TASK_ID, artifact.id, [bad])).rejects.toBeInstanceOf(LocalArtifactRefusal);
    }
    expect(fs.existsSync(store.contentFolder(TASK_ID, artifact.id, 1))).toBe(true);
    expect(fs.existsSync(store.contentFolder(TASK_ID, artifact.id, 2))).toBe(true);
    expect((await store.get(TASK_ID, artifact.id))?.versions.map((version) => version.number)).toEqual([1, 2]);
  });
});

describe('local artifact store: save limits', () => {
  let projectPath: string;
  let store: LocalArtifactStore;

  beforeEach(() => {
    projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-artifact-limits-'));
    store = new LocalArtifactStore(localArtifactFs(projectPath));
  });

  afterEach(() => {
    fs.rmSync(projectPath, { recursive: true, force: true, maxRetries: 3 });
  });

  it('refuses more than the file cap and accepts exactly the cap', async () => {
    const manyFiles = (count: number) => [
      ...page(),
      ...Array.from({ length: count - 1 }, (_, index) => ({ path: `assets/f${index}.txt`, bytes: Buffer.from('x') })),
    ];
    expect(checkVersionFiles(manyFiles(MAX_ARTIFACT_FILES))).toBe('page');
    await expect(store.saveVersion({ taskId: TASK_ID, name: 'Big', files: manyFiles(MAX_ARTIFACT_FILES + 1) })).rejects.toBeInstanceOf(LocalArtifactRefusal);
    expect(await store.list(TASK_ID)).toEqual([]);
  });

  it('refuses a file over the per-file cap and accepts one exactly at it', async () => {
    expect(checkVersionFiles([{ path: 'index.html', bytes: Buffer.alloc(MAX_ARTIFACT_FILE_BYTES) }])).toBe('page');
    await expect(store.saveVersion({
      taskId: TASK_ID,
      name: 'Heavy',
      files: [{ path: 'index.html', bytes: Buffer.alloc(MAX_ARTIFACT_FILE_BYTES + 1) }],
    })).rejects.toBeInstanceOf(LocalArtifactRefusal);
    expect(await store.list(TASK_ID)).toEqual([]);
  });

  it('refuses a version whose files together pass the whole-version cap', async () => {
    const eachSize = MAX_ARTIFACT_VERSION_BYTES / 4 + 1;
    expect(eachSize).toBeLessThanOrEqual(MAX_ARTIFACT_FILE_BYTES);
    const files = ['index.html', 'a.bin', 'b.bin', 'c.bin'].map((name) => ({ path: name, bytes: Buffer.alloc(eachSize) }));
    await expect(store.saveVersion({ taskId: TASK_ID, name: 'Huge', files })).rejects.toBeInstanceOf(LocalArtifactRefusal);
    expect(await store.list(TASK_ID)).toEqual([]);
  });

  it('refuses two paths that differ only in case, in a save and in an Original', async () => {
    const twins = [
      { path: 'Index.html', bytes: Buffer.from('a') },
      { path: 'index.html', bytes: Buffer.from('b') },
    ];
    await expect(store.saveVersion({ taskId: TASK_ID, name: 'Twins', files: twins })).rejects.toBeInstanceOf(LocalArtifactRefusal);
    await expect(store.saveOriginal({
      taskId: TASK_ID,
      name: 'Twins',
      kind: 'image',
      files: [{ path: 'Mock.png', bytes: Buffer.from([1]) }, { path: 'mock.png', bytes: Buffer.from([2]) }],
    })).rejects.toBeInstanceOf(LocalArtifactRefusal);
    expect(await store.list(TASK_ID)).toEqual([]);
  });

  it('lets only one of two new artifacts take the last slot of a task', async () => {
    for (let index = 0; index < MAX_TASK_LOCAL_ARTIFACTS - 1; index += 1) {
      await store.saveVersion({ taskId: TASK_ID, name: `Artifact ${index}`, files: page() });
    }
    expect(await store.list(TASK_ID)).toHaveLength(MAX_TASK_LOCAL_ARTIFACTS - 1);
    const outcomes = await Promise.allSettled([
      store.saveVersion({ taskId: TASK_ID, name: 'Racer one', files: page() }),
      store.saveVersion({ taskId: TASK_ID, name: 'Racer two', files: page() }),
    ]);
    expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
    const refused = outcomes.filter((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected');
    expect(refused).toHaveLength(1);
    expect(refused[0].reason).toBeInstanceOf(LocalArtifactRefusal);
    expect(await store.list(TASK_ID)).toHaveLength(MAX_TASK_LOCAL_ARTIFACTS);
  }, 60_000);
});

describe('artifact-fs', () => {
  describe.each([
    { label: 'posix', api: path.posix, root: '/data/project/.kangentic/artifacts', other: '/elsewhere/file' },
    { label: 'win32', api: path.win32, root: 'C:\\data\\project\\.kangentic\\artifacts', other: 'D:\\elsewhere\\file' },
  ])('isInsideRoot ($label)', ({ api, root, other }) => {
    it('is false for the root itself', () => {
      expect(isInsideRoot(root, root, api)).toBe(false);
    });

    it('is true for a child and a deeper child', () => {
      expect(isInsideRoot(root, api.join(root, 'task'), api)).toBe(true);
      expect(isInsideRoot(root, api.join(root, 'task', 'artifact', 'v1'), api)).toBe(true);
    });

    it('is false for the parent and for a path that climbs out', () => {
      expect(isInsideRoot(root, `${root}${api.sep}..`, api)).toBe(false);
      expect(isInsideRoot(root, `${root}${api.sep}..${api.sep}x`, api)).toBe(false);
    });

    it('is true for a sibling folder of the root named with two leading dots', () => {
      expect(isInsideRoot(root, `${root}${api.sep}..notes`, api)).toBe(true);
    });

    it('is false for an absolute path elsewhere', () => {
      expect(isInsideRoot(root, other, api)).toBe(false);
    });
  });

  describe('mapInBatches', () => {
    it('keeps the items order whatever order the work finishes in', async () => {
      const items = [0, 1, 2, 3, 4, 5];
      const results = await mapInBatches(items, 3, async (item) => {
        // Earlier items take longer, so completion order is the reverse of item order.
        await new Promise((resolve) => setTimeout(resolve, (items.length - item) * 4));
        return item * 10;
      });
      expect(results).toEqual([0, 10, 20, 30, 40, 50]);
    });

    it('never runs more than the limit at once, and does reach it', async () => {
      let live = 0;
      let peak = 0;
      await mapInBatches(Array.from({ length: 12 }, (_, index) => index), 3, async () => {
        live += 1;
        peak = Math.max(peak, live);
        await new Promise((resolve) => setTimeout(resolve, 5));
        live -= 1;
      });
      expect(peak).toBe(3);
    });

    it('rejects with the first failure', async () => {
      await expect(mapInBatches([1, 2, 3, 4], 2, async (item) => {
        if (item === 2) throw new Error('boom');
        await new Promise((resolve) => setTimeout(resolve, 5));
        return item;
      })).rejects.toThrow('boom');
    });

    it('starts no item after a failure, waits for the work already running, then rejects with the first failure', async () => {
      const started: number[] = [];
      const settled: number[] = [];
      const run = mapInBatches(Array.from({ length: 10 }, (_unused, index) => index), 3, async (item) => {
        started.push(item);
        if (item === 0) throw new Error('first failure');
        // The two running beside it outlast the failure, and one of them fails later too.
        await new Promise((resolve) => setTimeout(resolve, 20));
        settled.push(item);
        if (item === 2) throw new Error('later failure');
      });
      await expect(run).rejects.toThrow('first failure');
      // Every worker had settled when the call rejected, and none had gone on to a fourth item.
      expect(settled.sort()).toEqual([1, 2]);
      expect(started.sort((first, second) => first - second)).toEqual([0, 1, 2]);
    });

    it('resolves an empty list to an empty list', async () => {
      expect(await mapInBatches([], 4, async (item: number) => item)).toEqual([]);
    });
  });

  describe('localArtifactFs', () => {
    let projectPath: string;
    let outsidePath: string;

    beforeEach(() => {
      projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-artifact-fs-'));
      outsidePath = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-artifact-outside-'));
    });

    afterEach(() => {
      fs.rmSync(projectPath, { recursive: true, force: true, maxRetries: 3 });
      fs.rmSync(outsidePath, { recursive: true, force: true, maxRetries: 3 });
    });

    it('reads a file through a folder link that points outside the artifacts folder as absent', (context) => {
      const files = localArtifactFs(projectPath);
      const taskFolder = path.join(files.root, TASK_ID);
      fs.mkdirSync(taskFolder, { recursive: true });
      fs.writeFileSync(path.join(outsidePath, 'secret.txt'), 'outside');
      fs.writeFileSync(path.join(taskFolder, 'inside.txt'), 'inside');
      const link = path.join(taskFolder, 'linked');
      try {
        fs.symlinkSync(outsidePath, link, process.platform === 'win32' ? 'junction' : undefined);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EPERM') {
          context.skip('this account may not create a link here (EPERM)');
          return;
        }
        throw error;
      }
      return Promise.all([
        files.readFile(path.join(link, 'secret.txt'), 1000),
        // Control: a plain file under the root is read, so null above is the link's doing.
        files.readFile(path.join(taskFolder, 'inside.txt'), 1000),
      ]).then(([throughLink, plain]) => {
        expect(throughLink).toBeNull();
        expect(plain?.toString()).toBe('inside');
      });
    });

    /** A folder link (a junction on Windows, so no admin is needed), or null when this account may not make one. */
    function linkFolder(target: string, link: string): boolean {
      try {
        fs.symlinkSync(target, link, 'junction');
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EPERM') return false;
        throw error;
      }
    }

    it('refuses a write, a rename and a removal through a folder link that leaves the artifacts folder', async (context) => {
      const files = localArtifactFs(projectPath);
      fs.mkdirSync(files.root, { recursive: true });
      const linkedTask = path.join(files.root, 'linked-task');
      if (!linkFolder(outsidePath, linkedTask)) {
        context.skip('this account may not create a link here (EPERM)');
        return;
      }
      fs.mkdirSync(path.join(outsidePath, 'victim'));
      fs.writeFileSync(path.join(outsidePath, 'victim', 'keep.txt'), 'keep');
      const insideSource = path.join(files.root, 'plain-task');
      fs.mkdirSync(insideSource);

      await expect(files.writeFile(path.join(linkedTask, 'written.txt'), Buffer.from('x'))).rejects.toThrow(/leads out of the artifacts folder/);
      expect(fs.existsSync(path.join(outsidePath, 'written.txt'))).toBe(false);

      await expect(files.removeTree(path.join(linkedTask, 'victim'))).rejects.toThrow(/leads out of the artifacts folder/);
      expect(fs.readFileSync(path.join(outsidePath, 'victim', 'keep.txt'), 'utf8')).toBe('keep');

      // Either side of a rename: the target through the link, and the source through the link.
      await expect(files.renameFolder(insideSource, path.join(linkedTask, 'moved'))).rejects.toThrow(/leads out of the artifacts folder/);
      expect(fs.existsSync(path.join(outsidePath, 'moved'))).toBe(false);
      await expect(files.renameFolder(path.join(linkedTask, 'victim'), path.join(files.root, 'pulled'))).rejects.toThrow(/leads out of the artifacts folder/);
      expect(fs.existsSync(path.join(outsidePath, 'victim'))).toBe(true);
    });

    it('allows a write, a rename and a removal through a folder link that stays inside the artifacts folder', async (context) => {
      const files = localArtifactFs(projectPath);
      const realTask = path.join(files.root, 'real-task');
      fs.mkdirSync(path.join(realTask, 'sub'), { recursive: true });
      const aliasTask = path.join(files.root, 'alias-task');
      if (!linkFolder(realTask, aliasTask)) {
        context.skip('this account may not create a link here (EPERM)');
        return;
      }
      await files.writeFile(path.join(aliasTask, 'sub', 'a.txt'), Buffer.from('inside'));
      expect(fs.readFileSync(path.join(realTask, 'sub', 'a.txt'), 'utf8')).toBe('inside');
      await files.renameFolder(path.join(aliasTask, 'sub'), path.join(files.root, 'renamed'));
      expect(fs.existsSync(path.join(files.root, 'renamed', 'a.txt'))).toBe(true);
      await files.removeTree(path.join(files.root, 'renamed'));
      expect(fs.existsSync(path.join(files.root, 'renamed'))).toBe(false);
    });

    it('names its own folder in a refusal: drawings for a drawings fs, artifacts by default', async () => {
      const drawings = localArtifactFs(projectPath, 'drawings');
      const target = path.join(outsidePath, 'written.txt');
      await expect(drawings.writeFile(target, Buffer.from('x'))).rejects.toThrow(/outside the drawings folder/);
      await expect(drawings.removeTree(outsidePath)).rejects.toThrow(/outside the drawings folder/);
      expect(fs.existsSync(outsidePath)).toBe(true);
      await expect(localArtifactFs(projectPath).removeTree(outsidePath)).rejects.toThrow(/outside the artifacts folder/);
    });

    it('says a link leads out of the drawings folder, naming that folder', async (context) => {
      const drawings = localArtifactFs(projectPath, 'drawings');
      fs.mkdirSync(drawings.root, { recursive: true });
      const linked = path.join(drawings.root, 'linked-task');
      if (!linkFolder(outsidePath, linked)) {
        context.skip('this account may not create a link here (EPERM)');
        return;
      }
      await expect(drawings.writeFile(path.join(linked, 'x.txt'), Buffer.from('x'))).rejects.toThrow(/leads out of the drawings folder/);
      expect(fs.existsSync(path.join(outsidePath, 'x.txt'))).toBe(false);
    });

    it('opens a file inside its folder for reads of any span, and answers null for a missing one', async () => {
      const files = localArtifactFs(projectPath);
      const file = path.join(files.root, TASK_ID, 'clip.bin');
      await files.writeFile(file, Buffer.from('0123456789'));
      const handle = await files.openRead(file);
      expect(handle?.size).toBe(10);
      expect((await handle?.read(3, 4))?.toString()).toBe('3456');
      // Shorter only at the end of the file.
      expect((await handle?.read(8, 50))?.toString()).toBe('89');
      await handle?.close();
      expect(await files.openRead(path.join(files.root, TASK_ID, 'missing.bin'))).toBeNull();
      await expect(files.openRead(path.join(outsidePath, 'clip.bin'))).rejects.toThrow(/outside the artifacts folder/);
    });

    it('copies a local file in, refuses a file on a host, and stops before the copy when its signal has fired', async () => {
      const files = localArtifactFs(projectPath);
      const source = path.join(outsidePath, 'source.bin');
      fs.writeFileSync(source, 'copied bytes');
      const target = path.join(files.root, TASK_ID, 'original', 'source.bin');
      expect(await files.copyIn(target, { place: 'local', path: source, size: 12 })).toBe(12);
      expect(fs.readFileSync(target, 'utf8')).toBe('copied bytes');

      const refusedTarget = path.join(files.root, TASK_ID, 'original', 'from-host.bin');
      await expect(files.copyIn(refusedTarget, { place: 'host', path: source, size: 12 })).rejects.toThrow(/on a host cannot be copied/);
      expect(fs.existsSync(refusedTarget)).toBe(false);

      const stopped = new AbortController();
      stopped.abort(new Error('cancelled'));
      const stoppedTarget = path.join(files.root, TASK_ID, 'original', 'stopped.bin');
      await expect(files.copyIn(stoppedTarget, { place: 'local', path: source, size: 12, stop: stopped.signal })).rejects.toThrow('cancelled');
      expect(fs.existsSync(stoppedTarget)).toBe(false);

      await expect(files.copyIn(path.join(outsidePath, 'escaped.bin'), { place: 'local', path: source, size: 12 })).rejects.toThrow(/outside the artifacts folder/);
      expect(fs.existsSync(path.join(outsidePath, 'escaped.bin'))).toBe(false);
    });

    it('refuses to write, read, list or remove a path outside the artifacts folder', async () => {
      const files = localArtifactFs(projectPath);
      const target = path.join(outsidePath, 'written.txt');
      await expect(files.writeFile(target, Buffer.from('x'))).rejects.toThrow(/outside the artifacts folder/);
      expect(fs.existsSync(target)).toBe(false);
      await expect(files.readFile(target, 10)).rejects.toThrow(/outside the artifacts folder/);
      await expect(files.listDir(outsidePath)).rejects.toThrow(/outside the artifacts folder/);
      await expect(files.removeTree(outsidePath)).rejects.toThrow(/outside the artifacts folder/);
      expect(fs.existsSync(outsidePath)).toBe(true);
    });
  });
});

describe('isSafeRelativeFile', () => {
  it.each(['', '/a', 'a//b', 'a/../b', 'a/./b', 'a\\b', 'C:x', 'nul.html', 'boards/CON', 'com1.txt', 'name.', 'name ', 'a/b. /c', 'a<b.html', 'a>b.html', 'a"b.html', 'a|b.html', 'a?b.html', 'a*b.html', 'boards/*.html', 'a\u0000b.html', 'a\nb.html', 'a\tb.html', 'a\u007fb.html'])(
    'refuses %j',
    (candidate) => {
      expect(isSafeRelativeFile(candidate)).toBe(false);
    },
  );

  it.each(['boards/a.html', '..notes/a.html', 'console.html', 'index.html', 'assets/img/logo.png'])('accepts %j', (candidate) => {
    expect(isSafeRelativeFile(candidate)).toBe(true);
  });
});

describe('parseCanvasManifest', () => {
  const board = { file: 'a.html', title: 'A', width: 800 };
  const text = (boards: unknown) => JSON.stringify({ boards });

  it('accepts text that starts with a byte order mark', () => {
    const parsed = parseCanvasManifest(`\uFEFF${text([board])}`);
    expect('manifest' in parsed && parsed.manifest.boards).toEqual([board]);
  });

  it('refuses invalid JSON, an empty list and a board listed twice', () => {
    expect(parseCanvasManifest('{ not json')).toEqual({ error: 'canvas.json is not valid JSON.' });
    expect(parseCanvasManifest(text([]))).toMatchObject({ error: expect.stringContaining('no boards') });
    expect(parseCanvasManifest(text([board, { ...board, title: 'B' }]))).toMatchObject({ error: expect.stringContaining('listed twice') });
  });

  it('refuses two boards whose files differ only in case, and accepts two different names', () => {
    const upper = { ...board, file: 'Board.html' };
    const lower = { ...board, file: 'board.html', title: 'B' };
    expect(parseCanvasManifest(text([upper, lower]))).toMatchObject({ error: expect.stringContaining('listed twice') });
    expect('manifest' in parseCanvasManifest(text([upper, { ...lower, file: 'other.html' }]))).toBe(true);
  });

  it('refuses a width out of range or not a whole number, and accepts the range ends', () => {
    expect('error' in parseCanvasManifest(text([{ ...board, width: 239 }]))).toBe(true);
    expect('error' in parseCanvasManifest(text([{ ...board, width: 3841 }]))).toBe(true);
    expect('error' in parseCanvasManifest(text([{ ...board, width: 800.5 }]))).toBe(true);
    expect('error' in parseCanvasManifest(text([{ ...board, width: '800' }]))).toBe(true);
    expect('manifest' in parseCanvasManifest(text([{ ...board, width: 240 }]))).toBe(true);
    expect('manifest' in parseCanvasManifest(text([{ ...board, width: 3840 }]))).toBe(true);
  });

  it('refuses an option with no label and two recommended options', () => {
    expect(parseCanvasManifest(text([{ ...board, options: [{ recommended: true }] }]))).toMatchObject({ error: expect.stringContaining('label') });
    expect(parseCanvasManifest(text([{ ...board, options: [{ label: ' ' }] }]))).toMatchObject({ error: expect.stringContaining('label') });
    const twoRecommended = [{ label: 'One', recommended: true }, { label: 'Two', recommended: true }];
    expect(parseCanvasManifest(text([{ ...board, options: twoRecommended }]))).toMatchObject({ error: expect.stringContaining('more than one') });
  });

  it('keeps the owner\'s pick on a settled board, and refuses two picks or a pick that is not true or false', () => {
    const settled = parseCanvasManifest(text([{ ...board, options: [{ label: 'B1', recommended: true, picked: true }] }, { ...board, file: 'b.html', options: [{ label: 'C1' }, { label: 'C2', picked: false }] }]));
    if (!('manifest' in settled)) throw new Error(settled.error);
    expect(settled.manifest.boards[0].options).toEqual([{ label: 'B1', recommended: true, picked: true }]);
    expect(pickedOption(settled.manifest.boards[0])).toEqual({ option: { label: 'B1', recommended: true, picked: true }, index: 0 });
    // false is never written back, so an open board reads the same however it was spelled.
    expect(settled.manifest.boards[1].options).toEqual([{ label: 'C1' }, { label: 'C2' }]);
    expect(pickedOption(settled.manifest.boards[1])).toBeNull();
    const twoPicked = [{ label: 'One', picked: true }, { label: 'Two', picked: true }];
    expect(parseCanvasManifest(text([{ ...board, options: twoPicked }]))).toMatchObject({ error: expect.stringContaining('more than one option picked') });
    expect(parseCanvasManifest(text([{ ...board, options: [{ label: 'One', picked: 'yes' }] }]))).toMatchObject({ error: expect.stringContaining('picked must be true or false') });
  });

  it('returns trimmed titles and labels', () => {
    const parsed = parseCanvasManifest(text([{ ...board, title: '  Pricing  ', options: [{ label: '  Option 1 ', recommended: true }] }]));
    expect('manifest' in parsed && parsed.manifest.boards[0]).toEqual({
      file: 'a.html',
      title: 'Pricing',
      width: 800,
      options: [{ label: 'Option 1', recommended: true }],
    });
  });

  it('keeps a wireframe board, drops "real" as the default, and refuses any other fidelity', () => {
    const wireframe = parseCanvasManifest(text([{ ...board, fidelity: 'wireframe' }]));
    expect('manifest' in wireframe && wireframe.manifest.boards[0]).toEqual({ file: 'a.html', title: 'A', width: 800, fidelity: 'wireframe' });
    const real = parseCanvasManifest(text([{ ...board, fidelity: 'real' }]));
    expect('manifest' in real && real.manifest.boards[0]).toEqual({ file: 'a.html', title: 'A', width: 800 });
    expect(parseCanvasManifest(text([{ ...board, fidelity: 'medium' }]))).toMatchObject({ error: 'boards[0].fidelity must be "wireframe" or "real".' });
    expect(parseCanvasManifest(text([{ ...board, fidelity: true }]))).toMatchObject({ error: expect.stringContaining('fidelity') });
  });
});

describe('listedBoards fidelity', () => {
  it('keeps "wireframe" on a board it lists and leaves it off a "real" one', () => {
    const manifest = {
      boards: [
        { file: 'a.html', title: 'A', width: 800, fidelity: 'wireframe' },
        { file: 'b.html', title: 'B', width: 800, fidelity: 'real' },
      ],
    };
    const boards = listedBoards(Buffer.from(JSON.stringify(manifest)));
    expect(boards.map((listed) => listed.fidelity)).toEqual(['wireframe', undefined]);
    expect('fidelity' in boards[1]).toBe(false);
  });
});

describe('shared local artifact helpers', () => {
  const summary = { id: 'abcdef012345', name: 'Pricing', kind: 'page', latestVersion: 2, originalKind: 'web', originalUrl: null, createdAt: SAVED_AT, updatedAt: SAVED_AT };

  it('reads an empty index, a missing one and a damaged one as no artifacts', () => {
    expect(parseLocalArtifactSummaries('[]')).toEqual([]);
    expect(parseLocalArtifactSummaries(null)).toEqual([]);
    expect(parseLocalArtifactSummaries(undefined)).toEqual([]);
    expect(parseLocalArtifactSummaries('{"id":"abcdef012345"}')).toEqual([]);
    expect(parseLocalArtifactSummaries('not json')).toEqual([]);
  });

  it('keeps a good entry and drops one with a bad id or a bad kind', () => {
    const parsed = parseLocalArtifactSummaries(JSON.stringify([
      summary,
      { ...summary, id: 'short' },
      { ...summary, id: 'ABCDEF012345' },
      { ...summary, id: 'bbbbbbbbbbbb', kind: 'video' },
      { ...summary, id: 'cccccccccccc', name: 7 },
      'not an entry',
    ]));
    // An index written before publishing existed reads as never published.
    expect(parsed).toEqual([{ ...summary, published: null }]);
  });

  it('turns an unknown original kind and a non-version latestVersion into null', () => {
    const parsed = parseLocalArtifactSummaries(JSON.stringify([
      { ...summary, originalKind: 'sketchbook', latestVersion: 0 },
      { ...summary, id: 'bbbbbbbbbbbb', latestVersion: 1.5 },
      { ...summary, id: 'cccccccccccc', latestVersion: '2', updatedAt: undefined },
    ]));
    expect(parsed[0]).toMatchObject({ originalKind: null, latestVersion: null });
    expect(parsed[1]).toMatchObject({ originalKind: 'web', latestVersion: null });
    expect(parsed[2]).toMatchObject({ latestVersion: null, updatedAt: '' });
  });

  it('knows a version number from a number no folder can have', () => {
    for (const good of [1, 2, 9_999_999]) expect(isVersionNumber(good)).toBe(true);
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 10_000_000, '1', null, undefined]) {
      expect(isVersionNumber(bad)).toBe(false);
    }
  });

  it('knows an original kind from any other string', () => {
    for (const good of ['web', 'claude', 'figma', 'pdf', 'image']) expect(isOriginalKind(good)).toBe(true);
    for (const bad of ['sketch', '', 'WEB', 5, null]) expect(isOriginalKind(bad)).toBe(false);
  });

  it('lists the versions before a number, oldest first', () => {
    // Listed out of order: the helper sorts, so a record written newest first deletes the same set.
    const artifact = { versions: [5, 2, 4, 1].map((number) => ({ number, savedAt: SAVED_AT, bytes: number * 10 })) };
    const numbers = (number: number) => versionsBefore(artifact, number).map((version) => version.number);
    expect(numbers(4)).toEqual([1, 2]);
    expect(numbers(1)).toEqual([]);
    expect(numbers(99)).toEqual([1, 2, 4, 5]);
    // The entries keep their sizes, which the version menu sums.
    expect(versionsBefore(artifact, 4).map((version) => version.bytes)).toEqual([10, 20]);
  });
});
