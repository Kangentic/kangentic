/**
 * The automated keystroke guard's waits (src/main/pty/automated-keys-guard.ts,
 * task #952). Automated keys wait while a permission prompt or a tool call is
 * open. A message held behind a long foreground tool call is delivered once
 * the call ends, never dropped: an earlier 10-minute bound reported it "Not
 * sent", where before the guard the CLI took it after the tool.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import type { SessionManager } from '../../src/main/pty/session-manager';
import {
  AUTOMATED_KEYS_HOLD_LOG_MS,
  automatedKeysHoldReason,
  automatedKeysRefusal,
  forgetAutomatedKeysSession,
  resetAutomatedKeysGuardForTests,
  SCREEN_RECHECK_MS,
  waitForAutomatedKeysClearance,
  waitUntilAutomatedKeysClear,
} from '../../src/main/pty/automated-keys-guard';

const SESSION_ID = 'session-guard-1';

class FakeSessionManager extends EventEmitter {
  blocker: string | null = null;
  automatedKeysBlocker(): string | null {
    return this.blocker;
  }
  /** Answers one read of the session's screen. */
  readScreen: () => Promise<string | null> = async () => null;
  automatedKeysScreenBlocker(): Promise<string | null> {
    return this.readScreen();
  }
  /** The open call ended, as its hook event says. */
  endCall(): void {
    this.blocker = null;
    this.emit('event', SESSION_ID, { type: 'tool_end' });
  }
}

