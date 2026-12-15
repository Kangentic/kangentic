/**
 * The phone's Pull request section, from the request a phone sends to what
 * reaches it and the agent. Every case goes through the real router and the
 * real registration, with the real delivery (`failed-checks-delivery.ts`)
 * underneath. Only the pull request's host, the agent's terminal and the
 * database are stood in for.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { CapabilityRequestMessage, CapabilityResponseMessage, CapabilityVerb, JsonValue } from '@kangentic/protocol';
import type { PRCheck } from '../../../src/shared/types';

const hoisted = vi.hoisted(() => ({
  listPRChecks: vi.fn<(...callArguments: unknown[]) => Promise<unknown>>(),
  fetchPRCheckLog: vi.fn<(...callArguments: unknown[]) => Promise<string | null>>(),
  holdTaskMessage: vi.fn<(...callArguments: unknown[]) => unknown>(),
  getProjectRepos: vi.fn<(...callArguments: unknown[]) => unknown>(),
  tasks: new Map<string, Record<string, unknown>>(),
}));

vi.mock('../../../src/main/pr/pr-registry', async () => ({
  ...(await vi.importActual<object>('../../../src/main/pr/shared/pr-errors')),
  listPRChecks: hoisted.listPRChecks,
  fetchPRCheckLog: hoisted.fetchPRCheckLog,
}));
vi.mock('../../../src/main/held-messages/held-messages', () => ({ holdTaskMessage: hoisted.holdTaskMessage }));
vi.mock('../../../src/main/agent/agent-registry', () => ({ agentRegistry: { get: () => undefined } }));
vi.mock('../../../src/main/ipc/helpers/project-repos', () => ({
  getProjectRepos: hoisted.getProjectRepos,
  resolveProjectContext: (_context: unknown, projectId: string | null) => ({ projectId: projectId ?? 'the-open-project', projectPath: '/repo' }),
}));

// The verbs this file does not drive, as handlers-registration.test.ts mocks them.
vi.mock('../../../src/main/mobile-bridge/handlers/read-stream', () => ({ handleReadStream: vi.fn() }));
vi.mock('../../../src/main/mobile-bridge/handlers/read-board', () => ({ handleReadBoard: vi.fn() }));
vi.mock('../../../src/main/mobile-bridge/handlers/move-task', () => ({ handleMoveTask: vi.fn() }));
vi.mock('../../../src/main/mobile-bridge/handlers/interactive-terminal', () => ({ handleInteractiveTerminal: vi.fn() }));
vi.mock('../../../src/main/mobile-bridge/handlers/answer-permission-prompt', () => ({ handleAnswerPermissionPrompt: vi.fn() }));
vi.mock('../../../src/main/mobile-bridge/handlers/board-tool', () => ({ handleBoardTool: vi.fn() }));
vi.mock('../../../src/main/mobile-bridge/handlers/register-push', () => ({ handleRegisterPush: vi.fn() }));
vi.mock('../../../src/main/mobile-bridge/handlers/start-session', () => ({ handleStartSession: vi.fn() }));
vi.mock('../../../src/main/mobile-bridge/handlers/pause-session', () => ({ handlePauseSession: vi.fn() }));
vi.mock('../../../src/main/mobile-bridge/handlers/command-terminal', () => ({ handleCommandTerminal: vi.fn() }));
vi.mock('../../../src/main/mobile-bridge/handlers/upload-attachment', () => ({ handleUploadAttachment: vi.fn() }));

import { MOBILE_VIEW_VERBS } from '@kangentic/protocol';
import { registerCapabilityHandlers, type CapabilityHandlerDeps } from '../../../src/main/mobile-bridge/handlers';
import { CapabilityRouter, mobileVerbReporter } from '../../../src/main/mobile-bridge/capability-router';
import { resetPullRequestChecksForTest } from '../../../src/main/mobile-bridge/handlers/pull-request-checks';
import { sendFailedPrChecks } from '../../../src/main/pr/failed-checks-delivery';
import { PRResolverTransientError, PRResolverUnavailableError, PRSignInRequiredError } from '../../../src/main/pr/shared/pr-errors';
import type { BridgeSession } from '../../../src/main/mobile-bridge/session/bridge-session';
import { SubscriptionRegistry } from '../../../src/main/mobile-bridge/session/subscription-registry';
import type { IpcContext } from '../../../src/main/ipc/ipc-context';

const PR_URL = 'https://github.com/owner/repo/pull/38';
const SECRET_LOG = '##[error]token sk-live-in-the-log';

const check = (id: string, overrides: Partial<PRCheck> = {}): PRCheck =>
  ({ id, name: `Check ${id}`, group: 'CI', url: `https://ci/${id}`, status: 'failed', hasLog: true, ...overrides });

const taskRow = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'task-1', pr_number: 38, pr_url: PR_URL, pr_state: 'open', pr_merge_readiness: 'conflicting', base_branch: 'main', worktree_path: '/worktrees/t1', ...overrides,
});

/** A desktop with one known project, and an agent running on every task unless `running` is false. */
function desktop({ running = true }: { running?: boolean } = {}) {
  const submitContent = vi.fn(async (..._callArguments: unknown[]): Promise<void> => undefined);
  const context = {
    projectRepo: { getById: (id: string) => (id === 'proj-1' ? { id, path: '/repo' } : undefined) },
    sessionManager: {
      findLiveSessionByTaskId: () => (running ? { id: 'session-1' } : undefined),
      isWritable: () => running,
      agentStartPending: () => false,
      getSessionAgentName: () => 'claude',
    },
    terminalSubmit: { submitContent },
  } as unknown as IpcContext;
  const subscriptions = new SubscriptionRegistry();
  const diffWatcher = { subscribe: vi.fn(), unsubscribe: vi.fn() };
  const router = new CapabilityRouter();
  registerCapabilityHandlers(router, { context, diffWatcher, getSubscriptions: () => subscriptions } as unknown as CapabilityHandlerDeps);

  const dispatch = (verb: CapabilityVerb, payload: JsonValue, capabilities: readonly CapabilityVerb[]): Promise<CapabilityResponseMessage> => {
    const request: CapabilityRequestMessage = { type: 'capability-request', requestId: 'req-1', verb, payload };
    return router.dispatch(request, { deviceId: 'device-1', capabilities: new Set(capabilities), relayDialId: null } as unknown as BridgeSession);
  };
  return {
    context,
    submitContent,
    subscriptions,
    diffWatcher,
    read: (overrides: Record<string, JsonValue> = {}) =>
      dispatch('read-diff', { action: 'pull-request-checks', taskId: 'task-1', projectId: 'proj-1', ...overrides }, MOBILE_VIEW_VERBS),
    send: (overrides: Record<string, JsonValue> = {}, capabilities: readonly CapabilityVerb[] = ['send-user-message']) =>
      dispatch('send-user-message', { action: 'pull-request-problems', taskId: 'task-1', projectId: 'proj-1', ...overrides }, capabilities),
  };
}

