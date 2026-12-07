/**
 * The "is this Bitbucket Data Center" probe. It decides which pasted links open
 * Connect Bitbucket: a probe that says yes to Jira would ask for a Bitbucket
 * token for a Jira host, and a cache that kept a 503 would never find a server
 * that recovers.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { clearBitbucketProbeCache, probeBitbucketServer } from '../../src/main/boards/adapters/bitbucket/instance';

interface Route {
  status: number;
  body?: unknown;
}

const BASE = 'https://bitbucket.example.com';
const PROPERTIES_URL = `${BASE}/rest/api/1.0/application-properties`;
const DATA_CENTER_ANSWER: Route = {
  status: 200,
  body: { version: '8.19.4', buildNumber: '8019004', displayName: 'Bitbucket' },
};

/** A fetch that answers each URL from `routes`, 404 for anything else, and records what was asked. */
function fakeFetch(routes: Record<string, Route | 'network'>) {
  const asked: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    asked.push(url);
    const route = routes[url];
    if (route === 'network') {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    }
    const answer = route ?? { status: 404, body: 'Not Found' };
    const text = typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body ?? {});
    return new Response(text, { status: answer.status });
  }) as typeof fetch;
  return { fetchImpl, asked };
}

beforeEach(() => clearBitbucketProbeCache());

describe('probeBitbucketServer', () => {
  it('never asks bitbucket.org', async () => {
    const { fetchImpl, asked } = fakeFetch({});
    expect(await probeBitbucketServer('https://bitbucket.org', fetchImpl)).toEqual({ kind: 'cloud', base: 'https://bitbucket.org' });
    expect(asked).toEqual([]);
  });

  it('knows a Data Center server by its application-properties answer', async () => {
    const { fetchImpl, asked } = fakeFetch({ [PROPERTIES_URL]: DATA_CENTER_ANSWER });
    expect(await probeBitbucketServer(BASE, fetchImpl)).toEqual({ kind: 'datacenter', base: BASE });
    expect(asked).toEqual([PROPERTIES_URL]);
  });

  it('knows an older server that names itself Stash', async () => {
    const { fetchImpl } = fakeFetch({ [PROPERTIES_URL]: { status: 200, body: { version: '4.14.0', displayName: 'Stash' } } });
    expect(await probeBitbucketServer(BASE, fetchImpl)).toEqual({ kind: 'datacenter', base: BASE });
  });

  it('refuses another Atlassian product that answers the same route with its own name', async () => {
    const { fetchImpl } = fakeFetch({ [PROPERTIES_URL]: { status: 200, body: { version: '9.12.1', displayName: 'Jira' } } });
    expect(await probeBitbucketServer(BASE, fetchImpl)).toEqual({ kind: 'not-bitbucket' });
  });

  it('refuses an answer named Bitbucket whose version is not a string', async () => {
    const { fetchImpl } = fakeFetch({ [PROPERTIES_URL]: { status: 200, body: { version: 8, displayName: 'Bitbucket' } } });
    expect(await probeBitbucketServer(BASE, fetchImpl)).toEqual({ kind: 'not-bitbucket' });
  });

  it('refuses a 404, as github.com answers', async () => {
    const { fetchImpl } = fakeFetch({});
    expect(await probeBitbucketServer(BASE, fetchImpl)).toEqual({ kind: 'not-bitbucket' });
  });

  it('refuses a 200 that is a web page, not JSON', async () => {
    const { fetchImpl } = fakeFetch({ [PROPERTIES_URL]: { status: 200, body: '<html>Sign in</html>' } });
    expect(await probeBitbucketServer(BASE, fetchImpl)).toEqual({ kind: 'not-bitbucket' });
  });

  it('refuses a 200 whose JSON is not an object', async () => {
    const { fetchImpl } = fakeFetch({ [PROPERTIES_URL]: { status: 200, body: null } });
    expect(await probeBitbucketServer(BASE, fetchImpl)).toEqual({ kind: 'not-bitbucket' });
  });

  it('reports a server that does not answer as unreachable, with its errno', async () => {
    const { fetchImpl } = fakeFetch({ [PROPERTIES_URL]: 'network' });
    expect(await probeBitbucketServer(BASE, fetchImpl)).toEqual({ kind: 'unreachable', detail: 'ENOTFOUND' });
  });

  it('throws an error that is not a network failure instead of calling the server unreachable', async () => {
    const fetchImpl = (async () => {
      throw new RangeError('a defect');
    }) as typeof fetch;
    await expect(probeBitbucketServer(BASE, fetchImpl)).rejects.toBeInstanceOf(RangeError);
  });
});

