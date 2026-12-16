/**
 * The Artifacts view's store and its pure decisions (#1370): which tasks a
 * change push lists again, that a slow list never overwrites a newer one, and
 * which version the view shows and what each delete removes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { artifactLinkCopyKey, localArtifactsKey, useLocalArtifactsStore } from '../../src/renderer/stores/local-artifacts-store';
import {
  artifactBytes,
  artifactCardKind,
  buildingVersionOf,
  linkName,
  pairLinksWithLocalCopies,
  shownVersion,
  versionsNewestFirst,
} from '../../src/renderer/components/artifacts/view/artifacts-view-model';
import { artifactDisplayName } from '../../src/shared/artifacts/task-artifacts';
import { pairLinksWithCopies, parseLocalArtifactSummaries, summarizeLocalArtifact, versionsBefore } from '../../src/shared/artifacts/local-artifacts';
import type { ArtifactLinkCopy, ArtifactPublishing, LocalArtifact } from '../../src/shared/types';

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

  it('a build names the next version until its first save, then the version that save made', () => {
    // Sent with v4 the newest: nothing saved yet, so the build is v5.
    expect(buildingVersionOf(artifact(), 4)).toBe(5);
    // The turn saved v5 (nextVersion is now 6): later saves of the turn replace v5, so the chip stays v5.
    const saved = artifact({ versions: [...artifact().versions, { number: 5, savedAt: '2026-12-04T00:00:00.000Z', bytes: 500 }], nextVersion: 6 });
    expect(buildingVersionOf(saved, 4)).toBe(5);
    // A first build from the Original: nothing at send, nothing yet, then v1.
    expect(buildingVersionOf(artifact({ versions: [], nextVersion: 1 }), null)).toBe(1);
    expect(buildingVersionOf(artifact({ versions: [{ number: 1, savedAt: '2026-12-04T00:00:00.000Z', bytes: 10 }], nextVersion: 2 }), null)).toBe(1);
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
    expect(versionsBefore(subject, 4).map((version) => version.number)).toEqual([1, 2]);
    expect(versionsBefore(subject, 1)).toEqual([]);
  });

  it('sums the Original into the artifact size', () => {
    const original = { kind: 'pdf' as const, file: 'brief.pdf', bytes: 1000, savedAt: '2026-12-01T00:00:00.000Z' };
    expect(artifactBytes(artifact({ original }))).toBe(1700);
  });

  it('names a document Original by its product, else by its extension, else not at all', () => {
    const document = (file: string) => artifact({ versions: [], original: { kind: 'document', file, bytes: 1, savedAt: '2026-12-01T00:00:00.000Z' } });
    expect(artifactCardKind(document('budget.xlsx'))).toEqual({ type: 'named', name: 'Excel' });
    expect(artifactCardKind(document('notes.odt'))).toEqual({ type: 'named', name: '.odt' });
    // No extension: never a bare "." with nothing after it.
    expect(artifactCardKind(document('README'))).toEqual({ type: 'original' });
  });

  describe('naming a link while it opens', () => {
    const URL_OPENED = 'https://example.com/pricing';
    const onTask = [{ url: URL_OPENED, name: 'Task link name', source: 'user' as const, added_at: '2026-12-01T00:00:00.000Z' }];
    const copy = artifact({ name: 'Old record name', versions: [], original: { kind: 'web', url: URL_OPENED, file: 'index.html', bytes: 10, savedAt: '2026-12-01T00:00:00.000Z' } });

    it('takes the task\'s own name first, then an old record\'s, then what the address says', () => {
      expect(linkName(URL_OPENED, onTask, [copy])).toBe('Task link name');
      expect(linkName(URL_OPENED, [], [copy])).toBe('Old record name');
      const fromAddress = linkName(URL_OPENED, [], []);
      expect(fromAddress).not.toBe('Old record name');
      expect(fromAddress).not.toBe('');
      expect(fromAddress).toBe(artifactDisplayName({ url: URL_OPENED, name: null }));
    });

    it('matches a link written without its trailing slash', () => {
      const slashed = artifact({ name: 'Home copy', versions: [], original: { kind: 'web', url: 'https://example.com/', file: 'index.html', bytes: 10, savedAt: '2026-12-01T00:00:00.000Z' } });
      expect(linkName('https://example.com', [], [slashed])).toBe('Home copy');
      const link = [{ url: 'https://example.com/', name: 'Home link', source: 'user' as const, added_at: '2026-12-01T00:00:00.000Z' }];
      expect(linkName('https://example.com', link, [])).toBe('Home link');
    });

    it('skips a copy that has no link', () => {
      expect(linkName(URL_OPENED, [], [artifact({ name: 'Canvas', original: null })])).toBe(artifactDisplayName({ url: URL_OPENED, name: null }));
    });
  });

  describe('pairing a task link with the copy its first open made', () => {
    const copyOf = (id: string, url: string, createdAt = '2026-12-01T00:00:00.000Z') =>
      artifact({ id, versions: [], original: { kind: 'web', url, file: 'index.html', bytes: 10, savedAt: createdAt }, createdAt });

    it('opens the copy saved from the link, and draws no second card for it', () => {
      const copy = copyOf('copy', 'https://example.test/pricing');
      const drawn = artifact({ id: 'drawn' });
      const paired = pairLinksWithLocalCopies(['https://example.test/pricing'], [drawn, copy]);
      expect(paired.copyByLink.get('https://example.test/pricing')?.id).toBe('copy');
      expect(paired.ownCards.map((card) => card.id)).toEqual(['drawn']);
    });

    it('matches a link written without the trailing slash main stores', () => {
      // Main keeps `new URL(link).href`, which adds the root path's slash.
      const copy = copyOf('copy', 'https://example.test/');
      expect(pairLinksWithLocalCopies(['https://example.test'], [copy]).copyByLink.get('https://example.test')?.id).toBe('copy');
    });

    it('opens the newest of two copies and keeps the older one as its own card', () => {
      const older = copyOf('older', 'https://example.test/a', '2026-12-01T00:00:00.000Z');
      const newer = copyOf('newer', 'https://example.test/a', '2026-12-05T00:00:00.000Z');
      const paired = pairLinksWithLocalCopies(['https://example.test/a'], [older, newer]);
      expect(paired.copyByLink.get('https://example.test/a')?.id).toBe('newer');
      expect(paired.ownCards.map((card) => card.id)).toEqual(['older']);
    });

    it('pairs the board card summaries the same way, so the pill counts a link and its copy once', () => {
      const copy = summarizeLocalArtifact(copyOf('copy', 'https://example.test/'));
      const drawn = summarizeLocalArtifact(artifact({ id: 'drawn' }));
      const paired = pairLinksWithCopies(['https://example.test'], [copy, drawn], (summary) => summary.originalUrl);
      expect(paired.ownCards.map((card) => card.id)).toEqual(['drawn']);
      // An index written before the field existed reads as no link: its copy keeps its own place.
      const [older] = parseLocalArtifactSummaries(JSON.stringify([{ ...copy, id: 'abcdef012345', originalUrl: undefined, createdAt: undefined }]));
      expect(older).toMatchObject({ originalUrl: null, createdAt: '' });
    });

    it('leaves a link with no copy unpaired, and a copy of an unlisted link its own card', () => {
      const stray = copyOf('stray', 'https://example.test/removed');
      const paired = pairLinksWithLocalCopies(['https://example.test/listed'], [stray]);
      expect(paired.copyByLink.size).toBe(0);
      expect(paired.ownCards.map((card) => card.id)).toEqual(['stray']);
    });
  });
});

describe('local artifacts store', () => {
  const list = vi.fn<(taskId: string, projectId: string) => Promise<LocalArtifact[]>>();
  const publishing = vi.fn<(taskId: string, projectId: string) => Promise<ArtifactPublishing[]>>(async () => []);

  beforeEach(() => {
    list.mockReset();
    vi.stubGlobal('window', { electronAPI: { localArtifacts: { list, publishing } } });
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

  it('a retake asked for while one runs makes one more after it, never a dropped or a parallel one', async () => {
    // A person leaves live (copy A starts), goes live again, signs in and leaves while A
    // still runs. A started before the sign-in, so one more copy must follow it.
    const resolvers: Array<() => void> = [];
    const retakeOriginal = vi.fn<(taskId: string, artifactId: string, projectId: string) => Promise<void>>(
      () => new Promise<void>((resolve) => { resolvers.push(resolve); }),
    );
    vi.stubGlobal('window', { electronAPI: { localArtifacts: { list, publishing, retakeOriginal } } });
    useLocalArtifactsStore.setState({ retaking: {}, retakeAgain: {} });
    const store = useLocalArtifactsStore.getState();

    const first = store.retakeOriginal('p1', 't1', 'a1');
    expect(retakeOriginal).toHaveBeenCalledTimes(1);
    // Two more asks while A runs fold into one follow-up, and none runs beside A.
    await store.retakeOriginal('p1', 't1', 'a1');
    await store.retakeOriginal('p1', 't1', 'a1');
    expect(retakeOriginal).toHaveBeenCalledTimes(1);

    resolvers[0]();
    await vi.waitFor(() => expect(retakeOriginal).toHaveBeenCalledTimes(2));
    expect(useLocalArtifactsStore.getState().retaking['p1:t1:a1']).toBe(true);
    resolvers[1]();
    await first;
    expect(retakeOriginal).toHaveBeenCalledTimes(2);
    expect(useLocalArtifactsStore.getState().retaking['p1:t1:a1']).toBeUndefined();
    expect(useLocalArtifactsStore.getState().retakeAgain['p1:t1:a1']).toBeUndefined();
  });

  describe('copying a link (#1470)', () => {
    const LINK = 'https://example.test/pricing';
    const copied = (id: string) => artifact({ id, versions: [], original: { kind: 'web', url: LINK, file: 'index.html', bytes: 1, savedAt: '2026-12-05T00:00:00.000Z' } });
    const copyState = (url = LINK) => useLocalArtifactsStore.getState().linkCopies[artifactLinkCopyKey('p1', 't1', url)];
    const answers: Array<(answer: ArtifactLinkCopy) => void> = [];
    const snapshotOriginal = vi.fn<(taskId: string, url: string, projectId: string) => Promise<ArtifactLinkCopy>>(
      () => new Promise((resolve) => { answers.push(resolve); }),
    );

    beforeEach(() => {
      answers.length = 0;
      snapshotOriginal.mockClear();
      vi.stubGlobal('window', { electronAPI: { localArtifacts: { list, publishing, snapshotOriginal } } });
      useLocalArtifactsStore.setState({ linkCopies: {} });
    });

    it('lists the copy in the same write that says it is saved, and a list read before the save cannot take it away', async () => {
      list.mockResolvedValueOnce([]);
      await useLocalArtifactsStore.getState().fetchTask('p1', 't1');
      let answerOldList: (value: LocalArtifact[]) => void = () => {};
      list.mockImplementationOnce(() => new Promise((resolve) => { answerOldList = resolve; }));
      const oldList = useLocalArtifactsStore.getState().fetchTask('p1', 't1');
      // The list that follows the save never answers here, so only the copy itself can have put it in.
      list.mockImplementation(() => new Promise(() => {}));

      const seen: Array<{ saved: boolean; listed: boolean }> = [];
      const unsubscribe = useLocalArtifactsStore.subscribe((state) => seen.push({
        saved: copyState()?.status === 'saved',
        listed: state.byKey[localArtifactsKey('p1', 't1')]?.artifacts?.some((entry) => entry.id === 'copy') ?? false,
      }));
      const copying = useLocalArtifactsStore.getState().copyLink('p1', 't1', LINK, true);
      answers[0]({ outcome: 'saved', artifact: copied('copy') });
      await copying;
      answerOldList([]);
      await oldList;
      unsubscribe();

      expect(copyState()).toEqual({ status: 'saved', artifactId: 'copy' });
      expect(seen.filter((state) => state.saved).every((state) => state.listed)).toBe(true);
      expect(useLocalArtifactsStore.getState().byKey[localArtifactsKey('p1', 't1')]?.artifacts?.map((entry) => entry.id)).toEqual(['copy']);
    });

    it('joins a copy that is running, whichever way the address is written, and copies another link beside it', async () => {
      const store = useLocalArtifactsStore.getState();
      const first = store.copyLink('p1', 't1', 'https://example.test', true);
      await expect(store.copyLink('p1', 't1', 'https://example.test/', true)).resolves.toBeNull();
      void store.copyLink('p1', 't1', LINK, true);
      expect(snapshotOriginal).toHaveBeenCalledTimes(2);
      answers[0]({ outcome: 'unopened' });
      await first;
      expect(copyState('https://example.test/')).toEqual({ status: 'unopened', showsLive: true });
      expect(copyState()).toEqual({ status: 'copying', showsLive: true });
    });

    it('lets the live page show again only when the link is opened again, not for the copy taken as it was left', async () => {
      const store = useLocalArtifactsStore.getState();
      const left = store.copyLink('p1', 't1', LINK, false);
      answers[0]({ outcome: 'unopened' });
      await expect(left).resolves.toEqual({ status: 'unopened', showsLive: false });

      const leftAgain = store.copyLink('p1', 't1', LINK, false);
      await store.copyLink('p1', 't1', LINK, true);
      answers[1]({ outcome: 'unopened' });
      await expect(leftAgain).resolves.toEqual({ status: 'unopened', showsLive: true });
    });
  });

  it('shows a Publish as running until it ends, in this window or another, and drops it when the ask fails', async () => {
    const publish = vi.fn<(taskId: string, artifactId: string, version: number, projectId: string) => Promise<void>>(async () => undefined);
    vi.stubGlobal('window', { electronAPI: { localArtifacts: { list, publishing, publish } } });
    useLocalArtifactsStore.setState({ publishing: {} });
    const store = useLocalArtifactsStore.getState();
    await store.publish('p1', 't1', 'a1', 2);
    expect(publish).toHaveBeenCalledWith('t1', 'a1', 2, 'p1');
    expect(useLocalArtifactsStore.getState().publishing['p1:t1:a1']).toBe(2);
    // The end of an older Publish leaves a newer one of the same artifact running.
    store.applyPublishEnded({ projectId: 'p1', taskId: 't1', artifactId: 'a1', version: 1, outcome: 'failed', failure: 'no-link' });
    expect(useLocalArtifactsStore.getState().publishing['p1:t1:a1']).toBe(2);
    store.applyPublishEnded({ projectId: 'p1', taskId: 't1', artifactId: 'a1', version: 2, outcome: 'published', url: 'https://example.test/' });
    expect(useLocalArtifactsStore.getState().publishing['p1:t1:a1']).toBeUndefined();

    publish.mockRejectedValueOnce(new Error('The Design agent is already publishing.'));
    await expect(store.publish('p1', 't1', 'a1', 3)).rejects.toThrow('already publishing');
    expect(useLocalArtifactsStore.getState().publishing['p1:t1:a1']).toBeUndefined();
  });

  it('takes a Publish another window started from main when it lists the task, and drops one that ended', async () => {
    useLocalArtifactsStore.setState({ publishing: { 'p1:t1:gone': 1, 'p1:t2:other': 4 } });
    list.mockResolvedValue([artifact()]);
    publishing.mockResolvedValueOnce([{ artifactId: 'a1', version: 2 }]);
    await useLocalArtifactsStore.getState().fetchTask('p1', 't1');
    expect(useLocalArtifactsStore.getState().publishing).toEqual({ 'p1:t1:a1': 2, 'p1:t2:other': 4 });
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

  it('lists again only for the exact project and task key it holds', async () => {
    list.mockResolvedValue([artifact()]);
    await useLocalArtifactsStore.getState().fetchTask('p1', 't1');
    list.mockClear();

    // Same task id in another project, and a task never fetched: no list at all.
    useLocalArtifactsStore.getState().applyChanged({ projectId: 'p2', taskId: 't1', artifactId: 'a1', version: 1 });
    useLocalArtifactsStore.getState().applyChanged({ projectId: 'p1', taskId: 't9', artifactId: 'a1', version: 1 });
    expect(list).not.toHaveBeenCalled();

    useLocalArtifactsStore.getState().applyChanged({ projectId: 'p1', taskId: 't1', artifactId: 'a1', version: 1 });
    expect(list).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledWith('t1', 'p1');
    await vi.waitFor(() => expect(useLocalArtifactsStore.getState().byKey[localArtifactsKey('p1', 't1')]?.artifacts).toHaveLength(1));
  });

  it('keeps a newer answer when an old in-flight list lands after a forget and a refetch', async () => {
    let resolveOld: (value: LocalArtifact[]) => void = () => {};
    list.mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }));
    list.mockResolvedValueOnce([artifact({ name: 'Newer' })]);

    const oldRequest = useLocalArtifactsStore.getState().fetchTask('p1', 't1');
    useLocalArtifactsStore.getState().forgetTask('p1', 't1');
    await useLocalArtifactsStore.getState().fetchTask('p1', 't1');
    resolveOld([artifact({ name: 'Older' })]);
    await oldRequest;

    const entry = useLocalArtifactsStore.getState().byKey[localArtifactsKey('p1', 't1')];
    expect(entry?.artifacts?.[0]?.name).toBe('Newer');
  });

  it('passes delete arguments to the bridge in the preload order, project last', async () => {
    const deleteVersion = vi.fn(async () => {});
    const deletePreviousVersions = vi.fn(async () => {});
    const deleteArtifact = vi.fn(async () => {});
    vi.stubGlobal('window', {
      electronAPI: { localArtifacts: { list, publishing, deleteVersion, deletePreviousVersions, delete: deleteArtifact } },
    });
    const store = useLocalArtifactsStore.getState();

    await store.deleteVersion('p1', 't1', 'a1', 3);
    await store.deletePreviousVersions('p1', 't1', 'a1', 4);
    await store.deleteArtifact('p1', 't1', 'a1');

    expect(deleteVersion).toHaveBeenCalledWith('t1', 'a1', 3, 'p1');
    expect(deletePreviousVersions).toHaveBeenCalledWith('t1', 'a1', 4, 'p1');
    expect(deleteArtifact).toHaveBeenCalledWith('t1', 'a1', 'p1');
  });
});
