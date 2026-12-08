/**
 * The Artifacts view's store and its pure decisions (#1370): which tasks a
 * change push lists again, that a slow list never overwrites a newer one, and
 * which version the view shows and what each delete removes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { localArtifactsKey, useLocalArtifactsStore } from '../../src/renderer/stores/local-artifacts-store';
import {
  artifactBytes,
  previousVersions,
  shownVersion,
  versionsNewestFirst,
} from '../../src/renderer/components/artifacts/view/artifacts-view-model';
import type { LocalArtifact } from '../../src/shared/types';

function artifact(overrides: Partial<LocalArtifact> = {}): LocalArtifact {
  return {
    id: 'a1',
    taskId: 't1',
    name: 'Pricing page',
    kind: 'canvas',
    original: null,
    versions: [
      { number: 1, savedAt: '2026-12-01T00:00:00.000Z', bytes: 100 },
      { number: 2, savedAt: '2026-12-02T00:00:00.000Z', bytes: 200 },
      { number: 4, savedAt: '2026-12-03T00:00:00.000Z', bytes: 400 },
    ],
    nextVersion: 5,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-03T00:00:00.000Z',
    ...overrides,
  };
}

describe('artifacts view model', () => {
  it('shows the picked version while it exists, else the newest', () => {
    const subject = artifact();
    expect(shownVersion(subject, 2)).toBe(2);
    expect(shownVersion(subject, 3)).toBe(4);
    expect(shownVersion(subject, null)).toBe(4);
  });

  it('falls back to the Original, then to nothing', () => {
    const original = { kind: 'image' as const, file: 'mock.png', bytes: 50, savedAt: '2026-12-01T00:00:00.000Z' };
    expect(shownVersion(artifact({ versions: [], original }), null)).toBe('original');
    expect(shownVersion(artifact({ original }), 'original')).toBe('original');
    expect(shownVersion(artifact({ versions: [] }), 'original')).toBeNull();
  });

  it('lists versions newest first and counts previous versions oldest first', () => {
    const subject = artifact();
    expect(versionsNewestFirst(subject).map((version) => version.number)).toEqual([4, 2, 1]);
    expect(previousVersions(subject, 4).map((version) => version.number)).toEqual([1, 2]);
    expect(previousVersions(subject, 1)).toEqual([]);
  });

  it('sums the Original into the artifact size', () => {
    const original = { kind: 'pdf' as const, file: 'brief.pdf', bytes: 1000, savedAt: '2026-12-01T00:00:00.000Z' };
    expect(artifactBytes(artifact({ original }))).toBe(1700);
  });
});

describe('local artifacts store', () => {
  const list = vi.fn<(taskId: string, projectId: string) => Promise<LocalArtifact[]>>();

  beforeEach(() => {
    list.mockReset();
    vi.stubGlobal('window', { electronAPI: { localArtifacts: { list } } });
    useLocalArtifactsStore.setState({ byKey: {}, requestNumbers: {} });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('ignores a change for a task nobody shows', () => {
    useLocalArtifactsStore.getState().applyChanged({ projectId: 'p1', taskId: 't1', artifactId: 'a1', version: 2 });
    expect(list).not.toHaveBeenCalled();
  });

  it('lists a shown task again on any change, a whole-task one included', async () => {
    list.mockResolvedValue([artifact()]);
    await useLocalArtifactsStore.getState().fetchTask('p1', 't1');
    list.mockResolvedValue([]);
    useLocalArtifactsStore.getState().applyChanged({ projectId: 'p1', taskId: 't1', artifactId: null, version: null });
    await vi.waitFor(() => expect(useLocalArtifactsStore.getState().byKey[localArtifactsKey('p1', 't1')]?.artifacts).toEqual([]));
    expect(list).toHaveBeenLastCalledWith('t1', 'p1');
  });

  it('drops an older answer that arrives after a newer one', async () => {
    let resolveSlow: (value: LocalArtifact[]) => void = () => {};
    list.mockImplementationOnce(() => new Promise((resolve) => { resolveSlow = resolve; }));
    list.mockResolvedValueOnce([artifact({ name: 'Newer' })]);
    const slow = useLocalArtifactsStore.getState().fetchTask('p1', 't1');
    await useLocalArtifactsStore.getState().fetchTask('p1', 't1');
    resolveSlow([artifact({ name: 'Older' })]);
    await slow;
    expect(useLocalArtifactsStore.getState().byKey[localArtifactsKey('p1', 't1')]?.artifacts?.[0]?.name).toBe('Newer');
  });

  it('keeps what it had and marks a failed list', async () => {
    list.mockResolvedValueOnce([artifact()]);
    await useLocalArtifactsStore.getState().fetchTask('p1', 't1');
    list.mockRejectedValueOnce(new Error('gone'));
    await useLocalArtifactsStore.getState().fetchTask('p1', 't1');
    const entry = useLocalArtifactsStore.getState().byKey[localArtifactsKey('p1', 't1')];
    expect(entry?.failed).toBe(true);
    expect(entry?.artifacts).toHaveLength(1);
  });

  it('forgets a task, and an answer for it after that is dropped', async () => {
    let resolveList: (value: LocalArtifact[]) => void = () => {};
    list.mockImplementationOnce(() => new Promise((resolve) => { resolveList = resolve; }));
    const pending = useLocalArtifactsStore.getState().fetchTask('p1', 't1');
    useLocalArtifactsStore.getState().forgetTask('p1', 't1');
    resolveList([artifact()]);
    await pending;
    expect(useLocalArtifactsStore.getState().byKey[localArtifactsKey('p1', 't1')]).toBeUndefined();
  });
});
