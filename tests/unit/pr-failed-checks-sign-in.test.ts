/**
 * The Changes panel's checks read when the host needs a sign-in: a
 * PRSignInRequiredError answers with no checks and the server to connect, while
 * every other resolver error (including its own parent class) still rejects.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const hoisted = vi.hoisted(() => ({
  listPRChecks: vi.fn<(...callArguments: unknown[]) => Promise<unknown>>(),
}));

vi.mock('../../src/main/pr/pr-registry', async () => {
  const errors = await vi.importActual<typeof import('../../src/main/pr/shared/pr-errors')>('../../src/main/pr/shared/pr-errors');
  return {
    listPRChecks: hoisted.listPRChecks,
    fetchPRCheckLog: vi.fn(),
    PRSignInRequiredError: errors.PRSignInRequiredError,
  };
});
vi.mock('../../src/main/held-messages/held-messages', () => ({ holdTaskMessage: vi.fn() }));
vi.mock('../../src/main/agent/agent-registry', () => ({ agentRegistry: { get: () => undefined } }));
vi.mock('../../src/main/ipc/helpers/project-repos', () => ({
  getProjectRepos: () => ({
    tasks: {
      getById: () => ({ id: 'task-1', pr_number: 12, pr_url: 'https://github.com/other-org/other-repo/pull/12', worktree_path: null }),
    },
  }),
  resolveProjectContext: () => ({ projectId: 'proj-1', projectPath: '/repo' }),
}));

const { listTaskPrChecks } = await import('../../src/main/pr/failed-checks-delivery');
const errors = await import('../../src/main/pr/shared/pr-errors');

const context = {} as Parameters<typeof listTaskPrChecks>[0];

beforeEach(() => {
  hoisted.listPRChecks.mockReset();
});

describe('listTaskPrChecks', () => {
  // #1369: the URL says which repository the number is in. Without it the panel
  // lists the checks of this repository's PR of the same number.
  it('reads the checks with the task PR URL beside its number', async () => {
    hoisted.listPRChecks.mockResolvedValue(null);
    await listTaskPrChecks(context, 'task-1');
    expect(hoisted.listPRChecks).toHaveBeenCalledWith('/repo', 12, 'https://github.com/other-org/other-repo/pull/12');
  });

  it('answers a sign-in the host needs with no checks and the server to connect', async () => {
    hoisted.listPRChecks.mockRejectedValue(new errors.PRSignInRequiredError('gitlab.com'));
    await expect(listTaskPrChecks(context, 'task-1')).resolves.toEqual({
      checks: [], checksPageUrl: null, signInRequired: { host: 'gitlab.com' },
    });
  });

  it('still rejects a plain unavailable resolver, which is the parent of the sign-in error', async () => {
    const unavailable = new errors.PRResolverUnavailableError('gh is not installed');
    hoisted.listPRChecks.mockRejectedValue(unavailable);
    await expect(listTaskPrChecks(context, 'task-1')).rejects.toBe(unavailable);
  });

  it('still rejects a transient resolver failure', async () => {
    const transient = new errors.PRResolverTransientError('network down');
    hoisted.listPRChecks.mockRejectedValue(transient);
    await expect(listTaskPrChecks(context, 'task-1')).rejects.toBe(transient);
  });
});
