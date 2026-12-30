/**
 * The notice that a set-aside worktree stayed on disk, on its way to the
 * renderer: main's delivery (`folder-left-delivery.ts`), which holds what no
 * window can show yet, and the preload subscription at the other end.
 * `startup-gate.test.ts` pins the wiring in `src/main/index.ts`.
 */
import { describe, it, expect, vi } from 'vitest';
import { IPC } from '../../src/shared/ipc-channels';
import type { ElectronAPI, ProjectFolderLeft } from '../../src/shared/types';
import { createFolderLeftDelivery } from '../../src/main/ipc/helpers/folder-left-delivery';

const electron = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn(),
}));

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: electron.exposeInMainWorld },
  ipcRenderer: {
    send: vi.fn(),
    on: electron.on,
    invoke: vi.fn(),
    removeListener: electron.removeListener,
  },
  webUtils: { getPathForFile: vi.fn() },
}));
// Registers window listeners at module scope.
vi.mock('../../src/preload/diagnostics/renderer-crash-capture', () => ({
  installRendererCrashCapture: vi.fn(),
  reportPushCallbackFailure: vi.fn(),
}));

interface FakeWindow {
  name: string;
  destroyed: boolean;
  isDestroyed: () => boolean;
}

function makeWindow(name: string): FakeWindow {
  const window: FakeWindow = { name, destroyed: false, isDestroyed: () => window.destroyed };
  return window;
}

function folder(name: string): ProjectFolderLeft {
  return { path: `/mock/removed-worktrees/${name}`, reported: false };
}

function makeDelivery() {
  const state = { shuttingDown: false };
  const sent: Array<[string, string]> = [];
  const delivery = createFolderLeftDelivery<FakeWindow>({
    isShuttingDown: () => state.shuttingDown,
    send: (window, folderLeft) => { sent.push([window.name, folderLeft.path]); },
  });
  return { delivery, sent, state };
}

describe('the delivery of a folder that stayed on disk', () => {
  it('holds what arrives before a window has loaded, and sends it in order, once', () => {
    const { delivery, sent } = makeDelivery();
    const window = makeWindow('first');

    delivery.deliver(folder('one'));
    delivery.deliver(folder('two'));
    expect(sent).toEqual([]);

    delivery.windowLoaded(window);
    // A reload fires the load again.
    delivery.windowLoaded(window);

    expect(sent).toEqual([['first', folder('one').path], ['first', folder('two').path]]);
  });

  it('sends at once to a loaded window', () => {
    const { delivery, sent } = makeDelivery();
    delivery.windowLoaded(makeWindow('first'));

    delivery.deliver(folder('one'));

    expect(sent).toEqual([['first', folder('one').path]]);
  });

  it('holds the next one once the loaded window is destroyed, for the next window that loads', () => {
    const { delivery, sent } = makeDelivery();
    const first = makeWindow('first');
    delivery.windowLoaded(first);
    first.destroyed = true;

    delivery.deliver(folder('one'));
    expect(sent).toEqual([]);
    delivery.windowLoaded(makeWindow('second'));

    expect(sent).toEqual([['second', folder('one').path]]);
  });

  it('sends nothing while the app is shutting down, to a loaded window or a new one', () => {
    const { delivery, sent, state } = makeDelivery();
    delivery.windowLoaded(makeWindow('first'));
    state.shuttingDown = true;

    delivery.deliver(folder('one'));
    delivery.windowLoaded(makeWindow('second'));

    expect(sent).toEqual([]);
  });

  it('keeps what is held when a load is reported for a destroyed window', () => {
    const { delivery, sent } = makeDelivery();
    const gone = makeWindow('gone');
    gone.destroyed = true;
    delivery.deliver(folder('one'));

    delivery.windowLoaded(gone);
    expect(sent).toEqual([]);
    delivery.windowLoaded(makeWindow('second'));

    expect(sent).toEqual([['second', folder('one').path]]);
  });

  it('keeps sending to the live window after a load is reported for a destroyed one', () => {
    const { delivery, sent } = makeDelivery();
    delivery.windowLoaded(makeWindow('live'));
    const gone = makeWindow('gone');
    gone.destroyed = true;

    delivery.windowLoaded(gone);
    delivery.deliver(folder('one'));

    expect(sent).toEqual([['live', folder('one').path]]);
  });
});

describe('preload projects.onWorktreeFolderLeft', () => {
  it('subscribes to the folder-left channel, hands the payload on, and unsubscribes the same listener', async () => {
    await import('../../src/preload/preload');
    const exposure = electron.exposeInMainWorld.mock.calls.find((call) => call[0] === 'electronAPI');
    if (!exposure) throw new Error('the preload never exposed window.electronAPI');
    const api = exposure[1] as ElectronAPI;
    electron.on.mockClear();
    const received: ProjectFolderLeft[] = [];

    const unsubscribe = api.projects.onWorktreeFolderLeft((folderLeft) => { received.push(folderLeft); });

    expect(electron.on).toHaveBeenCalledTimes(1);
    const [channel, listener] = electron.on.mock.calls[0] as [string, (event: unknown, folderLeft: ProjectFolderLeft) => void];
    expect(channel).toBe(IPC.WORKTREE_FOLDER_LEFT);
    listener({}, folder('one'));
    expect(received).toEqual([folder('one')]);

    unsubscribe();
    expect(electron.removeListener).toHaveBeenCalledWith(IPC.WORKTREE_FOLDER_LEFT, listener);
  });
});
