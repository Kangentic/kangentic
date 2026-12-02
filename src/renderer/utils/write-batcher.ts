/** Batches string emissions into a single flush per microtask.
 *
 *  Used by the terminal hook to coalesce synchronous bursts of xterm
 *  onData calls (e.g. from programmatic terminal.paste(), key-repeat,
 *  or the clipboard callback) into one write to the pty host. PTY byte
 *  order is preserved across sequential pty.write calls, so
 *  concatenating a burst into a single payload is safe.
 *
 *  Mouse reports go through the same queue. Until 2026-12-01 they were
 *  paced one per 16ms write instead, to work around Claude Code's
 *  fullscreen renderer splicing rows on a coalesced multi-line jump
 *  (anthropics/claude-code#83714). A re-verify on Claude Code 2.1.334
 *  found no blank or spliced rows with bursts of reports joined, so the
 *  pacing was removed. The rig and its numbers are in
 *  scripts/probe-claude-wheel-omission/.
 */

export interface WriteBatcher {
  /** Push data into the queue and schedule a microtask flush if not already scheduled. */
  schedule: (data: string) => void;
  /** Drain synchronously, writing everything queued as one payload. Safe to
   *  call when the queue is empty. */
  flush: () => void;
}

export function createWriteBatcher(write: (payload: string) => void): WriteBatcher {
  const queue: string[] = [];
  let microtaskScheduled = false;

  const flush = (): void => {
    // microtaskScheduled is deliberately left set: the still-pending
    // microtask resets it itself and then drains an already-empty queue,
    // so clearing it here would be redundant, not a leak fix.
    if (queue.length === 0) return;
    const payload = queue.length === 1 ? queue[0] : queue.join('');
    queue.length = 0;
    write(payload);
  };

  const schedule = (data: string): void => {
    queue.push(data);
    if (!microtaskScheduled) {
      microtaskScheduled = true;
      queueMicrotask(() => {
        microtaskScheduled = false;
        flush();
      });
    }
  };

  return { schedule, flush };
}
