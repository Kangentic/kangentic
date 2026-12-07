/**
 * The PR sign-in store, driven through the real store with a hand-held
 * `git.prSignInsMissing`. It decides which PR pills tell the user to Connect a
 * host, so a lost or stale answer shows the wrong tip.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({ reportRendererFailure: vi.fn() }));
vi.mock('../../src/renderer/utils/renderer-failure', () => ({ reportRendererFailure: mocks.reportRendererFailure }));

type Answer = Record<string, string | null>;
const prSignInsMissing = vi.fn<(prUrls: string[]) => Promise<Answer>>();
(globalThis as Record<string, unknown>).window = { electronAPI: { git: { prSignInsMissing } } };

const { usePrSignInStore, PR_SIGN_IN_ASK_LIMIT } = await import('../../src/renderer/stores/pr-sign-in-store');

interface Deferred {
  promise: Promise<Answer>;
  resolve: (value: Answer) => void;
  reject: (reason: Error) => void;
}

function deferred(): Deferred {
  let resolve: (value: Answer) => void = () => undefined;
  let reject: (reason: Error) => void = () => undefined;
  const promise = new Promise<Answer>((settle, fail) => { resolve = settle; reject = fail; });
  return { promise, resolve, reject };
}

/** Let queued microtasks and promise continuations run. */
async function flush(): Promise<void> {
  for (let turn = 0; turn < 5; turn++) await Promise.resolve();
}

const URL_A = 'https://bitbucket.org/ws/repo/pull-requests/1';
const URL_B = 'https://bitbucket.org/ws/repo/pull-requests/2';

beforeEach(() => {
  prSignInsMissing.mockReset();
  mocks.reportRendererFailure.mockReset();
  usePrSignInStore.setState({ missingByUrl: {}, pendingUrls: [], askInFlight: {}, askCount: 0 });
});

describe('request', () => {
  it('sends the links asked in one tick as one batch, and never a link already asked or in flight', async () => {
    prSignInsMissing.mockResolvedValue({ [URL_A]: 'Bitbucket' });
    const { request } = usePrSignInStore.getState();

    request(URL_A);
    request(URL_B);
    request(URL_A);
    await flush();

    expect(prSignInsMissing).toHaveBeenCalledTimes(1);
    expect(prSignInsMissing).toHaveBeenCalledWith([URL_A, URL_B]);
    expect(usePrSignInStore.getState().missingByUrl).toEqual({ [URL_A]: 'Bitbucket', [URL_B]: null });

    // Answered links are not asked again.
    request(URL_A);
    request(URL_B);
    await flush();
    expect(prSignInsMissing).toHaveBeenCalledTimes(1);
  });

  it('does not send a link whose ask is still in flight', async () => {
    const pending = deferred();
    prSignInsMissing.mockReturnValue(pending.promise);

    usePrSignInStore.getState().request(URL_A);
    await flush();
    usePrSignInStore.getState().request(URL_A);
    await flush();

    expect(prSignInsMissing).toHaveBeenCalledTimes(1);
    pending.resolve({});
    await flush();
  });

  it('ignores an empty link', async () => {
    usePrSignInStore.getState().request('');
    await flush();
    expect(prSignInsMissing).not.toHaveBeenCalled();
  });
});

describe('a failed ask', () => {
  it('leaves the link unanswered, reports it, and a later recheck asks again', async () => {
    prSignInsMissing.mockRejectedValueOnce(new Error('ipc down'));
    usePrSignInStore.getState().request(URL_A);
    await flush();

    const afterFailure = usePrSignInStore.getState();
    expect(afterFailure.missingByUrl).toEqual({});
    expect(afterFailure.askInFlight).toEqual({});
    expect(mocks.reportRendererFailure).toHaveBeenCalledTimes(1);

    prSignInsMissing.mockResolvedValueOnce({ [URL_A]: 'Bitbucket' });
    usePrSignInStore.getState().recheck(URL_A);
    await flush();

    expect(prSignInsMissing).toHaveBeenCalledTimes(2);
    expect(usePrSignInStore.getState().missingByUrl[URL_A]).toBe('Bitbucket');
  });
});

