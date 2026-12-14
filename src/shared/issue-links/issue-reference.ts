/**
 * Reads what a person or an agent pasted as a task's issue (#1317): a tracker
 * issue's link, or `#n` for the project's own remote. Pure, so main (the link
 * itself, the migration that seeds links) and the renderer (the mock bridge)
 * read a link the same way.
 *
 * A link is stored in its canonical form, so the same issue pasted with a
 * slug, a query or a trailing slash is one link.
 *
 * A self-managed server is read only once it is connected: main passes the
 * servers with a saved sign-in (`issueLinkServers`, `src/main/issue-links/`),
 * since this module cannot read the credential store.
 */

import { parseArtifactUrl } from '../artifacts/artifact-platforms';
import type { TaskIssueLink } from '../types';

/** The trackers an issue link can point into. The ids are `ARTIFACT_PLATFORMS` ids, so each has its logo. */
export type IssueTracker = 'github' | 'azuredevops' | 'jira' | 'linear' | 'gitlab' | 'trello' | 'bitbucket';

/** An issue link read out of its URL. */
export interface ParsedIssueLink {
  tracker: IssueTracker;
  /** The tracker's own id: `1089`, `ENG-12`, `PROJ-4`, a Trello card's short link. */
  issueId: string;
  /** What the card shows: `#1089`, `ENG-12`. */
  displayId: string;
  /** Where the issue lives: `owner/repo`, `org/project`, a Jira site's host, a Linear workspace. Null for Trello. */
  repository: string | null;
  /** The issue's canonical link. */
  url: string;
  /**
   * The link is a pull request or merge request (#1369), linked like an issue:
   * the card draws it the same way. Read from the url, never stored. Absent on
   * an issue.
   */
  pullRequest?: boolean;
}

/**
 * The self-managed servers with a saved sign-in, per tracker: base URLs as the
 * sign-in names them (`https://host[:port][/prefix]`). A link on one of them
 * is read like one on the tracker's public host.
 */
export interface IssueLinkServers {
  gitlab: ReadonlySet<string>;
}

/** No server connected: only the trackers' public hosts are read. */
export const NO_CONNECTED_SERVERS: IssueLinkServers = { gitlab: new Set() };

/** Why pasted text is not an issue Kangentic can link. */
export type IssueReferenceRefusal = 'empty' | 'not-an-issue';

export type IssueReference =
  | ({ kind: 'url' } & ParsedIssueLink)
  | { kind: 'short'; number: string }
  | { kind: 'refused'; reason: IssueReferenceRefusal };

/**
 * The line each refusal shows an agent, English. The Issues field draws its own
 * translated line for each (`IssuesField.tsx`), naming the trackers in this order.
 */
export const ISSUE_REFERENCE_REFUSALS: Record<IssueReferenceRefusal, string> = {
  empty: 'Paste an issue link or #number.',
  'not-an-issue': 'That is not an issue link. Paste a GitHub, GitLab, Bitbucket, Azure DevOps, Jira, Linear or Trello issue or pull request link, or #number.',
};

const SHORT_REFERENCE = /^#(\d{1,9})$/;

function segments(url: URL): string[] {
  return url.pathname.split('/').filter((part) => part !== '').map((part) => {
    try {
      return decodeURIComponent(part);
    } catch { // report-ok: a malformed escape is kept as written; the parse below decides whether it names an issue
      return part;
    }
  });
}

/** A path built from decoded segments, each encoded again, so `%2F` or `%23` in a name stays in that segment. */
function encodedPath(parts: readonly string[]): string {
  return parts.map((part) => encodeURIComponent(part)).join('/');
}

/**
 * `github.com/<owner>/<repo>/issues/12`, or the same on a GitHub Enterprise
 * host: any host that names github, the test `parseGitHubRemote` applies to a
 * remote, so `#n` against an Enterprise remote parses back to itself. A pull
 * request (`/pull/12`) keeps `#12`: GitHub numbers issues and pull requests
 * from one sequence, so the two never share a number.
 */
function github(host: string, parts: string[]): IssueReference | null {
  const [owner, repository, kind, number] = parts;
  if (!owner || !repository || !number || !/^\d+$/.test(number)) return null;
  if (kind !== 'issues' && kind !== 'pull') return null;
  const pullRequest = kind === 'pull';
  return {
    kind: 'url', tracker: 'github', issueId: number, displayId: `#${number}`,
    repository: `${owner}/${repository}`,
    url: `https://${host}/${encodedPath([owner, repository])}/${kind}/${number}`,
    ...(pullRequest ? { pullRequest } : {}),
  };
}