describe('the automated keys guard', () => {
  let sessionManager: FakeSessionManager;
  let log: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    resetAutomatedKeysGuardForTests();
    sessionManager = new FakeSessionManager();
    log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const asManager = (): SessionManager => sessionManager as unknown as SessionManager;

  // A launch's first frame shows the agent started with no hook event, so the
  // wait listens for the start itself too.
  it('clears the moment the agent shows it started', async () => {
    sessionManager.blocker = 'the agent has not shown it started';
    const clearance = waitForAutomatedKeysClearance(asManager(), SESSION_ID, { timeoutMs: 60_000, source: 'test' });

    sessionManager.blocker = null;
    sessionManager.emit('agent-ran', SESSION_ID);

    await expect(clearance).resolves.toBe('clear');
  });

  // A wait that left its agent-ran listener on the manager would leak one per held message.
  describe('removing its listeners', () => {
    it('removes the agent-ran listener when it clears', async () => {
      sessionManager.blocker = 'the agent has not shown it started';
      const clearance = waitForAutomatedKeysClearance(asManager(), SESSION_ID, { timeoutMs: 60_000, source: 'test' });
      expect(sessionManager.listenerCount('agent-ran')).toBe(1);

      sessionManager.blocker = null;
      sessionManager.emit('agent-ran', SESSION_ID);

      await expect(clearance).resolves.toBe('clear');
      expect(sessionManager.listenerCount('agent-ran')).toBe(0);
    });

    it('removes the agent-ran listener when it times out', async () => {
      sessionManager.blocker = 'a permission prompt is open';
      const clearance = waitForAutomatedKeysClearance(asManager(), SESSION_ID, { timeoutMs: 5_000, source: 'test' });
      expect(sessionManager.listenerCount('agent-ran')).toBe(1);

      await vi.advanceTimersByTimeAsync(5_000);

      await expect(clearance).resolves.toBe('timeout');
      expect(sessionManager.listenerCount('agent-ran')).toBe(0);
    });

    it('removes the agent-ran listener when the session exits', async () => {
      sessionManager.blocker = 'a permission prompt is open';
      const clearance = waitForAutomatedKeysClearance(asManager(), SESSION_ID, { timeoutMs: 60_000, source: 'test' });
      expect(sessionManager.listenerCount('agent-ran')).toBe(1);

      sessionManager.emit('exit', SESSION_ID, 0);

      await expect(clearance).resolves.toBe('exited');
      expect(sessionManager.listenerCount('agent-ran')).toBe(0);
    });
  });

  it('logs a refusal once per reason, not once per check', () => {
    sessionManager.blocker = 'the Bash tool call has not ended';
    expect(automatedKeysRefusal(asManager(), SESSION_ID, 'test')).toBe('the Bash tool call has not ended');
    expect(automatedKeysRefusal(asManager(), SESSION_ID, 'test')).toBe('the Bash tool call has not ended');
    expect(log).toHaveBeenCalledTimes(1);
  });

  // SessionManager calls forgetAutomatedKeysSession when a session exits, so a
  // session that reuses the id (a respawn) is told about its refusal again
  // instead of being kept quiet by a line logged for the session that died.
  describe('forgetting a session at its exit', () => {
    const OTHER_SESSION_ID = 'session-guard-2';
    const BLOCKER = 'the Bash tool call has not ended';

    it('logs the next refusal for that session again', () => {
      sessionManager.blocker = BLOCKER;
      automatedKeysRefusal(asManager(), SESSION_ID, 'test');
      automatedKeysRefusal(asManager(), SESSION_ID, 'test');
      expect(log).toHaveBeenCalledTimes(1);

      forgetAutomatedKeysSession(SESSION_ID);
      automatedKeysRefusal(asManager(), SESSION_ID, 'test');

      expect(log).toHaveBeenCalledTimes(2);
      expect(String(log.mock.calls[1][0])).toContain(`holding keys for session ${SESSION_ID.slice(0, 8)}: ${BLOCKER}`);
    });

    it('leaves another session\'s logged refusal suppressed', () => {
      sessionManager.blocker = BLOCKER;
      automatedKeysRefusal(asManager(), SESSION_ID, 'test');
      automatedKeysRefusal(asManager(), OTHER_SESSION_ID, 'test');
      expect(log).toHaveBeenCalledTimes(2);

      forgetAutomatedKeysSession(SESSION_ID);
      automatedKeysRefusal(asManager(), OTHER_SESSION_ID, 'test');

      expect(log).toHaveBeenCalledTimes(2);
    });

  });

  it('holds past the hold-log interval, says so in the log, and clears once the call ends', async () => {
    sessionManager.blocker = 'the Bash tool call has not ended';
    let settled: string | null = null;
    void waitUntilAutomatedKeysClear(asManager(), SESSION_ID, { source: 'test' }).then((result) => { settled = result; });

    await vi.advanceTimersByTimeAsync(AUTOMATED_KEYS_HOLD_LOG_MS * 2 + 1_000);
    expect(settled).toBeNull();
    const holdLines = log.mock.calls.map((call) => String(call[0])).filter((line) => line.includes('still holding keys'));
    expect(holdLines).toHaveLength(2);
    expect(holdLines[1]).toContain('after 20 min: the Bash tool call has not ended');

    sessionManager.endCall();
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe('clear');
  });

  it('ends a hold when the session exits or the signal aborts', async () => {
    sessionManager.blocker = 'a permission prompt is open';
    const exited = waitUntilAutomatedKeysClear(asManager(), SESSION_ID, { source: 'test' });
    sessionManager.emit('exit', SESSION_ID, 0);
    await expect(exited).resolves.toBe('exited');

    const controller = new AbortController();
    const aborted = waitUntilAutomatedKeysClear(asManager(), SESSION_ID, { source: 'test', signal: controller.signal });
    controller.abort();
    await expect(aborted).resolves.toBe('aborted');
  });

  it('answers clear at once for a session that can take keys', async () => {
    await expect(waitUntilAutomatedKeysClear(asManager(), SESSION_ID, { source: 'test' })).resolves.toBe('clear');
  });

  describe('a prompt only the screen shows', () => {
    const PROMPT = 'the agent is asking which account to use';

    it('holds while it shows, logging once, and clears once it closes with no event to say so', async () => {
      sessionManager.readScreen = async () => PROMPT;
      let settled: string | null = null;
      void waitForAutomatedKeysClearance(asManager(), SESSION_ID, { timeoutMs: 60_000, source: 'test' }).then((result) => { settled = result; });

      await vi.advanceTimersByTimeAsync(SCREEN_RECHECK_MS * 5);
      expect(settled).toBeNull();
      expect(log).toHaveBeenCalledTimes(1);
      expect(String(log.mock.calls[0][0])).toContain(PROMPT);

      sessionManager.readScreen = async () => null;
      await vi.advanceTimersByTimeAsync(SCREEN_RECHECK_MS);
      expect(settled).toBe('clear');
    });

    it('ends when the session exits, as its own "Exit" answer does', async () => {
      sessionManager.readScreen = async () => PROMPT;
      const clearance = waitForAutomatedKeysClearance(asManager(), SESSION_ID, { timeoutMs: 60_000, source: 'test' });
      await vi.advanceTimersByTimeAsync(SCREEN_RECHECK_MS);
      sessionManager.emit('exit', SESSION_ID, 0);
      await expect(clearance).resolves.toBe('exited');
      expect(vi.getTimerCount()).toBe(0);
    });

    // Red: resolving on the screen alone lets a permission prompt that opened during
    // the read take the Enter.
    it('does not clear when something opened while the screen was being read', async () => {
      let answerScreen: (reason: string | null) => void = () => undefined;
      sessionManager.readScreen = () => new Promise((resolve) => { answerScreen = resolve; });
      let settled: string | null = null;
      void waitForAutomatedKeysClearance(asManager(), SESSION_ID, { timeoutMs: 60_000, source: 'test' }).then((result) => { settled = result; });

      sessionManager.blocker = 'a permission prompt is open';
      answerScreen(null);
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBeNull();

      sessionManager.readScreen = async () => null;
      sessionManager.endCall();
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe('clear');
    });

    it('still times out while a screen read never answers', async () => {
      sessionManager.readScreen = () => new Promise(() => undefined);
      const bounded = waitForAutomatedKeysClearance(asManager(), SESSION_ID, { timeoutMs: 5_000, source: 'test' });
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(bounded).resolves.toBe('timeout');
    });

    it('says what it still holds for', async () => {
      sessionManager.readScreen = async () => PROMPT;
      void waitUntilAutomatedKeysClear(asManager(), SESSION_ID, { source: 'test' });
      await vi.advanceTimersByTimeAsync(AUTOMATED_KEYS_HOLD_LOG_MS + 1_000);
      const holdLines = log.mock.calls.map((call) => String(call[0])).filter((line) => line.includes('still holding keys'));
      expect(holdLines).toEqual([expect.stringContaining(PROMPT)]);
    });

    // Red: without the readingScreen guard, every event starts a read of its own.
    it('starts no second read while one is pending', async () => {
      const readScreen = vi.fn(() => new Promise<string | null>(() => undefined));
      sessionManager.readScreen = readScreen;
      void waitForAutomatedKeysClearance(asManager(), SESSION_ID, { timeoutMs: 60_000, source: 'test' });
      await vi.advanceTimersByTimeAsync(0);
      expect(readScreen).toHaveBeenCalledTimes(1);

      sessionManager.emit('event', SESSION_ID, { type: 'tool_end' });
      sessionManager.emit('activity', SESSION_ID);
      sessionManager.emit('agent-ran', SESSION_ID);
      await vi.advanceTimersByTimeAsync(0);

      expect(readScreen).toHaveBeenCalledTimes(1);
    });

    // Red: without clearing the recheck timer at the top of a check, each event
    // leaves one more timer behind while the prompt holds.
    it('does not stack recheck timers when events arrive while a prompt holds', async () => {
      sessionManager.readScreen = async () => PROMPT;
      void waitForAutomatedKeysClearance(asManager(), SESSION_ID, { timeoutMs: 60_000, source: 'test' });
      await vi.advanceTimersByTimeAsync(0);
      const timersBefore = vi.getTimerCount();

      for (const eventName of ['event', 'activity', 'agent-ran', 'event', 'activity']) {
        sessionManager.emit(eventName, SESSION_ID, { type: 'tool_end' });
        await vi.advanceTimersByTimeAsync(0);
      }

      expect(vi.getTimerCount()).toBe(timersBefore);
    });

    // Red: without the settled check after the read, a read that answers after
    // the abort logs a refusal and arms a recheck timer nothing will clear.
    it('leaves no timer and no log when a read answers after an abort', async () => {
      let answerScreen: (reason: string | null) => void = () => undefined;
      sessionManager.readScreen = () => new Promise((resolve) => { answerScreen = resolve; });
      const controller = new AbortController();
      const clearance = waitForAutomatedKeysClearance(asManager(), SESSION_ID, { timeoutMs: 60_000, signal: controller.signal, source: 'test' });
      await vi.advanceTimersByTimeAsync(0);

      controller.abort();
      await expect(clearance).resolves.toBe('aborted');

      answerScreen(PROMPT);
      await vi.advanceTimersByTimeAsync(0);

      expect(vi.getTimerCount()).toBe(0);
      expect(log).not.toHaveBeenCalled();
    });

    describe('after a wait held by the prompt is aborted', () => {
      const holdThenAbort = async (): Promise<void> => {
        sessionManager.readScreen = async () => PROMPT;
        const controller = new AbortController();
        const clearance = waitForAutomatedKeysClearance(asManager(), SESSION_ID, { timeoutMs: 60_000, signal: controller.signal, source: 'test' });
        await vi.advanceTimersByTimeAsync(0);
        expect(log).toHaveBeenCalledTimes(1);
        controller.abort();
        await expect(clearance).resolves.toBe('aborted');
      };

      // Red: without forgetting the refusal on abort, a later wait that timed out
      // blames the prompt the abandoned wait saw.
      it('gives a later timed-out wait no hold reason of its own', async () => {
        await holdThenAbort();

        sessionManager.readScreen = () => new Promise(() => undefined);
        const bounded = waitForAutomatedKeysClearance(asManager(), SESSION_ID, { timeoutMs: 5_000, source: 'test' });
        await vi.advanceTimersByTimeAsync(5_000);
        await expect(bounded).resolves.toBe('timeout');

        expect(automatedKeysHoldReason(asManager(), SESSION_ID)).toBeNull();
      });

      // Red: without the same forget, the prompt is held in silence the second time.
      it('logs a later hold for the same prompt again', async () => {
        await holdThenAbort();

        sessionManager.readScreen = async () => PROMPT;
        void waitForAutomatedKeysClearance(asManager(), SESSION_ID, { timeoutMs: 60_000, source: 'test' });
        await vi.advanceTimersByTimeAsync(0);

        expect(log).toHaveBeenCalledTimes(2);
        expect(String(log.mock.calls[1][0])).toContain(PROMPT);
      });
    });
  });

  it('keeps the bounded wait for callers that want one', async () => {
    sessionManager.blocker = 'a permission prompt is open';
    const bounded = waitForAutomatedKeysClearance(asManager(), SESSION_ID, { source: 'test', timeoutMs: 5_000 });
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(bounded).resolves.toBe('timeout');
  });
});
