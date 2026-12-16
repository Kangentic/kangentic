import { stripAnsiSequences } from './buffer/spawn-handoff';

/**
 * Output-settle handshake: wait until the TUI has actually rendered a
 * response to bytes we just wrote, rather than sleeping on the wall clock.
 *
 * Extracted from `paste-engine.ts` so the keystroke path
 * (`terminal-submit.ts`) can use the same primitive. Fixed sleeps are what
 * degrade under load: a 100ms gap tuned against an observed worst-case Ink
 * picker render is correct on an idle machine and wrong on a busy one. A
 * settle waits for the render itself, so it is fast when the machine is fast
 * and patient when it is not.
 *
 * Four outcomes, all bounded:
 *   - `idle`       data arrived, then `idleMs` of quiet. The happy path.
 *   - `cap`        data arrived but never went quiet (busy session). Bounded
 *                  by `capMs`.
 *   - `floor-only` no data ever arrived (hookless agent, dead TUI). Bounded
 *                  by `capMs`, floored by `floorMs`.
 *   - `exited`     the session ended. At once, whatever the floor: nothing is
 *                  left to draw or to write to.
 *
 * A chunk that draws nothing (`drawsNothing`) is not data here.
 *
 * WHICH EVENT TO OBSERVE is the caller's decision and it matters:
 * `SessionManager`'s `'data'` event is gated on renderer focus
 * (`focusedSessionIds`, default-closed), while `'data-tap'` fires regardless
 * of focus for a session someone subscribed to, which this wait does for its
 * own duration. A headless caller - auto_command injection into a task whose
 * terminal is not the visible one is the normal case, not the exception -
 * must observe `'data-tap'` or it will silently degrade to the wall-clock
 * floor for exactly the sessions it cares about. See the comment on
 * `focusedSessionIds` in `session-manager.ts`.
 */

/** A synchronized frame's markers (DEC 2026) and the cursor's show and hide. */
const FRAME_MARKERS = /\x1b\[\?(?:2026|25)[hl]/g;

/**
 * Whether a chunk repaints without changing the screen: frame markers with
 * nothing between them, as Codex sends while it reads keys. It says the program
 * is alive, not that it answered what was written.
 */
export function drawsNothing(chunk: unknown): boolean {
  return typeof chunk === 'string' && chunk.replace(FRAME_MARKERS, '') === '';
}

/** How much output `until` is matched against, escapes included: room for a phrase split between chunks. */
const RECENT_OUTPUT_CHARACTERS = 8_000;

/** Structural view of the emitter, so tests and rigs can supply a stub. */
export interface OutputSettleSource {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  off(event: string, listener: (...args: unknown[]) => void): unknown;
  /**
   * Ask for the session's raw output for the length of the wait. The pty
   * host sends a session's bytes to main only while someone is subscribed
   * (`SessionManager.subscribeDataTap`); a stub may omit it.
   */
  subscribeDataTap?(sessionId: string): () => void;
}

export interface OutputSettleResult {
  waitedMs: number;
  observedOutput: boolean;
  reason: 'idle' | 'cap' | 'floor-only' | 'exited';
}

/** Stage at which an abort landed, so callers can build a precise message. */
export type OutputSettleAbortStage = 'before' | 'during' | 'floor';

export interface OutputSettleOptions {
  /**
   * `'data-tap'` for focus-independent observation (headless callers),
   * `'data'` for the renderer-gated stream. See the module comment.
   */
  event: 'data' | 'data-tap';
  /** Quiet window after the most recent byte before declaring settle. */
  idleMs: number;
  /** Upper bound on the whole wait, whether or not output is ever seen. */
  capMs: number;
  /**
   * Text to wait for, matched with escapes and spaces removed: output before it
   * does not count. `capMs` still ends the wait.
   */
  until?: RegExp;
  /** Lower bound on the whole wait. Use 0 when no commit floor is needed. */
  floorMs: number;
  signal: AbortSignal;
  /**
   * Builds the rejection thrown on abort. Each caller keeps its own error
   * type: PasteEngine needs a `PasteSubmitError` its callers already catch,
   * TerminalSubmit needs a plain `Error` matching its abort convention.
   */
  abortError: (stage: OutputSettleAbortStage) => Error;
}

export function waitForOutputSettle(
  source: OutputSettleSource,
  sessionId: string,
  options: OutputSettleOptions,
): Promise<OutputSettleResult> {
  const { event, idleMs, capMs, until, floorMs, signal, abortError } = options;

  return new Promise<OutputSettleResult>((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError('before'));
      return;
    }

    const start = Date.now();
    let observedOutput = false;
    /** The stream's recent output as it came, while `until` has not shown: an escape can be split between chunks too. */
    let recentOutput = '';
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let capTimer: ReturnType<typeof setTimeout> | null = null;
    let resolved = false;
    const releaseTap = event === 'data-tap' ? source.subscribeDataTap?.(sessionId) : undefined;

    const cleanup = (): void => {
      source.off(event, onData);
      source.off('exit', onExit);
      releaseTap?.();
      signal.removeEventListener('abort', onAbort);
      if (idleTimer) clearTimeout(idleTimer);
      if (capTimer) clearTimeout(capTimer);
    };

    const finish = (reason: OutputSettleResult['reason']): void => {
      if (resolved) return;
      cleanup();
      const elapsed = Date.now() - start;
      const remainingFloor = Math.max(0, floorMs - elapsed);
      if (remainingFloor > 0) {
        // Settle landed inside the floor window; sleep the rest.
        const floorTimer = setTimeout(() => {
          if (resolved) return;
          resolved = true;
          signal.removeEventListener('abort', onFloorAbort);
          resolve({ waitedMs: Date.now() - start, observedOutput, reason });
        }, remainingFloor);
        const onFloorAbort = (): void => {
          if (resolved) return;
          resolved = true;
          clearTimeout(floorTimer);
          reject(abortError('floor'));
        };
        signal.addEventListener('abort', onFloorAbort, { once: true });
        return;
      }
      resolved = true;
      resolve({ waitedMs: elapsed, observedOutput, reason });
    };

    const onData = (...args: unknown[]): void => {
      if (args[0] !== sessionId) return;
      if (drawsNothing(args[1])) return;
      if (until && !observedOutput) {
        recentOutput = (recentOutput + String(args[1])).slice(-RECENT_OUTPUT_CHARACTERS);
        if (stripAnsiSequences(recentOutput).replace(/\s/g, '').search(until) === -1) return;
      }
      observedOutput = true;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => finish('idle'), idleMs);
    };

    const onExit = (...args: unknown[]): void => {
      if (args[0] !== sessionId || resolved) return;
      resolved = true;
      cleanup();
      resolve({ waitedMs: Date.now() - start, observedOutput, reason: 'exited' });
    };

    const onAbort = (): void => {
      if (resolved) return;
      resolved = true;
      cleanup();
      reject(abortError('during'));
    };

    source.on(event, onData);
    source.on('exit', onExit);
    signal.addEventListener('abort', onAbort, { once: true });
    capTimer = setTimeout(() => {
      finish(observedOutput ? 'cap' : 'floor-only');
    }, capMs);
  });
}
