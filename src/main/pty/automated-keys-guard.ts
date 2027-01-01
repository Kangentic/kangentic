import type { SessionManager } from './session-manager';

/**
 * The one gate every automated keystroke passes before it is typed: a column
 * message, a workflow nudge, a paste's Enter, an agent's `now` send.
 *
 * A permission prompt takes typed keys as its answer, so an automated Enter
 * approves a tool call nobody saw. The guard used to be the activity engine's
 * `permission` state alone. A parallel subagent's start cleared that state 4 ms
 * after a prompt opened, the stale-thinking watchdog then committed idle, and
 * a recovery nudge typed into the still-open prompt and approved it. So the
 * guard also refuses while a tool call has no end in the session's hook events
 * (`SessionManager.automatedKeysBlocker`, `open-work-ledger.ts`), and while an
 * agent that reports its start has not, since a screen its CLI draws before it
 * runs takes an Enter as "No, exit" (beside Sentry DESKTOP-2E).
 *
 * A prompt no hook reports is read off the screen
 * (`SessionManager.automatedKeysScreenBlocker`). Claude's account prompt opens
 * after SessionStart, with its focus on "Exit Claude Code". The same check holds the
 * keys of an agent that reports no start (Codex) while its shell has not started it.
 *
 * The cost is deliberate: a message meant for a running agent waits while a
 * foreground tool runs, and goes in between tool calls instead.
 */

export type AutomatedKeysWait = 'clear' | 'timeout' | 'exited' | 'aborted';

/**
 * A delivery whose Enter landed on a permission prompt the app had not heard
 * of yet, so it may have answered it (`SubmitKeystrokesResult.reachedPermissionPrompt`).
 * Its own error so a caller records it as its own outcome, not as a message
 * that failed to arrive.
 */
export class KeysReachedPermissionPromptError extends Error {
  constructor() {
    super('The keys reached a permission prompt, so they may have answered it.');
    this.name = 'KeysReachedPermissionPromptError';
  }
}

/**
 * The refusal last logged for each session. It keeps a refusal to one log line, and
 * it is where a prompt on the screen is remembered (`automatedKeysHoldReason`).
 */
const loggedRefusals = new Map<string, string>();

/**
 * Log a refusal once per session and reason, so a stuck entry shows up in the
 * log without a line per check.
 */
function logRefusal(sessionId: string, reason: string, source: string): void {
  if (loggedRefusals.get(sessionId) === reason) return;
  loggedRefusals.set(sessionId, reason);
  console.log(`[automated-keys] ${source}: holding keys for session ${sessionId.slice(0, 8)}: ${reason}`);
}

/**
 * Why the session may not take automated keys now, or null, as far as main can
 * tell without reading the screen. Logs a refusal once.
 */
export function automatedKeysRefusal(sessionManager: SessionManager, sessionId: string, source: string): string | null {
  const reason = sessionManager.automatedKeysBlocker(sessionId);
  if (reason) logRefusal(sessionId, reason, source);
  else loggedRefusals.delete(sessionId);
  return reason;
}

/** Why a wait that did not clear was still holding, for a message or the log, or null. */
export function automatedKeysHoldReason(sessionManager: SessionManager, sessionId: string): string | null {
  return sessionManager.automatedKeysBlocker(sessionId) ?? loggedRefusals.get(sessionId) ?? null;
}

/**
 * How often what main cannot see change is read again: a prompt on the screen, since closing one
 * may fire no hook, and a shell that has not started the agent.
 */
export const SCREEN_RECHECK_MS = 1_000;

/**
 * Wait until the session may take automated keys. Re-checks on every event
 * and activity change of the session, so it resolves the moment the open call
 * ends, and every `SCREEN_RECHECK_MS` while a prompt on the screen, or a shell
 * with no agent yet, holds it. Never types anything itself.
 */
