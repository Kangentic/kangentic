/**
 * The local artifact service (#1370): one task's index refreshes run one at a
 * time so the last write is the newest read, and a deleted task's artifact
 * folder is removed without ever rejecting.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({ report: vi.fn() }));

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn(), on: vi.fn() } }));
vi.mock('../../src/main/analytics/handled-report', () => ({
  createChokepointReporter: () => ({ report: hoisted.report, reset: vi.fn() }),
}));

const { refreshLocalArtifactIndex, removeTaskArtifacts, removeTaskArtifactsOnDone, localArtifactEvents } = await import('../../src/main/artifacts/local/local-artifact-service');

import type { TaskRepository } from '../../src/main/db/repositories/task-repository';
import type { LocalArtifactStore } from '../../src/main/artifacts/local/local-artifact-store';
import type { LocalArtifact } from '../../src/shared/types';

const TASK_ID = 'e6c16486-2e84-4348-85f6-a36480245a20';

function artifactNamed(name: string): LocalArtifact {
  return {
    id: 'aaaaaaaaaaaa', taskId: TASK_ID, name, kind: 'page', original: null,
    versions: [{ number: 1, savedAt: '2026-01-01T00:00:00.000Z', bytes: 1 }], nextVersion: 2,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function deferred<Value>() {
  let resolve!: (value: Value) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<Value>((onResolve, onReject) => { resolve = onResolve; reject = onReject; });
  return { promise, resolve, reject };
}

/** Let every already-settled promise continuation run. */
async function flush(): Promise<void> {
  for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('refreshLocalArtifactIndex', () => {
  it('runs one task\'s refreshes one at a time, so the newer read writes last', async () => {
    const order: string[] = [];
    const slowList = deferred<LocalArtifact[]>();
    const lists = [slowList.promise, Promise.resolve([artifactNamed('newer')])];
    let listCall = 0;
    const store = {
      list: vi.fn(() => {
        const index = listCall;
        listCall += 1;
        order.push(`list${index + 1}`);
        return lists[index];
      }),
    } as unknown as LocalArtifactStore;
    const tasks = {
      setLocalArtifacts: vi.fn((_taskId: string, summaries: ReadonlyArray<{ name: string }>) => {
        order.push(`set:${summaries[0]?.name ?? 'none'}`);
        return true;
      }),
    } as unknown as TaskRepository;

    const first = refreshLocalArtifactIndex(store, tasks, TASK_ID);
    const second = refreshLocalArtifactIndex(store, tasks, TASK_ID);
    await flush();
    // The second read waits for the first's write.
    expect(order).toEqual(['list1']);
    slowList.resolve([artifactNamed('older')]);
    await Promise.all([first, second]);
    expect(order).toEqual(['list1', 'set:older', 'list2', 'set:newer']);
  });

  it('still runs the next refresh when the earlier one failed, and the failure reaches its own caller', async () => {
    const failing = deferred<LocalArtifact[]>();
    const store = {
      list: vi.fn()
        .mockImplementationOnce(() => failing.promise)
        .mockImplementationOnce(() => Promise.resolve([artifactNamed('ok')])),
    } as unknown as LocalArtifactStore;
    const setLocalArtifacts = vi.fn(() => true);
    const tasks = { setLocalArtifacts } as unknown as TaskRepository;

    const first = refreshLocalArtifactIndex(store, tasks, TASK_ID);
    const firstOutcome = first.then(() => 'ok', (error: Error) => error.message);
    const second = refreshLocalArtifactIndex(store, tasks, TASK_ID);
    failing.reject(new Error('disk read failed'));
    expect(await firstOutcome).toBe('disk read failed');
    const result = await second;
    expect(result.changed).toBe(true);
    expect(setLocalArtifacts).toHaveBeenCalledTimes(1);
  });

  it('does not make different tasks wait on each other', async () => {
    const slow = deferred<LocalArtifact[]>();
    const otherTaskId = '22222222-2e84-4348-85f6-a36480245a20';
    const store = {
      list: vi.fn((taskId: string) => (taskId === TASK_ID ? slow.promise : Promise.resolve([]))),
    } as unknown as LocalArtifactStore;
    const tasks = { setLocalArtifacts: vi.fn(() => false) } as unknown as TaskRepository;
    const stuck = refreshLocalArtifactIndex(store, tasks, TASK_ID);
    const other = await refreshLocalArtifactIndex(store, tasks, otherTaskId);
    expect(other).toEqual({ artifacts: [], changed: false });
    slow.resolve([]);
    await stuck;
  });
});

describe('removeTaskArtifacts', () => {
  let projectDirectory: string;

  beforeEach(() => {
    hoisted.report.mockClear();
    projectDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-artifact-service-'));
  });

  afterEach(() => {
    fs.rmSync(projectDirectory, { recursive: true, force: true, maxRetries: 3 });
  });

  it('removes the task\'s artifact folder and leaves another task\'s', async () => {
    const otherTaskId = '22222222-2e84-4348-85f6-a36480245a20';
    const taskFolder = path.join(projectDirectory, '.kangentic', 'artifacts', TASK_ID);
    const otherFolder = path.join(projectDirectory, '.kangentic', 'artifacts', otherTaskId);
    fs.mkdirSync(path.join(taskFolder, 'aaaaaaaaaaaa'), { recursive: true });
    fs.mkdirSync(otherFolder, { recursive: true });
    fs.writeFileSync(path.join(taskFolder, 'aaaaaaaaaaaa', 'artifact.json'), '{}');
    await removeTaskArtifacts(projectDirectory, TASK_ID);
    expect(fs.existsSync(taskFolder)).toBe(false);
    expect(fs.existsSync(otherFolder)).toBe(true);
    expect(hoisted.report).not.toHaveBeenCalled();
  });

  it('removes the task\'s drawings in the project folder, and leaves another task\'s', async () => {
    const drawings = path.join(projectDirectory, '.kangentic', 'drawings');
    fs.mkdirSync(path.join(drawings, TASK_ID, 'boards'), { recursive: true });
    fs.mkdirSync(path.join(drawings, 'other-task'), { recursive: true });
    await removeTaskArtifacts(projectDirectory, TASK_ID);
    expect(fs.readdirSync(drawings)).toEqual(['other-task']);
    expect(hoisted.report).not.toHaveBeenCalled();
  });

  it('removes the task\'s publish folder beside its drawings, and leaves another task\'s', async () => {
    const drawings = path.join(projectDirectory, '.kangentic', 'drawings');
    fs.mkdirSync(path.join(drawings, `${TASK_ID}-publish`, 'boards'), { recursive: true });
    fs.mkdirSync(path.join(drawings, 'other-task-publish'), { recursive: true });
    await removeTaskArtifacts(projectDirectory, TASK_ID);
    expect(fs.readdirSync(drawings)).toEqual(['other-task-publish']);
    expect(hoisted.report).not.toHaveBeenCalled();
  });

  it('resolves and reports when the removal fails', async () => {
    // A task id the store refuses makes the removal throw.
    await expect(removeTaskArtifacts(projectDirectory, '../escape')).resolves.toBeUndefined();
    expect(hoisted.report).toHaveBeenCalledTimes(1);
    expect(hoisted.report.mock.calls[0][1]).toEqual({ tags: { stage: 'task_delete' } });
  });

  it('does nothing for a null project path', async () => {
    await expect(removeTaskArtifacts(null, TASK_ID)).resolves.toBeUndefined();
    expect(hoisted.report).not.toHaveBeenCalled();
  });
});

describe('removeTaskArtifactsOnDone', () => {
  let projectDirectory: string;
  let changed: unknown[];
  const listen = (event: unknown): void => { changed.push(event); };

  function tasksIndexing(summaryCount: number) {
    let stored = summaryCount;
    return {
      getById: vi.fn(() => ({ id: TASK_ID, local_artifacts: Array.from({ length: stored }, () => ({ id: 'aaaaaaaaaaaa' })) })),
      setLocalArtifacts: vi.fn((_taskId: string, summaries: readonly unknown[]) => {
        const different = summaries.length !== stored;
        stored = summaries.length;
        return different;
      }),
    } as unknown as TaskRepository;
  }

  beforeEach(() => {
    hoisted.report.mockClear();
    changed = [];
    localArtifactEvents.on('changed', listen);
    projectDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-artifact-done-'));
  });

  afterEach(() => {
    localArtifactEvents.off('changed', listen);
    fs.rmSync(projectDirectory, { recursive: true, force: true, maxRetries: 3 });
  });

  it('removes the folder, empties the index and announces the whole task', async () => {
    const taskFolder = path.join(projectDirectory, '.kangentic', 'artifacts', TASK_ID, 'aaaaaaaaaaaa');
    fs.mkdirSync(taskFolder, { recursive: true });
    fs.writeFileSync(path.join(taskFolder, 'artifact.json'), '{}');
    const tasks = tasksIndexing(1);
    await removeTaskArtifactsOnDone('project-1', projectDirectory, tasks, TASK_ID);
    expect(fs.existsSync(path.dirname(taskFolder))).toBe(false);
    expect(tasks.setLocalArtifacts).toHaveBeenCalledWith(TASK_ID, []);
    expect(changed).toEqual([{ projectId: 'project-1', taskId: TASK_ID, artifactId: null, version: null }]);
    expect(hoisted.report).not.toHaveBeenCalled();
  });

  it('removes a folder the index never named, and announces nothing when the index was already empty', async () => {
    const taskFolder = path.join(projectDirectory, '.kangentic', 'artifacts', TASK_ID, 'aaaaaaaaaaaa');
    fs.mkdirSync(taskFolder, { recursive: true });
    const tasks = tasksIndexing(0);
    await removeTaskArtifactsOnDone('project-1', projectDirectory, tasks, TASK_ID);
    expect(fs.existsSync(path.dirname(taskFolder))).toBe(false);
    expect(changed).toEqual([]);
    expect(hoisted.report).not.toHaveBeenCalled();
  });

  it('reports nothing for a task that never saved an artifact', async () => {
    await removeTaskArtifactsOnDone('project-1', projectDirectory, tasksIndexing(0), TASK_ID);
    expect(changed).toEqual([]);
    expect(hoisted.report).not.toHaveBeenCalled();
  });

  it('keeps the index and reports when the removal fails', async () => {
    const tasks = tasksIndexing(1);
    await expect(removeTaskArtifactsOnDone('project-1', projectDirectory, tasks, '../escape')).resolves.toBeUndefined();
    expect(hoisted.report.mock.calls[0][1]).toEqual({ tags: { stage: 'done_delete' } });
    expect(tasks.setLocalArtifacts).not.toHaveBeenCalled();
    expect(changed).toEqual([]);
  });

  it('resolves, reports under done_index and announces nothing when the index write throws', async () => {
    const taskFolder = path.join(projectDirectory, '.kangentic', 'artifacts', TASK_ID, 'aaaaaaaaaaaa');
    fs.mkdirSync(taskFolder, { recursive: true });
    const tasks = {
      setLocalArtifacts: vi.fn(() => { throw new Error('database is locked'); }),
    } as unknown as TaskRepository;
    await expect(removeTaskArtifactsOnDone('project-1', projectDirectory, tasks, TASK_ID)).resolves.toBeUndefined();
    expect(fs.existsSync(path.dirname(taskFolder))).toBe(false);
    expect(hoisted.report).toHaveBeenCalledTimes(1);
    expect(hoisted.report.mock.calls[0][1]).toEqual({ tags: { stage: 'done_index' } });
    expect(changed).toEqual([]);
  });

  it('writes its index after a refresh already in flight, so a stale list cannot land last', async () => {
    const staleList = deferred<LocalArtifact[]>();
    const staleStore = { list: vi.fn(() => staleList.promise) } as unknown as LocalArtifactStore;
    const writes: string[] = [];
    const tasks = {
      setLocalArtifacts: vi.fn((_taskId: string, summaries: readonly unknown[]) => {
        writes.push(summaries.length === 0 ? 'empty' : 'stale');
        return true;
      }),
    } as unknown as TaskRepository;

    const inFlight = refreshLocalArtifactIndex(staleStore, tasks, TASK_ID);
    const removal = removeTaskArtifactsOnDone('project-1', projectDirectory, tasks, TASK_ID);
    await flush();
    expect(writes).toEqual([]);
    staleList.resolve([artifactNamed('stale')]);
    await Promise.all([inFlight, removal]);
    // The disk holds nothing, so the removal's own refresh must be the last write.
    expect(writes).toEqual(['stale', 'empty']);
  });
});
