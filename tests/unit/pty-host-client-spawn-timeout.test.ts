/**
 * A spawn main gave up on (Sentry DESKTOP-69). `PtyHostClient.spawn` posts a kill
 * for the PTY and returns a failed spawn at once, and keeps listening for how the
 * request ended, so the report can say whether the host answered late, died
 * first, or said nothing within the bound.
 *
 * Red-green: drop the `onLateResult` / `onLateLost` options or the bound in
 * `PtyHostClient.spawn` and the matching test below fails.
 *
 * Tier: Unit.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LATE_SPAWN_ANSWER_BOUND_MS, PtyHostClient } from '../../src/main/pty/host/pty-host-client';
import type { PtyHostRequestOptions, PtyHostTransport } from '../../src/main/pty/host/pty-host-client';
import type { PtyHostCommand } from '../../src/main/pty/host/protocol';
import { PtyHostTimeoutError, noteTimeoutFacts, ptyHostTimeoutFactsOf } from '../../src/main/pty/host/pty-host-request-errors';
import { spawnParams } from './helpers/remote-link-rig';

/** A transport whose spawn times out, holding on to the options the client passed. */
function timingOutTransport() {
  const posted: PtyHostCommand[] = [];
  let lastOptions: PtyHostRequestOptions<unknown> | undefined;
  const transport: PtyHostTransport = {
    post: (command) => { posted.push(command); },
    attachRendererPort: () => undefined,
    request: (async (_method: string, _params: unknown, options?: PtyHostRequestOptions<unknown>) => {
      lastOptions = options;
      const error = new PtyHostTimeoutError('spawn');
      noteTimeoutFacts(error, { method: 'spawn', timerLateMs: 0, hostHeld: () => false, lateAnswer: null, execQueue: null });
      throw error;
    }) as unknown as PtyHostTransport['request'],
    setEventListener: () => undefined,
    setLifecycleListener: () => undefined,
    stopLostPtyTree: () => undefined,
    hostPid: 1234,
    shutdown: () => undefined,
  };
  return { client: new PtyHostClient(transport), posted, options: () => lastOptions };
}

describe('a spawn the pty host did not answer in time', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('fails the spawn and kills the PTY the host may still start', async () => {
    const { client, posted } = timingOutTransport();
    const outcome = await client.spawn(spawnParams('session-1', 'task-1'));
    expect(outcome.ok).toBe(false);
    expect(posted).toEqual([{ type: 'kill', ptyId: expect.any(Number) }]);
  });

  it('hands the report the late answer with the time from the send', async () => {
    const { client, options } = timingOutTransport();
    const outcome = await client.spawn(spawnParams('session-1', 'task-1'));
    if (outcome.ok) throw new Error('the spawn should have failed');
    const lateAnswer = ptyHostTimeoutFactsOf(outcome.error)?.lateAnswer;
    expect(lateAnswer).toBeInstanceOf(Promise);

    await vi.advanceTimersByTimeAsync(4_000);
    options()?.onLateResult?.({ ok: true, pid: 77 });
    await expect(lateAnswer).resolves.toEqual({ outcome: 'late', answeredAfterMs: 4_000 });
  });

  it('says the host answered late with an error, and when, for a fork that hung and then failed', async () => {
    const { client, options } = timingOutTransport();
    const outcome = await client.spawn(spawnParams('session-1', 'task-1'));
    if (outcome.ok) throw new Error('the spawn should have failed');
    await vi.advanceTimersByTimeAsync(9_000);
    options()?.onLateError?.();
    await expect(ptyHostTimeoutFactsOf(outcome.error)?.lateAnswer).resolves.toEqual({ outcome: 'late_error', answeredAfterMs: 9_000 });
  });

  it('says the host exited when the host that owed the answer died first', async () => {
    const { client, options } = timingOutTransport();
    const outcome = await client.spawn(spawnParams('session-1', 'task-1'));
    if (outcome.ok) throw new Error('the spawn should have failed');
    options()?.onLateLost?.();
    await expect(ptyHostTimeoutFactsOf(outcome.error)?.lateAnswer).resolves.toEqual({ outcome: 'host_exited', answeredAfterMs: null });
  });

  it('says none came once the bound passes, and keeps the first outcome', async () => {
    const { client, options } = timingOutTransport();
    const outcome = await client.spawn(spawnParams('session-1', 'task-1'));
    if (outcome.ok) throw new Error('the spawn should have failed');
    await vi.advanceTimersByTimeAsync(LATE_SPAWN_ANSWER_BOUND_MS);
    options()?.onLateResult?.({ ok: true, pid: 77 });
    await expect(ptyHostTimeoutFactsOf(outcome.error)?.lateAnswer).resolves.toEqual({ outcome: 'none', answeredAfterMs: null });
  });
});
