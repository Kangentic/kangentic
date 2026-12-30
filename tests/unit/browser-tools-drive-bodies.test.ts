/**
 * Exercises the actual CALLBACK BODIES `registerBrowserTools` hands to
 * `withGuest`, for the two tools whose bodies changed in the browser-
 * contention branch: `kangentic_browser_wait` and `kangentic_browser_screenshot`.
 *
 * Every other browser-tools test in this repo mocks `withGuest` to return a
 * stubbed refusal envelope WITHOUT ever invoking the callback
 * (`mcp-browser-tools-project-scope.test.ts` does this deliberately, to keep
 * its assertions on the selector rather than the body), so none of them
 * exercise the logic below. This file's `withGuest` stub actually calls the
 * body against a fake `webContents`, the same pattern
 * `browser-pane-opener.test.ts` uses for the opener.
 *
 * Six behaviors pinned here:
 *
 * 0. `kangentic_browser_set_viewport` validates its dimensions before reaching
 *    the guest, and routes `reset` to the clear path rather than the set one.
 *    The three MECHANISMS it dispatches between are not here: those need a
 *    window and a CDP session, and live in `browser-viewport-override.test.ts`.
 * 1. `kangentic_browser_wait` now polls with ONE lock acquisition per poll
 *    (rather than one 60s-long drive), and a REFUSAL from any single poll ends
 *    the wait immediately instead of being retried until the deadline. Without
 *    that early break, the next line reads `result.data.matched` off a `{ok:
 *    false}` envelope, which has no `.data` - so a regression here does not
 *    degrade into a slower wait, it throws.
 * 2. `kangentic_browser_screenshot` probes for a dev-server build-error overlay
 *    in the SAME drive as the capture, and short-circuits before ever calling
 *    `captureScreenshotWithBudget` when one is present - so an agent is never
 *    handed a picture of a red error overlay to spend a turn interpreting.
 * 3. `kangentic_browser_click`'s `coordSpace: 'image'` path divides the given
 *    x/y by the screenshot's own capture density
 *    (`describeViewportCapture`'s `pixelsPerCssPixel`), falling back to the
 *    page's `deviceScaleFactor` only when no capture density is available,
 *    and refusing rather than dividing by nothing when neither is. A capture
 *    scaled to fit the pane or a byte budget holds fewer pixels than the
 *    page's own ratio, so dividing by the wrong one lands the click on the
 *    wrong element. It also asks `describeViewportCapture` for the CORRECT
 *    pane, not an unbounded one, since a null surface there would silently
 *    fall back to the page's own unbounded density.
 * 4. `kangentic_browser_screenshot`'s metadata carries the capture's own
 *    `pixelsPerCssPixel` (never a hardcoded 1) and the capture's `note` when
 *    one is present, and omits `note` when there is none to report.
 * 5. `kangentic_browser_screenshot_element` passes the pane's own surface to
 *    `captureElementClip`, exactly as the viewport screenshot does, so an
 *    element capture is planned to fit the pane rather than tiled by
 *    Chromium.
 * 6. `saveToFile` on eval, query_dom and both screenshots writes the result to the
 *    caller's capture folder and returns the path instead of the inline value
 *    (task #977). An agent needing large DOM and PNG captures as files drove
 *    Playwright MCP because these tools could only answer inline.
 * 7. Every tool that acts on one element by selector asks its primitive for a
 *    STRICT match unless the agent passed `strict: false`, an
 *    `ambiguous-selector` refusal reaches the agent with its candidates, and a
 *    click by x/y with no `coordSpace` says how it read them (GitHub #820). The
 *    match counting itself runs in the page and is pinned in
 *    `browser-actionable-matches.test.ts` and the e2e spec.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('electron', () => ({
  webContents: { fromId: () => null },
  app: { getPath: () => '/tmp', isPackaged: false },
}));
vi.mock('../../src/main/agent/commands', () => ({ commandHandlers: {} }));
vi.mock('../../src/main/agent/mcp-project-context', () => ({
  buildCommandContextForProject: vi.fn(() => null),
}));
vi.mock('../../src/main/search/search-core', () => ({ runSearchEverything: vi.fn() }));
vi.mock('../../src/main/diagnostics/process-metrics', () => ({ getProcessMetrics: vi.fn() }));
vi.mock('../../src/main/git/worktree-list', () => ({ enumerateWorktrees: vi.fn() }));
vi.mock('../../src/devtools/mcp/register', () => ({ registerDevtoolsMcpTools: vi.fn() }));
vi.mock('../../src/main/browser/browser-pane-registry', () => ({
  browserPaneRegistry: {
    list: vi.fn(() => []),
    listForProject: vi.fn(() => ({ panes: [], otherProjectPaneCount: 0, unknownProjectPaneCount: 0 })),
  },
}));

// getOuterHtml drives the `wait` poll body; captureScreenshotWithBudget drives
// the screenshot body's non-blocked path.
const getOuterHtml = vi.fn();
const scrollBy = vi.fn();
const selectOptionOnSelector = vi.fn();
// pressAndRelease and getLayoutMetrics drive the click body's image-space
// coordinate mapping tested below. The payloads pressAndRelease sends are
// pinned against the real cdp.ts in browser-input-focus-emulation.test.ts.
const pressAndRelease = vi.fn();
const getLayoutMetrics = vi.fn();
// clickAtCenterOfSelector and dispatchKeypress drive the keypress body's
// click-then-press path tested below. Every other CDP call in this file stays
// an untracked inline stub.
const clickAtCenterOfSelector = vi.fn();
const dispatchKeypress = vi.fn();
// hoverSelector, dragFromTo and dropFilesOnSelector are tracked for the
// strict-selector passthrough tested below.
const hoverSelector = vi.fn();
const dragFromTo = vi.fn();
const dropFilesOnSelector = vi.fn();
// runtimeEvaluate drives the eval body's saveToFile path tested below.
const runtimeEvaluate = vi.fn();
// getDeviceMetrics says whether a viewport override is on, which decides
// whether a screenshot reads the pane's box from the host before it plans.
const getDeviceMetrics = vi.fn((): { width: number; height: number } | null => null);
vi.mock('../../src/main/browser/cdp/cdp', () => ({
  clickAtCenterOfSelector: (...args: unknown[]) => clickAtCenterOfSelector(...args),
  pressAndRelease: (...args: unknown[]) => pressAndRelease(...args),
  dispatchKeyEvent: vi.fn(),
  dispatchKeypress: (...args: unknown[]) => dispatchKeypress(...args),
  dragFromTo: (...args: unknown[]) => dragFromTo(...args),
  dropFilesOnSelector: (...args: unknown[]) => dropFilesOnSelector(...args),
  getDialogEntries: vi.fn(() => []),
  getNetworkEntries: vi.fn(() => []),
  getOuterHtml: (...args: unknown[]) => getOuterHtml(...args),
  getBoundingBox: vi.fn(),
  getConsoleEntries: vi.fn(),
  // No viewport override unless a test sets one, so a capture reads no pane box from the host.
  getDeviceMetrics: (...args: unknown[]) => getDeviceMetrics(...args),
  getLayoutMetrics: (...args: unknown[]) => getLayoutMetrics(...args),
  hoverSelector: (...args: unknown[]) => hoverSelector(...args),
  queryAllElements: vi.fn(),
  runtimeEvaluate: (...args: unknown[]) => runtimeEvaluate(...args),
  scrollBy: (...args: unknown[]) => scrollBy(...args),
  selectOptionOnSelector: (...args: unknown[]) => selectOptionOnSelector(...args),
  setDialogResponse: vi.fn(),
  typeText: vi.fn(),
}));

const captureScreenshotWithBudget = vi.fn();
// describeViewportCapture drives the click body's image-space density lookup
// tested below; captureElementClip drives the screenshot_element surface
// passthrough tested below; the plain screenshot tests stay on
// captureScreenshotWithBudget alone.
const describeViewportCapture = vi.fn();
const captureElementClip = vi.fn();
vi.mock('../../src/main/browser/cdp/screenshot', () => ({
  captureScreenshotWithBudget: (...args: unknown[]) => captureScreenshotWithBudget(...args),
  captureElementClip: (...args: unknown[]) => captureElementClip(...args),
  describeViewportCapture: (...args: unknown[]) => describeViewportCapture(...args),
  // saveToFile prunes its folder before each write; the pruning has its own test.
  pruneShotsDir: vi.fn(),
}));

// detectDevServerError is stubbed per test; describeDevServerError stays REAL
// so the composed error detail is the actual product wording, not a value this
// test invented and could get out of sync with.
const detectDevServerError = vi.fn();
vi.mock('../../src/main/browser/dev-server-error', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/browser/dev-server-error')>();
  return { ...actual, detectDevServerError: (...args: unknown[]) => detectDevServerError(...args) };
});

// withGuest ACTUALLY RUNS the callback against a fake webContents, unlike the
// stubbed-refusal mock every other browser-tools test uses. A test overrides
// it per-case (mockResolvedValueOnce) to simulate a mid-poll refusal.
const fakeGuest = {} as never;
// The body takes (webContents, entry): `set_viewport` picks its mechanism from
// the entry, so a mock that passes only the guest makes that tool crash rather
// than dispatch.
const fakeEntry = {
  sessionId: 'pane_abc12345',
  ownerSessionId: 'agent-1',
  taskId: 'task-1',
  // Literal rather than CALLER_PROJECT: this initializer runs above that
  // declaration, so referencing it would be a temporal dead zone error.
  projectId: 'p1',
  webContentsId: 7,
  url: null,
  kind: 'pane',
  // What a mounted pane reports; the screenshot body bounds its capture by it.
  widgetSize: { width: 740, height: 749 },
} as never;
vi.mock('../../src/main/browser/browser-pane-driver', () => ({
  withGuest: vi.fn(async (
    _options: unknown,
    fn: (webContents: unknown, entry: unknown) => Promise<unknown>,
  ) => ({
    ok: true,
    data: await fn(fakeGuest, fakeEntry),
  })),
  validateNavigationUrl: vi.fn((url: string) => ({ ok: true, url })),
  navigateGuest: vi.fn(),
}));

// The viewport mechanisms have their own file
// (`browser-viewport-override.test.ts`, which drives the real dispatch). Here
// they are stubbed so the TOOL's own job - validating, and routing set vs
// reset - can be asserted without a window or a CDP session.
const applyViewport = vi.fn(async () => ({
  mechanism: 'device-emulation' as const,
  requested: { width: 1920, height: 1080 },
  viewport: { width: 1920, height: 1080 },
  deviceScaleFactor: 0,
  zoom: 1,
  exact: true,
  visibleFraction: 1,
  paneHeightFill: 1,
  note: null,
}));
const clearViewport = vi.fn(async () => ({
  mechanism: 'device-emulation' as const,
  requested: { width: 740, height: 749 },
  viewport: { width: 740, height: 749 },
  deviceScaleFactor: 0,
  zoom: 1,
  exact: true,
  visibleFraction: 1,
  paneHeightFill: 1,
  note: null,
}));
vi.mock('../../src/main/browser/viewport-override', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/browser/viewport-override')>();
  return {
    ...actual,
    applyViewport: (...args: unknown[]) => applyViewport(...(args as [])),
    clearViewport: (...args: unknown[]) => clearViewport(...(args as [])),
  };
});

// The throttle mechanisms are driven for real in `browser-throttle.test.ts`.
// Here they are stubbed so the TOOL's own job (validating, routing set vs
// reset, carrying the owner, the tier) can be asserted.
const throttleOutcome: ThrottleOutcome = {
  inForce: { network: null, cpuSlowdown: 1, delays: [] },
  held: { now: 0, total: 0 },
  frames: 0,
  note: 'Nothing is throttled on this surface.',
};
const applyThrottle = vi.fn(async () => throttleOutcome);
const clearThrottle = vi.fn(async () => throttleOutcome);
// describeThrottle decides whether `kangentic_browser_network` carries a
// `throttle` field; null (nothing in force) is the default.
const describeThrottle = vi.fn((): ThrottleInForce | null => null);
vi.mock('../../src/main/browser/throttle', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/browser/throttle')>();
  return {
    ...actual,
    describeThrottle: (...args: unknown[]) => describeThrottle(...(args as [])),
    applyThrottle: (...args: unknown[]) => applyThrottle(...(args as [])),
    clearThrottle: (...args: unknown[]) => clearThrottle(...(args as [])),
  };
});

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildConfiguredMcpServer } from '../../src/main/agent/mcp-http-server';
import { withGuest } from '../../src/main/browser/browser-pane-driver';
import { getBoundingBox, getConsoleEntries, queryAllElements } from '../../src/main/browser/cdp/cdp';
import { GuestBusyError, withGuestDriveLock } from '../../src/main/browser/guest-drive-queue';
import { PAGE_READ_TIMEOUT_MS, PageNotAnsweringError } from '../../src/main/browser/cdp/page-read';
import type { TaskCounter } from '../../src/main/agent/mcp-http/handler-helpers';
import type { RequestResolver } from '../../src/main/agent/mcp-http/project-resolver';
import type { ResolvedBrowserAutomationConfig } from '../../src/main/browser/browser-automation-config';
import type { BrowserToolDependencies } from '../../src/main/agent/mcp-http/browser-tools';
import type { ThrottleInForce, ThrottleOutcome } from '../../src/main/browser/throttle';
import { PANE_FREE_NOTE, PANE_LOCK_NOTE } from '../../src/main/agent/mcp-http/browser-tools';

const CALLER_PROJECT = 'p1';

function makeResolver(): RequestResolver {
  return {
    setCallerTask: () => undefined,
    listProjects: () => [
      { id: CALLER_PROJECT, name: 'Alpha', path: '/p1', lastOpened: '2026-01-01T00:00:00.000Z', isActive: true },
    ],
    resolveProject: () => ({ error: 'unused in this test' }),
  } as unknown as RequestResolver;
}

const fakeTaskCounter: TaskCounter = { tryReserve: () => true, limit: () => 100 };

function automationConfig(): ResolvedBrowserAutomationConfig {
  return { enabled: true, allowInteraction: true, allowNavigation: true, allowEval: true, restrictNavigationToLocalhost: false };
}

async function connect(captureDirectory?: string, captureCopyDirectory?: string, callerSessionId?: string) {
  const browser: BrowserToolDependencies = {
    projectId: CALLER_PROJECT,
    ...(callerSessionId ? { callerSessionId } : {}),
    ...(captureDirectory ? { captureDirectory: () => captureDirectory } : {}),
    ...(captureCopyDirectory ? { captureCopyDirectory: () => captureCopyDirectory } : {}),
  };
  const server = buildConfiguredMcpServer(makeResolver(), fakeTaskCounter, automationConfig, null, browser);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'drive-body-guard', version: '1.0.0' });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { client, close: async () => { await client.close(); await server.close(); } };
}

beforeEach(() => {
  vi.clearAllMocks();
  clickAtCenterOfSelector.mockReset();
  dispatchKeypress.mockReset();
  getDeviceMetrics.mockReset();
  getDeviceMetrics.mockReturnValue(null);
  vi.mocked(withGuest).mockImplementation(async (_options, fn) => ({ ok: true, data: await fn(fakeGuest, fakeEntry) }));
});

describe('browser tool lock notes', () => {
  it('words the two notes so an agent can tell which calls lock the pane', () => {
    expect(PANE_LOCK_NOTE).toContain('Locks the pane');
    expect(PANE_FREE_NOTE).toContain('Does not lock the pane');
  });

  it('registers wait as pane-free and click as pane-locking, the note ending the description', async () => {
    const { client, close } = await connect();

    const { tools } = await client.listTools();

    const waitDescription = tools.find((tool) => tool.name === 'kangentic_browser_wait')?.description ?? '';
    const clickDescription = tools.find((tool) => tool.name === 'kangentic_browser_click')?.description ?? '';
    expect(waitDescription.endsWith(PANE_FREE_NOTE)).toBe(true);
    expect(clickDescription.endsWith(PANE_LOCK_NOTE)).toBe(true);
    await close();
  });
});

describe('kangentic_browser_wait: per-poll lock, break-on-refusal', () => {
  it('ends the wait on the FIRST refusal rather than retrying to the deadline', async () => {
    // A refusal (pane destroyed, busy, policy) from a single poll must not be
    // treated as "not yet matched" - that would burn the whole timeout window
    // reporting a refusal the very first poll already knew about.
    vi.mocked(withGuest).mockResolvedValueOnce({
      ok: false,
      error: { kind: 'pane-busy', detail: 'Guest is busy with another drive.' },
    });
    const { client, close } = await connect();

    const result = await client.callTool({
      name: 'kangentic_browser_wait',
      arguments: { selector: 'body', timeoutMs: 30000, intervalMs: 250 },
    });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ error: { kind: 'pane-busy' } });
    // The whole point: exactly one poll ran, not a retry loop.
    expect(vi.mocked(withGuest)).toHaveBeenCalledTimes(1);
    await close();
  });

  it('keeps polling across an unmatched poll and resolves once a later poll matches', async () => {
    // Proves the break above is refusal-specific, not "stop after any poll":
    // an ok:true, not-yet-matched poll must NOT end the wait.
    getOuterHtml.mockResolvedValueOnce(null); // first poll: element not found yet
    getOuterHtml.mockResolvedValueOnce('<div id="target">hello world</div>'); // second poll: matches
    const { client, close } = await connect();

    const result = await client.callTool({
      name: 'kangentic_browser_wait',
      arguments: { selector: '#target', domText: 'hello', timeoutMs: 5000, intervalMs: 1 },
    });

    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ matched: true });
    expect(vi.mocked(withGuest)).toHaveBeenCalledTimes(2);
    await close();
  });

  // The driver tells it once per detach, so a wait that kept only its last poll's result would lose
  // it, and the agent would read the empty console and network lists after it as the page's own.
  it('hands on what an early poll said about the page, whichever poll ends the wait', async () => {
    vi.mocked(withGuest)
      .mockResolvedValueOnce({ ok: true, data: { matched: false }, note: 'the user has this page' })
      .mockResolvedValueOnce({ ok: true, data: { matched: true, matchedAt: 'now' } });
    const { client } = await connect();
    const result = await client.callTool({
      name: 'kangentic_browser_wait',
      arguments: { selector: '#target', timeoutMs: 1000, intervalMs: 10 },
    });
    expect(result.structuredContent).toMatchObject({ matched: true, pageControlNote: 'the user has this page' });
  });

  it('polls at the observe tier, so a wait never locks the pane against the user', async () => {
    // Task #1290: an agent waited for the user's sign-in with this tool, and
    // every poll locked the pane, so the sign-in could not happen. The driver
    // takes no lock at observe (`browser-pane-driver.test.ts` pins that); this
    // pins that the wait asks for observe.
    getOuterHtml.mockResolvedValue('<div id="target">signed in</div>');
    const { client, close } = await connect();

    await client.callTool({ name: 'kangentic_browser_wait', arguments: { selector: '#target', timeoutMs: 1000 } });

    expect(vi.mocked(withGuest)).toHaveBeenCalled();
    for (const [options] of vi.mocked(withGuest).mock.calls) {
      expect(options).toMatchObject({ capability: 'observe' });
    }
    await close();
  });

  it('bounds every poll\'s lock wait by what is left of the call\'s own deadline', async () => {
    // A poll queued behind another drive must give up before the wait's deadline,
    // or the call outlives the timeoutMs it promised. The bound is also never above
    // the driver's own 30 s default.
    getOuterHtml.mockResolvedValue(null);
    const { client, close } = await connect();
    const timeoutMs = 200;

    await client.callTool({ name: 'kangentic_browser_wait', arguments: { selector: '#never', timeoutMs, intervalMs: 20 } });

    const calls = vi.mocked(withGuest).mock.calls;
    expect(calls.length).toBeGreaterThan(1);
    for (const [options] of calls) {
      expect(options.lockWaitMs).toEqual(expect.any(Number));
      expect(options.lockWaitMs).toBeGreaterThan(0);
      expect(options.lockWaitMs).toBeLessThanOrEqual(timeoutMs);
      expect(options.lockWaitMs).toBeLessThanOrEqual(30000);
    }
    await close();
  });

  it('returns at its deadline, not a whole interval past it', async () => {
    // The timeout sits under the MCP client's own call timeout, so a final
    // sleep of the full interval past the deadline would push a long wait over
    // it and the agent would read the client's error instead of the answer.
    getOuterHtml.mockResolvedValue(null);
    const { client, close } = await connect();

    const startedAt = Date.now();
    const result = await client.callTool({
      name: 'kangentic_browser_wait',
      arguments: { selector: '#never', timeoutMs: 50, intervalMs: 5000 },
    });
    const elapsedMs = Date.now() - startedAt;

    expect(result.structuredContent).toMatchObject({ matched: false, timedOutAfterMs: 50 });
    // Generous against CI load, and far under the 5000 ms interval.
    expect(elapsedMs).toBeLessThan(2000);
    await close();
  });

  it('answers its own timeout when the page never answers the read', async () => {
    // Measured on a page busy in its own code: the read hung, and the guest's queue
    // ended the call at the deadline blaming another agent for it.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      getOuterHtml.mockImplementation(() => new Promise(() => undefined));
      const { client, close } = await connect();

      const call = client.callTool({
        name: 'kangentic_browser_wait',
        arguments: { selector: '#never', timeoutMs: 5000, intervalMs: 20 },
      });
      await vi.waitFor(() => expect(getOuterHtml).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(5000);
      const result = await call;

      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({ matched: false, timedOutAfterMs: 5000 });
      expect(vi.mocked(withGuest)).toHaveBeenCalledTimes(1);
      await close();
    } finally {
      vi.useRealTimers();
      getOuterHtml.mockReset();
    }
  });

  it('answers its own timeout when the queue\'s bound lands first on a poll already running', async () => {
    // The queue's timer covers a running body too, and it is set just before the read's.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      getOuterHtml.mockImplementation(() => new Promise(() => undefined));
      vi.mocked(withGuest).mockImplementationOnce(async (_options, fn) => {
        await fn(fakeGuest, fakeEntry);
        return { ok: false, error: { kind: 'pane-busy', detail: 'This call started but had not finished.' } };
      });
      const { client, close } = await connect();

      const call = client.callTool({
        name: 'kangentic_browser_wait',
        arguments: { selector: '#never', timeoutMs: 5000 },
      });
      await vi.waitFor(() => expect(getOuterHtml).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(5000);
      const result = await call;

      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({ matched: false, timedOutAfterMs: 5000 });
      await close();
    } finally {
      vi.useRealTimers();
      getOuterHtml.mockReset();
    }
  });

  it('polls again when the queue\'s bound ends a running poll with time left', async () => {
    getOuterHtml.mockResolvedValueOnce(null);
    getOuterHtml.mockResolvedValueOnce('<div id="target">ready</div>');
    vi.mocked(withGuest).mockImplementationOnce(async (_options, fn) => {
      await fn(fakeGuest, fakeEntry);
      return { ok: false, error: { kind: 'pane-busy', detail: 'This call started but had not finished.' } };
    });
    const { client, close } = await connect();

    const result = await client.callTool({
      name: 'kangentic_browser_wait',
      arguments: { selector: '#target', timeoutMs: 5000, intervalMs: 1 },
    });

    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ matched: true });
    expect(vi.mocked(withGuest)).toHaveBeenCalledTimes(2);
    await close();
  });

  it('ends on any other refusal of a poll that had already started', async () => {
    // Only the queue's own `pane-busy` is this wait's read running out of time.
    // Anything else has to reach the agent, not end as `matched: false`.
    getOuterHtml.mockResolvedValue(null);
    vi.mocked(withGuest).mockImplementationOnce(async (_options, fn) => {
      await fn(fakeGuest, fakeEntry);
      return { ok: false, error: { kind: 'driver-error', detail: 'The guest was destroyed.' } };
    });
    const { client, close } = await connect();

    const result = await client.callTool({
      name: 'kangentic_browser_wait',
      arguments: { selector: '#target', timeoutMs: 300, intervalMs: 1 },
    });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ error: { kind: 'driver-error' } });
    expect(vi.mocked(withGuest)).toHaveBeenCalledTimes(1);
    await close();
  });

  it('keeps waiting past the queue\'s 30 s bound when its own timeout is longer', async () => {
    // The page is busy until 35 s and never answers the first read. The queue ends
    // that poll at 30 s, and the wait used to report its whole 45 s timeout there
    // and miss the element. The first read has to let the queue go too, or the
    // second poll waits behind it.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const pageFreeAt = Date.now() + 35_000;
      getOuterHtml.mockImplementationOnce(() => new Promise(() => undefined));
      getOuterHtml.mockImplementation(() => new Promise((resolve) => {
        setTimeout(() => resolve('<div id="late">ready</div>'), Math.max(1, pageFreeAt - Date.now()));
      }));
      // The real queue, because the bound that ended the wait early is its own.
      vi.mocked(withGuest).mockImplementation(async (options, fn) => {
        try {
          const data = await withGuestDriveLock(901, () => fn(fakeGuest, fakeEntry), options.lockWaitMs);
          return { ok: true, data };
        } catch (error) {
          if (!(error instanceof GuestBusyError)) throw error;
          return { ok: false, error: { kind: 'pane-busy', detail: error.message } };
        }
      });
      const { client, close } = await connect();

      const call = client.callTool({
        name: 'kangentic_browser_wait',
        arguments: { selector: '#late', timeoutMs: 45_000 },
      });
      await vi.waitFor(() => expect(getOuterHtml).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(45_000);
      const result = await call;

      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({ matched: true });
      await close();
    } finally {
      vi.useRealTimers();
      getOuterHtml.mockReset();
    }
  });

  it('refuses a timeout above the cap that sits under the client timeout', async () => {
    const { client, close } = await connect();

    const result = await client.callTool({
      name: 'kangentic_browser_wait',
      arguments: { selector: '#never', timeoutMs: 60000 },
    });

    expect(result.isError).toBe(true);
    expect(vi.mocked(withGuest)).not.toHaveBeenCalled();
    await close();
  });
});

describe('kangentic_browser_screenshot: dev-server-error short-circuit', () => {
  it('ends at the read limit when the page never answers the overlay probe', async () => {
    // The probe is the first read of the page, so a page busy in its own code hangs here.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      detectDevServerError.mockImplementation(() => new Promise(() => undefined));
      let bodyError: unknown = null;
      vi.mocked(withGuest).mockImplementationOnce(async (_options, fn) => {
        // The real withGuest turns the throw into its own kind; this pins what it is handed.
        bodyError = await fn(fakeGuest, fakeEntry).then(() => null, (error: unknown) => error);
        return { ok: false, error: { kind: 'page-not-answering', detail: 'stub' } };
      });
      const { client, close } = await connect();

      const call = client.callTool({ name: 'kangentic_browser_screenshot', arguments: {} });
      await vi.waitFor(() => expect(detectDevServerError).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(PAGE_READ_TIMEOUT_MS);

      expect((await call).isError).toBe(true);
      expect(bodyError).toBeInstanceOf(PageNotAnsweringError);
      expect(captureScreenshotWithBudget).not.toHaveBeenCalled();
      await close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('never calls captureScreenshotWithBudget when a build-error overlay is detected', async () => {
    detectDevServerError.mockResolvedValue({
      kind: 'vite',
      message: 'Unexpected token }',
      file: 'src/App.tsx:12:3',
    });
    const { client, close } = await connect();

    const result = await client.callTool({ name: 'kangentic_browser_screenshot', arguments: {} });

    expect(captureScreenshotWithBudget).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ error: { kind: 'dev-server-error' } });
    const detail = (result.structuredContent as { error: { detail: string } }).error.detail;
    // The real describeDevServerError wording (not re-invented here), so this
    // stays coupled to dev-server-error.test.ts's pinned contract.
    expect(detail).toContain('src/App.tsx:12:3');
    expect(detail).toContain('Unexpected token }');
    await close();
  });

  it('captures normally when no overlay is present', async () => {
    detectDevServerError.mockResolvedValue(null);
    captureScreenshotWithBudget.mockResolvedValue({
      mode: 'inline',
      format: 'jpeg',
      base64: 'ZmFrZQ==',
      byteLength: 4,
      width: 100,
      height: 100,
      viewportWidth: 100,
      viewportHeight: 100,
      deviceScaleFactor: 1,
      pixelsPerCssPixel: 1,
      scale: 1,
      fullPage: false,
      elementClip: null,
      retries: 0,
      note: null,
    });
    const { client, close } = await connect();

    const result = await client.callTool({ name: 'kangentic_browser_screenshot', arguments: {} });

    expect(captureScreenshotWithBudget).toHaveBeenCalledTimes(1);
    // The pane's widget reaches the capture, so it is planned to fit the pane
    // instead of being tiled by Chromium.
    const [, options] = captureScreenshotWithBudget.mock.calls[0] as [unknown, { surface: unknown }];
    expect(options.surface).toEqual({ widget: { width: 740, height: 749 }, widgetSource: 'reported', displayScale: 1 });
    expect(result.isError).toBeUndefined();
    expect(result.content).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'image', mimeType: 'image/jpeg' })]),
    );
    // The density an image-space kangentic_browser_click divides by, carried
    // through even when it happens to equal 1, and no note key when the
    // capture reported none.
    expect(result.structuredContent).toMatchObject({ pixelsPerCssPixel: 1 });
    expect(result.structuredContent).not.toHaveProperty('note');
    await close();
  });

  it('carries a non-1 pixelsPerCssPixel and the downscale note when the capture reports them', async () => {
    // Regression guard for screenshotToolResult: the case above pins that a
    // note-less, 1:1 capture stays that way, and this one pins that a
    // downscaled capture's real density and reason both reach the metadata
    // rather than being dropped or hardcoded.
    detectDevServerError.mockResolvedValue(null);
    captureScreenshotWithBudget.mockResolvedValue({
      mode: 'inline',
      format: 'jpeg',
      base64: 'ZmFrZQ==',
      byteLength: 4,
      width: 342,
      height: 346,
      viewportWidth: 740,
      viewportHeight: 749,
      deviceScaleFactor: 2,
      metricsAvailable: true,
      pixelsPerCssPixel: 0.4625,
      scale: 1,
      fullPage: false,
      elementClip: null,
      retries: 0,
      note: 'Scaled down to fit the pane; resize the pane to capture at full resolution.',
    });
    const { client, close } = await connect();

    const result = await client.callTool({ name: 'kangentic_browser_screenshot', arguments: {} });

    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      pixelsPerCssPixel: 0.4625,
      note: 'Scaled down to fit the pane; resize the pane to capture at full resolution.',
    });
    await close();
  });
});

describe('kangentic_browser_screenshot_element: pane surface passthrough', () => {
  it('passes the pane widget to captureElementClip, so an element capture is planned to fit the pane', async () => {
    // Mirrors the equivalent kangentic_browser_screenshot assertion above: an
    // element capture aims for up to 1:1, which is the case most likely to
    // exceed the pane, so a dropped surface here tiles exactly like a dropped
    // one on the viewport capture does.
    captureElementClip.mockResolvedValue({
      mode: 'inline',
      format: 'png',
      base64: 'ZmFrZQ==',
      byteLength: 4,
      width: 80,
      height: 40,
      viewportWidth: 740,
      viewportHeight: 749,
      deviceScaleFactor: 1,
      metricsAvailable: true,
      pixelsPerCssPixel: 1,
      scale: 1,
      fullPage: false,
      elementClip: { selector: '.thing', box: { x: 10, y: 20, width: 80, height: 40 } },
      retries: 0,
      note: null,
    });
    const { client, close } = await connect();

    const result = await client.callTool({
      name: 'kangentic_browser_screenshot_element',
      arguments: { selector: '.thing' },
    });

    expect(result.isError).toBeUndefined();
    expect(captureElementClip).toHaveBeenCalledTimes(1);
    const [webContentsArg, selectorArg, options] = captureElementClip.mock.calls[0] as [
      unknown,
      string,
      { surface: unknown },
    ];
    expect(webContentsArg).toBe(fakeGuest);
    expect(selectorArg).toBe('.thing');
    expect(options.surface).toEqual({ widget: { width: 740, height: 749 }, widgetSource: 'reported', displayScale: 1 });
    // The real captureElementClip response reaches the tool's metadata too.
    expect(result.structuredContent).toMatchObject({
      pixelsPerCssPixel: 1,
      elementClip: { selector: '.thing', box: { x: 10, y: 20, width: 80, height: 40 } },
    });
    await close();
  });
});

describe('a screenshot under a viewport override plans from the pane as it is now', () => {
  // Sentry DESKTOP-48 on 0.64.0. The renderer's report of the pane trails a
  // resize, and under an override the page cannot say how big the pane is, so
  // both capture tools read the pane's box from the host when they capture.
  // `browser-viewport-override.test.ts` covers the read; this pins that each
  // tool goes through it rather than the record alone.
  // The host's read of the pane, smaller than the 740x749 the entry recorded.
  const CURRENT_READ = { width: 500, height: 600 };
  const SURFACE_WITH_READ = {
    widget: { width: 740, height: 749 },
    widgetSource: 'reported',
    displayScale: 1,
    current: CURRENT_READ,
  };
  const guestWithHost = {
    id: 7,
    hostWebContents: {
      executeJavaScript: vi.fn(async () => ({ ...CURRENT_READ })),
      getZoomFactor: () => 1,
      isDestroyed: () => false,
    },
  } as never;
  const shot = {
    mode: 'inline',
    format: 'png',
    base64: 'ZmFrZQ==',
    byteLength: 4,
    width: 80,
    height: 40,
    viewportWidth: 1600,
    viewportHeight: 1000,
    deviceScaleFactor: 1,
    metricsAvailable: true,
    pixelsPerCssPixel: 1,
    scale: 1,
    fullPage: false,
    elementClip: null,
    retries: 0,
    note: null,
  };

  beforeEach(() => {
    getDeviceMetrics.mockReturnValue({ width: 640, height: 400 });
    vi.mocked(withGuest).mockImplementation(async (_options, fn) => ({ ok: true, data: await fn(guestWithHost, fakeEntry) }));
  });

  it('kangentic_browser_screenshot', async () => {
    detectDevServerError.mockResolvedValue(null);
    captureScreenshotWithBudget.mockResolvedValue(shot);
    const { client, close } = await connect();

    await client.callTool({ name: 'kangentic_browser_screenshot', arguments: {} });

    const [, options] = captureScreenshotWithBudget.mock.calls[0] as [unknown, { surface: unknown }];
    expect(options.surface).toEqual(SURFACE_WITH_READ);
    await close();
  });

  it('kangentic_browser_screenshot_element', async () => {
    captureElementClip.mockResolvedValue({ ...shot, elementClip: { selector: '.thing', box: { x: 10, y: 20, width: 80, height: 40 } } });
    const { client, close } = await connect();

    await client.callTool({ name: 'kangentic_browser_screenshot_element', arguments: { selector: '.thing' } });

    const [, , options] = captureElementClip.mock.calls[0] as [unknown, string, { surface: unknown }];
    expect(options.surface).toEqual(SURFACE_WITH_READ);
    await close();
  });

  it('kangentic_browser_click in image space maps through the same surface the screenshot took', async () => {
    // A click read off a screenshot divides by that screenshot's density. If
    // the click planned from the stale record while the screenshot planned from
    // the pane as it is now, the two densities differ and the click lands
    // somewhere else, with nothing to say so.
    describeViewportCapture.mockResolvedValue({ image: { width: 370, height: 375 }, pixelsPerCssPixel: 0.5 });
    const { client, close } = await connect();

    await client.callTool({ name: 'kangentic_browser_click', arguments: { x: 100, y: 200, coordSpace: 'image' } });

    expect(describeViewportCapture).toHaveBeenCalledWith(guestWithHost, SURFACE_WITH_READ);
    await close();
  });
});

describe('saveToFile: a capture written to the caller\'s folder instead of inline', () => {
  const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const inlineShot = {
    mode: 'inline' as const,
    format: 'png' as const,
    base64: PNG_BYTES.toString('base64'),
    byteLength: PNG_BYTES.byteLength,
    width: 740,
    height: 749,
    viewportWidth: 740,
    viewportHeight: 749,
    deviceScaleFactor: 1,
    metricsAvailable: true,
    pixelsPerCssPixel: 1,
    scale: 1,
    fullPage: true,
    elementClip: null,
    retries: 0,
    note: null,
  };

  function captureFolder(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-browser-capture-'));
  }

  it('eval writes a string value as it is and returns its path and size, not the value', async () => {
    const folder = captureFolder();
    const html = '<html><body>' + 'x'.repeat(5000) + '</body></html>';
    runtimeEvaluate.mockResolvedValue({ value: html, error: null });
    const { client, close } = await connect(folder);

    const result = await client.callTool({
      name: 'kangentic_browser_eval',
      arguments: { expression: 'document.documentElement.outerHTML', saveToFile: true },
    });

    expect(result.isError).toBeUndefined();
    const data = result.structuredContent as { filePath: string; bytes: number; value?: unknown };
    expect(data.value).toBeUndefined();
    expect(path.dirname(data.filePath)).toBe(folder);
    expect(data.filePath).toMatch(/eval-.*\.txt$/);
    expect(fs.readFileSync(data.filePath, 'utf8')).toBe(html);
    expect(data.bytes).toBe(Buffer.byteLength(html));
    // The inline text never carries the value, which is the whole point.
    expect(JSON.stringify(result.content)).not.toContain('xxxxxxxxxx');
    await close();
    fs.rmSync(folder, { recursive: true, force: true });
  });

  it('eval writes a non-string value as JSON', async () => {
    const folder = captureFolder();
    runtimeEvaluate.mockResolvedValue({ value: { links: ['/a', '/b'] }, error: null });
    const { client, close } = await connect(folder);

    const result = await client.callTool({
      name: 'kangentic_browser_eval',
      arguments: { expression: 'collectLinks()', saveToFile: true },
    });

    const data = result.structuredContent as { filePath: string };
    expect(data.filePath).toMatch(/\.json$/);
    expect(JSON.parse(fs.readFileSync(data.filePath, 'utf8'))).toEqual({ links: ['/a', '/b'] });
    await close();
    fs.rmSync(folder, { recursive: true, force: true });
  });

  it('eval without saveToFile still returns the value inline', async () => {
    runtimeEvaluate.mockResolvedValue({ value: 42, error: null });
    const { client, close } = await connect(captureFolder());

    const result = await client.callTool({ name: 'kangentic_browser_eval', arguments: { expression: '6 * 7' } });

    expect(result.structuredContent).toEqual({ value: 42 });
    await close();
  });

  it('screenshot writes the pane-bounded capture with no inline budget and returns a resource link', async () => {
    const folder = captureFolder();
    detectDevServerError.mockResolvedValue(null);
    captureScreenshotWithBudget.mockResolvedValue(inlineShot);
    const { client, close } = await connect(folder);

    const result = await client.callTool({
      name: 'kangentic_browser_screenshot',
      arguments: { fullPage: true, format: 'png', maxBytes: 1000, saveToFile: true },
    });

    expect(result.isError).toBeUndefined();
    // Still planned to the pane's own pixels; only the inline byte budget is lifted.
    const options = captureScreenshotWithBudget.mock.calls[0][1] as { surface: unknown; maxBytes?: number; inlineCeiling?: number };
    expect(options.surface).toEqual({ widget: { width: 740, height: 749 }, widgetSource: 'reported', displayScale: 1 });
    expect(options.maxBytes).toBeUndefined();
    expect(options.inlineCeiling).toBe(Number.MAX_SAFE_INTEGER);
    const meta = result.structuredContent as { mode: string; reason: string; filePath: string };
    expect(meta).toMatchObject({ mode: 'file', reason: 'requested' });
    expect(path.dirname(meta.filePath)).toBe(folder);
    expect(meta.filePath).toMatch(/screenshot-.*\.png$/);
    expect(fs.readFileSync(meta.filePath).equals(PNG_BYTES)).toBe(true);
    expect(result.content).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'resource_link' })]));
    expect(result.content).not.toEqual(expect.arrayContaining([expect.objectContaining({ type: 'image' })]));
    await close();
    fs.rmSync(folder, { recursive: true, force: true });
  });

  it('query_dom writes the outerHTML at the observe tier, so a DOM capture needs no eval', async () => {
    const folder = captureFolder();
    const html = '<html><body><main>' + 'y'.repeat(5000) + '</main></body></html>';
    getOuterHtml.mockResolvedValue(html);
    const { client, close } = await connect(folder);

    const result = await client.callTool({ name: 'kangentic_browser_query_dom', arguments: { saveToFile: true } });

    expect(result.isError).toBeUndefined();
    const data = result.structuredContent as { selector: string; filePath: string; bytes: number; outerHTML?: string };
    expect(data.outerHTML).toBeUndefined();
    expect(data.selector).toBe('html');
    expect(data.filePath).toMatch(/dom-.*\.html$/);
    expect(path.dirname(data.filePath)).toBe(folder);
    expect(fs.readFileSync(data.filePath, 'utf8')).toBe(html);
    expect(vi.mocked(withGuest).mock.calls[0][0]).toMatchObject({ capability: 'observe' });
    await close();
    fs.rmSync(folder, { recursive: true, force: true });
  });

  it('screenshot_element writes its clip to the caller\'s folder', async () => {
    const folder = captureFolder();
    captureElementClip.mockResolvedValue({ ...inlineShot, fullPage: false, elementClip: { selector: 'main', box: { x: 0, y: 0, width: 740, height: 749 } } });
    const { client, close } = await connect(folder);

    const result = await client.callTool({
      name: 'kangentic_browser_screenshot_element',
      arguments: { selector: 'main', saveToFile: true },
    });

    const meta = result.structuredContent as { filePath: string };
    expect(path.dirname(meta.filePath)).toBe(folder);
    expect(meta.filePath).toMatch(/element-.*\.png$/);
    await close();
    fs.rmSync(folder, { recursive: true, force: true });
  });

  it('a jpeg screenshot is saved with a .jpg extension and its bytes round-trip', async () => {
    const folder = captureFolder();
    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
    detectDevServerError.mockResolvedValue(null);
    captureScreenshotWithBudget.mockResolvedValue({
      ...inlineShot,
      format: 'jpeg' as const,
      base64: jpegBytes.toString('base64'),
      byteLength: jpegBytes.byteLength,
    });
    const { client, close } = await connect(folder);

    const result = await client.callTool({
      name: 'kangentic_browser_screenshot',
      arguments: { format: 'jpeg', saveToFile: true },
    });

    expect(result.isError).toBeUndefined();
    const meta = result.structuredContent as { filePath: string };
    expect(meta.filePath).toMatch(/screenshot-.*\.jpg$/);
    expect(fs.readFileSync(meta.filePath).equals(jpegBytes)).toBe(true);
    await close();
    fs.rmSync(folder, { recursive: true, force: true });
  });

  it('query_dom with includeBox and saveToFile keeps selector and box, adds filePath and bytes, and omits outerHTML', async () => {
    const folder = captureFolder();
    const html = '<main>' + 'z'.repeat(200) + '</main>';
    getOuterHtml.mockResolvedValue(html);
    vi.mocked(getBoundingBox).mockResolvedValue({ content: [10, 20, 110, 20, 110, 70, 10, 70] } as never);
    const { client, close } = await connect(folder);

    const result = await client.callTool({
      name: 'kangentic_browser_query_dom',
      arguments: { selector: 'main', includeBox: true, saveToFile: true },
    });

    expect(result.isError).toBeUndefined();
    const data = result.structuredContent as Record<string, unknown>;
    expect(data.selector).toBe('main');
    expect(data.box).toEqual({ x: 10, y: 20, width: 100, height: 50 });
    expect(data.bytes).toBe(Buffer.byteLength(html));
    expect(data).not.toHaveProperty('outerHTML');
    expect(fs.readFileSync(data.filePath as string, 'utf8')).toBe(html);
    await close();
    fs.rmSync(folder, { recursive: true, force: true });
  });

  it('writes under os.tmpdir()/kangentic-captures/<projectId> when no capture directory is supplied', async () => {
    const expectedFolder = path.join(os.tmpdir(), 'kangentic-captures', CALLER_PROJECT);
    runtimeEvaluate.mockResolvedValue({ value: 'fallback-value', error: null });
    const { client, close } = await connect();

    const result = await client.callTool({
      name: 'kangentic_browser_eval',
      arguments: { expression: '"fallback-value"', saveToFile: true },
    });

    const data = result.structuredContent as { filePath: string };
    try {
      expect(path.dirname(data.filePath)).toBe(expectedFolder);
      expect(fs.readFileSync(data.filePath, 'utf8')).toBe('fallback-value');
    } finally {
      fs.rmSync(data.filePath, { force: true });
      await close();
    }
  });

  // Claude Code saves every image block under its config folder, and copying it out of there
  // stops on a permission prompt (task #1136). A screenshot is also written to the caller's copies
  // folder, so the agent has a path it can copy with no prompt.
  describe('a screenshot also names a copy in the caller\'s folder', () => {
    // Cleanup runs here, not at the end of each test, so a failing assertion leaks no folder and
    // leaves no client open.
    const createdFolders: string[] = [];
    let closeConnection: (() => Promise<void>) | null = null;

    function copyTestFolder(): string {
      const folder = captureFolder();
      createdFolders.push(folder);
      return folder;
    }

    async function connectForCopy(captureDirectory?: string, captureCopyDirectory?: string) {
      const connection = await connect(captureDirectory, captureCopyDirectory);
      closeConnection = connection.close;
      return connection.client;
    }

    afterEach(async () => {
      await closeConnection?.();
      closeConnection = null;
      for (const folder of createdFolders.splice(0)) fs.rmSync(folder, { recursive: true, force: true });
    });

    it('screenshot keeps the image and writes the same bytes to the copy folder', async () => {
      const folder = copyTestFolder();
      detectDevServerError.mockResolvedValue(null);
      captureScreenshotWithBudget.mockResolvedValue(inlineShot);
      const client = await connectForCopy(undefined, folder);

      const result = await client.callTool({ name: 'kangentic_browser_screenshot', arguments: { format: 'png' } });

      expect(result.isError).toBeUndefined();
      expect(result.content).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'image', data: inlineShot.base64 })]));
      const meta = result.structuredContent as { mode: string; filePath: string; location: string };
      expect(meta).toMatchObject({ mode: 'inline', location: 'local' });
      expect(path.dirname(meta.filePath)).toBe(folder);
      expect(meta.filePath).toMatch(/screenshot-.*\.png$/);
      expect(fs.readFileSync(meta.filePath).equals(PNG_BYTES)).toBe(true);
      // The capture budget is untouched: the copy is the inline image, not a save.
      const options = captureScreenshotWithBudget.mock.calls[0][1] as { inlineCeiling?: number };
      expect(options.inlineCeiling).toBeUndefined();
    });

    it('screenshot_element names its copy with the element prefix', async () => {
      const folder = copyTestFolder();
      captureElementClip.mockResolvedValue({ ...inlineShot, fullPage: false, elementClip: { selector: 'main', box: { x: 0, y: 0, width: 740, height: 749 } } });
      const client = await connectForCopy(undefined, folder);

      const result = await client.callTool({ name: 'kangentic_browser_screenshot_element', arguments: { selector: 'main' } });

      const meta = result.structuredContent as { filePath: string };
      expect(path.dirname(meta.filePath)).toBe(folder);
      expect(meta.filePath).toMatch(/element-.*\.png$/);
    });

    it('copies a capture past the inline ceiling out of the inspected checkout, and names the copy', async () => {
      const folder = copyTestFolder();
      const elsewhere = copyTestFolder();
      const persisted = path.join(elsewhere, 'devtools-shots', 'shot.png');
      fs.mkdirSync(path.dirname(persisted), { recursive: true });
      fs.writeFileSync(persisted, PNG_BYTES);
      detectDevServerError.mockResolvedValue(null);
      const { base64: _unused, ...fields } = inlineShot;
      captureScreenshotWithBudget.mockResolvedValue({ ...fields, mode: 'file', filePath: persisted, fileUri: 'file:///unused', reason: 'over-inline-ceiling' });
      const client = await connectForCopy(undefined, folder);

      const result = await client.callTool({ name: 'kangentic_browser_screenshot', arguments: { format: 'png' } });

      const meta = result.structuredContent as { mode: string; filePath: string; reason: string };
      expect(meta).toMatchObject({ mode: 'file', reason: 'over-inline-ceiling' });
      expect(path.dirname(meta.filePath)).toBe(folder);
      expect(fs.readFileSync(meta.filePath).equals(PNG_BYTES)).toBe(true);
    });

    it('names no file when there is no copy folder (a remote project)', async () => {
      detectDevServerError.mockResolvedValue(null);
      captureScreenshotWithBudget.mockResolvedValue(inlineShot);
      const client = await connectForCopy(copyTestFolder());

      const result = await client.callTool({ name: 'kangentic_browser_screenshot', arguments: {} });

      expect(result.content).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'image' })]));
      expect(result.structuredContent).not.toHaveProperty('filePath');
      expect(result.structuredContent).not.toHaveProperty('location');
    });

    it('still returns the image when the copy cannot be written', async () => {
      const blocker = copyTestFolder();
      const blockerFile = path.join(blocker, 'not-a-directory');
      fs.writeFileSync(blockerFile, 'file');
      detectDevServerError.mockResolvedValue(null);
      captureScreenshotWithBudget.mockResolvedValue(inlineShot);
      const client = await connectForCopy(undefined, path.join(blockerFile, 'captures'));

      const result = await client.callTool({ name: 'kangentic_browser_screenshot', arguments: {} });

      expect(result.isError).toBeUndefined();
      expect(result.content).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'image' })]));
      expect(result.structuredContent).not.toHaveProperty('filePath');
    });

    it('names a jpeg copy with a .jpg extension', async () => {
      const folder = copyTestFolder();
      const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
      detectDevServerError.mockResolvedValue(null);
      captureScreenshotWithBudget.mockResolvedValue({
        ...inlineShot,
        format: 'jpeg' as const,
        base64: jpegBytes.toString('base64'),
        byteLength: jpegBytes.byteLength,
      });
      const client = await connectForCopy(undefined, folder);

      const result = await client.callTool({ name: 'kangentic_browser_screenshot', arguments: { format: 'jpeg' } });

      const meta = result.structuredContent as { mode: string; filePath: string };
      expect(meta.mode).toBe('inline');
      expect(meta.filePath).toMatch(/screenshot-.*\.jpg$/);
      expect(path.dirname(meta.filePath)).toBe(folder);
      expect(fs.readFileSync(meta.filePath).equals(jpegBytes)).toBe(true);
    });

    describe('a file-mode capture that gets no copy keeps its original path', () => {
      async function captureFileMode(originalPath: string, copyFolder: string) {
        detectDevServerError.mockResolvedValue(null);
        const { base64: _unused, ...fields } = inlineShot;
        captureScreenshotWithBudget.mockResolvedValue({ ...fields, mode: 'file', filePath: originalPath, fileUri: 'file:///original', reason: 'over-inline-ceiling' });
        const client = await connectForCopy(undefined, copyFolder);
        return client.callTool({ name: 'kangentic_browser_screenshot', arguments: { format: 'png' } });
      }

      it('when the file under devtools-shots is missing', async () => {
        const root = copyTestFolder();
        const copyFolder = path.join(root, 'copies-target');
        const missing = path.join(root, 'devtools-shots', 'gone.png');
        fs.mkdirSync(path.dirname(missing), { recursive: true });

        const result = await captureFileMode(missing, copyFolder);

        expect(result.isError).toBeUndefined();
        expect(result.structuredContent).toMatchObject({ mode: 'file', filePath: missing, fileUri: 'file:///original' });
        expect(fs.existsSync(copyFolder)).toBe(false);
      });

      it('when the real file is not under a devtools-shots folder', async () => {
        const root = copyTestFolder();
        const copyFolder = path.join(root, 'copies-target');
        const elsewhere = path.join(root, 'other-folder', 'shot.png');
        fs.mkdirSync(path.dirname(elsewhere), { recursive: true });
        fs.writeFileSync(elsewhere, PNG_BYTES);

        const result = await captureFileMode(elsewhere, copyFolder);

        expect(result.isError).toBeUndefined();
        expect(result.structuredContent).toMatchObject({ mode: 'file', filePath: elsewhere, fileUri: 'file:///original' });
        expect(fs.existsSync(copyFolder)).toBe(false);
      });
    });
  });

  describe('a folder that cannot be created reports save-failed', () => {
    let blockerDirectory: string;
    let unwritableFolder: string;

    beforeEach(() => {
      // A regular file in the way: a folder cannot be created beneath it.
      blockerDirectory = captureFolder();
      const blockerFile = path.join(blockerDirectory, 'not-a-directory');
      fs.writeFileSync(blockerFile, 'file');
      unwritableFolder = path.join(blockerFile, 'captures');
    });

    function expectSaveFailed(result: Awaited<ReturnType<Awaited<ReturnType<typeof connect>>['client']['callTool']>>): void {
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({ error: { kind: 'save-failed' } });
      const detail = (result.structuredContent as { error: { detail: string } }).error.detail;
      expect(detail).toContain('could not be written');
      fs.rmSync(blockerDirectory, { recursive: true, force: true });
    }

    it('screenshot', async () => {
      detectDevServerError.mockResolvedValue(null);
      captureScreenshotWithBudget.mockResolvedValue(inlineShot);
      const { client, close } = await connect(unwritableFolder);

      expectSaveFailed(await client.callTool({ name: 'kangentic_browser_screenshot', arguments: { saveToFile: true } }));
      await close();
    });

    it('screenshot_element', async () => {
      captureElementClip.mockResolvedValue({ ...inlineShot, fullPage: false, elementClip: { selector: 'main', box: { x: 0, y: 0, width: 1, height: 1 } } });
      const { client, close } = await connect(unwritableFolder);

      expectSaveFailed(await client.callTool({ name: 'kangentic_browser_screenshot_element', arguments: { selector: 'main', saveToFile: true } }));
      await close();
    });

    it('query_dom', async () => {
      getOuterHtml.mockResolvedValue('<html></html>');
      const { client, close } = await connect(unwritableFolder);

      expectSaveFailed(await client.callTool({ name: 'kangentic_browser_query_dom', arguments: { saveToFile: true } }));
      await close();
    });

    it('eval', async () => {
      runtimeEvaluate.mockResolvedValue({ value: 'x', error: null });
      const { client, close } = await connect(unwritableFolder);

      expectSaveFailed(await client.callTool({ name: 'kangentic_browser_eval', arguments: { expression: '"x"', saveToFile: true } }));
      await close();
    });
  });
});

describe('kangentic_browser_click: image-space coordinate mapping', () => {
  // coordSpace: 'image' maps a point off a full-viewport screenshot back to
  // the page. A screenshot scaled to fit the pane or a byte budget holds
  // fewer pixels than the page's own deviceScaleFactor implies, so the
  // mapping must divide by the CAPTURE's density when one is known, and only
  // fall back to the page's deviceScaleFactor when it is not.

  it('divides by the capture density rather than the page deviceScaleFactor when both are available', async () => {
    describeViewportCapture.mockResolvedValue({
      image: { width: 370, height: 375 },
      pixelsPerCssPixel: 0.5,
    });
    getLayoutMetrics.mockResolvedValue({
      viewportWidth: 740,
      viewportHeight: 749,
      deviceScaleFactor: 2,
      contentWidth: 740,
      contentHeight: 749,
    });
    const { client, close } = await connect();

    const result = await client.callTool({
      name: 'kangentic_browser_click',
      arguments: { x: 100, y: 200, coordSpace: 'image' },
    });

    expect(result.isError).toBeUndefined();
    // An explicit coordSpace is the agent saying how to read x/y, so no warning.
    expect(result.structuredContent).not.toHaveProperty('warning');
    // 100 / 0.5 and 200 / 0.5, never 100 / 2 and 200 / 2: dividing by the
    // page's deviceScaleFactor here would land the click on the wrong element.
    expect(pressAndRelease).toHaveBeenCalledExactlyOnceWith(fakeGuest, { x: 200, y: 400 }, 'left');
    // The density lookup itself is asked about THIS pane, never an unbounded
    // one - a null surface here would silently widen to the page's own
    // density instead of the capture's, which is exactly the bug this test
    // guards against one layer up.
    expect(describeViewportCapture).toHaveBeenCalledWith(fakeGuest, {
      widget: { width: 740, height: 749 },
      widgetSource: 'reported',
      displayScale: 1,
    });
    // The page's deviceScaleFactor is a fallback, not a second source to
    // average or prefer, so it is never even read once a capture density
    // answers the question.
    expect(getLayoutMetrics).not.toHaveBeenCalled();
    await close();
  });

  it('falls back to the page deviceScaleFactor when the capture reports no density', async () => {
    describeViewportCapture.mockResolvedValue(null);
    getLayoutMetrics.mockResolvedValue({
      viewportWidth: 740,
      viewportHeight: 749,
      deviceScaleFactor: 2,
      contentWidth: 740,
      contentHeight: 749,
    });
    const { client, close } = await connect();

    const result = await client.callTool({
      name: 'kangentic_browser_click',
      arguments: { x: 100, y: 200, coordSpace: 'image' },
    });

    expect(result.isError).toBeUndefined();
    expect(pressAndRelease).toHaveBeenCalledExactlyOnceWith(fakeGuest, { x: 50, y: 100 }, 'left');
    await close();
  });

  it('returns coord-mapping-failed and dispatches nothing when neither density is available', async () => {
    describeViewportCapture.mockResolvedValue(null);
    getLayoutMetrics.mockResolvedValue(null);
    const { client, close } = await connect();

    const result = await client.callTool({
      name: 'kangentic_browser_click',
      arguments: { x: 100, y: 200, coordSpace: 'image' },
    });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ error: { kind: 'coord-mapping-failed' } });
    expect(pressAndRelease).not.toHaveBeenCalled();
    await close();
  });

  it('warns how it read x/y when coordSpace is omitted, and still clicks at them as viewport pixels', async () => {
    // A point off a HiDPI screenshot read as viewport pixels lands somewhere
    // else, and a click on a modal's backdrop closes the modal (GitHub #820).
    // The click is unchanged, so a caller passing real viewport pixels keeps
    // working; the result says what happened.
    const { client, close } = await connect();

    const result = await client.callTool({ name: 'kangentic_browser_click', arguments: { x: 100, y: 200 } });

    expect(result.isError).toBeUndefined();
    expect(pressAndRelease).toHaveBeenCalledExactlyOnceWith(fakeGuest, { x: 100, y: 200 }, 'left');
    const structured = result.structuredContent as { warning?: string };
    expect(structured.warning).toContain('coordSpace: "image"');
    expect(structured.warning).toContain('pixelsPerCssPixel');
    // The text block is what most agents read, so the warning must be there too.
    expect(JSON.stringify(result.content)).toContain('coordSpace');
    await close();
  });

  it('carries no warning when coordSpace is viewport', async () => {
    const { client, close } = await connect();

    const result = await client.callTool({
      name: 'kangentic_browser_click',
      arguments: { x: 100, y: 200, coordSpace: 'viewport' },
    });

    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).not.toHaveProperty('warning');
    // A left click reads as it always did: no button field in the answer.
    expect(result.structuredContent).not.toHaveProperty('button');
    await close();
  });
});

describe('kangentic_browser_click button', () => {
  // Without the button reaching the press, a right-click is a left click, and
  // a component's context menu cannot be opened or checked at all.

  it('presses the right button at a point and says so', async () => {
    const { client, close } = await connect();

    const result = await client.callTool({
      name: 'kangentic_browser_click',
      arguments: { x: 100, y: 200, coordSpace: 'viewport', button: 'right' },
    });

    expect(result.isError).toBeUndefined();
    expect(pressAndRelease).toHaveBeenCalledExactlyOnceWith(fakeGuest, { x: 100, y: 200 }, 'right');
    expect(result.structuredContent).toMatchObject({ ok: true, button: 'right' });
    await close();
  });

  it('presses the right button on a selector', async () => {
    clickAtCenterOfSelector.mockResolvedValue(true);
    const { client, close } = await connect();

    const result = await client.callTool({
      name: 'kangentic_browser_click',
      arguments: { selector: '#card', button: 'right' },
    });

    expect(result.isError).toBeUndefined();
    expect(clickAtCenterOfSelector).toHaveBeenCalledExactlyOnceWith(fakeGuest, '#card', { strict: true }, 'right');
    expect(result.structuredContent).toMatchObject({ ok: true, button: 'right' });
    await close();
  });

  it('refuses a button that is not left, right or middle before driving', async () => {
    const { client, close } = await connect();

    const result = await client.callTool({
      name: 'kangentic_browser_click',
      arguments: { x: 1, y: 2, button: 'back' },
    });

    expect(result.isError).toBe(true);
    expect(pressAndRelease).not.toHaveBeenCalled();
    await close();
  });
});

describe('strict selector matching reaches every single-element tool (GitHub #820)', () => {
  // The counting runs in the page. What these pin is that each tool ASKS for
  // it by default and stops asking only when the agent says strict: false, so
  // a tool added to the family or refactored cannot quietly go back to acting
  // on whichever match came first.

  it('click asks for a strict match by default and a loose one when strict is false', async () => {
    clickAtCenterOfSelector.mockResolvedValue(true);
    const { client, close } = await connect();

    await client.callTool({ name: 'kangentic_browser_click', arguments: { selector: 'text="Save"' } });
    await client.callTool({ name: 'kangentic_browser_click', arguments: { selector: 'text="Save"', strict: false } });

    expect(clickAtCenterOfSelector).toHaveBeenNthCalledWith(1, fakeGuest, 'text="Save"', { strict: true }, 'left');
    expect(clickAtCenterOfSelector).toHaveBeenNthCalledWith(2, fakeGuest, 'text="Save"', { strict: false }, 'left');
    await close();
  });

  it('type, keypress, hover, drag, scroll, select_option and drop_files ask for a strict match by default', async () => {
    clickAtCenterOfSelector.mockResolvedValue(true);
    dispatchKeypress.mockResolvedValue(true);
    hoverSelector.mockResolvedValue(true);
    dragFromTo.mockResolvedValue(true);
    scrollBy.mockResolvedValue(true);
    getLayoutMetrics.mockResolvedValue(null);
    selectOptionOnSelector.mockResolvedValue({ ok: true, value: 'a' });
    dropFilesOnSelector.mockResolvedValue(true);
    const { client, close } = await connect();

    await client.callTool({ name: 'kangentic_browser_type', arguments: { text: 'x', selector: '#field' } });
    await client.callTool({ name: 'kangentic_browser_keypress', arguments: { keys: 'Enter', selector: '#field' } });
    await client.callTool({ name: 'kangentic_browser_hover', arguments: { selector: '#menu' } });
    await client.callTool({ name: 'kangentic_browser_drag', arguments: { fromSelector: '#a', toSelector: '#b' } });
    await client.callTool({ name: 'kangentic_browser_scroll', arguments: { selector: '#list', deltaY: 100 } });
    await client.callTool({ name: 'kangentic_browser_select_option', arguments: { selector: '#pick', value: 'a' } });
    await client.callTool({ name: 'kangentic_browser_drop_files', arguments: { selector: '#zone', paths: ['/tmp/a.txt'] } });

    expect(clickAtCenterOfSelector).toHaveBeenNthCalledWith(1, fakeGuest, '#field', { strict: true });
    expect(clickAtCenterOfSelector).toHaveBeenNthCalledWith(2, fakeGuest, '#field', { strict: true });
    expect(hoverSelector).toHaveBeenCalledWith(fakeGuest, '#menu', { strict: true });
    expect(dragFromTo).toHaveBeenCalledWith(fakeGuest, '#a', '#b', { steps: undefined, strict: true });
    expect(scrollBy).toHaveBeenCalledWith(fakeGuest, { selector: '#list', deltaX: undefined, deltaY: 100, strict: true });
    expect(selectOptionOnSelector).toHaveBeenCalledWith(fakeGuest, '#pick', { value: 'a', label: undefined, index: undefined }, { strict: true });
    expect(dropFilesOnSelector).toHaveBeenCalledWith(fakeGuest, '#zone', ['/tmp/a.txt'], { strict: true });
    await close();
  });

  it('type, keypress, hover, drag, scroll, select_option and drop_files pass strict: false through when the agent asks', async () => {
    clickAtCenterOfSelector.mockResolvedValue(true);
    dispatchKeypress.mockResolvedValue(true);
    hoverSelector.mockResolvedValue(true);
    dragFromTo.mockResolvedValue(true);
    scrollBy.mockResolvedValue(true);
    getLayoutMetrics.mockResolvedValue(null);
    selectOptionOnSelector.mockResolvedValue({ ok: true, value: 'a' });
    dropFilesOnSelector.mockResolvedValue(true);
    const { client, close } = await connect();

    await client.callTool({ name: 'kangentic_browser_type', arguments: { text: 'x', selector: '#field', strict: false } });
    await client.callTool({ name: 'kangentic_browser_keypress', arguments: { keys: 'Enter', selector: '#field', strict: false } });
    await client.callTool({ name: 'kangentic_browser_hover', arguments: { selector: '#menu', strict: false } });
    await client.callTool({ name: 'kangentic_browser_drag', arguments: { fromSelector: '#a', toSelector: '#b', strict: false } });
    await client.callTool({ name: 'kangentic_browser_scroll', arguments: { selector: '#list', deltaY: 100, strict: false } });
    await client.callTool({ name: 'kangentic_browser_select_option', arguments: { selector: '#pick', value: 'a', strict: false } });
    await client.callTool({ name: 'kangentic_browser_drop_files', arguments: { selector: '#zone', paths: ['/tmp/a.txt'], strict: false } });

    expect(clickAtCenterOfSelector).toHaveBeenNthCalledWith(1, fakeGuest, '#field', { strict: false });
    expect(clickAtCenterOfSelector).toHaveBeenNthCalledWith(2, fakeGuest, '#field', { strict: false });
    expect(hoverSelector).toHaveBeenCalledWith(fakeGuest, '#menu', { strict: false });
    expect(dragFromTo).toHaveBeenCalledWith(fakeGuest, '#a', '#b', { steps: undefined, strict: false });
    expect(scrollBy).toHaveBeenCalledWith(fakeGuest, { selector: '#list', deltaX: undefined, deltaY: 100, strict: false });
    expect(selectOptionOnSelector).toHaveBeenCalledWith(fakeGuest, '#pick', { value: 'a', label: undefined, index: undefined }, { strict: false });
    expect(dropFilesOnSelector).toHaveBeenCalledWith(fakeGuest, '#zone', ['/tmp/a.txt'], { strict: false });
    await close();
  });

  it('hands an ambiguous-selector refusal to the agent with its candidates, in both result blocks', async () => {
    const candidates = [
      { index: 0, tag: 'button', text: 'Save', id: null, role: null, ariaLabel: null, name: null, inDialog: false, topmost: false, box: { x: 10, y: 10, width: 60, height: 24 }, selector: 'html > body > form > button' },
      { index: 1, tag: 'button', text: 'Save', id: 'modal-save', role: null, ariaLabel: null, name: null, inDialog: true, topmost: true, box: { x: 300, y: 200, width: 60, height: 24 }, selector: '#modal-save' },
    ];
    vi.mocked(withGuest).mockResolvedValueOnce({
      ok: false,
      error: { kind: 'ambiguous-selector', detail: '2 visible elements match text="Save".', total: 2, candidates },
    });
    const { client, close } = await connect();

    const result = await client.callTool({ name: 'kangentic_browser_click', arguments: { selector: 'text="Save"' } });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ error: { kind: 'ambiguous-selector', total: 2, candidates } });
    expect(JSON.stringify(result.content)).toContain('#modal-save');
    await close();
  });
});

describe('kangentic_browser_keypress: an optional selector clicks first, in the same call', () => {
  // A key goes to whatever holds keyboard focus, and between an agent's calls
  // that is usually the user's terminal (task #720). The only configuration
  // that measured clean is the click and the key inside ONE call, which is what
  // the selector buys. The refusal of an unfocused key lives in `cdp.ts` and is
  // pinned in `browser-keyboard-focus.test.ts`.

  it('clicks the selector, THEN presses the key', async () => {
    clickAtCenterOfSelector.mockResolvedValue(true);
    dispatchKeypress.mockResolvedValue(true);
    const { client, close } = await connect();

    const result = await client.callTool({
      name: 'kangentic_browser_keypress',
      arguments: { keys: 'Escape', selector: '#demo-frame' },
    });

    expect(result.isError).toBeFalsy();
    expect(clickAtCenterOfSelector).toHaveBeenCalledWith(fakeGuest, '#demo-frame', { strict: true });
    expect(dispatchKeypress).toHaveBeenCalledWith(fakeGuest, 'Escape');
    expect(clickAtCenterOfSelector.mock.invocationCallOrder[0])
      .toBeLessThan(dispatchKeypress.mock.invocationCallOrder[0]);
    await close();
  });

  it('presses nothing when the selector matches nothing', async () => {
    clickAtCenterOfSelector.mockResolvedValue(false);
    const { client, close } = await connect();

    const result = await client.callTool({
      name: 'kangentic_browser_keypress',
      arguments: { keys: 'Escape', selector: '#missing' },
    });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('selector-not-found');
    expect(dispatchKeypress).not.toHaveBeenCalled();
    await close();
  });

  it('refuses an unparseable combo BEFORE clicking, so a typo in keys costs the page nothing', async () => {
    const { client, close } = await connect();

    const result = await client.callTool({
      name: 'kangentic_browser_keypress',
      arguments: { keys: 'Hyper+Enter', selector: '#demo-frame' },
    });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('unknown-key');
    expect(clickAtCenterOfSelector).not.toHaveBeenCalled();
    expect(withGuest).not.toHaveBeenCalled();
    await close();
  });

  it('clicks nothing without a selector', async () => {
    dispatchKeypress.mockResolvedValue(true);
    const { client, close } = await connect();

    const result = await client.callTool({ name: 'kangentic_browser_keypress', arguments: { keys: 'Enter' } });

    expect(result.isError).toBeFalsy();
    expect(clickAtCenterOfSelector).not.toHaveBeenCalled();
    expect(dispatchKeypress).toHaveBeenCalledWith(fakeGuest, 'Enter');
    await close();
  });
});

describe('argument guards that live only in the tool body', () => {
  // These two refusals are pure argument validation between zod and the
  // driver, so nothing else in the tree covers them: zod accepts the shape and
  // the primitive is never reached. Both were verified live once; without a
  // test a refactor silently turns them into a no-op drive.

  it('scroll refuses a zero delta instead of dispatching a wheel that does nothing', async () => {
    const { client, close } = await connect();

    const result = await client.callTool({ name: 'kangentic_browser_scroll', arguments: {} });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('invalid-scroll');
    expect(scrollBy).not.toHaveBeenCalled();
    await close();
  });

  it('select_option refuses when no option is named, rather than picking one', async () => {
    // value / label / index are each optional, so zod accepts a call that
    // identifies nothing. Guessing (the first option, say) would silently
    // change a form the agent never chose to change.
    const { client, close } = await connect();

    const result = await client.callTool({
      name: 'kangentic_browser_select_option',
      arguments: { selector: '#country' },
    });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('missing-target');
    expect(selectOptionOnSelector).not.toHaveBeenCalled();
    await close();
  });
});

describe('kangentic_browser_set_viewport: validation and set-vs-reset routing', () => {
  it('routes a sized call to applyViewport, carrying the caller session as the owner', async () => {
    const { client, close } = await connect();

    await client.callTool({
      name: 'kangentic_browser_set_viewport',
      arguments: { width: 1920, height: 1080, zoom: 0.4 },
    });

    expect(clearViewport).not.toHaveBeenCalled();
    expect(applyViewport).toHaveBeenCalledTimes(1);
    const [, , request] = applyViewport.mock.calls[0] as unknown as [unknown, unknown, Record<string, unknown>];
    expect(request).toMatchObject({ width: 1920, height: 1080, zoom: 0.4 });
    await close();
  });

  it('routes reset to clearViewport and never to the set path', async () => {
    const { client, close } = await connect();

    await client.callTool({ name: 'kangentic_browser_set_viewport', arguments: { reset: true } });

    expect(clearViewport).toHaveBeenCalledTimes(1);
    expect(applyViewport).not.toHaveBeenCalled();
    await close();
  });

  it('reset wins over a width in the same call, rather than doing both', async () => {
    const { client, close } = await connect();

    await client.callTool({
      name: 'kangentic_browser_set_viewport',
      arguments: { reset: true, width: 1920 },
    });

    expect(clearViewport).toHaveBeenCalledTimes(1);
    expect(applyViewport).not.toHaveBeenCalled();
    await close();
  });

  it('refuses an out-of-range dimension without reaching the guest', async () => {
    // The handler validates as well as zod, because a value that arrives as a
    // fraction or NaN becomes a compositor surface rather than an error, and
    // the failure then looks like a broken page rather than a bad argument.
    const { client, close } = await connect();

    const result = await client.callTool({
      name: 'kangentic_browser_set_viewport',
      arguments: { width: 99999 },
    });

    expect(applyViewport).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    await close();
  });
});

describe('kangentic_browser_throttle: validation, tier and set-vs-reset routing', () => {
  it('routes a throttle to applyThrottle at the interact tier, passing every axis', async () => {
    const { client, close } = await connect();

    await client.callTool({
      name: 'kangentic_browser_throttle',
      arguments: { network: 'slow-4g', cpuSlowdown: 6, delays: [{ urlContains: '/kangentic/a/', delayMs: 1500 }] },
    });

    expect(clearThrottle).not.toHaveBeenCalled();
    expect(applyThrottle).toHaveBeenCalledTimes(1);
    const [, request] = applyThrottle.mock.calls[0] as unknown as [unknown, Record<string, unknown>];
    expect(request).toMatchObject({
      network: 'slow-4g',
      cpuSlowdown: 6,
      delays: [{ urlContains: '/kangentic/a/', delayMs: 1500 }],
    });
    const [options] = vi.mocked(withGuest).mock.calls[0] as unknown as [{ capability: string }];
    expect(options.capability).toBe('interact');
    await close();
  });

  it('routes reset to clearThrottle and never to the set path', async () => {
    const { client, close } = await connect();

    await client.callTool({ name: 'kangentic_browser_throttle', arguments: { reset: true, cpuSlowdown: 4 } });

    expect(clearThrottle).toHaveBeenCalledTimes(1);
    expect(applyThrottle).not.toHaveBeenCalled();
    await close();
  });

  it('refuses an out-of-range value without reaching the guest', async () => {
    const { client, close } = await connect();

    const result = await client.callTool({
      name: 'kangentic_browser_throttle',
      arguments: { delays: [{ urlContains: 'x', delayMs: 600000 }] },
    });

    expect(applyThrottle).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    await close();
  });

  // The third argument is the owner a later session end uses to lift the
  // throttle, so it must be the caller's own session id, and null (not
  // undefined) for a caller with no session.
  it('hands applyThrottle the caller session id as the throttle owner', async () => {
    const { client, close } = await connect(undefined, undefined, 'mock-session-1');

    await client.callTool({ name: 'kangentic_browser_throttle', arguments: { cpuSlowdown: 4 } });

    expect(applyThrottle).toHaveBeenCalledTimes(1);
    expect(applyThrottle.mock.calls[0][2]).toBe('mock-session-1');
    await close();
  });

  it('hands applyThrottle a null owner when the caller has no session', async () => {
    const { client, close } = await connect();

    await client.callTool({ name: 'kangentic_browser_throttle', arguments: { cpuSlowdown: 4 } });

    expect(applyThrottle).toHaveBeenCalledTimes(1);
    expect(applyThrottle.mock.calls[0][2]).toBeNull();
    await close();
  });
});

describe('kangentic_browser_network: throttle field', () => {
  const inForce: ThrottleInForce = { network: null, cpuSlowdown: 6, delays: [] };

  // An agent reading durations under a throttle it forgot about draws a wrong
  // conclusion, so the result says so whenever one is in force.
  it('carries the throttle in force alongside the requests', async () => {
    describeThrottle.mockReturnValueOnce(inForce);
    const { client, close } = await connect();

    const result = await client.callTool({ name: 'kangentic_browser_network', arguments: {} });

    expect(describeThrottle).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result)).toContain('"cpuSlowdown":6');
    await close();
  });

  it('omits the throttle key entirely when nothing is throttled', async () => {
    describeThrottle.mockReturnValueOnce(null);
    const { client, close } = await connect();

    const result = await client.callTool({ name: 'kangentic_browser_network', arguments: {} });

    expect(describeThrottle).toHaveBeenCalledTimes(1);
    expect(result.isError).not.toBe(true);
    expect(JSON.stringify(result)).toContain('"requests"');
    expect(JSON.stringify(result)).not.toContain('throttle');
    await close();
  });
});

// The driver says once per detach that the page was reset, so whatever this call answers has to
// carry it: an agent that misses it reads an empty console or network list as the page's own.
describe("the driver's note reaches the agent whatever the tool answers", () => {
  const NOTE = 'The page was reset when the user took it.';
  const shot = {
    mode: 'inline' as const,
    format: 'png' as const,
    base64: 'aGk=',
    byteLength: 2,
    width: 740,
    height: 749,
    viewportWidth: 740,
    viewportHeight: 749,
    deviceScaleFactor: 1,
    metricsAvailable: true,
    pixelsPerCssPixel: 1,
    scale: 1,
    fullPage: false,
    elementClip: null,
    retries: 0,
    note: null,
  };
  const noHistoryGuest = { navigationHistory: { canGoBack: () => false, canGoForward: () => false } };

  interface NoteCase {
    answer: string;
    tool: string;
    input: Record<string, unknown>;
    errorKind?: string;
    arrange: () => void;
  }

  const successes: NoteCase[] = [
    { answer: 'console entries', tool: 'console', input: {}, arrange: () => { vi.mocked(getConsoleEntries).mockReturnValue([]); } },
    { answer: 'a click', tool: 'click', input: { selector: '#go' }, arrange: () => { clickAtCenterOfSelector.mockResolvedValue(true); } },
    { answer: 'a screenshot', tool: 'screenshot', input: {}, arrange: () => { captureScreenshotWithBudget.mockResolvedValue(shot); } },
    { answer: 'an element screenshot', tool: 'screenshot_element', input: { selector: 'main' }, arrange: () => { captureElementClip.mockResolvedValue(shot); } },
    { answer: 'a DOM read', tool: 'query_dom', input: {}, arrange: () => { getOuterHtml.mockResolvedValue('<p></p>'); } },
    { answer: 'a query of all', tool: 'query_all', input: { selector: 'p' }, arrange: () => { vi.mocked(queryAllElements).mockResolvedValue({ value: { total: 0, elements: [] }, error: null } as never); } },
    { answer: 'an eval value', tool: 'eval', input: { expression: '42' }, arrange: () => { runtimeEvaluate.mockResolvedValue({ value: 42, error: null }); } },
  ];

  const errors: NoteCase[] = [
    { answer: 'query_dom finding nothing', tool: 'query_dom', input: { selector: '#no' }, errorKind: 'selector-not-found', arrange: () => { getOuterHtml.mockResolvedValue(null); } },
    { answer: 'bounding_box finding nothing', tool: 'bounding_box', input: { selector: '#no' }, errorKind: 'selector-not-found', arrange: () => { vi.mocked(getBoundingBox).mockResolvedValue(null); } },
    { answer: 'click finding nothing', tool: 'click', input: { selector: '#no' }, errorKind: 'selector-not-found', arrange: () => { clickAtCenterOfSelector.mockResolvedValue(false); } },
    { answer: 'click with no target', tool: 'click', input: {}, errorKind: 'missing-target', arrange: () => {} },
    {
      answer: 'click with no capture density',
      tool: 'click',
      input: { x: 1, y: 1, coordSpace: 'image' },
      errorKind: 'coord-mapping-failed',
      arrange: () => { describeViewportCapture.mockResolvedValue(null); getLayoutMetrics.mockResolvedValue(null); },
    },
    { answer: 'type finding nothing', tool: 'type', input: { selector: '#no', text: 'a' }, errorKind: 'selector-not-found', arrange: () => { clickAtCenterOfSelector.mockResolvedValue(false); } },
    { answer: 'keypress finding nothing', tool: 'keypress', input: { selector: '#no', keys: 'Enter' }, errorKind: 'selector-not-found', arrange: () => { clickAtCenterOfSelector.mockResolvedValue(false); } },
    { answer: 'keypress of a key that was not sent', tool: 'keypress', input: { keys: 'Enter' }, errorKind: 'unknown-key', arrange: () => { dispatchKeypress.mockResolvedValue(false); } },
    { answer: 'drag finding nothing', tool: 'drag', input: { fromSelector: '#a', toSelector: '#b' }, errorKind: 'selector-not-found', arrange: () => { dragFromTo.mockResolvedValue(false); } },
    { answer: 'hover finding nothing', tool: 'hover', input: { selector: '#no' }, errorKind: 'selector-not-found', arrange: () => { hoverSelector.mockResolvedValue(false); } },
    { answer: 'scroll finding nothing', tool: 'scroll', input: { selector: '#no', deltaY: 10 }, errorKind: 'selector-not-found', arrange: () => { scrollBy.mockResolvedValue(false); } },
    { answer: 'drop_files finding nothing', tool: 'drop_files', input: { selector: '#no', paths: ['a.txt'] }, errorKind: 'selector-not-found', arrange: () => { dropFilesOnSelector.mockResolvedValue(false); } },
    { answer: 'history with nowhere to go', tool: 'history', input: { direction: 'back' }, errorKind: 'no-history', arrange: () => {} },
    { answer: 'a dev-server overlay', tool: 'screenshot', input: {}, errorKind: 'dev-server-error', arrange: () => { detectDevServerError.mockResolvedValue({ kind: 'vite', message: 'broken', file: null }); } },
    { answer: 'a screenshot with no data', tool: 'screenshot', input: {}, errorKind: 'screenshot-failed', arrange: () => { captureScreenshotWithBudget.mockResolvedValue(null); } },
    { answer: 'an element screenshot with no data', tool: 'screenshot_element', input: { selector: 'main' }, errorKind: 'screenshot-failed', arrange: () => { captureElementClip.mockResolvedValue(null); } },
    { answer: 'an element screenshot finding nothing', tool: 'screenshot_element', input: { selector: '#no' }, errorKind: 'selector-not-found', arrange: () => { captureElementClip.mockResolvedValue({ error: 'selector-not-found' }); } },
    { answer: 'query_all failing in the page', tool: 'query_all', input: { selector: 'p' }, errorKind: 'evaluate-failed', arrange: () => { vi.mocked(queryAllElements).mockResolvedValue({ value: null, error: 'boom' } as never); } },
    { answer: 'query_all with no result', tool: 'query_all', input: { selector: 'p' }, errorKind: 'query-failed', arrange: () => { vi.mocked(queryAllElements).mockResolvedValue({ value: null, error: null } as never); } },
    { answer: 'eval failing in the page', tool: 'eval', input: { expression: 'x' }, errorKind: 'evaluate-failed', arrange: () => { runtimeEvaluate.mockResolvedValue({ value: null, error: 'boom' }); } },
    ...['not-a-select', 'no-match', 'selector-not-found'].map((reason) => ({
      answer: `select_option refusing with ${reason}`,
      tool: 'select_option',
      input: { selector: '#s', value: 'a' },
      errorKind: reason,
      arrange: () => { selectOptionOnSelector.mockResolvedValue({ ok: false, reason }); },
    })),
  ];

  beforeEach(() => {
    detectDevServerError.mockReset();
    detectDevServerError.mockResolvedValue(null);
    vi.mocked(withGuest).mockImplementation(async (_options, fn) => ({ ok: true, data: await fn(fakeGuest, fakeEntry), note: NOTE }));
  });

  async function call(tool: string, input: Record<string, unknown>, captureDirectory?: string) {
    const { client, close } = await connect(captureDirectory);
    const result = await client.callTool({ name: `kangentic_browser_${tool}`, arguments: input });
    await close();
    return result;
  }

  function expectNote(result: Awaited<ReturnType<typeof call>>): void {
    expect(result.structuredContent).toMatchObject({ pageControlNote: NOTE });
    expect(result.content).toEqual(expect.arrayContaining([{ type: 'text', text: NOTE }]));
  }

  it.each(successes)('on $answer', async ({ tool, input, arrange }) => {
    arrange();

    const result = await call(tool, input);

    expect(result.isError).toBeUndefined();
    expectNote(result);
  });

  it.each(errors)('on $answer', async ({ tool, input, errorKind, arrange }) => {
    if (tool === 'history') {
      vi.mocked(withGuest).mockImplementation(async (_options, fn) => ({ ok: true, data: await fn(noHistoryGuest as never, fakeEntry), note: NOTE }));
    }
    arrange();

    const result = await call(tool, input);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ error: { kind: errorKind } });
    expectNote(result);
  });

  it.each([
    { tool: 'query_dom', input: {} },
    { tool: 'eval', input: { expression: '"x"' } },
  ])('on a $tool answer written to a file', async ({ tool, input }) => {
    getOuterHtml.mockResolvedValue('<p></p>');
    runtimeEvaluate.mockResolvedValue({ value: 'x', error: null });
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-browser-note-'));

    const result = await call(tool, { ...input, saveToFile: true }, folder);

    expect(result.structuredContent).toMatchObject({ filePath: expect.any(String) });
    expectNote(result);
    fs.rmSync(folder, { recursive: true, force: true });
  });

  it('on a history move that answers with the address', async () => {
    const guest = {
      navigationHistory: { canGoBack: () => true, goBack: () => undefined },
      once: (_event: string, done: () => void) => done(),
      off: () => undefined,
      getURL: () => 'http://localhost:5173/',
    };
    vi.mocked(withGuest).mockImplementation(async (_options, fn) => ({ ok: true, data: await fn(guest as never, fakeEntry), note: NOTE }));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const result = await call('history', { direction: 'back' });

      expect(result.isError).toBeUndefined();
      expectNote(result);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { tool: 'screenshot', input: {} },
    { tool: 'screenshot_element', input: { selector: 'main' } },
    { tool: 'query_dom', input: {} },
    { tool: 'eval', input: { expression: '"x"' } },
  ])('on a $tool capture that could not be written', async ({ tool, input }) => {
    captureScreenshotWithBudget.mockResolvedValue(shot);
    captureElementClip.mockResolvedValue(shot);
    getOuterHtml.mockResolvedValue('<p></p>');
    runtimeEvaluate.mockResolvedValue({ value: 'x', error: null });
    // A regular file in the way: a folder cannot be created beneath it.
    const blockerDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-browser-note-'));
    const blockerFile = path.join(blockerDirectory, 'not-a-directory');
    fs.writeFileSync(blockerFile, 'file');

    const result = await call(tool, { ...input, saveToFile: true }, path.join(blockerFile, 'captures'));

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ error: { kind: 'save-failed' } });
    expectNote(result);
    fs.rmSync(blockerDirectory, { recursive: true, force: true });
  });
});

describe('kangentic_browser_wait: a page too busy to be made ready', () => {
  const unready = { ok: false as const, error: { kind: 'page-not-answering' as const, detail: 'busy' } };

  it('counts it as an unmatched poll and finds the match on a later one', async () => {
    getOuterHtml.mockResolvedValue('<div id="target">ready</div>');
    vi.mocked(withGuest).mockResolvedValueOnce(unready);
    const { client, close } = await connect();

    const result = await client.callTool({
      name: 'kangentic_browser_wait',
      arguments: { selector: '#target', timeoutMs: 5000, intervalMs: 1 },
    });

    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ matched: true });
    expect(vi.mocked(withGuest)).toHaveBeenCalledTimes(2);
    await close();
  });

  it('reports its own timeout when every poll is answered that way', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      vi.mocked(withGuest).mockResolvedValue(unready);
      const { client, close } = await connect();

      const call = client.callTool({ name: 'kangentic_browser_wait', arguments: { selector: '#never', timeoutMs: 5000 } });
      await vi.waitFor(() => expect(vi.mocked(withGuest)).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(5000);
      const result = await call;

      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({ matched: false, timedOutAfterMs: 5000 });
      await close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps what an early poll said about the page when a later poll fails', async () => {
    vi.mocked(withGuest)
      .mockResolvedValueOnce({ ok: true, data: { matched: false }, note: 'the user has this page' })
      .mockResolvedValueOnce({ ok: false, error: { kind: 'surface-gone', detail: 'closed' } });
    const { client, close } = await connect();

    const result = await client.callTool({
      name: 'kangentic_browser_wait',
      arguments: { selector: '#target', timeoutMs: 5000, intervalMs: 1 },
    });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ error: { kind: 'surface-gone' }, pageControlNote: 'the user has this page' });
    await close();
  });
});
