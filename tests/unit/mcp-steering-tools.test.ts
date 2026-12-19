import { describe, it, expect, vi, beforeEach } from 'vitest';
import { RefusalError } from '../../src/shared/error-reporting/refusal';
import {
  DESIGN_SEND_REFUSALS,
  SEND_FOR_EVALUATION_PARAMETER,
  sendAgentParameter,
  sendDescriptionLead,
  sendTaskIdParameter,
  type DesignRole,
} from '../../src/main/artifacts/design-roles';
import { fakeDesignAgent } from './helpers/design-agent-gateway';

/**
 * Stubbed so the tool's resolution and attribution logic can be exercised
 * without standing up a per-project SQLite file and its migrations. Keyed by
 * the fake project DB handle, so a lookup against the WRONG project's database
 * returns nothing - which is exactly the cross-project attribution bug this
 * file exists to pin.
 */
const tasksByProjectDb = new Map<string, Map<string, { id: string; display_id: number; title: string; session_id: string | null }>>();

vi.mock('../../src/main/db/repositories/task-repository', () => ({
  TaskRepository: class {
    private readonly rows: Map<string, { id: string; display_id: number; title: string; session_id: string | null }>;
    constructor(database: unknown) {
      this.rows = tasksByProjectDb.get(String(database)) ?? new Map();
    }
    getById(taskId: string) {
      return this.rows.get(taskId);
    }
    getByDisplayId(displayId: number) {
      return [...this.rows.values()].find((row) => row.display_id === displayId);
    }
  },
}));

/** Rows the tool wrote, tagged with which project DB handle received them. */
const insertedSentMessages: Array<{ db: string; row: Record<string, unknown> }> = [];

/** Rows the tool wrote for a message to a task's Design agent, which has no session row to key on. */
const insertedDesignMessages: Array<{ db: string; row: Record<string, unknown> }> = [];

/** Rows the mocked repository returns from its list methods. */
let storedSentMessages: Array<Record<string, unknown>> = [];

vi.mock('../../src/main/db/repositories/sent-session-message-repository', () => ({
  SentSessionMessageRepository: class {
    constructor(private readonly database: unknown) {}
    insert(row: Record<string, unknown>) {
      insertedSentMessages.push({ db: String(this.database), row });
      return { id: 'sent-1', created_at: '2026-07-25T00:00:00.000Z', ...row };
    }
    insertForDesignAgent(row: Record<string, unknown>) {
      insertedDesignMessages.push({ db: String(this.database), row });
      return { id: 'sent-design-1', created_at: '2026-07-25T00:00:00.000Z', ...row };
    }
    listForSession(sessionId: string) {
      return storedSentMessages.filter((row) => row.session_id === sessionId);
    }
    listForTask() {
      return storedSentMessages;
    }
  },
}));

/** Session records by id, as `SessionRepository.findByAnyId` reads them: a paused or exited session's task. */
const sessionRecordsById = new Map<string, { id: string; task_id: string }>();

vi.mock('../../src/main/db/repositories/session-repository', () => ({
  SessionRepository: class {
    findByAnyId(sessionId: string) {
      return sessionRecordsById.get(sessionId);
    }
  },
}));