/**
 * `dev.azure.com/<org>/<project>/_workitems/edit/<id>`, or the older
 * `<org>.visualstudio.com/<project>/...`. A pull request
 * (`<project>/_git/<repo>/pullrequest/<id>`) shows `!<id>`, Azure DevOps' own
 * notation, since its ids are not work item ids.
 */
function azure(url: URL, parts: string[], host: string): IssueReference | null {
  let organization: string;
  let rest: string[];
  if (host === 'dev.azure.com') {
    [organization, ...rest] = parts;
  } else {
    organization = host.slice(0, -'.visualstudio.com'.length);
    rest = parts;
  }
  const [project, area, action, id] = rest;
  if (area === '_git' && rest[3] === 'pullrequest') {
    const [, , gitRepository, , pullRequestId] = rest;
    if (!organization || !project || !gitRepository || !pullRequestId || !/^\d+$/.test(pullRequestId)) return null;
    return {
      kind: 'url', tracker: 'azuredevops', issueId: pullRequestId, displayId: `!${pullRequestId}`,
      repository: `${organization}/${project}`,
      url: `https://dev.azure.com/${encodedPath([organization, project])}/_git/${encodeURIComponent(gitRepository)}/pullrequest/${pullRequestId}`,
      pullRequest: true,
    };
  }
  if (!organization || !project || area !== '_workitems' || action !== 'edit' || !id || !/^\d+$/.test(id)) return null;
  return {
    kind: 'url', tracker: 'azuredevops', issueId: id, displayId: `#${id}`,
    repository: `${organization}/${project}`,
    url: `https://dev.azure.com/${encodeURIComponent(organization)}/${encodeURIComponent(project)}/_workitems/edit/${id}`,
  };
}

/**
 * `<site>.atlassian.net/browse/KEY-12`, or a board link that names the issue in
 * `selectedIssue`. A project key may hold `_`, and Jira opens a key typed in
 * lowercase, so the key is read either way and stored in capitals.
 */
function jira(url: URL, parts: string[], host: string): IssueReference | null {
  const typedKey = (parts[0] === 'browse' ? parts[1] : null) ?? url.searchParams.get('selectedIssue');
  if (!typedKey || !/^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(typedKey)) return null;
  const key = typedKey.toUpperCase();
  return {
    kind: 'url', tracker: 'jira', issueId: key, displayId: key, repository: host,
    url: `https://${host}/browse/${key}`,
  };
}

/** `linear.app/<workspace>/issue/ENG-12/<slug>`. */
function linear(parts: string[]): IssueReference | null {
  const [workspace, kind, key] = parts;
  if (!workspace || kind !== 'issue' || !key || !/^[A-Za-z][A-Za-z0-9]*-\d+$/.test(key)) return null;
  const upper = key.toUpperCase();
  return {
    kind: 'url', tracker: 'linear', issueId: upper, displayId: upper, repository: workspace,
    url: `https://linear.app/${encodeURIComponent(workspace)}/issue/${upper}`,
  };
}

/**
 * `gitlab.com/<group>/<project>/-/issues/12` (or `work_items`), groups nested
 * to any depth, or the same on a connected self-managed server, whose `base`
 * keeps its port and path prefix and whose `parts` start after that prefix. The
 * older form without the `-` segment (`<group>/<project>/issues/12`) still opens
 * on GitLab and is read too. A merge request (`-/merge_requests/12`) shows
 * `!12`, GitLab's own notation, since its numbers are not issue numbers.
 */
function gitlab(base: string, parts: string[]): IssueReference | null {
  const dash = parts.indexOf('-');
  const projectEnd = dash >= 2 ? dash : parts.length - 2;
  if (projectEnd < 2) return null;
  const [kind, number] = parts.slice(dash >= 2 ? dash + 1 : projectEnd);
  const projectParts = parts.slice(0, projectEnd);
  if (kind === 'merge_requests') {
    if (!number || !/^\d+$/.test(number)) return null;
    return {
      kind: 'url', tracker: 'gitlab', issueId: number, displayId: `!${number}`, repository: projectParts.join('/'),
      url: `${base}/${encodedPath(projectParts)}/-/merge_requests/${number}`,
      pullRequest: true,
    };
  }
  if ((kind !== 'issues' && kind !== 'work_items') || !number || !/^\d+$/.test(number)) return null;
  return {
    kind: 'url', tracker: 'gitlab', issueId: number, displayId: `#${number}`, repository: projectParts.join('/'),
    url: `${base}/${encodedPath(projectParts)}/-/issues/${number}`,
  };
}

