/**
 * An agent's screenshot of a pane nobody can see. The measurement behind the hold
 * is in `src/main/browser/cdp/guest-capture-hold.ts`; no unit tier has a composited
 * guest, so these pin the shape it depends on: the hold covers both the guest and
 * the host, it overlaps the capture, it ends with it, and it stays off the one host
 * where it would leak.
 */
import { EventEmitter } from 'node:events';
import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('electron', () => ({
  webContents: { fromId: vi.fn() },
  BrowserWindow: { fromWebContents: vi.fn() },
}));

import { BrowserWindow, type WebContents } from 'electron';
import { holdGuestRendering } from '../../src/main/browser/cdp/guest-capture-hold';
import {
  captureScreenshot,
  MAX_CAPTURE_RESTARTS,
  PAGE_ANSWER_MIN_WAIT_MS,
  SCREENSHOT_TIMEOUT_MS,
  ScreenshotNotComposited,
} from '../../src/main/browser/cdp/cdp';

interface HostState {
  minimized?: boolean;
  visible?: boolean;
}

function hostWindow({ minimized = false, visible = true }: HostState = {}): void {
  vi.mocked(BrowserWindow.fromWebContents).mockReturnValue({
    isMinimized: () => minimized,
    isVisible: () => visible,
  } as never);
}

/**
 * A guest whose `capturePage` calls settle as the test decides. The host's calls
 * behave like the guest's unless `hostCapturePage` says otherwise. The question a
 * capture asks the page goes to `page.answer`, never to `sendCommand`, so a test's
 * count of `sendCommand` is a count of captures.
 */
function fakeGuest(
  capturePage: () => Promise<unknown>,
  sendCommand: () => Promise<unknown> = async () => ({ data: 'PNG' }),
  hostCapturePage: () => Promise<unknown> = capturePage,
  page: { answer?: () => Promise<unknown>; isLoading?: () => boolean } = {},
) {
  const answer = page.answer ?? (async () => ({ result: { value: 1 } }));
  const capturePageSpy = vi.fn(capturePage);
  const hostCapturePageSpy = vi.fn(hostCapturePage);
  // An emitter, so a test can commit a new document (`did-navigate`) mid-capture.
  const events = new EventEmitter();
  const guest = Object.assign(events, {
    hostWebContents: { isDestroyed: () => false, capturePage: hostCapturePageSpy },
    isDestroyed: () => false,
    capturePage: capturePageSpy,
    isLoadingMainFrame: page.isLoading ?? (() => false),
    debugger: { sendCommand: (method: string) => (method === 'Runtime.evaluate' ? answer() : sendCommand()) },
  }) as unknown as WebContents;
  return { guest, events, capturePageSpy, hostCapturePageSpy };
}

/** A call that never settles, as Chromium leaves a capture it will not answer. */
const NEVER = (): Promise<never> => new Promise<never>(() => undefined);

afterEach(() => {
  vi.useRealTimers();
  vi.mocked(BrowserWindow.fromWebContents).mockReset();
});

