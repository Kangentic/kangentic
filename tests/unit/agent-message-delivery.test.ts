/**
 * The one decision every path that hands a column's message to a live agent
 * shares (`src/main/automations/turn-end/agent-message-delivery.ts`): a
 * one-line message, or a slash command, is typed as keystrokes through the
 * scheduler; a message with line breaks, or a long one, is pasted
 * (`submitContent`), because keystrokes flatten line breaks to spaces.
 *
 * The turn wait is mocked so each test decides when the agent's turn ends.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { TurnCompletionResult } from '../../src/main/transition-engine/turn-completion';
import type { InjectionReport } from '../../src/main/transition-engine/terminal-submit-scheduler';
import { PAINT_GIVE_UP_MS } from '../../src/main/transition-engine/paint-give-up';

const turnWaits = vi.hoisted(() => [] as Array<{
  sessionId: string;
  signal: AbortSignal | undefined;
  idleWithoutQuietMs: number | undefined;
  timeoutMs: number | undefined;
  resolve: (result: TurnCompletionResult) => void;
}>);

vi.mock('../../src/main/transition-engine/turn-completion', () => ({
  waitForTurnCompletion: vi.fn((
    _sessionManager: unknown,
    sessionId: string,
    options: { signal?: AbortSignal; idleWithoutQuietMs?: number; timeoutMs?: number } = {},
  ) => new Promise<TurnCompletionResult>((resolve) => {
    if (options.signal?.aborted) {
      resolve('aborted');
      return;
    }
    options.signal?.addEventListener('abort', () => resolve('aborted'), { once: true });
    turnWaits.push({ sessionId, signal: options.signal, idleWithoutQuietMs: options.idleWithoutQuietMs, timeoutMs: options.timeoutMs, resolve });
  })),
}));

import {
  deliverAgentMessageAndWait,
  deliverAgentMessageInBackground,
  deliverOpeningPromptAndWait,
  needsPaste,
  shouldPaste,
} from '../../src/main/automations/turn-end/agent-message-delivery';
import { AGENT_NOT_STARTED_REASON, TerminalSubmitScheduler } from '../../src/main/transition-engine/terminal-submit-scheduler';
import { supersedeMessageDeliveries } from '../../src/main/automations/turn-end/turn-end-passes';
import { PasteSubmitError } from '../../src/main/pty/paste-engine';
import { RefusalError } from '../../src/shared/error-reporting/refusal';

const TASK_ID = 'task-paste-0001';
const SESSION_ID = 'session-live-1';
const MULTI_LINE = 'The reviewer says:\n- fix the null check\n- add a test';

function makeContext(sessionStatus: string | null = 'running') {
  return {
    sessionManager: {
      getSession: vi.fn((id: string) => (sessionStatus ? { id, status: sessionStatus } : undefined)),
      awaitAgentReady: vi.fn(async () => true),
      // At its input box, or an agent that draws none in the alternate screen.
      awaitInputReady: vi.fn(async () => true),
      isAgentLaunching: vi.fn(() => false),
      awaitAgentLaunched: vi.fn(async () => true),
      // An agent whose CLI takes a paste while a turn runs (Claude).
      pasteQueuesMidTurn: vi.fn(() => false),
      readPendingDraft: vi.fn(async (): Promise<string | null> => null),
    },
    terminalSubmitScheduler: {
      scheduleKeystrokes: vi.fn(),
      hasPending: vi.fn(() => false),
      awaitIdle: vi.fn(async (): Promise<'idle' | 'timeout' | 'aborted'> => 'idle'),
    },
    terminalSubmit: {
      submitContent: vi.fn(async () => undefined),
    },
  };
}

/** Let the background paste's awaits run. */
async function settle(): Promise<void> {
  for (let tick = 0; tick < 10; tick++) await Promise.resolve();
}

/**
 * Pastes for one task are chained, so a paste a test left waiting would hold
 * up the next test's. End every wait and every tracked paste first.
 */
async function resetPastes(): Promise<void> {
  supersedeMessageDeliveries(TASK_ID);
  for (const wait of turnWaits) wait.resolve('aborted');
  await settle();
  turnWaits.length = 0;
  vi.clearAllMocks();
}

describe('shouldPaste', () => {
  it('pastes a message with line breaks or over 1,000 characters', () => {
    expect(shouldPaste(MULTI_LINE)).toBe(true);
    expect(shouldPaste('x'.repeat(1_001))).toBe(true);
    expect(needsPaste('x'.repeat(1_000))).toBe(false);
  });

  it('keeps a one-line message as keystrokes', () => {
    expect(shouldPaste('Review the diff and summarize it.')).toBe(false);
  });

  it('keeps a slash command as keystrokes even when it spans lines, so it still runs', () => {
    // `{{attachments}}` resolves to "\n/path...", so a column's
    // `/code-review {{attachments}}` reaches here with line breaks. Pasted, the
    // command would arrive as literal text and never run.
    expect(needsPaste('/code-review\n/mock/screenshot.png')).toBe(true);
    expect(shouldPaste('/code-review\n/mock/screenshot.png')).toBe(false);
    expect(shouldPaste('  /code-review\n/mock/screenshot.png')).toBe(false);
    expect(shouldPaste('/plugin:review now\nwith notes')).toBe(false);
  });

  it('pastes a multi-line reply that opens with a path: a path is not a slash command', () => {
    // An agent reply carried by {{agentReply}} can start with a file path.
    // Typed as keystrokes, its line breaks would be flattened to spaces.
    expect(shouldPaste('/src/main/workflows/workflow-step.ts is the file.\nIt moves the task on.')).toBe(true);
    expect(shouldPaste('/mock/screenshot.png\nshows the bug')).toBe(true);
  });
});

