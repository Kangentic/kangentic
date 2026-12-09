import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'node:events';

/**
 * EmbedClient lifecycle + degradation contract.
 *
 * The real client talks to an Electron utilityProcess worker; vitest has no
 * Electron, so 'electron' is mocked with a fork that returns a controllable
 * EventEmitter "child". Every failure path must resolve `null` (never throw) so
 * callers degrade to lexical-only, and the crash cap must disable the layer.
 */

const { mockFork, mockSendHandledFailure, mockReportHandledError } = vi.hoisted(() => ({
  mockFork: vi.fn(),
  mockSendHandledFailure: vi.fn(),
  mockReportHandledError: vi.fn(),
}));

vi.mock('../../src/main/analytics/error-reporting', () => ({
  reportHandledError: mockReportHandledError,
}));

vi.mock('electron', () => ({
  app: { isPackaged: false, getAppPath: () => '/mock/app' },
  utilityProcess: { fork: mockFork },
}));

vi.mock('../../src/main/analytics/handled-report', () => ({
  sendHandledFailure: mockSendHandledFailure,
}));

import { EmbedClient, resolveDeviceChain } from '../../src/main/retrieval/embedder/embed-client';
import { UtilityRestartPolicy, resetUtilityCrashTelemetryForTests } from '../../src/main/utility-process/restart-policy';
import { HEAVY_IDLE_SHUTDOWN_MS, WORKER_COMMIT_CEILING_BYTES } from '../../src/main/utility-process/commit-ceiling';
import type { EmbeddingModelDef } from '../../src/shared/retrieval/embedding-models';

// Mirrors the private IDLE_SHUTDOWN_MS in embed-client.ts.
const IDLE_SHUTDOWN_MS = 30 * 60_000;

const TEST_MODEL: EmbeddingModelDef = {
  id: 'test-model',
  tier: 'light',
  hfId: 'Xenova/test-model',
  displayName: 'Test',
  dimensions: 384,
  dtype: 'q8',
  pooling: 'mean',
  approxSizeMb: 24,
  license: 'Apache-2.0',
  queryPrefix: '',
  noiseFloor: 0.45,
  modelTag: 'test-model@q8',
  blurb: 'test',
};

interface FakeChild extends EventEmitter {
  postMessage: ReturnType<typeof vi.fn>;
  kill: ReturnType<typeof vi.fn>;
  /** Present only when a test forks with a piped stderr (the real shape);
   *  absent otherwise, which the client must tolerate. */
  stderr?: EventEmitter;
  /** Set by the ceiling test; the real UtilityProcess carries one. */
  pid?: number;
}

const forkedChildren: FakeChild[] = [];

function makeFakeChild(withStderr = false): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.postMessage = vi.fn();
  child.kill = vi.fn();
  if (withStderr) child.stderr = new EventEmitter();
  return child;
}

// The restart policy keeps a load failure at module scope, for the whole run, so a test that
// latches one must not leave it for the next.
beforeEach(() => {
  resetUtilityCrashTelemetryForTests();
});

/** Flush pending microtasks (readyPromise -> sendEmbed continuation). */
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function lastChild(): FakeChild {
  return forkedChildren[forkedChildren.length - 1];
}

/**
 * A client whose restart policy runs on a clock the test drives.
 *
 * The client's real policy spaces respawns after a crash (so a crash-looping
 * worker cannot burn its cap in one burst). Tests that want to reach the cap
 * must therefore let time pass between crashes. Injecting the clock rather than
 * using fake timers keeps the existing microtask-flushing helpers above working
 * unchanged.
 */
function clientWithControlledClock(): { client: EmbedClient; advance: (ms: number) => void } {
  let current = 1_000;
  const policy = new UtilityRestartPolicy({
    service: 'kangentic-embeddings',
    maxCrashes: 3,
    now: () => current,
  });
  return {
    client: new EmbedClient(TEST_MODEL, 'auto', policy),
    advance: (ms: number) => {
      current += ms;
    },
  };
}

/** Bring a fresh client to the point where its worker is spawned and ready. */
async function embedAfterReady(
  client: EmbedClient,
  texts: string[],
  opts?: { timeoutMs?: number },
): Promise<{ promise: Promise<Float32Array[] | null>; child: FakeChild }> {
  const promise = client.embed(texts, opts);
  const child = lastChild();
  child.emit('message', { type: 'ready' });
  await flush();
  return { promise, child };
}

