/**
 * What the pty host waits for before it exits with the app: every PTY's exit
 * callback (one that lands after Node has stopped crashes the process, Sentry
 * DESKTOP-C), and then every transcript chunk. In that order, since an exit
 * flushes its session's last one, and `process.exit` would end the transcript
 * worker with it unwritten. Bounded: main stops waiting for this process at
 * its own deadline.
 */

const SHUTDOWN_POLL_MS = 25;

export interface ShutdownWait {
  waitMs: number;
  /** The PTYs and CLI runs the host still has. */
  liveChildCount(): number;
  /** Resolves once every transcript chunk is written. */
  drainTranscripts(): Promise<void>;
}

/** Resolves when the host may exit. Never rejects. */
export function waitToExit(wait: ShutdownWait): Promise<void> {
  return new Promise((resolve) => {
    const deadline = Date.now() + wait.waitMs;
    const poll = (): void => {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        resolve();
        return;
      }
      if (wait.liveChildCount() > 0) {
        setTimeout(poll, SHUTDOWN_POLL_MS);
        return;
      }
      setTimeout(resolve, remainingMs);
      void wait.drainTranscripts().then(resolve);
    };
    poll();
  });
}
