/**
 * `PtyHostClient.getRawScrollback` carries an optional `tailChars` to the host.
 * An older host must see no new key when none is asked for, and the request
 * options are set only when a timeout is.
 *
 * Red-green: always put `tailChars` in the params (even undefined) and the
 * exact-params test fails; drop it and the tailChars tests fail.
 */

import { describe, expect, it, vi } from 'vitest';
import { PtyHostClient } from '../../src/main/pty/host/pty-host-client';
import type { PtyHostTransport } from '../../src/main/pty/host/pty-host-client';

function fakeTransport() {
  const request = vi.fn(async () => 'ring');
  const transport: PtyHostTransport = {
    post: () => undefined,
    request: request as unknown as PtyHostTransport['request'],
    setEventListener: () => undefined,
    hostPid: 1234,
    shutdown: () => undefined,
  };
  return { client: new PtyHostClient(transport), request };
}

describe('PtyHostClient.getRawScrollback', () => {
  it('sends only the session id, with no tailChars key and no request options, when given no options', async () => {
    const { client, request } = fakeTransport();

    await expect(client.getRawScrollback('s')).resolves.toBe('ring');

    expect(request).toHaveBeenCalledTimes(1);
    const [method, params, requestOptions] = request.mock.calls[0] as unknown as [string, Record<string, unknown>, unknown];
    expect(method).toBe('getRawScrollback');
    expect(params).toEqual({ sessionId: 's' });
    expect(Object.keys(params)).toEqual(['sessionId']);
    expect(requestOptions).toBeUndefined();
  });

  it('sends tailChars when set', async () => {
    const { client, request } = fakeTransport();

    await client.getRawScrollback('s', { tailChars: 10 });

    const [, params, requestOptions] = request.mock.calls[0] as unknown as [string, unknown, unknown];
    expect(params).toEqual({ sessionId: 's', tailChars: 10 });
    expect(requestOptions).toBeUndefined();
  });

  it('sends a tailChars of 0, since 0 is a real count', async () => {
    const { client, request } = fakeTransport();

    await client.getRawScrollback('s', { tailChars: 0 });

    const [, params] = request.mock.calls[0] as unknown as [string, unknown];
    expect(params).toEqual({ sessionId: 's', tailChars: 0 });
  });

  it('sends the timeout as request options and leaves tailChars out', async () => {
    const { client, request } = fakeTransport();

    await client.getRawScrollback('s', { timeoutMs: 5 });

    const [, params, requestOptions] = request.mock.calls[0] as unknown as [string, Record<string, unknown>, unknown];
    expect(params).toEqual({ sessionId: 's' });
    expect(Object.keys(params)).toEqual(['sessionId']);
    expect(requestOptions).toEqual({ timeoutMs: 5 });
  });

  it('asks for this PTY\'s own output with a timeout, as the suspend scan does', async () => {
    const { client, request } = fakeTransport();

    await client.getRawScrollback('s', { timeoutMs: 5, ownOutputOnly: true });

    expect(request).toHaveBeenCalledWith('getRawScrollback', { sessionId: 's', ownOutputOnly: true }, { timeoutMs: 5 });
  });

  it('sends both when both are set', async () => {
    const { client, request } = fakeTransport();

    await client.getRawScrollback('s', { timeoutMs: 5, tailChars: 10 });

    expect(request).toHaveBeenCalledWith('getRawScrollback', { sessionId: 's', tailChars: 10 }, { timeoutMs: 5 });
  });
});
