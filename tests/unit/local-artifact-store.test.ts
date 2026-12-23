/**
 * The local artifact store (#1370): version numbers that never come back, whole
 * versions, races, refusals an agent can act on. The same store runs on a remote
 * project's host through `hostArtifactFs`, so the last block runs it through the
 * real scripts on a real shell, and checks the scripts refuse a path outside the
 * artifacts folder.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ABANDONED_STAGING_MS, localArtifactFs, stagingName } from '../../src/main/artifacts/local/artifact-fs';
import { hostArtifactFs } from '../../src/main/artifacts/local/host-artifact-fs';
import { copyKitInto, writeDesignKit } from '../../src/main/artifacts/local/design-kit';
import { DESIGN_KIT_FOLDER } from '../../src/main/artifacts/local/kit-folders';
import { runHostCommand } from '../../src/main/remote/helper/host-command';
import type { HostCommandAccess } from '../../src/main/remote/host-transfer';
import { LocalArtifactRefusal, LocalArtifactStore, checkVersionFiles } from '../../src/main/artifacts/local/local-artifact-store';
import { parseCanvasManifest } from '../../src/shared/artifacts/canvas-manifest';
import { newestCanvasBoards, wireframeBoardsOf } from '../../src/main/artifacts/local/canvas-manifest-file';
import { MAX_ARTIFACT_FILES, MAX_ARTIFACT_VERSION_BYTES, neverCopied, shownPdf, summarizeLocalArtifact, versionsBefore } from '../../src/shared/artifacts/local-artifacts';
import { readHostSource, readLocalSource } from '../../src/main/artifacts/local/artifact-source-files';

const TASK_ID = 'e6c16486-2e84-4348-85f6-a36480245a20';

function page(html = '<h1>Pricing</h1>') {
  return [{ path: 'index.html', bytes: Buffer.from(html) }];
}

function canvas() {
  const manifest = { boards: [{ file: 'boards/a.html', title: 'A', width: 960, options: [{ label: '1' }, { label: '2', recommended: true }] }] };
  return [
    { path: 'canvas.json', bytes: Buffer.from(JSON.stringify(manifest)) },
    { path: 'boards/a.html', bytes: Buffer.from('<p>a</p>') },
  ];
}

describe('canvas manifest', () => {
  it('accepts a board list and refuses what an agent can fix', () => {
    expect('manifest' in parseCanvasManifest(JSON.stringify({ boards: [{ file: 'a.html', title: 'A', width: 800 }] }))).toBe(true);
    expect(parseCanvasManifest('nope')).toEqual({ error: 'canvas.json is not valid JSON.' });
    expect('error' in parseCanvasManifest(JSON.stringify({ boards: [] }))).toBe(true);
    expect('error' in parseCanvasManifest(JSON.stringify({ boards: [{ file: '../a.html', title: 'A', width: 800 }] }))).toBe(true);
    expect('error' in parseCanvasManifest(JSON.stringify({ boards: [{ file: 'a.html', title: 'A', width: 10 }] }))).toBe(true);
    const twoRecommended = { boards: [{ file: 'a.html', title: 'A', width: 800, options: [{ label: '1', recommended: true }, { label: '2', recommended: true }] }] };
    expect('error' in parseCanvasManifest(JSON.stringify(twoRecommended))).toBe(true);
  });
});

describe('checkVersionFiles', () => {
  it('tells a page from a canvas', () => {
    expect(checkVersionFiles(page())).toBe('page');
    expect(checkVersionFiles(canvas())).toBe('canvas');
  });

  it('refuses a canvas that names a missing board, and a save with no entry file', () => {
    expect(() => checkVersionFiles([canvas()[0]])).toThrow(LocalArtifactRefusal);
    expect(() => checkVersionFiles([{ path: 'other.html', bytes: Buffer.from('x') }])).toThrow(/index\.html/);
    expect(() => checkVersionFiles([{ path: '../index.html', bytes: Buffer.from('x') }])).toThrow(LocalArtifactRefusal);
  });
});

describe('LocalArtifactStore', () => {
  let projectPath: string;
  let store: LocalArtifactStore;

  beforeEach(() => {
    projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-artifacts-'));
    store = new LocalArtifactStore(localArtifactFs(projectPath));
  });

  afterEach(() => {
    fs.rmSync(projectPath, { recursive: true, force: true, maxRetries: 3 });
  });

  it('lists a version on this computer by path and size, and leaves its hashes to the caller', async () => {
    const { artifact } = await store.saveVersion({ taskId: TASK_ID, name: 'Board', files: canvas() });
    const listed = await store.versionListing(TASK_ID, artifact.id, 1);
    expect(listed.sort((left, right) => left.path.localeCompare(right.path))).toEqual([
      { path: 'boards/a.html', size: canvas()[1].bytes.length, hash: null },
      { path: 'canvas.json', size: canvas()[0].bytes.length, hash: null },
    ]);
  });

  // A board's frame runs no plugin, so a PDF drawn as a page is an empty board.
  it('says which version is a PDF, so the view opens it in the PDF viewer', async () => {
    const pdf = path.join(projectPath, 'Project brief.pdf');
    fs.writeFileSync(pdf, '%PDF-1.4');
    const { artifact } = await store.saveVersion({ taskId: TASK_ID, name: 'Brief', files: await readLocalSource(pdf) });
    const withLink = [{ path: 'index.html', bytes: Buffer.from('<a href="Project brief.pdf">The brief</a>') }, { path: 'Project brief.pdf', bytes: Buffer.from('%PDF-1.4') }];
    await store.saveVersion({ taskId: TASK_ID, artifactId: artifact.id, files: withLink });

    const read = await store.get(TASK_ID, artifact.id);
    expect(read && shownPdf(read, 1)).toBe('Project brief.pdf');
    // A page an agent wrote beside a PDF is still a page.
    expect(read && shownPdf(read, 2)).toBeNull();
  });

  it('forgets the PDF of a version a later save of the same build replaced with a page', async () => {
    const pdf = path.join(projectPath, 'Brief.pdf');
    fs.writeFileSync(pdf, '%PDF-1.4');
    const { artifact } = await store.saveVersion({ taskId: TASK_ID, name: 'Brief', files: await readLocalSource(pdf) });
    const saved = await store.saveVersion({ taskId: TASK_ID, artifactId: artifact.id, files: page(), replaceVersion: 1 });
    expect(saved.replaced).toBe(true);
    expect(shownPdf(saved.artifact, 1)).toBeNull();
  });

  it('saves v1 as a new artifact and later saves as the next numbers', async () => {
    const first = await store.saveVersion({ taskId: TASK_ID, name: 'Pricing page', files: page() });
    expect(first.version).toBe(1);
    expect(first.created).toBe(true);
    const second = await store.saveVersion({ taskId: TASK_ID, artifactId: first.artifact.id, files: page('<h1>v2</h1>') });
    expect(second.version).toBe(2);
    expect((await store.readFile(TASK_ID, first.artifact.id, 2, 'index.html'))?.toString()).toBe('<h1>v2</h1>');
    expect((await store.readFile(TASK_ID, first.artifact.id, 1, 'index.html'))?.toString()).toBe('<h1>Pricing</h1>');
    const listed = await store.list(TASK_ID);
    expect(listed.map((artifact) => artifact.versions.map((version) => version.number))).toEqual([[1, 2]]);
  });

  it('never reuses a deleted version number', async () => {
    const { artifact } = await store.saveVersion({ taskId: TASK_ID, name: 'Board', files: canvas() });
    await store.saveVersion({ taskId: TASK_ID, artifactId: artifact.id, files: canvas() });
    await store.deleteVersions(TASK_ID, artifact.id, [2]);
    const next = await store.saveVersion({ taskId: TASK_ID, artifactId: artifact.id, files: canvas() });
    expect(next.version).toBe(3);
    expect(fs.existsSync(path.join(store.contentFolder(TASK_ID, artifact.id, 2)))).toBe(false);
  });

  it('deletes previous versions and keeps the open one', async () => {
    const { artifact } = await store.saveVersion({ taskId: TASK_ID, name: 'Board', files: page() });
    for (let index = 0; index < 3; index += 1) await store.saveVersion({ taskId: TASK_ID, artifactId: artifact.id, files: page() });
    const current = await store.get(TASK_ID, artifact.id);
    expect(current && versionsBefore(current, 3).map((version) => version.number)).toEqual([1, 2]);
    const after = await store.deleteVersions(TASK_ID, artifact.id, [1, 2]);
    expect(after.versions.map((version) => version.number)).toEqual([3, 4]);
  });

  it('gives two saves that race different numbers', async () => {
    const { artifact } = await store.saveVersion({ taskId: TASK_ID, name: 'Board', files: page() });
    const results = await Promise.all([1, 2, 3].map(() => store.saveVersion({ taskId: TASK_ID, artifactId: artifact.id, files: page() })));
    expect(results.map((result) => result.version).sort()).toEqual([2, 3, 4]);
  });

  it('replaces the latest version for its build, and makes a new one when that version is gone or older', async () => {
    const { artifact } = await store.saveVersion({ taskId: TASK_ID, name: 'Board', files: page('<p>one</p>') });
    const replaced = await store.saveVersion({ taskId: TASK_ID, artifactId: artifact.id, files: canvas(), replaceVersion: 1 });
    expect(replaced).toMatchObject({ version: 1, replaced: true, created: false });
    expect(replaced.artifact.kind).toBe('canvas');
    expect(replaced.artifact.versions.map((version) => version.number)).toEqual([1]);
    expect(replaced.artifact.nextVersion).toBe(2);
    // The old page is gone from the folder: the version was replaced whole.
    expect(await store.readFile(TASK_ID, artifact.id, 1, 'index.html')).toBeNull();
    expect((await store.readFile(TASK_ID, artifact.id, 1, 'boards/a.html'))?.toString()).toBe('<p>a</p>');

    const second = await store.saveVersion({ taskId: TASK_ID, artifactId: artifact.id, files: page('<p>two</p>') });
    expect(second).toMatchObject({ version: 2, replaced: false });
    // A build whose version is no longer the latest makes a new version.
    const stale = await store.saveVersion({ taskId: TASK_ID, artifactId: artifact.id, files: page('<p>three</p>'), replaceVersion: 1 });
    expect(stale).toMatchObject({ version: 3, replaced: false });
    await store.deleteVersions(TASK_ID, artifact.id, [3]);
    const afterDelete = await store.saveVersion({ taskId: TASK_ID, artifactId: artifact.id, files: page('<p>four</p>'), replaceVersion: 3 });
    expect(afterDelete).toMatchObject({ version: 4, replaced: false });
  });

  it('keeps the version it was replacing whole when the new files cannot be renamed in', async () => {
    const { artifact } = await store.saveVersion({ taskId: TASK_ID, name: 'Board', files: page('<p>one</p>') });
    const real = localArtifactFs(projectPath);
    // As Windows does when the viewer holds a file of the folder open.
    const refusing = { ...real, renameFolder: async (fromPath: string, toPath: string) => {
      const newFiles = path.basename(fromPath).startsWith('.save.staging-');
      if (newFiles && path.basename(toPath) === 'v1') throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return real.renameFolder(fromPath, toPath);
    } };
    const blocked = new LocalArtifactStore(refusing);
    await expect(blocked.saveVersion({ taskId: TASK_ID, artifactId: artifact.id, files: page('<p>two</p>'), replaceVersion: 1 })).rejects.toThrow('busy');
    expect((await store.readFile(TASK_ID, artifact.id, 1, 'index.html'))?.toString()).toBe('<p>one</p>');
    expect((await store.get(TASK_ID, artifact.id))?.versions.map((version) => version.number)).toEqual([1]);

    // Once the rename goes through, the replace leaves no aside behind.
    await store.saveVersion({ taskId: TASK_ID, artifactId: artifact.id, files: page('<p>three</p>'), replaceVersion: 1 });
    expect((await store.readFile(TASK_ID, artifact.id, 1, 'index.html'))?.toString()).toBe('<p>three</p>');
    expect(fs.readdirSync(path.join(projectPath, '.kangentic', 'artifacts', TASK_ID, artifact.id)).filter((name) => name.startsWith('.'))).toEqual([]);
  });

  it('lists the others when one artifact is deleted while the list is being read', async () => {
    const { artifact: kept } = await store.saveVersion({ taskId: TASK_ID, name: 'Kept', files: page() });
    const { artifact: deleted } = await store.saveVersion({ taskId: TASK_ID, name: 'Deleted', files: page() });
    const realRead = fs.promises.readFile;
    // The delete lands after the record was checked and before it is read.
    const read = vi.spyOn(fs.promises, 'readFile').mockImplementation((async (...args: Parameters<typeof realRead>) => {
      if (String(args[0]).includes(deleted.id)) fs.rmSync(store.artifactFolder(TASK_ID, deleted.id), { recursive: true, force: true });
      return realRead(...args);
    }) as typeof realRead);
    try {
      expect((await store.list(TASK_ID)).map((artifact) => artifact.id)).toEqual([kept.id]);
    } finally {
      read.mockRestore();
    }
  });

  it('gives the next new version the notes sent for it, and keeps them across a restart and a replace', async () => {
    const { artifact } = await store.saveVersion({ taskId: TASK_ID, name: 'Board', files: page() });
    await store.addPendingPrompt(TASK_ID, artifact.id, ['Bluer']);
    await store.addPendingPrompt(TASK_ID, artifact.id, ['Tighter', 'Larger type']);
    const restarted = new LocalArtifactStore(localArtifactFs(projectPath));
    const { artifact: saved } = await restarted.saveVersion({ taskId: TASK_ID, artifactId: artifact.id, files: page('<p>two</p>') });
    expect(saved.versions.map((version) => version.prompt)).toEqual([undefined, ['Bluer', 'Tighter', 'Larger type']]);
    await restarted.saveVersion({ taskId: TASK_ID, artifactId: artifact.id, files: page('<p>again</p>'), replaceVersion: 2 });
    await restarted.saveVersion({ taskId: TASK_ID, artifactId: artifact.id, files: page('<p>three</p>') });
    const read = await store.get(TASK_ID, artifact.id);
    expect(read?.versions.map((version) => version.prompt?.length)).toEqual([undefined, 3, undefined]);
  });

  it('keeps where an artifact was published across a restart, later saves and deletes, without moving its age', async () => {
    const { artifact } = await store.saveVersion({ taskId: TASK_ID, name: 'Board', files: page() });
    const published = { url: 'https://claude.ai/public/artifacts/0000aaaa-1111-2222-3333-444455556666', version: 1, accountId: 'account-1', publishedAt: '2026-12-10T00:00:00.000Z' };
    const marked = await store.setPublished(TASK_ID, artifact.id, published);
    expect(marked?.updatedAt).toBe(artifact.updatedAt);
    const restarted = new LocalArtifactStore(localArtifactFs(projectPath));
    expect((await restarted.get(TASK_ID, artifact.id))?.published).toEqual(published);
    await restarted.addPendingPrompt(TASK_ID, artifact.id, ['Bluer']);
    await restarted.saveVersion({ taskId: TASK_ID, artifactId: artifact.id, files: page('<p>two</p>') });
    await restarted.saveVersion({ taskId: TASK_ID, artifactId: artifact.id, files: page('<p>again</p>'), replaceVersion: 2 });
    await restarted.deleteVersions(TASK_ID, artifact.id, [2]);
    expect((await store.get(TASK_ID, artifact.id))?.published).toEqual(published);
    expect(await store.setPublished(TASK_ID, 'zzzzzzzzzzzz', published)).toBeNull();
  });

  it('keeps a published canvas\'s form and file list through a restart, and the row the view gets leaves the files out', async () => {
    const { artifact } = await store.saveVersion({ taskId: TASK_ID, name: 'Board', files: canvas() });
    const published = {
      url: 'https://claude.ai/public/artifacts/0000aaaa-1111-2222-3333-444455556666', version: 1, form: 'canvas' as const,
      files: ['canvas.json', 'boards/a.html'], publishedAt: '2026-12-10T00:00:00.000Z',
    };
    await store.setPublished(TASK_ID, artifact.id, published);
    const restarted = new LocalArtifactStore(localArtifactFs(projectPath));
    const read = await restarted.get(TASK_ID, artifact.id);
    expect(read?.published).toEqual(published);
    const { files: _files, ...listed } = published;
    const summary = summarizeLocalArtifact(read!);
    expect(summary.published).toEqual(listed);
    expect(summary.published).not.toHaveProperty('files');
  });

  it('keeps who sent each note beside it, through the version that takes them and a failed send', async () => {
    const { artifact } = await store.saveVersion({ taskId: TASK_ID, name: 'Board', files: page() });
    await store.addPendingPrompt(TASK_ID, artifact.id, ['Bluer']);
    await store.addPendingPrompt(TASK_ID, artifact.id, ['Option A2'], 'task_agent');
    await store.addPendingPrompt(TASK_ID, artifact.id, ['Option A2'], 'task_agent');
    // A failed relay takes back the relayed copy, never an owner's note with the same words.
    await store.addPendingPrompt(TASK_ID, artifact.id, ['Option A2']);
    await store.dropPendingPrompt(TASK_ID, artifact.id, ['Option A2'], 'task_agent');
    const pending = await store.get(TASK_ID, artifact.id);
    expect(pending?.pendingPrompt).toEqual(['Bluer', 'Option A2', 'Option A2']);
    expect(pending?.pendingPromptFrom).toEqual(['owner', 'task_agent', 'owner']);

    const restarted = new LocalArtifactStore(localArtifactFs(projectPath));
    const { artifact: saved } = await restarted.saveVersion({ taskId: TASK_ID, artifactId: artifact.id, files: page('<p>two</p>') });
    expect(saved.versions[1].prompt).toEqual(['Bluer', 'Option A2', 'Option A2']);
    expect(saved.versions[1].promptFrom).toEqual(['owner', 'task_agent', 'owner']);
    expect(saved.pendingPromptFrom).toBeUndefined();

    // Notes the owner sent alone keep no sender list.
    await restarted.addPendingPrompt(TASK_ID, artifact.id, ['Tighter']);
    const { artifact: third } = await restarted.saveVersion({ taskId: TASK_ID, artifactId: artifact.id, files: page('<p>three</p>') });
    expect(third.versions[2].prompt).toEqual(['Tighter']);
    expect(third.versions[2]).not.toHaveProperty('promptFrom');
  });

  it('reads a sender list that does not fit its notes as the owner\'s, and records the lane a version was saved in', async () => {
    const { artifact } = await store.saveVersion({ taskId: TASK_ID, name: 'Board', files: page(), savedInLane: 'lane-design' });
    await store.saveVersion({ taskId: TASK_ID, artifactId: artifact.id, files: page('<p>two</p>'), savedInLane: 'lane-planning' });
    const recordPath = path.join(projectPath, '.kangentic', 'artifacts', TASK_ID, artifact.id, 'artifact.json');
    const record: { versions: { savedInLane?: string; prompt?: string[]; promptFrom?: string[] }[]; pendingPrompt?: string[] } = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
    expect(record.versions.map((version) => version.savedInLane)).toEqual(['lane-design', 'lane-planning']);

    record.versions[1].prompt = ['One', 'Two'];
    record.versions[1].promptFrom = ['task_agent'];
    record.pendingPrompt = ['Three'];
    record.pendingPromptFrom = ['someone'];
    fs.writeFileSync(recordPath, JSON.stringify(record));
    const read = await new LocalArtifactStore(localArtifactFs(projectPath)).get(TASK_ID, artifact.id);
    expect(read?.versions[1].prompt).toEqual(['One', 'Two']);
    expect(read?.versions[1]).not.toHaveProperty('promptFrom');
    expect(read?.pendingPrompt).toEqual(['Three']);
    expect(read).not.toHaveProperty('pendingPromptFrom');
  });

  // A brief the task's agent sends names the wireframe boards of the canvas the Design agent last saved.
  it('reads the wireframe boards of the task\'s newest canvas, and none when it has no canvas', async () => {
    expect(await newestCanvasBoards(store, TASK_ID)).toEqual([]);
    await store.saveVersion({ taskId: TASK_ID, name: 'Report', files: page() });
    expect(await newestCanvasBoards(store, TASK_ID)).toEqual([]);

    const older = await store.saveVersion({ taskId: TASK_ID, name: 'Old canvas', files: canvas() });
    const wireframed = {
      boards: [
        { file: 'boards/a.html', title: 'Real screen', width: 960 },
        { file: 'boards/b.html', title: 'Sketch', width: 960, fidelity: 'wireframe' },
      ],
    };
    await store.saveVersion({
      taskId: TASK_ID, name: 'New canvas', files: [
        { path: 'canvas.json', bytes: Buffer.from(JSON.stringify(wireframed)) },
        { path: 'boards/a.html', bytes: Buffer.from('<p>a</p>') },
        { path: 'boards/b.html', bytes: Buffer.from('<p>b</p>') },
      ],
    });
    expect(wireframeBoardsOf(await newestCanvasBoards(store, TASK_ID))).toEqual([{ index: 1, title: 'Sketch' }]);

    // A later save of the older canvas makes it the newest.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await store.saveVersion({ taskId: TASK_ID, artifactId: older.artifact.id, files: canvas() });
    expect(wireframeBoardsOf(await newestCanvasBoards(store, TASK_ID))).toEqual([]);
  });

  it('takes back the notes of a send that failed, and only those', async () => {
    const { artifact } = await store.saveVersion({ taskId: TASK_ID, name: 'Board', files: page() });
    await store.addPendingPrompt(TASK_ID, artifact.id, ['Kept', 'Failed']);
    await store.addPendingPrompt(TASK_ID, artifact.id, ['Failed']);
    await store.dropPendingPrompt(TASK_ID, artifact.id, ['Failed']);
    await store.dropPendingPrompt(TASK_ID, artifact.id, ['Never sent']);
    expect((await store.get(TASK_ID, artifact.id))?.pendingPrompt).toEqual(['Kept', 'Failed']);
  });

  it('refuses an unknown artifact id with what to do', async () => {
    await expect(store.saveVersion({ taskId: TASK_ID, artifactId: 'aaaaaaaaaaaa', files: page() })).rejects.toThrow(/kangentic_artifact_list/);
    await expect(store.saveVersion({ taskId: TASK_ID, artifactId: '../x', files: page() })).rejects.toThrow(LocalArtifactRefusal);
  });

  it('clears a version folder a failed save left behind before the next save', async () => {
    const { artifact } = await store.saveVersion({ taskId: TASK_ID, name: 'Board', files: page() });
    const stray = store.contentFolder(TASK_ID, artifact.id, 2);
    fs.mkdirSync(stray, { recursive: true });
    fs.writeFileSync(path.join(stray, 'index.html'), 'half');
    const next = await store.saveVersion({ taskId: TASK_ID, artifactId: artifact.id, files: page('<p>whole</p>') });
    expect(next.version).toBe(2);
    expect((await store.readFile(TASK_ID, artifact.id, 2, 'index.html'))?.toString()).toBe('<p>whole</p>');
  });

  it('keeps an Original with no version, then deletes a whole task', async () => {
    const original = await store.saveOriginal({ taskId: TASK_ID, name: 'Mock', kind: 'image', files: [{ path: 'mock.png', bytes: Buffer.from([1, 2, 3]) }] });
    expect(original.versions).toEqual([]);
    expect(original.original?.bytes).toBe(3);
    expect(await store.contentBytes(TASK_ID, original.id, 'original')).toBe(3);
    expect(original.original?.readable).toBeUndefined();
    // A readable copy is kept on the record and read back; one naming a file not saved is dropped.
    const word = await store.saveOriginal({
      taskId: TASK_ID,
      name: 'Plan',
      kind: 'document',
      readable: 'readable.md',
      files: [{ path: 'plan.docx', bytes: Buffer.from([1]) }, { path: 'readable.md', bytes: Buffer.from('# Plan') }, ...page()],
    });
    expect(word.original?.file).toBe('plan.docx');
    expect((await store.get(TASK_ID, word.id))?.original?.readable).toBe('readable.md');
    const stray = await store.saveOriginal({ taskId: TASK_ID, name: 'Stray', kind: 'document', readable: 'missing.md', files: [{ path: 'x.docx', bytes: Buffer.from([1]) }] });
    expect(stray.original?.readable).toBeUndefined();
    await store.deleteTask(TASK_ID);
    expect(await store.list(TASK_ID)).toEqual([]);
  });

  it('retakes a link Original only until its first version, and freezes it after', async () => {
    const linked = await store.saveOriginal({ taskId: TASK_ID, name: 'Checkout', kind: 'web', url: 'https://example.com/checkout', files: page('<p>sign in</p>') });
    const retaken = await store.retakeOriginal(TASK_ID, linked.id, page('<p>signed in</p>'));
    expect(retaken.retaken).toBe(true);
    expect((await store.readFile(TASK_ID, linked.id, 'original', 'index.html'))?.toString()).toBe('<p>signed in</p>');
    // A copy taken again is no new work: the overview's order and "time ago" stay.
    expect(retaken.artifact.updatedAt).toBe(linked.updatedAt);

    // A canvas that lost a board is copied without it: no file of the copy before stays.
    await store.retakeOriginal(TASK_ID, linked.id, [...page('<p>signed in</p>'), { path: 'board-02.html', bytes: Buffer.from('<p>second</p>') }]);
    expect(await store.readFile(TASK_ID, linked.id, 'original', 'board-02.html')).not.toBeNull();
    await store.retakeOriginal(TASK_ID, linked.id, page('<p>signed in</p>'));
    expect(await store.readFile(TASK_ID, linked.id, 'original', 'board-02.html')).toBeNull();

    await store.saveVersion({ taskId: TASK_ID, artifactId: linked.id, files: page('<p>v1</p>') });
    const frozen = await store.retakeOriginal(TASK_ID, linked.id, page('<p>changed again</p>'));
    expect(frozen.retaken).toBe(false);
    expect((await store.readFile(TASK_ID, linked.id, 'original', 'index.html'))?.toString()).toBe('<p>signed in</p>');

    // A dropped file has no link to load again.
    const dropped = await store.saveOriginal({ taskId: TASK_ID, name: 'Mock', kind: 'image', files: [{ path: 'mock.png', bytes: Buffer.from([1]) }] });
    expect((await store.retakeOriginal(TASK_ID, dropped.id, page())).retaken).toBe(false);

    // An agent's capture has one, and loading it again would replace the page the agent was on.
    const captured = await store.saveOriginal({ taskId: TASK_ID, name: 'App', kind: 'web', url: 'http://localhost:3000/', captured: true, files: page('<p>signed in app</p>') });
    expect((await store.get(TASK_ID, captured.id))?.original?.captured).toBe(true);
    expect((await store.retakeOriginal(TASK_ID, captured.id, page('<p>sign in</p>'))).retaken).toBe(false);
  });

  // Opening the overview replaced a good canvas with claude.ai's "Page not found", name and all.
  it('keeps a good copy and its name when the page taken again only stands in for it', async () => {
    const linked = await store.saveOriginal({ taskId: TASK_ID, name: 'Checkout canvas', kind: 'claude', url: 'https://claude.ai/artifact/x', files: page('<p>boards</p>') });
    const kept = await store.retakeOriginal(TASK_ID, linked.id, page('<p>not found</p>'), 'Page not found', true);
    expect(kept).toMatchObject({ retaken: false, renamed: false, artifact: { name: 'Checkout canvas' } });
    expect((await store.readFile(TASK_ID, linked.id, 'original', 'index.html'))?.toString()).toBe('<p>boards</p>');
  });

  it('replaces a copy that was itself provisional, and the page behind it is then kept', async () => {
    const linked = await store.saveOriginal({ taskId: TASK_ID, name: 'Sign in', kind: 'web', url: 'https://example.com/report', provisional: true, files: page('<p>sign in</p>') });
    expect((await store.get(TASK_ID, linked.id))?.original?.provisional).toBe(true);
    expect((await store.retakeOriginal(TASK_ID, linked.id, page('<p>sign in again</p>'), 'Sign in', true)).retaken).toBe(true);
    expect((await store.retakeOriginal(TASK_ID, linked.id, page('<p>report</p>'), 'Report')).retaken).toBe(true);
    expect((await store.get(TASK_ID, linked.id))?.original?.provisional).toBeUndefined();
    expect((await store.retakeOriginal(TASK_ID, linked.id, page('<p>sign in</p>'), 'Sign in', true)).retaken).toBe(false);
    expect((await store.get(TASK_ID, linked.id))?.name).toBe('Report');
  });

  // An older build saved a 404 or a sign-in as the copy (#1470). Any copy of the link ends that, a
  // provisional one too, or a public page with a password field would count as never copied for good.
  it.each([[false], [true]])('a copy in place of an old stand-in clears its mark, provisional or not (%s)', async (provisional) => {
    const linked = await store.saveOriginal({ taskId: TASK_ID, name: 'Page not found', kind: 'web', url: 'https://example.com/old', files: page('<p>404</p>') });
    const recordPath = path.join(projectPath, '.kangentic', 'artifacts', TASK_ID, linked.id, 'artifact.json');
    const record = JSON.parse(fs.readFileSync(recordPath, 'utf8')) as { original: Record<string, unknown> };
    record.original.standIn = true;
    fs.writeFileSync(recordPath, JSON.stringify(record));
    const old = await store.get(TASK_ID, linked.id);
    expect(old && neverCopied(old)).toBe(true);

    expect((await store.retakeOriginal(TASK_ID, linked.id, page('<p>report</p>'), 'Report', provisional)).retaken).toBe(true);
    const filled = await store.get(TASK_ID, linked.id);
    expect(filled && neverCopied(filled)).toBe(false);
    expect(filled?.original?.provisional).toBe(provisional ? true : undefined);
  });

  // #1452: a retake follows the page's name until a person or an agent names the copy.
  it('renames a retaken copy until a rename or a named save chooses its name', async () => {
    const linked = await store.saveOriginal({ taskId: TASK_ID, name: 'Sign in', kind: 'web', url: 'https://example.com/review', files: page('<p>sign in</p>') });
    const followed = await store.retakeOriginal(TASK_ID, linked.id, page('<p>review</p>'), 'Checkout review');
    expect(followed.renamed).toBe(true);
    expect((await store.get(TASK_ID, linked.id))?.name).toBe('Checkout review');

    const chosen = await store.rename(TASK_ID, linked.id, 'Header review');
    expect(chosen?.nameChosen).toBe(true);
    const kept = await store.retakeOriginal(TASK_ID, linked.id, page('<p>review again</p>'), 'Some other title');
    expect(kept.retaken).toBe(true);
    expect(kept.renamed).toBe(false);
    expect((await store.get(TASK_ID, linked.id))?.name).toBe('Header review');

    // An agent's save that passes a name chooses it too.
    const other = await store.saveOriginal({ taskId: TASK_ID, name: 'Sign in', kind: 'web', url: 'https://example.com/other', files: page() });
    expect(other.nameChosen).toBeUndefined();
    const saved = await store.saveVersion({ taskId: TASK_ID, artifactId: other.id, name: 'Other review', files: page('<p>v1</p>') });
    expect(saved.artifact.nameChosen).toBe(true);
    const unnamed = await store.saveVersion({ taskId: TASK_ID, artifactId: other.id, files: page('<p>v2</p>') });
    expect(unnamed.artifact.nameChosen).toBe(true);
  });

  it('marks a named save that replaces the latest version as chosen, and keeps the mark on an unnamed replace', async () => {
    const linked = await store.saveOriginal({ taskId: TASK_ID, name: 'Sign in', kind: 'web', url: 'https://example.com/replace', files: page() });
    const first = await store.saveVersion({ taskId: TASK_ID, artifactId: linked.id, files: page('<p>v1</p>') });
    expect(first.artifact.nameChosen).toBeUndefined();

    const named = await store.saveVersion({ taskId: TASK_ID, artifactId: linked.id, name: 'Replaced review', replaceVersion: first.version, files: page('<p>v1b</p>') });
    expect(named.replaced).toBe(true);
    expect(named.artifact.name).toBe('Replaced review');
    expect(named.artifact.nameChosen).toBe(true);
    expect((await store.get(TASK_ID, linked.id))?.nameChosen).toBe(true);

    const unnamed = await store.saveVersion({ taskId: TASK_ID, artifactId: linked.id, replaceVersion: named.version, files: page('<p>v1c</p>') });
    expect(unnamed.replaced).toBe(true);
    expect(unnamed.artifact.nameChosen).toBe(true);
    expect(unnamed.artifact.name).toBe('Replaced review');
  });

  it('reports no rename when a retake is given the name the copy already has', async () => {
    const linked = await store.saveOriginal({ taskId: TASK_ID, name: 'Usage review', kind: 'web', url: 'https://example.com/same', files: page('<p>old</p>') });
    const retaken = await store.retakeOriginal(TASK_ID, linked.id, page('<p>new</p>'), 'Usage review');
    expect(retaken.retaken).toBe(true);
    expect(retaken.renamed).toBe(false);
    expect(retaken.artifact.name).toBe('Usage review');
  });

  // A decision, not an accident: an artifact.json from before `nameChosen` existed cannot say who
  // named it, so it follows the link's name, the same as a copy nobody named.
  it('a record from before the mark existed follows the link\'s name on its next retake', async () => {
    const linked = await store.saveOriginal({ taskId: TASK_ID, name: 'Sign in', kind: 'web', url: 'https://example.com/legacy', files: page('<p>old</p>') });
    await store.rename(TASK_ID, linked.id, 'Header review');
    const recordPath = path.join(projectPath, '.kangentic', 'artifacts', TASK_ID, linked.id, 'artifact.json');
    const record = JSON.parse(fs.readFileSync(recordPath, 'utf8')) as Record<string, unknown>;
    expect(record.nameChosen).toBe(true);
    delete record.nameChosen;
    fs.writeFileSync(recordPath, JSON.stringify(record));
    expect((await store.get(TASK_ID, linked.id))?.nameChosen).toBeUndefined();

    const retaken = await store.retakeOriginal(TASK_ID, linked.id, page('<p>new</p>'), 'Checkout review');
    expect(retaken.renamed).toBe(true);
    expect((await store.get(TASK_ID, linked.id))?.name).toBe('Checkout review');
  });

  it('keeps a chosen name through deleting every version, then a retake', async () => {
    const linked = await store.saveOriginal({ taskId: TASK_ID, name: 'Sign in', kind: 'web', url: 'https://example.com/kept', files: page('<p>old</p>') });
    await store.rename(TASK_ID, linked.id, 'Header review');
    const saved = await store.saveVersion({ taskId: TASK_ID, artifactId: linked.id, files: page('<p>v1</p>') });
    const emptied = await store.deleteVersions(TASK_ID, linked.id, [saved.version]);
    expect(emptied.versions).toEqual([]);
    expect(emptied.nameChosen).toBe(true);

    const retaken = await store.retakeOriginal(TASK_ID, linked.id, page('<p>new</p>'), 'Some other title');
    expect(retaken.retaken).toBe(true);
    expect(retaken.renamed).toBe(false);
    expect((await store.get(TASK_ID, linked.id))?.name).toBe('Header review');
  });

  it('never lets a save still writing put a deleted task folder back', async () => {
    const taskFolder = path.join(projectPath, '.kangentic', 'artifacts', TASK_ID);
    const { artifact } = await store.saveVersion({ taskId: TASK_ID, name: 'Board', files: page() });
    // Both saves are copying when the delete is asked for. It waits for the copies, then
    // removes everything, and each save is refused rather than putting its folder back.
    const newVersion = store.saveVersion({ taskId: TASK_ID, artifactId: artifact.id, files: page() });
    const newArtifact = store.saveVersion({ taskId: TASK_ID, name: 'Second', files: page() });
    const deleted = store.deleteTask(TASK_ID);
    const [versionResult, artifactResult] = await Promise.allSettled([newVersion, newArtifact, deleted]);
    for (const result of [versionResult, artifactResult]) {
      expect(result.status).toBe('rejected');
      if (result.status === 'rejected') expect(result.reason).toBeInstanceOf(LocalArtifactRefusal);
    }
    expect(fs.existsSync(taskFolder)).toBe(false);
    // A save asked for after the delete waits for it, then lands whole.
    // (The copy of a save started after the delete runs after it, so it is not refused.)
    const again = store.deleteTask(TASK_ID);
    const after = store.saveVersion({ taskId: TASK_ID, name: 'After', files: page() });
    await Promise.all([again, after]);
    expect((await store.list(TASK_ID)).map((listed) => listed.name)).toEqual(['After']);
  });

  it('copies a file named by its path in whole, past the byte limits, and opens it for spans', async () => {
    const source = path.join(projectPath, 'outside.bin');
    const size = MAX_ARTIFACT_VERSION_BYTES + 10;
    // A sparse file: its size is past every limit without writing it out.
    const descriptor = fs.openSync(source, 'w');
    fs.writeSync(descriptor, Buffer.from('tail'), 0, 4, size - 4);
    fs.closeSync(descriptor);
    const artifact = await store.saveOriginal({ taskId: TASK_ID, name: 'Big', kind: 'file', files: [{ path: 'big.bin', copyFrom: { place: 'local', path: source, size } }] });
    const handle = await store.openFile(TASK_ID, artifact.id, 'original', 'big.bin');
    if (!handle) throw new Error('the copied file is not there');
    try {
      expect(handle.size).toBe(size);
      expect((await handle.read(size - 4, 100)).toString('utf8')).toBe('tail');
    } finally {
      await handle.close();
    }
    expect(await store.openFile(TASK_ID, artifact.id, 'original', '../outside.bin')).toBeNull();
  });

  it('leaves nothing behind when a staged Original is thrown away', async () => {
    const staged = await store.stageOriginal({ taskId: TASK_ID, name: 'Dropped', kind: 'file', files: page() });
    const artifactFolder = path.join(projectPath, '.kangentic', 'artifacts', TASK_ID, staged.artifactId);
    expect(fs.existsSync(artifactFolder)).toBe(true);
    await store.discardOriginal(staged);
    expect(fs.existsSync(artifactFolder)).toBe(false);
    expect(await store.list(TASK_ID)).toEqual([]);
  });

  it('sweeps a folder a quit left holding only a day-old copy, and keeps one still copying', async () => {
    const taskFolder = path.join(projectPath, '.kangentic', 'artifacts', TASK_ID);
    const twoDaysAgo = Date.now() - 2 * ABANDONED_STAGING_MS;
    const abandoned = path.join(taskFolder, 'abandoned001', stagingName('save', twoDaysAgo));
    fs.mkdirSync(abandoned, { recursive: true });
    fs.writeFileSync(path.join(abandoned, 'clip.mp4'), 'x');
    // A copy begun a minute ago may be another app's on the same folder (a second computer on one host): it stays.
    const young = path.join(taskFolder, 'othercopy001', stagingName('save', Date.now() - 60_000));
    fs.mkdirSync(young, { recursive: true });
    fs.writeFileSync(path.join(young, 'clip.mp4'), 'x');
    // A torn record beside a version keeps its folder: only a folder of copies is a quit's leftover.
    const torn = path.join(taskFolder, 'tornrecord01');
    fs.mkdirSync(path.join(torn, 'v1'), { recursive: true });
    fs.writeFileSync(path.join(torn, 'artifact.json'), '{');
    const staged = await store.stageOriginal({ taskId: TASK_ID, name: 'Copying', kind: 'file', files: page() });
    expect(await store.list(TASK_ID)).toEqual([]);
    expect(fs.existsSync(path.join(taskFolder, 'abandoned001'))).toBe(false);
    expect(fs.existsSync(young)).toBe(true);
    expect(fs.existsSync(torn)).toBe(true);
    expect(fs.existsSync(path.join(taskFolder, staged.artifactId))).toBe(true);
    const artifact = await store.commitOriginal(staged);
    expect((await store.list(TASK_ID)).map((listed) => listed.id)).toEqual([artifact.id]);
  });
});

const hasPosixShell = process.platform !== 'win32'
  && spawnSync('sh', ['-c', 'exit 0'], { stdio: 'ignore' }).status === 0
  && spawnSync('base64', ['--version'], { stdio: 'ignore' }).status !== null;

// GNU coreutils, and recent macOS. A host without it lists a file with no hash, which the server then reads.
const hasSha256sum = hasPosixShell && spawnSync('sha256sum', ['--version'], { stdio: 'ignore' }).status !== null;

describe.runIf(hasPosixShell)('LocalArtifactStore on a host, through the real scripts', () => {
  let scratch: string;
  let home: string;
  let hostProject: string;
  let host: HostCommandAccess;

  beforeEach(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-host-artifacts-'));
    home = path.join(scratch, 'home');
    hostProject = path.join(home, 'project');
    fs.mkdirSync(hostProject, { recursive: true });
    host = {
      runCommand: (request) => runHostCommand(request, { shellPath: '/bin/sh', cwd: home, baseEnv: { PATH: process.env.PATH, HOME: home } }),
    };
  });

  afterEach(() => {
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  });

  it('saves, lists, deletes a version and deletes the task on the host', async () => {
    const store = new LocalArtifactStore(hostArtifactFs(host, hostProject));
    const { artifact } = await store.saveVersion({ taskId: TASK_ID, name: 'Board', files: canvas() });
    const second = await store.saveVersion({ taskId: TASK_ID, artifactId: artifact.id, files: canvas() });
    expect(second.version).toBe(2);
    expect((await store.list(TASK_ID)).map((listed) => listed.id)).toEqual([artifact.id]);
    expect((await store.readFile(TASK_ID, artifact.id, 1, 'boards/a.html'))?.toString()).toBe('<p>a</p>');
    expect(await store.contentBytes(TASK_ID, artifact.id, 1)).toBeGreaterThan(0);
    await store.deleteVersions(TASK_ID, artifact.id, [1]);
    expect(fs.existsSync(path.join(hostProject, '.kangentic', 'artifacts', TASK_ID, artifact.id, 'v1'))).toBe(false);
    await store.deleteTask(TASK_ID);
    expect(fs.existsSync(path.join(hostProject, '.kangentic', 'artifacts', TASK_ID))).toBe(false);
  });

  it.runIf(hasSha256sum)('hashes every plain file under a folder on the host, whatever its name, and no link (#1527)', async () => {
    const files = hostArtifactFs(host, hostProject);
    const folder = path.join(files.root, TASK_ID, 'artifact', 'v1');
    const contents: Record<string, string> = {
      'canvas.json': '{}',
      'boards/a b.html': '<p>spaced</p>',
      'boards/deep/100% "quoted" \'one\'.css': 'p{}',
      'boards/deep/10:30.txt': '',
    };
    for (const [name, text] of Object.entries(contents)) {
      fs.mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
      fs.writeFileSync(path.join(folder, name), text);
    }
    const elsewhere = path.join(home, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.writeFileSync(path.join(elsewhere, 'secret.txt'), 'secret');
    fs.symlinkSync(path.join(elsewhere, 'secret.txt'), path.join(folder, 'linked.txt'));
    fs.symlinkSync(elsewhere, path.join(folder, 'linked-folder'));

    const byPath = (left: { path: string }, right: { path: string }) => left.path.localeCompare(right.path);
    const expected = Object.entries(contents).map(([name, text]) => ({
      path: name,
      size: Buffer.byteLength(text),
      hash: createHash('sha256').update(text).digest('hex'),
    }));
    const listed = await files.hashTree?.(folder);
    expect(listed?.sort(byPath)).toEqual(expected.sort(byPath));
    expect(await files.hashTree?.(path.join(files.root, TASK_ID, 'artifact', 'v9'))).toBeNull();
  });

  it.runIf(hasSha256sum)('lists a version on the host with its hashes, and refuses one that is gone (#1527)', async () => {
    const store = new LocalArtifactStore(hostArtifactFs(host, hostProject));
    const { artifact } = await store.saveVersion({ taskId: TASK_ID, name: 'Board', files: canvas() });
    await store.saveVersion({ taskId: TASK_ID, artifactId: artifact.id, files: canvas() });
    const listed = await store.versionListing(TASK_ID, artifact.id, 1);
    const [manifest, boardPage] = canvas();
    expect(listed.sort((left, right) => left.path.localeCompare(right.path))).toEqual([boardPage, manifest].map((file) => ({
      path: file.path,
      size: file.bytes.length,
      hash: createHash('sha256').update(file.bytes).digest('hex'),
    })));
    await store.deleteVersions(TASK_ID, artifact.id, [1]);
    await expect(store.versionListing(TASK_ID, artifact.id, 1)).rejects.toBeInstanceOf(LocalArtifactRefusal);
  });

  it('writes a design kit on the host and copies it into a task\'s drawing folder there (#1488)', async () => {
    const kitFs = hostArtifactFs(host, hostProject, DESIGN_KIT_FOLDER);
    const kit = { sheets: ['.a{color:red}'], page: '<main\n>Board</main\n>', fragments: ['<div\n>Card</div\n>'], assets: new Map([['00aa.woff2', Buffer.from('font')]]) };
    await writeDesignKit(kitFs, { url: 'http://localhost:5173/board', kit, picks: [{ name: 'card', selector: '.card' }] }, { key: 'origin-localhost-5173', build: null });
    expect(fs.readFileSync(path.join(hostProject, '.kangentic', DESIGN_KIT_FOLDER, 'builds', 'origin-localhost-5173', 'styles.css'), 'utf8')).toBe('.a{color:red}');
    const drawings = hostArtifactFs(host, hostProject, 'drawings');
    const taskFolder = drawings.join(drawings.root, TASK_ID);
    await copyKitInto(kitFs, 'origin-localhost-5173', drawings, taskFolder);
    expect(fs.readFileSync(path.join(taskFolder, 'kit', 'assets', '00aa.woff2'), 'utf8')).toBe('font');
    expect(fs.readFileSync(path.join(taskFolder, 'kit-markup', 'fragments', 'card.html'), 'utf8')).toContain('<div');
  });

  it('fills an old stand-in on the host where it is, and keeps that copy from a weaker one', async () => {
    const store = new LocalArtifactStore(hostArtifactFs(host, hostProject));
    const linked = await store.saveOriginal({ taskId: TASK_ID, name: 'Page not found', kind: 'web', url: 'https://example.com/old', files: page('<p>404</p>') });
    const recordPath = path.join(hostProject, '.kangentic', 'artifacts', TASK_ID, linked.id, 'artifact.json');
    const record = JSON.parse(fs.readFileSync(recordPath, 'utf8')) as { original: Record<string, unknown> };
    record.original.standIn = true;
    fs.writeFileSync(recordPath, JSON.stringify(record));

    expect((await store.retakeOriginal(TASK_ID, linked.id, page('<p>report</p>'), 'Report')).retaken).toBe(true);
    const [filled] = await store.list(TASK_ID);
    expect(filled).toMatchObject({ id: linked.id, name: 'Report' });
    expect(neverCopied(filled)).toBe(false);
    expect((await store.retakeOriginal(TASK_ID, linked.id, page('<p>sign in</p>'), 'Sign in', true)).retaken).toBe(false);
    expect((await store.readFile(TASK_ID, linked.id, 'original', 'index.html'))?.toString()).toBe('<p>report</p>');
  });

  it('copies a file on the host into an Original and reads any span of it back through a handle', async () => {
    const store = new LocalArtifactStore(hostArtifactFs(host, hostProject));
    const clip = path.join(home, 'clip.mp4');
    const digits = Buffer.from(Array.from({ length: 300_000 }, (_unused, index) => 48 + (index % 10)));
    fs.writeFileSync(clip, digits);
    const artifact = await store.saveOriginal({
      taskId: TASK_ID,
      name: 'Clip',
      kind: 'video',
      files: [{ path: 'clip.mp4', copyFrom: { place: 'host', path: clip, size: digits.length } }, ...page()],
    });
    const kept = path.join(hostProject, '.kangentic', 'artifacts', TASK_ID, artifact.id, 'original', 'clip.mp4');
    expect(fs.readFileSync(kept).equals(digits)).toBe(true);
    const handle = await store.openFile(TASK_ID, artifact.id, 'original', 'clip.mp4');
    expect(handle?.size).toBe(digits.length);
    expect((await handle?.read(200_003, 5))?.toString()).toBe('34567');
    await handle?.close();
    expect(await store.openFile(TASK_ID, artifact.id, 'original', 'missing.mp4')).toBeNull();
    // A file outside the home is refused by the copy script, and nothing is left behind.
    const outside = path.join(scratch, 'outside.mp4');
    fs.writeFileSync(outside, 'x');
    await expect(store.saveOriginal({
      taskId: TASK_ID,
      name: 'Outside',
      kind: 'video',
      files: [{ path: 'clip.mp4', copyFrom: { place: 'host', path: outside, size: 1 } }, ...page()],
    })).rejects.toThrow();
    expect((await store.list(TASK_ID)).map((listed) => listed.id)).toEqual([artifact.id]);
  });

  it('removes a task\'s drawings on the host', async () => {
    const drawings = path.join(hostProject, '.kangentic', 'drawings');
    fs.mkdirSync(path.join(drawings, TASK_ID, 'boards'), { recursive: true });
    const files = hostArtifactFs(host, hostProject, 'drawings');
    await files.removeTree(path.join(drawings, TASK_ID));
    expect(fs.readdirSync(drawings)).toEqual([]);
  });

  it('holds a drawings folder to its real root and to links inside it, as the artifacts folder is', async () => {
    const elsewhere = path.join(home, 'elsewhere');
    fs.mkdirSync(path.join(elsewhere, 'victim'), { recursive: true });
    fs.writeFileSync(path.join(elsewhere, 'victim', 'keep.txt'), 'keep');
    const drawings = path.join(hostProject, '.kangentic', 'drawings');
    const files = hostArtifactFs(host, hostProject, 'drawings');

    // A drawings folder that is a link to some other folder under the home: its real root is not a drawings folder.
    fs.mkdirSync(path.dirname(drawings), { recursive: true });
    fs.symlinkSync(elsewhere, drawings);
    await expect(files.removeTree(path.join(drawings, 'victim'))).rejects.toThrow(/refused/);
    expect(fs.existsSync(path.join(elsewhere, 'victim', 'keep.txt'))).toBe(true);
    fs.unlinkSync(drawings);

    // A real drawings folder with a link inside it that leaves it, while staying under the home.
    fs.mkdirSync(drawings);
    fs.symlinkSync(elsewhere, path.join(drawings, TASK_ID));
    await expect(files.removeTree(path.join(drawings, TASK_ID, 'victim'))).rejects.toThrow(/refused/);
    expect(fs.existsSync(path.join(elsewhere, 'victim', 'keep.txt'))).toBe(true);
    // Control: a real task folder in it is removed, so the refusals above are the links' doing.
    fs.mkdirSync(path.join(drawings, 'real-task', 'boards'), { recursive: true });
    await files.removeTree(path.join(drawings, 'real-task'));
    expect(fs.existsSync(path.join(drawings, 'real-task'))).toBe(false);
  });

  it('refuses to remove anything outside the artifacts folder', async () => {
    const files = hostArtifactFs(host, hostProject);
    const outside = path.join(hostProject, 'keep');
    fs.mkdirSync(outside);
    // The TypeScript guard stops this before the host is asked.
    await expect(files.removeTree(outside)).rejects.toThrow();
    // An artifacts folder that is a link out of the home is refused by the script itself.
    const linked = path.join(hostProject, '.kangentic', 'artifacts');
    fs.mkdirSync(path.dirname(linked), { recursive: true });
    fs.symlinkSync(scratch, linked);
    await expect(files.removeTree(path.join(linked, TASK_ID))).rejects.toThrow(/refused/);
    expect(fs.existsSync(outside)).toBe(true);
  });

  it('refuses a link inside the artifacts folder that leads elsewhere under the home', async () => {
    const files = hostArtifactFs(host, hostProject);
    const root = path.join(hostProject, '.kangentic', 'artifacts');
    fs.mkdirSync(root, { recursive: true });
    // Under the home, so only the root check (not the home check) can refuse it.
    const elsewhere = path.join(home, 'elsewhere');
    fs.mkdirSync(path.join(elsewhere, 'victim'), { recursive: true });
    fs.writeFileSync(path.join(elsewhere, 'victim', 'keep.txt'), 'keep');
    fs.symlinkSync(elsewhere, path.join(root, TASK_ID));
    await expect(files.removeTree(path.join(root, TASK_ID, 'victim'))).rejects.toThrow(/refused/);
    expect(fs.readFileSync(path.join(elsewhere, 'victim', 'keep.txt'), 'utf8')).toBe('keep');
    await expect(files.writeFile(path.join(root, TASK_ID, 'written.txt'), Buffer.from('x'))).rejects.toThrow(/refused/);
    expect(fs.existsSync(path.join(elsewhere, 'written.txt'))).toBe(false);
    await expect(files.readFile(path.join(root, TASK_ID, 'victim', 'keep.txt'), 100)).rejects.toThrow(/refused/);
    // Control: a real folder under the root is removed, so the refusals above are the link's doing.
    fs.mkdirSync(path.join(root, 'real-task', 'sub'), { recursive: true });
    await files.removeTree(path.join(root, 'real-task'));
    expect(fs.existsSync(path.join(root, 'real-task'))).toBe(false);
  });

  it('reads what an agent saves from the host: a folder walk, a single page, and every refusal', async () => {
    const source = path.join(home, 'canvas');
    fs.mkdirSync(path.join(source, 'boards'), { recursive: true });
    fs.mkdirSync(path.join(source, '.git'));
    fs.mkdirSync(path.join(source, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(source, 'canvas.json'), '{}');
    fs.writeFileSync(path.join(source, 'boards', 'a.html'), '<p>a</p>');
    fs.writeFileSync(path.join(source, '.git', 'HEAD'), 'ref');
    fs.writeFileSync(path.join(source, 'node_modules', 'pkg', 'index.js'), 'x');
    const walked = await readHostSource(host, source);
    expect(walked.map((file) => file.path).sort()).toEqual(['boards/a.html', 'canvas.json']);
    expect(walked.find((file) => file.path === 'boards/a.html')?.bytes.toString()).toBe('<p>a</p>');

    const single = path.join(home, 'page.html');
    fs.writeFileSync(single, '<p>page</p>');
    // A page is copied on the host, never sent here.
    expect(await readHostSource(host, single)).toEqual([{ path: 'index.html', copyFrom: { place: 'host', path: single, size: 11 } }]);

    // A file outside the home, a link, a missing path and a relative one are refused by the script.
    const outsideFile = path.join(scratch, 'outside.html');
    fs.writeFileSync(outsideFile, '<p>outside</p>');
    await expect(readHostSource(host, outsideFile)).rejects.toThrow(/beneath this host's home/);
    const linkedFolder = path.join(home, 'linked');
    fs.symlinkSync(scratch, linkedFolder);
    await expect(readHostSource(host, linkedFolder)).rejects.toThrow(/beneath this host's home/);
    await expect(readHostSource(host, path.join(home, 'nothing-here'))).rejects.toThrow(/Nothing is at/);
    await expect(readHostSource(host, 'relative/path')).rejects.toThrow(/beneath this host's home/);

    // Past the file cap is refused, not cut short.
    const crowded = path.join(home, 'crowded');
    fs.mkdirSync(crowded);
    for (let index = 0; index <= MAX_ARTIFACT_FILES; index += 1) fs.writeFileSync(path.join(crowded, `f${index}.html`), 'x');
    await expect(readHostSource(host, crowded)).rejects.toThrow(/more than/);
  });

  it('holds the folder script to its three roots: the design kit is allowed, a name that only starts like it and a worktrees folder are refused (#1488)', async () => {
    const kitFs = hostArtifactFs(host, hostProject, DESIGN_KIT_FOLDER);
    // A folder inside the root, never the root itself: the guard before the script refuses that.
    const assets = kitFs.join(kitFs.root, 'assets');
    await kitFs.writeFile(kitFs.join(assets, 'a.png'), Buffer.from('12345'));
    expect((await kitFs.listDir(assets))?.map((entry) => entry.name)).toEqual(['a.png']);

    // Each folder exists, so the script's root check (and no missing-folder shortcut) is what answers.
    for (const folder of [`${DESIGN_KIT_FOLDER}x`, 'worktrees']) {
      const lookalike = path.join(hostProject, '.kangentic', folder);
      fs.mkdirSync(path.join(lookalike, 'task'), { recursive: true });
      const files = hostArtifactFs(host, hostProject, folder);
      await expect(files.listDir(files.join(files.root, 'task'))).rejects.toThrow(/refused/);
      await expect(files.removeTree(files.join(files.root, 'task'))).rejects.toThrow(/refused/);
      expect(fs.existsSync(path.join(lookalike, 'task'))).toBe(true);
    }
  });

  it('reads a drawing folder from the host with the kit markup left out and the kit assets copied from where they are (#1488)', async () => {
    const source = path.join(home, 'drawing');
    fs.mkdirSync(path.join(source, 'kit-markup', 'pages'), { recursive: true });
    fs.mkdirSync(path.join(source, 'kit', 'assets'), { recursive: true });
    fs.writeFileSync(path.join(source, 'board.html'), '<p>board</p>');
    fs.writeFileSync(path.join(source, 'kit-markup', 'pages', 'x.html'), '<p>markup</p>');
    fs.writeFileSync(path.join(source, 'kit', 'assets', 'a.png'), Buffer.from('12345'));
    const files = await readHostSource(host, source);
    expect(files.map((file) => file.path).sort()).toEqual(['board.html', 'kit/assets/a.png']);
    expect(files.find((file) => file.path === 'board.html')).toEqual({ path: 'board.html', bytes: Buffer.from('<p>board</p>') });
    expect(files.find((file) => file.path === 'kit/assets/a.png')).toEqual({
      path: 'kit/assets/a.png',
      copyFrom: { place: 'host', path: path.join(source, 'kit', 'assets', 'a.png'), size: 5 },
    });
  });

  it('fails loudly on a folder it cannot enter, never answering with an empty list', async () => {
    if (process.getuid?.() === 0) return; // root enters any folder
    const locked = path.join(home, 'locked');
    fs.mkdirSync(locked);
    fs.chmodSync(locked, 0o000);
    try {
      await expect(readHostSource(host, locked)).rejects.toThrow(/could not list/);
    } finally {
      fs.chmodSync(locked, 0o755);
    }
  });
});
