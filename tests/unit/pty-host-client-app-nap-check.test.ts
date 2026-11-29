/**
 * `requestPtyHostAppNapCheck` is main's one way to ask the pty host to run its
 * App Nap self-check. It must send the `appNapSelfCheck` request with the
 * caller's timeout and hand back the host's answer unchanged, or the check main
 * relies on for the `app_nap_activity` tag never reaches the host.
 */
import { describe, expect, it, vi } from 'vitest';
import { requestPtyHostAppNapCheck } from '../../src/main/pty/host/pty-host-client';

describe('requestPtyHostAppNapCheck', () => {
  it('sends appNapSelfCheck with an empty payload and the timeout, and returns the host\'s result', async () => {
    const answer = { outcome: 'failed' as const, errorName: 'TypeError' };
    const request = vi.fn(async () => answer);
    const result = await requestPtyHostAppNapCheck({ request } as never, 4_321);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith('appNapSelfCheck', {}, { timeoutMs: 4_321 });
    expect(result).toBe(answer);
  });

  it('lets a request failure reach the caller', async () => {
    const failure = new Error('host timed out');
    const request = vi.fn(async () => { throw failure; });
    await expect(requestPtyHostAppNapCheck({ request } as never, 100)).rejects.toBe(failure);
  });
});
