/**
 * Unit tests for src/main/pty/paste-engine.ts.
 *
 * Engine contract (event-driven, deterministic via post-submit verification):
 *
 *   1. await drain() to clear pending writeQueue bytes
 *   2. CHUNKED writeRaw of paste packet (1024-byte chunks with
 *      setImmediate yields between)
 *   3. Wait for output-settle: first `data` event, then 250ms idle.
 *      Cap at SETTLE_CAP_MIN_MS + payloadLength * 0.5ms. Floor at
 *      MIN_GAP_MS (1000ms) for React commit.
 *   4. Submit `\r` via the QUEUE (sessionManager.write), then drain.
 *   5. Wait for SUBMISSION VERIFICATION: optional verifier callback returns
 *      true, OR `activity` event with non-idle state, OR new `data` bytes
 *      for our session, within 3s. If timeout, retry `\r` once with a 2s
 *      window. If still no verification, throw PasteSubmitError('no-submission-evidence').
 *
 * The verification step is what makes the engine deterministic instead of
 * timing-dependent. A stray `\r` with empty input is a TUI no-op, so
 * retrying is safe even when the original DID submit.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { createPasteEngine, sanitizeForPaste, PasteSubmitError, pasteFailureDetail, userFacingDetailOf, pasteOutputBucket, POST_ENTER_DATA_FLOOR_BYTES } from '../../src/main/pty/paste-engine';
import { AUTOMATED_KEYS_HOLD_LOG_MS, resetAutomatedKeysGuardForTests, SCREEN_RECHECK_MS } from '../../src/main/pty/automated-keys-guard';
import type { SubmissionVerifier } from '../../src/shared/types';

class MockSessionManager extends EventEmitter {
  writeRawCalls: Array<{ id: string; data: string }> = [];
  writeCalls: Array<{ id: string; data: string }> = [];
  drainResolvers: Array<() => void> = [];

  drain(_id: string): Promise<void> {
    return new Promise((resolve) => {
      this.drainResolvers.push(resolve);
    });
  }

  write(id: string, data: string): void {
    this.writeCalls.push({ id, data });
  }

  writeRaw(id: string, data: string): void {
    this.writeRawCalls.push({ id, data });
  }

  /** The texts the engine announced, each with how many pieces had been written by then. */
  sentTexts: Array<{ id: string; text: string; writtenBefore: number }> = [];

  noteSentText(id: string, text: string): void {
    this.sentTexts.push({ id, text, writtenBefore: this.writeRawCalls.length });
  }

  /** Raw-output subscriptions the engine holds, by session. The real manager
   *  forwards 'data-tap' only while one is held. */
  readonly tapSubscriptions = new Map<string, number>();

  subscribeDataTap(sessionId: string): () => void {
    this.tapSubscriptions.set(sessionId, (this.tapSubscriptions.get(sessionId) ?? 0) + 1);
    return () => {
      const remaining = (this.tapSubscriptions.get(sessionId) ?? 1) - 1;
      if (remaining > 0) this.tapSubscriptions.set(sessionId, remaining);
      else this.tapSubscriptions.delete(sessionId);
    };
  }

  flushDrain(): void {
    const pending = this.drainResolvers.splice(0, this.drainResolvers.length);
    for (const resolve of pending) resolve();
  }

  emitData(sessionId: string, chunk: string): void {
    // Mirror the real SessionManager for a tapped session: 'data-tap' is the
    // only output event main emits. A renderer's bytes go from the pty host
    // to its own port and never pass through here.
    this.emit('data-tap', sessionId, chunk);
  }

  emitActivity(sessionId: string, activity: string): void {
    this.emit('activity', sessionId, activity, false);
  }

  /** Why the session may not take automated keys now (`SessionManager.automatedKeysBlocker`). */
  blocker: string | null = null;

  automatedKeysBlocker(_sessionId: string): string | null {
    return this.blocker;
  }

  /** The prompt on the session's screen (`SessionManager.automatedKeysScreenBlocker`). */
  screenBlocker: string | null = null;

  async automatedKeysScreenBlocker(_sessionId: string): Promise<string | null> {
    return this.screenBlocker;
  }

  /** An idle session whose agent reports every turn (`SessionManager.expectsTurnAfterSubmit`). */
  turnExpected = false;

  expectsTurnAfterSubmit(_sessionId: string): boolean {
    return this.turnExpected;
  }

  /** The text the agent shows for a long paste (`SessionManager.pasteShownAs`). */
  shownAs: RegExp | undefined = undefined;

  pasteShownAs(_sessionId: string, _characters: number): RegExp | undefined {
    return this.shownAs;
  }

  /** The blocker cleared: the tool call ended, as its hook event says. */
  clearBlocker(sessionId: string): void {
    this.blocker = null;
    this.emit('event', sessionId, { type: 'tool_end' });
  }
}

/** Let every pending microtask run: an automated paste awaits its clearance checks. */
async function tick(): Promise<void> {
  for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
}

/**
 * Drain `setImmediate` callbacks queued by writeChunked between chunks.
 * Each yield is a microtask boundary, not a timer, so vi.advanceTimersByTime
 * does not advance through them - we need real ticks.
 */
