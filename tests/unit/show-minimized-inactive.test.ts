/**
 * showMinimizedInactive opens a background dev preview minimized without
 * activating it (#1302). Its job on every other path is to still open the window
 * minimized: when the native ShowWindow cannot load or throws, and off Windows,
 * it falls back to `window.minimize()`, and it never rejects. A rejection here
 * would be an unhandled promise in the dev app's launch path.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { BrowserWindow } from 'electron';

const SW_SHOWMINNOACTIVE = 7;
const originalPlatform = process.platform;

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: platform });
}

function fakeWindow(destroyed = false) {
  const handle = Buffer.alloc(8);
  handle.writeBigUInt64LE(0x1234n, 0);
  const onceListeners = new Map<string, () => void>();
  const window = {
    isDestroyed: vi.fn(() => destroyed),
    minimize: vi.fn(),
    showInactive: vi.fn(),
    getNativeWindowHandle: vi.fn(() => handle),
    once: vi.fn((event: string, listener: () => void) => {
      onceListeners.set(event, listener);
    }),
  };
  const emitOnce = (event: string): void => {
    const listener = onceListeners.get(event);
    onceListeners.delete(event);
    listener?.();
  };
  return { window, asBrowserWindow: window as unknown as BrowserWindow, emitOnce };
}

/** A fresh module each time: it caches the koffi load for the life of the process. */
async function loadModule(koffiFactory: () => unknown) {
  vi.resetModules();
  vi.doMock('koffi', koffiFactory);
  return import('../../src/main/platform/show-minimized-inactive');
}

describe('showMinimizedInactive', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    setPlatform('win32');
  });

  afterEach(() => {
    setPlatform(originalPlatform);
    vi.doUnmock('koffi');
    vi.restoreAllMocks();
  });

  it('shows the window with SW_SHOWMINNOACTIVE and does not call minimize() when the native call works', async () => {
    const showWindow = vi.fn(() => true);
    const { showMinimizedInactive } = await loadModule(() => ({
      default: { load: () => ({ func: () => showWindow }) },
    }));
    const { window, asBrowserWindow } = fakeWindow();

    await showMinimizedInactive(asBrowserWindow);

    expect(showWindow).toHaveBeenCalledWith(0x1234n, SW_SHOWMINNOACTIVE);
    expect(window.minimize).not.toHaveBeenCalled();
  });

  it('shows the window through Electron on its first restore, so Chromium draws it', async () => {
    const { showMinimizedInactive } = await loadModule(() => ({
      default: { load: () => ({ func: () => () => true }) },
    }));
    const { window, asBrowserWindow, emitOnce } = fakeWindow();

    await showMinimizedInactive(asBrowserWindow);
    expect(window.showInactive).not.toHaveBeenCalled();

    emitOnce('restore');
    expect(window.showInactive).toHaveBeenCalledTimes(1);
  });

  it('leaves the restore alone when Electron minimized the window itself', async () => {
    setPlatform('linux');
    const { showMinimizedInactive } = await loadModule(() => ({ default: { load: vi.fn() } }));
    const { window, asBrowserWindow } = fakeWindow();

    await showMinimizedInactive(asBrowserWindow);

    expect(window.once).not.toHaveBeenCalled();
  });

  it('falls back to minimize() and resolves when koffi cannot load', async () => {
    const { showMinimizedInactive } = await loadModule(() => ({
      default: {
        load: () => {
          throw new Error('user32.dll not found');
        },
      },
    }));
    const { window, asBrowserWindow } = fakeWindow();

    await expect(showMinimizedInactive(asBrowserWindow)).resolves.toBeUndefined();

    expect(window.minimize).toHaveBeenCalledTimes(1);
  });

  it('falls back to minimize() and resolves when the native call throws', async () => {
    const { showMinimizedInactive } = await loadModule(() => ({
      default: {
        load: () => ({
          func: () => () => {
            throw new Error('ShowWindow failed');
          },
        }),
      },
    }));
    const { window, asBrowserWindow } = fakeWindow();

    await expect(showMinimizedInactive(asBrowserWindow)).resolves.toBeUndefined();

    expect(window.minimize).toHaveBeenCalledTimes(1);
  });

  it('touches nothing when the window was destroyed while koffi loaded', async () => {
    const showWindow = vi.fn(() => true);
    const { showMinimizedInactive } = await loadModule(() => ({
      default: { load: () => ({ func: () => showWindow }) },
    }));
    const { window, asBrowserWindow } = fakeWindow(true);

    await showMinimizedInactive(asBrowserWindow);

    expect(showWindow).not.toHaveBeenCalled();
    expect(window.minimize).not.toHaveBeenCalled();
  });

  it('minimizes through Electron off Windows, without loading koffi', async () => {
    setPlatform('linux');
    const koffiFactory = vi.fn(() => ({ default: { load: vi.fn() } }));
    const { showMinimizedInactive } = await loadModule(koffiFactory);
    const { window, asBrowserWindow } = fakeWindow();

    await showMinimizedInactive(asBrowserWindow);

    expect(window.minimize).toHaveBeenCalledTimes(1);
    expect(koffiFactory).not.toHaveBeenCalled();
  });

  it('reads the HWND from a 4-byte native handle too', async () => {
    const { windowHandleFrom } = await loadModule(() => ({ default: { load: vi.fn() } }));
    const narrow = Buffer.alloc(4);
    narrow.writeUInt32LE(0xabcd, 0);
    expect(windowHandleFrom(narrow)).toBe(0xabcdn);
  });
});
