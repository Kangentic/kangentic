/**
 * `resumeTaskSession` (src/main/ipc/handlers/session-resume.ts), the Resume
 * button's and the phone's resume of a paused task: what did not ride the
 * resume's command line is typed in, and messages held for the task while it
 * was paused go out in the resume's opening message.
 *
 * Before the fix the engine's outcome was not read here at all, so a command
 * from the task's Commands menu was lost on a CLI whose resume takes no prompt.
 *
 * Runs the REAL resumeTaskSession and its task lock; the repositories, the
 * engine and the held-message store stand in, and `composeOpeningMessage` is
 * the real one.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Session, Task } from '../../src/shared/types';
import type { SpawnOutcome } from '../../src/main/transition-engine/transition-engine';

const TASK_ID = 'task-resume';
const PROJECT_ID = 'proj-1';
const LANE = { id: 'lane-executing', name: 'Executing', role: null, permission_mode: null, auto_spawn: true, is_ghost: false };
const HELD_TEXT = 'Lower the cap to 3 and rethrow the last error.';

let storedTask: Task;
let outcome: SpawnOutcome;
/** What the paused record holds beyond its pause. */
let latestRecordFields: {
  launch_failed_at?: string;
  prompt?: string | null;
  agent_session_id?: string | null;
  prompt_owed_swimlane_id?: string | null;
  owed_messages?: string | null;
} = {};
/** Records older than the paused one, newest first. */
let olderRecords: Array<{ id: string; agent_session_id: string | null; prompt: string | null }> = [];

/**
 * Set when the engine stand-in is to do what the real engine does once its
 * check proves, from the session row alone, that the conversation never ran:
 * ask the Resume for its opening, with the prompt the lineage owes
 * (`SpawnOverrides.owedPromptOpening`). The real engine's side of that is
 * pinned in transition-engine.test.ts.
 */
let engineProvesNeverRan: { owedPrompt: string | null } | null = null;
/** What the Resume answered the engine with, when it was asked. */
let owedOpeningAnswer: string | undefined;

const engine = {
  resumeSuspendedSession: vi.fn(async (...callArguments: unknown[]): Promise<SpawnOutcome> => {
    storedTask = { ...storedTask, session_id: 'sess-resumed', agent: 'codex' };
    if (engineProvesNeverRan) {
      const overrides = callArguments[7] as { owedPromptOpening?: (owedPrompt: string | null) => string | undefined };
      if (!overrides.owedPromptOpening) throw new Error('the Resume passed the engine no owedPromptOpening');
      owedOpeningAnswer = overrides.owedPromptOpening(engineProvesNeverRan.owedPrompt);
    }
    return outcome;
  }),
};

const repos = {
  tasks: { getById: vi.fn(() => storedTask), update: vi.fn() },
  swimlanes: { getById: vi.fn(() => LANE), listAll: vi.fn(() => [LANE]) },
  automations: {},
  automationRuns: {},
  attachments: {},
};

function latestRecord() {
  return { id: 'record-latest', agent_session_id: 'agent-1', status: 'suspended', suspended_at: '2026-10-28T13:00:00.000Z', ...latestRecordFields };
}

vi.mock('../../src/main/db/database', () => ({ getProjectDb: vi.fn(() => ({})) }));
vi.mock('../../src/main/db/repositories/session-repository', () => ({
  // Paused before the task's last entry into its column, so the Resume continues the conversation.
  SessionRepository: class {
    getLatestForTask() { return latestRecord(); }
    listForTaskNewestFirst() { return [latestRecord(), ...olderRecords]; }
  },
}));
vi.mock('../../src/main/db/repositories/task-move-repository', () => ({
  TaskMoveRepository: class {
    currentVisit() { return { at: '2026-10-28T03:00:00.000Z', origin: 'user', from_swimlane_id: null }; }
  },
}));
vi.mock('../../src/main/ipc/helpers', () => ({
  getProjectRepos: () => repos,
  ensureTaskWorktree: vi.fn(async (): Promise<void> => {}),
  createTransitionEngine: () => engine,
  resolveSpawnOverrides: () => ({}),
  spawnAgent: vi.fn(),
}));
vi.mock('../../src/main/ipc/helpers/agent-spawn', () => ({
  resolveInjectionVerifier: vi.fn(() => null),
}));
vi.mock('../../src/main/ipc/helpers/project-repos', () => ({
  resolveProjectContext: (_context: unknown, projectId: string | null | undefined) => ({ projectId: projectId ?? null, projectPath: '/mock/project' }),
}));
vi.mock('../../src/main/ipc/handlers/session-reconcile', () => ({
  reconcileTaskSessionRef: () => (storedTask.session_id === 'sess-resumed'
    ? { task: storedTask, liveSession: { id: 'sess-resumed', taskId: TASK_ID, status: 'running' } }
    : { task: { ...storedTask, session_id: null }, liveSession: null }),
}));
vi.mock('../../src/main/transition-engine/column-strategy', () => ({
  applyProfileToLane: (lane: unknown) => lane,
}));
vi.mock('../../src/main/ipc/helpers/task-profile', () => ({
  loadTaskProfile: () => null,
}));

