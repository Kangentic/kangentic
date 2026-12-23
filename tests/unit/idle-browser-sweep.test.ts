/**
 * The idle browser sweep (#1518, Settings > Performance > Idle browsers).
 *
 * What a user loses if this goes: a page on their screen, or one an agent is
 * working in, closes under them, or pages out of sight hold their memory all
 * day. The registry is real; Electron and the close itself are seams, and what
 * a close does is pinned in browser-pane-opener.test.ts.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('electron', () => ({
  webContents: {
    fromId: (id: number) => ({ id, isDestroyed: () => false, getURL: () => 'http://localhost:4200/' }),
  },
}));
vi.mock('../../src/main/browser/cdp/cdp', () => ({
  isDebuggerAttached: () => false,
  detachDebugger: vi.fn(),
}));

const { closeIdleBrowser, guestDriveDepth, isAgentDriving } = vi.hoisted(() => ({
  closeIdleBrowser: vi.fn((_entry: { sessionId: string; projectId: string | null }) => true),
  guestDriveDepth: vi.fn((_webContentsId: number) => 0),
  isAgentDriving: vi.fn((_webContentsId: number) => false),
}));
vi.mock('../../src/main/browser/browser-pane-opener', () => ({ closeIdleBrowser }));
vi.mock('../../src/main/browser/guest-drive-queue', () => ({ guestDriveDepth }));
vi.mock('../../src/main/browser/agent-input-signal', () => ({ isAgentDriving }));
const { report } = vi.hoisted(() => ({ report: vi.fn() }));
vi.mock('../../src/main/analytics/handled-report', () => ({
  createChokepointReporter: () => ({ report }),
}));

import { browserPaneRegistry } from '../../src/main/browser/browser-pane-registry';
import type { BrowserPaneVisibility } from '../../src/main/browser/browser-pane-registry';
import {
  IDLE_BROWSER_LIMIT_MS,
  startIdleBrowserSweepOnce,
  stopIdleBrowserSweep,
  sweepIdleBrowsers,
} from '../../src/main/browser/idle-browser-sweep';

const MINUTE_MS = 60_000;

function register(webContentsId: number, visibility: BrowserPaneVisibility, projectId = 'proj-1'): string {
  return browserPaneRegistry.register({
    ownerSessionId: `session-${webContentsId}`,
    taskId: `task-${webContentsId}`,
    projectId,
    webContentsId,
    url: 'http://localhost:4200/',
    kind: visibility === 'offscreen' ? 'lane' : 'pane',
    visibility,
  }).sessionId;
}

/** The handles the sweep asked to close, in order. */
const closedHandles = () => closeIdleBrowser.mock.calls.map(([entry]) => entry.sessionId);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-22T09:00:00.000Z'));
  vi.clearAllMocks();
  closeIdleBrowser.mockReturnValue(true);
  guestDriveDepth.mockReturnValue(0);
  isAgentDriving.mockReturnValue(false);
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  stopIdleBrowserSweep();
  browserPaneRegistry.detachAll();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('sweepIdleBrowsers', () => {
  it('closes a hidden, a parked and an offscreen page at 30 minutes, and none before', () => {
    const handles = [register(1, 'hidden'), register(2, 'parked'), register(3, 'offscreen')];

    vi.advanceTimersByTime(IDLE_BROWSER_LIMIT_MS - 1);
    expect(sweepIdleBrowsers()).toBe(0);

    vi.advanceTimersByTime(1);
    expect(sweepIdleBrowsers()).toBe(3);
    expect(closedHandles()).toEqual(handles);
  });

  it('never closes a page on screen, however long it sits', () => {
    register(1, 'showing');
    vi.advanceTimersByTime(10 * IDLE_BROWSER_LIMIT_MS);
    expect(sweepIdleBrowsers()).toBe(0);
  });

  it("closes a hidden page of a project that is not open, handing on that page's own project", () => {
    register(1, 'hidden', 'proj-other');
    vi.advanceTimersByTime(IDLE_BROWSER_LIMIT_MS);
    sweepIdleBrowsers();
    expect(closeIdleBrowser).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'proj-other' }));
  });

  it('counts from when the page left the screen, not from when it opened', () => {
    register(1, 'showing');
    vi.advanceTimersByTime(3 * IDLE_BROWSER_LIMIT_MS);
    browserPaneRegistry.setVisibility(1, 'hidden');

    vi.advanceTimersByTime(IDLE_BROWSER_LIMIT_MS - 1);
    expect(sweepIdleBrowsers()).toBe(0);
    vi.advanceTimersByTime(1);
    expect(sweepIdleBrowsers()).toBe(1);
  });

  it('does not start over when a hidden page only moves to another hidden state', () => {
    register(1, 'hidden');
    vi.advanceTimersByTime(IDLE_BROWSER_LIMIT_MS - MINUTE_MS);
    browserPaneRegistry.setVisibility(1, 'parked');
    vi.advanceTimersByTime(MINUTE_MS);
    expect(sweepIdleBrowsers()).toBe(1);
  });

  it('starts over when an agent uses the page', () => {
    const handle = register(1, 'hidden');
    vi.advanceTimersByTime(IDLE_BROWSER_LIMIT_MS - MINUTE_MS);
    browserPaneRegistry.touch(handle);
    vi.advanceTimersByTime(MINUTE_MS);
    expect(sweepIdleBrowsers()).toBe(0);
  });

  it('leaves a page with a call running or waiting on it', () => {
    register(1, 'hidden');
    register(2, 'offscreen');
    vi.advanceTimersByTime(IDLE_BROWSER_LIMIT_MS);
    guestDriveDepth.mockImplementation((webContentsId) => (webContentsId === 1 ? 1 : 0));
    isAgentDriving.mockImplementation((webContentsId) => webContentsId === 2);
    expect(sweepIdleBrowsers()).toBe(0);
  });

  it('goes on to the next page when one close throws', () => {
    register(1, 'hidden');
    register(2, 'hidden');
    vi.advanceTimersByTime(IDLE_BROWSER_LIMIT_MS);
    const failure = new Error('window destroy failed');
    closeIdleBrowser.mockImplementationOnce(() => { throw failure; });
    expect(sweepIdleBrowsers()).toBe(1);
    // A warning: the user saw nothing fail, and the next pass tries again.
    expect(report.mock.calls).toEqual([[failure, { tags: { stage: 'close', surface: 'pane' }, level: 'warning' }]]);
  });
});

