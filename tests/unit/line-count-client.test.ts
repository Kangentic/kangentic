import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';

/**
 * LineCountClient lifecycle + degradation contract, mirroring embed-client's
 * test shape. The real client talks to an Electron utilityProcess worker;
 * vitest has no Electron, so 'electron' is mocked with a fork that returns a
 * controllable EventEmitter "child". Every failure path must resolve `null`
 * (never throw) so diff-service.ts falls back to inline counting.
 */

const { mockFork, mockReportHandledError } = vi.hoisted(() => ({ mockFork: vi.fn(), mockReportHandledError: vi.fn() }));

vi.mock('electron', () => ({
  app: { isPackaged: false },
  utilityProcess: { fork: mockFork },
}));

// What main sends to error reporting for a file the worker could not count.
vi.mock('../../src/main/analytics/error-reporting', () => ({
  reportHandledError: mockReportHandledError,
}));

import { LineCountClient } from '../../src/main/git/line-count/line-count-client';
import { gitWorktreeReporter } from '../../src/main/git/git-worktree-report';
import { UtilityRestartPolicy } from '../../src/main/utility-process/restart-policy';

// Mirrors the private IDLE_SHUTDOWN_MS in line-count-client.ts.
const IDLE_SHUTDOWN_MS = 60_000;
// Comfortably past the largest UtilityRestartPolicy backoff step, so a test
// that wants the next respawn allowed does not encode the exact ladder.
const BACKOFF_CLEAR_MS = 20_000;
// Past the policy's decay window (5 min), after which the crash count resets.
const DECAY_MS = 5 * 60_000;

interface FakeChild extends EventEmitter {
  postMessage: ReturnType<typeof vi.fn>;
  kill: ReturnType<typeof vi.fn>;
  /** Present only when a test forks with a piped stderr (the real shape);
   *  absent otherwise, which the client must tolerate. */
  stderr?: EventEmitter;
}

const forkedChildren: FakeChild[] = [];

function makeFakeChild(withStderr = false): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.postMessage = vi.fn();
  child.kill = vi.fn();
  if (withStderr) child.stderr = new EventEmitter();
  return child;
}

function lastChild(): FakeChild {
  return forkedChildren[forkedChildren.length - 1];
}

