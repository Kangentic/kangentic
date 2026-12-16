/**
 * What `PtyHostClient.listProcesses` asks the host. A read that names a shell is the abandoned launch's
 * (the host marks that shell's children when the kill has already taken it from the table), and the
 * background-shell watcher's read names none, so it must not get the marking.
 */
import { describe, expect, it, vi } from 'vitest';
import { PtyHostClient } from '../../src/main/pty/host/pty-host-client';
import type { PtyHostTransport } from '../../src/main/pty/host/pty-host-client';

function clientWith(request: PtyHostTransport['request']): PtyHostClient {
  const transport: PtyHostTransport = {
    post: () => undefined,
    attachRendererPort: () => undefined,
    request,
    setEventListener: () => undefined,
    setLifecycleListener: () => undefined,
    stopLostPtyTree: () => undefined,
    hostPid: 1234,
    shutdown: () => undefined,
  };
  return new PtyHostClient(transport);
}

describe('PtyHostClient.listProcesses', () => {
  it('forwards the shell pid when it has one', async () => {
    const request = vi.fn(async () => []);
    const client = clientWith(request as unknown as PtyHostTransport['request']);

    await client.listProcesses(4242);

    expect(request).toHaveBeenCalledWith('listProcesses', { shellPid: 4242 });
  });

  it('sends an empty body when it has none', async () => {
    const request = vi.fn(async () => []);
    const client = clientWith(request as unknown as PtyHostTransport['request']);

    await client.listProcesses();

    // Strict: a body of `{ shellPid: undefined }` is not the empty body.
    expect(request.mock.calls[0]).toStrictEqual(['listProcesses', {}]);
  });
});
