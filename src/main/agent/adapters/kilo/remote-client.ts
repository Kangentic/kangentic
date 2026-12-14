import { msg } from '@lingui/core/runtime-macro';
import { translateText } from '../../../i18n/main-i18n';
import {
  noServerUrlStatus,
  probeFailureStatus,
  serverHttpErrorStatus,
  unhealthyServerStatus,
  wrongUsernameOrPasswordStatus,
} from '../../shared/server-probe-messages';
import { authHeaders, REQUEST_TIMEOUT_MS, trimTrailingSlash, type FetchLike } from '../opencode/remote-client';
import { kiloAgentFor, kiloServerUsername } from './command-builder';
import type { FreshLaunch } from '../../agent-adapter';
import type { AgentExecutionServer, AgentExecutionServerAuth, RemoteServerStatus, ResolvedExecutionTarget } from '../../../../shared/types';

/**
 * The HTTP side of the Kilo CLI's remote mode, against a user-run `kilo serve`.
 * Kilo keeps OpenCode 1's routes (measured on 7.8.40), so this speaks them with
 * Kilo's own Basic auth username. One server serves many folders: each request
 * names its folder with `?directory=`.
 */

const KILO_REMOTE_AUTH_FAILED = 'The Kilo CLI server refused the username or password. Check them with Test connection.';

/** Basic auth as `kilo serve` expects it: the configured username, or `kilo` when none is set. */
export function kiloAuthHeaders(auth: AgentExecutionServerAuth): Record<string, string> {
  if (auth.kind !== 'basic') return {};
  return authHeaders({ kind: 'basic', username: kiloServerUsername(auth), password: auth.password });
}

/** The target with Kilo's default username filled in, for OpenCode 1's own request helpers. */
export function kiloServerTarget(target: ResolvedExecutionTarget): ResolvedExecutionTarget {
  if (target.auth.kind !== 'basic') return target;
  return { ...target, auth: { ...target.auth, username: kiloServerUsername(target.auth) } };
}

function directoryQuery(directory: string | null): string {
  return directory ? `directory=${encodeURIComponent(directory)}` : '';
}

function withQuery(url: string, query: string): string {
  if (!query) return url;
  return `${url}${url.includes('?') ? '&' : '?'}${query}`;
}

/**
 * Test connection: `GET /global/health`, answered `{ healthy, version }`. Never
 * throws: every failure comes back as `{ reachable: false, reason }`. A 401 or
 * 403 means the server is up and refused the credentials, which is said apart
 * from an unreachable server.
 *
 * The project's server folder is not checked here, since a connection test is
 * asked for the server alone. A spawn checks it (`createKiloServerSession`).
 */