beforeEach(() => {
  resetPullRequestChecksForTest();
  hoisted.tasks = new Map([['task-1', taskRow()]]);
  hoisted.getProjectRepos.mockReset().mockImplementation(() => ({ tasks: { getById: (id: string) => hoisted.tasks.get(id) } }));
  hoisted.listPRChecks.mockReset().mockResolvedValue({
    checks: [check('1'), check('2', { group: null }), check('3', { status: 'passed' })],
    checksPageUrl: `${PR_URL}/checks`,
  });
  hoisted.fetchPRCheckLog.mockReset().mockResolvedValue(SECRET_LOG);
  hoisted.holdTaskMessage.mockReset().mockReturnValue({ status: 'held', displayId: 7, rowId: 'held-1' });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('reading a pull request\'s checks', () => {
  it('gives a View only phone each check, with no log and no word of one', async () => {
    const { read, subscriptions, diffWatcher } = desktop();
    const response = await read();
    expect(response).toEqual({
      type: 'capability-response',
      requestId: 'req-1',
      ok: true,
      payload: {
        pullRequestChecks: {
          checks: [
            { id: '1', name: 'Check 1', group: 'CI', url: 'https://ci/1', status: 'failed' },
            { id: '2', name: 'Check 2', group: null, url: 'https://ci/2', status: 'failed' },
            { id: '3', name: 'Check 3', group: 'CI', url: 'https://ci/3', status: 'passed' },
          ],
          checksPageUrl: `${PR_URL}/checks`,
        },
      },
    });
    expect(hoisted.fetchPRCheckLog).not.toHaveBeenCalled();
    // The diff watch is the Changes view's own, and a read of the checks leaves it alone.
    expect(subscriptions.keys()).toEqual([]);
    expect(diffWatcher.subscribe).not.toHaveBeenCalled();
  });

  it('answers null for a task with no pull request, and for a host that lists no checks', async () => {
    const { read } = desktop();
    hoisted.listPRChecks.mockResolvedValue(null);
    expect((await read()).payload).toEqual({ pullRequestChecks: null });
    hoisted.listPRChecks.mockClear();
    hoisted.tasks.set('task-1', taskRow({ pr_number: null, pr_url: null }));
    expect((await read()).payload).toEqual({ pullRequestChecks: null });
    expect(hoisted.listPRChecks).not.toHaveBeenCalled();
  });

  it('names the host that needs a sign-in', async () => {
    hoisted.listPRChecks.mockRejectedValue(new PRSignInRequiredError('gitlab.example.com'));
    expect((await desktop().read()).payload)
      .toEqual({ pullRequestChecks: { checks: [], checksPageUrl: null, signInRequired: { host: 'gitlab.example.com' } } });
  });

  it('refuses a project or task the desktop does not know, opening no database for the project', async () => {
    const { read } = desktop();
    expect(await read({ projectId: '../elsewhere' })).toMatchObject({ ok: false, error: 'No such project: ../elsewhere' });
    expect(hoisted.getProjectRepos).not.toHaveBeenCalled();
    expect(await read({ taskId: 'gone' })).toMatchObject({ ok: false, error: 'No such task: gone' });
    expect(hoisted.listPRChecks).not.toHaveBeenCalled();
  });

  it.each([
    ['could not run', new PRResolverUnavailableError('gh: To get started with GitHub CLI, please run: gh auth login')],
    ['failed for now', new PRResolverTransientError('gh: HTTP 502 at C:\\Users\\dev\\repo')],
  ])('gives the phone a fixed line when the host\'s CLI %s, never its output', async (_why, failure) => {
    hoisted.listPRChecks.mockRejectedValue(failure);
    const { read, send } = desktop();
    for (const response of [await read(), await send()]) {
      expect(response).toMatchObject({ ok: false, error: "The desktop couldn't read this pull request's checks." });
    }
  });

  it('asks the host once for reads inside 10 seconds, even two at once, then again', async () => {
    vi.useFakeTimers();
    const { read } = desktop();
    await Promise.all([read(), read()]);
    vi.advanceTimersByTime(9_999);
    await read();
    expect(hoisted.listPRChecks).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    await read();
    expect(hoisted.listPRChecks).toHaveBeenCalledTimes(2);
  });

  it('counts the 10 seconds from the answer, so a slow host is not asked twice at once', async () => {
    vi.useFakeTimers();
    let answer: (listed: unknown) => void = () => undefined;
    hoisted.listPRChecks.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    const { read } = desktop();
    const first = read();
    await vi.advanceTimersByTimeAsync(14_000);
    const second = read();
    answer({ checks: [], checksPageUrl: null });
    await Promise.all([first, second]);
    expect(hoisted.listPRChecks).toHaveBeenCalledTimes(1);
  });

  it('reads again at once after a failure', async () => {
    const { read } = desktop();
    hoisted.listPRChecks.mockRejectedValueOnce(new PRResolverTransientError('offline'));
    expect((await read()).ok).toBe(false);
    expect((await read()).ok).toBe(true);
    expect(hoisted.listPRChecks).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['relinked to another number', { pr_number: 39 }],
    ['merged', { pr_state: 'merged' }],
    ['readiness changed', { pr_merge_readiness: 'ready' }],
  ])('reads again at once when the pull request is %s', async (_why, change) => {
    const { read } = desktop();
    await read();
    hoisted.tasks.set('task-1', taskRow(change));
    await read();
    expect(hoisted.listPRChecks).toHaveBeenCalledTimes(2);
  });

  it('keeps one task\'s checks from another\'s', async () => {
    const { read } = desktop();
    hoisted.tasks.set('task-2', taskRow({ id: 'task-2' }));
    await read();
    await read({ taskId: 'task-2' });
    expect(hoisted.listPRChecks).toHaveBeenCalledTimes(2);
  });
});

describe('sending a pull request\'s problems to the agent', () => {
  it('types what the desktop\'s button types for a conflict and two failed checks, and no log reaches the phone', async () => {
    const { send, context, submitContent } = desktop();
    await sendFailedPrChecks(context, 'task-1', 'proj-1');
    const fromTheDesktop = submitContent.mock.calls[0];
    submitContent.mockClear();

    const response = await send();
    expect(response).toMatchObject({ ok: true, payload: { outcome: 'sent', count: 3 } });
    expect(submitContent.mock.calls).toEqual([fromTheDesktop]);
    expect(String(fromTheDesktop[1])).toContain('PR #38 conflicts with main and has 2 failed checks.');
    expect(String(fromTheDesktop[1])).toContain(SECRET_LOG);
    expect(JSON.stringify(response)).not.toContain(SECRET_LOG);
  });

  it('holds the message when no agent is running', async () => {
    const { send, context, submitContent } = desktop({ running: false });
    expect(await send()).toMatchObject({ ok: true, payload: { outcome: 'held', count: 3 } });
    expect(submitContent).not.toHaveBeenCalled();
    expect(hoisted.holdTaskMessage).toHaveBeenCalledWith(context, expect.objectContaining({ projectId: 'proj-1', taskId: 'task-1' }));
  });

  it('refuses a phone that may read the checks but not message an agent, before anything is listed or typed', async () => {
    const { send, read, submitContent } = desktop();
    expect(await send({}, MOBILE_VIEW_VERBS)).toMatchObject({ ok: false, code: 'not-granted' });
    expect(hoisted.listPRChecks).not.toHaveBeenCalled();
    expect(submitContent).not.toHaveBeenCalled();
    expect(hoisted.holdTaskMessage).not.toHaveBeenCalled();
    expect((await read()).ok).toBe(true);
  });

  it('answers the desktop\'s own sentence when there is nothing to send, and reports no defect', async () => {
    const report = vi.spyOn(mobileVerbReporter, 'report');
    const { send, submitContent } = desktop();

    hoisted.tasks.set('task-1', taskRow({ pr_number: null }));
    expect(await send()).toMatchObject({ ok: false, error: 'This task has no pull request' });

    hoisted.tasks.set('task-1', taskRow({ pr_merge_readiness: 'ready' }));
    hoisted.listPRChecks.mockResolvedValue({ checks: [check('1', { status: 'passed' })], checksPageUrl: null });
    expect(await send()).toMatchObject({ ok: false, error: 'Nothing on this pull request needs fixing' });

    hoisted.tasks.delete('task-1');
    expect(await send()).toMatchObject({ ok: false, error: 'Task not found' });

    expect(submitContent).not.toHaveBeenCalled();
    // The router hands every throw to the reporter, which skips a refusal.
    expect(report.mock.results.map((result) => result.value)).toEqual([false, false, false]);
  });

  it('refuses a project the desktop does not know, never falling back to the open one', async () => {
    const { send, submitContent } = desktop();
    expect(await send({ projectId: 'ghost' })).toMatchObject({ ok: false, error: 'No such project: ghost' });
    expect(hoisted.getProjectRepos).not.toHaveBeenCalled();
    expect(submitContent).not.toHaveBeenCalled();
  });

  it('says which host to connect when the desktop holds no sign-in for it', async () => {
    hoisted.listPRChecks.mockRejectedValue(new PRSignInRequiredError('gitlab.example.com'));
    expect(await desktop().send()).toMatchObject({ ok: false, error: 'Connect gitlab.example.com in Backlog > Import Tasks.' });
  });

  it('types once for a tap repeated while the first is on its way, and again for one after it', async () => {
    const { send, submitContent } = desktop();
    const [first, second] = await Promise.all([send(), send()]);
    expect(submitContent).toHaveBeenCalledTimes(1);
    expect(second.payload).toEqual(first.payload);
    await send();
    expect(submitContent).toHaveBeenCalledTimes(2);
  });

  it('sends again after a send that failed', async () => {
    const { send, submitContent } = desktop();
    hoisted.listPRChecks.mockRejectedValueOnce(new PRResolverTransientError('offline'));
    expect((await send()).ok).toBe(false);
    expect((await send()).ok).toBe(true);
    expect(submitContent).toHaveBeenCalledTimes(1);
  });
});