describe('probe cache', () => {
  it('asks a Data Center server once', async () => {
    const { fetchImpl, asked } = fakeFetch({ [PROPERTIES_URL]: DATA_CENTER_ANSWER });
    expect(await probeBitbucketServer(BASE, fetchImpl)).toEqual({ kind: 'datacenter', base: BASE });
    expect(await probeBitbucketServer(BASE, fetchImpl)).toEqual({ kind: 'datacenter', base: BASE });
    expect(asked).toHaveLength(1);
  });

  it('keeps a not-Bitbucket 404 answer too', async () => {
    const { fetchImpl, asked } = fakeFetch({});
    expect(await probeBitbucketServer(BASE, fetchImpl)).toEqual({ kind: 'not-bitbucket' });
    expect(await probeBitbucketServer(BASE, fetchImpl)).toEqual({ kind: 'not-bitbucket' });
    expect(asked).toHaveLength(1);
  });

  it.each([408, 429, 502, 503])('does not keep a %i, so a server that recovers is found', async (status) => {
    const routes: Record<string, Route> = { [PROPERTIES_URL]: { status, body: 'try later' } };
    const { fetchImpl, asked } = fakeFetch(routes);
    expect(await probeBitbucketServer(BASE, fetchImpl)).toEqual({ kind: 'not-bitbucket' });
    routes[PROPERTIES_URL] = DATA_CENTER_ANSWER;
    expect(await probeBitbucketServer(BASE, fetchImpl)).toEqual({ kind: 'datacenter', base: BASE });
    expect(asked).toHaveLength(2);
  });

  it('does not keep a network failure', async () => {
    const { fetchImpl, asked } = fakeFetch({ [PROPERTIES_URL]: 'network' });
    expect(await probeBitbucketServer(BASE, fetchImpl)).toEqual({ kind: 'unreachable', detail: 'ENOTFOUND' });
    expect(await probeBitbucketServer(BASE, fetchImpl)).toEqual({ kind: 'unreachable', detail: 'ENOTFOUND' });
    expect(asked).toHaveLength(2);
  });

  it('does not keep a 200 whose body stops arriving, so the next probe asks again', async () => {
    const asked: string[] = [];
    let bodyStalls = true;
    const fetchImpl = (async (input: string | URL | Request) => {
      asked.push(String(input));
      if (!bodyStalls) return new Response(JSON.stringify(DATA_CENTER_ANSWER.body), { status: 200 });
      const stalled = new ReadableStream({
        pull(controller) {
          controller.error(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }));
        },
      });
      return new Response(stalled, { status: 200 });
    }) as typeof fetch;

    expect(await probeBitbucketServer(BASE, fetchImpl)).toEqual({ kind: 'unreachable', detail: 'ETIMEDOUT' });
    bodyStalls = false;
    expect(await probeBitbucketServer(BASE, fetchImpl)).toEqual({ kind: 'datacenter', base: BASE });
    expect(asked).toHaveLength(2);
  });

  it('keeps each base apart', async () => {
    const other = 'https://other.example.com';
    const { fetchImpl, asked } = fakeFetch({ [PROPERTIES_URL]: DATA_CENTER_ANSWER });
    expect(await probeBitbucketServer(BASE, fetchImpl)).toMatchObject({ kind: 'datacenter' });
    expect(await probeBitbucketServer(other, fetchImpl)).toEqual({ kind: 'not-bitbucket' });
    expect(asked).toEqual([PROPERTIES_URL, `${other}/rest/api/1.0/application-properties`]);
  });
});