export async function probeKiloServer(server: AgentExecutionServer, fetchImpl: FetchLike = fetch): Promise<RemoteServerStatus> {
  if (!server.url) return noServerUrlStatus();
  try {
    const response = await fetchImpl(`${trimTrailingSlash(server.url)}/global/health`, {
      method: 'GET',
      headers: kiloAuthHeaders(server.auth),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.status === 401 || response.status === 403) {
      return wrongUsernameOrPasswordStatus();
    }
    if (!response.ok) return serverHttpErrorStatus(response.status);
    let body: { healthy?: boolean; version?: string };
    try {
      body = (await response.json()) as { healthy?: boolean; version?: string };
    } catch {
      // report-ok: a body that is not JSON is a server that is not Kilo's, which the reason says.
      return { reachable: false, reason: translateText(msg`The server did not answer as a Kilo CLI server`) };
    }
    if (!body.healthy) return unhealthyServerStatus();
    return { reachable: true, version: body.version ?? null };
  } catch (error) {
    // report-ok: an unreachable server is the answer the connection test shows, in its own words.
    return probeFailureStatus(error);
  }
}

/** Why a remote session could not be made, as the user should read it, or null when it was. */
export type KiloRemoteSession = { sessionId: string; failure: null } | { sessionId: null; failure: string };

/**
 * Make the session a fresh remote spawn attaches to, in the project's server
 * folder, and start its first turn there.
 *
 * 1. `GET /file?path=.&directory=<folder>`. The server accepts a folder that
 *    does not exist when it makes a session (create 200, prompt 204), and the
 *    turn fails only at its first tool call. This route tells the two apart,
 *    measured on 7.8.40: 200 for a folder that exists (`[]` for an empty one),
 *    500 for one that does not. `/path` and `/project/current` answer 200 for both.
 * 2. `POST /session?directory=<folder>` makes the session and answers its `id`.
 * 3. `POST /session/<id>/prompt_async?directory=<folder>` with the agent the
 *    column's mode names and the prompt as one text part. It answers 204 and the
 *    turn runs on the server. `kilo attach` takes no prompt or agent, and opens
 *    the session with the turn already running, whose output it streams.
 *    No model is sent: in remote mode the server's own config names it.
 *
 * With no prompt there is no turn to start, and the session opens in the
 * server's default agent whatever the column's mode is: `POST /session` takes
 * no agent.
 */
export async function createKiloServerSession(
  target: ResolvedExecutionTarget,
  launch: FreshLaunch | undefined,
  fetchImpl: FetchLike = fetch,
): Promise<KiloRemoteSession> {
  const base = trimTrailingSlash(target.url);
  const headers = kiloAuthHeaders(target.auth);
  const folder = target.workingDirectory?.trim() || null;
  const query = directoryQuery(folder);
  try {
    if (folder) {
      const check = await fetchImpl(withQuery(`${base}/file?path=.`, query), {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (check.status === 401 || check.status === 403) return { sessionId: null, failure: KILO_REMOTE_AUTH_FAILED };
      if (!check.ok) return { sessionId: null, failure: `The folder ${folder} was not found on the Kilo CLI server.` };
    }
    const created = await fetchImpl(withQuery(`${base}/session`, query), {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (created.status === 401 || created.status === 403) return { sessionId: null, failure: KILO_REMOTE_AUTH_FAILED };
    if (!created.ok) return { sessionId: null, failure: `The Kilo CLI server answered HTTP ${created.status} when asked for a session.` };
    const body = (await created.json()) as { id?: unknown } | null;
    const sessionId = typeof body?.id === 'string' && body.id.length > 0 ? body.id : null;
    if (!sessionId) return { sessionId: null, failure: 'The Kilo CLI server answered with no session id.' };

    const prompt = launch?.prompt?.trim() ? launch.prompt : null;
    if (prompt) {
      const agent = kiloAgentFor(launch?.permissionMode ?? 'default');
      const started = await fetchImpl(withQuery(`${base}/session/${encodeURIComponent(sessionId)}/prompt_async`, query), {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...(agent ? { agent } : {}), parts: [{ type: 'text', text: prompt }] }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!started.ok) {
        return { sessionId: null, failure: `The Kilo CLI server made a session but answered HTTP ${started.status} to its first prompt.` };
      }
    }
    return { sessionId, failure: null };
  } catch (error) {
    // report-ok: an unreachable server or a timeout is the user's network, and the reason reaches them as the spawn's refusal.
    const detail = error instanceof Error && error.name === 'TimeoutError' ? 'did not answer in time' : 'could not be reached';
    return { sessionId: null, failure: `The Kilo CLI server ${detail}. Check its URL with Test connection.` };
  }
}

/**
 * Stop and remove a session `createKiloServerSession` made for a spawn that
 * then stopped before `kilo attach` started. `POST /session/<id>/abort` ends
 * the first turn the session was started with, and `DELETE /session/<id>`
 * removes it from the server's list. Both are OpenCode 1 routes, which Kilo
 * keeps. Never throws: a request that fails leaves the session on the server,
 * which is where it was before this ran.
 */
export async function abandonKiloServerSession(
  target: ResolvedExecutionTarget,
  sessionId: string,
  fetchImpl: FetchLike = fetch,
): Promise<void> {
  const base = trimTrailingSlash(target.url);
  const headers = kiloAuthHeaders(target.auth);
  const query = directoryQuery(target.workingDirectory?.trim() || null);
  const sessionUrl = `${base}/session/${encodeURIComponent(sessionId)}`;
  try {
    await fetchImpl(withQuery(`${sessionUrl}/abort`, query), { method: 'POST', headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    await fetchImpl(withQuery(sessionUrl, query), { method: 'DELETE', headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch {
    // report-ok: an unreachable server keeps a session nobody attached to, which costs the user nothing they started.
  }
}
