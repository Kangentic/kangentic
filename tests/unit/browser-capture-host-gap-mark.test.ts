/**
 * Unit tests for the host-gap mark `captureScreenshot` puts on its timeout error.
 *
 * The driver asks the pty host's watchdog whether the OS left it unrun INSIDE the
 * capture's window. That only works when the mark is taken as the capture starts
 * and carried on the error. A mark taken when the timeout fires (or by the
 * constructor's default) would cover an empty window and always read "no gap".
 *
 * Drives the REAL cdp.ts through a fake debugger whose Page.captureScreenshot never
 * resolves, with a fake gap source whose line count moves while the capture waits.
 *
 * Tier: Unit (vitest, fake timers; the debugger is a stub, no Electron).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { WebContents } from 'electron';
import { captureScreenshot, ScreenshotNotComposited, SCREENSHOT_TIMEOUT_MS } from '../../src/main/browser/cdp/cdp';
import { setHostSchedulingGapSource } from '../../src/main/pty/host/host-scheduling-gap';

// The capture hold asks whether a hostless page's window is minimized. This one has no window.
vi.mock('electron', () => ({ BrowserWindow: { fromWebContents: () => null } }));

function neverCompositedGuest(): WebContents {
  return {
    id: 7,
    isDestroyed: () => false,
    capturePage: async () => ({}),
    on: () => undefined,
    off: () => undefined,
    debugger: {
      sendCommand: (method: string) => (
        method === 'Page.captureScreenshot' ? new Promise(() => undefined) : Promise.resolve({})
      ),
    },
  } as unknown as WebContents;
}

/** The host's not-scheduled count the fake source reports right now. */
let hostLinesSeen: number;
let markCalls: number;

/** Starts a capture with the host at `seenAtStart` lines, moves the host to `seenAtTimeout` before the bound fires, and returns the rejection. */
async function captureUntilTimeout(seenAtStart: number, seenAtTimeout: number): Promise<unknown> {
  hostLinesSeen = seenAtStart;
  const pending = captureScreenshot(neverCompositedGuest());
  const outcome = pending.then(
    () => null,
    (error: unknown) => error,
  );
  await vi.advanceTimersByTimeAsync(SCREENSHOT_TIMEOUT_MS - 1);
  hostLinesSeen = seenAtTimeout;
  await vi.advanceTimersByTimeAsync(1);
  return outcome;
}

describe('captureScreenshot host gap mark', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    markCalls = 0;
    setHostSchedulingGapSource({
      mark: () => {
        markCalls += 1;
        return { tail: {}, seen: hostLinesSeen };
      },
      since: () => 'no',
    });
  });

  afterEach(() => {
    setHostSchedulingGapSource(null);
    vi.useRealTimers();
  });

  it('carries the mark taken as the capture started, not one taken at the timeout', async () => {
    // The host writes lines while the capture waits. A mark taken when the
    // timeout fires would read 9 and cover an empty window.
    const error = await captureUntilTimeout(3, 9);

    expect(error).toBeInstanceOf(ScreenshotNotComposited);
    expect(markCalls).toBe(1);
    expect((error as ScreenshotNotComposited).hostGapMark.seen).toBe(3);
  });

  it('keeps hostGapMark out of enumeration, so it never becomes a tag, yet stays readable', async () => {
    const error = (await captureUntilTimeout(3, 3)) as ScreenshotNotComposited;

    expect(Object.keys(error)).not.toContain('hostGapMark');
    expect(JSON.stringify(error)).not.toContain('hostGapMark');
    expect(error.hostGapMark.seen).toBe(3);
  });
});
