import { RefusalError } from '../../../../shared/error-reporting/refusal';
import { retryAfterMsFrom, withBackoff } from '../../shared/rate-limit';
import { GITLAB_REQUEST_TIMEOUT_MS } from './constants';
import type { GitLabCredential } from './credential-store';
import { GitLabHttpError, gitLabMessageFrom } from './gitlab-error';
import { hostOf } from './url-parser';

/**
 * A REST client for one GitLab server, signed in with one saved credential. The
 * issue import reads with it, and the merge request connector
 * (`pr/adapters/gitlab/`) reads and creates with it: `request`, `requestText`,
 * `send` and `paginate` are generic and return GitLab's raw fields. Nothing here
 * knows about the import or maps a merge request.
 */

export interface GitLabUserRaw {
  id: number;
  username: string;
  name?: string;
}

/** A project or a group, as the board import needs it. */
export interface GitLabNamespace {
  kind: 'project' | 'group';
  id: number;
  /** `acme/web`, `acme/platform`: the path people paste and read. */
  fullPath: string;
}

export interface GitLabIssueRaw {
  id: number;
  iid: number;
  project_id: number;
  title: string;
  description?: string | null;
  state: string;
  labels?: string[];
  assignees?: Array<{ username?: string }> | null;
  assignee?: { username?: string } | null;
  milestone?: { title?: string | null } | null;
  iteration?: { title?: string | null; start_date?: string | null; due_date?: string | null } | null;
  weight?: number | null;
  due_date?: string | null;
  web_url: string;
  created_at: string;
  updated_at: string;
  /** `ISSUE`, `TASK`, `INCIDENT`, `TEST_CASE` on current servers. */
  type?: string | null;
  /** The older lowercase form (`issue`, `incident`, `test_case`, `task`). */
  issue_type?: string | null;
  references?: { short?: string; relative?: string; full?: string } | null;
}

export interface GitLabBoardListRaw {
  id: number;
  /** Null on an assignee, milestone, iteration or status list (paid tiers). */
  label?: { name?: string } | null;
  position?: number | null;
}

export interface GitLabBoardRaw {
  id: number;
  name?: string | null;
  lists?: GitLabBoardListRaw[] | null;
}

export interface GitLabIssuesPage {
  issues: GitLabIssueRaw[];
  hasNextPage: boolean;
}

/** How many attempts a call gets on a 429 or a 5xx, and the longest wait between them. */
const MAX_ATTEMPTS = 3;
const MAX_RETRY_DELAY_MS = 60_000;

/** How `request` and `requestText` retry: a 429, waiting out its `Retry-After`, and a 5xx. */
const RETRY_OPTIONS = {
  maxAttempts: MAX_ATTEMPTS,
  maxDelayMs: MAX_RETRY_DELAY_MS,
  shouldRetry: (error: unknown) => error instanceof GitLabHttpError && (error.status === 429 || error.status >= 500),
  retryAfterMs: (error: unknown) => (error instanceof GitLabHttpError ? error.retryAfterMs : undefined),
};

/** The error a response GitLab refused throws, with GitLab's own message when its body says one. */
async function httpErrorFor(response: Response): Promise<GitLabHttpError> {
  // report-ok: a body that is not JSON leaves the error with its status alone
  const body: unknown = await response.json().catch(() => null);
  return new GitLabHttpError(response.status, gitLabMessageFrom(body), retryAfterMsFrom(response.headers.get('retry-after')));
}

function scopePath(namespace: Pick<GitLabNamespace, 'kind' | 'id'>): string {
  return `/${namespace.kind === 'project' ? 'projects' : 'groups'}/${namespace.id}`;
}