/**
 * `bitbucket.org/<workspace>/<repo>/pull-requests/<n>`, or a page below it
 * (`/diff`, `/commits`). A pull request only: Bitbucket Cloud has no issues
 * left. It shows `#n`, Bitbucket's own notation for a pull request. Cloud's
 * workspace and repository slugs are lower case and its links match them in
 * any case, so the link is stored lower case.
 */
function bitbucket(parts: string[]): IssueReference | null {
  const [workspace, repository, kind, number] = parts;
  if (!workspace || !repository || kind !== 'pull-requests' || !number || !/^\d+$/.test(number)) return null;
  const repositoryParts = [workspace.toLowerCase(), repository.toLowerCase()];
  return {
    kind: 'url', tracker: 'bitbucket', issueId: number, displayId: `#${number}`,
    repository: repositoryParts.join('/'),
    url: `https://bitbucket.org/${encodedPath(repositoryParts)}/pull-requests/${number}`,
    pullRequest: true,
  };
}

const GITLAB_COM_BASE = 'https://gitlab.com';

/** A connected server a link lives on: its base URL as saved, and how many path segments its prefix takes. */
interface ConnectedServer {
  base: string;
  prefixLength: number;
}

/**
 * The connected server whose base URL a link starts with, or null. Host and
 * port must match and the base's path must lead the link's, ignoring scheme and
 * case; the longest base wins, as `credentialForUrl` picks the sign-in. The
 * base is kept as saved, so the stored link finds that sign-in again.
 */
function connectedServer(url: URL, parts: readonly string[], sites: ReadonlySet<string>): ConnectedServer | null {
  const host = url.host.toLowerCase();
  const lowerParts = parts.map((part) => part.toLowerCase());
  let best: ConnectedServer | null = null;
  for (const site of sites) {
    const base = site.trim().replace(/\/+$/, '');
    let siteUrl: URL;
    try {
      siteUrl = new URL(base);
    } catch { // report-ok: a saved site that is not a URL names no server, so no link can be on it
      continue;
    }
    if (siteUrl.host.toLowerCase() !== host) continue;
    const prefix = segments(siteUrl).map((part) => part.toLowerCase());
    if (prefix.some((part, index) => lowerParts[index] !== part)) continue;
    if (!best || prefix.length > best.prefixLength) best = { base, prefixLength: prefix.length };
  }
  return best;
}

/** `trello.com/c/<shortLink>/<number>-<slug>`: the card's number is the slug's lead, when it has one. */
function trello(parts: string[]): IssueReference | null {
  const [kind, shortLink, slug] = parts;
  if (kind !== 'c' || !shortLink || !/^[A-Za-z0-9]{8}$/.test(shortLink)) return null;
  const number = slug ? /^(\d+)-/.exec(slug)?.[1] : undefined;
  return {
    kind: 'url', tracker: 'trello', issueId: shortLink, displayId: number ? `#${number}` : shortLink,
    repository: null, url: `https://trello.com/c/${shortLink}`,
  };
}

/**
 * Reads pasted text as an issue link, `#n`, or the reason it is neither.
 * `servers` are the connected self-managed servers, read after the trackers'
 * own hosts.
 */
export function parseIssueReference(text: string, servers: IssueLinkServers): IssueReference {
  const trimmed = text.trim().replace(/^<(.*)>$/, '$1');
  if (trimmed === '') return { kind: 'refused', reason: 'empty' };
  const short = SHORT_REFERENCE.exec(trimmed);
  if (short) return { kind: 'short', number: String(Number(short[1])) };

  const url = parseArtifactUrl(trimmed);
  if (!url) return { kind: 'refused', reason: 'not-an-issue' };
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  const parts = segments(url);
  let parsed: IssueReference | null = null;
  if (host === 'github.com') parsed = github(host, parts);
  else if (host === 'dev.azure.com' || host.endsWith('.visualstudio.com')) parsed = azure(url, parts, host);
  else if (host.endsWith('.atlassian.net')) parsed = jira(url, parts, host);
  else if (host === 'linear.app') parsed = linear(parts);
  else if (host === 'gitlab.com') parsed = gitlab(GITLAB_COM_BASE, parts);
  else if (host === 'trello.com') parsed = trello(parts);
  else if (host === 'bitbucket.org') parsed = bitbucket(parts);
  else {
    // A server the person connected outranks the github-name guess below.
    const server = connectedServer(url, parts, servers.gitlab);
    if (server) parsed = gitlab(server.base, parts.slice(server.prefixLength));
    // Last, so a named tracker's own host (a Jira site called github) wins.
    else if (/github/.test(host)) parsed = github(host, parts);
  }
  return parsed ?? { kind: 'refused', reason: 'not-an-issue' };
}

