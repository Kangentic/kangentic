/**
 * Unit tests for browser throttling: the REAL cdp.ts helpers and the real
 * throttle.ts that sits on them, against a spying fake debugger.
 *
 * What a user loses if these go: an agent reproducing a slow visitor (the
 * kangentic.com #192 race) gets a throttle Chromium never received, or worse,
 * a request the interception paused and nothing ever sent on, which hangs the
 * user's page with nothing on screen to say why. The "every paused request is
 * continued" cases are the load-bearing ones.
 *
 * Tier: Unit (vitest; the debugger is a spy, no Electron).
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebContents } from 'electron';

const guestsById = new Map<number, WebContents>();

vi.mock('electron', () => ({
  webContents: { fromId: (id: number) => guestsById.get(id) },
}));

import {
  attachDebugger,
  detachDebugger,
  fetchPatternForSubstring,
  getConsoleEntries,
  getNetworkEntries,
  getThrottleState,
  setCpuThrottlingRate,
  setRequestHolds,
} from '../../src/main/browser/cdp/cdp';
import {
  applyThrottle,
  clearThrottle,
  describeThrottle,
  releaseThrottlesForSession,
  resolveNetworkConditions,
} from '../../src/main/browser/throttle';
import {
  forgetThrottleOwner,
  resetThrottleStore,
  webContentsIdsWithThrottleForSession,
} from '../../src/main/browser/throttle-store';

interface SentCommand {
  method: string;
  params: Record<string, unknown> | undefined;
  /** Empty for the page's own session. */
  sessionId: string;
}

let nextGuestId = 100;

/**
 * `refuse` names a method refused on every session, or `<sessionId>:<method>`
 * for one refused on one frame's session only.
 */
function fakeGuest(options: { refuse?: string[]; neverAnswer?: string[] } = {}) {
  const sent: SentCommand[] = [];
  const listeners: Record<string, ((...args: never[]) => void)[]> = {};
  const id = nextGuestId++;
  const guest = {
    id,
    isDestroyed: () => false,
    debugger: {
      attach: vi.fn(),
      detach: vi.fn(),
      sendCommand: vi.fn((method: string, params?: Record<string, unknown>, sessionId?: string) => {
        sent.push({ method, params, sessionId: sessionId ?? '' });
        const refused =
          options.refuse?.includes(method) || (sessionId ? options.refuse?.includes(`${sessionId}:${method}`) : false);
        if (refused) return Promise.reject(new Error('refused'));
        if (sessionId && options.neverAnswer?.includes(`${sessionId}:${method}`)) return new Promise(() => {});
        return Promise.resolve({});
      }),
      on: (event: string, handler: (...args: never[]) => void) => {
        (listeners[event] ??= []).push(handler);
      },
      removeListener: () => {},
    },
  };
  const webContents = guest as unknown as WebContents;
  guestsById.set(id, webContents);
  return {
    sent,
    guest: webContents,
    /** Commands sent after attach, without the domain enables. */
    commands: (method: string, sessionId?: string) =>
      sent.filter((entry) => entry.method === method && (sessionId === undefined || entry.sessionId === sessionId)),
    /** Every command sent to one frame session, in order. */
    frameMethods: (sessionId: string) => sent.filter((entry) => entry.sessionId === sessionId).map((entry) => entry.method),
    emit: (method: string, params: unknown, sessionId = '') => {
      for (const handler of listeners.message ?? []) {
        (handler as unknown as (event: unknown, method: string, params: unknown, sessionId: string) => void)(
          {},
          method,
          params,
          sessionId,
        );
      }
    },
    fireDetach: () => {
      for (const handler of listeners.detach ?? []) {
        (handler as unknown as (event: unknown, reason: string) => void)({}, 'target closed');
      }
    },
  };
}

/** Settle pending promises, and run the zero-delay timer a frame's setup is
 *  deferred to, under real or fake timers alike. */
async function flush(): Promise<void> {
  for (let index = 0; index < 30; index += 1) await Promise.resolve();
  if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
  else await new Promise((resolve) => setTimeout(resolve, 0));
  for (let index = 0; index < 30; index += 1) await Promise.resolve();
}

