/**
 * `SessionManager.awaitInputReady` for an agent marked as drawing its input box
 * in the alternate screen (`SpawnSessionInput.inputInAlternateScreen`).
 *
 * A background paste waits there until the TUI enters the alternate screen, so
 * it never lands in a screen the agent shows first (an MCP server approval).
 * A launch judged fullscreen can still draw classic: a renderer variable set
 * only in the user's shell profile reaches the agent but not Kangentic, and
 * that agent never enters the alternate screen. Its hook reporting a prompt
 * puts it past every boot screen, so the paste goes on instead of waiting out
 * the hour-long turn budget and failing. So does its SessionStart, which Claude
 * does not report while such a screen is up, once it has had time to enter the
 * alternate screen and never did.
 *
 * The same report ends a Design agent's stalled start (`Session.startStalled`).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => '/mock/userData', isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
}));

import { SessionManager } from '../../src/main/pty/session-manager';
import type { ManagedSession, SessionRegistry } from '../../src/main/pty/session-registry';
import type { SessionTelemetry } from '../../src/main/activity-engine/session-telemetry';
import type { AgentParser } from '../../src/shared/types';
import { EventType, PromptReason } from '../../src/shared/types';
import type { Session } from '../../src/shared/types';

const TASK_ID = 'task-input-ready';
const PROJECT_ID = 'project-input-ready';
const SESSION_ID = 'sess-classic-misjudged';

describe('SessionManager.awaitInputReady: a prompt the agent took ends the wait', () => {
  let manager: SessionManager;

  beforeEach(() => {
    vi.clearAllMocks();
    manager = new SessionManager();
  });

  function seedRunningRow(id: string): void {
    const registry = (manager as unknown as { registry: SessionRegistry }).registry;
    registry.set(id, {
      id,
      taskId: TASK_ID,
      projectId: PROJECT_ID,
      pty: { sealUserInput: vi.fn() } as unknown as ManagedSession['pty'],
      status: 'running',
      shell: '',
      cwd: '/mock/cwd',
      startedAt: new Date().toISOString(),
      exitCode: null,
      resuming: false,
      transient: false,
      exitSequence: ['\x03'],
    } as ManagedSession);
  }

  function markInputInAlternateScreen(id: string): void {
    (manager as unknown as { inputInAlternateScreen: Set<string> }).inputInAlternateScreen.add(id);
  }

  function reportPrompt(id: string, detail?: string): void {
    const telemetry = (manager as unknown as { telemetry: SessionTelemetry }).telemetry;
    telemetry.ingestEvents(id, [{ ts: Date.now(), type: EventType.Prompt, detail }]);
  }

  it('holds a paste for an agent that has neither entered the alternate screen nor taken a prompt', async () => {
    seedRunningRow(SESSION_ID);
    markInputInAlternateScreen(SESSION_ID);

    await expect(manager.awaitInputReady(SESSION_ID, 0)).resolves.toBe(false);
  });

  it('lets the paste go once the agent has taken a prompt, though it never entered the alternate screen', async () => {
    seedRunningRow(SESSION_ID);
    markInputInAlternateScreen(SESSION_ID);

    reportPrompt(SESSION_ID);

    // Red: without the prompt signal this waited for an alternate screen that
    // a classic renderer never enters, and answered false.
    await expect(manager.awaitInputReady(SESSION_ID, 0)).resolves.toBe(true);
  });

  it('ends a wait already in progress when the prompt arrives', async () => {
    seedRunningRow(SESSION_ID);
    markInputInAlternateScreen(SESSION_ID);

    const waiting = manager.awaitInputReady(SESSION_ID, 5_000);
    await new Promise((resolve) => setTimeout(resolve, 150));
    reportPrompt(SESSION_ID);

    await expect(waiting).resolves.toBe(true);
  });

  it('a prompt from another session does not end the wait', async () => {
    seedRunningRow(SESSION_ID);
    seedRunningRow('sess-other');
    markInputInAlternateScreen(SESSION_ID);

    reportPrompt('sess-other');

    await expect(manager.awaitInputReady(SESSION_ID, 0)).resolves.toBe(false);
  });

  it('forgets the prompt with the session, so a reused id waits again', async () => {
    seedRunningRow(SESSION_ID);
    markInputInAlternateScreen(SESSION_ID);
    reportPrompt(SESSION_ID);

    manager.remove(SESSION_ID);
    seedRunningRow(SESSION_ID);
    markInputInAlternateScreen(SESSION_ID);

    await expect(manager.awaitInputReady(SESSION_ID, 0)).resolves.toBe(false);
  });

  // A launch judged fullscreen that draws classic never enters the alternate screen, and a Design
  // agent takes no prompt before its first paste, so its SessionStart is the only sign.
  describe('an agent that reported its start outside the alternate screen', () => {
    function reportStart(id: string, agoMs: number, agentParser?: Partial<AgentParser>): void {
      const registry = (manager as unknown as { registry: SessionRegistry }).registry;
      const session = registry.get(id);
      if (!session) throw new Error('no such session');
      session.agentStartObservedAt = Date.now() - agoMs;
      if (agentParser) session.agentParser = agentParser as AgentParser;
    }

    function stubScreen(frame: string): void {
      const host = (manager as unknown as { host: { getSeedFrame: unknown } }).host;
      host.getSeedFrame = vi.fn(async () => ({ frame }));
    }

    const isHeld = (id: string): boolean => (manager as unknown as { inputInAlternateScreen: Set<string> }).inputInAlternateScreen.has(id);

    it('lets the paste go once the start is well past, and has the drawing wait take over', async () => {
      seedRunningRow(SESSION_ID);
      markInputInAlternateScreen(SESSION_ID);
      reportStart(SESSION_ID, 6_000);

      await expect(manager.awaitInputReady(SESSION_ID, 0)).resolves.toBe(true);
      // `awaitStartupDrawn` returns at once for a session still in the set.
      expect(isHeld(SESSION_ID)).toBe(false);
    });

    it('holds the paste right after the start, when a fullscreen launch may still be entering that screen', async () => {
      seedRunningRow(SESSION_ID);
      markInputInAlternateScreen(SESSION_ID);
      reportStart(SESSION_ID, 1_000);

      await expect(manager.awaitInputReady(SESSION_ID, 0)).resolves.toBe(false);
      expect(isHeld(SESSION_ID)).toBe(true);
    });

    it('holds the paste while a prompt that opened after the start is on the screen', async () => {
      seedRunningRow(SESSION_ID);
      markInputInAlternateScreen(SESSION_ID);
      reportStart(SESSION_ID, 6_000, { promptHoldingKeys: (frame: string) => (frame.includes('account') ? 'the account prompt is open' : null) });
      stubScreen('Continue with this account?');
      await expect(manager.awaitInputReady(SESSION_ID, 0)).resolves.toBe(false);
      expect(isHeld(SESSION_ID)).toBe(true);

      stubScreen('an empty input box');
      await expect(manager.awaitInputReady(SESSION_ID, 0)).resolves.toBe(true);
    });

    // A Design agent begins its wait at the spawn, before its agent has reported anything.
    it('releases a wait under way once the start is well past and a later screen read finds the input box', async () => {
      vi.useFakeTimers();
      try {
        seedRunningRow(SESSION_ID);
        markInputInAlternateScreen(SESSION_ID);
        stubScreen('an empty input box');
        let answer: boolean | undefined;
        void manager.awaitInputReady(SESSION_ID, 30_000).then((ready) => { answer = ready; });

        await vi.advanceTimersByTimeAsync(1_000);
        reportStart(SESSION_ID, 0, { promptHoldingKeys: (frame: string) => (frame.includes('account') ? 'the account prompt is open' : null) });
        // Short of the time a fullscreen launch is given to enter the alternate screen.
        await vi.advanceTimersByTimeAsync(4_900);
        expect(answer).toBeUndefined();

        stubScreen('Continue with this account?');
        await vi.advanceTimersByTimeAsync(1_500);
        expect(answer).toBeUndefined();

        // The user answers the prompt, and the same wait reads the screen again.
        stubScreen('an empty input box');
        await vi.advanceTimersByTimeAsync(1_100);
        expect(answer).toBe(true);
        expect(isHeld(SESSION_ID)).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    // An agent that has exited leaves its shell open, and a paste into it would run as commands.
    // Each case below starts from a start old enough that only the named sign holds the paste.

    function rowOf(id: string): ManagedSession {
      const session = (manager as unknown as { registry: SessionRegistry }).registry.get(id);
      if (!session) throw new Error('no such session');
      return session;
    }

    /** Events the agent's own hook wrote, through the path that stamps `agentAnnouncedEndAt`. */
    function reportHookEvents(id: string, ...types: EventType[]): void {
      const reader = (manager as unknown as { statusFileReader: { callbacks: { onEventsParsed(sessionId: string, rawLines: string[], events: unknown[]): void } } }).statusFileReader;
      const events = types.map((type) => ({ ts: Date.now(), type }));
      reader.callbacks.onEventsParsed(id, events.map((event) => JSON.stringify(event)), events);
    }

    /** A screen read that stays in flight until the returned function answers it with an empty input box. */
    function stubScreenInFlight(): { read: ReturnType<typeof vi.fn>; answer: () => void } {
      let answer: () => void = () => undefined;
      const pending = new Promise<{ frame: string }>((resolve) => { answer = () => resolve({ frame: 'an empty input box' }); });
      const read = vi.fn(() => pending);
      (manager as unknown as { host: { getSeedFrame: unknown } }).host.getSeedFrame = read;
      return { read, answer };
    }

    function seedStartedAgent(): void {
      seedRunningRow(SESSION_ID);
      markInputInAlternateScreen(SESSION_ID);
      reportStart(SESSION_ID, 6_000, { promptHoldingKeys: () => null });
      stubScreen('an empty input box');
    }

    it('holds the paste for an agent that entered the alternate screen and is out of it again', async () => {
      seedStartedAgent();
      rowOf(SESSION_ID).altScreenEnteredAt = Date.now() - 5_000;

      await expect(manager.awaitInputReady(SESSION_ID, 0)).resolves.toBe(false);
      expect(isHeld(SESSION_ID)).toBe(true);
    });

    it('holds the paste for an agent whose hook announced its end', async () => {
      seedStartedAgent();
      reportHookEvents(SESSION_ID, EventType.SessionStart, EventType.SessionEnd);
      expect(rowOf(SESSION_ID).agentAnnouncedEndAt).toEqual(expect.any(Number));

      await expect(manager.awaitInputReady(SESSION_ID, 0)).resolves.toBe(false);
      expect(isHeld(SESSION_ID)).toBe(true);
    });

    it('lets the paste go when a new start follows the end, as a /clear reports it', async () => {
      seedStartedAgent();
      reportHookEvents(SESSION_ID, EventType.SessionStart, EventType.SessionEnd);
      reportHookEvents(SESSION_ID, EventType.SessionStart);

      await expect(manager.awaitInputReady(SESSION_ID, 0)).resolves.toBe(true);
      expect(isHeld(SESSION_ID)).toBe(false);
    });

    it('holds the paste for an agent gone from the process tree without announcing its end', async () => {
      seedStartedAgent();
      const hasAgentLeft = vi.spyOn(manager, 'hasAgentLeft').mockResolvedValue(true);

      await expect(manager.awaitInputReady(SESSION_ID, 0)).resolves.toBe(false);
      expect(hasAgentLeft).toHaveBeenCalledWith(SESSION_ID);
      expect(isHeld(SESSION_ID)).toBe(true);
    });

    it('answers false, without throwing, for a session removed while its screen was being read', async () => {
      seedStartedAgent();
      const screen = stubScreenInFlight();
      const waiting = manager.awaitInputReady(SESSION_ID, 0);
      await vi.waitFor(() => expect(screen.read).toHaveBeenCalled());

      manager.remove(SESSION_ID);
      screen.answer();

      await expect(waiting).resolves.toBe(false);
    });

    it.each<[string, () => void]>([
      ['enters the alternate screen', () => { rowOf(SESSION_ID).altScreenEnteredAt = Date.now(); }],
      ['announces its end', () => { reportHookEvents(SESSION_ID, EventType.SessionEnd); }],
    ])('does not release an agent that %s while its screen is being read', async (_label, change) => {
      seedStartedAgent();
      const screen = stubScreenInFlight();
      const waiting = manager.awaitInputReady(SESSION_ID, 0);
      await vi.waitFor(() => expect(screen.read).toHaveBeenCalled());

      change();
      screen.answer();

      await expect(waiting).resolves.toBe(false);
      expect(isHeld(SESSION_ID)).toBe(true);
    });
  });

  it('ends a stalled start once the agent takes a prompt typed into its terminal, and pushes it', () => {
    seedRunningRow(SESSION_ID);
    manager.setStartStalled(SESSION_ID, true);
    // Answering the sign-in marks the session used, and is not yet a request.
    manager.markUserInput(SESSION_ID);
    expect(manager.getSession(SESSION_ID)?.startStalled).toBe(true);
    const pushed: Array<boolean | undefined> = [];
    manager.on('session-changed', (_id: string, session: Session) => pushed.push(session.startStalled));

    // Output standing in for a prompt: the sign-in screen itself draws.
    reportPrompt(SESSION_ID, PromptReason.PtyActivity);
    expect(manager.getSession(SESSION_ID)?.startStalled).toBe(true);

    reportPrompt(SESSION_ID);

    // Red: only the next send from the view cleared it, so the Artifacts button said
    // the Designer waits for the whole turn it worked.
    expect(manager.getSession(SESSION_ID)?.startStalled).toBeUndefined();
    expect(pushed).toEqual([undefined]);
  });
});