describe('deliverOpeningPromptAndWait', () => {
  const OPENING = `<task>${'x'.repeat(30_000)}</task>`;

  beforeEach(async () => {
    await resetPastes();
  });

  // A launch that held its prompt back for its length is not past the screens
  // an adopted early agent is, and the paste's Enter would answer one.
  it('sends nothing into a screen the agent shows before its input box', async () => {
    const context = makeContext();
    context.sessionManager.awaitInputReady.mockResolvedValueOnce(false);

    const notSent = await deliverOpeningPromptAndWait(context as never, {
      taskId: TASK_ID, sessionId: SESSION_ID, prompt: OPENING, verifier: null,
    });

    expect(notSent).toEqual({ outcome: 'failed', reason: 'The agent did not reach its input box in time for its first prompt.' });
    expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
  });

  it('reads a cancel while it waits as a cancel, which nothing announces', async () => {
    const context = makeContext();
    const moved = new AbortController();
    context.sessionManager.awaitInputReady.mockImplementationOnce(async () => {
      moved.abort();
      return false;
    });

    const notSent = await deliverOpeningPromptAndWait(context as never, {
      taskId: TASK_ID, sessionId: SESSION_ID, prompt: OPENING, verifier: null, signal: moved.signal,
    });

    expect(notSent?.outcome).toBe('cancelled');
    expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
  });

  it('reports an agent that went away while the input-box wait ran as exited, not as a timeout', async () => {
    const context = makeContext();
    // The session is live when the first check runs (so the earlier isSessionLive
    // return does not fire) and gone by the time the input-box wait ends.
    let status = 'running';
    context.sessionManager.getSession.mockImplementation((id: string) => ({ id, status }));
    context.sessionManager.awaitInputReady.mockImplementationOnce(async () => {
      status = 'exited';
      return false;
    });

    const notSent = await deliverOpeningPromptAndWait(context as never, {
      taskId: TASK_ID, sessionId: SESSION_ID, prompt: OPENING, verifier: null,
    });

    expect(notSent).toEqual({ outcome: 'failed', reason: 'The agent exited before its first prompt was sent.' });
    expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
  });

  it('pastes the whole prompt once the agent is at its input box', async () => {
    const context = makeContext();

    const delivered = deliverOpeningPromptAndWait(context as never, {
      taskId: TASK_ID, sessionId: SESSION_ID, prompt: OPENING, verifier: null,
    });
    await settle();
    expect(context.sessionManager.awaitInputReady).toHaveBeenCalledWith(SESSION_ID, expect.any(Number), expect.any(AbortSignal));
    turnWaits[0].resolve('idle' as TurnCompletionResult);

    await expect(delivered).resolves.toBeNull();
    expect(context.terminalSubmit.submitContent).toHaveBeenCalledWith(SESSION_ID, OPENING, expect.anything());
  });

  describe('singleSubmit (a saved Board Prompt)', () => {
    const BOARD_PROMPT = 'one line, no paste needed';
    const input = { taskId: TASK_ID, sessionId: SESSION_ID, prompt: BOARD_PROMPT, verifier: null, singleSubmit: true };

    function singleSubmitContext(bracketedPaste: boolean) {
      return { ...makeContext(), sessionManager: { ...makeContext().sessionManager, bracketedPasteMode: vi.fn(() => bracketedPaste) } };
    }

    it('submits once, as Kangentic text, with no Enter retry, even for a one-line prompt', async () => {
      const context = singleSubmitContext(true);
      const delivered = deliverOpeningPromptAndWait(context as never, input);
      await settle();
      turnWaits[0].resolve('completed');

      await expect(delivered).resolves.toBeNull();
      expect(context.terminalSubmit.submitContent).toHaveBeenCalledExactlyOnceWith(
        SESSION_ID, BOARD_PROMPT, expect.objectContaining({ automated: true, retryEnter: false }),
      );
    });

    it('keeps the default origin, so the opening prompt is not recorded as the person\'s text', async () => {
      const context = singleSubmitContext(true);
      const delivered = deliverOpeningPromptAndWait(context as never, input);
      await settle();
      turnWaits[0].resolve('completed');

      await expect(delivered).resolves.toBeNull();
      const submitOptions = context.terminalSubmit.submitContent.mock.calls[0][2];
      expect(submitOptions).not.toHaveProperty('origin');
    });

    it('sends nothing when the agent is not ready in time', async () => {
      const context = singleSubmitContext(true);
      context.sessionManager.awaitAgentReady.mockResolvedValueOnce(false);
      await expect(deliverOpeningPromptAndWait(context as never, input)).resolves.toEqual({
        outcome: 'failed', reason: 'The agent did not start in time for its first prompt.',
      });
      expect(context.sessionManager.awaitInputReady).not.toHaveBeenCalled();
      expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
    });

    it('reports an agent that exited before it was ready as exited, not as slow', async () => {
      const context = singleSubmitContext(true);
      context.sessionManager.awaitAgentReady.mockResolvedValueOnce(false);
      context.sessionManager.getSession.mockImplementation((id: string) => ({ id, status: 'exited' }));
      await expect(deliverOpeningPromptAndWait(context as never, input)).resolves.toEqual({
        outcome: 'failed', reason: 'The agent exited before its first prompt was sent.',
      });
      expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
    });

    it('sends nothing when the screen never settled', async () => {
      const context = singleSubmitContext(true);
      const delivered = deliverOpeningPromptAndWait(context as never, input);
      await settle();
      turnWaits[0].resolve('timeout');
      await expect(delivered).resolves.toEqual({ outcome: 'failed', reason: 'The terminal did not become ready for its first prompt.' });
      expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
    });

    it('sends nothing into a terminal that has not turned bracketed paste on', async () => {
      const context = singleSubmitContext(false);
      const delivered = deliverOpeningPromptAndWait(context as never, input);
      await settle();
      turnWaits[0].resolve('completed');
      await expect(delivered).resolves.toEqual({ outcome: 'failed', reason: 'The terminal did not become ready for its first prompt.' });
      expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
    });
  });
});

