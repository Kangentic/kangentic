/**
 * A hidden warm pop-out boots with no descriptor and is adopted later. The preload holds the
 * descriptor and answers `popOut.getDescriptor()` live, so `awaitAdoption()` must store the
 * adopted descriptor BEFORE it resolves: any reader that runs when the caller hears of the
 * adoption has to see the new identity. A reader that kept the boot answer would treat an
 * adopted file window as having no identity for the rest of its life.
 *
 * This loads the real preload under a mocked `electron` (the same shape as
 * preload-track-renderer-error-context.test.ts) with a warm-window command line, and drives the
 * `popOut` members it exposes.
 *
 * Red-green: make `awaitAdoption` store the descriptor after `return adoption`'s caller resumes
 * (or never) and the first test fails.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { IPC } from '../../src/shared/ipc-channels';
import { POPOUT_WARM_ARG_PREFIX } from '../../src/shared/pop-out/pop-out-arg';
import type { PopOutAdoption, PopOutDescriptor } from '../../src/shared/pop-out/pop-out';
import type { ElectronAPI } from '../../src/shared/types';

const electron = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn(),
  invoke: vi.fn(),
}));

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: electron.exposeInMainWorld },
  ipcRenderer: {
    send: vi.fn(),
    on: vi.fn(),
    invoke: electron.invoke,
    removeListener: vi.fn(),
  },
  webUtils: { getPathForFile: vi.fn() },
}));
// Registers window listeners at module scope.
vi.mock('../../src/preload/diagnostics/renderer-crash-capture', () => ({
  installRendererCrashCapture: vi.fn(),
  reportPushCallbackFailure: vi.fn(),
}));

const originalArgv = process.argv;

async function loadWarmPopOut(): Promise<ElectronAPI['popOut']> {
  process.argv = [...originalArgv, `${POPOUT_WARM_ARG_PREFIX}changes-file`];
  vi.resetModules();
  await import('../../src/preload/preload');
  const exposure = electron.exposeInMainWorld.mock.calls.find((call) => call[0] === 'electronAPI');
  if (!exposure) throw new Error('the preload never exposed window.electronAPI');
  return (exposure[1] as ElectronAPI).popOut;
}

describe('preload popOut.awaitAdoption on a warm window', () => {
  beforeEach(() => {
    electron.exposeInMainWorld.mockClear();
    electron.invoke.mockReset();
  });

  afterEach(() => {
    process.argv = originalArgv;
  });

  it('boots with a warm kind and no descriptor', async () => {
    const popOut = await loadWarmPopOut();

    expect(popOut.warmKind).toBe('changes-file');
    expect(popOut.getDescriptor()).toBeNull();
  });

  it('answers getDescriptor() with the adopted descriptor to a reader that runs as the adoption resolves', async () => {
    const popOut = await loadWarmPopOut();
    const descriptor: PopOutDescriptor = {
      kind: 'changes-file',
      params: { taskId: 't1', projectId: 'p1', filePath: 'src/a.ts', scope: 'working' },
    };
    const adoption: PopOutAdoption = { descriptor, seed: { note: 'seed' } };
    electron.invoke.mockResolvedValueOnce(adoption);

    const pending = popOut.awaitAdoption();
    // Nothing is adopted until main answers.
    expect(popOut.getDescriptor()).toBeNull();
    const seenWhenHeard = pending.then(() => popOut.getDescriptor());

    expect(await seenWhenHeard).toEqual(descriptor);
    expect(await pending).toEqual(adoption);
    expect(electron.invoke).toHaveBeenCalledWith(IPC.POPOUT_ADOPT);
    expect(popOut.getDescriptor()).toEqual(descriptor);
  });

  it('leaves the descriptor null when main answers null', async () => {
    const popOut = await loadWarmPopOut();
    electron.invoke.mockResolvedValueOnce(null);

    expect(await popOut.awaitAdoption()).toBeNull();
    expect(popOut.getDescriptor()).toBeNull();
  });
});
