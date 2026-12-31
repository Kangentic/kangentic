/**
 * Unit tests for the updater store (`src/renderer/stores/updater-store.ts`), the
 * Updates page's state (task #1264). The page and the rail read it; these pin
 * what no click path isolates: the release list loads once and again once per
 * pending version it lacks, a failed load is tried again only for a different
 * version or when the page reopens (never in a loop), and a Check for updates
 * the user asked for reports its progress and its failure.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReleaseHistoryResult, UpdateInstallAnswer, UpdateStatus } from '../../src/shared/types';

const mocks = vi.hoisted(() => ({ reportRendererFailure: vi.fn() }));
vi.mock('../../src/renderer/utils/renderer-failure', () => ({ reportRendererFailure: mocks.reportRendererFailure }));

const updaterApi = {
  getStatus: vi.fn<() => Promise<UpdateStatus>>(),
  checkForUpdate: vi.fn<() => Promise<void>>(),
  installUpdate: vi.fn<() => Promise<UpdateInstallAnswer>>(),
  cancelInstall: vi.fn<() => Promise<void>>(),
  getReleaseHistory: vi.fn<() => Promise<ReleaseHistoryResult>>(),
};
(globalThis as Record<string, unknown>).window = { electronAPI: { updater: updaterApi } };

import { INITIAL_UPDATE_STATUS, useUpdaterStore } from '../../src/renderer/stores/updater-store';

const READY: UpdateStatus = { phase: 'ready', version: '0.66.0', releaseNotes: '## Fixes\n- a', passwordRequired: false, supported: true };
const HISTORY: ReleaseHistoryResult = {
  ok: true,
  releases: [
    { version: '0.66.0', publishedAt: '2026-11-30T00:00:00Z', body: '' },
    { version: '0.65.0', publishedAt: '2026-11-27T00:00:00Z', body: '' },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  useUpdaterStore.setState({
    status: INITIAL_UPDATE_STATUS,
    pageOpen: false,
    history: { state: 'idle' },
    historyRequestedFor: undefined,
    expandedVersions: [],
    checking: false,
    newUpdateToastId: null,
    launchChecked: false,
    landing: false,
    previousVersion: null,
  });
  updaterApi.installUpdate.mockResolvedValue('restarting');
  updaterApi.cancelInstall.mockResolvedValue(undefined);
  updaterApi.checkForUpdate.mockResolvedValue(undefined);
});

describe('loadStatus', () => {
  it('reads main status into the store', async () => {
    updaterApi.getStatus.mockResolvedValue(READY);
    await useUpdaterStore.getState().loadStatus();
    expect(useUpdaterStore.getState().status).toEqual(READY);
  });

  it('reports a failed read and keeps the old status', async () => {
    updaterApi.getStatus.mockRejectedValue(new Error('no handler'));
    await useUpdaterStore.getState().loadStatus();
    expect(useUpdaterStore.getState().status).toEqual(INITIAL_UPDATE_STATUS);
    expect(mocks.reportRendererFailure).toHaveBeenCalledWith('updater', 'load_status', expect.any(Error));
  });
});

describe('finishLaunchCheck', () => {
  it('opens the page in the one update that ends the check, so no render shows the board between them', () => {
    const seen: Array<{ launchChecked: boolean; pageOpen: boolean }> = [];
    const unsubscribe = useUpdaterStore.subscribe(({ launchChecked, pageOpen }) => seen.push({ launchChecked, pageOpen }));
    useUpdaterStore.getState().finishLaunchCheck({ landing: true, previousVersion: '0.63.0', runningVersion: '0.66.0' });
    unsubscribe();

    expect(seen).toEqual([{ launchChecked: true, pageOpen: true }]);
    expect(useUpdaterStore.getState()).toMatchObject({ landing: true, previousVersion: '0.63.0', expandedVersions: ['0.66.0'] });
  });

  it('only marks the check done when this launch does not land', () => {
    useUpdaterStore.getState().finishLaunchCheck({ landing: false, previousVersion: '0.66.0', runningVersion: '0.66.0' });
    expect(useUpdaterStore.getState()).toMatchObject({ launchChecked: true, landing: false, pageOpen: false, previousVersion: null });
  });

  it('counts once, so a remount of the app never pulls the user back to a page they left', () => {
    const { finishLaunchCheck, closePage, endLanding } = useUpdaterStore.getState();
    finishLaunchCheck({ landing: true, previousVersion: '0.63.0', runningVersion: '0.66.0' });
    closePage();
    endLanding();
    finishLaunchCheck({ landing: true, previousVersion: '0.63.0', runningVersion: '0.66.0' });
    expect(useUpdaterStore.getState()).toMatchObject({ landing: false, pageOpen: false, previousVersion: '0.63.0' });
  });
});

describe('loadHistory', () => {
  it('loads once, and a second call does not fetch again', async () => {
    updaterApi.getReleaseHistory.mockResolvedValue(HISTORY);
    await useUpdaterStore.getState().loadHistory();
    await useUpdaterStore.getState().loadHistory();
    expect(updaterApi.getReleaseHistory).toHaveBeenCalledTimes(1);
    expect(useUpdaterStore.getState().history).toEqual({ state: 'ok', releases: HISTORY.ok ? HISTORY.releases : [] });
  });

  it('settles on error for a failed load, which a push with the same version does not retry', async () => {
    updaterApi.getReleaseHistory.mockResolvedValue({ ok: false });
    await useUpdaterStore.getState().loadHistory();
    expect(useUpdaterStore.getState().history).toEqual({ state: 'error' });
  });

  it('settles on error and reports it when the history call rejects', async () => {
    updaterApi.getReleaseHistory.mockRejectedValue(new Error('no handler'));
    await useUpdaterStore.getState().loadHistory();
    expect(useUpdaterStore.getState().history).toEqual({ state: 'error' });
    expect(mocks.reportRendererFailure).toHaveBeenCalledWith('updater', 'load_history', expect.any(Error));
  });

  it('ends idle, not ok, when a newer version arrived while the load was in flight and the list lacks it', async () => {
    useUpdaterStore.setState({ status: READY });
    let finish: (result: ReleaseHistoryResult) => void = () => {};
    updaterApi.getReleaseHistory.mockReturnValue(new Promise<ReleaseHistoryResult>((resolve) => { finish = resolve; }));
    const loading = useUpdaterStore.getState().loadHistory();
    expect(useUpdaterStore.getState().history).toEqual({ state: 'loading' });
    // The push lands mid-flight: the list is loading, so nothing resets it yet.
    useUpdaterStore.getState().receiveStatus({ ...READY, version: '0.67.0' });
    expect(useUpdaterStore.getState().history).toEqual({ state: 'loading' });
    finish(HISTORY);
    await loading;
    expect(useUpdaterStore.getState().history).toEqual({ state: 'idle' });
  });

  it('keeps the loaded list when the version that arrived in flight is in it', async () => {
    useUpdaterStore.setState({ status: READY });
    let finish: (result: ReleaseHistoryResult) => void = () => {};
    updaterApi.getReleaseHistory.mockReturnValue(new Promise<ReleaseHistoryResult>((resolve) => { finish = resolve; }));
    const loading = useUpdaterStore.getState().loadHistory();
    useUpdaterStore.getState().receiveStatus({ ...READY, version: '0.65.0' });
    finish(HISTORY);
    await loading;
    expect(useUpdaterStore.getState().history.state).toBe('ok');
  });
});

describe('receiveStatus', () => {
  it('resets the release list when a release newer than it arrives', async () => {
    updaterApi.getReleaseHistory.mockResolvedValue(HISTORY);
    await useUpdaterStore.getState().loadHistory();
    useUpdaterStore.getState().receiveStatus({ ...READY, version: '0.67.0' });
    expect(useUpdaterStore.getState().history).toEqual({ state: 'idle' });
  });

  it('keeps the list when the pending version is already in it', async () => {
    updaterApi.getReleaseHistory.mockResolvedValue(HISTORY);
    await useUpdaterStore.getState().loadHistory();
    useUpdaterStore.getState().receiveStatus(READY);
    expect(useUpdaterStore.getState().history.state).toBe('ok');
  });

  it('keeps the list for an older in-list version that differs from the one it was loaded for', async () => {
    useUpdaterStore.setState({ status: READY });
    updaterApi.getReleaseHistory.mockResolvedValue(HISTORY);
    await useUpdaterStore.getState().loadHistory();
    // 0.65.0 is in the list but is not the newest, and not the version the load was for.
    useUpdaterStore.getState().receiveStatus({ ...READY, version: '0.65.0' });
    expect(useUpdaterStore.getState().history.state).toBe('ok');
  });

  it('resets the list once for a version it lacks, and not again after a load that still lacks it', async () => {
    useUpdaterStore.setState({ status: READY });
    updaterApi.getReleaseHistory.mockResolvedValue(HISTORY);
    await useUpdaterStore.getState().loadHistory();

    const newer: UpdateStatus = { ...READY, version: '0.67.0' };
    useUpdaterStore.getState().receiveStatus(newer);
    expect(useUpdaterStore.getState().history).toEqual({ state: 'idle' });

    // GitHub has not caught up: the reload still lacks 0.67.0.
    await useUpdaterStore.getState().loadHistory();
    expect(useUpdaterStore.getState().history.state).toBe('ok');
    expect(updaterApi.getReleaseHistory).toHaveBeenCalledTimes(2);

    useUpdaterStore.getState().receiveStatus({ ...newer });
    expect(useUpdaterStore.getState().history.state).toBe('ok');
  });

  it('keeps a failed load failed for the same version, resets it for a different one', async () => {
    useUpdaterStore.setState({ status: READY });
    updaterApi.getReleaseHistory.mockResolvedValue({ ok: false });
    await useUpdaterStore.getState().loadHistory();
    expect(useUpdaterStore.getState().history).toEqual({ state: 'error' });

    useUpdaterStore.getState().receiveStatus({ ...READY });
    expect(useUpdaterStore.getState().history).toEqual({ state: 'error' });

    useUpdaterStore.getState().receiveStatus({ ...READY, version: '0.67.0' });
    expect(useUpdaterStore.getState().history).toEqual({ state: 'idle' });
  });
});

describe('checkNow', () => {
  it('is checking while the check runs, and a second click joins it', async () => {
    let finish: () => void = () => {};
    updaterApi.checkForUpdate.mockReturnValue(new Promise<void>((resolve) => { finish = resolve; }));
    const first = useUpdaterStore.getState().checkNow();
    expect(useUpdaterStore.getState().checking).toBe(true);
    await useUpdaterStore.getState().checkNow();
    expect(updaterApi.checkForUpdate).toHaveBeenCalledTimes(1);
    finish();
    await first;
    expect(useUpdaterStore.getState().checking).toBe(false);
  });

  it('reports a check main rejects and stops checking', async () => {
    updaterApi.checkForUpdate.mockRejectedValue(new Error('offline'));
    await useUpdaterStore.getState().checkNow();
    expect(mocks.reportRendererFailure).toHaveBeenCalledWith('updater', 'check', expect.any(Error));
    expect(useUpdaterStore.getState().checking).toBe(false);
  });
});

describe('page and rows', () => {
  it('reopening the page tries a failed history load again, and leaves a loaded one alone', () => {
    useUpdaterStore.setState({ history: { state: 'error' } });
    useUpdaterStore.getState().openPage();
    expect(useUpdaterStore.getState().history).toEqual({ state: 'idle' });

    useUpdaterStore.getState().closePage();
    useUpdaterStore.setState({ history: { state: 'ok', releases: [] } });
    useUpdaterStore.getState().openPage();
    expect(useUpdaterStore.getState().history.state).toBe('ok');
  });

  it('toggles the page and an earlier release row', () => {
    useUpdaterStore.getState().togglePage();
    expect(useUpdaterStore.getState().pageOpen).toBe(true);
    useUpdaterStore.getState().toggleExpanded('0.65.0');
    expect(useUpdaterStore.getState().expandedVersions).toEqual(['0.65.0']);
    useUpdaterStore.getState().toggleExpanded('0.65.0');
    expect(useUpdaterStore.getState().expandedVersions).toEqual([]);
    useUpdaterStore.getState().closePage();
    expect(useUpdaterStore.getState().pageOpen).toBe(false);
  });

  it('reports a Restart to update that main rejects, and answers null so its toast stays', async () => {
    updaterApi.installUpdate.mockRejectedValue(new Error('gone'));
    expect(await useUpdaterStore.getState().restartToUpdate()).toBeNull();
    expect(mocks.reportRendererFailure).toHaveBeenCalledWith('updater', 'install', expect.any(Error));
  });

  it('reports a Cancel that main rejects', async () => {
    updaterApi.cancelInstall.mockRejectedValue(new Error('gone'));
    useUpdaterStore.getState().cancelRestart();
    await vi.waitFor(() => expect(mocks.reportRendererFailure).toHaveBeenCalledWith('updater', 'cancel_install', expect.any(Error)));
  });
});