describe('EmbedClient', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    forkedChildren.length = 0;
    mockFork.mockImplementation(() => {
      const child = makeFakeChild();
      forkedChildren.push(child);
      return child;
    });
  });

  it('short-circuits an empty batch to [] without forking', async () => {
    const client = new EmbedClient(TEST_MODEL);
    await expect(client.embed([])).resolves.toEqual([]);
    expect(mockFork).not.toHaveBeenCalled();
  });

  it('forks + inits the worker, and resolves the posted vectors on a ready + result round-trip', async () => {
    const client = new EmbedClient(TEST_MODEL);
    const { promise, child } = await embedAfterReady(client, ['hello']);

    // The worker was forked once and sent an init then the embed request.
    expect(mockFork).toHaveBeenCalledTimes(1);
    expect(child.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'init' }));
    expect(child.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'embed', id: 1, texts: ['hello'] }),
    );

    const vectors = [new Float32Array([0.1, 0.2, 0.3])];
    child.emit('message', { type: 'result', id: 1, vectors });

    await expect(promise).resolves.toBe(vectors);
    client.dispose();
  });

  it('resolves null when the worker replies with an error for the request', async () => {
    const client = new EmbedClient(TEST_MODEL);
    const { promise, child } = await embedAfterReady(client, ['x']);

    child.emit('message', { type: 'error', id: 1 });

    await expect(promise).resolves.toBeNull();
    client.dispose();
  });

  // The latch is module-level (once per run), so this is the only test here that
  // sends an init error and it checks both halves in order.
  it('reports a worker init failure once, with a fixed message and no worker text, and degrades to null', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const client = new EmbedClient(TEST_MODEL);
      const promise = client.embed(['x']);
      const child = lastChild();
      // No id: an init error (model load / backend), not a failed request.
      child.emit('message', { type: 'error', message: 'cannot open C:\\Users\\dev\\models\\test-model' });
      child.emit('message', { type: 'error', message: 'second init failure' });
      await expect(promise).resolves.toBeNull();

      expect(mockSendHandledFailure).toHaveBeenCalledTimes(1);
      const [source, error, tags, contexts, fingerprint] = mockSendHandledFailure.mock.calls[0];
      expect(source).toBe('embed_worker');
      expect(error).toMatchObject({ name: 'EmbedWorkerInitError', message: 'The embedding worker could not initialize' });
      expect(tags).toEqual({ stage: 'init' });
      expect(contexts).toEqual({});
      expect(fingerprint).toEqual(['embed-worker', 'init']);
      client.dispose();
    } finally {
      warn.mockRestore();
    }
  });

  it('does not report a failed request (an error with an id) as an init failure', async () => {
    const client = new EmbedClient(TEST_MODEL);
    const { promise, child } = await embedAfterReady(client, ['x']);
    child.emit('message', { type: 'error', id: 1 });
    await expect(promise).resolves.toBeNull();
    // vi.clearAllMocks in beforeEach clears the earlier test's call, so any call here is this one's.
    expect(mockSendHandledFailure).not.toHaveBeenCalled();
    client.dispose();
  });

  it('resolves null when the request times out with no reply', async () => {
    const client = new EmbedClient(TEST_MODEL);
    // A tiny per-request budget; no result is emitted, so the timer fires.
    const { promise } = await embedAfterReady(client, ['x'], { timeoutMs: 10 });

    await expect(promise).resolves.toBeNull();
    client.dispose();
  });

  it('resolves null for requests over the queue cap without forking a second worker', async () => {
    const client = new EmbedClient(TEST_MODEL);
    // Fill the queue to its cap (64) with in-flight requests.
    const inFlight: Array<Promise<Float32Array[] | null>> = [];
    for (let index = 0; index < 64; index++) {
      inFlight.push(client.embed([`text-${index}`], { timeoutMs: 5000 }));
    }
    const child = lastChild();
    child.emit('message', { type: 'ready' });
    await flush();

    // The 65th request is rejected by backpressure, resolving null.
    await expect(client.embed(['overflow'])).resolves.toBeNull();
    // Only ever one worker.
    expect(mockFork).toHaveBeenCalledTimes(1);

    client.dispose();
    await Promise.all(inFlight);
  });

  it('resolves in-flight requests null on an unexpected worker exit and disables the layer after MAX_CRASHES', async () => {
    const { client, advance } = clientWithControlledClock();

    for (let cycle = 0; cycle < 3; cycle++) {
      const { promise, child } = await embedAfterReady(client, ['x'], { timeoutMs: 5000 });
      child.emit('exit');
      // The pending request resolves null when its worker dies.
      await expect(promise).resolves.toBeNull();
      // Clear the post-crash backoff so the next cycle may fork at all.
      advance(20_000);
    }

    // Three crashes disable the semantic layer.
    expect(client.crashed).toBe(true);
    expect(mockFork).toHaveBeenCalledTimes(3);

    // Further embeds short-circuit to null without forking again.
    await expect(client.embed(['again'])).resolves.toBeNull();
    expect(mockFork).toHaveBeenCalledTimes(3);
  });

  it('refuses to respawn immediately after a crash, so a crash loop cannot burn the cap in one burst', async () => {
    // The regression this guards: the client re-forked on the very next embed,
    // so a worker dying during init burned all three lives in milliseconds and
    // disabled semantic search for the whole app run with no in-app signal.
    // That is the three-exits-in-four-seconds signature seen in the wild.
    const { client, advance } = clientWithControlledClock();

    const { promise, child } = await embedAfterReady(client, ['x'], { timeoutMs: 5000 });
    child.emit('exit');
    await expect(promise).resolves.toBeNull();
    expect(mockFork).toHaveBeenCalledTimes(1);

    // Immediately embedding again must NOT fork a replacement.
    await expect(client.embed(['soon'])).resolves.toBeNull();
    expect(mockFork).toHaveBeenCalledTimes(1);
    expect(client.crashed).toBe(false);

    // Once the backoff elapses the client recovers on its own.
    advance(20_000);
    const recovered = await embedAfterReady(client, ['later'], { timeoutMs: 5000 });
    expect(mockFork).toHaveBeenCalledTimes(2);

    client.dispose();
    await recovered.promise;
  });

  it('recovers after the crash count decays, rather than staying dead until the app restarts', async () => {
    const { client, advance } = clientWithControlledClock();

    for (let cycle = 0; cycle < 3; cycle++) {
      const { promise, child } = await embedAfterReady(client, ['x'], { timeoutMs: 5000 });
      child.emit('exit');
      await expect(promise).resolves.toBeNull();
      advance(20_000);
    }
    expect(client.crashed).toBe(true);

    // Past the policy's 5-minute quiet window.
    advance(5 * 60_000);

    expect(client.crashed).toBe(false);
    const recovered = await embedAfterReady(client, ['after-decay'], { timeoutMs: 5000 });
    expect(mockFork).toHaveBeenCalledTimes(4);

    client.dispose();
    await recovered.promise;
  });

  it('dispose() kills the worker, resolves pending null, and refuses further work', async () => {
    const client = new EmbedClient(TEST_MODEL);
    const { promise, child } = await embedAfterReady(client, ['x'], { timeoutMs: 5000 });

    client.dispose();

    await expect(promise).resolves.toBeNull();
    expect(child.kill).toHaveBeenCalledTimes(1);
    // A disposed client never forks or embeds again.
    await expect(client.embed(['later'])).resolves.toBeNull();
    expect(mockFork).toHaveBeenCalledTimes(1);
  });

  it('passes the resolved device chain to the worker and records the active device from ready', async () => {
    const client = new EmbedClient(TEST_MODEL, 'cpu');
    const promise = client.embed(['hello']);
    const child = lastChild();

    expect(child.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'init', devices: ['cpu'] }),
    );
    // Unknown until the worker reports which provider it initialized on.
    expect(client.activeDevice).toBeNull();

    child.emit('message', { type: 'ready', device: 'cpu' });
    await flush();
    expect(client.activeDevice).toBe('cpu');

    child.emit('message', { type: 'result', id: 1, vectors: [new Float32Array([0.1])] });
    await promise;
    client.dispose();
  });

  it('clears the active device when the worker exits', async () => {
    const client = new EmbedClient(TEST_MODEL, 'cpu');
    const promise = client.embed(['x'], { timeoutMs: 5000 });
    const child = lastChild();

    child.emit('message', { type: 'ready', device: 'cpu' });
    await flush();
    expect(client.activeDevice).toBe('cpu');

    child.emit('exit');
    expect(client.activeDevice).toBeNull();

    await expect(promise).resolves.toBeNull();
    client.dispose();
  });

  it('recycles the worker after an idle timeout without counting it as a crash, and stays usable across repeated cycles', async () => {
    // killChild() (armed by the idle timer) nulls this.child before the
    // worker exits, so onWorkerExit() must read that exit as a non-current
    // child's and never as a crash. Counting it latches crashCount to
    // MAX_CRASHES after exactly 3 idle recycles, which this test would catch.
    vi.useFakeTimers();
    try {
      const client = new EmbedClient(TEST_MODEL);

      for (let cycle = 0; cycle < 4; cycle++) {
        const promise = client.embed(['x']);
        const child = lastChild();
        child.emit('message', { type: 'ready' });
        await vi.advanceTimersByTimeAsync(0);
        child.emit('message', { type: 'result', id: cycle + 1, vectors: [new Float32Array([0.1])] });
        await promise;

        // The idle timer arms once the request settles (armIdleShutdown in
        // embed()'s finally). Advancing past IDLE_SHUTDOWN_MS fires it, which
        // calls killChild() and nulls this.child before the worker exits.
        await vi.advanceTimersByTimeAsync(IDLE_SHUTDOWN_MS);
        // The real utilityProcess emits 'exit' asynchronously after kill();
        // the mock's kill() is a no-op, so simulate that exit explicitly.
        child.emit('exit');
      }

      // Four idle recycles are intentional teardowns, never crashes - the
      // layer must stay available (this is what keeps semantic search alive).
      expect(client.crashed).toBe(false);
      expect(mockFork).toHaveBeenCalledTimes(4);

      // Confirm it is still genuinely usable: the next embed forks a fresh
      // worker and completes normally.
      const finalPromise = client.embed(['still-alive']);
      const finalChild = lastChild();
      finalChild.emit('message', { type: 'ready' });
      await vi.advanceTimersByTimeAsync(0);
      const vectors = [new Float32Array([0.9])];
      finalChild.emit('message', { type: 'result', id: 5, vectors });
      await expect(finalPromise).resolves.toBe(vectors);

      client.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores a stale exit from a recycled worker after a replacement is already live, and still counts the replacement\'s own later crash', async () => {
    // Regression this pins: a killed worker's 'exit' arrives asynchronously,
    // potentially after an idle recycle has already forked and tracked a
    // replacement. Without the staleness guard in onWorkerExit(), that stale
    // exit would null the live child and drain/resolve the replacement's
    // in-flight request with null. The other half: the stale exit must leave
    // nothing behind that changes how the replacement's own exit is read, so
    // the replacement's later, genuine crash is still counted.
    vi.useFakeTimers();
    try {
      const currentTime = 1_000;
      const policy = new UtilityRestartPolicy({
        service: 'kangentic-embeddings',
        maxCrashes: 3,
        now: () => currentTime,
      });
      const recordCrashSpy = vi.spyOn(policy, 'recordCrash');
      const client = new EmbedClient(TEST_MODEL, 'auto', policy);

      // First worker: spawn, ready, complete one request so the idle timer
      // arms (armIdleShutdown bails out while pending.size > 0).
      const firstPromise = client.embed(['x'], { timeoutMs: 60_000 });
      const firstChild = lastChild();
      firstChild.emit('message', { type: 'ready' });
      await vi.advanceTimersByTimeAsync(0);
      firstChild.emit('message', { type: 'result', id: 1, vectors: [new Float32Array([0.1])] });
      await firstPromise;

      // Idle recycle fires: killChild() nulls this.child synchronously, but
      // does NOT emit 'exit' - the real
      // utilityProcess emits it asynchronously after kill(), and the mock's
      // kill() is a no-op, so firstChild survives as an emitter to fire later.
      await vi.advanceTimersByTimeAsync(IDLE_SHUTDOWN_MS);
      expect(firstChild.kill).toHaveBeenCalledTimes(1);

      // A fresh embed forks the replacement and tracks it as the live child
      // BEFORE the first worker's stale exit ever arrives.
      const secondPromise = client.embed(['y'], { timeoutMs: 60_000 });
      const secondChild = lastChild();
      expect(secondChild).not.toBe(firstChild);
      secondChild.emit('message', { type: 'ready' });
      await vi.advanceTimersByTimeAsync(0);

      // The stale exit from the recycled first worker arrives now, after the
      // replacement is already live with a request in flight.
      firstChild.emit('exit', 1);

      // Consequence 1: the stale exit must not null the live child or drain
      // the replacement's in-flight request - resolving it with its real
      // result (not null) proves both.
      const vectors = [new Float32Array([0.9])];
      secondChild.emit('message', { type: 'result', id: 2, vectors });
      await expect(secondPromise).resolves.toBe(vectors);

      // A follow-up embed still reuses the second (live) worker rather than
      // forking a third - further proof this.child was never nulled.
      expect(mockFork).toHaveBeenCalledTimes(2);

      // The idle recycle was already intentional before the stale exit
      // arrived, so no crash is recorded for it either way.
      expect(recordCrashSpy).not.toHaveBeenCalled();

      // Consequence 3: the replacement is the current child, so its own
      // later, GENUINE crash is counted rather than read as intentional.
      secondChild.emit('exit', 1);
      expect(recordCrashSpy).toHaveBeenCalledTimes(1);
      expect(recordCrashSpy).toHaveBeenCalledWith(1, expect.anything());
      expect(client.crashed).toBe(false);

      client.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['the first worker exits first', 'the second worker exits first'])(
    'two workers idle-recycled in turn are neither counted as a crash when %s',
    async (order) => {
      // One shared "intentional" flag covered only one of the two kills, so
      // whichever exit landed second was recorded as a crash.
      vi.useFakeTimers();
      try {
        const policy = new UtilityRestartPolicy({ service: 'kangentic-embeddings', maxCrashes: 3 });
        const recordCrashSpy = vi.spyOn(policy, 'recordCrash');
        const client = new EmbedClient(TEST_MODEL, 'auto', policy);

        const serveThenRecycle = async (requestId: number): Promise<FakeChild> => {
          const promise = client.embed(['x']);
          const child = lastChild();
          child.emit('message', { type: 'ready' });
          await vi.advanceTimersByTimeAsync(0);
          child.emit('message', { type: 'result', id: requestId, vectors: [new Float32Array([0.1])] });
          await promise;
          await vi.advanceTimersByTimeAsync(IDLE_SHUTDOWN_MS);
          expect(child.kill).toHaveBeenCalledTimes(1);
          return child;
        };
        const firstChild = await serveThenRecycle(1);
        const secondChild = await serveThenRecycle(2);
        expect(secondChild).not.toBe(firstChild);

        if (order === 'the first worker exits first') {
          firstChild.emit('exit', 0);
          secondChild.emit('exit', 0);
        } else {
          secondChild.emit('exit', 0);
          firstChild.emit('exit', 0);
        }

        expect(recordCrashSpy).not.toHaveBeenCalled();
        client.dispose();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('clears the active device as soon as the idle recycle kills the worker, before its exit lands', async () => {
    vi.useFakeTimers();
    try {
      const client = new EmbedClient(TEST_MODEL, 'cpu');
      const promise = client.embed(['x']);
      const child = lastChild();
      child.emit('message', { type: 'ready', device: 'cpu' });
      await vi.advanceTimersByTimeAsync(0);
      child.emit('message', { type: 'result', id: 1, vectors: [new Float32Array([0.1])] });
      await promise;
      expect(client.activeDevice).toBe('cpu');

      await vi.advanceTimersByTimeAsync(IDLE_SHUTDOWN_MS);
      expect(child.kill).toHaveBeenCalledTimes(1);
      // The Knowledge Graph status reads this; no worker is behind it now.
      expect(client.activeDevice).toBeNull();

      child.emit('exit');
      expect(client.activeDevice).toBeNull();
      client.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('dispose() during a cold init settles every caller waiting on the init at once, not at the init timeout', async () => {
    vi.useFakeTimers();
    try {
      const client = new EmbedClient(TEST_MODEL);
      let prewarmSettled = false;
      const warming = client.prewarm().then(() => {
        prewarmSettled = true;
      });
      const embedding = client.embed(['x'], { background: true });
      const child = lastChild();
      expect(mockFork).toHaveBeenCalledTimes(1);

      client.dispose();
      expect(child.kill).toHaveBeenCalledTimes(1);
      // Well short of INIT_TIMEOUT_MS, and the killed worker's exit has not
      // landed yet.
      await vi.advanceTimersByTimeAsync(0);

      expect(prewarmSettled).toBe(true);
      await expect(embedding).resolves.toBeNull();
      await warming;

      child.emit('exit');
    } finally {
      vi.useRealTimers();
    }
  });

  it('setWarmHold(true) suppresses the idle recycle, keeping the same worker resident', async () => {
    vi.useFakeTimers();
    try {
      const client = new EmbedClient(TEST_MODEL);
      const promise = client.embed(['x']);
      const child = lastChild();
      child.emit('message', { type: 'ready' });
      await vi.advanceTimersByTimeAsync(0);
      child.emit('message', { type: 'result', id: 1, vectors: [new Float32Array([0.1])] });
      await promise;

      client.setWarmHold(true);
      // No timer is pending while held, so a synchronous advance suffices.
      vi.advanceTimersByTime(IDLE_SHUTDOWN_MS);

      // No idle recycle: no shutdown message posted, and the next embed reuses
      // the same worker instead of forking a fresh one.
      expect(child.kill).not.toHaveBeenCalled();
      expect(mockFork).toHaveBeenCalledTimes(1);

      const secondPromise = client.embed(['still-warm']);
      expect(mockFork).toHaveBeenCalledTimes(1);
      // The worker's readyPromise is already resolved, so the request only
      // reaches sendEmbed() (and registers in `pending`) after a microtask
      // flush - flush before emitting the reply, or it arrives with no
      // matching pending entry and is silently dropped.
      await vi.advanceTimersByTimeAsync(0);
      child.emit('message', { type: 'result', id: 2, vectors: [new Float32Array([0.2])] });
      await secondPromise;

      client.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('setWarmHold(false) re-arms the idle recycle after a hold is released', async () => {
    vi.useFakeTimers();
    try {
      const client = new EmbedClient(TEST_MODEL);
      const promise = client.embed(['x']);
      const child = lastChild();
      child.emit('message', { type: 'ready' });
      await vi.advanceTimersByTimeAsync(0);
      child.emit('message', { type: 'result', id: 1, vectors: [new Float32Array([0.1])] });
      await promise;

      client.setWarmHold(true);
      await vi.advanceTimersByTimeAsync(IDLE_SHUTDOWN_MS);
      expect(mockFork).toHaveBeenCalledTimes(1);

      // Releasing the hold re-arms the idle timer immediately (not just on the
      // next embed), so the worker recycles on its own past the idle window.
      client.setWarmHold(false);
      await vi.advanceTimersByTimeAsync(IDLE_SHUTDOWN_MS);
      child.emit('exit');

      const nextPromise = client.embed(['recycled']);
      const nextChild = lastChild();
      expect(mockFork).toHaveBeenCalledTimes(2);
      nextChild.emit('message', { type: 'ready' });
      await vi.advanceTimersByTimeAsync(0);
      nextChild.emit('message', { type: 'result', id: 2, vectors: [new Float32Array([0.3])] });
      await nextPromise;

      expect(client.crashed).toBe(false);
      client.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not arm the idle timer with no child, so a later worker\'s genuine crash is still counted', async () => {
    // The latent latch: a hold released before any worker existed used to
    // arm a timer whose killChild() marked a shutdown as intentional with
    // nothing to kill, and the NEXT worker's genuine crash then read that
    // mark and was never recorded.
    vi.useFakeTimers();
    try {
      const policy = new UtilityRestartPolicy({ service: 'kangentic-embeddings', maxCrashes: 3 });
      const recordCrashSpy = vi.spyOn(policy, 'recordCrash');
      const client = new EmbedClient(TEST_MODEL, 'auto', policy);

      client.setWarmHold(true);
      client.setWarmHold(false);
      await vi.advanceTimersByTimeAsync(IDLE_SHUTDOWN_MS * 2);
      expect(mockFork).not.toHaveBeenCalled();

      const promise = client.embed(['x'], { timeoutMs: 60_000 });
      const child = lastChild();
      child.emit('message', { type: 'ready' });
      await vi.advanceTimersByTimeAsync(0);
      child.emit('exit', 1);
      await expect(promise).resolves.toBeNull();

      expect(recordCrashSpy).toHaveBeenCalledTimes(1);
      client.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('prewarm() forks + inits the worker and arms the idle timer without posting an embed', async () => {
    vi.useFakeTimers();
    try {
      const client = new EmbedClient(TEST_MODEL);
      const promise = client.prewarm();
      const child = lastChild();
      expect(child.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'init' }));
      child.emit('message', { type: 'ready' });
      await promise;
      expect(child.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'embed' }));

      // A second prewarm joins the live worker rather than forking again.
      await client.prewarm();
      expect(mockFork).toHaveBeenCalledTimes(1);

      // Nothing else ever touched the worker, and it still lets go on its own.
      await vi.advanceTimersByTimeAsync(IDLE_SHUTDOWN_MS);
      expect(child.kill).toHaveBeenCalledTimes(1);
      child.emit('exit');
      expect(client.crashed).toBe(false);

      client.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('an interactive embed with timeoutMs resolves null during a cold start while the init continues, and a later embed joins it with one fork', async () => {
    vi.useFakeTimers();
    try {
      const client = new EmbedClient(TEST_MODEL);
      // The palette's 400 ms budget against a worker still loading its model.
      const gaveUp = client.embed(['first'], { timeoutMs: 400 });
      const child = lastChild();
      await vi.advanceTimersByTimeAsync(400);
      await expect(gaveUp).resolves.toBeNull();

      // The init was not abandoned: the next query rides the same worker.
      const later = client.embed(['second'], { timeoutMs: 400 });
      expect(mockFork).toHaveBeenCalledTimes(1);
      child.emit('message', { type: 'ready' });
      await vi.advanceTimersByTimeAsync(0);
      const vectors = [new Float32Array([0.2])];
      child.emit('message', { type: 'result', id: 1, vectors });
      await expect(later).resolves.toBe(vectors);

      client.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a background embed waits out the cold start regardless of timeoutMs', async () => {
    vi.useFakeTimers();
    try {
      const client = new EmbedClient(TEST_MODEL);
      const promise = client.embed(['batch'], { timeoutMs: 400, background: true });
      const child = lastChild();
      let settled = false;
      void promise.then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(settled).toBe(false);

      child.emit('message', { type: 'ready' });
      await vi.advanceTimersByTimeAsync(0);
      const vectors = [new Float32Array([0.3])];
      child.emit('message', { type: 'result', id: 1, vectors });
      await expect(promise).resolves.toBe(vectors);

      client.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('waitForInteractiveIdle resolves once an interactive embed gave up inside ensureReady()', async () => {
    vi.useFakeTimers();
    try {
      const client = new EmbedClient(TEST_MODEL);
      const gaveUp = client.embed(['query'], { timeoutMs: 400 });
      let idleResolved = false;
      const idlePromise = client.waitForInteractiveIdle().then(() => {
        idleResolved = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(idleResolved).toBe(false);

      await vi.advanceTimersByTimeAsync(400);
      await expect(gaveUp).resolves.toBeNull();
      await idlePromise;
      expect(idleResolved).toBe(true);

      client.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a worker whose only caller gave up during init is still idle-recycled once ready', async () => {
    vi.useFakeTimers();
    try {
      const client = new EmbedClient(TEST_MODEL);
      const gaveUp = client.embed(['query'], { timeoutMs: 400 });
      const child = lastChild();
      await vi.advanceTimersByTimeAsync(400);
      await expect(gaveUp).resolves.toBeNull();

      // Ready lands with nobody waiting: the settle itself arms the timer.
      child.emit('message', { type: 'ready' });
      await vi.advanceTimersByTimeAsync(IDLE_SHUTDOWN_MS);
      expect(child.kill).toHaveBeenCalledTimes(1);

      client.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('setWarmHold(false) with no hold taken leaves the running idle countdown untouched', async () => {
    // The getStatus poll shape: a "nothing to drain" pass releases a hold it
    // never took. If that restarted the countdown, the worker could never
    // expire while the Knowledge Graph tab (which polls every 1.5 s) was open.
    vi.useFakeTimers();
    try {
      const client = new EmbedClient(TEST_MODEL);
      const promise = client.embed(['x']);
      const child = lastChild();
      child.emit('message', { type: 'ready' });
      await vi.advanceTimersByTimeAsync(0);
      child.emit('message', { type: 'result', id: 1, vectors: [new Float32Array([0.1])] });
      await promise;

      await vi.advanceTimersByTimeAsync(IDLE_SHUTDOWN_MS - 60_000);
      client.setWarmHold(false);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(child.kill).toHaveBeenCalledTimes(1);

      client.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a worker over the commit ceiling is idle-recycled at the short window, still never while the drain holds it', async () => {
    vi.useFakeTimers();
    try {
      const readCommitBytes = vi.fn((pid: number) => (pid === 4242 ? WORKER_COMMIT_CEILING_BYTES + 1 : null));
      const client = new EmbedClient(TEST_MODEL, 'auto', undefined, { readCommitBytes });
      const promise = client.embed(['x']);
      const child = lastChild();
      child.pid = 4242;
      client.setWarmHold(true);
      child.emit('message', { type: 'ready' });
      await vi.advanceTimersByTimeAsync(0);
      child.emit('message', { type: 'result', id: 1, vectors: [new Float32Array([0.1])] });
      await promise;

      // Held by the drain: the short window does not apply either.
      await vi.advanceTimersByTimeAsync(HEAVY_IDLE_SHUTDOWN_MS * 3);
      expect(child.kill).not.toHaveBeenCalled();

      client.setWarmHold(false);
      await vi.advanceTimersByTimeAsync(HEAVY_IDLE_SHUTDOWN_MS - 1);
      expect(child.kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(child.kill).toHaveBeenCalledTimes(1);
      expect(readCommitBytes).toHaveBeenCalledWith(4242);

      client.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a worker exactly at the commit ceiling keeps the long window - the comparison is strict', async () => {
    // The test above only ever exercises ceiling+1, so a `>` flipped to `>=`
    // in overCommitCeiling() would pass it unnoticed. This pins the boundary
    // value itself.
    vi.useFakeTimers();
    try {
      const readCommitBytes = vi.fn((pid: number) => (pid === 4242 ? WORKER_COMMIT_CEILING_BYTES : null));
      const client = new EmbedClient(TEST_MODEL, 'auto', undefined, { readCommitBytes });
      const promise = client.embed(['x']);
      const child = lastChild();
      child.pid = 4242;
      child.emit('message', { type: 'ready' });
      await vi.advanceTimersByTimeAsync(0);
      child.emit('message', { type: 'result', id: 1, vectors: [new Float32Array([0.1])] });
      await promise;

      await vi.advanceTimersByTimeAsync(HEAVY_IDLE_SHUTDOWN_MS * 2);
      expect(child.kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(IDLE_SHUTDOWN_MS - HEAVY_IDLE_SHUTDOWN_MS * 2);
      expect(child.kill).toHaveBeenCalledTimes(1);
      expect(readCommitBytes).toHaveBeenCalledWith(4242);

      client.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a worker under the ceiling when its last request settles, and past it by the short window, is recycled then', async () => {
    // The ceiling used to be read only at the settle, so a worker that kept
    // growing afterwards kept the long window.
    vi.useFakeTimers();
    try {
      let commitBytes = WORKER_COMMIT_CEILING_BYTES - 1;
      const readCommitBytes = vi.fn((pid: number) => (pid === 4242 ? commitBytes : null));
      const client = new EmbedClient(TEST_MODEL, 'auto', undefined, { readCommitBytes });
      const promise = client.embed(['x']);
      const child = lastChild();
      child.pid = 4242;
      child.emit('message', { type: 'ready' });
      await vi.advanceTimersByTimeAsync(0);
      child.emit('message', { type: 'result', id: 1, vectors: [new Float32Array([0.1])] });
      await promise;

      commitBytes = WORKER_COMMIT_CEILING_BYTES + 1;
      await vi.advanceTimersByTimeAsync(HEAVY_IDLE_SHUTDOWN_MS - 1);
      expect(child.kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(child.kill).toHaveBeenCalledTimes(1);

      client.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('waitForInteractiveIdle resolves immediately when nothing is pending', async () => {
    const client = new EmbedClient(TEST_MODEL);
    await expect(client.waitForInteractiveIdle()).resolves.toBeUndefined();
    client.dispose();
  });

  it('waitForInteractiveIdle resolves immediately when only background requests are pending', async () => {
    const client = new EmbedClient(TEST_MODEL);
    const promise = client.embed(['x'], { timeoutMs: 5000, background: true });
    const child = lastChild();
    child.emit('message', { type: 'ready' });
    await flush();

    // A background-only pending request must not block interactive idle -
    // the whole point of the flag is that the background drain never counts
    // as "the worker is busy with something interactive".
    await expect(client.waitForInteractiveIdle()).resolves.toBeUndefined();

    child.emit('message', { type: 'result', id: 1, vectors: [new Float32Array([0.1])] });
    await promise;
    client.dispose();
  });

  it('waitForInteractiveIdle waits until an in-flight interactive (non-background) request settles', async () => {
    const client = new EmbedClient(TEST_MODEL);
    const interactivePromise = client.embed(['query'], { timeoutMs: 5000 });
    const child = lastChild();
    child.emit('message', { type: 'ready' });
    await flush();

    let idleResolved = false;
    const idlePromise = client.waitForInteractiveIdle().then(() => {
      idleResolved = true;
    });

    // Still pending: the interactive request has not settled yet.
    await flush();
    expect(idleResolved).toBe(false);

    child.emit('message', { type: 'result', id: 1, vectors: [new Float32Array([0.2])] });
    await interactivePromise;
    await idlePromise;
    expect(idleResolved).toBe(true);

    client.dispose();
  });

  it('does not resolve waitForInteractiveIdle while an interactive request is still inside the cold-start ensureReady() window (before ready)', async () => {
    // Pins the interactiveInFlightCount fix: the counter increments BEFORE
    // ensureReady() so a live query counts as in-flight during a cold worker
    // spawn/init, not only once the request reaches `pending` in sendEmbed().
    // If the counter were removed (falling back to a `pending`-only scan),
    // hasInteractiveInFlight() would see an empty `pending` during this
    // window and waitForInteractiveIdle() would resolve immediately here --
    // exactly the regression this test catches. Unlike the other
    // waitForInteractiveIdle tests, this one deliberately does NOT emit
    // 'ready' before calling waitForInteractiveIdle(), so it actually
    // exercises the cold-start window instead of the post-ready pending one.
    const client = new EmbedClient(TEST_MODEL);
    const interactivePromise = client.embed(['cold-query'], { timeoutMs: 5000 });

    let idleResolved = false;
    const idlePromise = client.waitForInteractiveIdle().then(() => {
      idleResolved = true;
    });

    // No 'ready' emitted yet -- the request is still inside ensureReady().
    await flush();
    expect(idleResolved).toBe(false);

    const child = lastChild();
    child.emit('message', { type: 'ready' });
    await flush();
    // Ready fired, but the interactive request itself has not settled (no
    // result reply yet), so idle must still not be resolved.
    expect(idleResolved).toBe(false);

    child.emit('message', { type: 'result', id: 1, vectors: [new Float32Array([0.3])] });
    await interactivePromise;
    await idlePromise;
    expect(idleResolved).toBe(true);

    client.dispose();
  });

  it('waitForInteractiveIdle resolves once an interactive request times out with no reply', async () => {
    const client = new EmbedClient(TEST_MODEL);
    const interactivePromise = client.embed(['query'], { timeoutMs: 10 });
    const child = lastChild();
    child.emit('message', { type: 'ready' });
    await flush();
    const idlePromise = client.waitForInteractiveIdle();

    await expect(interactivePromise).resolves.toBeNull();
    await expect(idlePromise).resolves.toBeUndefined();

    client.dispose();
  });

  it('degrades cleanly to null when the worker reports an init error before ready (no throw)', async () => {
    // An init/model-load failure surfaces as an 'error' message with no `id`,
    // before 'ready'. ensureReady()/embed() must degrade to null without
    // throwing, and the failure must not be silently retried mid-flight.
    const client = new EmbedClient(TEST_MODEL);
    const promise = client.embed(['x']);
    const child = lastChild();

    child.emit('message', { type: 'error', message: 'model load failed' });

    await expect(promise).resolves.toBeNull();

    // The failed init is memoized on the same child + readyPromise; a second
    // embed must still degrade to null without throwing or forking again.
    await expect(client.embed(['again'])).resolves.toBeNull();
    expect(mockFork).toHaveBeenCalledTimes(1);

    client.dispose();
  });

  it('forks the worker with stderr piped and stdin/stdout ignored so a crash can be explained', async () => {
    // DESKTOP-H: with Electron's default `inherit`, a packaged GUI build sent
    // the worker's uncaught-exception dump nowhere, and every report could
    // only say "exit code 1". Dropping `pipe` silently kills the diagnostic.
    // DESKTOP-S: putting `inherit` back in the stdout slot alongside that pipe
    // kills the main process outright on packaged Windows (see stderr-tail.ts).
    const client = new EmbedClient(TEST_MODEL);
    await embedAfterReady(client, ['x']);

    expect(mockFork).toHaveBeenCalledWith(
      expect.stringContaining('embed-worker.js'),
      [],
      expect.objectContaining({
        serviceName: 'kangentic-embeddings',
        stdio: ['ignore', 'ignore', 'pipe'],
      }),
    );
    client.dispose();
  });

  it("hands the worker's captured stderr to the restart policy on an unexpected exit, and exposes it as the crash reason", async () => {
    // The mocked app is unpackaged, so the client also passes chunks through
    // to this process's stderr; silence that for the test output.
    const stderrWrite = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      mockFork.mockImplementation(() => {
        const child = makeFakeChild(true);
        forkedChildren.push(child);
        return child;
      });
      const policy = new UtilityRestartPolicy({ service: 'kangentic-embeddings', maxCrashes: 3 });
      const recordCrashSpy = vi.spyOn(policy, 'recordCrash');
      const client = new EmbedClient(TEST_MODEL, 'auto', policy);
      const { promise, child } = await embedAfterReady(client, ['x'], { timeoutMs: 5000 });

      child.stderr?.emit('data', Buffer.from("Error: Cannot find module 'onnxruntime-common'\n"));
      child.stderr?.emit('data', Buffer.from('Require stack:\n'));
      child.emit('exit', 1);
      await expect(promise).resolves.toBeNull();

      expect(recordCrashSpy).toHaveBeenCalledTimes(1);
      const [exitCode, stderrTail] = recordCrashSpy.mock.calls[0];
      expect(exitCode).toBe(1);
      expect(stderrTail?.snapshot()).toBe("Error: Cannot find module 'onnxruntime-common'\nRequire stack:");
      expect(stderrWrite).toHaveBeenCalled();
      expect(client.crashReason).toBe("exited with code 1: Error: Cannot find module 'onnxruntime-common'");
    } finally {
      stderrWrite.mockRestore();
    }
  });

  // DESKTOP-38: on a Windows machine without the MSVC runtime, onnxruntime's binding fails to
  // load on every fork. The decay window used to re-fork it every five minutes for the whole
  // run, and every rebuilt client started with a fresh policy. Uses the client's own default
  // policy, so it also proves the client asks for the latch.
  it('stops forking for the run, across the decay window and a rebuilt client, once the worker cannot load its native runtime', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const stderrWrite = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      mockFork.mockImplementation(() => {
        const child = makeFakeChild(true);
        forkedChildren.push(child);
        return child;
      });
      const client = new EmbedClient(TEST_MODEL);
      const first = client.embed(['x']);
      const child = lastChild();
      child.stderr?.emit('data', Buffer.from(
        'node:internal/modules/cjs/loader:1921\n' +
          '  return process.dlopen(module, path.toNamespacedPath(filename));\n\n' +
          'Error: The specified module could not be found.\n' +
          '\\\\?\\C:\\Users\\dev\\AppData\\Local\\Programs\\Kangentic\\resources\\app.asar.unpacked\\node_modules\\onnxruntime-node\\bin\\napi-v6\\win32\\x64\\onnxruntime_binding.node\n' +
          "    at Object..node (node:internal/modules/cjs/loader:1921:18) {\n  code: 'ERR_DLOPEN_FAILED'\n}\n",
      ));
      child.emit('exit', 1);
      // Electron ends the dying worker's stderr pipe just after its exit; the report waits for it.
      child.stderr?.emit('end');
      await expect(first).resolves.toBeNull();
      await flush();

      expect(client.crashed).toBe(true);
      expect(client.loadFailed).toBe(true);
      expect(client.crashReason).toBe('exited with code 1: Error: The specified module could not be found.');

      // Past every backoff, then past the five-minute decay window: still no second fork.
      vi.setSystemTime(Date.now() + 30_000);
      await expect(client.embed(['x'])).resolves.toBeNull();
      vi.setSystemTime(Date.now() + 10 * 60_000);
      await expect(client.embed(['x'])).resolves.toBeNull();
      await client.prewarm();
      expect(mockFork).toHaveBeenCalledTimes(1);

      // The engine rebuilds its client on a model or acceleration change; the new one stays off.
      const rebuilt = new EmbedClient(TEST_MODEL, 'cpu');
      await expect(rebuilt.embed(['x'])).resolves.toBeNull();
      expect(mockFork).toHaveBeenCalledTimes(1);
      expect(rebuilt.crashed).toBe(true);
      expect(rebuilt.loadFailed).toBe(true);
      expect(rebuilt.crashReason).toBe('exited with code 1: Error: The specified module could not be found.');

      // One report for the run, grouped as an environment failure, with no path in its message.
      expect(mockReportHandledError).toHaveBeenCalledTimes(1);
      const [error, tags, contexts, fingerprint] = mockReportHandledError.mock.calls[0];
      expect((error as Error).message).toBe('kangentic-embeddings worker could not load a native module (ERR_DLOPEN_FAILED)');
      expect(tags).toMatchObject({ source: 'utility_process', service: 'kangentic-embeddings', code: 'ERR_DLOPEN_FAILED' });
      expect(fingerprint).toEqual(['handled-env', 'utility-process-load-failed', 'kangentic-embeddings', 'ERR_DLOPEN_FAILED']);
      expect((contexts as { utility_process: { stderrTail: string } }).utility_process.stderrTail).toContain('onnxruntime_binding.node');
      client.dispose();
      rebuilt.dispose();
    } finally {
      vi.useRealTimers();
      stderrWrite.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it('degrades to null and records the crash with no stderr tail when utilityProcess.fork() itself throws', async () => {
    // Distinct from the exit-path test above: here fork() never returns a
    // child at all (e.g. spawn ENOENT), so there is no stderr stream to
    // capture. recordCrash must still be reachable through the catch block
    // with a bare exit code and no third argument. Two independent
    // regressions land here: trying to read stderr off the not-yet-assigned
    // `child` throws (TypeError: Cannot read properties of undefined)
    // instead of degrading, and passing a StderrTail anyway (skipping that
    // dereference) still fails the toHaveBeenCalledWith(null) arity check
    // below on its own. Both were confirmed red separately against a
    // temporarily reintroduced StderrTail in this catch branch.
    const forkError = new Error('spawn ENOENT');
    mockFork.mockImplementationOnce(() => {
      throw forkError;
    });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const policy = new UtilityRestartPolicy({ service: 'kangentic-embeddings', maxCrashes: 3 });
    const recordCrashSpy = vi.spyOn(policy, 'recordCrash');
    const client = new EmbedClient(TEST_MODEL, 'auto', policy);

    await expect(client.embed(['x'])).resolves.toBeNull();

    expect(mockFork).toHaveBeenCalledTimes(1);
    expect(recordCrashSpy).toHaveBeenCalledTimes(1);
    expect(recordCrashSpy).toHaveBeenCalledWith(null, undefined, { cause: 'fork_failed' });
    // A single fork failure is one crash, not three - the client must not be
    // latched off after it.
    expect(client.crashed).toBe(false);
    warnSpy.mockRestore();
  });
});

describe('resolveDeviceChain', () => {
  it('forces CPU-only for the cpu preference on every platform', () => {
    expect(resolveDeviceChain('cpu', 'win32')).toEqual(['cpu']);
    expect(resolveDeviceChain('cpu', 'darwin')).toEqual(['cpu']);
    expect(resolveDeviceChain('cpu', 'linux')).toEqual(['cpu']);
  });

  it('prefers DirectML then CPU on Windows for auto and gpu', () => {
    expect(resolveDeviceChain('auto', 'win32')).toEqual(['dml', 'cpu']);
    expect(resolveDeviceChain('gpu', 'win32')).toEqual(['dml', 'cpu']);
  });

  it('prefers WebGPU then CPU off Windows for auto and gpu', () => {
    expect(resolveDeviceChain('auto', 'darwin')).toEqual(['webgpu', 'cpu']);
    expect(resolveDeviceChain('gpu', 'linux')).toEqual(['webgpu', 'cpu']);
  });
});