export function waitForAutomatedKeysClearance(
  sessionManager: SessionManager,
  sessionId: string,
  options: { signal?: AbortSignal; timeoutMs: number; source: string },
): Promise<AutomatedKeysWait> {
  if (options.signal?.aborted) return Promise.resolve('aborted');
  return new Promise<AutomatedKeysWait>((resolve) => {
    let settled = false;
    let readingScreen = false;
    let screenTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: AutomatedKeysWait): void => {
      if (settled) return;
      settled = true;
      // A wait given up on leaves no reason for a later wait to read as its own.
      if (result === 'aborted') loggedRefusals.delete(sessionId);
      clearTimeout(timer);
      clearTimeout(screenTimer);
      sessionManager.off('event', onEvent);
      sessionManager.off('activity', onActivity);
      sessionManager.off('agent-ran', onEvent);
      sessionManager.off('exit', onExit);
      options.signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const check = async (): Promise<void> => {
      // A check asked for while the screen is being read needs none of its own:
      // the one under way asks the blocker again once it has the screen.
      if (settled || readingScreen) return;
      clearTimeout(screenTimer);
      const reason = sessionManager.automatedKeysBlocker(sessionId);
      if (reason) {
        logRefusal(sessionId, reason, options.source);
        return;
      }
      readingScreen = true;
      const screenReason = await sessionManager.automatedKeysScreenBlocker(sessionId);
      readingScreen = false;
      if (settled) return;
      if (screenReason) {
        logRefusal(sessionId, screenReason, options.source);
        screenTimer = setTimeout(recheck, SCREEN_RECHECK_MS);
        screenTimer.unref?.();
        return;
      }
      if (automatedKeysRefusal(sessionManager, sessionId, options.source) === null) finish('clear');
    };
    const recheck = (): void => void check();
    const onEvent = (eventSessionId: string): void => {
      if (eventSessionId === sessionId) recheck();
    };
    const onActivity = (activitySessionId: string): void => {
      if (activitySessionId === sessionId) recheck();
    };
    const onExit = (exitSessionId: string): void => {
      if (exitSessionId === sessionId) finish('exited');
    };
    const onAbort = (): void => finish('aborted');
    const timer = setTimeout(() => finish('timeout'), options.timeoutMs);
    timer.unref?.();
    sessionManager.on('event', onEvent);
    sessionManager.on('activity', onActivity);
    // A launch's first frame shows the agent started without an event (`noteAgentRan`).
    sessionManager.on('agent-ran', onEvent);
    sessionManager.on('exit', onExit);
    options.signal?.addEventListener('abort', onAbort, { once: true });
    recheck();
  });
}

/** How often a hold that has not cleared says so in the log. */
export const AUTOMATED_KEYS_HOLD_LOG_MS = 10 * 60_000;

/**
 * Wait until the session may take automated keys, however long that takes. A
 * message for an agent busy in a long foreground tool call (a 15-minute test
 * run) goes once the call ends; an earlier 10-minute bound dropped it as "Not
 * sent", where before the guard the CLI took it after the tool. Ends early only
 * when the session exits or `signal` aborts (a move superseded the delivery).
 * Says in the log every `logEveryMs` that it still holds, and why.
 */
export async function waitUntilAutomatedKeysClear(
  sessionManager: SessionManager,
  sessionId: string,
  options: { signal?: AbortSignal; source: string; logEveryMs?: number },
): Promise<Exclude<AutomatedKeysWait, 'timeout'>> {
  const startedAt = Date.now();
  for (;;) {
    const result = await waitForAutomatedKeysClearance(sessionManager, sessionId, {
      signal: options.signal,
      timeoutMs: options.logEveryMs ?? AUTOMATED_KEYS_HOLD_LOG_MS,
      source: options.source,
    });
    if (result !== 'timeout') return result;
    const minutes = Math.round((Date.now() - startedAt) / 60_000);
    const reason = automatedKeysHoldReason(sessionManager, sessionId) ?? 'it cannot take keys';
    console.log(`[automated-keys] ${options.source}: still holding keys for session ${sessionId.slice(0, 8)} after ${minutes} min: ${reason}`);
  }
}

/** The session exited: its logged refusal goes with it (`SessionManager`'s exit). */
export function forgetAutomatedKeysSession(sessionId: string): void {
  loggedRefusals.delete(sessionId);
}

/** Test-only: forget which refusals were logged. */
export function resetAutomatedKeysGuardForTests(): void {
  loggedRefusals.clear();
}