const mockClaimHeldMessages = vi.hoisted(() => vi.fn<(...callArguments: unknown[]) => unknown>(() => null));
const mockDeliverOpeningRemainder = vi.hoisted(() => vi.fn());
vi.mock('../../src/main/held-messages/held-messages', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/main/held-messages/held-messages')>();
  return {
    composeOpeningMessage: original.composeOpeningMessage,
    claimHeldMessages: mockClaimHeldMessages,
    deliverOpeningRemainder: mockDeliverOpeningRemainder,
    // Reached only by an open-the-task resume that goes ahead.
    deferHeldUntilTurnEnd: vi.fn(),
  };
});

const mockDeliverOwedMessages = vi.hoisted(() => vi.fn());
const mockOweMessagesWhileQueued = vi.hoisted(() => vi.fn());
vi.mock('../../src/main/ipc/helpers/owed-message-delivery', () => ({
  deliverOwedMessages: mockDeliverOwedMessages,
  oweMessagesWhileQueued: mockOweMessagesWhileQueued,
}));

const mockForgetRecapSession = vi.hoisted(() => vi.fn());
vi.mock('../../src/main/automations/turn-end/recap-turns', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/main/automations/turn-end/recap-turns')>();
  return { ...original, forgetRecapSession: mockForgetRecapSession };
});

import { resumeTaskSession } from '../../src/main/ipc/handlers/session-resume';
import type { IpcContext } from '../../src/main/ipc/ipc-context';

function fakeContext(): IpcContext {
  return {
    currentProjectId: PROJECT_ID,
    currentProjectPath: '/mock/project',
    mainWindow: { isDestroyed: () => false, webContents: { send: vi.fn() } },
    projectRepo: { getById: vi.fn(() => ({ id: PROJECT_ID, path: '/mock/project' })) },
    sessionManager: {
      getSession: (id: string) => (id === 'sess-resumed' ? ({ id, taskId: TASK_ID, status: 'running' } as Session) : undefined),
    },
  } as unknown as IpcContext;
}

function fakeHeldClaim() {
  return { projectId: PROJECT_ID, taskId: TASK_ID, ids: ['held-1'], text: HELD_TEXT, release: vi.fn(), commit: vi.fn(), fail: vi.fn(), isSettled: () => false };
}

/** The prompt the engine was asked to resume with. */
function resumedWith(): unknown {
  return (engine.resumeSuspendedSession.mock.calls[0] as unknown[])[3];
}