describe('out-of-order answers', () => {
  it('does not let a slow older ask overwrite a newer recheck answer', async () => {
    const slow = deferred();
    prSignInsMissing.mockReturnValueOnce(slow.promise);
    usePrSignInStore.getState().request(URL_A);
    await flush();

    // A newer ask for the same link takes over: loadSignIns re-asks every link seen.
    usePrSignInStore.setState({ missingByUrl: { [URL_A]: null } });
    prSignInsMissing.mockResolvedValueOnce({ [URL_A]: 'Bitbucket' });
    await usePrSignInStore.getState().loadSignIns();
    expect(usePrSignInStore.getState().missingByUrl[URL_A]).toBe('Bitbucket');

    // The older ask lands last and says the opposite.
    slow.resolve({ [URL_A]: null });
    await flush();

    expect(usePrSignInStore.getState().missingByUrl[URL_A]).toBe('Bitbucket');
    expect(usePrSignInStore.getState().askInFlight).toEqual({});
  });
});

describe('recheck', () => {
  it('is skipped while an ask for the link is in flight', async () => {
    const pending = deferred();
    prSignInsMissing.mockReturnValue(pending.promise);
    usePrSignInStore.getState().request(URL_A);
    await flush();

    usePrSignInStore.getState().recheck(URL_A);
    await flush();

    expect(prSignInsMissing).toHaveBeenCalledTimes(1);
    pending.resolve({});
    await flush();
  });

  it('asks again once the earlier answer is stored', async () => {
    prSignInsMissing.mockResolvedValueOnce({ [URL_A]: null });
    usePrSignInStore.getState().request(URL_A);
    await flush();

    prSignInsMissing.mockResolvedValueOnce({ [URL_A]: 'Bitbucket' });
    usePrSignInStore.getState().recheck(URL_A);
    await flush();

    expect(prSignInsMissing).toHaveBeenCalledTimes(2);
    expect(usePrSignInStore.getState().missingByUrl[URL_A]).toBe('Bitbucket');
  });
});

describe('batch limit', () => {
  it('sends more than the limit in chunks of at most the limit', async () => {
    prSignInsMissing.mockResolvedValue({});
    const links = Array.from({ length: PR_SIGN_IN_ASK_LIMIT * 2 + 3 }, (_, index) => `https://bitbucket.org/ws/repo/pull-requests/${index + 1}`);
    usePrSignInStore.setState({ missingByUrl: Object.fromEntries(links.map((link) => [link, null])) });

    await usePrSignInStore.getState().loadSignIns();

    const sizes = prSignInsMissing.mock.calls.map((call) => call[0].length).sort((first, second) => second - first);
    expect(sizes).toEqual([PR_SIGN_IN_ASK_LIMIT, PR_SIGN_IN_ASK_LIMIT, 3]);
    expect(PR_SIGN_IN_ASK_LIMIT).toBe(500);
    expect(prSignInsMissing.mock.calls.flatMap((call) => call[0]).sort()).toEqual([...links].sort());
  });
});

describe('an unchanged answer', () => {
  it('keeps the same missingByUrl object', async () => {
    prSignInsMissing.mockResolvedValue({ [URL_A]: 'Bitbucket' });
    usePrSignInStore.getState().request(URL_A);
    await flush();
    const stored = usePrSignInStore.getState().missingByUrl;

    await usePrSignInStore.getState().loadSignIns();

    expect(prSignInsMissing).toHaveBeenCalledTimes(2);
    expect(usePrSignInStore.getState().missingByUrl).toBe(stored);
  });
});

describe('loadSignIns', () => {
  it('re-asks every link seen and resolves after the answers are stored', async () => {
    prSignInsMissing.mockResolvedValueOnce({ [URL_A]: null, [URL_B]: null });
    usePrSignInStore.getState().request(URL_A);
    usePrSignInStore.getState().request(URL_B);
    await flush();

    prSignInsMissing.mockResolvedValueOnce({ [URL_A]: 'Bitbucket', [URL_B]: 'Bitbucket' });
    await usePrSignInStore.getState().loadSignIns();

    expect(prSignInsMissing).toHaveBeenLastCalledWith([URL_A, URL_B]);
    expect(usePrSignInStore.getState().missingByUrl).toEqual({ [URL_A]: 'Bitbucket', [URL_B]: 'Bitbucket' });
  });

  it('asks nothing when no link was seen', async () => {
    await usePrSignInStore.getState().loadSignIns();
    expect(prSignInsMissing).not.toHaveBeenCalled();
  });
});