export interface ParseIssueLinkOptions {
  /**
   * Read a pull request or merge request as a link too. Off by default, so an
   * import's `external_url` never links a pull request the person did not choose
   * (#1369): only a link someone pasted or sent, and the links already stored, pass it.
   */
  pullRequests?: boolean;
}

/** An issue link read out of a stored URL (an import's `external_url`), or null when it is not one. */
export function parseIssueLink(link: string, servers: IssueLinkServers, options: ParseIssueLinkOptions = {}): ParsedIssueLink | null {
  const reference = parseIssueReference(link, servers);
  if (reference.kind !== 'url') return null;
  if (reference.pullRequest && !options.pullRequests) return null;
  return {
    tracker: reference.tracker, issueId: reference.issueId, displayId: reference.displayId,
    repository: reference.repository, url: reference.url,
    ...(reference.pullRequest ? { pullRequest: true } : {}),
  };
}

/** Whether a link names a pull request or merge request rather than an issue. */
export function isPullRequestLink(link: string, servers: IssueLinkServers): boolean {
  return parseIssueLink(link, servers, { pullRequests: true })?.pullRequest === true;
}

/**
 * Whether a pasted link names the same pull request as a task's own `pr_url`.
 * Both are read to their canonical form first, since a stored `pr_url` is the
 * host's own spelling (casing, a trailing segment) and not Kangentic's.
 */
export function isSamePullRequest(link: string, pullRequestUrl: string | null | undefined, servers: IssueLinkServers): boolean {
  if (!pullRequestUrl) return false;
  const pasted = parseIssueLink(link, servers, { pullRequests: true });
  const own = parseIssueLink(pullRequestUrl, servers, { pullRequests: true });
  if (!pasted?.pullRequest || !own?.pullRequest) return false;
  return pasted.url.toLowerCase() === own.url.toLowerCase();
}

const AZURE_WORK_ITEM_URL = /^https:\/\/dev\.azure\.com\/([^/]+)\/[^/]+\/_workitems\/edit\/(\d+)$/i;

/**
 * What makes two stored links the same issue. That is the canonical url, except
 * for an Azure DevOps work item: its id is unique in the organization, and
 * Azure DevOps opens it under the project's name and its GUID alike, so the
 * project is left out.
 */
export function issueLinkKey(url: string): string {
  const workItem = AZURE_WORK_ITEM_URL.exec(url);
  return workItem ? `https://dev.azure.com/${workItem[1].toLowerCase()}/_workitems/edit/${workItem[2]}` : url;
}

/** A parsed link as a task stores it, with the title a lookup found or null. */
export function toTaskIssueLink(parsed: ParsedIssueLink, title: string | null): TaskIssueLink {
  return {
    url: parsed.url,
    tracker: parsed.tracker,
    issue_id: parsed.issueId,
    display_id: parsed.displayId,
    repository: parsed.repository,
    title,
  };
}

/** The canonical link for `#n` on a GitHub remote. */
export function githubIssueFromRemote(remote: { host: string; owner: string; repo: string }, number: string): ParsedIssueLink {
  return {
    tracker: 'github', issueId: number, displayId: `#${number}`,
    repository: `${remote.owner}/${remote.repo}`,
    url: `https://${remote.host}/${remote.owner}/${remote.repo}/issues/${number}`,
  };
}

/** The canonical link for `#n` (a work item) on an Azure DevOps remote. */
export function azureWorkItemFromRemote(remote: { org: string; project: string }, number: string): ParsedIssueLink {
  return {
    tracker: 'azuredevops', issueId: number, displayId: `#${number}`,
    repository: `${remote.org}/${remote.project}`,
    url: `https://dev.azure.com/${encodeURIComponent(remote.org)}/${encodeURIComponent(remote.project)}/_workitems/edit/${number}`,
  };
}
