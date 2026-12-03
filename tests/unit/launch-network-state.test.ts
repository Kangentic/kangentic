/**
 * The network check a launch is stamped with at its spawn (Sentry DESKTOP-2E and
 * 2G). What a person loses without it is the one tag that says a launch that never
 * started began with no network, and the bound that keeps a stalled resolver from
 * holding the check, or more than one of libuv's threads, for long.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// The unit setup stubs this module for every suite (helpers/no-network-check.ts).
vi.unmock('../../src/main/pty/launch-network-state');

const isOnline = vi.hoisted(() => vi.fn(() => true));
vi.mock('electron', () => ({ net: { isOnline } }));

type LookupCallback = (error: NodeJS.ErrnoException | null, address?: string, family?: number) => void;
const lookup = vi.hoisted(() => vi.fn((_host: string, callback: LookupCallback) => callback(null, '140.82.112.3', 4)));
vi.mock('node:dns', () => ({ default: { lookup }, lookup }));

import {
  NETWORK_CHECK_REUSE_MS,
  NETWORK_LOOKUP_BOUND_MS,
  networkStateIfKnown,
  networkStateNow,
  resetNetworkState,
} from '../../src/main/pty/launch-network-state';

function lookupFails(code: string): void {
  lookup.mockImplementation((_host: string, callback: LookupCallback) => {
    callback(Object.assign(new Error(`getaddrinfo ${code}`), { code }));
  });
}

beforeEach(() => {
  resetNetworkState();
  isOnline.mockReset();
  isOnline.mockReturnValue(true);
  lookup.mockReset();
  lookup.mockImplementation((_host: string, callback: LookupCallback) => callback(null, '140.82.112.3', 4));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('networkStateNow', () => {
  it('reads online when the system says so and the name resolves', async () => {
    await expect(networkStateNow()).resolves.toBe('online');
    expect(lookup.mock.calls[0][0]).toBe('github.com');
  });

  it('reads offline when the system says it has no network, and looks nothing up', async () => {
    isOnline.mockReturnValue(false);
    await expect(networkStateNow()).resolves.toBe('offline');
    expect(lookup).not.toHaveBeenCalled();
  });

  // Without a code in the list, a resolver that says "no such name" in its own words
  // would read `unknown`, and the one tag that says the network was down goes quiet.
  it.each(['ENOTFOUND', 'EAI_AGAIN', 'EAI_FAIL', 'EAI_NONAME', 'ENODATA', 'ESERVFAIL', 'ETIMEOUT'])(
    'reads no_dns when the lookup fails with %s',
    async (code) => {
      lookupFails(code);
      await expect(networkStateNow()).resolves.toBe('no_dns');
    },
  );

  it('reads unknown for a lookup failure that says nothing about names', async () => {
    lookupFails('EPERM');
    await expect(networkStateNow()).resolves.toBe('unknown');
  });

  // An error with no `code` must not be taken for a name failure: the tag would
  // blame DNS for a failure that says nothing about names.
  it('reads unknown for a lookup error that carries no code', async () => {
    lookup.mockImplementation((_host: string, callback: LookupCallback) => {
      callback(new Error('getaddrinfo failed'));
    });
    await expect(networkStateNow()).resolves.toBe('unknown');
  });

  // A launch must never fail because the check did: a lookup that throws on start
  // reads `unknown`, and the launch report still goes.
  it('reads unknown, and never rejects, when the lookup throws as it starts', async () => {
    lookup.mockImplementation(() => { throw new Error('lookup could not start'); });
    await expect(networkStateNow()).resolves.toBe('unknown');
  });

  // Without the guard each expired answer starts another getaddrinfo while the first
  // still holds a libuv thread, so a stalled resolver drains the pool one lookup per
  // reuse window. What a person loses is every other async fs and dns call in the app.
  it('starts no second lookup while a stalled one is still out, and starts one once it answers', async () => {
    vi.useFakeTimers();
    const stalledCallbacks: LookupCallback[] = [];
    lookup.mockImplementation((_host: string, callback: LookupCallback) => { stalledCallbacks.push(callback); });

    const firstState = networkStateNow();
    await vi.advanceTimersByTimeAsync(NETWORK_LOOKUP_BOUND_MS);
    await expect(firstState).resolves.toBe('no_dns');
    expect(lookup).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(NETWORK_CHECK_REUSE_MS + 1);
    expect(networkStateIfKnown()).toBeNull();
    const secondState = networkStateNow();
    await vi.advanceTimersByTimeAsync(NETWORK_LOOKUP_BOUND_MS);
    await expect(secondState).resolves.toBe('no_dns');
    expect(lookup).toHaveBeenCalledTimes(1);

    // The resolver finally answers the original lookup, which frees its thread.
    stalledCallbacks[0](null, '140.82.112.3', 4);
    await vi.advanceTimersByTimeAsync(NETWORK_CHECK_REUSE_MS + 1);
    const thirdState = networkStateNow();
    await vi.advanceTimersByTimeAsync(NETWORK_LOOKUP_BOUND_MS);
    await expect(thirdState).resolves.toBe('no_dns');
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it('reads no_dns when the lookup does not answer within its bound', async () => {
    vi.useFakeTimers();
    lookup.mockImplementation(() => undefined);
    const state = networkStateNow();
    await vi.advanceTimersByTimeAsync(NETWORK_LOOKUP_BOUND_MS);
    await expect(state).resolves.toBe('no_dns');
  });

  it('shares one lookup between launches that start together, so a stalled resolver holds one thread', async () => {
    lookup.mockImplementation(() => undefined);
    vi.useFakeTimers();
    const states = Promise.all([networkStateNow(), networkStateNow(), networkStateNow()]);
    await vi.advanceTimersByTimeAsync(NETWORK_LOOKUP_BOUND_MS);
    await expect(states).resolves.toEqual(['no_dns', 'no_dns', 'no_dns']);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('reuses an answer for a while, then looks again', async () => {
    vi.useFakeTimers();
    await networkStateNow();
    await networkStateNow();
    expect(lookup).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(NETWORK_CHECK_REUSE_MS + 1);
    await networkStateNow();
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it('gives a report that cannot wait the last answer while it stands, and nothing after', async () => {
    vi.useFakeTimers();
    expect(networkStateIfKnown()).toBeNull();
    lookupFails('ENOTFOUND');
    await networkStateNow();
    expect(networkStateIfKnown()).toBe('no_dns');
    await vi.advanceTimersByTimeAsync(NETWORK_CHECK_REUSE_MS + 1);
    expect(networkStateIfKnown()).toBeNull();
  });

  it('never rejects, even when the system check throws', async () => {
    isOnline.mockImplementation(() => { throw new Error('not ready'); });
    await expect(networkStateNow()).resolves.toBe('online');
  });
});