const { registerSteeringTools, heldMessageReply, resumeTaskReply } = await import('../../src/main/agent/mcp-http/steering-tools');
type ToolHandler = (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
interface ToolConfig {
  description?: string;
  annotations?: unknown;
  inputSchema?: { shape: Record<string, { description?: string }> };
}

function makeProject(dbHandle: string, rows: Array<{ id: string; display_id: number; title: string; session_id?: string | null }>) {
  tasksByProjectDb.set(
    dbHandle,
    new Map(rows.map((row) => [row.id, { session_id: null, ...row }])),
  );
  return { getProjectDb: () => dbHandle, getProjectPath: () => '/mock/project' };
}

/**
 * Captures every handler `registerTool` is called with, keyed by tool name,
 * plus each one's declared annotations. `handler` / `annotations` refer to the
 * send tool so existing callers read unchanged.
 */
function captureTool(dependencies: Parameters<typeof registerSteeringTools>[2], resolver: Parameters<typeof registerSteeringTools>[1]) {
  const handlers = new Map<string, ToolHandler>();
  const annotationsByName = new Map<string, unknown>();
  const configsByName = new Map<string, ToolConfig>();
  const server = {
    registerTool: (name: string, config: ToolConfig, toolHandler: ToolHandler) => {
      handlers.set(name, toolHandler);
      annotationsByName.set(name, config.annotations);
      configsByName.set(name, config);
    },
  };
  registerSteeringTools(server as unknown as Parameters<typeof registerSteeringTools>[0], resolver, dependencies);
  const sendHandler = handlers.get('kangentic_send_session_message');
  if (!sendHandler) throw new Error('registerSteeringTools did not register the send tool');
  return {
    handler: sendHandler,
    annotations: annotationsByName.get('kangentic_send_session_message'),
    /** What an agent reads of the send tool: its description, and each parameter's. */
    sendConfig: configsByName.get('kangentic_send_session_message'),
    handlers,
    annotationsByName,
  };
}

beforeEach(() => {
  tasksByProjectDb.clear();
  sessionRecordsById.clear();
  insertedSentMessages.length = 0;
  insertedDesignMessages.length = 0;
  storedSentMessages = [];
});

describe('kangentic_send_session_message registration', () => {
  const targetProject = () => makeProject('target-db', [{ id: 'task-uuid-target', display_id: 42, title: 'Fix the switch' }]);

  function makeResolver(overrides: Record<string, ReturnType<typeof makeProject>> = {}) {
    const resolveProject = vi.fn((selector: string | null | undefined) => {
      if (selector && overrides[selector]) {
        return { context: overrides[selector], projectId: selector, projectName: selector, isDefault: false };
      }
      if (selector) return { error: `No project "${selector}"` };
      return { context: targetProject(), projectId: 'target-project', projectName: 'target', isDefault: true };
    });
    return { resolver: { resolveProject } as unknown as Parameters<typeof registerSteeringTools>[1], resolveProject };
  }

  /**
   * Sessions the registry places in the resolved (target) project. Needed
   * because the tool asks `getSessionProjectId` two different questions - which
   * project the CALLER belongs to, for provenance, and which project the TARGET
   * belongs to, for the cross-project guard. A single-constant stub answers the
   * second one wrongly and would refuse every send in this file.
   */
  const TARGET_PROJECT_SESSIONS = new Set(['target-session', 'explicit']);

  function makeSessions(overrides: Partial<{
    live: string | undefined;
    taskId: string | undefined;
    projectId: string | undefined;
    /** Which sessions have a PTY to deliver into. Every one, unless a test says otherwise. */
    writable: (sessionId: string) => boolean;
  }> = {}) {
    return {
      findLiveSessionByTaskId: vi.fn(() => ('live' in overrides ? (overrides.live ? { id: overrides.live } : undefined) : { id: 'target-session' })),
      getSessionTaskId: vi.fn(() => ('taskId' in overrides ? overrides.taskId : 'task-uuid-caller')),
      getSessionProjectId: vi.fn((sessionId: string) => (
        TARGET_PROJECT_SESSIONS.has(sessionId)
          ? 'target-project'
          : ('projectId' in overrides ? overrides.projectId : 'caller-project')
      )),
      isWritable: vi.fn(overrides.writable ?? (() => true)),
    };
  }

  /** A coordinator whose hold window has room unless a test says otherwise. */
  function makeCoordinator(send: ReturnType<typeof vi.fn> = vi.fn(), holdSlotFree = true) {
    return { send, reserveHoldSlot: vi.fn(() => holdSlotFree), dispose: vi.fn(), _stateSizesForTesting: vi.fn() };
  }

  /**
   * The hold function main binds: every message held, for display id 42. It
   * runs the caller's `admit` as `holdTaskMessage` does, after its own checks:
   * a refusal outcome given here returns before `admit`, as main's Done refusal does.
   */
  function makeHolder(outcome: { status: 'held'; displayId: number; rowId: string } | { status: 'refused'; error: string } = { status: 'held', displayId: 42, rowId: 'held-1' }) {
    return vi.fn((input: { admit?: () => string | null }) => {
      if (outcome.status === 'refused') return outcome;
      const admitRefusal = input.admit?.() ?? null;
      return admitRefusal === null ? outcome : { status: 'refused' as const, error: admitRefusal };
    });
  }

  it('declares mutating annotations so plan mode cannot auto-approve a live PTY write', () => {
    const { resolver } = makeResolver();
    const { annotations } = captureTool(
      { coordinator: { send: vi.fn(), dispose: vi.fn(), _stateSizesForTesting: vi.fn() }, sessions: makeSessions() },
      resolver,
    );
    expect(annotations).toMatchObject({ readOnlyHint: false, idempotentHint: false });
  });

  it('resolves a taskId to the registry live session, not the drift-prone task.session_id', async () => {
    const { resolver } = makeResolver();
    const send = vi.fn(() => Promise.resolve({ status: 'delivered', sessionId: 'target-session', targetActivity: 'idle', hopDepth: 1 }));
    const { handler } = captureTool(
      { coordinator: { send, dispose: vi.fn(), _stateSizesForTesting: vi.fn() }, sessions: makeSessions() },
      resolver,
    );

    const result = await handler({ taskId: '42', message: 'rebase onto main' });

    expect(result.isError).toBeUndefined();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ targetSessionId: 'target-session', message: 'rebase onto main', deliverWhen: 'now' }));
  });

  it('records provenance into the TARGET project database, resolving caller ids server-side', async () => {
    const { resolver } = makeResolver();
    const send = vi.fn(() => Promise.resolve({ status: 'delivered', sessionId: 'target-session', targetActivity: 'idle', hopDepth: 1 }));
    const { handler } = captureTool(
      { coordinator: { send, dispose: vi.fn(), _stateSizesForTesting: vi.fn() }, sessions: makeSessions(), callerSessionId: 'caller-session' },
      resolver,
    );

    await handler({ taskId: '42', message: 'take this over' });

    // The recorder is handed to the coordinator rather than invoked inline, so
    // a deferred send writes its row when the text lands, not when it queued.
    const request = send.mock.calls[0][0] as { recordSentMessage: (delivery: unknown) => void };
    expect(typeof request.recordSentMessage).toBe('function');

    request.recordSentMessage({
      targetSessionId: 'target-session',
      callerSessionId: 'caller-session',
      message: 'take this over',
      status: 'delivered',
    });

    expect(insertedSentMessages).toEqual([
      {
        db: 'target-db',
        row: {
          session_id: 'target-session',
          caller_session_id: 'caller-session',
          caller_task_id: 'task-uuid-caller',
          caller_project_id: 'caller-project',
          message: 'take this over',
          status: 'delivered',
          error: null,
        },
      },
    ]);
  });

  it('records a caller-less human send with null caller ids rather than inventing them', async () => {
    const { resolver } = makeResolver();
    const send = vi.fn(() => Promise.resolve({ status: 'delivered', sessionId: 'target-session', targetActivity: 'idle', hopDepth: 1 }));
    const { handler } = captureTool(
      { coordinator: { send, dispose: vi.fn(), _stateSizesForTesting: vi.fn() }, sessions: makeSessions() },
      resolver,
    );

    await handler({ taskId: '42', message: 'hello' });

    const request = send.mock.calls[0][0] as { recordSentMessage: (delivery: unknown) => void };
    request.recordSentMessage({ targetSessionId: 'target-session', message: 'hello', status: 'delivered' });

    expect(insertedSentMessages[0].row).toMatchObject({
      caller_session_id: null,
      caller_task_id: null,
      caller_project_id: null,
    });
  });

  it('records a task-less transient caller without failing the send', async () => {
    const { resolver } = makeResolver();
    const send = vi.fn(() => Promise.resolve({ status: 'delivered', sessionId: 'target-session', targetActivity: 'idle', hopDepth: 1 }));
    const { handler } = captureTool(
      {
        coordinator: { send, dispose: vi.fn(), _stateSizesForTesting: vi.fn() },
        sessions: makeSessions({ taskId: undefined }),
        callerSessionId: 'command-terminal-session',
      },
      resolver,
    );

    const result = await handler({ taskId: '42', message: 'hello' });
    expect(result.isError).toBeUndefined();

    const request = send.mock.calls[0][0] as { recordSentMessage: (delivery: unknown) => void };
    request.recordSentMessage({
      targetSessionId: 'target-session',
      callerSessionId: 'command-terminal-session',
      message: 'hello',
      status: 'delivered',
    });

    expect(insertedSentMessages[0].row).toMatchObject({
      caller_session_id: 'command-terminal-session',
      caller_task_id: null,
    });
  });

  // Red-green: drop resolveCallerTaskId in makeSentMessageRecorder (read
  // getSessionTaskId directly) and caller_task_id becomes the synthetic id.
  it('records a Command Terminal caller with a null task id, never its synthetic one', async () => {
    const { resolver } = makeResolver();
    const send = vi.fn(() => Promise.resolve({ status: 'delivered', sessionId: 'target-session', targetActivity: 'idle', hopDepth: 1 }));
    const sessions = { ...makeSessions({ taskId: 'synthetic-terminal-tag' }), getCommandTerminalSlot: vi.fn(() => 'slot-1') };
    const { handler } = captureTool(
      { coordinator: { send, dispose: vi.fn(), _stateSizesForTesting: vi.fn() }, sessions, callerSessionId: 'terminal-session' },
      resolver,
    );

    await handler({ taskId: '42', message: 'hello' });

    const request = send.mock.calls[0][0] as { recordSentMessage: (delivery: unknown) => void };
    request.recordSentMessage({
      targetSessionId: 'target-session',
      callerSessionId: 'terminal-session',
      message: 'hello',
      status: 'delivered',
    });

    expect(insertedSentMessages[0].row).toMatchObject({
      caller_session_id: 'terminal-session',
      caller_task_id: null,
    });
  });

  // Red-green: read getSessionTaskId directly for the self-send check and this
  // is refused as a self-send.
  it('does not refuse a Command Terminal as a self-send when its synthetic task id equals the target', async () => {
    const { resolver } = makeResolver();
    const holdTaskMessage = makeHolder();
    const sessions = { ...makeSessions({ live: undefined, taskId: 'task-uuid-target' }), getCommandTerminalSlot: vi.fn(() => 'slot-1') };
    const { handler } = captureTool(
      { coordinator: makeCoordinator(), sessions, holdTaskMessage, callerSessionId: 'terminal-session' },
      resolver,
    );

    const result = await handler({ taskId: '42', message: 'hello' });

    expect(result.isError).toBeUndefined();
    expect(holdTaskMessage).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'task-uuid-target', callerTaskId: null }));
  });

  it('holds the message for a task with no running agent, with the reply the docs quote', async () => {
    const { resolver } = makeResolver();
    const send = vi.fn();
    const holdTaskMessage = makeHolder();
    const { handler } = captureTool(
      { coordinator: makeCoordinator(send), sessions: makeSessions({ live: undefined }), holdTaskMessage, callerSessionId: 'caller-session' },
      resolver,
    );

    const result = await handler({ taskId: '42', message: 'Lower the cap to 3 and rethrow the last error.' });

    // Red before held messages: refused with "has no session to send to".
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toBe(heldMessageReply(42));
    expect(result.content[0].text).toBe(
      'Held for task #42: no agent is running on it. It goes out when an agent starts or resumes there, and is cleared if the task moves to Done, To Do or Backlog, or is archived or deleted. '
        + 'Opening the task resumes a paused agent without sending it. If the owner wants it delivered now, call kangentic_resume_task for task #42: it resumes the paused agent with this message in its opening message.',
    );
    expect(holdTaskMessage).toHaveBeenCalledWith({
      projectId: 'target-project',
      taskId: 'task-uuid-target',
      message: 'Lower the cap to 3 and rethrow the last error.',
      callerSessionId: 'caller-session',
      callerTaskId: 'task-uuid-caller',
      callerProjectId: 'caller-project',
      admit: expect.any(Function),
    });
    expect(send).not.toHaveBeenCalled();
  });

  it('holds the message when the task\'s live session is still queued, with no PTY yet', async () => {
    const { resolver } = makeResolver();
    const send = vi.fn();
    const holdTaskMessage = makeHolder();
    const { handler } = captureTool(
      {
        coordinator: makeCoordinator(send),
        sessions: makeSessions({ live: 'queued-session', writable: (sessionId) => sessionId !== 'queued-session' }),
        holdTaskMessage,
      },
      resolver,
    );

    const result = await handler({ taskId: '42', message: 'hello' });

    expect(result.content[0].text).toBe(heldMessageReply(42));
    expect(send).not.toHaveBeenCalled();
  });

  it('surfaces a hold the task refuses (a task in Done) as an error', async () => {
    const { resolver } = makeResolver();
    const holdTaskMessage = makeHolder({ status: 'refused', error: 'Task #42 is in Done, where no agent runs, so nothing is held for it. Move it out of Done first.' });
    const { handler } = captureTool(
      { coordinator: makeCoordinator(), sessions: makeSessions({ live: undefined }), holdTaskMessage },
      resolver,
    );

    const result = await handler({ taskId: '42', message: 'hello' });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/is in Done/);
  });

  it('refuses to hold a message for the caller\'s own task', async () => {
    const { resolver } = makeResolver();
    const holdTaskMessage = makeHolder();
    const { handler } = captureTool(
      {
        coordinator: makeCoordinator(),
        sessions: makeSessions({ live: undefined, taskId: 'task-uuid-target' }),
        holdTaskMessage,
        callerSessionId: 'caller-session',
      },
      resolver,
    );

    const result = await handler({ taskId: '42', message: 'hello' });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/its own task/);
    expect(holdTaskMessage).not.toHaveBeenCalled();
  });

  it('refuses a hold past the task\'s window, so a loop cannot fill the log', async () => {
    const { resolver } = makeResolver();
    const holdTaskMessage = makeHolder();
    const coordinator = makeCoordinator(vi.fn(), false);
    const { handler } = captureTool(
      { coordinator, sessions: makeSessions({ live: undefined }), holdTaskMessage },
      resolver,
    );

    const result = await handler({ taskId: '42', message: 'hello' });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/Rate limit/);
    expect(coordinator.reserveHoldSlot).toHaveBeenCalledWith('task-uuid-target');
  });

  it('spends no slot of the task\'s window on a hold the task refuses', async () => {
    const { resolver } = makeResolver();
    const holdTaskMessage = makeHolder({ status: 'refused', error: 'Task #42 is in Done, where no agent runs, so nothing is held for it. Move it out of Done first.' });
    const coordinator = makeCoordinator();
    const { handler } = captureTool(
      { coordinator, sessions: makeSessions({ live: undefined }), holdTaskMessage },
      resolver,
    );

    const result = await handler({ taskId: '42', message: 'hello' });

    expect(result.content[0].text).toMatch(/is in Done/);
    expect(coordinator.reserveHoldSlot).not.toHaveBeenCalled();
  });

  it('holds for the task a paused session belonged to, given that session id alone', async () => {
    const { resolver } = makeResolver();
    sessionRecordsById.set('paused-session', { id: 'paused-session', task_id: 'task-uuid-target' });
    const holdTaskMessage = makeHolder();
    const { handler } = captureTool(
      {
        coordinator: makeCoordinator(),
        // Gone from the registry, so its task comes from the record.
        sessions: makeSessions({ live: undefined, taskId: undefined, writable: () => false }),
        holdTaskMessage,
      },
      resolver,
    );

    const result = await handler({ sessionId: 'paused-session', message: 'hello' });

    expect(result.content[0].text).toBe(heldMessageReply(42));
    expect(holdTaskMessage).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'task-uuid-target' }));
  });

  it('refuses a dead session id no task here owns, with nothing to hold for', async () => {
    const { resolver } = makeResolver();
    const holdTaskMessage = makeHolder();
    const { handler } = captureTool(
      { coordinator: makeCoordinator(), sessions: makeSessions({ taskId: undefined, writable: () => false }), holdTaskMessage },
      resolver,
    );

    const result = await handler({ sessionId: 'never-existed', message: 'hello' });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/nothing to hold the message for/);
    expect(holdTaskMessage).not.toHaveBeenCalled();
  });

  it('rejects an unknown task id', async () => {
    const { resolver } = makeResolver();
    const send = vi.fn();
    const { handler } = captureTool(
      { coordinator: { send, dispose: vi.fn(), _stateSizesForTesting: vi.fn() }, sessions: makeSessions() },
      resolver,
    );

    const result = await handler({ taskId: '9999', message: 'hello' });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/No task found/);
    expect(send).not.toHaveBeenCalled();
  });

  it('requires a taskId or a sessionId', async () => {
    const { resolver } = makeResolver();
    const send = vi.fn();
    const { handler } = captureTool(
      { coordinator: makeCoordinator(send), sessions: makeSessions(), holdTaskMessage: makeHolder() },
      resolver,
    );

    const neither = await handler({ message: 'hello' });
    expect(neither.isError).toBe(true);
    expect(neither.content[0].text).toMatch(/Provide taskId/);
    expect(send).not.toHaveBeenCalled();
  });

  it('takes a taskId with that task\'s own sessionId, and sends to it', async () => {
    const { resolver } = makeResolver();
    const send = vi.fn(() => Promise.resolve({ status: 'delivered', sessionId: 'target-session', targetActivity: 'idle', hopDepth: 1 }));
    const { handler } = captureTool(
      { coordinator: makeCoordinator(send), sessions: makeSessions({ taskId: 'task-uuid-target' }), holdTaskMessage: makeHolder() },
      resolver,
    );

    const result = await handler({ taskId: '42', sessionId: 'target-session', message: 'hello' });

    expect(result.isError).toBeUndefined();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ targetSessionId: 'target-session' }));
  });

  it('holds for a task, given that task\'s own paused session id the registry still names', async () => {
    // Paused: no PTY to deliver into and the task has no live session. The id
    // is the task's own, so it is neither a stranger's nor an unknown id, and
    // the message waits for the task's next agent instead of being refused.
    const { resolver } = makeResolver();
    const send = vi.fn();
    const holdTaskMessage = makeHolder();
    const coordinator = makeCoordinator(send);
    const { handler } = captureTool(
      {
        coordinator,
        sessions: makeSessions({ live: undefined, taskId: 'task-uuid-target', writable: () => false }),
        holdTaskMessage,
      },
      resolver,
    );

    const result = await handler({ taskId: '42', sessionId: 'paused-session', message: 'hello' });

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toBe(heldMessageReply(42));
    expect(holdTaskMessage).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'task-uuid-target', message: 'hello' }));
    expect(coordinator.reserveHoldSlot).toHaveBeenCalledWith('task-uuid-target');
    expect(send).not.toHaveBeenCalled();
  });

  it('holds for a task, given that task\'s own paused session id only its session record names', async () => {
    // The common paused case: the session has left the live registry, so the
    // owner comes from the sessions table. Not finding it in the registry is
    // not the same as the id naming no session at all.
    const { resolver } = makeResolver();
    sessionRecordsById.set('paused-session', { id: 'paused-session', task_id: 'task-uuid-target' });
    const send = vi.fn();
    const holdTaskMessage = makeHolder();
    const { handler } = captureTool(
      {
        coordinator: makeCoordinator(send),
        sessions: makeSessions({ live: undefined, taskId: undefined, writable: () => false }),
        holdTaskMessage,
      },
      resolver,
    );

    const result = await handler({ taskId: '42', sessionId: 'paused-session', message: 'hello' });

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toBe(heldMessageReply(42));
    expect(holdTaskMessage).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'task-uuid-target' }));
    expect(send).not.toHaveBeenCalled();
  });

  it('refuses a sessionId that no registry and no sessions table here knows, telling the caller to pass taskId alone', async () => {
    // Going on by taskId alone would report success ("Held for task #42") for a
    // session the caller never had, so the mistake would go uncorrected.
    const { resolver } = makeResolver();
    const send = vi.fn();
    const holdTaskMessage = makeHolder();
    const coordinator = makeCoordinator(send);
    const { handler } = captureTool(
      {
        coordinator,
        sessions: makeSessions({ live: undefined, taskId: undefined, writable: () => false }),
        holdTaskMessage,
      },
      resolver,
    );

    const result = await handler({ taskId: '42', sessionId: 'never-existed', message: 'hello' });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/Session never-existed is not a session of task #42/);
    expect(result.content[0].text).toMatch(/Pass taskId alone/);
    expect(holdTaskMessage).not.toHaveBeenCalled();
    expect(coordinator.reserveHoldSlot).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(insertedSentMessages).toEqual([]);
  });

  it('refuses a sessionId that belongs to another task than the taskId, naming its task', async () => {
    const { resolver } = makeResolver({
      both: makeProject('both-db', [
        { id: 'task-uuid-target', display_id: 42, title: 'Fix the switch' },
        { id: 'task-uuid-other', display_id: 7, title: 'Another task' },
      ]),
    });
    const send = vi.fn();
    const holdTaskMessage = makeHolder();
    const { handler } = captureTool(
      { coordinator: makeCoordinator(send), sessions: makeSessions({ taskId: 'task-uuid-other' }), holdTaskMessage },
      resolver,
    );

    const result = await handler({ taskId: '42', sessionId: 'other-session', message: 'hello', project: 'both' });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/belongs to task #7, not task #42/);
    expect(send).not.toHaveBeenCalled();
    expect(holdTaskMessage).not.toHaveBeenCalled();
  });

  it('passes an explicit sessionId straight through without a task lookup', async () => {
    const { resolver } = makeResolver();
    const send = vi.fn(() => Promise.resolve({ status: 'queued', sessionId: 'explicit', targetActivity: 'thinking', hopDepth: 1 }));
    const sessions = makeSessions();
    const { handler } = captureTool(
      { coordinator: { send, dispose: vi.fn(), _stateSizesForTesting: vi.fn() }, sessions },
      resolver,
    );

    const result = await handler({ sessionId: 'explicit', message: 'hello', deliverWhen: 'idle' });

    expect(sessions.findLiveSessionByTaskId).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ targetSessionId: 'explicit', deliverWhen: 'idle' }));
    expect(result.content[0].text).toContain('"status": "queued"');
  });

  it('refuses an explicit sessionId that lives in a different project', async () => {
    // Liveness is checked against the GLOBAL PTY registry, so without this the
    // send would land while its provenance row silently vanished: the recorder
    // writes into the resolved project's database, where no matching sessions
    // row exists, and the repository skips the insert. An unrecorded send is
    // indistinguishable from a human-typed turn.
    const { resolver } = makeResolver();
    const send = vi.fn();
    const { handler } = captureTool(
      { coordinator: { send, dispose: vi.fn(), _stateSizesForTesting: vi.fn() }, sessions: makeSessions() },
      resolver,
    );

    const result = await handler({ sessionId: 'session-in-another-project', message: 'hello' });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/belongs to a different project/);
    expect(send).not.toHaveBeenCalled();
    expect(insertedSentMessages).toEqual([]);
  });

  it('refuses the drift-prone task.session_id fallback when it now belongs to another task, and holds instead', async () => {
    // findLiveSessionByTaskId misses, so the stale column is the only candidate
    // - and the registry says that session is another task's. Liveness is not
    // ownership; delivering would steer a stranger's agent. The task has no
    // agent of its own running, so the message waits for its next one.
    const { resolver } = makeResolver({
      drift: makeProject('drift-db', [
        { id: 'task-uuid-target', display_id: 42, title: 'Fix the switch', session_id: 'someone-elses-session' },
      ]),
    });
    const send = vi.fn();
    const holdTaskMessage = makeHolder();
    const { handler } = captureTool(
      {
        coordinator: makeCoordinator(send),
        // No live session for the task; the stale id maps to a different task.
        sessions: { ...makeSessions({ live: undefined }), getSessionTaskId: vi.fn(() => 'a-completely-different-task') },
        holdTaskMessage,
      },
      resolver,
    );

    const result = await handler({ taskId: '42', message: 'hello', project: 'drift' });

    expect(send).not.toHaveBeenCalled();
    expect(holdTaskMessage).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'drift', taskId: 'task-uuid-target' }));
    // A named project's reply carries withProject's project line first.
    expect(result.content[0].text).toContain(heldMessageReply(42));
  });

  it('accepts the task.session_id fallback when the registry cannot contradict it', async () => {
    // The common case: the session is gone from the registry entirely, so
    // getSessionTaskId returns undefined. Absence of proof is not proof of
    // drift - fall back and let the coordinator's liveness guard decide.
    const { resolver } = makeResolver({
      stale: makeProject('stale-db', [
        { id: 'task-uuid-target', display_id: 42, title: 'Fix the switch', session_id: 'previous-session' },
      ]),
    });
    const send = vi.fn(() => Promise.resolve({ status: 'delivered', sessionId: 'previous-session', targetActivity: 'idle', hopDepth: 1 }));
    const { handler } = captureTool(
      {
        coordinator: { send, dispose: vi.fn(), _stateSizesForTesting: vi.fn() },
        sessions: {
          ...makeSessions({ live: undefined }),
          getSessionTaskId: vi.fn(() => undefined),
          getSessionProjectId: vi.fn(() => undefined),
        },
      },
      resolver,
    );

    const result = await handler({ taskId: '42', message: 'hello', project: 'stale' });

    expect(result.isError).toBeUndefined();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ targetSessionId: 'previous-session' }));
  });

  describe('kangentic_resume_task', () => {
    function captureResumeTool(overrides: {
      resumeTask?: ReturnType<typeof vi.fn>;
      send?: ReturnType<typeof vi.fn>;
      callerSessionId?: string;
      callerTaskId?: string;
      holdSlotFree?: boolean;
      designCaller?: boolean;
      withoutResumeTask?: boolean;
    } = {}) {
      const { resolver } = makeResolver();
      const holdTaskMessage = makeHolder();
      const coordinator = makeCoordinator(overrides.send, overrides.holdSlotFree ?? true);
      const baseSessions = makeSessions({ live: undefined, taskId: overrides.callerTaskId ?? 'task-uuid-caller' });
      const resumeTask = overrides.resumeTask ?? vi.fn(async (input: { holdMessage?: () => unknown }) => {
        input.holdMessage?.();
        return { kind: 'resumed', displayId: 42, held: input.holdMessage !== undefined };
      });
      const { handlers, annotationsByName } = captureTool(
        {
          coordinator,
          sessions: overrides.designCaller
            ? { ...baseSessions, getDesignAgentFor: vi.fn(() => 'task-uuid-target') }
            : baseSessions,
          holdTaskMessage,
          resumeTask: overrides.withoutResumeTask ? undefined : resumeTask,
          callerSessionId: overrides.callerSessionId ?? 'caller-session',
        } as Parameters<typeof registerSteeringTools>[2],
        resolver,
      );
      const resumeHandler = handlers.get('kangentic_resume_task');
      if (!resumeHandler) throw new Error('registerSteeringTools did not register kangentic_resume_task');
      return { resumeHandler, resumeTask, holdTaskMessage, coordinator, annotations: annotationsByName.get('kangentic_resume_task') };
    }

    it('is annotated mutating: it starts a paid agent', () => {
      expect(captureResumeTool().annotations).toMatchObject({ readOnlyHint: false });
    });

    it('holds the message with the caller\'s provenance and the hold rate limit, then reports the resume', async () => {
      const { resumeHandler, resumeTask, holdTaskMessage } = captureResumeTool();

      const result = await resumeHandler({ taskId: '42', message: 'Pick the cheaper cache and finish the plan.' });

      expect(result.isError).toBeUndefined();
      expect(resumeTask).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'target-project', taskId: 'task-uuid-target', callerSessionId: 'caller-session' }));
      expect(holdTaskMessage).toHaveBeenCalledWith({
        projectId: 'target-project',
        taskId: 'task-uuid-target',
        message: 'Pick the cheaper cache and finish the plan.',
        callerSessionId: 'caller-session',
        callerTaskId: 'task-uuid-caller',
        callerProjectId: 'caller-project',
        admit: expect.any(Function),
      });
      expect(result.content[0].text).toContain('Resumed task #42\'s agent. Your message, and any other held for the task, is in its opening message.');
    });

    it('holds nothing when the call carries no message', async () => {
      const { resumeHandler, resumeTask, holdTaskMessage } = captureResumeTool();

      await resumeHandler({ taskId: '42' });

      expect((resumeTask.mock.calls[0][0] as Record<string, unknown>).holdMessage).toBeUndefined();
      expect(holdTaskMessage).not.toHaveBeenCalled();
    });

    it('delivers to an agent that is already running, as the send does', async () => {
      const send = vi.fn(() => Promise.resolve({ status: 'delivered', sessionId: 'target-session', targetActivity: 'idle', hopDepth: 1 }));
      const resumeTask = vi.fn(async () => ({ kind: 'live', displayId: 42, sessionId: 'target-session' }));
      const { resumeHandler, holdTaskMessage } = captureResumeTool({ resumeTask, send });

      const result = await resumeHandler({ taskId: '42', message: 'Rebase onto main.' });

      expect(result.isError).toBeUndefined();
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ targetSessionId: 'target-session', message: 'Rebase onto main.', deliverWhen: 'now' }));
      expect(holdTaskMessage).not.toHaveBeenCalled();
    });

    it('answers a refusal as an error that says nothing was held', async () => {
      const resumeTask = vi.fn(async () => ({ kind: 'refused', displayId: 42, refusal: { reason: 'not_owner' } }));
      const { resumeHandler } = captureResumeTool({ resumeTask });

      const result = await resumeHandler({ taskId: '42', message: 'Wake up.' });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('only the owner resumes a paused task');
      expect(result.content[0].text).toContain('Nothing was held');
    });

    it('refuses a session resuming its own task before asking main', async () => {
      const { resumeHandler, resumeTask } = captureResumeTool({ callerTaskId: 'task-uuid-target' });

      const result = await resumeHandler({ taskId: '42', message: 'hello' });

      expect(result.isError).toBe(true);
      expect(resumeTask).not.toHaveBeenCalled();
    });

    type ResumeOutcome = Parameters<typeof resumeTaskReply>[0];
    const COLUMN_REASONS = ['todo', 'done', 'archived'] as const;

    describe('resumeTaskReply', () => {
      const heldKinds = ['queued', 'in_flight', 'superseded', 'failed'] as const;
      const heldOutcome = (kind: typeof heldKinds[number], held: boolean): ResumeOutcome => (
        kind === 'failed'
          ? { kind, displayId: 7, held, error: 'spawn exploded' }
          : { kind, displayId: 7, held }
      );

      it.each(heldKinds.flatMap((kind) => [[kind, true], [kind, false]] as const))(
        'names the task, and says the message is held only when it was: %s held=%s',
        (kind, held) => {
          const text = resumeTaskReply(heldOutcome(kind, held));

          expect(text).toContain('#7');
          expect(text.includes('Your message')).toBe(held);
          if (kind === 'failed') expect(text).toContain('spawn exploded');
        },
      );

      it.each([true, false])('names the task for a resumed agent, held=%s', (held) => {
        const text = resumeTaskReply({ kind: 'resumed', displayId: 7, held });

        expect(text).toContain('#7');
        expect(text.includes('Your message')).toBe(held);
      });

      const refusals: Array<[string, ResumeOutcome]> = [
        ['not_owner', { kind: 'refused', displayId: 7, refusal: { reason: 'not_owner' } }],
        ...COLUMN_REASONS.map((column): [string, ResumeOutcome] => [`column ${column}`, { kind: 'refused', displayId: 7, refusal: { reason: 'column', column } }]),
        ['not_paused', { kind: 'refused', displayId: 7, refusal: { reason: 'not_paused' } }],
        ['workflow_paused', { kind: 'refused', displayId: 7, refusal: { reason: 'workflow_paused' } }],
        ['workflow_recovery', { kind: 'refused', displayId: 7, refusal: { reason: 'workflow_recovery' } }],
      ];

      it.each(refusals)('a %s refusal names the task and says nothing was held', (_label, outcome) => {
        const text = resumeTaskReply(outcome);

        expect(text).toContain('#7');
        expect(text).toContain('Nothing was held');
      });

      it('returns a hold refusal\'s own error verbatim', () => {
        const text = resumeTaskReply({ kind: 'refused', displayId: 7, refusal: { reason: 'hold_refused', error: 'Rate limit: slow down.' } });

        expect(text).toBe('Rate limit: slow down.');
      });
    });

    it.each([
      ['refused', { kind: 'refused', displayId: 42, refusal: { reason: 'not_paused' } }, true],
      ['failed', { kind: 'failed', displayId: 42, held: false, error: 'boom' }, true],
      ['resumed', { kind: 'resumed', displayId: 42, held: false }, false],
      ['queued', { kind: 'queued', displayId: 42, held: false }, false],
      ['in_flight', { kind: 'in_flight', displayId: 42, held: false }, false],
      ['superseded', { kind: 'superseded', displayId: 42, held: false }, false],
    ])('a %s outcome is an error result: %s', async (_kind, outcome, isError) => {
      const { resumeHandler } = captureResumeTool({ resumeTask: vi.fn(async () => outcome) });

      const result = await resumeHandler({ taskId: '42' });

      expect(result.isError === true).toBe(isError);
    });

    it('refuses a Design agent caller without asking main', async () => {
      const { resumeHandler, resumeTask } = captureResumeTool({ designCaller: true });

      const result = await resumeHandler({ taskId: '42', message: 'hello' });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Design agent');
      expect(resumeTask).not.toHaveBeenCalled();
    });

    it('answers an error while Kangentic is still starting and resumeTask is absent', async () => {
      const { resumeHandler } = captureResumeTool({ withoutResumeTask: true });

      const result = await resumeHandler({ taskId: '42' });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('still starting');
    });

    it('answers an error for an unknown task without asking main', async () => {
      const { resumeHandler, resumeTask } = captureResumeTool();

      const result = await resumeHandler({ taskId: '999', message: 'hello' });

      expect(result.isError).toBe(true);
      expect(resumeTask).not.toHaveBeenCalled();
    });

    it('says there is nothing to resume for a live agent when the call carries no message', async () => {
      const send = vi.fn();
      const resumeTask = vi.fn(async () => ({ kind: 'live', displayId: 42, sessionId: 'target-session' }));
      const { resumeHandler } = captureResumeTool({ resumeTask, send });

      const result = await resumeHandler({ taskId: '42' });

      expect(result.isError).toBeUndefined();
      expect(result.content[0].text).toContain('Nothing to resume');
      expect(send).not.toHaveBeenCalled();
    });

    it('refuses to deliver to a live session of a different project', async () => {
      const send = vi.fn();
      const resumeTask = vi.fn(async () => ({ kind: 'live', displayId: 42, sessionId: 'foreign-session' }));
      const { resumeHandler } = captureResumeTool({ resumeTask, send });

      const result = await resumeHandler({ taskId: '42', message: 'hello' });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('belongs to a different project');
      expect(send).not.toHaveBeenCalled();
    });

    describe('the hold rate limit', () => {
      async function admitFor(holdSlotFree: boolean): Promise<string | null> {
        let holdMessage: (() => unknown) | undefined;
        const resumeTask = vi.fn(async (input: { holdMessage?: () => unknown }) => {
          holdMessage = input.holdMessage;
          return { kind: 'resumed', displayId: 42, held: true };
        });
        const { resumeHandler, holdTaskMessage, coordinator } = captureResumeTool({ resumeTask, holdSlotFree });
        await resumeHandler({ taskId: '42', message: 'hello' });

        holdMessage?.();

        expect(coordinator.reserveHoldSlot).toHaveBeenCalledWith('task-uuid-target');
        const holdInput = holdTaskMessage.mock.calls.at(-1)?.[0] as { admit: () => string | null };
        return holdInput.admit();
      }

      it('refuses the hold with the task number when the window is full', async () => {
        expect(await admitFor(false)).toMatch(/^Rate limit: task #42 /);
      });

      it('admits the hold when a slot is free', async () => {
        expect(await admitFor(true)).toBeNull();
      });
    });
  });

  describe('kangentic_get_session_messages_sent', () => {
    function captureReadTool() {
      const { handlers, annotationsByName } = captureTool(
        {
          coordinator: { send: vi.fn(), dispose: vi.fn(), _stateSizesForTesting: vi.fn() },
          sessions: makeSessions(),
        },
        makeResolver().resolver,
      );
      const handler = handlers.get('kangentic_get_session_messages_sent');
      if (!handler) throw new Error('the read tool was not registered');
      return { handler, annotations: annotationsByName.get('kangentic_get_session_messages_sent') };
    }

    it('is annotated read-only so it stays usable in plan mode', () => {
      expect(captureReadTool().annotations).toMatchObject({ readOnlyHint: true });
    });

    it('returns a session\'s messages with a total and a returned count', async () => {
      storedSentMessages = [
        { session_id: 'target-session', message: 'one', status: 'delivered', error: null },
        { session_id: 'target-session', message: 'two', status: 'failed', error: 'no-submission-evidence' },
      ];
      const { handler } = captureReadTool();

      const result = await handler({ sessionId: 'target-session' });
      const payload = JSON.parse(result.content[0].text) as { total: number; returned: number; messages: unknown[] };

      expect(payload).toMatchObject({ total: 2, returned: 2 });
      expect(payload.messages).toHaveLength(2);
    });

    it('resolves a taskId and reads via listForTask, not listForSession(taskId)', async () => {
      // storedSentMessages carries session_id 'target-session', which is NOT
      // task-uuid-target (the id 'task-uuid-target' resolves to for display_id
      // 42). The mocked listForSession filters by session_id === the id it is
      // given, so calling it with the task's id (a plausible copy-paste
      // regression: `repository.listForSession(task.id)` instead of
      // `repository.listForTask(task.id)`) would return 0 rows here, not 2.
      storedSentMessages = [
        { session_id: 'target-session', message: 'one', status: 'delivered', error: null },
        { session_id: 'target-session', message: 'two', status: 'failed', error: 'no-submission-evidence' },
      ];
      const { handler } = captureReadTool();

      const result = await handler({ taskId: '42' });
      const payload = JSON.parse(result.content[0].text) as { total: number; returned: number; messages: unknown[] };

      expect(payload).toMatchObject({ total: 2, returned: 2 });
    });

    it('filters to a single status so failures can be isolated', async () => {
      storedSentMessages = [
        { session_id: 'target-session', message: 'ok', status: 'delivered', error: null },
        { session_id: 'target-session', message: 'bad', status: 'failed', error: 'boom' },
        { session_id: 'target-session', message: 'blocked', status: 'refused', error: 'rate limit' },
      ];
      const { handler } = captureReadTool();

      const result = await handler({ sessionId: 'target-session', status: 'failed' });
      const payload = JSON.parse(result.content[0].text) as { total: number; messages: Array<{ message: string }> };

      expect(payload.total).toBe(1);
      expect(payload.messages[0].message).toBe('bad');
    });

    it('keeps the MOST RECENT attempts when tail truncates', async () => {
      storedSentMessages = ['a', 'b', 'c', 'd'].map((message) => ({
        session_id: 'target-session', message, status: 'delivered', error: null,
      }));
      const { handler } = captureReadTool();

      const result = await handler({ sessionId: 'target-session', tail: 2 });
      const payload = JSON.parse(result.content[0].text) as { total: number; returned: number; messages: Array<{ message: string }> };

      // Oldest-first storage, so a tail must slice from the END - returning the
      // first N would report the least useful rows when debugging.
      expect(payload).toMatchObject({ total: 4, returned: 2 });
      expect(payload.messages.map((sent) => sent.message)).toEqual(['c', 'd']);
    });

    it('rejects an unknown task id rather than reporting an empty log', async () => {
      const { handler } = captureReadTool();
      const result = await handler({ taskId: '9999' });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/No task found/);
    });

    it('requires exactly one of taskId or sessionId', async () => {
      const { handler } = captureReadTool();

      const neither = await handler({});
      expect(neither.isError).toBe(true);
      expect(neither.content[0].text).toMatch(/either taskId or sessionId/);

      const both = await handler({ taskId: '42', sessionId: 'target-session' });
      expect(both.isError).toBe(true);
      expect(both.content[0].text).toMatch(/not both/);
    });
  });

  it('surfaces a coordinator refusal as an isError result', async () => {
    const { resolver } = makeResolver();
    const send = vi.fn(() => Promise.resolve({ error: 'Rate limit: too many messages' }));
    const { handler } = captureTool(
      { coordinator: { send, dispose: vi.fn(), _stateSizesForTesting: vi.fn() }, sessions: makeSessions() },
      resolver,
    );

    const result = await handler({ taskId: '42', message: 'hello' });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/Rate limit/);
  });

  /**
   * `agent: "design"` (#1449): the task's own agent asks for a design and the task's Design
   * agent draws it. What an owner loses if these go: a brief pasted into the wrong agent, a
   * Design agent that steers the agent that writes code, or a brief that vanishes with no row.
   */
  describe('agent: "design"', () => {
    const delivered = { status: 'delivered', sessionId: 'design-session', targetActivity: 'idle', hopDepth: 1 };

    /** A coordinator that plays its recorder the way the real one does when the text lands. */
    function landingCoordinator(outcome: Record<string, unknown> = delivered, holdSlotFree = true) {
      const send = vi.fn((request: { recordSentMessage?: (sent: { status: string; error?: string }) => void }) => {
        request.recordSentMessage?.('error' in outcome ? { status: 'refused', error: String(outcome.error) } : { status: String(outcome.status) });
        return Promise.resolve(outcome);
      });
      return { ...makeCoordinator(send, holdSlotFree), send };
    }

    /** The caller is task #42's own agent, the one sender a Design agent takes briefs from (#1501). */
    function ownTaskAgent() {
      return { sessions: makeSessions({ taskId: 'task-uuid-target', projectId: 'target-project' }), callerSessionId: 'caller-session' };
    }

    it('pastes into a running Design agent, guide and all, and records the sender\'s own words against the task', async () => {
      const { resolver } = makeResolver();
      const coordinator = landingCoordinator();
      const design = fakeDesignAgent({ up: true });
      const { handler } = captureTool(
        { coordinator, ...ownTaskAgent(), holdTaskMessage: makeHolder(), designAgent: design.gateway },
        resolver,
      );

      const result = await handler({ taskId: '42', agent: 'design', message: 'Mock up the settings page.' });

      expect(result.isError).toBeUndefined();
      expect(result.content[0].text).toContain('Task #42\'s Design agent has your message.');
      // The Design agent's session, never the task's own live agent ('target-session').
      expect(coordinator.send).toHaveBeenCalledWith(expect.objectContaining({
        targetSessionId: 'design-session',
        message: '[guide]\n\nMock up the settings page.',
        callerSessionId: 'caller-session',
        deliverWhen: 'now',
      }));
      expect(design.landed).toBe(1);
      expect(insertedDesignMessages).toEqual([{
        db: 'target-db',
        row: {
          taskId: 'task-uuid-target',
          message: 'Mock up the settings page.',
          status: 'delivered',
          error: null,
          caller_session_id: 'caller-session',
          caller_task_id: 'task-uuid-target',
          caller_project_id: 'target-project',
        },
      }]);
      // Nothing is held for the task's next agent, which must never read a design brief.
      expect(insertedSentMessages).toEqual([]);
    });

    it('means the caller\'s own task when taskId is left out, which the plain send refuses', async () => {
      const { resolver } = makeResolver();
      const coordinator = landingCoordinator();
      const design = fakeDesignAgent({ up: true });
      const { handler } = captureTool(
        // The task's own agent is not in the registry's live set here, so the plain send below
        // reaches the hold path, where the own-task refusal lives.
        // The caller is in the project the call resolves to, as an own-task send must be.
        { coordinator, sessions: makeSessions({ taskId: 'task-uuid-target', live: undefined, projectId: 'target-project' }), holdTaskMessage: makeHolder(), designAgent: design.gateway, callerSessionId: 'caller-session' },
        resolver,
      );

      const result = await handler({ agent: 'design', message: 'Draw it.' });

      expect(result.isError).toBeUndefined();
      expect(design.delivered).toEqual([{ projectId: 'target-project', taskId: 'task-uuid-target', message: 'Draw it.' }]);
      // The same caller and task, with no agent named, is still the refused self-send.
      const plain = await handler({ taskId: '42', message: 'Draw it.' });
      expect(plain.isError).toBe(true);
      expect(plain.content[0].text).toMatch(/its own task/);
    });

    // The caller's own task lives in its own project. Naming another project with no taskId would
    // otherwise brief that project's task of the same id or number, or none, so it is refused.
    it('refuses an own-task send when project names a project other than the caller\'s, and sends nothing', async () => {
      const { resolver } = makeResolver({ other: makeProject('other-db', [{ id: 'task-uuid-caller', display_id: 7, title: 'Other project task' }]) });
      const coordinator = landingCoordinator();
      const design = fakeDesignAgent({ up: true });
      const { handler } = captureTool(
        // The caller's session is in 'caller-project'; the resolved project is 'other'.
        { coordinator, sessions: makeSessions(), holdTaskMessage: makeHolder(), designAgent: design.gateway, callerSessionId: 'caller-session' },
        resolver,
      );

      const result = await handler({ agent: 'design', project: 'other', message: 'Draw it.' });

      expect(result.isError).toBe(true);
      // withProject prefixes a non-default project's answers with a "[Project: ...]" line.
      expect(result.content[0].text).toContain(DESIGN_SEND_REFUSALS.otherProject);
      expect(design.delivered).toEqual([]);
      expect(coordinator.send).not.toHaveBeenCalled();
      expect(insertedDesignMessages).toEqual([]);
      expect(insertedSentMessages).toEqual([]);
    });

    it('still reaches the caller\'s own task when project names the caller\'s own project', async () => {
      const { resolver } = makeResolver({ other: makeProject('other-db', [{ id: 'task-uuid-caller', display_id: 7, title: 'Own task' }]) });
      const coordinator = landingCoordinator();
      const design = fakeDesignAgent({ up: true });
      const { handler } = captureTool(
        // The caller's session is in 'other', the same project the call resolves to.
        { coordinator, sessions: makeSessions({ projectId: 'other' }), holdTaskMessage: makeHolder(), designAgent: design.gateway, callerSessionId: 'caller-session' },
        resolver,
      );

      const result = await handler({ agent: 'design', project: 'other', message: 'Draw it.' });

      expect(result.isError).toBeUndefined();
      expect(design.delivered).toEqual([{ projectId: 'other', taskId: 'task-uuid-caller', message: 'Draw it.' }]);
    });

    // A live Haiku run wrote the word for the field it meant to leave out, and was refused.
    it.each(['null', 'undefined', ' None ', ''])('reads a taskId of "%s" as left out', async (taskId) => {
      const { resolver } = makeResolver();
      const design = fakeDesignAgent({ up: true });
      const { handler } = captureTool(
        { coordinator: landingCoordinator(), sessions: makeSessions({ taskId: 'task-uuid-target', live: undefined, projectId: 'target-project' }), holdTaskMessage: makeHolder(), designAgent: design.gateway, callerSessionId: 'caller-session' },
        resolver,
      );

      const result = await handler({ taskId, agent: 'design', message: 'Draw it.' });

      expect(result.isError).toBeUndefined();
      expect(design.delivered).toEqual([{ projectId: 'target-project', taskId: 'task-uuid-target', message: 'Draw it.' }]);
    });

    it('says a task\'s agent may leave taskId out when the one it named is not a task', async () => {
      const { resolver } = makeResolver();
      const design = fakeDesignAgent({ up: true });
      const { handler } = captureTool(
        { coordinator: landingCoordinator(), sessions: makeSessions(), holdTaskMessage: makeHolder(), designAgent: design.gateway, callerSessionId: 'caller-session' },
        resolver,
      );

      const result = await handler({ taskId: 'this task', agent: 'design', message: 'Draw it.' });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('leave taskId out to mean your own task');
      expect(design.delivered).toEqual([]);
    });

    it('answers at once while a Design agent that was not running starts, and records the brief when it lands', async () => {
      const { resolver } = makeResolver();
      let release: (outcome: Record<string, unknown>) => void = () => undefined;
      const send = vi.fn((request: { recordSentMessage?: (sent: { status: string }) => void }) => new Promise<Record<string, unknown>>((resolve) => {
        release = (outcome) => {
          request.recordSentMessage?.({ status: 'delivered' });
          resolve(outcome);
        };
      }));
      const coordinator = makeCoordinator(send);
      const design = fakeDesignAgent({ up: false });
      const { handler } = captureTool(
        { coordinator, ...ownTaskAgent(), holdTaskMessage: makeHolder(), designAgent: design.gateway },
        resolver,
      );

      const result = await handler({ taskId: '42', agent: 'design', message: 'Draw the pricing page.' });

      // The answer does not wait on the start: nothing has landed and no row is written yet.
      expect(result.isError).toBeUndefined();
      expect(result.content[0].text).toContain('Task #42\'s Design agent is starting');
      expect(coordinator.reserveHoldSlot).toHaveBeenCalledWith('design:task-uuid-target');
      expect(insertedDesignMessages).toEqual([]);

      release(delivered);
      await vi.waitFor(() => expect(insertedDesignMessages).toHaveLength(1));
      expect(insertedDesignMessages[0].row).toMatchObject({ message: 'Draw the pricing page.', status: 'delivered' });
      expect(design.landed).toBe(1);
    });

    it('records a start that could not run as failed, with its reason, after the answer has gone', async () => {
      const { resolver } = makeResolver();
      const coordinator = makeCoordinator();
      const design = fakeDesignAgent({ up: false, startFails: new RefusalError('The Design agent is waiting for an answer in its terminal.') });
      const { handler } = captureTool(
        { coordinator, ...ownTaskAgent(), holdTaskMessage: makeHolder(), designAgent: design.gateway },
        resolver,
      );

      const result = await handler({ taskId: '42', agent: 'design', message: 'Draw it.' });

      expect(result.isError).toBeUndefined();
      await vi.waitFor(() => expect(insertedDesignMessages).toHaveLength(1));
      expect(insertedDesignMessages[0].row).toMatchObject({
        message: 'Draw it.',
        status: 'failed',
        error: 'The Design agent is waiting for an answer in its terminal.',
      });
      expect(coordinator.send).not.toHaveBeenCalled();
      expect(design.landed).toBe(0);
    });

    it('tells the sender why a running Design agent did not take the message', async () => {
      const { resolver } = makeResolver();
      const refusedByGuard = landingCoordinator({ error: 'Refused: the target is waiting on a permission prompt.' });
      const design = fakeDesignAgent({ up: true });
      const { handler } = captureTool(
        { coordinator: refusedByGuard, ...ownTaskAgent(), holdTaskMessage: makeHolder(), designAgent: design.gateway },
        resolver,
      );

      const result = await handler({ taskId: '42', agent: 'design', message: 'Draw it.' });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/permission prompt/);
      // A refused paste gave the agent no guide, so the next message still carries it.
      expect(design.landed).toBe(0);
      expect(insertedDesignMessages[0].row).toMatchObject({ status: 'refused' });
    });

    it('says a message waits for the turn to end when the sender asked for that', async () => {
      const { resolver } = makeResolver();
      const coordinator = landingCoordinator({ status: 'queued', sessionId: 'design-session', targetActivity: 'thinking', hopDepth: 1 });
      const { handler } = captureTool(
        { coordinator, ...ownTaskAgent(), holdTaskMessage: makeHolder(), designAgent: fakeDesignAgent({ up: true }).gateway },
        resolver,
      );

      const result = await handler({ taskId: '42', agent: 'design', message: 'Draw it.', deliverWhen: 'idle' });

      expect(coordinator.send).toHaveBeenCalledWith(expect.objectContaining({ deliverWhen: 'idle' }));
      expect(result.content[0].text).toContain('gets your message when its turn ends');
    });

    it('starts no Design agent past the send ceiling', async () => {
      const { resolver } = makeResolver();
      const coordinator = landingCoordinator(delivered, false);
      const design = fakeDesignAgent({ up: false });
      const { handler } = captureTool(
        { coordinator, ...ownTaskAgent(), holdTaskMessage: makeHolder(), designAgent: design.gateway },
        resolver,
      );

      const result = await handler({ taskId: '42', agent: 'design', message: 'Draw it.' });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/Rate limit/);
      expect(design.delivered).toEqual([]);
    });

    it.each([
      ['no Design agent is set', DESIGN_SEND_REFUSALS.noneSet],
      ['the task is in To Do', DESIGN_SEND_REFUSALS.inToDo(42)],
      ['the task is done', DESIGN_SEND_REFUSALS.inDone(42)],
    ])('refuses with what to do next when %s, and starts nothing', async (_case, sentence) => {
      const { resolver } = makeResolver();
      const coordinator = landingCoordinator();
      const design = fakeDesignAgent({ up: false, refusal: sentence });
      const holdTaskMessage = makeHolder();
      const { handler } = captureTool(
        { coordinator, ...ownTaskAgent(), holdTaskMessage, designAgent: design.gateway },
        resolver,
      );

      const result = await handler({ taskId: '42', agent: 'design', message: 'Draw it.' });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe(sentence);
      expect(design.delivered).toEqual([]);
      expect(coordinator.send).not.toHaveBeenCalled();
      // Never held for the task's own next agent in place of the Design agent.
      expect(holdTaskMessage).not.toHaveBeenCalled();
    });

    it('asks for a taskId when the sender has no task of its own to mean', async () => {
      const { resolver } = makeResolver();
      const coordinator = landingCoordinator();
      const design = fakeDesignAgent({ up: true });
      const { handler } = captureTool(
        { coordinator, sessions: makeSessions(), holdTaskMessage: makeHolder(), designAgent: design.gateway },
        resolver,
      );

      const result = await handler({ agent: 'design', message: 'Draw it.' });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe(DESIGN_SEND_REFUSALS.noTask);
      expect(design.delivered).toEqual([]);
      expect(coordinator.send).not.toHaveBeenCalled();
    });

    it('takes no sessionId, since a task has one Design agent and Kangentic finds it', async () => {
      const { resolver } = makeResolver();
      const design = fakeDesignAgent({ up: true });
      const { handler } = captureTool(
        { coordinator: landingCoordinator(), sessions: makeSessions(), holdTaskMessage: makeHolder(), designAgent: design.gateway },
        resolver,
      );

      const result = await handler({ sessionId: 'target-session', agent: 'design', message: 'Draw it.' });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe(DESIGN_SEND_REFUSALS.takesNoSession);
      expect(design.delivered).toEqual([]);
    });

    // One way: the task's agent to the Design agent. Nothing comes back.
    it.each([
      ['its own task\'s agent', { taskId: '42', message: 'I am done.' }],
      ['another task\'s agent', { sessionId: 'explicit', message: 'Look at this.' }],
      ['a Design agent', { taskId: '42', agent: 'design', message: 'Draw this too.' }],
    ])('refuses a Design agent\'s send to %s', async (_target, args) => {
      const { resolver } = makeResolver();
      const coordinator = landingCoordinator();
      const design = fakeDesignAgent({ up: true });
      const holdTaskMessage = makeHolder();
      const sessions = { ...makeSessions(), getDesignAgentFor: vi.fn((sessionId: string) => (sessionId === 'design-caller' ? 'task-uuid-target' : undefined)) };
      const { handler } = captureTool(
        { coordinator, sessions, holdTaskMessage, designAgent: design.gateway, callerSessionId: 'design-caller' },
        resolver,
      );

      const result = await handler(args);

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe(DESIGN_SEND_REFUSALS.fromDesignAgent);
      expect(coordinator.send).not.toHaveBeenCalled();
      expect(holdTaskMessage).not.toHaveBeenCalled();
      expect(design.delivered).toEqual([]);
    });

    it('describes the send for the role that reads it', () => {
      const { resolver } = makeResolver();
      const describedFor = (designRole: DesignRole) => {
        const { sendConfig } = captureTool(
          { coordinator: makeCoordinator(), sessions: makeSessions(), holdTaskMessage: makeHolder(), designRole },
          resolver,
        );
        const shape = sendConfig?.inputSchema?.shape;
        return {
          tool: sendConfig?.description ?? '',
          agent: shape?.agent?.description ?? '',
          taskId: shape?.taskId?.description ?? '',
          forEvaluation: shape?.forEvaluation?.description ?? '',
        };
      };

      const taskAgent = describedFor('task_agent');
      const outside = describedFor('outside');
      const drawer = describedFor('drawer');
      const unset = describedFor('unset');

      // The task's agent is told to send its designs; a Design agent is told the tool is not its own.
      expect(taskAgent.tool).toContain(sendDescriptionLead('task_agent'));
      expect(taskAgent.agent).toBe(sendAgentParameter('task_agent'));
      expect(drawer.tool).toContain(sendDescriptionLead('drawer'));
      expect(drawer.agent).toBe(sendAgentParameter('drawer'));
      // A session outside every task is sent to the task's own agent, never its Design agent (#1501).
      expect(outside.tool).toContain(sendDescriptionLead('outside'));
      expect(outside.agent).toBe(sendAgentParameter('outside'));
      expect(outside.taskId).toBe(sendTaskIdParameter('outside'));
      // Only the task's own agent is told it may leave taskId out with agent: "design".
      expect(taskAgent.taskId).toContain('you may omit it to mean your own task');
      expect(outside.taskId).not.toContain('you may omit it');
      // The evaluation switch says it is not for real work, whoever reads it.
      expect(outside.forEvaluation).toBe(SEND_FOR_EVALUATION_PARAMETER);
      // With none set nothing points an agent at a Design agent that does not exist.
      expect(unset.tool).not.toContain('Design agent');
      expect(unset.agent).toContain('None is set now');
      // Each role reads the same steering text after its own lead.
      const steering = unset.tool;
      expect(taskAgent.tool.endsWith(steering)).toBe(true);
      expect(outside.tool.endsWith(steering)).toBe(true);
      expect(drawer.tool.endsWith(steering)).toBe(true);
    });

    /**
     * Messages flow down (#1501): only a task's own agent briefs its Design agent. What an owner
     * loses if these go: a Command Terminal or another task's agent changes a canvas behind the
     * back of the agent that plans the task.
     */
    describe('a send from outside the task', () => {
      const commandTerminal = () => ({ sessions: makeSessions({ taskId: undefined }), callerSessionId: 'terminal-session' });
      const otherTaskAgent = () => ({ sessions: makeSessions(), callerSessionId: 'caller-session' });

      it.each([
        ['a Command Terminal', commandTerminal],
        ['another task\'s agent', otherTaskAgent],
        ['a client with no session', () => ({ sessions: makeSessions() })],
      ])('refuses %s with the call that reaches the task\'s own agent, and sends nothing', async (_caller, caller) => {
        const { resolver } = makeResolver();
        const coordinator = landingCoordinator();
        const design = fakeDesignAgent({ up: true });
        const holdTaskMessage = makeHolder();
        const { handler } = captureTool({ coordinator, ...caller(), holdTaskMessage, designAgent: design.gateway }, resolver);

        const result = await handler({ taskId: '42', agent: 'design', message: 'Make option A2 blue.' });

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toBe(DESIGN_SEND_REFUSALS.notYourTask(42));
        expect(result.content[0].text).toContain('agent: "task" and taskId "42"');
        expect(design.delivered).toEqual([]);
        expect(coordinator.send).not.toHaveBeenCalled();
        expect(holdTaskMessage).not.toHaveBeenCalled();
        expect(insertedDesignMessages).toEqual([]);
      });

      it('lets an evaluation run through, and logs each one', async () => {
        const { resolver } = makeResolver();
        const design = fakeDesignAgent({ up: true });
        const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
        const { handler } = captureTool(
          { coordinator: landingCoordinator(), ...commandTerminal(), holdTaskMessage: makeHolder(), designAgent: design.gateway },
          resolver,
        );

        const result = await handler({ taskId: '42', agent: 'design', message: 'Draw it.', forEvaluation: true });

        expect(result.isError).toBeUndefined();
        expect(design.delivered).toEqual([{ projectId: 'target-project', taskId: 'task-uuid-target', message: 'Draw it.' }]);
        expect(log).toHaveBeenCalledWith(expect.stringContaining('[DESIGN-AGENT] outside send for evaluation (task #42, session terminal'));
        log.mockRestore();
      });

      it.each([
        ['no Design agent is set', { set: false }, DESIGN_SEND_REFUSALS.noneSet],
        ['the task is in To Do', { refusal: DESIGN_SEND_REFUSALS.inToDo(42) }, DESIGN_SEND_REFUSALS.inToDo(42)],
        ['the task is done', { refusal: DESIGN_SEND_REFUSALS.inDone(42) }, DESIGN_SEND_REFUSALS.inDone(42)],
      ])('does not lift the refusal when %s', async (_case, options, sentence) => {
        const { resolver } = makeResolver();
        const design = fakeDesignAgent({ up: true, ...options });
        const { handler } = captureTool(
          { coordinator: landingCoordinator(), ...commandTerminal(), holdTaskMessage: makeHolder(), designAgent: design.gateway },
          resolver,
        );

        const result = await handler({ taskId: '42', agent: 'design', message: 'Draw it.', forEvaluation: true });

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toBe(sentence);
        expect(design.delivered).toEqual([]);
      });

      it('says no Design agent is set before it says whose the task is', async () => {
        const { resolver } = makeResolver();
        const design = fakeDesignAgent({ up: true, set: false });
        const { handler } = captureTool(
          { coordinator: landingCoordinator(), ...commandTerminal(), holdTaskMessage: makeHolder(), designAgent: design.gateway },
          resolver,
        );

        const result = await handler({ taskId: '42', agent: 'design', message: 'Draw it.' });

        expect(result.content[0].text).toBe(DESIGN_SEND_REFUSALS.noneSet);
      });

      it('does not lift a Design agent\'s own refusal', async () => {
        const { resolver } = makeResolver();
        const design = fakeDesignAgent({ up: true });
        const sessions = { ...makeSessions(), getDesignAgentFor: vi.fn((sessionId: string) => (sessionId === 'design-caller' ? 'task-uuid-target' : undefined)) };
        const { handler } = captureTool(
          { coordinator: landingCoordinator(), sessions, holdTaskMessage: makeHolder(), designAgent: design.gateway, callerSessionId: 'design-caller' },
          resolver,
        );

        const result = await handler({ taskId: '42', agent: 'design', message: 'Draw it.', forEvaluation: true });

        expect(result.content[0].text).toBe(DESIGN_SEND_REFUSALS.fromDesignAgent);
        expect(design.delivered).toEqual([]);
      });
    });
  });
});
