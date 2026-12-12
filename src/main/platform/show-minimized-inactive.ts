import type { BrowserWindow } from 'electron';

/**
 * Put a window that was never shown on the taskbar minimized, WITHOUT
 * activating it. A background dev preview opens this way so it never takes the
 * user's foreground (#1302). Only dev builds call it.
 *
 * Electron has no call for this. `minimize()` on a hidden window shows it with
 * Win32 `SW_SHOWMINIMIZED`, which activates it: in a probe of five launches from
 * a process whose ancestor held the foreground, every one took the foreground
 * for a moment (an `EVENT_SYSTEM_FOREGROUND` hook saw each). Windows lets a
 * descendant of the foreground app do that, so a preview an agent launches
 * while the user is in Kangentic itself is exactly that case. `ShowWindow` with
 * `SW_SHOWMINNOACTIVE` shows it minimized and documented as not activated, and
 * five launches saw no switch. CDP input, and screenshots under the capture hold,
 * worked on the window either way.
 *
 * macOS and Linux have no such state and are unmeasured. There, and if the
 * native call cannot load, this falls back to `minimize()`.
 *
 * The raw call skips Electron's own show, and a preview shown that way could
 * stay a blank window after the user restored it: in front, focused, its page
 * reporting `visible`, yet no composited frame in 5 s and `requestAnimationFrame`
 * held at one a second. An in-app restart that showed the same window through
 * Electron drew at once. So the first restore runs Electron's `showInactive()`,
 * which turns Chromium's drawing on. The user's own restore already brought the
 * window forward, so it takes nothing from them, and no agent path restores a
 * background preview (`src/main/background-preview.ts`).
 */
const SW_SHOWMINNOACTIVE = 7;

type ShowWindowFunction = (windowHandle: bigint, command: number) => boolean;

let showWindowPromise: Promise<ShowWindowFunction | null> | null = null;

async function loadShowWindow(): Promise<ShowWindowFunction | null> {
  try {
    // A CommonJS package imported dynamically from the CJS bundle arrives with
    // its exports under `default`; vitest hands them over directly.
    const imported = await import('koffi');
    const koffi: Pick<typeof import('koffi'), 'load'> = imported.default ?? imported;
    const user32 = koffi.load('user32.dll');
    return user32.func('bool __stdcall ShowWindow(intptr_t hWnd, int nCmdShow)') as ShowWindowFunction;
  } catch (error) { // report-ok: dev-only path; the caller falls back to minimize(), which still opens the preview minimized
    console.warn('[background-preview] ShowWindow could not load; minimizing through Electron instead:', error);
    return null;
  }
}

/** The HWND inside Electron's native handle buffer. */
export function windowHandleFrom(handle: Buffer): bigint {
  return handle.length >= 8 ? handle.readBigUInt64LE(0) : BigInt(handle.readUInt32LE(0));
}

export async function showMinimizedInactive(window: BrowserWindow): Promise<void> {
  if (process.platform === 'win32') {
    showWindowPromise ??= loadShowWindow();
    const showWindow = await showWindowPromise;
    if (window.isDestroyed()) return;
    if (showWindow) {
      try {
        showWindow(windowHandleFrom(window.getNativeWindowHandle()), SW_SHOWMINNOACTIVE);
        window.once('restore', () => {
          if (!window.isDestroyed()) window.showInactive();
        });
        return;
      } catch (error) { // report-ok: dev-only path; minimize() below still opens the preview minimized
        console.warn('[background-preview] ShowWindow failed; minimizing through Electron instead:', error);
      }
    }
  }
  if (!window.isDestroyed()) window.minimize();
}