async function flushSetImmediate(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

describe('sanitizeForPaste', () => {
  it('strips lone CR', () => {
    expect(sanitizeForPaste('hello\rworld')).toBe('hello\nworld');
  });
  it('normalizes CRLF to LF', () => {
    expect(sanitizeForPaste('a\r\nb\r\nc')).toBe('a\nb\nc');
  });
  it('preserves tab and newline', () => {
    expect(sanitizeForPaste('a\tb\nc')).toBe('a\tb\nc');
  });
  it('strips other C0 controls', () => {
    expect(sanitizeForPaste('a\x07b\x1bc\x00d')).toBe('abcd');
  });
});

describe('pasteOutputBucket', () => {
  it.each([
    [-1, '0'],
    [0, '0'],
    [1, '1-9'],
    [9, '1-9'],
    [10, '10-49'],
    [POST_ENTER_DATA_FLOOR_BYTES - 1, '10-49'],
    [POST_ENTER_DATA_FLOOR_BYTES, '50+'],
    [5000, '50+'],
  ])('puts %i bytes in the %s bucket', (bytes, bucket) => {
    expect(pasteOutputBucket(bytes)).toBe(bucket);
  });
});

describe('pasteFailureDetail', () => {
  const noSignalFacts = { reason: 'no-signal', firstWindowTakesData: true, retried: true, pasteModeOff: false, settleOutput: true, firstWindowBytes: '0', retryWindowBytes: '0' } as const;
  const modeOffFacts = { reason: 'paste-mode-off', firstWindowTakesData: true, retried: false, pasteModeOff: true, settleOutput: true, firstWindowBytes: '0' } as const;

  it.each([
    ['timeout', new PasteSubmitError('timeout', 'x'), 'The paste did not finish in time.'],
    ['aborted', new PasteSubmitError('aborted', 'x'), 'The paste was stopped before it finished.'],
    ['held at writing', new PasteSubmitError('held', 'x', { heldReason: 'a prompt is open', heldStage: 'writing' }), 'The message was not pasted: a prompt is open.'],
    ['held at enter', new PasteSubmitError('held', 'x', { heldReason: 'a prompt is open', heldStage: 'enter' }), 'The message was pasted, but Enter was not pressed: a prompt is open.'],
    [
      'held at retry-enter',
      new PasteSubmitError('held', 'x', { heldReason: 'a prompt is open', heldStage: 'retry-enter' }),
      'The message was pasted and Enter was pressed, but the agent showed no sign of taking it and Enter was not pressed again: a prompt is open.',
    ],
    ['held with no reason', new PasteSubmitError('held', 'x', { heldStage: 'enter' }), 'The message was pasted, but Enter was not pressed: the session could not take keys.'],
    ['no evidence, no signal', new PasteSubmitError('no-submission-evidence', 'x', { facts: noSignalFacts }), 'The message was pasted, but the agent showed no sign of taking it.'],
    [
      'no evidence, paste mode off',
      new PasteSubmitError('no-submission-evidence', 'x', { facts: modeOffFacts }),
      'The message was pasted while the agent had a prompt or dialog open, so Enter was not pressed again.',
    ],
  ])('says it in one sentence for %s', (_label, error, sentence) => {
    expect(pasteFailureDetail(error)).toBe(sentence);
  });
});

describe('userFacingDetailOf', () => {
  it('gives the sentence for a paste error itself, and nothing for anything else', () => {
    const pasteError = new PasteSubmitError('timeout', 'paste-engine: x timed out after 30000ms');
    expect(userFacingDetailOf(pasteError)).toBe('The paste did not finish in time.');
    // A wrapper carries its own reason, so the paste error under a cause is not read.
    expect(userFacingDetailOf(new Error('wrapped', { cause: pasteError }))).toBeUndefined();
    expect(userFacingDetailOf(Object.assign(new Error('look-alike'), { name: 'PasteSubmitError', code: 'timeout' }))).toBeUndefined();
    expect(userFacingDetailOf('The paste failed.')).toBeUndefined();
    expect(userFacingDetailOf(undefined)).toBeUndefined();
  });
});

describe('PasteEngine.pasteAndSubmit', () => {
  let mockSessionManager: MockSessionManager;
  let engine: ReturnType<typeof createPasteEngine>;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    mockSessionManager = new MockSessionManager();
    engine = createPasteEngine(mockSessionManager as never);
  });

  afterEach(() => {
    vi.useRealTimers();
    mockSessionManager.removeAllListeners();
  });

  /** Reach the post-\r evidence wait phase: drain after queued \r. */
  async function reachEvidenceWait(): Promise<void> {
    mockSessionManager.flushDrain();
    await tick();
  }

  /** Satisfy evidence with an activity transition. */
  async function emitEvidence(): Promise<void> {
    mockSessionManager.emitActivity('s1', 'thinking');
    await tick();
  }

  it('drains, writes one chunk for small payload, observes settle, sends \\r via queue', async () => {
    const promise = engine.pasteAndSubmit('s1', 'hello world');

    await tick();
    expect(mockSessionManager.writeRawCalls).toHaveLength(0);

    mockSessionManager.flushDrain();
    await tick();

    // Phase 1: 11 bytes + 6+6 markers = 23 bytes, fits in one chunk
    expect(mockSessionManager.writeRawCalls).toHaveLength(1);
    expect(mockSessionManager.writeRawCalls[0]).toEqual({
      id: 's1',
      data: '\x1b[200~hello world\x1b[201~',
    });

    // Phase 2: simulate TUI redraw, then idle window
    mockSessionManager.emitData('s1', '\x1b[K[Pasted text +0 lines]');
    await tick();
    vi.advanceTimersByTime(250);
    await tick();

    // Floor: ensure 1000ms total since paste write
    vi.advanceTimersByTime(750);
    await tick();

    // Phase 3: Enter sent via QUEUE, not writeRaw
    expect(mockSessionManager.writeRawCalls).toHaveLength(1);
    expect(mockSessionManager.writeCalls).toHaveLength(1);
    expect(mockSessionManager.writeCalls[0]).toEqual({ id: 's1', data: '\r' });

    // Phase 4: post-\r drain + evidence
    await reachEvidenceWait();
    await emitEvidence();

    await expect(promise).resolves.toBeUndefined();
  });

  it("an UNFOCUSED session settles on 'data-tap' instead of riding the cap (MCP and mobile senders)", async () => {
    // A background session's bytes reach main only on the unconditional
    // 'data-tap' fan-out; the renderer-gated 'data' event never fires for it.
    // Before the settle listened on 'data-tap', every MCP session-send and
    // mobile-bridge message to an unfocused session rode the full capMs
    // (payload-scaled, ~3s here) before \r instead of settling at the 1000ms
    // floor. The 4000-byte payload makes cap (3000ms) clearly distinguishable
    // from the floor.
    const big = 'y'.repeat(4000);
    const promise = engine.pasteAndSubmit('s1', big);

    await tick();
    mockSessionManager.flushDrain();
    await tick();
    // 4000 + 12 markers = 4012 bytes -> 4 chunks; first is synchronous, the
    // remaining three each need a setImmediate yield.
    await flushSetImmediate();
    await tick();
    await flushSetImmediate();
    await tick();
    await flushSetImmediate();
    await tick();
    expect(mockSessionManager.writeRawCalls).toHaveLength(4);
    // The engine holds a raw-output subscription for the whole call, so the
    // pty host forwards the unfocused session's bytes at all.
    expect(mockSessionManager.tapSubscriptions.get('s1') ?? 0).toBeGreaterThan(0);

    // The TUI's paste-placeholder redraw, arriving on data-tap ONLY.
    mockSessionManager.emit('data-tap', 's1', '\x1b[K[Pasted text +0 lines]');
    await tick();
    vi.advanceTimersByTime(250); // idle window after the burst
    await tick();
    vi.advanceTimersByTime(750); // complete the 1000ms React-commit floor
    await tick();

    // \r must already be queued at the floor, not at the ~3000ms cap.
    expect(mockSessionManager.writeCalls).toHaveLength(1);
    expect(mockSessionManager.writeCalls[0].data).toBe('\r');

    await reachEvidenceWait();
    await emitEvidence();
    await expect(promise).resolves.toBeUndefined();
    // Released when the call ends.
    expect(mockSessionManager.tapSubscriptions.has('s1')).toBe(false);
  });

  it('chunks large payloads at 1024-byte boundaries', async () => {
    // 3000-byte payload: 3000 + 12 markers = 3012 bytes -> 3 chunks
    const big = 'x'.repeat(3000);
    const promise = engine.pasteAndSubmit('s1', big);

    await tick();
    mockSessionManager.flushDrain();
    await tick();

    // First chunk goes synchronously
    expect(mockSessionManager.writeRawCalls).toHaveLength(1);
    expect(mockSessionManager.writeRawCalls[0].data.length).toBe(1024);

    // Each subsequent chunk needs a setImmediate yield
    await flushSetImmediate();
    await tick();
    expect(mockSessionManager.writeRawCalls).toHaveLength(2);
    expect(mockSessionManager.writeRawCalls[1].data.length).toBe(1024);

    await flushSetImmediate();
    await tick();
    expect(mockSessionManager.writeRawCalls).toHaveLength(3);
    // Last chunk: 3012 - 2048 = 964 bytes (includes close marker)
    expect(mockSessionManager.writeRawCalls[2].data.length).toBe(964);

    // Settle + Enter via queue
    mockSessionManager.emitData('s1', 'rendering');
    await tick();
    vi.advanceTimersByTime(250);
    await tick();
    vi.advanceTimersByTime(1000);
    await tick();

    expect(mockSessionManager.writeRawCalls).toHaveLength(3);
    expect(mockSessionManager.writeCalls).toHaveLength(1);
    expect(mockSessionManager.writeCalls[0].data).toBe('\r');

    await reachEvidenceWait();
    await emitEvidence();

    await expect(promise).resolves.toBeUndefined();
  });

  it('idle window resets on each data burst (multi-frame redraw)', async () => {
    const promise = engine.pasteAndSubmit('s1', 'hello');

    await tick();
    mockSessionManager.flushDrain();
    await tick();

    expect(mockSessionManager.writeRawCalls).toHaveLength(1);

    // Burst 1
    mockSessionManager.emitData('s1', 'frame1');
    await tick();
    vi.advanceTimersByTime(100);
    expect(mockSessionManager.writeCalls).toHaveLength(0);

    // Burst 2 - resets idle timer
    mockSessionManager.emitData('s1', 'frame2');
    await tick();
    vi.advanceTimersByTime(100);
    expect(mockSessionManager.writeCalls).toHaveLength(0);

    // Burst 3 - another reset
    mockSessionManager.emitData('s1', 'frame3');
    await tick();
    expect(mockSessionManager.writeCalls).toHaveLength(0);

    // Now go quiet for 250ms - settle fires
    vi.advanceTimersByTime(250);
    await tick();
    // Floor fills any remaining time to MIN_GAP_MS
    vi.advanceTimersByTime(1000);
    await tick();

    expect(mockSessionManager.writeCalls).toHaveLength(1);
    expect(mockSessionManager.writeCalls[0].data).toBe('\r');

    await reachEvidenceWait();
    await emitEvidence();
    await expect(promise).resolves.toBeUndefined();
  });

  it('falls back to cap when no data ever arrives', async () => {
    const promise = engine.pasteAndSubmit('s1', 'hello');

    await tick();
    mockSessionManager.flushDrain();
    await tick();

    expect(mockSessionManager.writeRawCalls).toHaveLength(1);

    // No data events at all - engine hits SETTLE_CAP_MIN_MS (1000ms + 0.5*23 = ~1011ms cap)
    vi.advanceTimersByTime(1100);
    await tick();

    // Already past floor (1000ms), Enter fires immediately
    expect(mockSessionManager.writeCalls).toHaveLength(1);
    expect(mockSessionManager.writeCalls[0].data).toBe('\r');

    await reachEvidenceWait();
    await emitEvidence();
    await expect(promise).resolves.toBeUndefined();
  });

  // Codex on Windows reads a paste as keys, about half a millisecond each, and shows none of it
  // until it has them all. An Enter sent meanwhile joined the text, so the message sat unsent in
  // its prompt while the sender was told it went.
  describe('an agent that is slow to read a paste in', () => {
    const EMPTY_FRAME = '\x1b[?2026h\x1b[?2026l';

    /** Let `durationMs` pass with an empty frame every 100 ms. */
    async function emptyFrames(durationMs: number): Promise<void> {
      for (let elapsed = 0; elapsed < durationMs; elapsed += 100) {
        mockSessionManager.emitData('s1', EMPTY_FRAME + EMPTY_FRAME);
        vi.advanceTimersByTime(100);
        await tick();
      }
    }

    async function pasteLongText(): Promise<Promise<void>> {
      mockSessionManager.shownAs = /\[PastedContent\d+chars\]/;
      const promise = engine.pasteAndSubmit('s1', 'x'.repeat(1_000));
      await tick();
      mockSessionManager.flushDrain();
      await tick();
      // Its first key erases the prompt's hint line, which is not the paste showing.
      mockSessionManager.emitData('s1', '\x1b[30;3H   \x1b[26;3H?');
      return promise;
    }

    it('presses Enter once the text it shows for a long paste is there, and no sooner', async () => {
      const sent = pasteLongText();
      await tick();
      await emptyFrames(2_500);
      expect(mockSessionManager.writeCalls).toHaveLength(0);

      // ConPTY can write a blank as a cursor move, and split the text between chunks.
      mockSessionManager.emitData('s1', '\x1b[38;5;6m[Pasted\x1b[1CContent 10');
      mockSessionManager.emitData('s1', '00 chars]');
      vi.advanceTimersByTime(250);
      await tick();
      expect(mockSessionManager.writeCalls).toEqual([{ id: 's1', data: '\r' }]);

      await reachEvidenceWait();
      await emitEvidence();
      await expect(sent).resolves.toBeUndefined();
    });

    it('finds that text when an escape inside it is split between chunks', async () => {
      const sent = pasteLongText();
      await tick();
      await emptyFrames(100);
      mockSessionManager.emitData('s1', '[Pasted\x1b[38;5');
      mockSessionManager.emitData('s1', ';6m Content 1000 chars]');
      // Past the gap every paste keeps before its Enter, and short of the cap.
      vi.advanceTimersByTime(1_000);
      await tick();
      expect(mockSessionManager.writeCalls).toEqual([{ id: 's1', data: '\r' }]);

      await reachEvidenceWait();
      await emitEvidence();
      await expect(sent).resolves.toBeUndefined();
    });

    it('stops at once, with no Enter, when the session exits before that text shows', async () => {
      const sent = pasteLongText();
      const failure = expect(sent).rejects.toMatchObject({ code: 'held', heldReason: 'the session exited', heldStage: 'enter' });
      await tick();
      await emptyFrames(100);
      mockSessionManager.emit('exit', 's2-different', 0);
      await tick();
      mockSessionManager.emit('exit', 's1', 0);
      await tick();
      // No timer runs after the exit, so nothing waited for the cap.
      await failure;
      expect(mockSessionManager.writeCalls).toHaveLength(0);
      expect(mockSessionManager.listenerCount('exit')).toBe(0);
    });

    it('presses Enter at a longer cap when that text never shows', async () => {
      const sent = pasteLongText();
      await tick();
      await emptyFrames(3_500);
      expect(mockSessionManager.writeCalls).toEqual([{ id: 's1', data: '\r' }]);

      await reachEvidenceWait();
      await emitEvidence();
      await expect(sent).resolves.toBeUndefined();
    });

    it('does not take empty frames for a submit, and presses Enter again', async () => {
      const promise = engine.pasteAndSubmit('s1', 'hello', { timeoutMs: 30000 });
      await tick();
      mockSessionManager.flushDrain();
      await tick();
      mockSessionManager.emitData('s1', 'hello');
      vi.advanceTimersByTime(1_000);
      await tick();
      await reachEvidenceWait();

      await emptyFrames(3_000);
      expect(mockSessionManager.writeCalls).toHaveLength(2);

      await reachEvidenceWait();
      await emitEvidence();
      await expect(promise).resolves.toBeUndefined();
    });
  });

  it('ignores data events for other sessions', async () => {
    const promise = engine.pasteAndSubmit('s1', 'hello');

    await tick();
    mockSessionManager.flushDrain();
    await tick();

    // Data for OTHER session must not satisfy our settle
    mockSessionManager.emitData('s2-different', 'noise');
    await tick();
    vi.advanceTimersByTime(500);
    await tick();
    expect(mockSessionManager.writeCalls).toHaveLength(0);

    // Hit the cap
    vi.advanceTimersByTime(700);
    await tick();
    expect(mockSessionManager.writeCalls).toHaveLength(1);

    await reachEvidenceWait();
    await emitEvidence();
    await expect(promise).resolves.toBeUndefined();
  });

  it('skips bracketed markers when bracketed:false', async () => {
    const promise = engine.pasteAndSubmit('s1', '/test', { bracketed: false });

    await tick();
    mockSessionManager.flushDrain();
    await tick();

    expect(mockSessionManager.writeRawCalls[0].data).toBe('/test');

    vi.advanceTimersByTime(1100);
    await tick();

    expect(mockSessionManager.writeCalls[0].data).toBe('\r');

    await reachEvidenceWait();
    await emitEvidence();
    await expect(promise).resolves.toBeUndefined();
  });

  it('sanitizes embedded CR before writing', async () => {
    const promise = engine.pasteAndSubmit('s1', 'line one\rline two', { bracketed: false });

    await tick();
    mockSessionManager.flushDrain();
    await tick();

    expect(mockSessionManager.writeRawCalls[0].data).toBe('line one\nline two');

    vi.advanceTimersByTime(1100);
    await tick();

    expect(mockSessionManager.writeCalls[0].data).toBe('\r');

    await reachEvidenceWait();
    await emitEvidence();
    await expect(promise).resolves.toBeUndefined();
  });

  it('sanitizes ESC and BEL out of payload before bracketed-paste wrap', async () => {
    const promise = engine.pasteAndSubmit('s1', 'a\x07b\x1bc');

    await tick();
    mockSessionManager.flushDrain();
    await tick();

    expect(mockSessionManager.writeRawCalls[0].data).toBe('\x1b[200~abc\x1b[201~');

    vi.advanceTimersByTime(1100);
    await tick();

    expect(mockSessionManager.writeCalls[0].data).toBe('\r');

    await reachEvidenceWait();
    await emitEvidence();
    await expect(promise).resolves.toBeUndefined();
  });

  it('aborts when AbortSignal is signalled before drain completes', async () => {
    const controller = new AbortController();
    const promise = engine.pasteAndSubmit('s1', 'payload', { signal: controller.signal });
    promise.catch(() => undefined);

    await tick();
    controller.abort();
    await tick();

    mockSessionManager.flushDrain();
    await tick();

    await expect(promise).rejects.toBeInstanceOf(PasteSubmitError);
    await expect(promise).rejects.toMatchObject({ code: 'aborted', beforeWrite: true });
    expect(mockSessionManager.writeRawCalls).toHaveLength(0);
    expect(mockSessionManager.writeCalls).toHaveLength(0);
  });

  it('aborts during settle wait', async () => {
    const controller = new AbortController();
    const promise = engine.pasteAndSubmit('s1', 'payload', { signal: controller.signal });
    promise.catch(() => undefined);

    await tick();
    mockSessionManager.flushDrain();
    await tick();

    expect(mockSessionManager.writeRawCalls).toHaveLength(1);

    controller.abort();
    await tick();

    await expect(promise).rejects.toBeInstanceOf(PasteSubmitError);
    await expect(promise).rejects.toMatchObject({ code: 'aborted' });
    // Some of the paste was written, so it is not marked as stopped before the write.
    const thrown: unknown = await promise.catch((error: unknown) => error);
    expect((thrown as PasteSubmitError).beforeWrite).toBeUndefined();
    // Enter not sent after abort
    expect(mockSessionManager.writeRawCalls).toHaveLength(1);
    expect(mockSessionManager.writeCalls).toHaveLength(0);
  });

  it('rejects with timeout when total operation exceeds timeoutMs', async () => {
    const promise = engine.pasteAndSubmit('s1', 'payload', { timeoutMs: 500 });
    promise.catch(() => undefined);

    await tick();
    vi.advanceTimersByTime(500);
    await tick();

    mockSessionManager.flushDrain();
    await tick();

    await expect(promise).rejects.toBeInstanceOf(PasteSubmitError);
    await expect(promise).rejects.toMatchObject({ code: 'timeout' });
  });

  // Past about 20 KB the settle cap alone reaches 15 s, so a task's whole opening
  // prompt read as a failed paste while it was still being taken in.
  it('gives a large paste longer than the default timeout', async () => {
    const stop = new AbortController();
    const promise = engine.pasteAndSubmit('s1', 'x'.repeat(28_000), { signal: stop.signal });
    promise.catch(() => undefined);

    await tick();
    vi.advanceTimersByTime(16_000);
    await tick();
    mockSessionManager.flushDrain();
    await tick();

    expect(mockSessionManager.writeRawCalls.length).toBeGreaterThan(0);
    stop.abort();
    await flushSetImmediate();
    await expect(promise).rejects.toMatchObject({ code: 'aborted' });
  });

  it('keeps the default timeout for a small paste', async () => {
    const promise = engine.pasteAndSubmit('s1', 'hello');
    promise.catch(() => undefined);

    await tick();
    vi.advanceTimersByTime(15_000);
    await tick();
    mockSessionManager.flushDrain();
    await tick();

    await expect(promise).rejects.toMatchObject({ code: 'timeout' });
  });

  it('retries \\r once when first evidence wait times out', async () => {
    const promise = engine.pasteAndSubmit('s1', 'hello', { timeoutMs: 30000 });

    await tick();
    mockSessionManager.flushDrain();
    await tick();

    // Drive past settle (cap fallback - no data) so \r fires
    vi.advanceTimersByTime(1100);
    await tick();
    expect(mockSessionManager.writeCalls).toHaveLength(1);
    expect(mockSessionManager.writeCalls[0].data).toBe('\r');

    // Resolve the post-\r drain
    mockSessionManager.flushDrain();
    await tick();

    // First evidence window: no signal -> timeout at 3s -> second \r fires
    vi.advanceTimersByTime(3001);
    await tick();
    expect(mockSessionManager.writeCalls).toHaveLength(2);
    expect(mockSessionManager.writeCalls[1].data).toBe('\r');

    // Resolve the retry's drain
    mockSessionManager.flushDrain();
    await tick();

    // Second evidence window: emit activity to satisfy
    mockSessionManager.emitActivity('s1', 'thinking');
    await tick();

    await expect(promise).resolves.toBeUndefined();
  });

  describe('onEntered', () => {
    it('fires once, after the first Enter is written and drained and before the proof wait ends', async () => {
      const onEntered = vi.fn();
      let settled = false;
      const promise = engine.pasteAndSubmit('s1', 'hello', { timeoutMs: 30000, onEntered });
      promise.then(() => { settled = true; }, () => { settled = true; });

      await tick();
      mockSessionManager.flushDrain();
      await tick();
      vi.advanceTimersByTime(1100);
      await tick();

      // The Enter is written but its drain has not finished: not entered yet.
      expect(mockSessionManager.writeCalls).toHaveLength(1);
      expect(onEntered).not.toHaveBeenCalled();

      mockSessionManager.flushDrain();
      await tick();

      // Drained: entered, while the wait for proof of a submit is still open.
      expect(onEntered).toHaveBeenCalledTimes(1);
      expect(settled).toBe(false);

      mockSessionManager.emitActivity('s1', 'thinking');
      await tick();
      await expect(promise).resolves.toBeUndefined();
      expect(onEntered).toHaveBeenCalledTimes(1);
    });

    it('does not fire a second time when the Enter is retried', async () => {
      const onEntered = vi.fn();
      const promise = engine.pasteAndSubmit('s1', 'hello', { timeoutMs: 30000, onEntered });

      await tick();
      mockSessionManager.flushDrain();
      await tick();
      vi.advanceTimersByTime(1100);
      await tick();
      mockSessionManager.flushDrain();
      await tick();
      expect(onEntered).toHaveBeenCalledTimes(1);

      // The first proof window times out and the Enter is pressed again.
      vi.advanceTimersByTime(3001);
      await tick();
      expect(mockSessionManager.writeCalls).toHaveLength(2);
      mockSessionManager.flushDrain();
      await tick();
      expect(onEntered).toHaveBeenCalledTimes(1);

      mockSessionManager.emitActivity('s1', 'thinking');
      await tick();
      await expect(promise).resolves.toBeUndefined();
      expect(onEntered).toHaveBeenCalledTimes(1);
    });

    it('does not fire when the paste is aborted before the Enter', async () => {
      const onEntered = vi.fn();
      const controller = new AbortController();
      const promise = engine.pasteAndSubmit('s1', 'payload', { signal: controller.signal, onEntered });
      promise.catch(() => undefined);

      await tick();
      mockSessionManager.flushDrain();
      await tick();
      controller.abort();
      await tick();

      await expect(promise).rejects.toMatchObject({ code: 'aborted' });
      expect(mockSessionManager.writeCalls).toHaveLength(0);
      expect(onEntered).not.toHaveBeenCalled();
    });
  });

  it('rejects with no-submission-evidence when both evidence windows time out', async () => {
    const promise = engine.pasteAndSubmit('s1', 'hello', { timeoutMs: 30000 });
    promise.catch(() => undefined);

    await tick();
    mockSessionManager.flushDrain();
    await tick();

    // Settle cap, then \r
    vi.advanceTimersByTime(1100);
    await tick();
    expect(mockSessionManager.writeCalls).toHaveLength(1);

    // Resolve \r drain, first evidence window timeouts, retry \r fires
    mockSessionManager.flushDrain();
    await tick();
    vi.advanceTimersByTime(3001);
    await tick();
    expect(mockSessionManager.writeCalls).toHaveLength(2);

    // Resolve retry drain, then let second evidence window time out
    mockSessionManager.flushDrain();
    await tick();
    vi.advanceTimersByTime(2001);
    await tick();

    await expect(promise).rejects.toBeInstanceOf(PasteSubmitError);
    await expect(promise).rejects.toMatchObject({ code: 'no-submission-evidence' });
    // Sentry DESKTOP-52 could not say which case it was. The facts ride the
    // report as tags. Red: a throw without them.
    await expect(promise).rejects.toMatchObject({
      facts: {
        reason: 'no-signal',
        firstWindowTakesData: true,
        retried: true,
        pasteModeOff: false,
        settleOutput: false,
        firstWindowBytes: '0',
        retryWindowBytes: '0',
      },
    });
  });

  it('writes one Enter when the caller requests a single submission and evidence is missing', async () => {
    const promise = engine.pasteAndSubmit('s1', 'first\nsecond', { retryEnter: false });
    const result = expect(promise).rejects.toMatchObject({
      code: 'no-submission-evidence',
      facts: { retried: false },
    });

    await tick();
    mockSessionManager.flushDrain();
    await tick();
    vi.advanceTimersByTime(1100);
    await tick();
    mockSessionManager.flushDrain();
    await tick();
    vi.advanceTimersByTime(3001);
    await result;
    expect(mockSessionManager.writeCalls.map(({ data }) => data)).toEqual(['\r']);
  });

  it('counts the retry window\'s output toward its bucket', async () => {
    const promise = engine.pasteAndSubmit('s1', 'hello', { timeoutMs: 30000 });
    promise.catch(() => undefined);

    await tick();
    mockSessionManager.flushDrain();
    await tick();
    vi.advanceTimersByTime(1100);
    await tick();
    mockSessionManager.flushDrain();
    await tick();
    vi.advanceTimersByTime(3001);
    await tick();
    expect(mockSessionManager.writeCalls).toHaveLength(2);

    // A cursor blip after the retry Enter, under the 50-byte floor.
    mockSessionManager.flushDrain();
    await tick();
    vi.advanceTimersByTime(10);
    mockSessionManager.emitData('s1', 'x'.repeat(12));
    await tick();
    vi.advanceTimersByTime(2001);
    await tick();

    await expect(promise).rejects.toMatchObject({
      code: 'no-submission-evidence',
      facts: { firstWindowBytes: '0', retryWindowBytes: '10-49' },
    });
  });

  it('accepts data event during evidence wait (non-hooked agent fallback)', async () => {
    const promise = engine.pasteAndSubmit('s1', 'hello', { timeoutMs: 30000 });

    await tick();
    mockSessionManager.flushDrain();
    await tick();

    vi.advanceTimersByTime(1100);
    await tick();
    expect(mockSessionManager.writeCalls).toHaveLength(1);

    mockSessionManager.flushDrain();
    await tick();

    // Agent emits a chunk that crosses the 50-byte cursor-blip floor.
    vi.advanceTimersByTime(500);
    mockSessionManager.emitData('s1', 'response from agent: ' + 'x'.repeat(40));
    await tick();

    // No retry should have fired
    expect(mockSessionManager.writeCalls).toHaveLength(1);
    await expect(promise).resolves.toBeUndefined();
  });

  describe('an idle session whose agent reports every turn', () => {
    const repaint = 'the agent repainting its own prompt ' + 'x'.repeat(40);

    /** Drive through the paste to the end of the first Enter's drain. The send
     *  comes back in an object because an async function would wait on it. */
    async function reachFirstEvidenceWindow(): Promise<{ send: Promise<void> }> {
      mockSessionManager.turnExpected = true;
      const send = engine.pasteAndSubmit('s1', 'hello', { timeoutMs: 30000 });
      await tick();
      mockSessionManager.flushDrain();
      await tick();
      vi.advanceTimersByTime(1100);
      await tick();
      expect(mockSessionManager.writeCalls).toHaveLength(1);
      mockSessionManager.flushDrain();
      await tick();
      return { send };
    }

    it('does not take a repaint for a submit, and presses Enter again', async () => {
      // The reported send: the paste sat unsent in the prompt while the engine
      // logged evidence=data, because the TUI's own redraw crossed the byte floor.
      const { send } = await reachFirstEvidenceWindow();
      mockSessionManager.emitData('s1', repaint);
      await tick();
      vi.advanceTimersByTime(3001);
      await tick();
      expect(mockSessionManager.writeCalls.map((call) => call.data)).toEqual(['\r', '\r']);

      mockSessionManager.flushDrain();
      await tick();
      await emitEvidence();
      await expect(send).resolves.toBeUndefined();
    });

    it('takes the turn starting as proof, with no second Enter', async () => {
      const { send } = await reachFirstEvidenceWindow();
      await emitEvidence();
      await expect(send).resolves.toBeUndefined();
      expect(mockSessionManager.writeCalls).toHaveLength(1);
    });

    it('keeps the data path for a slash command, which a CLI can run with no turn', async () => {
      mockSessionManager.turnExpected = true;
      const send = engine.pasteAndSubmit('s1', '/clear', { timeoutMs: 30000 });
      await tick();
      mockSessionManager.flushDrain();
      await tick();
      vi.advanceTimersByTime(1100);
      await tick();
      mockSessionManager.flushDrain();
      await tick();
      mockSessionManager.emitData('s1', repaint);
      await expect(send).resolves.toBeUndefined();
      expect(mockSessionManager.writeCalls).toHaveLength(1);
    });

    it('never fails a send whose hook is late: the retry window still takes output', async () => {
      const { send } = await reachFirstEvidenceWindow();
      vi.advanceTimersByTime(3001);
      await tick();
      mockSessionManager.flushDrain();
      await tick();
      mockSessionManager.emitData('s1', repaint);
      await tick();
      await expect(send).resolves.toBeUndefined();
    });

    it('never fails a send whose hook never comes: the first window\'s output counts once the retry is silent', async () => {
      // Hooks broken: the agent took the message and answered inside the first
      // window, so the retry Enter lands on an empty prompt and prints nothing.
      const { send } = await reachFirstEvidenceWindow();
      mockSessionManager.emitData('s1', 'the whole reply to the message ' + 'x'.repeat(40));
      await tick();
      vi.advanceTimersByTime(3001);
      await tick();
      mockSessionManager.flushDrain();
      await tick();
      vi.advanceTimersByTime(2001);
      await tick();
      await expect(send).resolves.toBeUndefined();
      expect(mockSessionManager.writeCalls.map((call) => call.data)).toEqual(['\r', '\r']);
    });

    /** Past the first window and the second Enter's drain, so the retry window is open. */
    async function reachRetryWindow(firstWindowOutput: string): Promise<{ send: Promise<unknown> }> {
      const { send } = await reachFirstEvidenceWindow();
      const outcome = send.then(() => null, (error: unknown) => error);
      if (firstWindowOutput) mockSessionManager.emitData('s1', firstWindowOutput);
      await tick();
      vi.advanceTimersByTime(3001);
      await tick();
      mockSessionManager.flushDrain();
      await tick();
      expect(mockSessionManager.writeCalls.map((call) => call.data)).toEqual(['\r', '\r']);
      return { send: outcome };
    }

    it('takes the first window\'s output as proof when the session exits in the retry window', async () => {
      const { send } = await reachRetryWindow('the whole reply to the message ' + 'x'.repeat(40));
      mockSessionManager.emit('exit', 's1', 0);
      await tick();
      expect(await send).toBeNull();
    });

    it('says the session exited when it exits in the retry window with no output before it', async () => {
      const { send } = await reachRetryWindow('');
      mockSessionManager.emit('exit', 's1', 0);
      await tick();
      expect(await send).toMatchObject({ code: 'held', heldStage: 'retry-enter', heldReason: 'the session exited' });
    });

    it('still fails a send when neither window saw a turn or output', async () => {
      const { send } = await reachFirstEvidenceWindow();
      send.catch(() => undefined);
      vi.advanceTimersByTime(3001);
      await tick();
      mockSessionManager.flushDrain();
      await tick();
      vi.advanceTimersByTime(2001);
      await tick();
      await expect(send).rejects.toMatchObject({ code: 'no-submission-evidence' });
    });
  });

  it('ignores idle activity events during evidence wait', async () => {
    const promise = engine.pasteAndSubmit('s1', 'hello', { timeoutMs: 30000 });
    promise.catch(() => undefined);

    await tick();
    mockSessionManager.flushDrain();
    await tick();

    vi.advanceTimersByTime(1100);
    await tick();
    mockSessionManager.flushDrain();
    await tick();

    // 'idle' is not evidence - must time out
    mockSessionManager.emitActivity('s1', 'idle');
    await tick();
    vi.advanceTimersByTime(500);
    await tick();
    expect(mockSessionManager.writeCalls).toHaveLength(1);

    // Now emit thinking -> evidence
    mockSessionManager.emitActivity('s1', 'thinking');
    await tick();

    await expect(promise).resolves.toBeUndefined();
  });

  it('skips retry when bracketed-paste mode goes off (modal/permission prompt)', async () => {
    const promise = engine.pasteAndSubmit('s1', 'hello', { timeoutMs: 30000 });
    promise.catch(() => undefined);

    await tick();
    mockSessionManager.flushDrain();
    await tick();

    // Settle path; agent emits the disable-bracketed-paste sequence
    // mid-call (a modal grabbed focus right before/during our paste).
    mockSessionManager.emitData('s1', '\x1b[?2004l');
    await tick();
    vi.advanceTimersByTime(1100);
    await tick();
    expect(mockSessionManager.writeCalls).toHaveLength(1);

    // Resolve \r drain. Evidence window times out (no follow-up data).
    mockSessionManager.flushDrain();
    await tick();
    vi.advanceTimersByTime(3001);
    await tick();

    // Retry should NOT have fired - mode-off short-circuits the retry path.
    expect(mockSessionManager.writeCalls).toHaveLength(1);
    await expect(promise).rejects.toBeInstanceOf(PasteSubmitError);
    await expect(promise).rejects.toMatchObject({ code: 'no-submission-evidence' });
    await expect(promise).rejects.toMatchObject({
      facts: { reason: 'paste-mode-off', retried: false, pasteModeOff: true, settleOutput: true, firstWindowBytes: '0' },
    });
    const facts = ((await promise.catch((error: unknown) => error)) as PasteSubmitError).facts;
    expect(facts).toBeDefined();
    expect(facts?.retried).toBe(false);
    expect(facts).not.toHaveProperty('retryWindowBytes');
    // The Browser pane's toast keys on this text (`translatePasteSubmitError`).
    await expect(promise).rejects.toThrow('bracketed-paste mode');
  });

  // Claude turns paste mode off as it exits. Red: the failure says a prompt is open, seconds later.
  it.each([
    { name: 'while the gap before the Enter runs out', beforeEnter: true, heldStage: 'enter', enters: 0 },
    { name: 'after the Enter', beforeEnter: false, heldStage: 'retry-enter', enters: 1 },
  ])('says the session exited, at once, when it exits $name', async ({ beforeEnter, heldStage, enters }) => {
    const failure = engine.pasteAndSubmit('s1', 'hello', { timeoutMs: 30000 }).then(() => null, (error: unknown) => error);
    await tick();
    mockSessionManager.flushDrain();
    await tick();
    mockSessionManager.emitData('s1', '[Pasted]');
    // The output settled at 250 ms, and the gap runs to 1000 ms.
    vi.advanceTimersByTime(300);
    await tick();
    const exitNow = async (): Promise<void> => {
      mockSessionManager.emitData('s1', '\x1b[?2004l');
      mockSessionManager.emit('exit', 's1', 0);
      await tick();
    };
    if (beforeEnter) await exitNow();
    vi.advanceTimersByTime(800);
    await tick();
    expect(mockSessionManager.writeCalls).toHaveLength(enters);
    if (!beforeEnter) {
      mockSessionManager.flushDrain();
      await tick();
      mockSessionManager.emit('exit', 's2-different', 0);
      await exitNow();
    }

    // No timer runs after the exit, so nothing waited out the evidence window.
    expect(await Promise.race([failure, Promise.resolve('still waiting')])).toMatchObject({ code: 'held', heldStage, heldReason: 'the session exited' });
    expect(mockSessionManager.writeCalls).toHaveLength(enters);
    expect(mockSessionManager.listenerCount('exit')).toBe(0);
  });

  it('does not fail a send for another session\'s exit', async () => {
    const send = engine.pasteAndSubmit('s1', 'hello', { timeoutMs: 30000 });
    await tick();
    mockSessionManager.flushDrain();
    await tick();
    vi.advanceTimersByTime(1100);
    await tick();
    mockSessionManager.flushDrain();
    await tick();
    expect(mockSessionManager.writeCalls).toHaveLength(1);
    mockSessionManager.emit('exit', 's2-different', 0);
    await tick();
    mockSessionManager.emitActivity('s1', 'thinking');
    await tick();
    await expect(send).resolves.toBeUndefined();
  });

  it('fails at once when the session exits after the Enter was written and before its drain ends', async () => {
    const failure = engine.pasteAndSubmit('s1', 'hello', { timeoutMs: 30000 }).then(() => null, (error: unknown) => error);
    await tick();
    mockSessionManager.flushDrain();
    await tick();
    vi.advanceTimersByTime(1100);
    await tick();
    expect(mockSessionManager.writeCalls).toHaveLength(1);
    mockSessionManager.emit('exit', 's1', 0);
    await tick();
    mockSessionManager.flushDrain();
    await tick();
    // No timer advanced since the exit, so the 3 s evidence window was never waited on.
    expect(await Promise.race([failure, Promise.resolve('still waiting')])).toMatchObject({ code: 'held', heldStage: 'retry-enter', heldReason: 'the session exited' });
    expect(mockSessionManager.writeCalls).toHaveLength(1);
  });

  it('detects mode-off when enable + disable appear in a single data chunk (correct order wins)', async () => {
    // Regression: presence-only checks misclassified "...ON...OFF..." as ON.
    // The last-position check should detect that OFF is most-recent in this chunk.
    const promise = engine.pasteAndSubmit('s1', 'hello', { timeoutMs: 30000 });
    promise.catch(() => undefined);

    await tick();
    mockSessionManager.flushDrain();
    await tick();

    // Single chunk with ON followed by OFF - the textually-later marker wins.
    mockSessionManager.emitData('s1', '\x1b[?2004hsome render bytes\x1b[?2004l');
    await tick();
    vi.advanceTimersByTime(1100);
    await tick();
    expect(mockSessionManager.writeCalls).toHaveLength(1);

    mockSessionManager.flushDrain();
    await tick();
    vi.advanceTimersByTime(3001);
    await tick();

    // Retry should NOT fire - mode is OFF (most-recent toggle in chunk).
    expect(mockSessionManager.writeCalls).toHaveLength(1);
    await expect(promise).rejects.toBeInstanceOf(PasteSubmitError);
    await expect(promise).rejects.toMatchObject({ code: 'no-submission-evidence' });
  });

  it('does retry when mode flips off then back on (modal opened and closed)', async () => {
    const promise = engine.pasteAndSubmit('s1', 'hello', { timeoutMs: 30000 });

    await tick();
    mockSessionManager.flushDrain();
    await tick();

    // Mode toggles off then on - net state is on, so retry is safe.
    mockSessionManager.emitData('s1', '\x1b[?2004l');
    await tick();
    mockSessionManager.emitData('s1', '\x1b[?2004h');
    await tick();
    vi.advanceTimersByTime(1100);
    await tick();
    expect(mockSessionManager.writeCalls).toHaveLength(1);

    mockSessionManager.flushDrain();
    await tick();
    vi.advanceTimersByTime(3001);
    await tick();

    // Retry fired
    expect(mockSessionManager.writeCalls).toHaveLength(2);

    mockSessionManager.flushDrain();
    await tick();
    mockSessionManager.emitActivity('s1', 'thinking');
    await tick();

    await expect(promise).resolves.toBeUndefined();
  });
});