describe('deliverAgentMessageInBackground', () => {
  beforeEach(resetPastes);

  it('schedules a one-line message as keystrokes, exactly as before', () => {
    const context = makeContext();
    const onOutcome = vi.fn();
    deliverAgentMessageInBackground(context as never, {
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      message: '/standup',
      mode: 'deferred',
      verifier: null,
      freshlySpawned: true,
      onOutcome,
    });

    expect(context.terminalSubmitScheduler.scheduleKeystrokes).toHaveBeenCalledWith(
      TASK_ID,
      SESSION_ID,
      [{ text: '/standup', verify: 'submitted' }],
      { freshlySpawned: true, verifier: null, mode: 'deferred', onOutcome },
    );
    expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
    expect(turnWaits).toHaveLength(0);
  });

  it('holds a background paste while the agent is still starting, then pastes once it launched', async () => {
    const context = makeContext();
    let launch: (launched: boolean) => void = () => undefined;
    context.sessionManager.awaitAgentLaunched.mockImplementationOnce(
      () => new Promise<boolean>((resolve) => { launch = resolve; }),
    );
    deliverAgentMessageInBackground(context as never, {
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      message: MULTI_LINE,
      mode: 'immediate',
      verifier: null,
      onOutcome: vi.fn(),
    });

    await settle();
    // Red: without the launch wait the turn wait starts, and the paste lands in the shell.
    expect(context.sessionManager.awaitAgentLaunched).toHaveBeenCalledWith(SESSION_ID, expect.any(Number), expect.any(AbortSignal));
    expect(turnWaits).toHaveLength(0);
    expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();

    launch(true);
    await settle();
    expect(turnWaits).toHaveLength(1);
    turnWaits[0].resolve('completed');
    await settle();
    expect(context.terminalSubmit.submitContent).toHaveBeenCalledTimes(1);
  });

  it('reports failed with the not-started reason and pastes nothing when the agent never launched', async () => {
    const context = makeContext();
    context.sessionManager.awaitAgentLaunched.mockResolvedValueOnce(false);
    const reports: InjectionReport[] = [];
    deliverAgentMessageInBackground(context as never, {
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      message: MULTI_LINE,
      mode: 'immediate',
      verifier: null,
      onOutcome: (report) => reports.push(report),
    });

    await settle();
    expect(reports).toHaveLength(1);
    expect(reports[0].outcome).toBe('failed');
    expect(reports[0].reason).toBe(AGENT_NOT_STARTED_REASON);
    expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
    expect(turnWaits).toHaveLength(0);
  });

  it('reports failed with the session-gone reason when the session ended while the launch wait ran', async () => {
    const context = makeContext();
    context.sessionManager.getSession.mockReturnValueOnce({ id: SESSION_ID, status: 'running' });
    context.sessionManager.getSession.mockReturnValue(undefined);
    context.sessionManager.awaitAgentLaunched.mockResolvedValueOnce(false);
    const reports: InjectionReport[] = [];
    deliverAgentMessageInBackground(context as never, {
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      message: MULTI_LINE,
      mode: 'immediate',
      verifier: null,
      onOutcome: (report) => reports.push(report),
    });

    await settle();
    expect(reports).toHaveLength(1);
    expect(reports[0].outcome).toBe('failed');
    expect(reports[0].reason).toBe('The session was no longer running.');
    expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
  });

  it('reports cancelled with the superseded reason when the move aborts the launch wait', async () => {
    const context = makeContext();
    context.sessionManager.awaitAgentLaunched.mockImplementationOnce(
      (_sessionId: string, _timeoutMs: number, signal: AbortSignal) => new Promise<boolean>((resolve) => {
        signal.addEventListener('abort', () => resolve(false), { once: true });
      }),
    );
    const reports: InjectionReport[] = [];
    deliverAgentMessageInBackground(context as never, {
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      message: MULTI_LINE,
      mode: 'immediate',
      verifier: null,
      onOutcome: (report) => reports.push(report),
    });
    await settle();
    expect(reports).toHaveLength(0);

    supersedeMessageDeliveries(TASK_ID);
    await settle();
    expect(reports).toHaveLength(1);
    expect(reports[0].outcome).toBe('cancelled');
    expect(reports[0].reason).toBe('The task left the column before the message was sent.');
    expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
  });

  // Sentry DESKTOP-52: the notice carried the engine's own diagnostic.
  it('reports a paste with no sign of a submit in plain words', async () => {
    const context = makeContext();
    context.terminalSubmit.submitContent.mockRejectedValueOnce(new PasteSubmitError(
      'no-submission-evidence',
      'paste-engine: automation:task-pas sent paste + \\r (1 retry) but agent emitted no signal in 5012ms',
      {
        facts: {
          reason: 'no-signal',
          firstWindowTakesData: false,
          retried: true,
          pasteModeOff: false,
          settleOutput: true,
          firstWindowBytes: '0',
          retryWindowBytes: '0',
        },
      },
    ));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const reports: InjectionReport[] = [];
    deliverAgentMessageInBackground(context as never, {
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      message: MULTI_LINE,
      mode: 'immediate',
      verifier: null,
      onOutcome: (report) => reports.push(report),
    });
    await settle();
    turnWaits[0].resolve('completed');
    await settle();

    expect(reports).toHaveLength(1);
    expect(reports[0].outcome).toBe('failed');
    expect(reports[0].reason).toBe('The message was pasted, but the agent showed no sign of taking it.');
    expect(reports[0].reason).not.toContain('paste-engine');
    expect(reports[0].reason).not.toContain('\\r');
    expect(reports[0].reason).not.toMatch(/\d+ms/);
    consoleError.mockRestore();
  });

  it('pastes a multi-line message once the turn ends and the scheduler is done with the task', async () => {
    const context = makeContext();
    // A keystroke burst scheduled ahead of the paste is still pending at the
    // first turn end, so the paste waits for the next one.
    context.terminalSubmitScheduler.hasPending.mockReturnValueOnce(true).mockReturnValue(false);
    const reports: InjectionReport[] = [];
    deliverAgentMessageInBackground(context as never, {
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      message: MULTI_LINE,
      mode: 'immediate',
      verifier: null,
      onOutcome: (report) => reports.push(report),
    });

    expect(context.terminalSubmitScheduler.scheduleKeystrokes).not.toHaveBeenCalled();
    await settle();
    expect(turnWaits).toHaveLength(1);
    expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
    // #804: an idle agent whose CLI keeps painting never goes quiet, and a held
    // message for a resumed session sat out the whole wait. Red: the paste's
    // turn wait without the paint give-up.
    expect(turnWaits[0].idleWithoutQuietMs).toBe(PAINT_GIVE_UP_MS);

    turnWaits[0].resolve('completed');
    await settle();
    // Red: dropping the `hasPending` check pastes here, over the burst.
    expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
    expect(turnWaits).toHaveLength(2);

    turnWaits[1].resolve('completed');
    await settle();
    expect(context.terminalSubmit.submitContent).toHaveBeenCalledTimes(1);
    expect(context.terminalSubmit.submitContent).toHaveBeenCalledWith(
      SESSION_ID,
      MULTI_LINE,
      // `automated: true` makes the paste wait for the automated-keys guard, so
      // it never lands in the middle of a person's typing. Red: dropping it
      // from the background path's submitContent call.
      expect.objectContaining({ signal: expect.any(AbortSignal), automated: true }),
    );
    await settle();
    expect(reports).toHaveLength(1);
    expect(reports[0].outcome).toBe('unconfirmed');
    expect(reports[0].commands).toEqual([MULTI_LINE]);
  });

  it('waits for the agent to reach its input box before the turn wait, so a screen it shows first never takes the paste', async () => {
    const context = makeContext();
    // Claude at its approval of a new project MCP server: drawn before the alternate screen.
    let reachInputBox: (atInput: boolean) => void = () => {};
    context.sessionManager.awaitInputReady.mockImplementationOnce(() => new Promise<boolean>((resolve) => { reachInputBox = resolve; }));
    const reports: InjectionReport[] = [];
    deliverAgentMessageInBackground(context as never, {
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      message: MULTI_LINE,
      mode: 'immediate',
      verifier: null,
      onOutcome: (report) => reports.push(report),
    });
    await settle();
    expect(context.sessionManager.awaitInputReady).toHaveBeenCalledWith(SESSION_ID, expect.any(Number), expect.any(AbortSignal));
    // Red: without the gate the turn wait starts here, and the stale-thinking
    // reclaim would end it with the screen still up.
    expect(turnWaits).toHaveLength(0);

    reachInputBox(true);
    await settle();
    expect(turnWaits).toHaveLength(1);
    turnWaits[0].resolve('completed');
    await settle();
    expect(context.terminalSubmit.submitContent).toHaveBeenCalledTimes(1);
  });

  it('reports a paste failed, writing nothing, when the agent never reaches its input box', async () => {
    const context = makeContext();
    context.sessionManager.awaitInputReady.mockResolvedValueOnce(false);
    const reports: InjectionReport[] = [];
    deliverAgentMessageInBackground(context as never, {
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      message: MULTI_LINE,
      mode: 'immediate',
      verifier: null,
      onOutcome: (report) => reports.push(report),
    });
    await settle();

    expect(turnWaits).toHaveLength(0);
    expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
    expect(reports.map((report) => report.outcome)).toEqual(['failed']);
    expect(reports[0].textReachedAgent).toBe(false);
  });

  it('a move out of the column cancels a paste still waiting for the turn, and reports it cancelled', async () => {
    const context = makeContext();
    const reports: InjectionReport[] = [];
    deliverAgentMessageInBackground(context as never, {
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      message: MULTI_LINE,
      mode: 'immediate',
      verifier: null,
      onOutcome: (report) => reports.push(report),
    });
    await settle();
    expect(turnWaits).toHaveLength(1);

    supersedeMessageDeliveries(TASK_ID);
    await settle();

    expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
    expect(reports.map((report) => report.outcome)).toEqual(['cancelled']);
  });

  it('two pastes for one task run one after the other, never at once, and neither cancels the other', async () => {
    const context = makeContext();
    let finishFirstPaste: () => void = () => undefined;
    context.terminalSubmit.submitContent.mockImplementationOnce(
      () => new Promise<undefined>((resolve) => { finishFirstPaste = () => resolve(undefined); }),
    );
    const onOutcome = vi.fn();
    for (const message of ['first\nmessage', 'second\nmessage']) {
      deliverAgentMessageInBackground(context as never, {
        taskId: TASK_ID,
        sessionId: SESSION_ID,
        message,
        mode: 'immediate',
        verifier: null,
        onOutcome,
      });
    }
    await settle();
    // Red: without the chain both waits start now, both see the same turn
    // end, and both pastes write at once.
    expect(turnWaits).toHaveLength(1);

    turnWaits[0].resolve('completed');
    await settle();
    expect(context.terminalSubmit.submitContent).toHaveBeenCalledTimes(1);
    expect(context.terminalSubmit.submitContent.mock.calls[0][1]).toBe('first\nmessage');
    // The second waits for the first paste itself, not just its turn.
    expect(turnWaits).toHaveLength(1);

    finishFirstPaste();
    await settle();
    expect(turnWaits).toHaveLength(2);
    expect(turnWaits[1].signal?.aborted).toBe(false);
    turnWaits[1].resolve('completed');
    await settle();
    expect(context.terminalSubmit.submitContent).toHaveBeenCalledTimes(2);
    expect(context.terminalSubmit.submitContent.mock.calls[1][1]).toBe('second\nmessage');
    expect(onOutcome.mock.calls.map((call) => (call[0] as InjectionReport).outcome)).toEqual(['unconfirmed', 'unconfirmed']);
  });

  it('a move cancels a paste still queued behind another, and reports it cancelled', async () => {
    const context = makeContext();
    const reports: InjectionReport[] = [];
    for (const message of ['first\nmessage', 'second\nmessage']) {
      deliverAgentMessageInBackground(context as never, {
        taskId: TASK_ID,
        sessionId: SESSION_ID,
        message,
        mode: 'immediate',
        verifier: null,
        onOutcome: (report) => reports.push(report),
      });
    }
    await settle();
    expect(turnWaits).toHaveLength(1);

    supersedeMessageDeliveries(TASK_ID);
    await settle();

    expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
    expect(reports.map((report) => report.outcome)).toEqual(['cancelled', 'cancelled']);
  });

  it('fails at once, without waiting, when the session is already gone', async () => {
    const context = makeContext(null);
    const reports: InjectionReport[] = [];
    deliverAgentMessageInBackground(context as never, {
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      message: MULTI_LINE,
      mode: 'immediate',
      verifier: null,
      onOutcome: (report) => reports.push(report),
    });
    await settle();

    expect(turnWaits).toHaveLength(0);
    expect(reports.map((report) => report.outcome)).toEqual(['failed']);
    // Nothing was written, so a held message carried by it goes back on hold.
    expect(reports[0].textReachedAgent).toBe(false);
  });

  it('says nothing reached the agent for a paste superseded or failed before it wrote', async () => {
    const context = makeContext();
    const reports: InjectionReport[] = [];
    for (const message of ['superseded\nmessage', 'exited\nmessage']) {
      deliverAgentMessageInBackground(context as never, {
        taskId: TASK_ID,
        sessionId: SESSION_ID,
        message,
        mode: 'immediate',
        verifier: null,
        onOutcome: (report) => reports.push(report),
      });
    }
    await settle();
    turnWaits[0].resolve('exited');
    await settle();
    supersedeMessageDeliveries(TASK_ID);
    await settle();

    expect(reports.map((report) => [report.outcome, report.textReachedAgent])).toEqual([
      ['failed', false],
      ['cancelled', false],
    ]);
  });

  it('leaves the flag off once the paste began writing, where a failure may have landed part of it', async () => {
    const context = makeContext();
    context.terminalSubmit.submitContent.mockRejectedValueOnce(new Error('no submission evidence'));
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const reports: InjectionReport[] = [];
    deliverAgentMessageInBackground(context as never, {
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      message: MULTI_LINE,
      mode: 'immediate',
      verifier: null,
      onOutcome: (report) => reports.push(report),
    });
    await settle();
    turnWaits[0].resolve('completed');
    await settle();

    expect(reports.map((report) => report.outcome)).toEqual(['failed']);
    expect(reports[0].textReachedAgent).toBeUndefined();
    consoleErrorSpy.mockRestore();
  });

  // A paste the keys guard holds behind a tool call is inside `submitContent`
  // but has written nothing. Superseded there, its run row must read "before
  // the message was sent". Red: the call starting counted as text reaching the
  // agent, and the preview's row read "while the message was being sent".
  it.each([
    { label: 'before its first byte', error: new PasteSubmitError('aborted', 'paste-engine: aborted before write', { beforeWrite: true }), expected: false },
    { label: 'after it began writing', error: new PasteSubmitError('aborted', 'paste-engine: aborted during output settle'), expected: undefined },
  ])('says whether a paste superseded $label reached the agent', async ({ error, expected }) => {
    const context = makeContext();
    context.terminalSubmit.submitContent.mockImplementationOnce((_sessionId: string, _text: string, options: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(error))));
    const reports: InjectionReport[] = [];
    deliverAgentMessageInBackground(context as never, {
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      message: MULTI_LINE,
      mode: 'immediate',
      verifier: null,
      onOutcome: (report) => reports.push(report),
    });
    await settle();
    turnWaits[0].resolve('completed');
    await settle();
    expect(context.terminalSubmit.submitContent).toHaveBeenCalledTimes(1);
    supersedeMessageDeliveries(TASK_ID);
    await settle();

    expect(reports.map((report) => report.outcome)).toEqual(['cancelled']);
    expect(reports[0].textReachedAgent).toBe(expected);
  });

  // A launch that dies while the keys guard holds the paste wrote nothing. Red:
  // the held message it carried was marked failed and never sent again.
  it.each([
    { label: 'before writing', heldStage: 'writing' as const, expected: false },
    { label: 'at the Enter, with the text in the prompt', heldStage: 'enter' as const, expected: undefined },
  ])('says whether a paste the keys guard held $label reached the agent', async ({ heldStage, expected }) => {
    const context = makeContext();
    context.terminalSubmit.submitContent.mockRejectedValueOnce(
      new PasteSubmitError('held', 'paste-engine: held', { heldReason: 'the session exited', heldStage }),
    );
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const reports: InjectionReport[] = [];
    deliverAgentMessageInBackground(context as never, {
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      message: MULTI_LINE,
      mode: 'immediate',
      verifier: null,
      onOutcome: (report) => reports.push(report),
    });
    await settle();
    turnWaits[0].resolve('completed');
    await settle();

    expect(reports.map((report) => report.outcome)).toEqual(['failed']);
    expect(reports[0].textReachedAgent).toBe(expected);
    consoleErrorSpy.mockRestore();
  });

  // #1352: a card dragged back mid-turn waited for the turn to end, and the
  // agent went on with the column it had left.
  describe('into a running turn, for an agent that queues a mid-turn paste', () => {
    function deliverImmediate(context: ReturnType<typeof makeContext>, reports: InjectionReport[], extra: { mode?: 'immediate' | 'deferred'; freshlySpawned?: boolean } = {}): void {
      deliverAgentMessageInBackground(context as never, {
        taskId: TASK_ID,
        sessionId: SESSION_ID,
        message: MULTI_LINE,
        mode: extra.mode ?? 'immediate',
        verifier: null,
        ...(extra.freshlySpawned ? { freshlySpawned: true } : {}),
        onOutcome: (report) => reports.push(report),
      });
    }

    it('pastes once the scheduler is done with the task, with no turn end', async () => {
      const context = makeContext();
      context.sessionManager.pasteQueuesMidTurn.mockReturnValue(true);
      let becomeIdle: (result: 'idle') => void = () => undefined;
      context.terminalSubmitScheduler.awaitIdle.mockImplementationOnce(() => new Promise((resolve) => { becomeIdle = resolve; }));
      const reports: InjectionReport[] = [];
      deliverImmediate(context, reports);
      await settle();
      expect(context.terminalSubmitScheduler.awaitIdle).toHaveBeenCalledWith(TASK_ID, expect.any(Number), expect.any(AbortSignal));
      // Red: pasting before the scheduler is idle lands over a burst.
      expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();

      becomeIdle('idle');
      await settle();
      // Red: without the capability the paste waits here for a turn end.
      expect(turnWaits).toHaveLength(0);
      expect(context.terminalSubmit.submitContent).toHaveBeenCalledWith(
        SESSION_ID,
        MULTI_LINE,
        expect.objectContaining({ automated: true }),
      );
      expect(reports.map((report) => report.outcome)).toEqual(['unconfirmed']);
    });

    it('keeps the turn wait for a fresh spawn, a deferred row, and an agent without the capability', async () => {
      const cases: Array<{ capable: boolean; mode: 'immediate' | 'deferred'; freshlySpawned: boolean }> = [
        { capable: true, mode: 'immediate', freshlySpawned: true },
        { capable: true, mode: 'deferred', freshlySpawned: false },
        { capable: false, mode: 'immediate', freshlySpawned: false },
      ];
      for (const testCase of cases) {
        await resetPastes();
        const context = makeContext();
        context.sessionManager.pasteQueuesMidTurn.mockReturnValue(testCase.capable);
        deliverImmediate(context, [], testCase);
        await settle();
        expect(turnWaits, JSON.stringify(testCase)).toHaveLength(1);
        expect(context.terminalSubmitScheduler.awaitIdle).not.toHaveBeenCalled();
        expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
      }
    });

    it('waits for the turn over the owner\'s half-typed draft, which the paste would send', async () => {
      const context = makeContext();
      context.sessionManager.pasteQueuesMidTurn.mockReturnValue(true);
      context.sessionManager.readPendingDraft.mockResolvedValue('and also chec');
      deliverImmediate(context, []);
      await settle();
      // Red: pasting now joins the draft, and the Enter sends both.
      expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
      expect(turnWaits).toHaveLength(1);

      turnWaits[0].resolve('completed');
      await settle();
      expect(context.terminalSubmit.submitContent).toHaveBeenCalledTimes(1);
    });

    // The draft read is an await, so a burst can be scheduled during it. Red:
    // pasting on the earlier idle answer types over that burst.
    it('waits out a burst scheduled during the draft read before it pastes', async () => {
      const context = makeContext();
      context.sessionManager.pasteQueuesMidTurn.mockReturnValue(true);
      let finishDraftRead: (draft: string | null) => void = () => undefined;
      context.sessionManager.readPendingDraft.mockImplementationOnce(() => new Promise((resolve) => { finishDraftRead = resolve; }));
      // The burst shows up as pending on the first look after the draft read only.
      context.terminalSubmitScheduler.hasPending.mockReturnValueOnce(true).mockReturnValue(false);
      let becomeIdleAgain: (result: 'idle') => void = () => undefined;
      context.terminalSubmitScheduler.awaitIdle
        .mockResolvedValueOnce('idle')
        .mockImplementationOnce(() => new Promise((resolve) => { becomeIdleAgain = resolve; }));
      const reports: InjectionReport[] = [];
      deliverImmediate(context, reports);
      await settle();
      expect(context.terminalSubmitScheduler.awaitIdle).toHaveBeenCalledTimes(1);

      finishDraftRead(null);
      await settle();
      expect(context.terminalSubmitScheduler.awaitIdle).toHaveBeenCalledTimes(2);
      expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
      expect(turnWaits).toHaveLength(0);

      becomeIdleAgain('idle');
      await settle();
      expect(context.terminalSubmit.submitContent).toHaveBeenCalledTimes(1);
      expect(reports.map((report) => report.outcome)).toEqual(['unconfirmed']);
    });

    it('fails with the session-gone reason when the session ended during the scheduler wait', async () => {
      const context = makeContext();
      context.sessionManager.pasteQueuesMidTurn.mockReturnValue(true);
      let status = 'running';
      context.sessionManager.getSession.mockImplementation((id: string) => ({ id, status }));
      context.terminalSubmitScheduler.awaitIdle.mockImplementationOnce(async () => {
        status = 'exited';
        return 'idle';
      });
      const reports: InjectionReport[] = [];
      deliverImmediate(context, reports);
      await settle();

      expect(reports.map((report) => [report.outcome, report.reason, report.textReachedAgent])).toEqual([
        ['failed', 'The session was no longer running.', false],
      ]);
      expect(context.sessionManager.readPendingDraft).not.toHaveBeenCalled();
      expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
    });

    // Red: without the check after the read, a move that superseded the
    // delivery during it still pastes.
    it('reports a move during the draft read as cancelled, with nothing pasted', async () => {
      const context = makeContext();
      context.sessionManager.pasteQueuesMidTurn.mockReturnValue(true);
      let finishDraftRead: (draft: string | null) => void = () => undefined;
      context.sessionManager.readPendingDraft.mockImplementationOnce(() => new Promise((resolve) => { finishDraftRead = resolve; }));
      const reports: InjectionReport[] = [];
      deliverImmediate(context, reports);
      await settle();
      expect(context.sessionManager.readPendingDraft).toHaveBeenCalledTimes(1);

      supersedeMessageDeliveries(TASK_ID);
      finishDraftRead(null);
      await settle();

      expect(reports.map((report) => [report.outcome, report.textReachedAgent])).toEqual([['cancelled', false]]);
      expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
    });

    // Red: treating '' as a draft sends the paste to wait for a turn end.
    it('pastes at once over an empty draft, which is nothing to join, unlike a typed one', async () => {
      const context = makeContext();
      context.sessionManager.pasteQueuesMidTurn.mockReturnValue(true);
      context.sessionManager.readPendingDraft.mockResolvedValue('');
      const reports: InjectionReport[] = [];
      deliverImmediate(context, reports);
      await settle();

      expect(turnWaits).toHaveLength(0);
      expect(context.terminalSubmit.submitContent).toHaveBeenCalledTimes(1);
      expect(reports.map((report) => report.outcome)).toEqual(['unconfirmed']);
    });

    it('reports a move during the scheduler wait as cancelled, and a wait that ran out as failed', async () => {
      const aborted = makeContext();
      aborted.sessionManager.pasteQueuesMidTurn.mockReturnValue(true);
      aborted.terminalSubmitScheduler.awaitIdle.mockResolvedValueOnce('aborted');
      const abortedReports: InjectionReport[] = [];
      deliverImmediate(aborted, abortedReports);
      await settle();
      expect(abortedReports.map((report) => [report.outcome, report.textReachedAgent])).toEqual([['cancelled', false]]);

      await resetPastes();
      const timedOut = makeContext();
      timedOut.sessionManager.pasteQueuesMidTurn.mockReturnValue(true);
      timedOut.terminalSubmitScheduler.awaitIdle.mockResolvedValueOnce('timeout');
      const timedOutReports: InjectionReport[] = [];
      deliverImmediate(timedOut, timedOutReports);
      await settle();
      expect(timedOutReports.map((report) => report.outcome)).toEqual(['failed']);
      expect(timedOut.terminalSubmit.submitContent).not.toHaveBeenCalled();
    });
  });
});