describe('resumeTaskSession: what the resume could not carry, and held messages', () => {
  beforeEach(() => {
    engine.resumeSuspendedSession.mockClear();
    mockDeliverOpeningRemainder.mockReset();
    mockClaimHeldMessages.mockReset();
    mockClaimHeldMessages.mockReturnValue(null);
    mockForgetRecapSession.mockClear();
    mockDeliverOwedMessages.mockReset();
    mockOweMessagesWhileQueued.mockReset();
    storedTask = { id: TASK_ID, title: 'Retry the sync', swimlane_id: LANE.id, session_id: null, archived_at: null } as Task;
    outcome = { startOver: null, recapOnly: false, unsentPrompt: null };
    latestRecordFields = {};
    olderRecords = [];
    engineProvesNeverRan = null;
    owedOpeningAnswer = undefined;
  });

  describe('a conversation the engine proves never ran, from the session row alone (Sentry DESKTOP-2M)', () => {
    // No launch failed on this record, so it carries no mark and the Resume
    // composes nothing owed up front. The engine's check decides before the
    // launch and asks the Resume for its opening. Before the fix nothing was
    // asked, and the engine opened on the task template instead of the prompt
    // the failed launch's heal used to replay.
    const NEVER_STARTED: SpawnOutcome = { startOver: 'never-started', recapOnly: false, unsentPrompt: null };

    it('answers the engine with the prompt the lineage owes, and marks nothing up front', async () => {
      engineProvesNeverRan = { owedPrompt: 'Fix the login redirect' };
      outcome = NEVER_STARTED;

      await resumeTaskSession(fakeContext(), TASK_ID, { projectId: PROJECT_ID });

      expect(owedOpeningAnswer).toBe('Fix the login redirect');
      // An unmarked record still asks the engine for a plain resume: the engine decides.
      const call = engine.resumeSuspendedSession.mock.calls[0] as unknown[];
      expect(call[2]).toBeUndefined();
      expect(call[3]).toBeUndefined();
    });

    it('adds what is held after the owed prompt, once, and tells the delivery it rode the opening', async () => {
      engineProvesNeverRan = { owedPrompt: 'Fix the login redirect' };
      outcome = NEVER_STARTED;
      const claim = fakeHeldClaim();
      mockClaimHeldMessages.mockReturnValue(claim);

      await resumeTaskSession(fakeContext(), TASK_ID, { projectId: PROJECT_ID });

      expect(owedOpeningAnswer).toBe(`Fix the login redirect\n\n${HELD_TEXT}`);
      expect(mockDeliverOpeningRemainder).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        held: claim,
        heldInPrompt: true,
        heldAfterTurn: false,
        unsentPrompt: null,
      }));
    });

    it('opens with the held text once when the owed prompt already holds it', async () => {
      const owedPrompt = `Fix the login redirect\n\n${HELD_TEXT}`;
      engineProvesNeverRan = { owedPrompt };
      outcome = NEVER_STARTED;
      mockClaimHeldMessages.mockReturnValue(fakeHeldClaim());

      await resumeTaskSession(fakeContext(), TASK_ID, { projectId: PROJECT_ID });

      expect(owedOpeningAnswer).toBe(owedPrompt);
    });

    it('sends what is held after the turn of an owed slash command, by the opening the agent got', async () => {
      // The opening composed up front had no lead, so the held text was its
      // whole prompt (`heldInPrompt`). The agent opened on the owed command
      // instead, which takes no text after it: read from the first opening, the
      // delivery would count the held messages as sent and they would be lost.
      engineProvesNeverRan = { owedPrompt: '/code-review' };
      outcome = NEVER_STARTED;
      const claim = fakeHeldClaim();
      mockClaimHeldMessages.mockReturnValue(claim);

      await resumeTaskSession(fakeContext(), TASK_ID, { projectId: PROJECT_ID });

      expect(resumedWith()).toBe(HELD_TEXT);
      expect(owedOpeningAnswer).toBe('/code-review');
      expect(mockDeliverOpeningRemainder).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        held: claim,
        heldInPrompt: false,
        heldAfterTurn: true,
      }));
    });

    it('lets a command the person chose win over the owed prompt, as for a marked launch', async () => {
      engineProvesNeverRan = { owedPrompt: 'Fix the login redirect' };
      outcome = NEVER_STARTED;

      await resumeTaskSession(fakeContext(), TASK_ID, { projectId: PROJECT_ID, resumePrompt: '/plan' });

      expect(owedOpeningAnswer).toBe('/plan');
    });

    it('answers with nothing when the lineage owes nothing and nothing is held', async () => {
      engineProvesNeverRan = { owedPrompt: null };
      outcome = NEVER_STARTED;

      await resumeTaskSession(fakeContext(), TASK_ID, { projectId: PROJECT_ID });

      expect(owedOpeningAnswer).toBeUndefined();
    });
  });

  it('replays the fresh launch\'s prompt for a resume marked as finding no conversation', async () => {
    // Red with the newest record's prompt: a resume carries none, so the retry
    // started fresh with nothing to do, and the task's prompt was never delivered.
    latestRecordFields = { launch_failed_at: '2026-11-05T12:00:00.000Z', prompt: null };
    olderRecords = [
      { id: 'record-resume', agent_session_id: 'agent-1', prompt: null },
      { id: 'record-fresh', agent_session_id: 'agent-1', prompt: 'Fix the login redirect' },
    ];

    await resumeTaskSession(fakeContext(), TASK_ID, { projectId: PROJECT_ID, startPath: 'retry' });

    const call = engine.resumeSuspendedSession.mock.calls[0] as unknown[];
    expect(call[2]).toBe(true);
    expect(call[3]).toBe('Fix the login redirect');
  });

  it('reads no prompt from a record of another conversation', async () => {
    latestRecordFields = { launch_failed_at: '2026-11-05T12:00:00.000Z', prompt: 'This launch' };
    olderRecords = [{ id: 'record-other', agent_session_id: 'agent-other', prompt: 'Another conversation' }];

    await resumeTaskSession(fakeContext(), TASK_ID, { projectId: PROJECT_ID });

    expect(resumedWith()).toBe('This launch');
  });

  it('replays the prompt of a launch that never ran, with no template over it', async () => {
    // The column message and held messages that rode the launch are in this
    // string. A template in the slot would run the task prompt in their place.
    latestRecordFields = { launch_failed_at: '2026-11-05T12:00:00.000Z', prompt: '/code-review' };

    await resumeTaskSession(fakeContext(), TASK_ID, { projectId: PROJECT_ID, startPath: 'retry' });

    const call = engine.resumeSuspendedSession.mock.calls[0] as unknown[];
    expect(call[2]).toBe(true);
    expect(call[3]).toBe('/code-review');
  });

  it('carries startPath to the engine overrides: the session row is the only guard against retrying a retry', async () => {
    latestRecordFields = { launch_failed_at: '2026-11-05T12:00:00.000Z', prompt: '/code-review' };

    await resumeTaskSession(fakeContext(), TASK_ID, { projectId: PROJECT_ID, startPath: 'retry' });

    const call = engine.resumeSuspendedSession.mock.calls[0] as unknown[];
    expect(call[7]).toEqual(expect.objectContaining({ startPath: 'retry' }));
  });

  it('adds what was held since to the prompt it replays', async () => {
    latestRecordFields = { launch_failed_at: '2026-11-05T12:00:00.000Z', prompt: 'Fix the login redirect' };
    mockClaimHeldMessages.mockReturnValue(fakeHeldClaim());

    await resumeTaskSession(fakeContext(), TASK_ID, { projectId: PROJECT_ID });

    expect(resumedWith()).toBe(`Fix the login redirect\n\n${HELD_TEXT}`);
  });

  it('replays the prompt of a failed record that never got an agent session id', async () => {
    // The lineage is keyed by the record's own id when it has no agent session id,
    // so an older record that never got one either is not part of it.
    latestRecordFields = { launch_failed_at: '2026-11-05T12:00:00.000Z', prompt: 'X', agent_session_id: null };
    olderRecords = [{ id: 'record-unrelated', agent_session_id: null, prompt: 'Another launch' }];

    await resumeTaskSession(fakeContext(), TASK_ID, { projectId: PROJECT_ID, startPath: 'retry' });

    expect(resumedWith()).toBe('X');
  });

  it('opens with the held text once when the prompt the lineage owes already holds it', async () => {
    const owedPrompt = `Fix the login redirect\n\n${HELD_TEXT}`;
    latestRecordFields = { launch_failed_at: '2026-11-05T12:00:00.000Z', prompt: owedPrompt };
    const claim = fakeHeldClaim();
    mockClaimHeldMessages.mockReturnValue(claim);

    await resumeTaskSession(fakeContext(), TASK_ID, { projectId: PROJECT_ID });

    expect(resumedWith()).toBe(owedPrompt);
    expect(mockDeliverOpeningRemainder).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      held: claim,
      heldInPrompt: true,
    }));
  });

  it('lets a command the person chose win over the prompt it would replay', async () => {
    latestRecordFields = { launch_failed_at: '2026-11-05T12:00:00.000Z', prompt: 'Fix the login redirect' };

    await resumeTaskSession(fakeContext(), TASK_ID, { projectId: PROJECT_ID, resumePrompt: '/plan' });

    expect(resumedWith()).toBe('/plan');
  });

  it('resumes as before when the launch did not fail', async () => {
    latestRecordFields = { prompt: 'Fix the login redirect' };

    await resumeTaskSession(fakeContext(), TASK_ID, { projectId: PROJECT_ID });

    const call = engine.resumeSuspendedSession.mock.calls[0] as unknown[];
    expect(call[2]).toBeUndefined();
    expect(call[3]).toBeUndefined();
  });

  describe('a queued resume the app ended before its command ran (prompt_owed_swimlane_id)', () => {
    // The column's message rode that queued command and exists nowhere else.
    // Without these, a quit, crash or Pause there resumes the conversation
    // with no `/merge-pull-request`, and the user's column does nothing.
    const COLUMN_MESSAGE = '/merge-pull-request';

    it('opens the Resume on the owed message with no template, while the task is still in the owing column', async () => {
      latestRecordFields = { prompt: COLUMN_MESSAGE, prompt_owed_swimlane_id: LANE.id };

      await resumeTaskSession(fakeContext(), TASK_ID, { projectId: PROJECT_ID });

      const call = engine.resumeSuspendedSession.mock.calls[0] as unknown[];
      expect(call[2]).toBe(true);
      expect(call[3]).toBe(COLUMN_MESSAGE);
    });

    it('owes nothing once the task has moved to another column: the mark names a different lane', async () => {
      latestRecordFields = { prompt: COLUMN_MESSAGE, prompt_owed_swimlane_id: 'lane-elsewhere' };

      await resumeTaskSession(fakeContext(), TASK_ID, { projectId: PROJECT_ID });

      const call = engine.resumeSuspendedSession.mock.calls[0] as unknown[];
      expect(call[2]).toBeUndefined();
      expect(call[3]).toBeUndefined();
    });

    it('declines an open-the-task resume without starting the engine, so the Resume button keeps the message', async () => {
      latestRecordFields = { prompt: COLUMN_MESSAGE, prompt_owed_swimlane_id: LANE.id };
      const onDeclined = vi.fn();

      const result = await resumeTaskSession(fakeContext(), TASK_ID, {
        projectId: PROJECT_ID,
        plainResume: { stillEligible: () => true, onDeclined },
      });

      expect(result).toBeNull();
      expect(onDeclined).toHaveBeenCalledTimes(1);
      expect(engine.resumeSuspendedSession).not.toHaveBeenCalled();
    });

    it('lets a command the person chose from the Commands menu win over the owed message', async () => {
      latestRecordFields = { prompt: COLUMN_MESSAGE, prompt_owed_swimlane_id: LANE.id };

      await resumeTaskSession(fakeContext(), TASK_ID, { projectId: PROJECT_ID, resumePrompt: '/plan' });

      expect(resumedWith()).toBe('/plan');
    });

    it('does not decline an open-the-task resume whose owed mark names another column', async () => {
      latestRecordFields = { prompt: COLUMN_MESSAGE, prompt_owed_swimlane_id: 'lane-elsewhere' };
      const onDeclined = vi.fn();

      await resumeTaskSession(fakeContext(), TASK_ID, {
        projectId: PROJECT_ID,
        plainResume: { stillEligible: () => true, onDeclined },
      });

      expect(onDeclined).not.toHaveBeenCalled();
      expect(engine.resumeSuspendedSession).toHaveBeenCalledTimes(1);
    });
  });

  describe('a queued start that had yet to type its column command (owed_messages)', () => {
    // The command is in no prompt, so a Resume that replays the record's
    // prompt alone leaves the column's work undone.
    const OWED = [{ message: '/merge-pull-request', mode: 'immediate', runId: 'run-1' }];
    const owedIn = (swimlaneId: string) => JSON.stringify({ swimlaneId, messages: OWED });

    /** The messages sent at the resumed session, or null when none were. */
    function sentOwed(): unknown {
      const sent = mockDeliverOwedMessages.mock.calls.map((call) => (call[2] as { messages: unknown[] }).messages).filter((messages) => messages.length > 0);
      return sent.length > 0 ? sent : null;
    }

    it('sends it after the opening, and keeps it on the new record in case that one queues too', async () => {
      latestRecordFields = { owed_messages: owedIn(LANE.id) };

      await resumeTaskSession(fakeContext(), TASK_ID, { projectId: PROJECT_ID });

      expect(sentOwed()).toEqual([OWED]);
      expect(mockDeliverOwedMessages).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({
        projectId: PROJECT_ID, taskId: TASK_ID, sessionId: 'sess-resumed',
      }));
      expect(mockOweMessagesWhileQueued).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
        sessionId: 'sess-resumed', swimlaneId: LANE.id, messages: OWED,
      });
      expect(mockOweMessagesWhileQueued.mock.invocationCallOrder[0]).toBeLessThan(mockDeliverOpeningRemainder.mock.invocationCallOrder[0]);
      expect(mockDeliverOpeningRemainder.mock.invocationCallOrder[0]).toBeLessThan(mockDeliverOwedMessages.mock.invocationCallOrder[0]);
    });

    it('waits for an opening that has to be typed: scheduled together, it would replace it', async () => {
      latestRecordFields = { owed_messages: owedIn(LANE.id) };
      outcome = { startOver: null, recapOnly: false, unsentPrompt: 'Merge the green PR' };

      await resumeTaskSession(fakeContext(), TASK_ID, { projectId: PROJECT_ID });

      expect(sentOwed()).toBeNull();
      const { onReport } = mockDeliverOpeningRemainder.mock.calls[0][1] as { onReport: (report: { outcome: string }) => void };
      onReport({ outcome: 'unconfirmed' });
      expect(sentOwed()).toEqual([OWED]);
    });

    it('is dropped with an opening the task moved on from', async () => {
      latestRecordFields = { owed_messages: owedIn(LANE.id) };
      outcome = { startOver: null, recapOnly: false, unsentPrompt: 'Merge the green PR' };

      await resumeTaskSession(fakeContext(), TASK_ID, { projectId: PROJECT_ID });
      const { onReport } = mockDeliverOpeningRemainder.mock.calls[0][1] as { onReport: (report: { outcome: string }) => void };
      onReport({ outcome: 'cancelled' });

      expect(sentOwed()).toBeNull();
    });

    it.each([
      ['the task is in another column', { owed_messages: owedIn('lane-elsewhere') }, {}],
      ['the person chose a command for this Resume', { owed_messages: owedIn(LANE.id) }, { resumePrompt: '/plan' }],
    ])('is not sent when %s', async (_name, fields, options) => {
      latestRecordFields = fields;

      await resumeTaskSession(fakeContext(), TASK_ID, { projectId: PROJECT_ID, ...options });

      expect(engine.resumeSuspendedSession).toHaveBeenCalledTimes(1);
      expect(sentOwed()).toBeNull();
    });

    it('is withheld from an expired conversation\'s recap', async () => {
      latestRecordFields = { owed_messages: owedIn(LANE.id) };
      outcome = { startOver: 'expired', recapOnly: true, unsentPrompt: null };

      await resumeTaskSession(fakeContext(), TASK_ID, { projectId: PROJECT_ID });

      expect(mockDeliverOwedMessages).not.toHaveBeenCalled();
    });

    it('declines an open-the-task resume, so the Resume button keeps it', async () => {
      latestRecordFields = { owed_messages: owedIn(LANE.id) };
      const onDeclined = vi.fn();

      const result = await resumeTaskSession(fakeContext(), TASK_ID, {
        projectId: PROJECT_ID,
        plainResume: { stillEligible: () => true, onDeclined },
      });

      expect(result).toBeNull();
      expect(onDeclined).toHaveBeenCalledTimes(1);
      expect(engine.resumeSuspendedSession).not.toHaveBeenCalled();
    });
  });

  it('types a Commands-menu command the resume could not carry on its command line', async () => {
    // Red before the fix: the outcome was not read, so the command was lost.
    outcome = { startOver: null, recapOnly: false, unsentPrompt: '/code-review' };

    await resumeTaskSession(fakeContext(), TASK_ID, { projectId: PROJECT_ID, resumePrompt: '/code-review' });

    expect(resumedWith()).toBe('/code-review');
    expect(mockDeliverOpeningRemainder).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      taskId: TASK_ID,
      sessionId: 'sess-resumed',
      unsentPrompt: '/code-review',
      held: null,
    }));
  });

  it('opens a plain Resume with the held messages as its whole opening message', async () => {
    const claim = fakeHeldClaim();
    mockClaimHeldMessages.mockReturnValue(claim);

    await resumeTaskSession(fakeContext(), TASK_ID, { projectId: PROJECT_ID });

    expect(resumedWith()).toBe(HELD_TEXT);
    expect(mockDeliverOpeningRemainder).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      held: claim,
      heldInPrompt: true,
      heldAfterTurn: false,
      unsentPrompt: null,
    }));
  });

  it('puts held messages after a carried prompt, and after a slash command\'s turn', async () => {
    const claim = fakeHeldClaim();
    mockClaimHeldMessages.mockReturnValue(claim);

    await resumeTaskSession(fakeContext(), TASK_ID, { projectId: PROJECT_ID, resumePrompt: '/code-review' });

    expect(resumedWith()).toBe('/code-review');
    expect(mockDeliverOpeningRemainder).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      held: claim,
      heldInPrompt: false,
      heldAfterTurn: true,
    }));
  });

  it('keeps them held when the resume opened on an expired conversation\'s recap', async () => {
    const claim = fakeHeldClaim();
    mockClaimHeldMessages.mockReturnValue(claim);
    outcome = { startOver: 'expired', recapOnly: true, unsentPrompt: null };

    await resumeTaskSession(fakeContext(), TASK_ID, { projectId: PROJECT_ID });

    expect(mockDeliverOpeningRemainder).not.toHaveBeenCalled();
    expect(claim.release).toHaveBeenCalledWith();
  });

  describe('an expired conversation resumed on a CLI that takes no starting prompt', () => {
    // The recap is that start's whole opening and rides typedOpening. A guard
    // once skipped delivery on recapOnly, so the resumed session sat idle with
    // nothing typed.
    const RECAP = 'Your previous conversation was deleted. Summarize where the work stands.';

    it('types the recap alone, with the held messages kept out of it and released', async () => {
      const claim = fakeHeldClaim();
      mockClaimHeldMessages.mockReturnValue(claim);
      outcome = { startOver: 'expired', recapOnly: true, unsentPrompt: null, typedOpening: RECAP };

      await resumeTaskSession(fakeContext(), TASK_ID, { projectId: PROJECT_ID });

      expect(mockDeliverOpeningRemainder).toHaveBeenCalledTimes(1);
      expect(mockDeliverOpeningRemainder).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        taskId: TASK_ID,
        sessionId: 'sess-resumed',
        unsentPrompt: RECAP,
        held: null,
        heldInPrompt: false,
        heldAfterTurn: false,
      }));
      expect(claim.release).toHaveBeenCalledWith();
    });

    it('stops treating the session as a recap turn when the recap failed or was cancelled', async () => {
      outcome = { startOver: 'expired', recapOnly: true, unsentPrompt: null, typedOpening: RECAP };
      await resumeTaskSession(fakeContext(), TASK_ID, { projectId: PROJECT_ID });
      const delivery = mockDeliverOpeningRemainder.mock.calls[0][1] as { onReport: (report: { outcome: string }) => void };

      delivery.onReport({ outcome: 'confirmed' });
      delivery.onReport({ outcome: 'unconfirmed' });
      expect(mockForgetRecapSession).not.toHaveBeenCalled();

      delivery.onReport({ outcome: 'failed' });
      expect(mockForgetRecapSession).toHaveBeenLastCalledWith('sess-resumed', true);
      delivery.onReport({ outcome: 'cancelled' });
      expect(mockForgetRecapSession).toHaveBeenCalledTimes(2);
      expect(mockForgetRecapSession).toHaveBeenLastCalledWith('sess-resumed', true);
    });

    it('types nothing when the recap-only start has no typed opening (the recap rode the command line)', async () => {
      outcome = { startOver: 'expired', recapOnly: true, unsentPrompt: null, typedOpening: null };

      await resumeTaskSession(fakeContext(), TASK_ID, { projectId: PROJECT_ID });

      expect(mockDeliverOpeningRemainder).not.toHaveBeenCalled();
    });
  });

  it('hands the resume\'s typed opening ahead of its unsent prompt to the delivery', async () => {
    // A non-recap start can return both: the opening comes first (textLeftToType).
    outcome = { startOver: null, recapOnly: false, unsentPrompt: '/code-review', typedOpening: 'Fix the bug' };

    await resumeTaskSession(fakeContext(), TASK_ID, { projectId: PROJECT_ID, resumePrompt: '/code-review' });

    expect(mockDeliverOpeningRemainder).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      unsentPrompt: 'Fix the bug\n\n/code-review',
    }));
  });

  it('keeps them held when the resume fails', async () => {
    const claim = fakeHeldClaim();
    mockClaimHeldMessages.mockReturnValue(claim);
    engine.resumeSuspendedSession.mockRejectedValueOnce(new Error('pty host down'));

    await expect(resumeTaskSession(fakeContext(), TASK_ID, { projectId: PROJECT_ID })).rejects.toThrow('pty host down');

    expect(claim.release).toHaveBeenCalled();
    expect(mockDeliverOpeningRemainder).not.toHaveBeenCalled();
  });
});