describe('LineCountClient', () => {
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
    const client = new LineCountClient();
    await expect(client.countFiles([])).resolves.toEqual([]);
    expect(mockFork).not.toHaveBeenCalled();
  });

  it('forks the worker, posts a count request, and resolves the returned entries', async () => {
    const client = new LineCountClient();
    const promise = client.countFiles(['/mock/a.txt', '/mock/b.txt']);
    const child = lastChild();

    expect(mockFork).toHaveBeenCalledTimes(1);
    expect(child.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'count', id: 1, paths: ['/mock/a.txt', '/mock/b.txt'] }),
    );

    const entries = [
      { insertions: 3, binary: false },
      { insertions: 0, binary: true },
    ];
    child.emit('message', { type: 'result', id: 1, entries });

    await expect(promise).resolves.toBe(entries);
    client.dispose();
  });

  it('reuses the same worker across sequential requests', async () => {
    const client = new LineCountClient();
    const first = client.countFiles(['/mock/a.txt']);
    lastChild().emit('message', { type: 'result', id: 1, entries: [] });
    await first;

    const second = client.countFiles(['/mock/b.txt']);
    expect(mockFork).toHaveBeenCalledTimes(1);
    lastChild().emit('message', { type: 'result', id: 2, entries: [] });
    await second;

    client.dispose();
  });

  it('resolves null when the worker replies with an error for the request', async () => {
    const client = new LineCountClient();
    const promise = client.countFiles(['/mock/a.txt']);
    lastChild().emit('message', { type: 'error', id: 1, message: 'boom' });

    await expect(promise).resolves.toBeNull();
    client.dispose();
  });

  it('resolves null when the request times out with no reply', async () => {
    const client = new LineCountClient();
    const promise = client.countFiles(['/mock/a.txt'], 10);

    await expect(promise).resolves.toBeNull();
    client.dispose();
  });

  it('resolves in-flight requests null on an unexpected worker exit and disables offload after MAX_CRASHES', async () => {
    vi.useFakeTimers();
    try {
      const client = new LineCountClient();

      for (let cycle = 0; cycle < 3; cycle++) {
        const promise = client.countFiles(['/mock/a.txt']);
        lastChild().emit('exit');
        await expect(promise).resolves.toBeNull();
        // Clear the post-crash backoff so the next cycle is allowed to fork.
        // Without this the client refuses to respawn and the cap is never
        // reached, which is the whole point of the backoff (see the test below).
        await vi.advanceTimersByTimeAsync(BACKOFF_CLEAR_MS);
      }

      expect(client.crashed).toBe(true);
      expect(mockFork).toHaveBeenCalledTimes(3);

      // Further calls degrade to null without forking again, so diff-service.ts
      // always has a working inline fallback.
      await expect(client.countFiles(['/mock/again.txt'])).resolves.toBeNull();
      expect(mockFork).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses to respawn immediately after a crash, so a crash loop cannot burn the cap in one burst', async () => {
    // The regression this guards: the client used to re-fork on the very next
    // request, so a worker dying at startup burned all three lives in
    // milliseconds and disabled offload for the whole app run. That is the
    // three-exits-in-four-seconds signature that reached error reporting.
    vi.useFakeTimers();
    try {
      const client = new LineCountClient();

      const promise = client.countFiles(['/mock/a.txt']);
      lastChild().emit('exit');
      await expect(promise).resolves.toBeNull();
      expect(mockFork).toHaveBeenCalledTimes(1);

      // Immediately asking again must NOT fork a replacement...
      await expect(client.countFiles(['/mock/b.txt'])).resolves.toBeNull();
      expect(mockFork).toHaveBeenCalledTimes(1);
      expect(client.crashed).toBe(false);

      // ...but the client recovers on its own once the backoff elapses.
      await vi.advanceTimersByTimeAsync(BACKOFF_CLEAR_MS);
      const recovered = client.countFiles(['/mock/c.txt']);
      expect(mockFork).toHaveBeenCalledTimes(2);
      lastChild().emit('message', { type: 'result', id: 2, entries: [] });
      await recovered;

      client.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('recovers after the crash count decays, rather than staying dead for the app run', async () => {
    // lineCountClient is a module singleton nothing ever replaces, so before
    // the decay a single bad burst removed line-count offload until restart.
    vi.useFakeTimers();
    try {
      const client = new LineCountClient();

      for (let cycle = 0; cycle < 3; cycle++) {
        const promise = client.countFiles(['/mock/a.txt']);
        lastChild().emit('exit');
        await expect(promise).resolves.toBeNull();
        await vi.advanceTimersByTimeAsync(BACKOFF_CLEAR_MS);
      }
      expect(client.crashed).toBe(true);

      await vi.advanceTimersByTimeAsync(DECAY_MS);

      expect(client.crashed).toBe(false);
      const promise = client.countFiles(['/mock/after-decay.txt']);
      expect(mockFork).toHaveBeenCalledTimes(4);
      lastChild().emit('message', { type: 'result', id: 4, entries: [] });
      await promise;

      client.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('dispose() kills the worker, resolves pending null, and refuses further work', async () => {
    const client = new LineCountClient();
    const promise = client.countFiles(['/mock/a.txt']);
    const child = lastChild();

    client.dispose();

    await expect(promise).resolves.toBeNull();
    expect(child.kill).toHaveBeenCalledTimes(1);
    await expect(client.countFiles(['/mock/later.txt'])).resolves.toBeNull();
    expect(mockFork).toHaveBeenCalledTimes(1);
  });

  it('recycles the worker after an idle timeout without counting it as a crash', async () => {
    vi.useFakeTimers();
    try {
      const client = new LineCountClient();

      const promise = client.countFiles(['/mock/a.txt']);
      const child = lastChild();
      child.emit('message', { type: 'result', id: 1, entries: [] });
      await promise;

      await vi.advanceTimersByTimeAsync(IDLE_SHUTDOWN_MS);
      // The real utilityProcess emits 'exit' asynchronously after kill(); the
      // mock's kill() is a no-op, so simulate that exit explicitly.
      child.emit('exit');

      expect(client.crashed).toBe(false);

      const nextPromise = client.countFiles(['/mock/b.txt']);
      expect(mockFork).toHaveBeenCalledTimes(2);
      lastChild().emit('message', { type: 'result', id: 2, entries: [] });
      await nextPromise;

      client.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores a stale exit from a killed predecessor so it cannot null a freshly spawned replacement or resolve its in-flight request', async () => {
    // Mirrors the real utilityProcess timing gap: killChild() synchronously
    // nulls this.child and requests a kill, but the OS reaps the process (and
    // fires 'exit') asynchronously later - potentially after a replacement
    // has already been spawned and given work of its own.
    vi.useFakeTimers();
    try {
      const client = new LineCountClient();

      // C1 serves one request, then goes idle so the recycle timer fires.
      const firstPromise = client.countFiles(['/mock/a.txt']);
      const firstChild = lastChild();
      firstChild.emit('message', { type: 'result', id: 1, entries: [] });
      await firstPromise;

      // Idle recycle: killChild() nulls this.child synchronously. C1's real
      // 'exit' has NOT fired yet (we deliberately don't emit it here).
      await vi.advanceTimersByTimeAsync(IDLE_SHUTDOWN_MS);

      // Before C1's late exit arrives, a fresh request spawns its
      // replacement, C2, and leaves it with an in-flight request.
      const secondPromise = client.countFiles(['/mock/b.txt']);
      expect(mockFork).toHaveBeenCalledTimes(2);
      const secondChild = lastChild();
      expect(secondChild).not.toBe(firstChild);

      // C1's 'exit' now arrives late, after C2 is already tracked and has
      // work in flight.
      firstChild.emit('exit');

      // The stale exit must not have nulled the live child (C2) or resolved
      // C2's pending request - C2's own 'result' message must still resolve
      // it normally.
      const entries = [{ insertions: 5, binary: false }];
      secondChild.emit('message', { type: 'result', id: 2, entries });
      await expect(secondPromise).resolves.toBe(entries);
      expect(client.crashed).toBe(false);

      // If the stale exit had nulled this.child, this next call would fork a
      // THIRD child instead of reusing C2.
      const thirdPromise = client.countFiles(['/mock/c.txt']);
      expect(mockFork).toHaveBeenCalledTimes(2);
      secondChild.emit('message', { type: 'result', id: 3, entries: [] });
      await thirdPromise;

      client.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts a replacement\'s genuine crash that lands before its killed predecessor\'s exit, and never the predecessor\'s exit', async () => {
    vi.useFakeTimers();
    try {
      const policy = new UtilityRestartPolicy({ service: 'kangentic-line-count', maxCrashes: 3 });
      const recordCrashSpy = vi.spyOn(policy, 'recordCrash');
      const client = new LineCountClient(policy);

      const firstPromise = client.countFiles(['/mock/a.txt']);
      const firstChild = lastChild();
      firstChild.emit('message', { type: 'result', id: 1, entries: [] });
      await firstPromise;
      await vi.advanceTimersByTimeAsync(IDLE_SHUTDOWN_MS);
      expect(firstChild.kill).toHaveBeenCalledTimes(1);

      // C2 crashes for real while C1's kill is still outstanding. A shared
      // "intentional" flag set by C1's kill read this crash as intentional.
      const secondPromise = client.countFiles(['/mock/b.txt']);
      const secondChild = lastChild();
      expect(secondChild).not.toBe(firstChild);
      secondChild.emit('exit', 1);
      await expect(secondPromise).resolves.toBeNull();
      expect(recordCrashSpy).toHaveBeenCalledTimes(1);
      expect(recordCrashSpy.mock.calls[0][0]).toBe(1);

      firstChild.emit('exit', 0);
      expect(recordCrashSpy).toHaveBeenCalledTimes(1);

      client.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts the next worker\'s crash after the idle timer of a crashed worker fires with nothing to kill', async () => {
    // A crash leaves the idle timer armed. When it fires there is no child,
    // and a kill with no child must mark nothing that the next worker's
    // genuine crash could be read through.
    vi.useFakeTimers();
    try {
      const policy = new UtilityRestartPolicy({ service: 'kangentic-line-count', maxCrashes: 3 });
      const recordCrashSpy = vi.spyOn(policy, 'recordCrash');
      const client = new LineCountClient(policy);

      const firstPromise = client.countFiles(['/mock/a.txt']);
      const firstChild = lastChild();
      firstChild.emit('message', { type: 'result', id: 1, entries: [] });
      await firstPromise;
      firstChild.emit('exit', 1);
      expect(recordCrashSpy).toHaveBeenCalledTimes(1);

      // Past the idle window, which is also past the post-crash backoff.
      await vi.advanceTimersByTimeAsync(IDLE_SHUTDOWN_MS);

      const secondPromise = client.countFiles(['/mock/b.txt']);
      expect(mockFork).toHaveBeenCalledTimes(2);
      lastChild().emit('exit', 1);
      await expect(secondPromise).resolves.toBeNull();
      expect(recordCrashSpy).toHaveBeenCalledTimes(2);

      client.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('forks the worker with stderr piped and stdin/stdout ignored, the same shape as the embed worker', async () => {
    const client = new LineCountClient();
    const promise = client.countFiles(['/mock/a.txt']);
    lastChild().emit('message', { type: 'result', id: 1, entries: [] });
    await promise;

    expect(mockFork).toHaveBeenCalledWith(
      expect.stringContaining('line-count-worker.js'),
      [],
      expect.objectContaining({
        serviceName: 'kangentic-line-count',
        stdio: ['ignore', 'ignore', 'pipe'],
      }),
    );
    client.dispose();
  });

  it("hands the worker's captured stderr to the restart policy on an unexpected exit", async () => {
    // The mocked app is unpackaged, so the client also passes chunks through
    // to this process's stderr; silence that for the test output.
    const stderrWrite = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      mockFork.mockImplementation(() => {
        const child = makeFakeChild(true);
        forkedChildren.push(child);
        return child;
      });
      const policy = new UtilityRestartPolicy({ service: 'kangentic-line-count', maxCrashes: 3 });
      const recordCrashSpy = vi.spyOn(policy, 'recordCrash');
      const client = new LineCountClient(policy);
      const promise = client.countFiles(['/mock/a.txt']);
      const child = lastChild();

      child.stderr?.emit('data', Buffer.from('Error: worker blew up\n'));
      child.emit('exit', 1);
      await expect(promise).resolves.toBeNull();

      expect(recordCrashSpy).toHaveBeenCalledTimes(1);
      const [exitCode, stderrTail] = recordCrashSpy.mock.calls[0];
      expect(exitCode).toBe(1);
      expect(stderrTail?.snapshot()).toBe('Error: worker blew up');
      expect(policy.lastCrashDescription).toBe('exited with code 1: Error: worker blew up');
    } finally {
      stderrWrite.mockRestore();
    }
  });

  describe('a file the worker could not count', () => {
    /** The reports sent for the worker's relay, apart from any the restart policy sends. */
    function workerCountReports(): Array<[Error, Record<string, string>]> {
      return mockReportHandledError.mock.calls
        .map((call) => call as [Error, Record<string, string>])
        .filter(([, tags]) => tags.stage === 'untracked_count_worker');
    }

    beforeEach(() => {
      // The reporter sends each failure once per run, and one module instance serves the file.
      gitWorktreeReporter.reset();
    });

    it('is reported from the class, errno and syscall the worker relayed, and the request still resolves on its result', async () => {
      // The worker cannot report. Before the relay a full descriptor table in
      // the worker read as files with no lines, and nothing reached main.
      const client = new LineCountClient();
      const promise = client.countFiles(['/mock/a.txt']);
      const child = lastChild();

      child.emit('message', { type: 'handledError', errorName: 'Error', errorCode: 'EMFILE', syscall: 'open' });

      const reports = workerCountReports();
      expect(reports).toHaveLength(1);
      const [sent, tags] = reports[0];
      expect(sent.message).toBe('Handled git_worktree failure: Error');
      expect(tags).toMatchObject({ source: 'git_worktree', stage: 'untracked_count_worker', errno: 'EMFILE', syscall: 'open' });

      const entries = [{ insertions: 0, binary: false }];
      child.emit('message', { type: 'result', id: 1, entries });
      await expect(promise).resolves.toBe(entries);
      client.dispose();
    });

    it('is reported with the number of an errno that has no constant', async () => {
      const client = new LineCountClient();
      const promise = client.countFiles(['/mock/a.txt']);
      const child = lastChild();

      child.emit('message', { type: 'handledError', errorName: 'Error', errno: -102, syscall: 'open' });

      const reports = workerCountReports();
      expect(reports).toHaveLength(1);
      expect(reports[0][1]).toMatchObject({ stage: 'untracked_count_worker', errno: '-102', syscall: 'open' });

      child.emit('message', { type: 'result', id: 1, entries: [] });
      await promise;
      client.dispose();
    });

    it('sends no text from a relay whose fields are not a class name, an errno and a syscall', async () => {
      // A type does not survive the wire. Whatever arrives in these fields must
      // never become a tag, since a real failure's text names the user's file.
      const client = new LineCountClient();
      const promise = client.countFiles(['/mock/a.txt']);
      const child = lastChild();

      child.emit('message', {
        type: 'handledError',
        errorName: 'not a class name',
        errorCode: "EMFILE: too many open files, open '/mock/payroll.txt'",
        syscall: '/mock/payroll.txt',
      });

      const reports = workerCountReports();
      expect(reports).toHaveLength(1);
      const [sent, tags] = reports[0];
      expect(sent.message).toBe('Handled git_worktree failure: Error');
      expect(tags.error_name).toBe('Error');
      expect(tags.errno).toBeUndefined();
      expect(tags.syscall).toBeUndefined();
      expect(`${sent.message}\n${sent.stack}\n${Object.values(tags).join(' ')}`).not.toContain('payroll');

      child.emit('message', { type: 'result', id: 1, entries: [] });
      await promise;
      client.dispose();
    });

    it('sends only the class name when the relay fields arrive as a number, an object and an array', async () => {
      // The guards are on the type, apart from the shared patterns: a number or an
      // object put on the error as a name or errno would be coerced into a tag.
      const client = new LineCountClient();
      const promise = client.countFiles(['/mock/a.txt']);
      const child = lastChild();

      expect(() => child.emit('message', {
        type: 'handledError',
        errorName: 42,
        errorCode: { toString: () => 'EMFILE' },
        errno: 'payroll.txt',
        syscall: ['open'],
      })).not.toThrow();

      const reports = workerCountReports();
      expect(reports).toHaveLength(1);
      const [sent, tags] = reports[0];
      expect(tags.stage).toBe('untracked_count_worker');
      expect(tags.error_name).toBe('Error');
      expect(sent.message).toBe('Handled git_worktree failure: Error');
      expect(tags).not.toHaveProperty('errno');
      expect(tags).not.toHaveProperty('syscall');

      child.emit('message', { type: 'result', id: 1, entries: [] });
      await promise;
      client.dispose();
    });
  });

  describe('a request that times out', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('resolves null and stops the worker, without counting it as a crash, even when the killed worker exits afterwards', async () => {
      // A worker left running keeps counting a batch nobody reads, beside the inline
      // count main falls back to, and the next refresh would add another batch to it.
      vi.useFakeTimers();
      const policy = new UtilityRestartPolicy({ service: 'kangentic-line-count', maxCrashes: 3 });
      const recordCrashSpy = vi.spyOn(policy, 'recordCrash');
      const client = new LineCountClient(policy);

      const promise = client.countFiles(['/mock/a.txt'], 1_000);
      const child = lastChild();
      await vi.advanceTimersByTimeAsync(1_000);

      await expect(promise).resolves.toBeNull();
      expect(child.postMessage).toHaveBeenCalledWith({ type: 'shutdown' });
      expect(child.kill).toHaveBeenCalledTimes(1);

      // The OS reaps the killed worker later and its exit event arrives then.
      child.emit('exit', 1);
      expect(recordCrashSpy).not.toHaveBeenCalled();
      expect(client.crashed).toBe(false);
      client.dispose();
    });

    it('forks a new worker for the next request, which resolves on its own result', async () => {
      vi.useFakeTimers();
      const client = new LineCountClient();

      const first = client.countFiles(['/mock/a.txt'], 1_000);
      const firstChild = lastChild();
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(first).resolves.toBeNull();

      const second = client.countFiles(['/mock/b.txt']);
      expect(mockFork).toHaveBeenCalledTimes(2);
      const secondChild = lastChild();
      expect(secondChild).not.toBe(firstChild);
      const entries = [{ insertions: 7, binary: false }];
      secondChild.emit('message', { type: 'result', id: 2, entries });

      await expect(second).resolves.toBe(entries);
      expect(secondChild.kill).not.toHaveBeenCalled();
      client.dispose();
    });

    it('leaves the worker running while another request still waits on it, and that request resolves on its result', async () => {
      vi.useFakeTimers();
      const client = new LineCountClient();

      const timesOut = client.countFiles(['/mock/a.txt'], 1_000);
      const stillWaiting = client.countFiles(['/mock/b.txt'], 60_000);
      const child = lastChild();
      expect(mockFork).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1_000);
      await expect(timesOut).resolves.toBeNull();
      expect(child.kill).not.toHaveBeenCalled();

      const entries = [{ insertions: 3, binary: false }];
      child.emit('message', { type: 'result', id: 2, entries });
      await expect(stillWaiting).resolves.toBe(entries);
      expect(child.kill).not.toHaveBeenCalled();
      client.dispose();
    });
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
    const policy = new UtilityRestartPolicy({ service: 'kangentic-line-count', maxCrashes: 3 });
    const recordCrashSpy = vi.spyOn(policy, 'recordCrash');
    const client = new LineCountClient(policy);

    await expect(client.countFiles(['/mock/a.txt'])).resolves.toBeNull();

    expect(mockFork).toHaveBeenCalledTimes(1);
    expect(recordCrashSpy).toHaveBeenCalledTimes(1);
    expect(recordCrashSpy).toHaveBeenCalledWith(null, undefined, { cause: 'fork_failed' });
    // A single fork failure is one crash, not three - the client must not be
    // latched off after it.
    expect(client.crashed).toBe(false);
    warnSpy.mockRestore();
  });
});