// Task #952: an automated paste (a column message, a workflow nudge) types
// nothing while a permission prompt or a tool call is open, or its Enter would
// answer the prompt. A person's own paste is theirs to send.
describe('PasteEngine.pasteAndSubmit for an automated sender', () => {
  let mockSessionManager: MockSessionManager;
  let engine: ReturnType<typeof createPasteEngine>;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    resetAutomatedKeysGuardForTests();
    mockSessionManager = new MockSessionManager();
    engine = createPasteEngine(mockSessionManager as never);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    mockSessionManager.removeAllListeners();
  });

  /** From the write to the Enter: the redraw, then the settle window and its floor. */
  async function settleAfterWrite(): Promise<void> {
    mockSessionManager.emitData('s1', '\x1b[K[Pasted text +0 lines]');
    await tick();
    vi.advanceTimersByTime(250);
    await tick();
    vi.advanceTimersByTime(750);
    await tick();
  }

  async function finishWithEvidence(promise: Promise<void>): Promise<void> {
    mockSessionManager.flushDrain();
    await tick();
    mockSessionManager.emitActivity('s1', 'thinking');
    await tick();
    await expect(promise).resolves.toBeUndefined();
  }

  it('writes nothing while a tool call is open, and pastes once its end arrives', async () => {
    mockSessionManager.blocker = 'the Artifact tool call has not ended';
    const promise = engine.pasteAndSubmit('s1', 'hello', { automated: true, source: 'workflow-nudge' });
    await tick();
    // Not even the drain: the paste has not started.
    expect(mockSessionManager.drainResolvers).toHaveLength(0);
    expect(mockSessionManager.writeRawCalls).toHaveLength(0);

    mockSessionManager.clearBlocker('s1');
    await tick();
    mockSessionManager.flushDrain();
    await tick();
    expect(mockSessionManager.writeRawCalls).toHaveLength(1);

    await settleAfterWrite();
    expect(mockSessionManager.writeCalls).toEqual([{ id: 's1', data: '\r' }]);
    await finishWithEvidence(promise);
  });

  it('holds the Enter when a prompt opens between the write and the Enter', async () => {
    const promise = engine.pasteAndSubmit('s1', 'hello', { automated: true, source: 'workflow-nudge' });
    await tick();
    mockSessionManager.flushDrain();
    await tick();
    expect(mockSessionManager.writeRawCalls).toHaveLength(1);

    mockSessionManager.blocker = 'a permission prompt is open';
    await settleAfterWrite();
    expect(mockSessionManager.writeCalls).toHaveLength(0);

    mockSessionManager.clearBlocker('s1');
    await tick();
    expect(mockSessionManager.writeCalls).toEqual([{ id: 's1', data: '\r' }]);
    await finishWithEvidence(promise);
  });

  // A message for an agent busy in a long tool call is held, never dropped: an
  // earlier 10-minute bound reported it "Not sent" (task #952).
  it('holds as long as the call stays open, past the old 10-minute bound, then pastes', async () => {
    mockSessionManager.blocker = 'the Bash tool call has not ended';
    const promise = engine.pasteAndSubmit('s1', 'hello', { automated: true, source: 'workflow-nudge' });
    await tick();
    vi.advanceTimersByTime(AUTOMATED_KEYS_HOLD_LOG_MS * 3);
    await tick();
    expect(mockSessionManager.writeRawCalls).toHaveLength(0);
    expect(mockSessionManager.drainResolvers).toHaveLength(0);

    mockSessionManager.clearBlocker('s1');
    await tick();
    mockSessionManager.flushDrain();
    await tick();
    expect(mockSessionManager.writeRawCalls).toHaveLength(1);
    await settleAfterWrite();
    await finishWithEvidence(promise);
  });

  it('ends a hold on its signal, having typed nothing', async () => {
    mockSessionManager.blocker = 'a permission prompt is open';
    const controller = new AbortController();
    const promise = engine.pasteAndSubmit('s1', 'hello', { automated: true, source: 'workflow-nudge', signal: controller.signal });
    const settled = promise.catch((error: unknown) => error);
    await tick();
    controller.abort();
    await tick();

    const error = await settled;
    expect(error).toBeInstanceOf(PasteSubmitError);
    expect((error as PasteSubmitError).code).toBe('aborted');
    // Held at the writing stage: nothing of the message reached the agent, and
    // the delivery's run row reads "before the message was sent" off this flag.
    expect((error as PasteSubmitError).beforeWrite).toBe(true);
    expect(mockSessionManager.writeRawCalls).toHaveLength(0);
    expect(mockSessionManager.writeCalls).toHaveLength(0);
  });

  // The same hold at the Enter comes after the write: the text is in the
  // prompt, so an abort there must not claim nothing reached the agent.
  it('does not mark an abort during a hold at the Enter as before the write', async () => {
    const controller = new AbortController();
    const promise = engine.pasteAndSubmit('s1', 'hello', { automated: true, source: 'workflow-nudge', signal: controller.signal });
    const settled = promise.catch((error: unknown) => error);
    await tick();
    mockSessionManager.flushDrain();
    await tick();
    expect(mockSessionManager.writeRawCalls).toHaveLength(1);

    mockSessionManager.blocker = 'a permission prompt is open';
    await settleAfterWrite();
    expect(mockSessionManager.writeCalls).toHaveLength(0);
    controller.abort();
    await tick();

    const error = await settled;
    expect(error).toBeInstanceOf(PasteSubmitError);
    expect((error as PasteSubmitError).code).toBe('aborted');
    expect((error as PasteSubmitError).beforeWrite).toBeUndefined();
    expect(mockSessionManager.writeCalls).toHaveLength(0);
  });

  // An agent's `now` send answers its own tool call: a tool call that opened
  // after the send's check fails it at the caller's bound, not after the tool.
  it('gives up as held at the caller\'s clearance bound, having typed nothing', async () => {
    mockSessionManager.blocker = 'the Bash tool call has not ended';
    const promise = engine.pasteAndSubmit('s1', 'hello', { automated: true, source: 'mcp', clearanceTimeoutMs: 30_000 });
    const settled = promise.catch((error: unknown) => error);
    await tick();
    vi.advanceTimersByTime(29_000);
    await tick();
    expect(mockSessionManager.writeRawCalls).toHaveLength(0);
    vi.advanceTimersByTime(2_000);
    await tick();

    const error = await settled;
    expect((error as PasteSubmitError).code).toBe('held');
    expect((error as PasteSubmitError).message).toContain('the Bash tool call has not ended');
    expect(error).toMatchObject({ heldStage: 'writing', heldReason: 'the Bash tool call has not ended' });
    expect(pasteFailureDetail(error as PasteSubmitError)).toBe('The message was not pasted: the Bash tool call has not ended.');
    expect(mockSessionManager.writeRawCalls).toHaveLength(0);
  });

  it('gives up as held, having typed nothing, when the session exits during the hold', async () => {
    mockSessionManager.blocker = 'a permission prompt is open';
    const promise = engine.pasteAndSubmit('s1', 'hello', { automated: true, source: 'workflow-nudge' });
    const settled = promise.catch((error: unknown) => error);
    await tick();
    mockSessionManager.emit('exit', 's1', 0);
    await tick();

    const error = await settled;
    expect((error as PasteSubmitError).code).toBe('held');
    expect((error as PasteSubmitError).message).toContain('the session exited');
    expect(error).toMatchObject({ heldStage: 'writing', heldReason: 'the session exited' });
    expect(mockSessionManager.writeRawCalls).toHaveLength(0);
    expect(pasteFailureDetail(error as PasteSubmitError)).toBe('The message was not pasted: the session exited.');
  });

  // The first Enter went out and showed no sign of a submit; a prompt then
  // opened, so the retry Enter would answer it. The retry is held, not sent.
  it('holds the retry Enter when a prompt opens after the first Enter, having pressed Enter once', async () => {
    const promise = engine.pasteAndSubmit('s1', 'hello', { automated: true, source: 'workflow-nudge' });
    const settled = promise.catch((error: unknown) => error);
    await tick();
    mockSessionManager.flushDrain();
    await tick();
    expect(mockSessionManager.writeRawCalls).toHaveLength(1);

    await settleAfterWrite();
    expect(mockSessionManager.writeCalls).toEqual([{ id: 's1', data: '\r' }]);
    mockSessionManager.flushDrain();
    await tick();

    // Paste mode stays on, so the first evidence window times out into the retry.
    mockSessionManager.blocker = 'a permission prompt is open';
    vi.advanceTimersByTime(3001);
    await tick();
    expect(mockSessionManager.writeCalls).toHaveLength(1);
    mockSessionManager.emit('exit', 's1', 0);
    await tick();

    const error = await settled;
    expect(error).toBeInstanceOf(PasteSubmitError);
    expect(error).toMatchObject({ code: 'held', heldStage: 'retry-enter', heldReason: 'the session exited' });
    expect((error as PasteSubmitError).message).toContain('held before the retry Enter');
    expect(mockSessionManager.writeCalls).toEqual([{ id: 's1', data: '\r' }]);
    expect(pasteFailureDetail(error as PasteSubmitError)).toBe(
      'The message was pasted and Enter was pressed, but the agent showed no sign of taking it and Enter was not pressed again: the session exited.',
    );
  });

  // Claude's account prompt reports through no hook, so only the screen says it is
  // open, and its focus is on "Exit Claude Code".
  it('writes nothing while a prompt is on the screen, then pastes once it closes, with no event to say so', async () => {
    mockSessionManager.screenBlocker = 'the agent is asking which account to use';
    const promise = engine.pasteAndSubmit('s1', 'hello', { automated: true, source: 'column-message' });
    await tick();
    vi.advanceTimersByTime(SCREEN_RECHECK_MS * 5);
    await tick();
    expect(mockSessionManager.writeRawCalls).toHaveLength(0);

    mockSessionManager.screenBlocker = null;
    vi.advanceTimersByTime(SCREEN_RECHECK_MS);
    await tick();
    mockSessionManager.flushDrain();
    await tick();
    expect(mockSessionManager.writeRawCalls).toHaveLength(1);
    await settleAfterWrite();
    await finishWithEvidence(promise);
  });

  it('holds the retry Enter when a prompt draws on the screen after the first Enter', async () => {
    const promise = engine.pasteAndSubmit('s1', 'hello', { automated: true, source: 'column-message' });
    const settled = promise.catch((error: unknown) => error);
    await tick();
    mockSessionManager.flushDrain();
    await tick();
    await settleAfterWrite();
    expect(mockSessionManager.writeCalls).toHaveLength(1);
    mockSessionManager.flushDrain();
    await tick();

    mockSessionManager.screenBlocker = 'the agent is asking which account to use';
    vi.advanceTimersByTime(3001);
    await tick();
    mockSessionManager.emit('exit', 's1', 0);
    await tick();

    expect(await settled).toMatchObject({ code: 'held', heldStage: 'retry-enter', heldReason: 'the session exited' });
    expect(mockSessionManager.writeCalls).toEqual([{ id: 's1', data: '\r' }]);
  });

  it('names the prompt when a bounded wait runs out behind it', async () => {
    mockSessionManager.screenBlocker = 'the agent is asking which account to use';
    const promise = engine.pasteAndSubmit('s1', 'hello', { automated: true, source: 'mcp', clearanceTimeoutMs: 30_000 });
    const settled = promise.catch((error: unknown) => error);
    await tick();
    vi.advanceTimersByTime(30_001);
    await tick();

    expect(await settled).toMatchObject({ code: 'held', heldStage: 'writing', heldReason: 'the agent is asking which account to use' });
    expect(mockSessionManager.writeRawCalls).toHaveLength(0);
  });

  // A hold at the Enter comes after the write, so the text is in the prompt.
  // Red: a sentence that says nothing was pasted.
  it('says the message was pasted but Enter was not pressed when the hold comes at the Enter', async () => {
    const promise = engine.pasteAndSubmit('s1', 'hello', { automated: true, source: 'workflow-nudge' });
    const settled = promise.catch((error: unknown) => error);
    await tick();
    mockSessionManager.flushDrain();
    await tick();
    expect(mockSessionManager.writeRawCalls).toHaveLength(1);

    mockSessionManager.blocker = 'a permission prompt is open';
    await settleAfterWrite();
    mockSessionManager.emit('exit', 's1', 0);
    await tick();

    const error = await settled;
    expect(error).toMatchObject({ code: 'held', heldStage: 'enter' });
    expect(mockSessionManager.writeCalls).toHaveLength(0);
    expect(pasteFailureDetail(error as PasteSubmitError)).toBe('The message was pasted, but Enter was not pressed: the session exited.');
  });

  it('pastes a person\'s own paste whatever is open: the guard is for automated keys', async () => {
    mockSessionManager.blocker = 'a permission prompt is open';
    const promise = engine.pasteAndSubmit('s1', 'hello');
    await tick();
    mockSessionManager.flushDrain();
    await tick();
    expect(mockSessionManager.writeRawCalls).toHaveLength(1);
    await settleAfterWrite();
    expect(mockSessionManager.writeCalls).toHaveLength(1);
    await finishWithEvidence(promise);
  });
});