describe('TerminalSubmitScheduler.awaitIdle', () => {
  function schedulerWith(hasPending: () => boolean): { awaitIdle: TerminalSubmitScheduler['awaitIdle'] } {
    // The wait reads only `hasPending`, so it runs on that alone.
    const fake = { hasPending };
    return { awaitIdle: (taskId, timeoutMs, signal) => TerminalSubmitScheduler.prototype.awaitIdle.call(fake as never, taskId, timeoutMs, signal) };
  }

  it('resolves idle once the task has nothing pending', async () => {
    let pendingChecks = 0;
    const scheduler = schedulerWith(() => ++pendingChecks < 3);
    await expect(scheduler.awaitIdle(TASK_ID, 5_000, new AbortController().signal)).resolves.toBe('idle');
    expect(pendingChecks).toBe(3);
  });

  it('times out while a burst stays pending, and stops at an abort', async () => {
    const scheduler = schedulerWith(() => true);
    await expect(scheduler.awaitIdle(TASK_ID, 150, new AbortController().signal)).resolves.toBe('timeout');

    const moved = new AbortController();
    const waiting = scheduler.awaitIdle(TASK_ID, 5_000, moved.signal);
    moved.abort();
    await expect(waiting).resolves.toBe('aborted');
  });

  describe('with fake timers and a burst that stays pending', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    // Red: an abort that waited out the poll sleep would still be unresolved
    // at 10 ms, and its timer would stay pending.
    it('ends at an abort well inside the poll, leaving no timer behind', async () => {
      const scheduler = schedulerWith(() => true);
      const moved = new AbortController();
      let outcome: string | null = null;
      void scheduler.awaitIdle(TASK_ID, 60_000, moved.signal).then((result) => { outcome = result; });
      await vi.advanceTimersByTimeAsync(10);
      expect(outcome).toBeNull();
      expect(vi.getTimerCount()).toBe(1);

      moved.abort();
      await vi.advanceTimersByTimeAsync(10);

      expect(outcome).toBe('aborted');
      expect(vi.getTimerCount()).toBe(0);
    });

    // Red: a sleep of a whole poll past the deadline resolves at 100 ms, not 30.
    it('times out at the deadline when it is shorter than the poll', async () => {
      const scheduler = schedulerWith(() => true);
      let outcome: string | null = null;
      void scheduler.awaitIdle(TASK_ID, 30, new AbortController().signal).then((result) => { outcome = result; });
      await vi.advanceTimersByTimeAsync(29);
      expect(outcome).toBeNull();

      await vi.advanceTimersByTimeAsync(2);

      expect(outcome).toBe('timeout');
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});

describe('deliverAgentMessageAndWait', () => {
  beforeEach(resetPastes);

  it('keeps a one-line message on the awaited keystroke path', async () => {
    const context = makeContext();
    context.terminalSubmitScheduler.scheduleKeystrokes.mockImplementation((
      _taskId: string,
      _sessionId: string,
      _commands: unknown,
      options: { onOutcome: (report: Partial<InjectionReport>) => void },
    ) => options.onOutcome({ outcome: 'confirmed' }));

    await deliverAgentMessageAndWait(context as never, {
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      message: 'Wrap up and summarize.',
      mode: 'immediate',
      verifier: null,
      signal: new AbortController().signal,
      turnWait: 'when-deferred',
    });

    expect(context.terminalSubmitScheduler.scheduleKeystrokes).toHaveBeenCalledTimes(1);
    expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
  });

  // A deferred keystroke burst (a column's one-line enter row on a busy agent)
  // waits for the same turn end as this paste, and its leading Ctrl+U clears
  // whatever is in the prompt. A slash command in it starts no turn, so the
  // paste then shows no sign of a submit (Sentry DESKTOP-52's shape).
  it('at a turn end, pastes only after the scheduler is done with the task', async () => {
    const context = makeContext();
    context.terminalSubmitScheduler.hasPending.mockReturnValueOnce(true).mockReturnValue(false);
    const delivery = deliverAgentMessageAndWait(context as never, {
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      message: MULTI_LINE,
      mode: 'immediate',
      verifier: null,
      signal: new AbortController().signal,
      turnWait: 'always',
      idleWithoutQuietMs: PAINT_GIVE_UP_MS,
    });

    await settle();
    expect(turnWaits).toHaveLength(1);
    turnWaits[0].resolve('completed');
    await settle();
    // Red: without the scheduler check the paste lands here, beside the burst.
    expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
    expect(turnWaits).toHaveLength(2);
    expect(turnWaits[1].idleWithoutQuietMs).toBe(PAINT_GIVE_UP_MS);

    turnWaits[1].resolve('completed');
    await delivery;
    expect(context.terminalSubmit.submitContent).toHaveBeenCalledTimes(1);
  });

  // The wait is bounded once for the whole loop. A fresh bound per pass would
  // let a burst that keeps retyping hold the delivery past its budget.
  it('at a turn end, gives each pass what is left of one shared bound, never a fresh one', async () => {
    const PASTE_TURN_WAIT_MS = 10 * 60_000;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const context = makeContext();
      context.terminalSubmitScheduler.hasPending.mockReturnValueOnce(true).mockReturnValue(false);
      const delivery = deliverAgentMessageAndWait(context as never, {
        taskId: TASK_ID,
        sessionId: SESSION_ID,
        message: MULTI_LINE,
        mode: 'immediate',
        verifier: null,
        signal: new AbortController().signal,
        turnWait: 'always',
      });
      await settle();
      expect(turnWaits).toHaveLength(1);
      const elapsedMs = 4 * 60_000;
      vi.setSystemTime(new Date(Date.now() + elapsedMs));
      turnWaits[0].resolve('completed');
      await settle();
      expect(turnWaits).toHaveLength(2);

      const firstTimeout = turnWaits[0].timeoutMs as number;
      const secondTimeout = turnWaits[1].timeoutMs as number;
      expect(secondTimeout).toBeLessThan(firstTimeout);
      expect(firstTimeout).toBeLessThanOrEqual(PASTE_TURN_WAIT_MS);
      expect(elapsedMs + secondTimeout).toBeLessThanOrEqual(PASTE_TURN_WAIT_MS);

      turnWaits[1].resolve('completed');
      await delivery;
    } finally {
      vi.useRealTimers();
    }
  });

  it('at a turn end, refuses with the abort reason and pastes nothing when the run is aborted during the second wait', async () => {
    const context = makeContext();
    context.terminalSubmitScheduler.hasPending.mockReturnValue(true);
    const controller = new AbortController();
    const delivery = deliverAgentMessageAndWait(context as never, {
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      message: MULTI_LINE,
      mode: 'immediate',
      verifier: null,
      signal: controller.signal,
      turnWait: 'always',
      abortReason: 'The run was stopped.',
    });
    const rejection = delivery.then(() => null, (error: unknown) => error);

    await settle();
    turnWaits[0].resolve('completed');
    await settle();
    expect(turnWaits).toHaveLength(2);
    controller.abort();

    const error = await rejection;
    expect(error).toBeInstanceOf(RefusalError);
    expect(error).toMatchObject({ message: 'The run was stopped.' });
    expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
  });

  it('at a turn end, refuses with the turn wait\'s reason when the agent exits while a burst is pending', async () => {
    const context = makeContext();
    context.terminalSubmitScheduler.hasPending.mockReturnValue(true);
    const delivery = deliverAgentMessageAndWait(context as never, {
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      message: MULTI_LINE,
      mode: 'immediate',
      verifier: null,
      signal: new AbortController().signal,
      turnWait: 'always',
    });
    const rejection = delivery.then(() => null, (error: unknown) => error);

    await settle();
    turnWaits[0].resolve('completed');
    await settle();
    turnWaits[1].resolve('exited');

    expect(await rejection).toMatchObject({ message: 'The agent exited before the message could be delivered.' });
    expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
  });

  // The runner turns the paste's error into the run's sentence and reports it
  // (automation-runner-report-behavior.test.ts), so it must arrive as itself.
  // A RefusalError around it would skip the report.
  it('rejects a paste with no sign of a submit with the paste error itself, unwrapped', async () => {
    const context = makeContext();
    const pasteError = new PasteSubmitError('no-submission-evidence', 'paste-engine: automation sent paste + \\r (1 retry) but agent emitted no signal in 5012ms', {
      facts: { reason: 'no-signal', firstWindowTakesData: false, retried: true, pasteModeOff: false, settleOutput: true, firstWindowBytes: '0', retryWindowBytes: '0' },
    });
    context.terminalSubmit.submitContent.mockRejectedValueOnce(pasteError);
    const delivery = deliverAgentMessageAndWait(context as never, {
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      message: MULTI_LINE,
      mode: 'immediate',
      verifier: null,
      signal: new AbortController().signal,
      turnWait: 'always',
    });
    const rejection = delivery.then(() => null, (error: unknown) => error);
    await settle();
    turnWaits[0].resolve('completed');

    expect(await rejection).toBe(pasteError);
  });

  it('on exit, an immediate multi-line message is pasted now, handed the run signal, and awaited', async () => {
    const context = makeContext();
    let finishPaste: () => void = () => undefined;
    context.terminalSubmit.submitContent.mockImplementation(
      () => new Promise<undefined>((resolve) => { finishPaste = () => resolve(undefined); }),
    );
    const runController = new AbortController();
    let delivered = false;
    const delivery = deliverAgentMessageAndWait(context as never, {
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      message: MULTI_LINE,
      mode: 'immediate',
      verifier: null,
      signal: runController.signal,
      turnWait: 'when-deferred',
    }).then(() => { delivered = true; });

    await settle();
    expect(turnWaits).toHaveLength(0);
    expect(context.terminalSubmit.submitContent).toHaveBeenCalledWith(
      SESSION_ID,
      MULTI_LINE,
      // Red: dropping `automated: true` from the awaited path's submitContent call.
      expect.objectContaining({ signal: runController.signal, automated: true }),
    );
    expect(delivered).toBe(false);

    finishPaste();
    await delivery;
    expect(delivered).toBe(true);
  });

  // An exit row's message reached a session two seconds after its column
  // spawned it, before the CLI had started: typed then, it went to the shell.
  it('on exit, waits for an agent still starting before it pastes', async () => {
    const context = makeContext();
    let launch: (launched: boolean) => void = () => undefined;
    context.sessionManager.awaitAgentLaunched.mockImplementationOnce(
      () => new Promise<boolean>((resolve) => { launch = resolve; }),
    );
    const runController = new AbortController();
    const delivery = deliverAgentMessageAndWait(context as never, {
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      message: MULTI_LINE,
      mode: 'immediate',
      verifier: null,
      signal: runController.signal,
      turnWait: 'when-deferred',
    });

    await settle();
    expect(context.sessionManager.awaitAgentLaunched).toHaveBeenCalledWith(SESSION_ID, expect.any(Number), runController.signal);
    // Red: without the wait the paste went straight into the shell.
    expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();

    launch(true);
    await delivery;
    expect(context.terminalSubmit.submitContent).toHaveBeenCalledTimes(1);
  });

  it('on exit, refuses with a reason and pastes nothing when the agent never started', async () => {
    const context = makeContext();
    context.sessionManager.awaitAgentLaunched.mockResolvedValueOnce(false);

    await expect(deliverAgentMessageAndWait(context as never, {
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      message: MULTI_LINE,
      mode: 'immediate',
      verifier: null,
      signal: new AbortController().signal,
      turnWait: 'when-deferred',
    })).rejects.toThrow('The agent had not started, so the message was not sent.');
    expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
  });

  it('on exit, refuses with the abort reason when the run aborts while the agent is starting', async () => {
    const context = makeContext();
    context.sessionManager.awaitAgentLaunched.mockImplementationOnce(
      (_sessionId: string, _timeoutMs: number, signal: AbortSignal) => new Promise<boolean>((resolve) => {
        signal.addEventListener('abort', () => resolve(false), { once: true });
      }),
    );
    const runController = new AbortController();
    const delivery = deliverAgentMessageAndWait(context as never, {
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      message: MULTI_LINE,
      mode: 'immediate',
      verifier: null,
      signal: runController.signal,
      turnWait: 'when-deferred',
      abortReason: 'The run budget ran out while the agent started.',
    });
    const outcome = expect(delivery).rejects.toThrow('The run budget ran out while the agent started.');
    await settle();
    runController.abort();
    await outcome;
    expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
  });

  it('on exit, refuses with the session-gone reason when the session ended while the agent was starting', async () => {
    const context = makeContext();
    // First liveness check passes, the one after the failed launch wait sees an exited row.
    context.sessionManager.getSession
      .mockReturnValueOnce({ id: SESSION_ID, status: 'running' })
      .mockReturnValue({ id: SESSION_ID, status: 'exited' });
    context.sessionManager.awaitAgentLaunched.mockResolvedValueOnce(false);

    await expect(deliverAgentMessageAndWait(context as never, {
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      message: MULTI_LINE,
      mode: 'immediate',
      verifier: null,
      signal: new AbortController().signal,
      turnWait: 'when-deferred',
    })).rejects.toThrow('The session was no longer running.');
    expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
  });

  it('at a turn end, waits behind a background paste for the same task, bounded by its own signal', async () => {
    const context = makeContext();
    deliverAgentMessageInBackground(context as never, {
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      message: 'enter row\nmessage',
      mode: 'immediate',
      verifier: null,
      onOutcome: vi.fn(),
    });
    await settle();
    expect(turnWaits).toHaveLength(1);

    const runController = new AbortController();
    const delivery = deliverAgentMessageAndWait(context as never, {
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      message: MULTI_LINE,
      mode: 'immediate',
      verifier: null,
      signal: runController.signal,
      turnWait: 'always',
      abortReason: 'stopped',
    });
    await settle();
    // Queued behind the enter paste: no turn wait of its own yet.
    expect(turnWaits).toHaveLength(1);

    runController.abort();
    await expect(delivery).rejects.toThrow('stopped');
    expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
  });

  it('on exit, a deferred multi-line message waits for the turn, and the run signal stops it', async () => {
    const context = makeContext();
    const runController = new AbortController();
    const delivery = deliverAgentMessageAndWait(context as never, {
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      message: MULTI_LINE,
      mode: 'deferred',
      verifier: null,
      signal: runController.signal,
      turnWait: 'when-deferred',
    });
    await settle();
    expect(turnWaits).toHaveLength(1);
    expect(turnWaits[0].signal).toBe(runController.signal);

    runController.abort();
    await expect(delivery).rejects.toThrow('The message was not delivered before the exit budget ran out.');
    expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
  });

  it('hands a paste\'s turn wait the idle-without-quiet give-up the caller asked for', async () => {
    const context = makeContext();
    const delivery = deliverAgentMessageAndWait(context as never, {
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      message: MULTI_LINE,
      mode: 'immediate',
      verifier: null,
      signal: new AbortController().signal,
      turnWait: 'always',
      idleWithoutQuietMs: PAINT_GIVE_UP_MS,
    });
    await settle();

    // Red: dropping the option from the awaited paste's turn wait leaves a
    // repainting CLI never going quiet, so the message waits the full hour.
    expect(turnWaits).toHaveLength(1);
    expect(turnWaits[0].idleWithoutQuietMs).toBe(PAINT_GIVE_UP_MS);

    turnWaits[0].resolve('completed');
    await delivery;
    expect(context.terminalSubmit.submitContent).toHaveBeenCalledTimes(1);
  });
});