beforeEach(() => {
  resetThrottleStore();
  guestsById.clear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('network throttling', () => {
  it('sends DevTools Slow 4G numbers and reports the preset by name', async () => {
    const fake = fakeGuest();
    attachDebugger(fake.guest);
    const outcome = await applyThrottle(fake.guest, { network: 'slow-4g' }, 'session-a');
    expect(fake.commands('Network.emulateNetworkConditions').at(-1)?.params).toEqual({
      offline: false,
      latency: 562.5,
      downloadThroughput: 180000,
      uploadThroughput: 84375,
    });
    expect(outcome.inForce.network).toEqual({
      preset: 'slow-4g',
      offline: false,
      latencyMs: 562.5,
      downloadKbps: 1440,
      uploadKbps: 675,
    });
  });

  it('adjusts the profile in force when no preset is named, and calls it custom', async () => {
    const fake = fakeGuest();
    attachDebugger(fake.guest);
    await applyThrottle(fake.guest, { network: 'fast-4g' }, null);
    const outcome = await applyThrottle(fake.guest, { latencyMs: 1000 }, null);
    expect(fake.commands('Network.emulateNetworkConditions').at(-1)?.params).toEqual({
      offline: false,
      latency: 1000,
      downloadThroughput: 1012500,
      uploadThroughput: 168750,
    });
    expect(outcome.inForce.network?.preset).toBe('custom');
  });

  it('lifts with the no-throttle payload, and sends nothing when nothing was set', async () => {
    const fake = fakeGuest();
    attachDebugger(fake.guest);
    await applyThrottle(fake.guest, { network: 'none' }, null);
    expect(fake.commands('Network.emulateNetworkConditions')).toHaveLength(0);
    await applyThrottle(fake.guest, { network: 'offline' }, null);
    const outcome = await applyThrottle(fake.guest, { network: 'none' }, null);
    expect(fake.commands('Network.emulateNetworkConditions').at(-1)?.params).toEqual({
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    });
    expect(outcome.inForce.network).toBeNull();
  });

  it('leaves the network alone when the request names no network field', () => {
    expect(resolveNetworkConditions({ cpuSlowdown: 4 }, null)).toBeUndefined();
  });
});

describe('CPU slowdown', () => {
  it('sends the rate, keeps the network axis, and lifts with 1', async () => {
    const fake = fakeGuest();
    attachDebugger(fake.guest);
    await applyThrottle(fake.guest, { network: 'slow-4g' }, null);
    const outcome = await applyThrottle(fake.guest, { cpuSlowdown: 6 }, null);
    expect(fake.commands('Emulation.setCPUThrottlingRate').at(-1)?.params).toEqual({ rate: 6 });
    expect(outcome.inForce.network?.preset).toBe('slow-4g');
    expect(outcome.inForce.cpuSlowdown).toBe(6);
    await applyThrottle(fake.guest, { cpuSlowdown: 1 }, null);
    expect(fake.commands('Emulation.setCPUThrottlingRate').at(-1)?.params).toEqual({ rate: 1 });
  });

  it('throws when Chromium refuses, so the agent is never told a throttle it does not have', async () => {
    const fake = fakeGuest({ refuse: ['Emulation.setCPUThrottlingRate'] });
    attachDebugger(fake.guest);
    await expect(applyThrottle(fake.guest, { cpuSlowdown: 4 }, null)).rejects.toThrow(/refused the CPU slowdown/);
    expect(getThrottleState(fake.guest)?.cpuThrottlingRate).toBe(1);
  });
});

describe('request holds', () => {
  it('escapes Fetch wildcards so the text matches literally', () => {
    expect(fetchPatternForSubstring('/kangentic/a/')).toBe('*/kangentic/a/*');
    expect(fetchPatternForSubstring('a*b?c\\d')).toBe('*a\\*b\\?c\\\\d*');
  });

  it('enables Fetch at the Request stage with one pattern per rule', async () => {
    const fake = fakeGuest();
    attachDebugger(fake.guest);
    await applyThrottle(fake.guest, { delays: [{ urlContains: '/kangentic/a/', delayMs: 1500 }] }, null);
    expect(fake.commands('Fetch.enable').at(-1)?.params).toEqual({
      patterns: [{ urlPattern: '*/kangentic/a/*', requestStage: 'Request' }],
    });
  });

  it('continues a matching request only after its delay', async () => {
    vi.useFakeTimers();
    const fake = fakeGuest();
    attachDebugger(fake.guest);
    await applyThrottle(fake.guest, { delays: [{ urlContains: '/kangentic/a/', delayMs: 1500 }] }, null);
    fake.emit('Fetch.requestPaused', { requestId: 'r1', request: { url: 'https://example.test/kangentic/a/board.json' } });
    await vi.advanceTimersByTimeAsync(1499);
    expect(fake.commands('Fetch.continueRequest')).toHaveLength(0);
    expect(getThrottleState(fake.guest)?.heldNow).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fake.commands('Fetch.continueRequest').map((entry) => entry.params)).toEqual([{ requestId: 'r1' }]);
    expect(getThrottleState(fake.guest)).toMatchObject({ heldNow: 0, heldTotal: 1 });
  });

  it('continues a paused request no rule matches at once', async () => {
    const fake = fakeGuest();
    attachDebugger(fake.guest);
    await applyThrottle(fake.guest, { delays: [{ urlContains: '/kangentic/a/', delayMs: 1500 }] }, null);
    fake.emit('Fetch.requestPaused', { requestId: 'r2', request: { url: 'https://example.test/other.js' } });
    await flush();
    expect(fake.commands('Fetch.continueRequest').map((entry) => entry.params)).toEqual([{ requestId: 'r2' }]);
  });

  it('a lift sends every held request on at once, then disables Fetch', async () => {
    vi.useFakeTimers();
    const fake = fakeGuest();
    attachDebugger(fake.guest);
    await applyThrottle(fake.guest, { delays: [{ urlContains: 'board', delayMs: 60000 }] }, null);
    fake.emit('Fetch.requestPaused', { requestId: 'r3', request: { url: 'https://example.test/board.json' } });
    const outcome = await applyThrottle(fake.guest, { delays: [] }, null);
    await flush();
    const methods = fake.sent.map((entry) => entry.method);
    expect(methods.indexOf('Fetch.continueRequest')).toBeLessThan(methods.indexOf('Fetch.disable'));
    expect(outcome.inForce.delays).toEqual([]);
    await vi.advanceTimersByTimeAsync(60000);
    expect(fake.commands('Fetch.continueRequest')).toHaveLength(1);
  });

  it('a failed continue does not throw out of the listener', async () => {
    vi.useFakeTimers();
    const fake = fakeGuest({ refuse: ['Fetch.continueRequest'] });
    attachDebugger(fake.guest);
    await applyThrottle(fake.guest, { delays: [{ urlContains: 'x', delayMs: 10 }] }, null);
    fake.emit('Fetch.requestPaused', { requestId: 'r4', request: { url: 'https://example.test/x' } });
    await expect(vi.advanceTimersByTimeAsync(10)).resolves.not.toThrow();
  });

  it('a detach clears the hold timers', async () => {
    vi.useFakeTimers();
    const fake = fakeGuest();
    attachDebugger(fake.guest);
    await applyThrottle(fake.guest, { delays: [{ urlContains: 'x', delayMs: 1000 }] }, null);
    fake.emit('Fetch.requestPaused', { requestId: 'r5', request: { url: 'https://example.test/x' } });
    fake.fireDetach();
    await vi.advanceTimersByTimeAsync(1000);
    expect(fake.commands('Fetch.continueRequest')).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('detachDebugger clears the hold timers too', async () => {
    vi.useFakeTimers();
    const fake = fakeGuest();
    attachDebugger(fake.guest);
    await applyThrottle(fake.guest, { delays: [{ urlContains: 'x', delayMs: 1000 }] }, null);
    fake.emit('Fetch.requestPaused', { requestId: 'r6', request: { url: 'https://example.test/x' } });
    detachDebugger(fake.guest);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('iframes', () => {
  // The #192 page: the demo runs in a cross-site iframe, its own CDP target,
  // so a throttle sent to the page alone never reached the board files.

  it('attaches frames while a throttle is in force, and lets them go once nothing is', async () => {
    const fake = fakeGuest();
    attachDebugger(fake.guest);
    await applyThrottle(fake.guest, { cpuSlowdown: 4 }, null);
    expect(fake.commands('Target.setAutoAttach', '').at(-1)?.params).toMatchObject({
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
    });
    fake.emit('Target.attachedToTarget', { sessionId: 'frame-1', targetInfo: { type: 'iframe' } });
    await flush();
    expect(getThrottleState(fake.guest)?.frameCount).toBe(1);
    await clearThrottle(fake.guest);
    expect(fake.commands('Target.setAutoAttach', '').at(-1)?.params).toMatchObject({ autoAttach: false });
    expect(fake.commands('Target.detachFromTarget').map((entry) => entry.params)).toEqual([{ sessionId: 'frame-1' }]);
    expect(getThrottleState(fake.guest)?.frameCount).toBe(0);
  });

  it('gives a new frame every throttle in force on its own session, then resumes it', async () => {
    const fake = fakeGuest();
    attachDebugger(fake.guest);
    await applyThrottle(
      fake.guest,
      { network: 'slow-4g', cpuSlowdown: 6, delays: [{ urlContains: '/kangentic/a/', delayMs: 1500 }] },
      null,
    );
    fake.emit('Target.attachedToTarget', { sessionId: 'frame-1', targetInfo: { type: 'iframe' } });
    await flush();
    expect(fake.frameMethods('frame-1')).toEqual([
      'Network.enable',
      'Console.enable',
      'Network.emulateNetworkConditions',
      'Emulation.setCPUThrottlingRate',
      'Fetch.enable',
      'Target.setAutoAttach',
      'Runtime.runIfWaitingForDebugger',
    ]);
    expect(fake.commands('Fetch.enable', 'frame-1')[0]?.params).toEqual({
      patterns: [{ urlPattern: '*/kangentic/a/*', requestStage: 'Request' }],
    });
  });

  it('resumes a frame even when its setup is refused, so it never hangs paused', async () => {
    const fake = fakeGuest({ refuse: ['frame-1:Fetch.enable', 'frame-1:Network.enable'] });
    attachDebugger(fake.guest);
    await applyThrottle(fake.guest, { delays: [{ urlContains: 'x', delayMs: 10 }] }, null);
    fake.emit('Target.attachedToTarget', { sessionId: 'frame-1', targetInfo: { type: 'iframe' } });
    await flush();
    expect(fake.frameMethods('frame-1').at(-1)).toBe('Runtime.runIfWaitingForDebugger');
  });

  it('sends nothing to a frame from inside the event that announces it', async () => {
    // Measured on Electron 45: sent from inside that event, the frames stayed
    // paused and the #192 page never finished loading.
    const fake = fakeGuest();
    attachDebugger(fake.guest);
    await applyThrottle(fake.guest, { cpuSlowdown: 4 }, null);
    fake.emit('Target.attachedToTarget', { sessionId: 'frame-1', targetInfo: { type: 'iframe' } });
    expect(fake.frameMethods('frame-1')).toEqual([]);
    await flush();
    expect(fake.frameMethods('frame-1')).toContain('Runtime.runIfWaitingForDebugger');
  });

  it('forgets a frame inside a frame with its parent, and detaches only the page\'s own frames', async () => {
    vi.useFakeTimers();
    const fake = fakeGuest();
    attachDebugger(fake.guest);
    await applyThrottle(fake.guest, { delays: [{ urlContains: 'x', delayMs: 1000 }] }, null);
    fake.emit('Target.attachedToTarget', { sessionId: 'frame-1', targetInfo: { type: 'iframe' } });
    fake.emit('Target.attachedToTarget', { sessionId: 'frame-1-child', targetInfo: { type: 'iframe' } }, 'frame-1');
    fake.emit('Target.attachedToTarget', { sessionId: 'frame-2', targetInfo: { type: 'iframe' } });
    await flush();
    expect(getThrottleState(fake.guest)?.frameCount).toBe(3);
    fake.emit('Fetch.requestPaused', { requestId: 'r9', request: { url: 'https://example.test/x' } }, 'frame-1-child');
    // Chromium detaches the parent and sends nothing for the child.
    fake.emit('Target.detachedFromTarget', { sessionId: 'frame-1' });
    expect(getThrottleState(fake.guest)?.frameCount).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fake.commands('Fetch.continueRequest')).toHaveLength(0);
    await clearThrottle(fake.guest);
    expect(fake.commands('Target.detachFromTarget').map((entry) => entry.params)).toEqual([{ sessionId: 'frame-2' }]);
  });

  it('resumes a frame even when a setting never answers', async () => {
    // Chromium can sit on a command; the frame, and the page's load with it,
    // must not wait on that answer.
    const fake = fakeGuest({ neverAnswer: ['frame-1:Network.enable'] });
    attachDebugger(fake.guest);
    await applyThrottle(fake.guest, { delays: [{ urlContains: 'x', delayMs: 10 }] }, null);
    fake.emit('Target.attachedToTarget', { sessionId: 'frame-1', targetInfo: { type: 'iframe' } });
    await flush();
    expect(fake.frameMethods('frame-1')).toContain('Runtime.runIfWaitingForDebugger');
    expect(fake.frameMethods('frame-1').indexOf('Fetch.enable')).toBeLessThan(
      fake.frameMethods('frame-1').indexOf('Runtime.runIfWaitingForDebugger'),
    );
  });

  it('continues a frame request on the frame session it was paused on', async () => {
    vi.useFakeTimers();
    const fake = fakeGuest();
    attachDebugger(fake.guest);
    await applyThrottle(fake.guest, { delays: [{ urlContains: '/kangentic/a/', delayMs: 1500 }] }, null);
    fake.emit('Target.attachedToTarget', { sessionId: 'frame-1', targetInfo: { type: 'iframe' } });
    fake.emit(
      'Fetch.requestPaused',
      { requestId: 'r1', request: { url: 'https://demo.example.test/kangentic/a/board.json' } },
      'frame-1',
    );
    await vi.advanceTimersByTimeAsync(1499);
    expect(fake.commands('Fetch.continueRequest')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(fake.commands('Fetch.continueRequest').map((entry) => [entry.sessionId, entry.params])).toEqual([
      ['frame-1', { requestId: 'r1' }],
    ]);
  });

  it('a lift sends a frame held request on, on its session, and disables Fetch there', async () => {
    vi.useFakeTimers();
    const fake = fakeGuest();
    attachDebugger(fake.guest);
    await applyThrottle(fake.guest, { delays: [{ urlContains: 'board', delayMs: 60000 }] }, null);
    fake.emit('Target.attachedToTarget', { sessionId: 'frame-1', targetInfo: { type: 'iframe' } });
    fake.emit('Fetch.requestPaused', { requestId: 'r2', request: { url: 'https://demo.example.test/board.json' } }, 'frame-1');
    await applyThrottle(fake.guest, { delays: [] }, null);
    await flush();
    expect(fake.commands('Fetch.continueRequest', 'frame-1').map((entry) => entry.params)).toEqual([{ requestId: 'r2' }]);
    expect(fake.commands('Fetch.disable', 'frame-1')).toHaveLength(1);
  });

  it('a frame going away drops its hold timers and nothing else', async () => {
    vi.useFakeTimers();
    const fake = fakeGuest();
    attachDebugger(fake.guest);
    await applyThrottle(fake.guest, { delays: [{ urlContains: 'x', delayMs: 1000 }] }, null);
    fake.emit('Target.attachedToTarget', { sessionId: 'frame-1', targetInfo: { type: 'iframe' } });
    fake.emit('Fetch.requestPaused', { requestId: 'r3', request: { url: 'https://example.test/x' } }, 'frame-1');
    fake.emit('Fetch.requestPaused', { requestId: 'r4', request: { url: 'https://example.test/x' } });
    fake.emit('Target.detachedFromTarget', { sessionId: 'frame-1' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(fake.commands('Fetch.continueRequest').map((entry) => [entry.sessionId, entry.params])).toEqual([
      ['', { requestId: 'r4' }],
    ]);
    expect(getThrottleState(fake.guest)?.frameCount).toBe(0);
  });

  it('puts what a frame logs in the page console ring', async () => {
    // #192's failure is the frame's own console.error, so an agent reads it here.
    const fake = fakeGuest();
    attachDebugger(fake.guest);
    await applyThrottle(fake.guest, { delays: [{ urlContains: '/kangentic/a/', delayMs: 1500 }] }, null);
    fake.emit('Target.attachedToTarget', { sessionId: 'frame-1', targetInfo: { type: 'iframe' } });
    await flush();
    fake.emit(
      'Console.messageAdded',
      { message: { level: 'error', text: 'the choreography stopped', url: 'https://demo.example.test/' } },
      'frame-1',
    );
    expect(getConsoleEntries(fake.guest).map((entry) => [entry.level, entry.text])).toEqual([
      ['error', 'the choreography stopped'],
    ]);
  });

  it('a change of axis reaches the frames already attached', async () => {
    const fake = fakeGuest();
    attachDebugger(fake.guest);
    await applyThrottle(fake.guest, { cpuSlowdown: 4 }, null);
    fake.emit('Target.attachedToTarget', { sessionId: 'frame-1', targetInfo: { type: 'iframe' } });
    await flush();
    await applyThrottle(fake.guest, { network: '3g' }, null);
    expect(fake.commands('Network.emulateNetworkConditions', 'frame-1').at(-1)?.params).toMatchObject({ latency: 2000 });
  });

  // The tool tells an agent to call it twice to stack axes, so the second axis
  // arrives after the frame did. The first axis differs from the one asserted,
  // or the frame's own setup at attach would send the command.
  it.each([
    {
      axis: 'CPU slowdown',
      first: { network: 'slow-4g' as const },
      then: { cpuSlowdown: 6 },
      method: 'Emulation.setCPUThrottlingRate',
      params: { rate: 6 },
    },
    {
      axis: 'request hold',
      first: { cpuSlowdown: 4 },
      then: { delays: [{ urlContains: '/kangentic/a/', delayMs: 1500 }] },
      method: 'Fetch.enable',
      params: { patterns: [{ urlPattern: '*/kangentic/a/*', requestStage: 'Request' }] },
    },
  ])('a $axis added after a frame attached reaches that frame', async ({ first, then, method, params }) => {
    const fake = fakeGuest();
    attachDebugger(fake.guest);
    await applyThrottle(fake.guest, first, null);
    fake.emit('Target.attachedToTarget', { sessionId: 'frame-1', targetInfo: { type: 'iframe' } });
    await flush();
    await applyThrottle(fake.guest, then, null);
    expect(fake.commands(method, 'frame-1').at(-1)?.params).toEqual(params);
  });

  it('puts a frame\'s own requests in the page network ring', async () => {
    // The throttle tool promises that kangentic_browser_network lists the
    // iframes' requests, which is where an agent sees a held one arrive late.
    const fake = fakeGuest();
    attachDebugger(fake.guest);
    await applyThrottle(fake.guest, { delays: [{ urlContains: '/kangentic/a/', delayMs: 1500 }] }, null);
    fake.emit('Target.attachedToTarget', { sessionId: 'frame-1', targetInfo: { type: 'iframe' } });
    await flush();
    const url = 'https://demo.example.test/kangentic/a/board.json';
    fake.emit(
      'Network.requestWillBeSent',
      { requestId: 'n1', request: { url, method: 'GET' }, type: 'Fetch', timestamp: 10 },
      'frame-1',
    );
    fake.emit('Network.responseReceived', { requestId: 'n1', response: { status: 200 }, timestamp: 11.5 }, 'frame-1');
    expect(getNetworkEntries(fake.guest).map((entry) => [entry.url, entry.status, entry.durationMs])).toEqual([
      [url, 200, 1500],
    ]);
  });
});

describe('reset and ownership', () => {
  it('reset lifts all three axes', async () => {
    const fake = fakeGuest();
    attachDebugger(fake.guest);
    await applyThrottle(
      fake.guest,
      { network: 'slow-4g', cpuSlowdown: 4, delays: [{ urlContains: 'x', delayMs: 10 }] },
      'session-a',
    );
    const outcome = await clearThrottle(fake.guest);
    expect(outcome.inForce).toEqual({ network: null, cpuSlowdown: 1, delays: [] });
    expect(describeThrottle(fake.guest)).toBeNull();
    expect(webContentsIdsWithThrottleForSession('session-a')).toEqual([]);
  });

  it('a session ending lifts only the throttles that session set', async () => {
    const mine = fakeGuest();
    const theirs = fakeGuest();
    attachDebugger(mine.guest);
    attachDebugger(theirs.guest);
    await applyThrottle(mine.guest, { cpuSlowdown: 4 }, 'session-a');
    await applyThrottle(theirs.guest, { cpuSlowdown: 6 }, 'session-b');
    await releaseThrottlesForSession('session-a');
    expect(getThrottleState(mine.guest)?.cpuThrottlingRate).toBe(1);
    expect(getThrottleState(theirs.guest)?.cpuThrottlingRate).toBe(6);
    expect(webContentsIdsWithThrottleForSession('session-b')).toEqual([theirs.guest.id]);
  });

  it('forgets a guest that is gone', async () => {
    const fake = fakeGuest();
    attachDebugger(fake.guest);
    await applyThrottle(fake.guest, { cpuSlowdown: 4 }, 'session-a');
    guestsById.delete(fake.guest.id);
    await releaseThrottlesForSession('session-a');
    expect(webContentsIdsWithThrottleForSession('session-a')).toEqual([]);
    expect(forgetThrottleOwner(fake.guest.id)).toBe(false);
  });

  it('a call that leaves nothing in force forgets the owner', async () => {
    const fake = fakeGuest();
    attachDebugger(fake.guest);
    await applyThrottle(fake.guest, { cpuSlowdown: 4 }, 'session-a');
    await applyThrottle(fake.guest, { cpuSlowdown: 1 }, 'session-a');
    expect(webContentsIdsWithThrottleForSession('session-a')).toEqual([]);
  });

  it('records the owner even when a later axis is refused, so the session end still lifts the earlier one', async () => {
    const fake = fakeGuest({ refuse: ['Fetch.enable'] });
    attachDebugger(fake.guest);
    await expect(
      applyThrottle(fake.guest, { network: 'slow-4g', delays: [{ urlContains: 'x', delayMs: 10 }] }, 'session-a'),
    ).rejects.toThrow(/request holds/);
    expect(getThrottleState(fake.guest)?.network).not.toBeNull();
    expect(webContentsIdsWithThrottleForSession('session-a')).toEqual([fake.guest.id]);
    await releaseThrottlesForSession('session-a');
    expect(getThrottleState(fake.guest)?.network).toBeNull();
    expect(webContentsIdsWithThrottleForSession('session-a')).toEqual([]);
  });

  it('a bare call by another session does not take ownership of a throttle', async () => {
    const fake = fakeGuest();
    attachDebugger(fake.guest);
    await applyThrottle(fake.guest, { cpuSlowdown: 4 }, 'session-a');
    await applyThrottle(fake.guest, {}, 'session-b');
    expect(webContentsIdsWithThrottleForSession('session-a')).toEqual([fake.guest.id]);
    expect(webContentsIdsWithThrottleForSession('session-b')).toEqual([]);
  });

  it('a clear whose network reset is refused rejects and keeps the owner', async () => {
    const refuse: string[] = [];
    const fake = fakeGuest({ refuse });
    attachDebugger(fake.guest);
    await applyThrottle(fake.guest, { network: '3g' }, 'session-a');
    refuse.push('Network.emulateNetworkConditions');
    await expect(clearThrottle(fake.guest)).rejects.toThrow(/reset/);
    expect(webContentsIdsWithThrottleForSession('session-a')).toEqual([fake.guest.id]);
  });

  it('a release for a destroyed guest forgets the owner and sends nothing', async () => {
    const fake = fakeGuest();
    attachDebugger(fake.guest);
    await applyThrottle(fake.guest, { cpuSlowdown: 4 }, 'session-a');
    (fake.guest as unknown as { isDestroyed: () => boolean }).isDestroyed = () => true;
    const sentBefore = fake.sent.length;
    await releaseThrottlesForSession('session-a');
    expect(fake.sent).toHaveLength(sentBefore);
    expect(webContentsIdsWithThrottleForSession('session-a')).toEqual([]);
  });

  it('a release never rejects when the guest refuses every lift', async () => {
    const refuse: string[] = [];
    const fake = fakeGuest({ refuse });
    attachDebugger(fake.guest);
    await applyThrottle(
      fake.guest,
      { network: '3g', cpuSlowdown: 4, delays: [{ urlContains: 'x', delayMs: 10 }] },
      'session-a',
    );
    refuse.push('Network.emulateNetworkConditions', 'Emulation.setCPUThrottlingRate', 'Fetch.disable');
    await expect(releaseThrottlesForSession('session-a')).resolves.toBeUndefined();
    expect(webContentsIdsWithThrottleForSession('session-a')).toEqual([]);
  });
});

describe('frames announced after a lift', () => {
  it('resumes and lets go of a frame announced once nothing is throttled, configuring nothing', async () => {
    const fake = fakeGuest();
    attachDebugger(fake.guest);
    await applyThrottle(fake.guest, { cpuSlowdown: 4 }, null);
    await clearThrottle(fake.guest);
    fake.emit('Target.attachedToTarget', { sessionId: 'frame-late', targetInfo: { type: 'iframe' } });
    await flush();
    expect(fake.frameMethods('frame-late')).toEqual(['Runtime.runIfWaitingForDebugger']);
    expect(
      fake.commands('Target.detachFromTarget', '').filter((entry) => entry.params?.sessionId === 'frame-late'),
    ).toHaveLength(1);
    expect(getThrottleState(fake.guest)?.frameCount).toBe(0);
  });
});

describe('a frame that never answers', () => {
  it('does not hold a setter past the frame wait', async () => {
    vi.useFakeTimers();
    const fake = fakeGuest({ neverAnswer: ['frame-1:Network.emulateNetworkConditions'] });
    attachDebugger(fake.guest);
    await applyThrottle(fake.guest, { cpuSlowdown: 4 }, null);
    fake.emit('Target.attachedToTarget', { sessionId: 'frame-1', targetInfo: { type: 'iframe' } });
    await flush();
    let settled = false;
    const call = applyThrottle(fake.guest, { network: '3g' }, null).then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(1999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await call;
    expect(settled).toBe(true);
  });

  it('a release lifts one guest without waiting on another whose frame never answers', async () => {
    vi.useFakeTimers();
    const slow = fakeGuest({ neverAnswer: ['frame-1:Network.emulateNetworkConditions'] });
    const quick = fakeGuest();
    attachDebugger(slow.guest);
    attachDebugger(quick.guest);
    await applyThrottle(slow.guest, { network: '3g' }, 'session-a');
    slow.emit('Target.attachedToTarget', { sessionId: 'frame-1', targetInfo: { type: 'iframe' } });
    await flush();
    await applyThrottle(quick.guest, { cpuSlowdown: 4 }, 'session-a');
    let released = false;
    const release = releaseThrottlesForSession('session-a').then(() => {
      released = true;
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(getThrottleState(quick.guest)?.cpuThrottlingRate).toBe(1);
    expect(released).toBe(false);
    await vi.advanceTimersByTimeAsync(2000);
    await release;
    expect(released).toBe(true);
    expect(getThrottleState(slow.guest)?.network).toBeNull();
  });
});

describe('refusal and rollback', () => {
  it('Fetch.enable refused: reports false and puts the previous rules back', async () => {
    const refuse: string[] = [];
    const fake = fakeGuest({ refuse });
    attachDebugger(fake.guest);
    const previous = [{ urlContains: 'old', delayMs: 100 }];
    expect(await setRequestHolds(fake.guest, previous)).toBe(true);
    refuse.push('Fetch.enable');
    expect(await setRequestHolds(fake.guest, [{ urlContains: 'new', delayMs: 200 }])).toBe(false);
    expect(getThrottleState(fake.guest)?.requestHoldRules).toEqual(previous);
  });

  it('Network.emulateNetworkConditions refused on the page: network stays null and the call rejects', async () => {
    const fake = fakeGuest({ refuse: ['Network.emulateNetworkConditions'] });
    attachDebugger(fake.guest);
    await expect(applyThrottle(fake.guest, { network: '3g' }, null)).rejects.toThrow(/network throttle/);
    expect(getThrottleState(fake.guest)?.network).toBeNull();
  });

  it('Fetch.disable refused on a lift: the rules are restored', async () => {
    const refuse: string[] = [];
    const fake = fakeGuest({ refuse });
    attachDebugger(fake.guest);
    const rules = [{ urlContains: 'x', delayMs: 100 }];
    await applyThrottle(fake.guest, { delays: rules }, null);
    refuse.push('Fetch.disable');
    expect(await setRequestHolds(fake.guest, [])).toBe(false);
    expect(getThrottleState(fake.guest)?.requestHoldRules).toEqual(rules);
  });

  it('page Target.setAutoAttach refused: the setter returns false and the call rejects', async () => {
    const refusing = fakeGuest({ refuse: ['Target.setAutoAttach'] });
    attachDebugger(refusing.guest);
    expect(await setCpuThrottlingRate(refusing.guest, 4)).toBe(false);
    const other = fakeGuest({ refuse: ['Target.setAutoAttach'] });
    attachDebugger(other.guest);
    await expect(applyThrottle(other.guest, { cpuSlowdown: 4 }, null)).rejects.toThrow(/CPU slowdown/);
  });
});

describe('network presets', () => {
  it.each([
    ['fast-4g', { offline: false, latency: 165, downloadThroughput: 1012500, uploadThroughput: 168750 }, 165, 8100, 1350],
    ['slow-4g', { offline: false, latency: 562.5, downloadThroughput: 180000, uploadThroughput: 84375 }, 562.5, 1440, 675],
    ['3g', { offline: false, latency: 2000, downloadThroughput: 50000, uploadThroughput: 50000 }, 2000, 400, 400],
    ['offline', { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }, 0, null, null],
  ] as const)('%s sends its DevTools payload and reports its own name and numbers', async (
    preset,
    payload,
    latencyMs,
    downloadKbps,
    uploadKbps,
  ) => {
    const fake = fakeGuest();
    attachDebugger(fake.guest);
    const outcome = await applyThrottle(fake.guest, { network: preset }, null);
    expect(fake.commands('Network.emulateNetworkConditions').at(-1)?.params).toEqual(payload);
    expect(outcome.inForce.network).toEqual({
      preset,
      offline: preset === 'offline',
      latencyMs,
      downloadKbps,
      uploadKbps,
    });
  });

  it('a download rate with no preset starts from no throttle and sends bytes per second', async () => {
    const fake = fakeGuest();
    attachDebugger(fake.guest);
    await applyThrottle(fake.guest, { downloadKbps: 1440 }, null);
    expect(fake.commands('Network.emulateNetworkConditions').at(-1)?.params).toEqual({
      offline: false,
      latency: 0,
      downloadThroughput: 180000,
      uploadThroughput: -1,
    });
  });
});

describe('held total', () => {
  it('survives a swap to another non-empty rule list and resets after a lift and re-apply', async () => {
    vi.useFakeTimers();
    const fake = fakeGuest();
    attachDebugger(fake.guest);
    await applyThrottle(fake.guest, { delays: [{ urlContains: 'a', delayMs: 60000 }] }, null);
    fake.emit('Fetch.requestPaused', { requestId: 'r1', request: { url: 'https://example.test/a' } });
    expect(getThrottleState(fake.guest)?.heldTotal).toBe(1);
    await applyThrottle(fake.guest, { delays: [{ urlContains: 'b', delayMs: 60000 }] }, null);
    expect(getThrottleState(fake.guest)?.heldTotal).toBe(1);
    await applyThrottle(fake.guest, { delays: [] }, null);
    await applyThrottle(fake.guest, { delays: [{ urlContains: 'a', delayMs: 60000 }] }, null);
    expect(getThrottleState(fake.guest)?.heldTotal).toBe(0);
  });
});

describe('CDP event shapes', () => {
  // The fixture follows the published Chrome DevTools Protocol shapes for
  // Fetch.requestPaused, Target.attachedToTarget and Target.detachedFromTarget.
  // It is NOT a live capture: no Electron session was available when it was
  // written, so a field a real Chromium adds or renames is not covered here.
  const events = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'cdp-throttle-events.json'), 'utf-8'),
  ) as {
    fetchRequestPaused: Record<string, unknown> & { requestId: string };
    targetAttachedToTarget: Record<string, unknown> & { sessionId: string };
    targetDetachedFromTarget: Record<string, unknown> & { sessionId: string };
  };

  it('holds a paused request on the page, configures a frame announced to it, and detaches it', async () => {
    vi.useFakeTimers();
    const fake = fakeGuest();
    attachDebugger(fake.guest);
    await applyThrottle(fake.guest, { delays: [{ urlContains: '/kangentic/a/', delayMs: 1500 }] }, null);

    fake.emit('Fetch.requestPaused', events.fetchRequestPaused);
    expect(getThrottleState(fake.guest)).toMatchObject({ heldNow: 1, heldTotal: 1 });
    await vi.advanceTimersByTimeAsync(1500);
    expect(fake.commands('Fetch.continueRequest').map((entry) => [entry.sessionId, entry.params])).toEqual([
      ['', { requestId: events.fetchRequestPaused.requestId }],
    ]);

    fake.emit('Target.attachedToTarget', events.targetAttachedToTarget);
    await flush();
    const frameSessionId = events.targetAttachedToTarget.sessionId;
    expect(fake.frameMethods(frameSessionId)).toContain('Fetch.enable');
    expect(fake.frameMethods(frameSessionId).at(-1)).toBe('Runtime.runIfWaitingForDebugger');
    expect(getThrottleState(fake.guest)?.frameCount).toBe(1);

    fake.emit('Fetch.requestPaused', events.fetchRequestPaused, frameSessionId);
    await vi.advanceTimersByTimeAsync(1500);
    expect(fake.commands('Fetch.continueRequest', frameSessionId).map((entry) => entry.params)).toEqual([
      { requestId: events.fetchRequestPaused.requestId },
    ]);

    fake.emit('Target.detachedFromTarget', events.targetDetachedFromTarget);
    expect(getThrottleState(fake.guest)?.frameCount).toBe(0);
  });

  it('ignores a paused request with no requestId and an attach with no sessionId', async () => {
    vi.useFakeTimers();
    const fake = fakeGuest();
    attachDebugger(fake.guest);
    await applyThrottle(fake.guest, { delays: [{ urlContains: '/kangentic/a/', delayMs: 1500 }] }, null);
    const { requestId: _omittedRequestId, ...pausedWithoutId } = events.fetchRequestPaused;
    const { sessionId: _omittedSessionId, ...attachedWithoutSession } = events.targetAttachedToTarget;
    expect(() => fake.emit('Fetch.requestPaused', pausedWithoutId)).not.toThrow();
    expect(() => fake.emit('Target.attachedToTarget', attachedWithoutSession)).not.toThrow();
    await vi.advanceTimersByTimeAsync(2000);
    expect(fake.commands('Fetch.continueRequest')).toHaveLength(0);
    expect(getThrottleState(fake.guest)).toMatchObject({ heldNow: 0, heldTotal: 0, frameCount: 0 });
  });
});