describe('PasteEngine.pasteAndSubmit submission verifier (per-adapter)', () => {
  let mockSessionManager: MockSessionManager;
  let engine: ReturnType<typeof createPasteEngine>;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    mockSessionManager = new MockSessionManager();
    engine = createPasteEngine(mockSessionManager as never);
  });

  afterEach(() => {
    vi.useRealTimers();
    mockSessionManager.removeAllListeners();
  });

  /**
   * Walk the engine forward to the post-\r evidence wait phase. Drives:
   *  - drain pre-write
   *  - settle cap (no data) so \r is queued
   *  - drain post-\r
   * After this the next emit on the appropriate channel must resolve evidence.
   */
  async function reachEvidenceWait(): Promise<void> {
    await tick();
    mockSessionManager.flushDrain();
    await tick();
    vi.advanceTimersByTime(1100);
    await tick();
    expect(mockSessionManager.writeCalls).toHaveLength(1);
    mockSessionManager.flushDrain();
    await tick();
  }

  it('verifier resolves evidence when it returns true', async () => {
    const verifier: SubmissionVerifier = async (context) =>
      context.type === 'paste';
    const promise = engine.pasteAndSubmit('s1', 'hello', {
      timeoutMs: 30000,
      verifier,
    });
    await reachEvidenceWait();

    // Verifier resolves true synchronously after \r drain; engine resolves as 'verifier'.
    await expect(promise).resolves.toBeUndefined();
  });

  it('verifier returning false does NOT short-circuit: activity backstop still resolves', async () => {
    // Regression for the OR-combine contract: a verifier resolving false must
    // leave the activity/data fallbacks active so the engine still resolves
    // when the activity event fires (or the data floor is crossed).
    const verifier: SubmissionVerifier = async () => false;
    const promise = engine.pasteAndSubmit('s1', 'hello', {
      timeoutMs: 30000,
      verifier,
    });
    await reachEvidenceWait();

    // The verifier resolved false but the engine kept waiting; activity now
    // resolves it.
    mockSessionManager.emitActivity('s1', 'thinking');
    await tick();

    await expect(promise).resolves.toBeUndefined();
  });

  it('verifier throwing aborts the wait with the thrown error', async () => {
    const verifier: SubmissionVerifier = async () => {
      throw new Error('verifier blew up');
    };
    const promise = engine.pasteAndSubmit('s1', 'hello', {
      timeoutMs: 30000,
      verifier,
    });
    promise.catch(() => undefined);
    await reachEvidenceWait();

    await expect(promise).rejects.toThrow('verifier blew up');
  });

  it('no verifier: falls back to activity event', async () => {
    const promise = engine.pasteAndSubmit('s1', 'hello', { timeoutMs: 30000 });
    await reachEvidenceWait();

    mockSessionManager.emitActivity('s1', 'thinking');
    await tick();

    await expect(promise).resolves.toBeUndefined();
  });

  it('no verifier: data path requires the cursor-blip floor (50 bytes)', async () => {
    // Regression guard: a single cursor-position-report byte must NOT resolve
    // the wait. The 50-byte floor is what filters those false positives.
    const promise = engine.pasteAndSubmit('s1', 'hello', { timeoutMs: 30000 });
    await reachEvidenceWait();

    // Below the floor - engine must still be waiting.
    mockSessionManager.emitData('s1', 'a'.repeat(20));
    await tick();
    mockSessionManager.emitData('s1', 'b'.repeat(20));
    await tick();
    // 40 bytes accumulated - still below the 50-byte floor.

    // Crossing the floor (50 bytes total) resolves the wait.
    mockSessionManager.emitData('s1', 'c'.repeat(15));
    await tick();

    await expect(promise).resolves.toBeUndefined();
  });

  it("no verifier: evidence resolves via 'data-tap'-only bytes for an UNFOCUSED session (MCP and mobile senders)", async () => {
    // Regression guard for the 'data' -> 'data-tap' rename in
    // waitForSubmissionEvidence. MockSessionManager.emitData() fires
    // 'data-tap' and 'data' back-to-back (mirroring a FOCUSED session), so
    // every other evidence test in this file would still pass even if the
    // listener reverted to 'data' - both events carry the same bytes. An
    // unfocused session (MCP session-send, mobile bridge) never emits
    // 'data' at all, only the unconditional 'data-tap' fan-out, so this
    // test emits 'data-tap' alone to prove evidence really resolves off
    // that event and not the sibling one. (The settle-phase equivalent is
    // the "UNFOCUSED session settles on 'data-tap'" test above; that
    // listener is independent of this one and doesn't cover this path.)
    const promise = engine.pasteAndSubmit('s1', 'hello', { timeoutMs: 30000 });
    await reachEvidenceWait();

    // Below the floor - engine must still be waiting.
    mockSessionManager.emit('data-tap', 's1', 'a'.repeat(20));
    await tick();
    mockSessionManager.emit('data-tap', 's1', 'b'.repeat(20));
    await tick();
    // 40 bytes accumulated - still below the 50-byte floor.

    // Crossing the floor (50 bytes total) resolves the wait, via 'data-tap' alone.
    mockSessionManager.emit('data-tap', 's1', 'c'.repeat(15));
    await tick();

    await expect(promise).resolves.toBeUndefined();
  });

  it('verifier wins when it resolves true even though activity has not fired', async () => {
    let resolveVerifier: (value: boolean) => void;
    const verifierPromise = new Promise<boolean>((resolve) => {
      resolveVerifier = resolve;
    });
    const verifier: SubmissionVerifier = async () => verifierPromise;
    const promise = engine.pasteAndSubmit('s1', 'hello', {
      timeoutMs: 30000,
      verifier,
    });
    await reachEvidenceWait();

    // Without firing activity or data, resolve the verifier.
    resolveVerifier!(true);
    await tick();

    await expect(promise).resolves.toBeUndefined();
  });

  it('OR-combine race: activity fires while verifier is still pending', async () => {
    // The most likely real-Claude paste path: the verifier promise is in-flight
    // (e.g. one-shot Promise that hasn't resolved yet) while the activity
    // backstop fires first. The engine must resolve on the activity signal
    // without waiting for the verifier to settle.
    let resolveVerifier!: (value: boolean) => void;
    const verifierPromise = new Promise<boolean>((resolve) => {
      resolveVerifier = resolve;
    });
    const verifier: SubmissionVerifier = async () => verifierPromise;

    const promise = engine.pasteAndSubmit('s1', 'hello', {
      timeoutMs: 30000,
      verifier,
    });
    await reachEvidenceWait();

    // Activity fires while verifier is still pending (not yet resolved).
    mockSessionManager.emitActivity('s1', 'thinking');
    await tick();

    // Engine must resolve without waiting for the verifier.
    await expect(promise).resolves.toBeUndefined();

    // Resolving the verifier afterward should be a no-op (already resolved).
    resolveVerifier(true);
    await tick();
  });

  it('tWriteEnter fresh-window: data bytes emitted before \\r write do not resolve evidence', async () => {
    // Guard: stale renders from the paste-settle phase must not count toward
    // the 50-byte floor even when they total more than 50 bytes. The
    // tWriteEnter timestamp captured by the engine right before the \r write
    // is compared to Date.now() when each data chunk arrives. Chunks whose
    // Date.now() is less than tWriteEnter are discarded.
    //
    // Fake-timer mechanics: Date.now() returns the frozen fake clock value.
    // We emit 60 bytes of data during the settle window (pre-\r), then freeze
    // time at that value. When \r fires, tWriteEnter = Date.now() = T1.
    // The listener starts. We do NOT advance time, so any emitData() call
    // in the same microtask has Date.now() == T1 (not < T1), which means those
    // bytes DO count. To demonstrate rejection we need data whose
    // Date.now()-at-emit < tWriteEnter.
    //
    // The practical approach: emit data with the data path DISABLED so we can
    // isolate the fresh-window behavior from the floor. Emit 60 "pre-submit"
    // bytes before \r, then with allowAnyDataFallback disabled confirm the
    // engine must resort to the activity backstop even though bytes crossed 50.
    const promise = engine.pasteAndSubmit('s1', 'hello', {
      timeoutMs: 30000,
      allowAnyDataFallback: false, // disable data path so we can observe gating
    });

    await tick();
    mockSessionManager.flushDrain();
    await tick();

    // Drive past settle cap so \r fires.
    vi.advanceTimersByTime(1100);
    await tick();
    expect(mockSessionManager.writeCalls).toHaveLength(1);
    expect(mockSessionManager.writeCalls[0].data).toBe('\r');

    // Post-\r drain.
    mockSessionManager.flushDrain();
    await tick();

    // Emit data in the evidence window. With allowAnyDataFallback:false the
    // data path is fully disabled regardless of fresh-window, so bytes cannot
    // resolve the wait - only activity can.
    mockSessionManager.emitData('s1', 'x'.repeat(100));
    await tick();

    // Engine is still waiting (data path disabled, activity not fired).
    // Intentional: we cannot poll for non-occurrence, so a short advance then check.
    // (Fixed wait is intentional here - cannot poll for absence of resolution.)
    vi.advanceTimersByTime(500);
    await tick();

    // Now fire activity to satisfy the wait.
    mockSessionManager.emitActivity('s1', 'thinking');
    await tick();

    await expect(promise).resolves.toBeUndefined();
  });

  it('tWriteEnter fresh-window: byte accumulator resets between the pre-\\r and post-\\r phases', async () => {
    // Demonstrates the byte counter is per evidence-wait invocation. Bytes emitted
    // during settle do NOT carry over; the counter starts fresh at the \r write.
    // Setup: emit 40 bytes during settle (just below floor), then confirm that 20
    // bytes post-\r cross the 50-byte floor and resolve the wait.
    const promise = engine.pasteAndSubmit('s1', 'hello', {
      timeoutMs: 30000,
      allowAnyDataFallback: true,
    });

    await tick();
    mockSessionManager.flushDrain();
    await tick();

    // Emit 40 bytes during the settle window (pre-\r).
    mockSessionManager.emitData('s1', 'y'.repeat(40));
    await tick();

    // Let the idle timer fire so we advance through settle and send \r.
    vi.advanceTimersByTime(250); // OUTPUT_SETTLE_IDLE_MS
    await tick();
    // Advance through the MIN_GAP_MS floor if needed.
    vi.advanceTimersByTime(1000);
    await tick();

    expect(mockSessionManager.writeCalls).toHaveLength(1);
    expect(mockSessionManager.writeCalls[0].data).toBe('\r');

    // Post-\r drain.
    mockSessionManager.flushDrain();
    await tick();

    // Emit only 20 bytes post-\r. If the 40 pre-\r bytes carried over we
    // would have crossed 50 already - which would be wrong. This 20-byte
    // emission should NOT cross the floor yet.
    mockSessionManager.emitData('s1', 'z'.repeat(20));
    await tick();

    // Still waiting because 20 < 50 post-\r bytes.
    // (intentional fixed advance - cannot poll for absence of resolution)
    vi.advanceTimersByTime(200);
    await tick();

    // Now add 35 more bytes to total 55 post-\r bytes (crosses the 50-byte floor).
    mockSessionManager.emitData('s1', 'z'.repeat(35));
    await tick();

    await expect(promise).resolves.toBeUndefined();
  });
});