describe('holdGuestRendering', () => {
  it('keeps asking for as long as the capture runs, and stops when it ends', async () => {
    // One call before the capture is the version that failed: it passed a plain
    // capture and hung a clip, a full page and a jpeg on a minimized host, because
    // it had finished before they needed frames.
    vi.useFakeTimers();
    hostWindow({ minimized: true, visible: false });
    const { guest, capturePageSpy, hostCapturePageSpy } = fakeGuest(async () => ({}));

    const hold = holdGuestRendering(guest);
    expect(hold).toMatchObject({ outcome: 'armed', hostState: 'minimized' });
    await vi.advanceTimersByTimeAsync(100);
    expect(capturePageSpy.mock.calls.length).toBeGreaterThan(3);
    expect(hostCapturePageSpy.mock.calls.length).toBeGreaterThan(3);

    hold.end();
    const guestAtEnd = capturePageSpy.mock.calls.length;
    const hostAtEnd = hostCapturePageSpy.mock.calls.length;
    await vi.advanceTimersByTimeAsync(100);
    expect(capturePageSpy).toHaveBeenCalledTimes(guestAtEnd);
    expect(hostCapturePageSpy).toHaveBeenCalledTimes(hostAtEnd);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('asks for the guest to show and never for the system to stay awake', () => {
    vi.useFakeTimers();
    hostWindow();
    const { guest, capturePageSpy } = fakeGuest(async () => ({}));

    holdGuestRendering(guest).end();

    expect(capturePageSpy).toHaveBeenCalledWith(
      { x: 0, y: 0, width: 1, height: 1 },
      { stayHidden: false, stayAwake: false },
    );
  });

  it('holds the host without showing it, and never asks the system to stay awake', () => {
    // Guest alone hung every capture in the real app with the renderer hidden. A
    // host held with `stayHidden: false` worked, and flipped Kangentic's own
    // `visibilityState` four times inside one capture.
    vi.useFakeTimers();
    hostWindow();
    const { guest, hostCapturePageSpy } = fakeGuest(async () => ({}));

    holdGuestRendering(guest).end();

    expect(hostCapturePageSpy).toHaveBeenCalledWith(
      { x: 0, y: 0, width: 1, height: 1 },
      { stayHidden: true, stayAwake: false },
    );
  });

  it('runs behind a covered host, which still reports itself visible', () => {
    vi.useFakeTimers();
    hostWindow({ visible: true });
    const { guest, capturePageSpy } = fakeGuest(async () => ({}));
    const hold = holdGuestRendering(guest);
    hold.end();
    expect(capturePageSpy).toHaveBeenCalled();
    expect(hold).toMatchObject({ outcome: 'armed', hostState: 'visible' });
  });

  it('stays off a host hidden outright, where a call would never settle', () => {
    // Measured: every `capturePage` hung here, and each keeps its capturer count
    // until the window shows again. Only the quit path and macOS Cmd+H reach it.
    vi.useFakeTimers();
    hostWindow({ visible: false, minimized: false });
    const { guest, capturePageSpy, hostCapturePageSpy } = fakeGuest(async () => ({}));

    const hold = holdGuestRendering(guest);
    hold.end();

    expect(hold).toMatchObject({ outcome: 'skipped_hidden', hostState: 'hidden' });
    expect(capturePageSpy).not.toHaveBeenCalled();
    expect(hostCapturePageSpy).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('holds nothing when the host has no window to read, since that reads as hidden', () => {
    vi.useFakeTimers();
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(null as never);
    const { guest, capturePageSpy, hostCapturePageSpy } = fakeGuest(async () => ({}));

    const hold = holdGuestRendering(guest);
    hold.end();

    expect(hold).toMatchObject({ outcome: 'skipped_hidden', hostState: 'none' });
    expect(capturePageSpy).not.toHaveBeenCalled();
    expect(hostCapturePageSpy).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops stacking calls that are not settling', async () => {
    // A host hidden mid-capture would otherwise add a call every interval until
    // the capture's own 5s bound, each holding a count nothing can release.
    vi.useFakeTimers();
    hostWindow();
    const { guest, capturePageSpy, hostCapturePageSpy } = fakeGuest(() => new Promise(() => undefined));

    const hold = holdGuestRendering(guest);
    await vi.advanceTimersByTimeAsync(1000);
    hold.end();

    expect(capturePageSpy).toHaveBeenCalledTimes(2);
    expect(hostCapturePageSpy).toHaveBeenCalledTimes(2);
  });

  it('swallows a call that rejects, since the capture reports its own result', async () => {
    vi.useFakeTimers();
    hostWindow();
    const { guest, capturePageSpy } = fakeGuest(() => Promise.reject(new Error('no surface')));

    const hold = holdGuestRendering(guest);
    await vi.advanceTimersByTimeAsync(40);
    hold.end();

    expect(capturePageSpy.mock.calls.length).toBeGreaterThan(1);
  });

  it.each([
    { label: 'a lane that was never shown', state: { visible: false, minimized: false } },
    { label: 'Kangentic itself, on screen', state: { visible: true, minimized: false } },
  ])('passes straight through for a surface with no host: $label', ({ state }) => {
    hostWindow(state);
    const capturePage = vi.fn();
    const hold = holdGuestRendering({ capturePage, isDestroyed: () => false } as unknown as WebContents);
    hold.end();
    expect(capturePage).not.toHaveBeenCalled();
    expect(hold).toMatchObject({ outcome: 'no_host', hostState: 'none' });
  });

  it('holds a minimized window on its own page, the background preview the dev bridge drives', async () => {
    // Measured: a CDP capture of a minimized window timed out with no hold and
    // returned in 33 ms with this one (#1302). It must not show the page.
    vi.useFakeTimers();
    hostWindow({ minimized: true, visible: false });
    const capturePage = vi.fn(async () => ({}));
    const hold = holdGuestRendering({ capturePage, isDestroyed: () => false } as unknown as WebContents);
    await vi.advanceTimersByTimeAsync(100);
    hold.end();

    expect(hold).toMatchObject({ outcome: 'armed', hostState: 'minimized' });
    expect(capturePage.mock.calls.length).toBeGreaterThan(3);
    expect(capturePage).toHaveBeenCalledWith({ x: 0, y: 0, width: 1, height: 1 }, { stayHidden: true, stayAwake: false });
    expect(hold.settlement()).toEqual({ host: 'settled', guest: 'none' });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('captureScreenshot holds the guest for the capture', () => {
  it('starts before the capture and ends with it', async () => {
    vi.useFakeTimers();
    hostWindow({ minimized: true, visible: false });
    const order: string[] = [];
    const { guest, capturePageSpy } = fakeGuest(
      async () => { order.push('hold'); },
      async () => { order.push('capture'); return { data: 'PNG' }; },
    );

    await expect(captureScreenshot(guest)).resolves.toBe('PNG');

    expect(order[0]).toBe('hold');
    expect(order).toContain('capture');
    const atEnd = capturePageSpy.mock.calls.length;
    await vi.advanceTimersByTimeAsync(100);
    expect(capturePageSpy).toHaveBeenCalledTimes(atEnd);
  });

  it('ends the hold when the debugger throws synchronously', async () => {
    vi.useFakeTimers();
    hostWindow();
    const { guest, capturePageSpy } = fakeGuest(async () => ({}), () => { throw new Error('debugger detached'); });

    await expect(captureScreenshot(guest)).rejects.toThrow('debugger detached');

    const atEnd = capturePageSpy.mock.calls.length;
    await vi.advanceTimersByTimeAsync(100);
    expect(capturePageSpy).toHaveBeenCalledTimes(atEnd);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ends the hold when the capture times out', async () => {
    vi.useFakeTimers();
    hostWindow();
    const { guest, capturePageSpy } = fakeGuest(async () => ({}), () => new Promise(() => undefined));

    const pending = captureScreenshot(guest);
    // The error carries what the hold did, for the driver's report (DESKTOP-46).
    const assertion = expect(pending).rejects.toMatchObject({
      name: 'ScreenshotNotComposited',
      message: expect.stringMatching(/drew no frame/),
      hold: 'armed',
      hostState: 'visible',
      hostHold: 'settled',
      guestHold: 'settled',
      documentCommits: 'none',
    });
    await vi.advanceTimersByTimeAsync(SCREENSHOT_TIMEOUT_MS);
    await assertion;

    const atEnd = capturePageSpy.mock.calls.length;
    await vi.advanceTimersByTimeAsync(100);
    expect(capturePageSpy).toHaveBeenCalledTimes(atEnd);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('a new document committing mid-capture restarts the capture (DESKTOP-46, 0.71.0 and 0.72.0)', () => {
  // Measured on Electron 45.6.1: a `Page.captureScreenshot` in flight when the
  // page commits a new document never answers, on a lane and on a pane, and the
  // same command sent at the commit answers in under 200 ms. Both Windows lane
  // events of 0.71.0 and 0.72.0 started their capture as the page loaded again.
  it('sends the capture again at the commit and answers with it', async () => {
    vi.useFakeTimers();
    hostWindow();
    const sendCommand = vi.fn<() => Promise<unknown>>()
      .mockImplementationOnce(NEVER)
      .mockImplementation(async () => ({ data: 'AFTER_COMMIT' }));
    const { guest, events } = fakeGuest(async () => ({}), sendCommand);

    const pending = captureScreenshot(guest);
    await vi.advanceTimersByTimeAsync(7);
    events.emit('did-navigate');

    await expect(pending).resolves.toBe('AFTER_COMMIT');
    expect(sendCommand).toHaveBeenCalledTimes(2);
    expect(events.listenerCount('did-navigate')).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ignores the replaced attempt failing once its document is gone', async () => {
    vi.useFakeTimers();
    hostWindow();
    let failReplaced: (error: Error) => void = () => undefined;
    const sendCommand = vi.fn<() => Promise<unknown>>()
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { failReplaced = reject; }))
      .mockImplementation(async () => ({ data: 'AFTER_COMMIT' }));
    const { guest, events } = fakeGuest(async () => ({}), sendCommand);

    const pending = captureScreenshot(guest);
    events.emit('did-navigate');
    failReplaced(new Error('target closed'));

    await expect(pending).resolves.toBe('AFTER_COMMIT');
  });

  it('stops restarting past the cap and ends at the bound with nothing left running', async () => {
    vi.useFakeTimers();
    hostWindow();
    const sendCommand = vi.fn(NEVER);
    const { guest, events, capturePageSpy } = fakeGuest(async () => ({}), sendCommand);

    const pending = captureScreenshot(guest);
    const settledError = pending.catch((error: unknown) => error);
    for (let commit = 0; commit < MAX_CAPTURE_RESTARTS + 3; commit += 1) {
      await vi.advanceTimersByTimeAsync(100);
      events.emit('did-navigate');
    }
    await vi.advanceTimersByTimeAsync(SCREENSHOT_TIMEOUT_MS);

    await expect(settledError).resolves.toMatchObject({
      name: 'ScreenshotNotComposited',
      documentCommits: 'over_cap',
      message: expect.stringMatching(/kept loading new documents/),
    });
    expect(sendCommand).toHaveBeenCalledTimes(1 + MAX_CAPTURE_RESTARTS);
    expect(events.listenerCount('did-navigate')).toBe(0);
    const atEnd = capturePageSpy.mock.calls.length;
    await vi.advanceTimersByTimeAsync(100);
    expect(capturePageSpy).toHaveBeenCalledTimes(atEnd);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('says restarted when a commit was restarted and the capture still got no frame', async () => {
    vi.useFakeTimers();
    hostWindow();
    const { guest, events } = fakeGuest(async () => ({}), NEVER);

    const settledError = captureScreenshot(guest).catch((error: unknown) => error);
    events.emit('did-navigate');
    await vi.advanceTimersByTimeAsync(SCREENSHOT_TIMEOUT_MS);

    await expect(settledError).resolves.toMatchObject({ documentCommits: 'restarted' });
  });

  it('ends the capture with the newest attempt\'s rejection, well before the bound', async () => {
    vi.useFakeTimers();
    hostWindow();
    const detached = new Error('detached');
    const sendCommand = vi.fn<() => Promise<unknown>>().mockImplementation(() => Promise.reject(detached));
    const { guest, events } = fakeGuest(async () => ({}), sendCommand);

    const settledError = captureScreenshot(guest).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(5);

    await expect(settledError).resolves.toBe(detached);
    expect(events.listenerCount('did-navigate')).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ends the capture with the restarted attempt\'s rejection while the replaced one is still pending', async () => {
    vi.useFakeTimers();
    hostWindow();
    const secondFailure = new Error('second attempt failed');
    const sendCommand = vi.fn<() => Promise<unknown>>()
      .mockImplementationOnce(NEVER)
      .mockImplementation(() => Promise.reject(secondFailure));
    const { guest, events } = fakeGuest(async () => ({}), sendCommand);

    const settledError = captureScreenshot(guest).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(5);
    events.emit('did-navigate');
    await vi.advanceTimersByTimeAsync(5);

    await expect(settledError).resolves.toBe(secondFailure);
    expect(sendCommand).toHaveBeenCalledTimes(2);
    expect(events.listenerCount('did-navigate')).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects the capture, and throws nothing out of the commit, when the restarted send throws at once', async () => {
    vi.useFakeTimers();
    hostWindow();
    const targetGone = new Error('target gone');
    const sendCommand = vi.fn<() => Promise<unknown>>()
      .mockImplementationOnce(NEVER)
      .mockImplementation(() => { throw targetGone; });
    const { guest, events } = fakeGuest(async () => ({}), sendCommand);

    const settledError = captureScreenshot(guest).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(5);
    // A commit runs `send()` inside an event listener, where a throw would escape the emitter.
    expect(() => events.emit('did-navigate')).not.toThrow();

    await expect(settledError).resolves.toBe(targetGone);
    expect(events.listenerCount('did-navigate')).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { label: 'exactly the cap', commits: MAX_CAPTURE_RESTARTS, expected: 'restarted' },
    { label: 'one past the cap', commits: MAX_CAPTURE_RESTARTS + 1, expected: 'over_cap' },
  ] as const)('sends at most 1 + cap times and reports $expected after $label of commits', async ({ commits, expected }) => {
    vi.useFakeTimers();
    hostWindow();
    const sendCommand = vi.fn(NEVER);
    const { guest, events } = fakeGuest(async () => ({}), sendCommand);

    const settledError = captureScreenshot(guest).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(5);
    for (let commit = 0; commit < commits; commit += 1) events.emit('did-navigate');
    await vi.advanceTimersByTimeAsync(SCREENSHOT_TIMEOUT_MS);

    await expect(settledError).resolves.toMatchObject({ name: 'ScreenshotNotComposited', documentCommits: expected });
    expect(sendCommand).toHaveBeenCalledTimes(1 + MAX_CAPTURE_RESTARTS);
  });

  it('tells a lane nothing about a window, since it has none to show', async () => {
    vi.useFakeTimers();
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(null);
    const { guest } = fakeGuest(async () => ({}), NEVER);
    // A lane has no host webContents: the hold passes through and reads `none`.
    Object.assign(guest, { hostWebContents: undefined });

    const settledError = captureScreenshot(guest).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(SCREENSHOT_TIMEOUT_MS);

    const error = await settledError;
    expect(error).toMatchObject({ hold: 'no_host', hostState: 'none', documentCommits: 'none' });
    expect((error as Error).message).toMatch(/drew no frame/);
    expect((error as Error).message).not.toMatch(/Kangentic is showing again/);
  });
});

describe('a timeout after a document committed blames the loading page first', () => {
  it.each([
    { label: 'a minimized host', hold: 'armed', hostState: 'minimized', cpuSpeedLimit: 'unknown' },
    { label: 'a visible host under a CPU limit below half', hold: 'armed', hostState: 'visible', cpuSpeedLimit: '<50' },
    { label: 'a lane under a CPU limit below half', hold: 'no_host', hostState: 'none', cpuSpeedLimit: '<50' },
  ] as const)('keeps the navigation message over the window and CPU ones for $label', ({ hold, hostState, cpuSpeedLimit }) => {
    const error = new ScreenshotNotComposited({
      hold,
      hostState,
      hostHold: 'none',
      guestHold: 'none',
      cpuSpeedLimit,
      documentCommits: 'restarted',
      pageLoading: 'no',
      pageAnswered: 'yes',
    });

    expect(error.message).toMatch(/kept loading new documents/);
    expect(error.message).toMatch(/Retry once the page has finished navigating/);
    expect(error.message).not.toMatch(/not being composited|limiting the processor/);
  });
});

describe('a timeout under a CPU limit below half names the processor only where the limit is the cause', () => {
  it.each([
    { label: 'a lane', hold: 'no_host', hostState: 'none', expected: /limiting the processor to under half its speed/ },
    { label: 'a host whose window cannot be read', hold: 'skipped_hidden', hostState: 'none', expected: /drew no frame within \d+s\. / },
  ] as const)('answers for $label', ({ hold, hostState, expected }) => {
    const error = new ScreenshotNotComposited({
      hold,
      hostState,
      hostHold: 'none',
      guestHold: 'none',
      cpuSpeedLimit: '<50',
      documentCommits: 'none',
      pageLoading: 'no',
      pageAnswered: 'yes',
    });

    expect(error.message).toMatch(expected);
    expect(error.message).not.toMatch(/Kangentic is showing again/);
  });
});

describe('a capture that timed out says what the page was doing (DESKTOP-8A)', () => {
  const ANSWERS = async (): Promise<unknown> => ({ result: { value: 1 } });
  const TORN_DOWN = (): never => { throw new Error('Object has been destroyed'); };

  /** Answers the question a capture starts with, and nothing after it. */
  function answersOnlyAtTheStart(): () => Promise<unknown> {
    return vi.fn<() => Promise<unknown>>().mockImplementationOnce(ANSWERS).mockImplementation(NEVER);
  }

  it.each([
    { label: 'an idle page', page: {}, pageLoading: 'no', pageAnswered: 'yes' },
    { label: 'a page still loading', page: { isLoading: () => true }, pageLoading: 'yes', pageAnswered: 'yes' },
    { label: 'a page that never answers', page: { answer: NEVER }, pageLoading: 'no', pageAnswered: 'no' },
    // Measured: the reads before a capture hang on a blocked page, so a capture
    // starts on one that has just answered. The question halfway catches the rest.
    { label: 'a page that stops answering during the wait', page: { answer: answersOnlyAtTheStart() }, pageLoading: 'no', pageAnswered: 'no' },
    { label: 'a question that fails', page: { answer: () => Promise.reject(new Error('target closed')) }, pageLoading: 'no', pageAnswered: 'unknown' },
    { label: 'a guest torn down', page: { answer: TORN_DOWN, isLoading: TORN_DOWN }, pageLoading: 'unknown', pageAnswered: 'unknown' },
  ])('reads $label, at the bound and with nothing left running', async ({ page, pageLoading, pageAnswered }) => {
    vi.useFakeTimers();
    hostWindow();
    const { guest, events } = fakeGuest(async () => ({}), NEVER, undefined, page);

    let settled = false;
    const settledError = captureScreenshot(guest).catch((error: unknown) => {
      settled = true;
      return error;
    });
    await vi.advanceTimersByTimeAsync(SCREENSHOT_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    await expect(settledError).resolves.toMatchObject({ name: 'ScreenshotNotComposited', pageLoading, pageAnswered });
    expect(events.listenerCount('did-navigate')).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { label: 'too new to say', beforeBoundMs: PAGE_ANSWER_MIN_WAIT_MS - 1, expected: 'unknown' },
    { label: 'old enough to count', beforeBoundMs: PAGE_ANSWER_MIN_WAIT_MS, expected: 'no' },
  ])('asks a document that commits mid-wait again, and its silence is $label', async ({ beforeBoundMs, expected }) => {
    vi.useFakeTimers();
    hostWindow();
    // The document it replaced answered both times; the new one never does.
    let committed = false;
    const answer = (): Promise<unknown> => (committed ? NEVER() : ANSWERS());
    const { guest, events } = fakeGuest(async () => ({}), NEVER, undefined, { answer });

    const settledError = captureScreenshot(guest).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(SCREENSHOT_TIMEOUT_MS - beforeBoundMs);
    committed = true;
    events.emit('did-navigate');
    await vi.advanceTimersByTimeAsync(beforeBoundMs);

    await expect(settledError).resolves.toMatchObject({ documentCommits: 'restarted', pageAnswered: expected });
  });

  const IDLE = { hold: 'armed', hostState: 'visible', hostHold: 'none', guestHold: 'none', cpuSpeedLimit: 'unknown', documentCommits: 'none', pageLoading: 'no', pageAnswered: 'yes' } as const;

  it.each([
    { label: 'not answering over loading', fields: { pageAnswered: 'no', pageLoading: 'yes' }, expected: /did not answer/ },
    { label: 'loading over document commits', fields: { pageLoading: 'yes', documentCommits: 'restarted' }, expected: /still loading/ },
    { label: 'loading over the CPU limit', fields: { pageLoading: 'yes', cpuSpeedLimit: '<50' }, expected: /still loading/ },
    { label: 'loading over a minimized window', fields: { pageLoading: 'yes', hostState: 'minimized' }, expected: /still loading/ },
    { label: 'loading when the question about an answer had no result', fields: { pageLoading: 'yes', pageAnswered: 'unknown' }, expected: /still loading/ },
  ] as const)('names $label, and points at the wait tool', ({ fields, expected }) => {
    const { message } = new ScreenshotNotComposited({ ...IDLE, ...fields });

    expect(message).toMatch(expected);
    expect(message).toMatch(/kangentic_browser_wait/);
    expect(message).not.toMatch(/Kangentic is showing again/);
  });

  it.each([
    { label: 'a page that does not answer', fields: { pageAnswered: 'no' } },
    { label: 'a page still loading', fields: { pageLoading: 'yes' } },
  ] as const)('keeps the window message for $label behind a host hidden outright, where waiting cannot help', ({ fields }) => {
    const { message } = new ScreenshotNotComposited({ ...IDLE, hold: 'skipped_hidden', hostState: 'hidden', ...fields });

    expect(message).toMatch(/Kangentic is showing again/);
    expect(message).not.toMatch(/kangentic_browser_wait/);
  });

  it('does not tell the agent a tool that reads the page still works when the page does not answer', () => {
    const { message } = new ScreenshotNotComposited({ ...IDLE, pageAnswered: 'no' });

    expect(message).not.toMatch(/still work/);
  });
});

describe('a capture that timed out says whether the hold was answered (DESKTOP-46)', () => {
  // The second DESKTOP-46 event armed the hold on a visible host and still got no
  // frame. These tell "the host compositor stopped" (the hold's own calls never
  // returned) from "the hold was answered and CDP's capture still hung".
  const ANSWERED = async (): Promise<unknown> => ({});

  /** `hostState: null` is a host with no window to read. */
  async function timeOut(
    guestCapturePage: () => Promise<unknown>,
    hostCapturePage: () => Promise<unknown>,
    hostState: HostState | null = {},
  ) {
    vi.useFakeTimers();
    if (hostState) hostWindow(hostState);
    else vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(null);
    const { guest } = fakeGuest(guestCapturePage, NEVER, hostCapturePage);
    const pending = captureScreenshot(guest);
    const settledError = pending.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(SCREENSHOT_TIMEOUT_MS);
    return settledError;
  }

  it.each([
    { label: 'neither side answered', guest: NEVER, host: NEVER, guestHold: 'none', hostHold: 'none' },
    { label: 'both sides answered', guest: ANSWERED, host: ANSWERED, guestHold: 'settled', hostHold: 'settled' },
    { label: 'only the guest answered', guest: ANSWERED, host: NEVER, guestHold: 'settled', hostHold: 'none' },
    { label: 'only the host answered', guest: NEVER, host: ANSWERED, guestHold: 'none', hostHold: 'settled' },
  ] as const)('reports $label', async ({ guest, host, guestHold, hostHold }) => {
    await expect(timeOut(guest, host)).resolves.toMatchObject({
      name: 'ScreenshotNotComposited',
      hold: 'armed',
      hostHold,
      guestHold,
    });
  });

  it('counts a hold call that rejected as answered, since the compositor returned', async () => {
    const rejected = (): Promise<unknown> => Promise.reject(new Error('no surface'));
    await expect(timeOut(rejected, rejected)).resolves.toMatchObject({ hostHold: 'settled', guestHold: 'settled' });
  });

  it('carries the settlement on a minimized host too, the other armed case', async () => {
    await expect(timeOut(ANSWERED, NEVER, { minimized: true })).resolves.toMatchObject({
      hold: 'armed',
      hostState: 'minimized',
      hostHold: 'none',
      guestHold: 'settled',
    });
  });

  it.each([
    { label: 'a host window hidden outright', hostState: { visible: false }, expectedHostState: 'hidden' },
    { label: 'a host with no window', hostState: null, expectedHostState: 'none' },
  ] as const)('reports none on both sides for a hold that never armed: $label', async ({ hostState, expectedHostState }) => {
    // Both hold calls would answer, so `none` can only come from the hold never arming.
    await expect(timeOut(ANSWERED, ANSWERED, hostState)).resolves.toMatchObject({
      hold: 'skipped_hidden',
      hostState: expectedHostState,
      hostHold: 'none',
      guestHold: 'none',
    });
  });
});
