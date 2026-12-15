/**
 * Sending a saved prompt (src/main/board-prompts/send-board-prompt.ts), through
 * the task header's Prompts menu and a running Command Terminal's menu.
 *
 * What a user loses if this goes: a prompt that reaches the wrong agent or the
 * wrong project's library, a prompt sent into an agent that is not there and
 * lost without a word, a deleted prompt that still sends, or a paste failure
 * that surfaces as a crash instead of a sentence saying what to do.
 *
 * Only the boundaries are mocked: the session manager, the paste engine, the
 * agent registry, the task lookup and the held-messages store. The prompt
 * library, project resolution, session ownership and paste-error wording run
 * for real.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  holdTaskMessage: vi.fn(),
  getTaskById: vi.fn(),
  getProjectRepos: vi.fn(),
  agentGet: vi.fn(),
}));

vi.mock('../../src/main/db/database', () => ({ getProjectDb: vi.fn(() => ({})) }));
vi.mock('../../src/main/held-messages/held-messages', () => ({
  holdTaskMessage: (...args: unknown[]) => mocks.holdTaskMessage(...args),
}));
vi.mock('../../src/main/dev-ports/dev-port-allocator', () => ({ getDevPortForTask: () => null }));
vi.mock('../../src/main/agent/agent-registry', () => ({
  agentRegistry: { get: (name: string) => mocks.agentGet(name) },
}));
vi.mock('../../src/main/ipc/helpers/project-repos', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/ipc/helpers/project-repos')>()),
  getProjectRepos: (...args: unknown[]) => mocks.getProjectRepos(...args),
}));

import {
  resolveSavedPromptMessage,
  sendBoardPromptToCommandTerminal,
  sendBoardPromptToTask,
} from '../../src/main/board-prompts/send-board-prompt';
import { PasteSubmitError } from '../../src/main/pty/terminal-submit';
import { RefusalError } from '../../src/shared/error-reporting/refusal';
import { PROMPT_STARTERS, starterPromptId } from '../../src/shared/board/board-prompts';
import { englishText } from '../../src/shared/i18n/english';

const CURRENT_ID = 'proj-1';
const CURRENT_PATH = '/projects/one';
const OTHER_ID = 'proj-2';
const OTHER_PATH = '/projects/two';

const PROMPT_FILES: Record<string, { team: unknown[]; local: unknown[] | undefined }> = {
  [CURRENT_PATH]: {
    team: [{ id: 'review', name: 'Review', message: 'Review project one.' }, { id: 'titled', name: 'Titled', message: 'Look at {{title}} now. [{{nope}}]' }],
    local: [],
  },
  [OTHER_PATH]: { team: [], local: [{ id: 'review', name: 'Review', message: 'Line one\r\nLine two\rLine three' }] },
};

const TASK = { id: 'task-1', title: 'Fix the login', display_id: 7, branch_name: 'fix/login', worktree_path: null, description: '' };

interface SessionFields {
  id: string;
  transient?: boolean;
  workflowId?: string | null;
  shellFor?: unknown;
  projectId?: string | null;
}

function createContext() {
  return {
    currentProjectId: CURRENT_ID as string | null,
    currentProjectPath: CURRENT_PATH as string | null,
    projectRepo: {
      getById: vi.fn((id: string) => (id === OTHER_ID ? { id, path: OTHER_PATH } : undefined)),
    },
    boardConfigManager: {
      getDefaultBaseBranch: vi.fn((): string | null => null),
      getPromptEntriesForPath: vi.fn((projectPath: string) => PROMPT_FILES[projectPath] ?? { team: [], local: [] }),
    },
    configManager: {
      loadProjectOverrides: vi.fn((): unknown => null),
      getEffectiveConfig: vi.fn(() => ({ git: { defaultBaseBranch: 'main' } })),
    },
    sessionManager: {
      findLiveSessionByTaskId: vi.fn((): SessionFields | undefined => undefined),
      isWritable: vi.fn(() => true),
      agentStartPending: vi.fn(() => false),
      getSessionAgentName: vi.fn((): string | undefined => 'claude'),
      getSession: vi.fn((): SessionFields | undefined => undefined),
    },
    terminalSubmit: { submitContent: vi.fn(async () => {}) },
  };
}
type TestContext = ReturnType<typeof createContext>;

function send(context: TestContext, taskId: string, promptId: string, projectId?: string | null) {
  return sendBoardPromptToTask(context as never, taskId, promptId, projectId);
}

function sendToTerminal(context: TestContext, sessionId: string, promptId: string) {
  return sendBoardPromptToCommandTerminal(context as never, sessionId, promptId);
}

async function rejection(work: Promise<unknown>): Promise<Error> {
  try {
    await work;
  } catch (caught) {
    return caught as Error;
  }
  throw new Error('expected the call to be refused');
}

describe('sendBoardPromptToTask', () => {
  let context: TestContext;
  const verifier = { verify: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    context = createContext();
    mocks.getTaskById.mockReturnValue(TASK);
    mocks.getProjectRepos.mockReturnValue({ tasks: { getById: mocks.getTaskById }, attachments: { getPathsForTask: () => [] } });
    mocks.holdTaskMessage.mockReturnValue({ status: 'held', displayId: 7, rowId: 'row-1' });
    mocks.agentGet.mockReturnValue({ getSubmissionVerifier: vi.fn(() => verifier) });
  });

  it('pastes into a running agent as the person own message, with the agent verifier', async () => {
    context.sessionManager.findLiveSessionByTaskId.mockReturnValue({ id: 'session-1' });

    await expect(send(context, 'task-1', 'review')).resolves.toEqual({ outcome: 'sent' });

    expect(context.terminalSubmit.submitContent).toHaveBeenCalledWith('session-1', 'Review project one.', {
      bracketed: true,
      source: 'board-prompt',
      origin: 'person',
      verifier,
    });
    expect(mocks.holdTaskMessage).not.toHaveBeenCalled();
  });

  it('pastes with no verifier when the session has no known agent', async () => {
    context.sessionManager.findLiveSessionByTaskId.mockReturnValue({ id: 'session-1' });
    context.sessionManager.getSessionAgentName.mockReturnValue(undefined);

    await send(context, 'task-1', 'review');

    const options = (context.terminalSubmit.submitContent.mock.calls[0] as unknown[])[2] as { verifier?: unknown };
    expect(options.verifier).toBeUndefined();
  });

  it('holds the prompt for the next agent when the task has no live agent', async () => {
    await expect(send(context, 'task-1', 'review')).resolves.toEqual({ outcome: 'held' });

    expect(mocks.holdTaskMessage).toHaveBeenCalledWith(context, {
      projectId: CURRENT_ID,
      taskId: 'task-1',
      message: 'Review project one.',
      template: true,
    });
    expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
  });

  it('holds it too when the live session cannot take input (a paused agent)', async () => {
    context.sessionManager.findLiveSessionByTaskId.mockReturnValue({ id: 'session-1' });
    context.sessionManager.isWritable.mockReturnValue(false);

    await expect(send(context, 'task-1', 'review')).resolves.toEqual({ outcome: 'held' });

    expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
    expect(mocks.holdTaskMessage).toHaveBeenCalledTimes(1);
    // The person asked this session, so a queued one gets it once it runs.
    expect(mocks.holdTaskMessage).toHaveBeenCalledWith(context, {
      projectId: CURRENT_ID, taskId: 'task-1', message: 'Review project one.', template: true, sentToSession: 'session-1',
    });
  });

  it('holds it for an agent that is still starting, variables unresolved, and says it was sent', async () => {
    context.sessionManager.findLiveSessionByTaskId.mockReturnValue({ id: 'session-1' });
    context.sessionManager.agentStartPending.mockReturnValue(true);

    await expect(send(context, 'task-1', 'review')).resolves.toEqual({ outcome: 'sent' });

    expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
    expect(mocks.holdTaskMessage).toHaveBeenCalledWith(context, {
      projectId: CURRENT_ID, taskId: 'task-1', message: 'Review project one.', template: true, sentToSession: 'session-1',
    });
  });

  it('refuses with the hold own reason when the hold is refused', async () => {
    mocks.holdTaskMessage.mockReturnValue({ status: 'refused', error: 'Task #7 is in Done, where no agent runs.' });

    const error = await rejection(send(context, 'task-1', 'review'));

    expect(error).toBeInstanceOf(RefusalError);
    expect(error.message).toBe('Task #7 is in Done, where no agent runs.');
  });

  it('turns a paste engine failure into a refusal that says what to do, keeping the cause', async () => {
    context.sessionManager.findLiveSessionByTaskId.mockReturnValue({ id: 'session-1' });
    const pasteFailure = new PasteSubmitError('timeout', 'engine diagnostic');
    context.terminalSubmit.submitContent.mockRejectedValue(pasteFailure);

    const error = await rejection(send(context, 'task-1', 'review'));

    expect(error).toBeInstanceOf(RefusalError);
    expect(error.message).toBe('Paste timed out - the agent may be busy. Try again.');
    expect((error as Error & { cause?: unknown }).cause).toBe(pasteFailure);
  });

  it('lets a failure that is not the paste engine propagate unchanged', async () => {
    context.sessionManager.findLiveSessionByTaskId.mockReturnValue({ id: 'session-1' });
    const defect = new TypeError('boom');
    context.terminalSubmit.submitContent.mockRejectedValue(defect);

    const error = await rejection(send(context, 'task-1', 'review'));

    expect(error).toBe(defect);
    expect(error).not.toBeInstanceOf(RefusalError);
  });

  it('refuses when no project is open, before reading any library', async () => {
    context.currentProjectId = null;
    context.currentProjectPath = null;

    const error = await rejection(send(context, 'task-1', 'review'));

    expect(error).toBeInstanceOf(RefusalError);
    expect(error.message).toBe('No project is open');
    expect(context.boardConfigManager.getPromptEntriesForPath).not.toHaveBeenCalled();
  });

  it('refuses a task that does not exist and holds nothing', async () => {
    mocks.getTaskById.mockReturnValue(undefined);

    const error = await rejection(send(context, 'task-1', 'review'));

    expect(error.message).toBe('Task not found');
    expect(mocks.holdTaskMessage).not.toHaveBeenCalled();
  });

  it('uses the project the renderer stamped, not the one open now', async () => {
    await send(context, 'task-1', 'review', OTHER_ID);

    expect(mocks.getProjectRepos).toHaveBeenCalledWith(context, OTHER_ID);
    expect(mocks.holdTaskMessage).toHaveBeenCalledWith(context, {
      projectId: OTHER_ID,
      taskId: 'task-1',
      message: 'Line one\nLine two\nLine three',
      template: true,
    });
  });

  it.each([
    ['a prompt id that is no longer saved', 'deleted'],
    ['an empty prompt id', ''],
  ])('refuses %s and sends or holds nothing', async (_label, promptId) => {
    context.sessionManager.findLiveSessionByTaskId.mockReturnValue({ id: 'session-1' });

    const error = await rejection(send(context, 'task-1', promptId));

    expect(error).toBeInstanceOf(RefusalError);
    expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
    expect(mocks.holdTaskMessage).not.toHaveBeenCalled();
  });

  it('sends a starter nobody changed, in the UI language, when the project saved no prompts at all', async () => {
    context.boardConfigManager.getPromptEntriesForPath.mockReturnValue({ team: [], local: undefined });

    await expect(send(context, 'task-1', starterPromptId('review-board'))).resolves.toEqual({ outcome: 'held' });

    // The test catalog is English, so the translated starter reads as its English message.
    const message = (mocks.holdTaskMessage.mock.calls[0][1] as { message: string }).message;
    expect(message).toBe(englishText(PROMPT_STARTERS[0].message));
  });

  it('sends a starter the project changed with the changed text', async () => {
    context.boardConfigManager.getPromptEntriesForPath.mockReturnValue({
      team: [{ starter: 'review-board', message: 'Own review text' }],
      local: [],
    });

    await send(context, 'task-1', starterPromptId('review-board'));

    expect((mocks.holdTaskMessage.mock.calls[0][1] as { message: string }).message).toBe('Own review text');
  });

  it('pastes a live prompt with its task variables resolved: {{title}} is the task title, an unknown one is dropped', async () => {
    context.sessionManager.findLiveSessionByTaskId.mockReturnValue({ id: 'session-1' });

    await send(context, 'task-1', 'titled');

    expect(context.terminalSubmit.submitContent).toHaveBeenCalledWith('session-1', 'Look at Fix the login now. []', expect.anything());
  });

  it('holds the RAW message with template: true, so its variables resolve when the next agent starts', async () => {
    await send(context, 'task-1', 'titled');

    expect(mocks.holdTaskMessage).toHaveBeenCalledWith(context, {
      projectId: CURRENT_ID,
      taskId: 'task-1',
      message: 'Look at {{title}} now. [{{nope}}]',
      template: true,
    });
  });

  it('reads the old per-computer library as Personal prompts while the Personal file has no prompts key', async () => {
    context.boardConfigManager.getPromptEntriesForPath.mockReturnValue({ team: [], local: undefined });
    context.configManager.loadProjectOverrides.mockReturnValue({ boardPrompts: { custom: [{ id: 'old', name: 'Old', body: 'Saved before', icon: 'rocket' }] } });

    await send(context, 'task-1', 'old');

    expect((mocks.holdTaskMessage.mock.calls[0][1] as { message: string }).message).toBe('Saved before');
  });
});

describe('resolveSavedPromptMessage', () => {
  it('says which refusal applies: nothing picked, or a prompt that was deleted', () => {
    const context = createContext();

    expect(() => resolveSavedPromptMessage(context as never, CURRENT_PATH, undefined)).toThrow('Pick a saved prompt.');
    expect(() => resolveSavedPromptMessage(context as never, CURRENT_PATH, 'gone'))
      .toThrow('That prompt is no longer saved in this project.');
  });

  it('keeps its task variables in place, for the caller to resolve', () => {
    const context = createContext();

    expect(resolveSavedPromptMessage(context as never, CURRENT_PATH, 'titled')).toBe('Look at {{title}} now. [{{nope}}]');
  });

  it('normalizes every line ending to a newline', () => {
    const context = createContext();

    expect(resolveSavedPromptMessage(context as never, OTHER_PATH, 'review')).toBe('Line one\nLine two\nLine three');
  });
});

describe('sendBoardPromptToCommandTerminal', () => {
  let context: TestContext;

  beforeEach(() => {
    vi.clearAllMocks();
    context = createContext();
    mocks.agentGet.mockReturnValue(undefined);
    context.sessionManager.getSession.mockReturnValue({ id: 'terminal-1', transient: true, projectId: OTHER_ID });
  });

  it('reads the prompt from the terminal own project, never the current one', async () => {
    await expect(sendToTerminal(context, 'terminal-1', 'review')).resolves.toEqual({ outcome: 'sent' });

    expect(context.boardConfigManager.getPromptEntriesForPath).toHaveBeenCalledWith(OTHER_PATH);
    expect(context.boardConfigManager.getPromptEntriesForPath).not.toHaveBeenCalledWith(CURRENT_PATH);
    expect(context.terminalSubmit.submitContent).toHaveBeenCalledWith(
      'terminal-1',
      'Line one\nLine two\nLine three',
      expect.objectContaining({ origin: 'person', source: 'board-prompt', bracketed: true }),
    );
  });

  it.each([
    ['whose shell is not up', false, false],
    ['whose agent has not shown it started', true, true],
  ])('never holds: a terminal %s is refused as still starting', async (_label, writable, startPending) => {
    context.sessionManager.isWritable.mockReturnValue(writable);
    context.sessionManager.agentStartPending.mockReturnValue(startPending);

    const error = await rejection(sendToTerminal(context, 'terminal-1', 'review'));

    expect(error).toBeInstanceOf(RefusalError);
    expect(error.message).toBe('That Command Terminal is still starting. Try again in a moment.');
    expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
    expect(mocks.holdTaskMessage).not.toHaveBeenCalled();
  });

  it.each<[string, SessionFields | undefined]>([
    ['a session that is gone', undefined],
    ['a task session (not transient)', { id: 'terminal-1', projectId: OTHER_ID }],
    ['a workflow agent', { id: 'terminal-1', transient: true, workflowId: 'wf-1', projectId: OTHER_ID }],
    ['a shell pane', { id: 'terminal-1', transient: true, shellFor: { kind: 'task', taskId: 't' }, projectId: OTHER_ID }],
    ['a terminal with no project', { id: 'terminal-1', transient: true, projectId: null }],
    ['a terminal whose project is no longer registered', { id: 'terminal-1', transient: true, projectId: 'proj-gone' }],
  ])('refuses %s as no longer running and pastes nothing', async (_label, session) => {
    context.sessionManager.getSession.mockReturnValue(session);

    const error = await rejection(sendToTerminal(context, 'terminal-1', 'review'));

    expect(error).toBeInstanceOf(RefusalError);
    expect(error.message).toBe('That Command Terminal is no longer running.');
    expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
  });

  it('checks the ids the IPC handler passes unread: no session id is an ended terminal, no prompt id asks for one', async () => {
    const noSession = await rejection(sendToTerminal(context, 42 as unknown as string, 'review'));
    expect(noSession.message).toBe('That Command Terminal is no longer running.');
    expect(context.sessionManager.getSession).not.toHaveBeenCalled();

    const noPrompt = await rejection(sendToTerminal(context, 'terminal-1', undefined as unknown as string));
    expect(noPrompt.message).toBe('Pick a saved prompt.');
    expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
  });

  it('drops task variables, since a Command Terminal has no task', async () => {
    context.boardConfigManager.getPromptEntriesForPath.mockReturnValue({
      team: [{ id: 'titled', name: 'Titled', message: 'Look at {{title}} on {{branchName}}.' }],
      local: [],
    });

    await sendToTerminal(context, 'terminal-1', 'titled');

    expect(context.terminalSubmit.submitContent).toHaveBeenCalledWith('terminal-1', 'Look at on .', expect.anything());
  });

  it('refuses a prompt deleted from the terminal project before pasting', async () => {
    const error = await rejection(sendToTerminal(context, 'terminal-1', 'deleted'));

    expect(error.message).toBe('That prompt is no longer saved in this project.');
    expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
  });

  it('turns a paste engine failure into a refusal', async () => {
    context.terminalSubmit.submitContent.mockRejectedValue(new PasteSubmitError('aborted', 'engine diagnostic'));

    const error = await rejection(sendToTerminal(context, 'terminal-1', 'review'));

    expect(error).toBeInstanceOf(RefusalError);
    expect(error.message).toBe('Paste was cancelled.');
  });
});