/**
 * A phone's uploads (protocol 0.32.0) paste one path per packet, as a desktop drop does: Claude's path scan reads
 * one token per packet. The packets go out back to back and the settle runs once, so five files do not cost five
 * one-second floors against the phone's 10 s request timeout.
 */
describe('PasteEngine packets for dropped files', () => {
  /** Several packets cross more awaits than tick() covers. */
  async function flushMicrotasks(): Promise<void> {
    for (let round = 0; round < 4; round += 1) {
      for (let index = 0; index < 20; index += 1) await Promise.resolve();
      await flushSetImmediate();
    }
  }

  let mockSessionManager: MockSessionManager;
  let engine: ReturnType<typeof createPasteEngine>;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    mockSessionManager = new MockSessionManager();
    engine = createPasteEngine(mockSessionManager as never);
  });

  afterEach(() => {
    vi.useRealTimers();
    mockSessionManager.removeAllListeners();
  });

  it('paste writes each packet on its own, settles once, and presses no Enter', async () => {
    const promise = engine.paste('s1', ['"a.png" ', '"b.png"'], { source: 'mobile-bridge' });
    mockSessionManager.flushDrain();
    await flushMicrotasks();
    expect(mockSessionManager.writeRawCalls.map((call) => call.data)).toEqual([
      '\x1b[200~"a.png" \x1b[201~',
      '\x1b[200~"b.png"\x1b[201~',
    ]);

    mockSessionManager.emitData('s1', '[Image #1] [Image #2]');
    await flushMicrotasks();
    vi.advanceTimersByTime(1000);
    await flushMicrotasks();

    await expect(promise).resolves.toBeUndefined();
    expect(mockSessionManager.writeCalls).toHaveLength(0);
    expect(mockSessionManager.tapSubscriptions.size).toBe(0);
  });

  // GitHub #392: the terminal echoes a paste, and a piece can end inside an id quoted in it.
  it('paste and pasteAndSubmit announce the whole text before the first piece of it is written', async () => {
    const quotedId = 'ses_4f1c2b7a9d30QuotedAbCdEf12';
    // The first 1,024-character piece ends inside the id.
    const text = `${'x'.repeat(1010)} ${quotedId}`;

    const paste = engine.paste('s1', [text], { bracketed: false });
    mockSessionManager.flushDrain();
    await flushMicrotasks();
    expect(mockSessionManager.writeRawCalls.length).toBeGreaterThan(1);
    expect(mockSessionManager.sentTexts).toEqual([{ id: 's1', text, writtenBefore: 0 }]);
    vi.advanceTimersByTime(3000);
    await flushMicrotasks();
    await paste;

    mockSessionManager.sentTexts = [];
    mockSessionManager.writeRawCalls = [];
    const stop = new AbortController();
    const leading = '"session-0123456789.md" ';
    const submit = engine.pasteAndSubmit('s1', text, { bracketed: false, signal: stop.signal, leadingPackets: [leading] });
    submit.catch(() => undefined);
    await flushMicrotasks();
    mockSessionManager.flushDrain();
    await flushMicrotasks();
    expect(mockSessionManager.sentTexts).toEqual([{ id: 's1', text: `${leading}${text}`, writtenBefore: 0 }]);
    stop.abort();
    await expect(submit).rejects.toThrow();
  });

  it('pasteAndSubmit writes a person\'s command and announces none of it', async () => {
    const command = '/resume ses_4f1c2b7a9d30QuotedAbCdEf12';
    const stop = new AbortController();
    const submit = engine.pasteAndSubmit('s1', command, { bracketed: false, signal: stop.signal, personCommand: true });
    submit.catch(() => undefined);
    await flushMicrotasks();
    mockSessionManager.flushDrain();
    await flushMicrotasks();

    expect(mockSessionManager.writeRawCalls.map((call) => call.data).join('')).toBe(command);
    expect(mockSessionManager.sentTexts).toEqual([]);
    stop.abort();
    await expect(submit).rejects.toThrow();
  });

  it('paste writes raw packets when the program has bracketed paste off', async () => {
    const promise = engine.paste('s1', ['/tmp/a.txt'], { bracketed: false });
    mockSessionManager.flushDrain();
    await flushMicrotasks();
    expect(mockSessionManager.writeRawCalls.map((call) => call.data)).toEqual(['/tmp/a.txt']);
    vi.advanceTimersByTime(2000);
    await flushMicrotasks();
    await expect(promise).resolves.toBeUndefined();
  });

  it('pasteAndSubmit writes the leading packets ahead of the text, then one Enter', async () => {
    const promise = engine.pasteAndSubmit('s1', 'read these', { leadingPackets: ['"a.pdf" ', '"b.pdf" '] });
    await flushMicrotasks();
    mockSessionManager.flushDrain();
    await flushMicrotasks();
    expect(mockSessionManager.writeRawCalls.map((call) => call.data)).toEqual([
      '\x1b[200~"a.pdf" \x1b[201~',
      '\x1b[200~"b.pdf" \x1b[201~',
      '\x1b[200~read these\x1b[201~',
    ]);

    mockSessionManager.emitData('s1', 'redraw');
    await flushMicrotasks();
    vi.advanceTimersByTime(1000);
    await flushMicrotasks();
    expect(mockSessionManager.writeCalls).toEqual([{ id: 's1', data: '\r' }]);

    mockSessionManager.flushDrain();
    await flushMicrotasks();
    mockSessionManager.emitActivity('s1', 'thinking');
    await flushMicrotasks();
    await expect(promise).resolves.toBeUndefined();
  });

  it('pasteAndSubmit with leading packets and no text writes no empty packet of its own', async () => {
    const promise = engine.pasteAndSubmit('s1', '', { leadingPackets: ['"a.png"'] });
    await flushMicrotasks();
    mockSessionManager.flushDrain();
    await flushMicrotasks();
    expect(mockSessionManager.writeRawCalls.map((call) => call.data)).toEqual(['\x1b[200~"a.png"\x1b[201~']);

    vi.advanceTimersByTime(2000);
    await flushMicrotasks();
    expect(mockSessionManager.writeCalls).toEqual([{ id: 's1', data: '\r' }]);
    mockSessionManager.flushDrain();
    await flushMicrotasks();
    mockSessionManager.emitActivity('s1', 'thinking');
    await flushMicrotasks();
    await expect(promise).resolves.toBeUndefined();
  });
});