export class GitLabClient {
  constructor(
    private readonly credential: Pick<GitLabCredential, 'site' | 'secret'>,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  /** The server's base URL. */
  get base(): string {
    return this.credential.site;
  }

  /**
   * The header that signs a request in. GitLab takes a personal access token and
   * a sign-in's access token alike as `Authorization: Bearer`. That header, not
   * GitLab's own `PRIVATE-TOKEN`, is what a redirect to another host drops, both
   * in `fetch` and in the shared download, so a token never follows one.
   */
  authorizationHeaders(): Record<string, string> {
    return { Authorization: `Bearer ${this.credential.secret}` };
  }

  /**
   * One GET against `/api/v4<path>`. Retries a 429 (waiting out its
   * `Retry-After`) and a 5xx; any other error status throws `GitLabHttpError`
   * with GitLab's own message.
   */
  async request<T>(path: string, query?: Record<string, string | number | undefined>): Promise<{ data: T; headers: Headers }> {
    const url = new URL(`${this.base}/api/v4${path}`);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    return withBackoff(async () => {
      const response = await this.fetchImpl(url, {
        headers: { accept: 'application/json', ...this.authorizationHeaders() },
        signal: AbortSignal.timeout(GITLAB_REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) throw await httpErrorFor(response);
      return { data: await this.jsonOf<T>(response), headers: response.headers };
    }, RETRY_OPTIONS);
  }

  /** A 2xx response's JSON body. A 2xx that is not JSON is not GitLab answering. */
  private async jsonOf<T>(response: Response): Promise<T> {
    try {
      return (await response.json()) as T;
    } catch { // report-ok: a 2xx that is not JSON (a proxy's or captive portal's page) is the refusal below, not a defect
      throw new RefusalError(`${hostOf(this.base)} did not answer like GitLab.`);
    }
  }

  /**
   * One POST of a JSON body to `/api/v4<path>`. Never retried: a create that
   * timed out may have happened, and sending it again would make a second one.
   * An error status throws `GitLabHttpError` with GitLab's own message.
   */
  async send<T>(path: string, body: Record<string, unknown>): Promise<T> {
    const response = await this.fetchImpl(new URL(`${this.base}/api/v4${path}`), {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json', ...this.authorizationHeaders() },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(GITLAB_REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw await httpErrorFor(response);
    return this.jsonOf<T>(response);
  }

  /**
   * One GET of a plain-text resource (a job's log), retried like `request`.
   * Null on a 404. Any other error status throws `GitLabHttpError`.
   */
  async requestText(path: string): Promise<string | null> {
    const url = new URL(`${this.base}/api/v4${path}`);
    return withBackoff(async () => {
      const response = await this.fetchImpl(url, {
        headers: { accept: 'text/plain', ...this.authorizationHeaders() },
        signal: AbortSignal.timeout(GITLAB_REQUEST_TIMEOUT_MS),
      });
      if (response.status === 404) return null;
      if (!response.ok) throw await httpErrorFor(response);
      return response.text();
    }, RETRY_OPTIONS);
  }

  /**
   * The scopes this credential was granted. A personal access token describes
   * itself at `personal_access_tokens/self` (GitLab 15.5 and later); a browser
   * sign-in's token at `/oauth/token/info`, outside the API's path. Undefined
   * when the server will not say: an older server, or a token type that cannot
   * read itself. Throws what `request` throws for a refused sign-in or no answer.
   */
  async tokenScopes(method: 'token' | 'oauth'): Promise<string[] | undefined> {
    let scopes: unknown;
    try {
      if (method === 'token') {
        scopes = (await this.request<{ scopes?: unknown }>('/personal_access_tokens/self')).data?.scopes;
      } else {
        const response = await this.fetchImpl(new URL(`${this.base}/oauth/token/info`), {
          headers: { accept: 'application/json', ...this.authorizationHeaders() },
          signal: AbortSignal.timeout(GITLAB_REQUEST_TIMEOUT_MS),
        });
        if (!response.ok) throw await httpErrorFor(response);
        // report-ok: a token info page that is not JSON says nothing about the scopes, the same as an older server
        scopes = ((await response.json().catch(() => null)) as { scope?: unknown } | null)?.scope;
      }
    } catch (error) {
      // 403 and 404: this server or token cannot describe itself. The scopes stay unknown.
      if (error instanceof GitLabHttpError && (error.status === 403 || error.status === 404)) return undefined;
      throw error;
    }
    if (!Array.isArray(scopes)) return undefined;
    return scopes.filter((scope): scope is string => typeof scope === 'string');
  }

  /** Every item of an offset-paged list, `perPage` at a time, following `x-next-page`. */
  async paginate<T>(path: string, query: Record<string, string | number | undefined> = {}, perPage = 100): Promise<T[]> {
    const items: T[] = [];
    for (let page = 1; ; page++) {
      const { data, headers } = await this.request<T[]>(path, { ...query, per_page: perPage, page });
      if (!Array.isArray(data)) throw new RefusalError(`${hostOf(this.base)} did not answer like GitLab.`);
      items.push(...data);
      if (!hasNextPage(headers, data.length, perPage)) return items;
    }
  }

  async currentUser(): Promise<GitLabUserRaw> {
    return (await this.request<GitLabUserRaw>('/user')).data;
  }

  /**
   * A project or a group by its full path. GitLab route paths are unique across
   * projects and groups, so a project is asked for first and a group second.
   * Null when neither exists, or this account cannot see either.
   */
  async resolveNamespace(fullPath: string): Promise<GitLabNamespace | null> {
    const encoded = encodeURIComponent(fullPath);
    try {
      const { data } = await this.request<{ id: number; path_with_namespace?: string }>(`/projects/${encoded}`);
      return { kind: 'project', id: data.id, fullPath: data.path_with_namespace ?? fullPath };
    } catch (error) {
      if (!(error instanceof GitLabHttpError) || error.status !== 404) throw error;
    }
    try {
      const { data } = await this.request<{ id: number; full_path?: string }>(`/groups/${encoded}`);
      return { kind: 'group', id: data.id, fullPath: data.full_path ?? fullPath };
    } catch (error) {
      if (error instanceof GitLabHttpError && error.status === 404) return null;
      throw error;
    }
  }

  /** A project's id by its full path, for the uploads API. */
  async projectId(fullPath: string): Promise<number> {
    return (await this.request<{ id: number }>(`/projects/${encodeURIComponent(fullPath)}`)).data.id;
  }

  /**
   * One issue's title by its project's full path and its iid, for a task's issue
   * link (#1317). Null when GitLab answers 404, which it also gives for a project
   * this account cannot see. Any other failure throws as `request` throws it.
   */
  async issueTitle(projectPath: string, iid: string): Promise<string | null> {
    return this.itemTitle(projectPath, 'issues', iid);
  }

  /**
   * One merge request's title, for a merge request linked as a task's issue
   * link (#1369). Its iid is not an issue's, so it is read from its own route.
   * Null and throws as `issueTitle` does.
   */
  async mergeRequestTitle(projectPath: string, iid: string): Promise<string | null> {
    return this.itemTitle(projectPath, 'merge_requests', iid);
  }

  private async itemTitle(projectPath: string, route: 'issues' | 'merge_requests', iid: string): Promise<string | null> {
    let item: { title?: unknown };
    try {
      ({ data: item } = await this.request<{ title?: unknown }>(
        `/projects/${encodeURIComponent(projectPath)}/${route}/${encodeURIComponent(iid)}`,
      ));
    } catch (error) {
      if (error instanceof GitLabHttpError && error.status === 404) return null;
      throw error;
    }
    if (typeof item?.title !== 'string') throw new Error('GitLab answered an item with no title');
    return item.title;
  }

  /** One page of a project's or group's issues, every state, newest change first. */
  async issuesPage(
    namespace: Pick<GitLabNamespace, 'kind' | 'id'>,
    options: { page: number; perPage: number; updatedAfter?: string },
  ): Promise<GitLabIssuesPage> {
    const { data, headers } = await this.request<GitLabIssueRaw[]>(`${scopePath(namespace)}/issues`, {
      state: 'all',
      scope: 'all',
      order_by: 'updated_at',
      sort: 'desc',
      per_page: options.perPage,
      page: options.page,
      updated_after: options.updatedAfter,
    });
    return { issues: data, hasNextPage: hasNextPage(headers, data.length, options.perPage) };
  }

  /** Every issue board of a project or group, lists included. */
  async boards(namespace: Pick<GitLabNamespace, 'kind' | 'id'>): Promise<GitLabBoardRaw[]> {
    return this.paginate<GitLabBoardRaw>(`${scopePath(namespace)}/boards`);
  }

  /** One issue board by id. Throws a 404 `GitLabHttpError` for a board the namespace does not have. */
  async board(namespace: Pick<GitLabNamespace, 'kind' | 'id'>, boardId: string): Promise<GitLabBoardRaw> {
    return (await this.request<GitLabBoardRaw>(`${scopePath(namespace)}/boards/${encodeURIComponent(boardId)}`)).data;
  }
}

/**
 * Whether an offset-paged list has more. GitLab sends `x-next-page`, empty on
 * the last page. A response without the header (some proxies strip it) has more
 * when the page came back full.
 */
export function hasNextPage(headers: Headers, itemCount: number, perPage: number): boolean {
  const next = headers.get('x-next-page');
  if (next !== null) return next.trim().length > 0;
  return itemCount >= perPage;
}
