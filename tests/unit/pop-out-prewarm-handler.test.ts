import { EventEmitter } from 'node:events';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

type Handler = (event: unknown, ...args: unknown[]) => unknown;

const handlers = vi.hoisted(() => new Map<string, Handler>());

const manager = vi.hoisted(() => ({
  open: vi.fn(),
  close: vi.fn(),
  focus: vi.fn(),
  has: vi.fn(),
  listOpenKeys: vi.fn(),
  awaitAdoption: vi.fn(),
  setPrewarmDemand: vi.fn(),
  clearPrewarmDemand: vi.fn(),
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: Handler) => {
      handlers.set(channel, handler);
    },
  },
}));

vi.mock('../../src/main/pop-out/pop-out-window-manager', () => ({
  popOutWindowManager: manager,
}));

import { IPC } from '../../src/shared/ipc-channels';
import { registerPopOutHandlers } from '../../src/main/ipc/handlers/pop-out';

class FakeSender extends EventEmitter {
  constructor(public readonly id: number) {
    super();
  }
}

// The handler module keeps a module-level set of watched sender ids, so each
// test uses its own id.
let nextSenderId = 1000;
function makeSender(): FakeSender {
  nextSenderId += 1;
  return new FakeSender(nextSenderId);
}

function invoke(channel: string, sender: FakeSender, ...args: unknown[]): unknown {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`no handler for ${channel}`);
  return handler({ sender }, ...args);
}

describe('pop-out IPC handlers: prewarm, open seed, adopt', () => {
  beforeAll(() => {
    registerPopOutHandlers({} as never);
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('POPOUT_PREWARM forwards the sender id, kind and wanted flag to the manager', () => {
    const sender = makeSender();
    invoke(IPC.POPOUT_PREWARM, sender, 'changes-file', true);
    expect(manager.setPrewarmDemand).toHaveBeenCalledTimes(1);
    expect(manager.setPrewarmDemand).toHaveBeenCalledWith(sender.id, 'changes-file', true);

    invoke(IPC.POPOUT_PREWARM, sender, 'changes-file', false);
    expect(manager.setPrewarmDemand).toHaveBeenLastCalledWith(sender.id, 'changes-file', false);
  });

  for (const eventName of ['did-navigate', 'render-process-gone', 'destroyed']) {
    it(`clears the sender's demand on ${eventName}`, () => {
      const sender = makeSender();
      invoke(IPC.POPOUT_PREWARM, sender, 'changes-file', true);
      expect(manager.clearPrewarmDemand).not.toHaveBeenCalled();

      sender.emit(eventName);

      expect(manager.clearPrewarmDemand).toHaveBeenCalledTimes(1);
      expect(manager.clearPrewarmDemand).toHaveBeenCalledWith(sender.id);
    });
  }

  it('attaches listeners once per sender across repeated prewarm asks', () => {
    const sender = makeSender();
    invoke(IPC.POPOUT_PREWARM, sender, 'changes-file', true);
    const registeredAfterFirst = sender.eventNames().map((name) => sender.listenerCount(name));

    invoke(IPC.POPOUT_PREWARM, sender, 'changes-file', false);
    invoke(IPC.POPOUT_PREWARM, sender, 'changes-file', true);

    expect(sender.eventNames().map((name) => sender.listenerCount(name))).toEqual(registeredAfterFirst);
    expect(sender.listenerCount('did-navigate')).toBe(1);
    expect(sender.listenerCount('render-process-gone')).toBe(1);
    expect(sender.listenerCount('destroyed')).toBe(1);

    sender.emit('did-navigate');
    expect(manager.clearPrewarmDemand).toHaveBeenCalledTimes(1);
  });

  it('watches again after the sender is destroyed and a same-id sender asks anew', () => {
    const sender = makeSender();
    invoke(IPC.POPOUT_PREWARM, sender, 'changes-file', true);
    sender.emit('destroyed');

    const reborn = new FakeSender(sender.id);
    invoke(IPC.POPOUT_PREWARM, reborn, 'changes-file', true);
    expect(reborn.listenerCount('did-navigate')).toBe(1);
  });

  it('POPOUT_OPEN passes the seed through to the manager open options', () => {
    const sender = makeSender();
    manager.open.mockReturnValue({});
    const seed = { path: 'a.png', side: 'head' };
    const params = { taskId: 't1' };

    const result = invoke(IPC.POPOUT_OPEN, sender, 'changes-file', params, seed);

    expect(manager.open).toHaveBeenCalledWith('changes-file', params, { seed });
    expect(result).toBe(true);
  });

  it('POPOUT_OPEN answers false when the manager refuses the open', () => {
    manager.open.mockReturnValue(null);
    expect(invoke(IPC.POPOUT_OPEN, makeSender(), 'changes-file', {}, undefined)).toBe(false);
  });

  it('POPOUT_ADOPT forwards the sender id to awaitAdoption and returns its promise', async () => {
    const sender = makeSender();
    const adoption = { kind: 'changes-file' };
    manager.awaitAdoption.mockResolvedValue(adoption);

    const result = await invoke(IPC.POPOUT_ADOPT, sender);

    expect(manager.awaitAdoption).toHaveBeenCalledWith(sender.id);
    expect(result).toBe(adoption);
  });
});