describe('startIdleBrowserSweepOnce', () => {
  it('reads the switch on every pass, runs one timer however often it starts, and stops', () => {
    let enabled = false;
    const isEnabled = vi.fn(() => enabled);
    register(1, 'hidden');
    startIdleBrowserSweepOnce({ isEnabled });
    startIdleBrowserSweepOnce({ isEnabled });

    vi.advanceTimersByTime(IDLE_BROWSER_LIMIT_MS);
    expect(isEnabled).toHaveBeenCalledTimes(30);
    expect(closeIdleBrowser, 'off: nothing closes for being idle').not.toHaveBeenCalled();

    enabled = true;
    vi.advanceTimersByTime(MINUTE_MS);
    expect(closeIdleBrowser).toHaveBeenCalledTimes(1);

    stopIdleBrowserSweep();
    vi.advanceTimersByTime(IDLE_BROWSER_LIMIT_MS);
    expect(closeIdleBrowser).toHaveBeenCalledTimes(1);
  });

  it('reports a pass whose switch cannot be read, and runs the next one', () => {
    const failure = new Error('config read failed');
    const isEnabled = vi.fn(() => true);
    register(1, 'hidden');
    vi.advanceTimersByTime(IDLE_BROWSER_LIMIT_MS);
    startIdleBrowserSweepOnce({ isEnabled });
    isEnabled.mockImplementationOnce(() => { throw failure; });

    vi.advanceTimersByTime(MINUTE_MS);
    expect(closeIdleBrowser).not.toHaveBeenCalled();
    expect(report.mock.calls).toEqual([[failure, { tags: { stage: 'pass' }, level: 'warning' }]]);

    vi.advanceTimersByTime(MINUTE_MS);
    expect(closeIdleBrowser).toHaveBeenCalledTimes(1);
  });
});
