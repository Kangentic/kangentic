/**
 * The `git:prSignInsMissing` handler: the renderer's pill store sends it a list of
 * PR links, and main must never trust that list's shape or size. A non-array
 * answers nothing, junk entries are dropped, and no more than 500 links reach the
 * connectors. Runs the real registration with only the connector read stood in.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcContext } from '../../src/main/ipc/ipc-context';

const hoisted = vi.hoisted(() => {
  const registered = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  return {
    registered,
    ipcMain: {
      handle: (channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) => { registered.set(channel, listener); },
      on: () => undefined,
    },
    pullRequestSignInsMissing: vi.fn(async (_links: string[]): Promise<Record<string, string>> => ({})),
  };
});

vi.mock('electron', () => ({ ipcMain: hoisted.ipcMain }));
vi.mock('../../src/main/pr/pr-registry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/pr/pr-registry')>()),
  pullRequestSignInsMissing: hoisted.pullRequestSignInsMissing,
}));
vi.mock('../../src/main/pop-out/window-broadcast', () => ({ broadcast: vi.fn() }));
vi.mock('../../src/main/retrieval/retrieval-client', () => ({ retrievalClient: { call: vi.fn(async () => new Map()) } }));

const { registerGitDiffHandlers } = await import('../../src/main/ipc/handlers/git-diff');
const { IPC } = await import('../../src/shared/ipc-channels');

const context = {
  configManager: {
    load: () => ({ knowledgeGraph: { indexingEnabled: false } }),
    getEffectiveConfig: () => ({ git: { defaultBaseBranch: 'main' } }),
  },
  diffWatcher: { subscribe: vi.fn() },
} as unknown as IpcContext;

beforeAll(() => {
  registerGitDiffHandlers(context);
});

beforeEach(() => {
  hoisted.pullRequestSignInsMissing.mockClear();
});

async function ask(payload: unknown): Promise<unknown> {
  const listener = hoisted.registered.get(IPC.GIT_PR_SIGN_INS_MISSING);
  if (!listener) throw new Error('git:prSignInsMissing was not registered');
  return listener({}, payload);
}

describe('git:prSignInsMissing', () => {
  it.each([undefined, null, 'https://bitbucket.org/ws/repo/pull-requests/1', { 0: 'x', length: 1 }, 7])(
    'answers an empty map and reads nothing for a non-array (%j)',
    async (payload) => {
      await expect(ask(payload)).resolves.toEqual({});
      expect(hoisted.pullRequestSignInsMissing).not.toHaveBeenCalled();
    },
  );

  it('drops non-string and empty entries and passes the rest through, in order', async () => {
    hoisted.pullRequestSignInsMissing.mockResolvedValueOnce({ 'https://a.example/1': 'Bitbucket' });
    const answer = await ask(['https://a.example/1', '', 5, null, { url: 'x' }, ['nested'], 'https://a.example/2']);
    expect(hoisted.pullRequestSignInsMissing).toHaveBeenCalledWith(['https://a.example/1', 'https://a.example/2']);
    expect(answer).toEqual({ 'https://a.example/1': 'Bitbucket' });
  });

  it('passes at most 500 links to the connectors', async () => {
    const links = Array.from({ length: 700 }, (_unused, index) => `https://a.example/${index}`);
    await ask(links);
    const [passed] = hoisted.pullRequestSignInsMissing.mock.calls[0];
    expect(passed).toHaveLength(500);
    expect(passed[0]).toBe('https://a.example/0');
    expect(passed[499]).toBe('https://a.example/499');
  });

  it('counts the limit after the junk is dropped', async () => {
    const junk = Array.from({ length: 300 }, () => 0);
    const links = Array.from({ length: 600 }, (_unused, index) => `https://a.example/${index}`);
    await ask([...junk, ...links]);
    const [passed] = hoisted.pullRequestSignInsMissing.mock.calls[0];
    expect(passed).toHaveLength(500);
    expect(passed[0]).toBe('https://a.example/0');
  });
});
