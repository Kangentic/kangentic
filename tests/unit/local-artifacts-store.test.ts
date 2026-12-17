/**
 * The local artifacts store's bookkeeping (#1370): a canceled import, a card picture drawn once
 * per save, the send and its building mark, and a new canvas. The list, publish and retake cases
 * live in local-artifacts-view.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ArtifactImportCanceled,
  artifactSendKey,
  artifactStillKey,
  localArtifactsKey,
  useLocalArtifactsStore,
} from '../../src/renderer/stores/local-artifacts-store';
import type { ArtifactNotesDraft } from '../../src/renderer/components/artifacts/view/artifact-notes-model';
import type { ArtifactImportFileInput, ArtifactSendInput, ArtifactSendResult, LocalArtifact } from '../../src/shared/types';

const STAMP = '2026-12-01T00:00:00.000Z';

function artifact(overrides: Partial<LocalArtifact> = {}): LocalArtifact {
  return {
    id: 'a1', taskId: 't1', name: 'Pricing page', kind: 'canvas', original: null,
    versions: [{ number: 1, savedAt: STAMP, bytes: 1 }, { number: 3, savedAt: STAMP, bytes: 1 }],
    nextVersion: 4, createdAt: STAMP, updatedAt: STAMP, ...overrides,
  };
}

type ProgressListener = (progress: { importId: string; sentBytes: number; totalBytes: number }) => void;

describe('local artifacts store bookkeeping', () => {
  const list = vi.fn<(taskId: string, projectId: string) => Promise<LocalArtifact[]>>(async () => []);
  const publishing = vi.fn(async () => []);

  function stubApi(extra: Record<string, unknown>): void {
    vi.stubGlobal('window', { electronAPI: { localArtifacts: { list, publishing, ...extra } } });
  }

  beforeEach(() => {
    list.mockClear();
    useLocalArtifactsStore.setState({ byKey: {}, requestNumbers: {}, imports: {}, stills: {}, building: {}, buildEndsAhead: {}, sends: {} });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('importing a dropped file', () => {
    const input: ArtifactImportFileInput = { sourcePath: 'C:\\Users\\dev\\brief.pdf', fileName: 'brief.pdf' } as ArtifactImportFileInput;

    it('tracks progress for its own import only, and clears it when the copy ends', async () => {
      let listener: ProgressListener = () => {};
      let finish: (value: LocalArtifact) => void = () => {};
      const unsubscribe = vi.fn();
      const importFile = vi.fn(() => new Promise<LocalArtifact>((resolve) => { finish = resolve; }));
      stubApi({ importFile, onImportProgress: (callback: ProgressListener) => { listener = callback; return unsubscribe; } });
      const pending = useLocalArtifactsStore.getState().importFile('p1', 't1', input);
      const key = localArtifactsKey('p1', 't1');
      const importId = useLocalArtifactsStore.getState().imports[key].importId;
      expect(useLocalArtifactsStore.getState().imports[key]).toMatchObject({ fileName: 'brief.pdf', sentBytes: 0, totalBytes: null, canceled: false });

      listener({ importId: 'someone-else', sentBytes: 99, totalBytes: 100 });
      expect(useLocalArtifactsStore.getState().imports[key].sentBytes).toBe(0);
      listener({ importId, sentBytes: 40, totalBytes: 100 });
      expect(useLocalArtifactsStore.getState().imports[key]).toMatchObject({ sentBytes: 40, totalBytes: 100 });

      finish(artifact());
      await expect(pending).resolves.toMatchObject({ id: 'a1' });
      expect(useLocalArtifactsStore.getState().imports[key]).toBeUndefined();
      expect(unsubscribe).toHaveBeenCalled();
    });

    it('a canceled import rejects with ArtifactImportCanceled, leaves no artifact and clears its progress', async () => {
      let fail: (error: Error) => void = () => {};
      const importFile = vi.fn(() => new Promise<LocalArtifact>((_resolve, reject) => { fail = reject; }));
      const cancelImport = vi.fn(async () => undefined);
      stubApi({ importFile, cancelImport, onImportProgress: () => () => undefined });
      const store = useLocalArtifactsStore.getState();
      const pending = store.importFile('p1', 't1', input);
      const key = localArtifactsKey('p1', 't1');
      const importId = useLocalArtifactsStore.getState().imports[key].importId;

      await store.cancelImport('p1', 't1');
      expect(cancelImport).toHaveBeenCalledWith(importId, 'p1');
      expect(useLocalArtifactsStore.getState().imports[key].canceled).toBe(true);
      // A second Cancel while one is on its way asks main nothing more.
      await store.cancelImport('p1', 't1');
      expect(cancelImport).toHaveBeenCalledTimes(1);

      fail(new Error('aborted'));
      await expect(pending).rejects.toBeInstanceOf(ArtifactImportCanceled);
      expect(useLocalArtifactsStore.getState().imports[key]).toBeUndefined();
      expect(useLocalArtifactsStore.getState().byKey[key]).toBeUndefined();
    });

    it('rethrows a failure nobody canceled, still clearing its progress', async () => {
      const importFile = vi.fn(async () => { throw new Error('disk full'); });
      stubApi({ importFile, onImportProgress: () => () => undefined });
      await expect(useLocalArtifactsStore.getState().importFile('p1', 't1', input)).rejects.toThrow('disk full');
      expect(useLocalArtifactsStore.getState().imports[localArtifactsKey('p1', 't1')]).toBeUndefined();
    });

    it('cancels nothing when no import runs', async () => {
      const cancelImport = vi.fn(async () => undefined);
      stubApi({ cancelImport });
      await useLocalArtifactsStore.getState().cancelImport('p1', 't1');
      expect(cancelImport).not.toHaveBeenCalled();
    });
  });

  describe('a card picture', () => {
    it('is drawn once per save and again when the save changes', async () => {
      const still = vi.fn(async () => 'data:image/png;base64,AAA');
      stubApi({ still });
      const store = useLocalArtifactsStore.getState();
      await store.loadStill('p1', artifact());
      await store.loadStill('p1', artifact());
      expect(still).toHaveBeenCalledTimes(1);
      expect(still).toHaveBeenCalledWith('t1', 'a1', 'p1', undefined);
      expect(useLocalArtifactsStore.getState().stills[artifactStillKey('p1', artifact())]?.dataUrl).toBe('data:image/png;base64,AAA');

      // A newer save of the same artifact is a new picture.
      await store.loadStill('p1', artifact({ versions: [{ number: 1, savedAt: STAMP, bytes: 1 }, { number: 3, savedAt: '2026-12-05T00:00:00.000Z', bytes: 1 }] }));
      expect(still).toHaveBeenCalledTimes(2);
      // One version's picture keeps a place of its own.
      await store.loadStill('p1', artifact(), 1);
      expect(still).toHaveBeenCalledTimes(3);
      expect(useLocalArtifactsStore.getState().stills[artifactStillKey('p1', artifact(), 1)]).toBeDefined();
    });

    it('keeps a null picture for one that cannot be drawn, and does not ask again for the same save', async () => {
      const still = vi.fn(async () => { throw new Error('no page'); });
      stubApi({ still });
      const store = useLocalArtifactsStore.getState();
      await store.loadStill('p1', artifact());
      await store.loadStill('p1', artifact());
      expect(still).toHaveBeenCalledTimes(1);
      expect(useLocalArtifactsStore.getState().stills[artifactStillKey('p1', artifact())]?.dataUrl).toBeNull();
    });
  });

  describe('sending notes', () => {
    const input = { artifactId: 'a1' } as ArtifactSendInput;

    it('marks the artifact building from the newest version at send, only when the agent took it', async () => {
      const send = vi.fn<(taskId: string, input: ArtifactSendInput, projectId: string) => Promise<ArtifactSendResult>>();
      stubApi({ send });
      list.mockResolvedValue([artifact()]);
      await useLocalArtifactsStore.getState().fetchTask('p1', 't1');
      const key = localArtifactsKey('p1', 't1');

      send.mockResolvedValueOnce({ outcome: 'sent', sessionId: 's1' } as ArtifactSendResult);
      await useLocalArtifactsStore.getState().send('p1', 't1', input);
      expect(send).toHaveBeenCalledWith('t1', input, 'p1');
      // The artifact's versions are 1 and 3, so the newest at send is 3, not the count and not nextVersion.
      expect(useLocalArtifactsStore.getState().building[key]).toMatchObject({ sessionId: 's1', artifactId: 'a1', latestAtSend: 3 });

      useLocalArtifactsStore.getState().endBuilding('p1', 't1');
      expect(useLocalArtifactsStore.getState().building[key]).toBeUndefined();

      send.mockResolvedValueOnce({ outcome: 'sent' } as ArtifactSendResult);
      await useLocalArtifactsStore.getState().send('p1', 't1', input);
      expect(useLocalArtifactsStore.getState().building[key]).toBeUndefined();
    });

    it('ends a build only on main\'s end for its own session and artifact', async () => {
      stubApi({ send: vi.fn(async () => ({ outcome: 'sent', sessionId: 's1' })) });
      await useLocalArtifactsStore.getState().send('p1', 't1', input);
      const key = localArtifactsKey('p1', 't1');
      const store = useLocalArtifactsStore.getState();

      // An end for another agent's turn, or another artifact's send, is not this build's.
      store.applyBuildEnded({ projectId: 'p1', taskId: 't1', artifactId: 'a1', sessionId: 's2' });
      store.applyBuildEnded({ projectId: 'p1', taskId: 't1', artifactId: 'a2', sessionId: 's1' });
      expect(useLocalArtifactsStore.getState().building[key]).toMatchObject({ sessionId: 's1', artifactId: 'a1' });

      store.applyBuildEnded({ projectId: 'p1', taskId: 't1', artifactId: 'a1', sessionId: 's1' });
      expect(useLocalArtifactsStore.getState().building[key]).toBeUndefined();
    });

    it('ends a build whose end arrived before the send answered, after one render', async () => {
      vi.useFakeTimers();
      try {
        let answer: (result: ArtifactSendResult) => void = () => {};
        stubApi({ send: vi.fn(() => new Promise<ArtifactSendResult>((resolve) => { answer = resolve; })) });
        const key = localArtifactsKey('p1', 't1');
        const sending = useLocalArtifactsStore.getState().send('p1', 't1', input);

        // A short turn: main's end comes before the paste's proof it submitted, so before the reply.
        useLocalArtifactsStore.getState().applyBuildEnded({ projectId: 'p1', taskId: 't1', artifactId: 'a1', sessionId: 's1' });
        answer({ outcome: 'sent', sessionId: 's1' });
        await sending;
        expect(useLocalArtifactsStore.getState().building[key]).toMatchObject({ sessionId: 's1', artifactId: 'a1' });

        await vi.runAllTimersAsync();
        expect(useLocalArtifactsStore.getState().building[key]).toBeUndefined();
        expect(useLocalArtifactsStore.getState().buildEndsAhead[key]).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps a build when the end that came first was another session\'s, or before the send began', async () => {
      const key = localArtifactsKey('p1', 't1');
      // An end left over from before this send is forgotten when the send begins.
      useLocalArtifactsStore.getState().applyBuildEnded({ projectId: 'p1', taskId: 't1', artifactId: 'a1', sessionId: 's1' });
      let answer: (result: ArtifactSendResult) => void = () => {};
      stubApi({ send: vi.fn(() => new Promise<ArtifactSendResult>((resolve) => { answer = resolve; })) });
      const sending = useLocalArtifactsStore.getState().send('p1', 't1', input);
      useLocalArtifactsStore.getState().applyBuildEnded({ projectId: 'p1', taskId: 't1', artifactId: 'a1', sessionId: 's2' });
      answer({ outcome: 'sent', sessionId: 's1' });
      await sending;
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(useLocalArtifactsStore.getState().building[key]).toMatchObject({ sessionId: 's1', artifactId: 'a1' });
    });

    it('takes a null newest version for an artifact the store does not hold', async () => {
      stubApi({ send: vi.fn(async () => ({ outcome: 'sent', sessionId: 's2' })) });
      await useLocalArtifactsStore.getState().send('p1', 't1', input);
      expect(useLocalArtifactsStore.getState().building[localArtifactsKey('p1', 't1')]?.latestAtSend).toBeNull();
    });

    it('keeps each send on its way until it ends, and forgets the key once none is left', () => {
      const store = useLocalArtifactsStore.getState();
      const key = artifactSendKey('p1', 't1', 'a1');
      store.beginSend(key, { id: 's-1', noteIds: ['n1'], picturing: null });
      store.beginSend(key, { id: 's-2', noteIds: [], picturing: null });
      store.endSend(key, 's-1');
      expect(useLocalArtifactsStore.getState().sends[key].map((send) => send.id)).toEqual(['s-2']);
      store.endSend(key, 's-2');
      expect(useLocalArtifactsStore.getState().sends[key]).toBeUndefined();
    });

    it('lets go of a send\'s marks once its picture is taken', () => {
      const store = useLocalArtifactsStore.getState();
      const key = artifactSendKey('p1', 't1', 'a1');
      store.beginSend(key, { id: 's-1', noteIds: [], picturing: { notes: [] } as unknown as ArtifactNotesDraft });
      store.endSendPicture(key, 's-1');
      expect(useLocalArtifactsStore.getState().sends[key][0].picturing).toBeNull();
    });
  });

  it('a new canvas is listed again once made, and handed back to its caller', async () => {
    const made = artifact({ id: 'fresh', versions: [] });
    const newCanvas = vi.fn(async () => made);
    stubApi({ newCanvas });
    // The view that asks for one has listed the task, which is what a list again is for.
    list.mockResolvedValueOnce([]);
    await useLocalArtifactsStore.getState().fetchTask('p1', 't1');
    list.mockClear();
    list.mockResolvedValue([made]);
    const result = await useLocalArtifactsStore.getState().newCanvas('p1', 't1');
    expect(result.id).toBe('fresh');
    expect(newCanvas).toHaveBeenCalledWith('t1', 'p1');
    expect(list).toHaveBeenCalledWith('t1', 'p1');
    expect(useLocalArtifactsStore.getState().byKey[localArtifactsKey('p1', 't1')]?.artifacts?.[0]?.id).toBe('fresh');
  });
});
