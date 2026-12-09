/**
 * `spawnOffMainPty` (src/main/utility-process/off-main-pty.ts) starts a probe's
 * PTY (the Claude model picker, the Antigravity print runner) in the pty host.
 * Pinned: the env it hands on never carries Crashpad's pipe name, whatever the
 * caller built (child-env.ts), and the caller's own options object is left as
 * it was. The local fallback (no host, or an unavailable one) is pinned too: it
 * hears the ConPTY input's late write error, which unheard would be an uncaught
 * exception in main (Sentry DESKTOP-77).
 *
 * Tier: Unit.
 */
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostUnavailableError, setOffMainPtySpawner, spawnOffMainPty, type OffMainPty, type OffMainPtyOptions } from '../../src/main/utility-process/off-main-pty';

const nodePtyMock = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node-pty', () => nodePtyMock);

afterEach(() => {
  setOffMainPtySpawner(null);
  nodePtyMock.spawn.mockReset();
});

/** A local PTY shaped like node-pty's ConPTY one: its input is a socket, and an unheard 'error' on it throws. */
function localPtyWithSocketInput(): { pty: unknown; inSocket: EventEmitter & { writable: boolean; destroyed: boolean; write: () => boolean } } {
  const inSocket = Object.assign(new EventEmitter(), { writable: true, destroyed: false, write: () => true });
  return { pty: { pid: 1, _agent: { inSocket } }, inSocket };
}

describe('spawnOffMainPty local fallback', () => {
  const requested: OffMainPtyOptions = { name: 'xterm-256color', cols: 80, rows: 24, cwd: '/mock/scratch', env: {} };

  it('hears the console input\'s late write error when no host is registered', async () => {
    const { pty, inSocket } = localPtyWithSocketInput();
    nodePtyMock.spawn.mockReturnValue(pty);

    await expect(spawnOffMainPty('claude', [], requested)).resolves.toBe(pty);

    expect(inSocket.listenerCount('error')).toBe(1);
    expect(() => inSocket.emit('error', new Error('write EAGAIN'))).not.toThrow();
  });

  it('hears it too when the registered host is unavailable and the spawn falls back', async () => {
    const { pty, inSocket } = localPtyWithSocketInput();
    nodePtyMock.spawn.mockReturnValue(pty);
    setOffMainPtySpawner(async () => {
      throw new HostUnavailableError('no host');
    });

    await expect(spawnOffMainPty('claude', [], requested)).resolves.toBe(pty);

    expect(inSocket.listenerCount('error')).toBe(1);
    expect(() => inSocket.emit('error', new Error('write EAGAIN'))).not.toThrow();
  });
});

describe('spawnOffMainPty', () => {
  it('hands the host the caller\'s env without Crashpad\'s pipe name', async () => {
    const shipped: OffMainPtyOptions[] = [];
    const fakePty = { pid: 1 } as OffMainPty;
    setOffMainPtySpawner(async (_file, _args, options) => {
      shipped.push(options);
      return fakePty;
    });
    const requested: OffMainPtyOptions = {
      name: 'xterm-256color',
      cols: 80,
      rows: 24,
      cwd: '/mock/scratch',
      env: { PATH: '/usr/bin', CHROME_CRASHPAD_PIPE_NAME: '\\\\.\\pipe\\crashpad_1234_ABCDEFGHIJKLMNOP' },
    };

    await expect(spawnOffMainPty('claude', ['--safe-mode'], requested)).resolves.toBe(fakePty);

    expect(shipped).toHaveLength(1);
    expect(shipped[0]).toEqual({ name: 'xterm-256color', cols: 80, rows: 24, cwd: '/mock/scratch', env: { PATH: '/usr/bin' } });
    expect(requested.env.CHROME_CRASHPAD_PIPE_NAME).toBeDefined();
  });
});
