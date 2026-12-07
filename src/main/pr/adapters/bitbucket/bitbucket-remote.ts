/**
 * Bitbucket git-remote parsing for the pull request connector.
 *
 * Cloud remotes name `bitbucket.org/<workspace>/<repo>`. Data Center remotes
 * name a server the customer runs, in two shapes: https under `/scm/`
 * (`https://host[:port][/context]/scm/<project>/<repo>.git`) and ssh on the
 * server's own ssh port (`ssh://git@host:7999/<project>/<repo>.git`). A personal
 * repository's project is `~<user>`.
 *
 * A `null` return is the connector's provider gate, as in the GitLab connector:
 * on a remote that is not Bitbucket's every resolver returns null instead of
 * throwing, so registering this connector never degrades PR linking on another
 * host's repositories. A remote is Bitbucket's when its host is bitbucket.org,
 * when its host name contains `bitbucket` (`bitbucket.example.com`), or when it
 * is a server the user connected in Backlog > Import (`connectedSites`, read
 * from the saved sign-ins).
 */

import { projectKeyOf, repositoryRouteOf, repositoryWebUrlOf } from '../../../boards/adapters/bitbucket/url-parser';

export interface BitbucketRemote {
  flavor: 'cloud' | 'data-center';
  /** The host name alone, lowercased, for matching a saved sign-in's server. */
  hostName: string;
  /**
   * The server's web base, `https://bitbucket.org` for Cloud. A Data Center
   * https remote gives it (scheme, port and context path); an ssh remote names
   * only the ssh port, so its base is the saved sign-in's, else `https://<host>`.
   */
  webBase: string;
  /** Cloud: the workspace. Data Center: the project key (`PROJ`, or `~user`). */
  owner: string;
  /** The repository slug, without `.git`. */
  repo: string;
}

const BITBUCKET_CLOUD_HOST = 'bitbucket.org';

/** `https://[user[:token]@]host[:port]/path[.git][/]` */
const HTTPS_REMOTE = /^(https?):\/\/(?:[^@\s/]+@)?([^/:@\s]+)(:\d+)?\/([^\s]+?)\/?$/i;

/** `ssh://[user@]host[:port]/path[.git]` */
const SSH_URL_REMOTE = /^ssh:\/\/(?:[^@\s/]+@)?([^/:@\s]+)(?::\d+)?\/([^\s]+?)\/?$/i;

/** `[user@]host:path[.git]` (the scp-like form). */
const SCP_REMOTE = /^(?:[^@\s/]+@)?([^/:@\s]+):(?!\/)([^\s]+?)\/?$/i;

function stripGitSuffix(path: string): string {
  return path.toLowerCase().endsWith('.git') ? path.slice(0, -4) : path;
}

/** Bitbucket's SSH-over-443 endpoint `altssh.bitbucket.org` serves bitbucket.org's repositories. */
function webHostOf(host: string): string {
  const lower = host.toLowerCase();
  return lower === 'altssh.bitbucket.org' ? BITBUCKET_CLOUD_HOST : lower;
}

function isSegment(value: string | undefined): value is string {
  return value !== undefined && value.length > 0 && value !== '.' && value !== '..';
}

/** The port a URL names, or '' for its scheme's default, which a saved sign-in's base never spells out. */
function explicitPort(scheme: string, port: string): string {
  return (scheme === 'https' && port === ':443') || (scheme === 'http' && port === ':80') ? '' : port;
}

/**
 * Parse a Bitbucket git remote, or null when the URL is not one.
 * `connectedSites` maps the host name of each server with a saved sign-in to
 * that server's base URL.
 */
export function parseBitbucketRemote(remoteUrl: string, connectedSites: ReadonlyMap<string, string>): BitbucketRemote | null {
  const trimmed = remoteUrl.trim();
  if (!trimmed) return null;

  let scheme: string | null = null;
  let host: string;
  let port = '';
  let rawPath: string;
  const https = HTTPS_REMOTE.exec(trimmed);
  const sshUrl = https ? null : SSH_URL_REMOTE.exec(trimmed);
  const scp = https || sshUrl ? null : SCP_REMOTE.exec(trimmed);
  if (https) {
    scheme = https[1].toLowerCase();
    host = https[2];
    port = https[3] ?? '';
    rawPath = https[4];
  } else if (sshUrl) {
    host = sshUrl[1];
    rawPath = sshUrl[2];
  } else if (scp) {
    host = scp[1];
    rawPath = scp[2];
  } else {
    return null;
  }

  const hostName = webHostOf(host);
  const segments = stripGitSuffix(rawPath).split('/');

  if (hostName === BITBUCKET_CLOUD_HOST) {
    if (segments.length !== 2 || !isSegment(segments[0]) || !isSegment(segments[1])) return null;
    return { flavor: 'cloud', hostName, webBase: `https://${BITBUCKET_CLOUD_HOST}`, owner: segments[0], repo: segments[1] };
  }

  if (!hostName.includes('bitbucket') && !connectedSites.has(hostName)) return null;

  if (scheme) {
    // https: `[/context]/scm/<project>/<repo>`. The context path is the
    // server's, and it is part of the web base.
    const scmIndex = segments.length - 3;
    if (scmIndex < 0 || segments[scmIndex].toLowerCase() !== 'scm') return null;
    const [project, repo] = [segments[scmIndex + 1], segments[scmIndex + 2]];
    if (!isSegment(project) || !isSegment(repo)) return null;
    const context = segments.slice(0, scmIndex).filter((segment) => segment.length > 0);
    const contextPath = context.length > 0 ? `/${context.join('/')}` : '';
    return {
      flavor: 'data-center',
      hostName,
      webBase: `${scheme}://${hostName}${explicitPort(scheme, port)}${contextPath}`,
      owner: projectKeyOf(project),
      repo,
    };
  }

  // ssh: `<project>/<repo>` on the ssh port, which says nothing about the web address.
  if (segments.length !== 2 || !isSegment(segments[0]) || !isSegment(segments[1])) return null;
  return {
    flavor: 'data-center',
    hostName,
    webBase: connectedSites.get(hostName) ?? `https://${hostName}`,
    owner: projectKeyOf(segments[0]),
    repo: segments[1],
  };
}

/** The first Bitbucket remote among `remoteUrls`, or null when none is one. */
export function firstBitbucketRemote(remoteUrls: readonly string[], connectedSites: ReadonlyMap<string, string>): BitbucketRemote | null {
  for (const url of remoteUrls) {
    const parsed = parseBitbucketRemote(url, connectedSites);
    if (parsed) return parsed;
  }
  return null;
}

/** `https://host[:port]/<path to repository>/pull-requests/<id>`, with anything after the id. */
const PULL_REQUEST_URL = /^(https?):\/\/([^/:@\s?#]+)(:\d+)?\/([^\s?#]+?)\/pull-requests\/(\d+)(?:[/?#]\S*)?$/i;

/**
 * A Bitbucket pull request's URL read into its repository and id, or null when
 * it is not one. Cloud's path is `/<workspace>/<repo>`, Data Center's
 * `[/context]/projects/<KEY>/repos/<repo>` or `.../users/<slug>/repos/<repo>`.
 * A host is Bitbucket's by the same test a remote's is.
 */
export function parseBitbucketPullRequestUrl(
  url: string,
  connectedSites: ReadonlyMap<string, string>,
): { remote: BitbucketRemote; number: number } | null {
  const match = PULL_REQUEST_URL.exec(url.trim());
  if (!match) return null;
  const [, rawScheme, host, port = '', path, id] = match;
  const scheme = rawScheme.toLowerCase();
  const lowerHost = host.toLowerCase();
  const hostName = lowerHost === `www.${BITBUCKET_CLOUD_HOST}` ? BITBUCKET_CLOUD_HOST : lowerHost;
  const segments = path.split('/');
  const number = Number(id);

  if (hostName === BITBUCKET_CLOUD_HOST) {
    if (segments.length !== 2 || !isSegment(segments[0]) || !isSegment(segments[1])) return null;
    const [owner, repo] = [segments[0].toLowerCase(), segments[1].toLowerCase()];
    return { remote: { flavor: 'cloud', hostName, webBase: `https://${BITBUCKET_CLOUD_HOST}`, owner, repo }, number };
  }

  if (!hostName.includes('bitbucket') && !connectedSites.has(hostName)) return null;
  const kindIndex = segments.length - 4;
  if (kindIndex < 0) return null;
  const [kind, project, repos, repo] = segments.slice(kindIndex);
  const personal = kind.toLowerCase() === 'users';
  if ((!personal && kind.toLowerCase() !== 'projects') || repos.toLowerCase() !== 'repos') return null;
  if (!isSegment(project) || !isSegment(repo)) return null;
  const context = segments.slice(0, kindIndex).filter((segment) => segment.length > 0);
  const contextPath = context.length > 0 ? `/${context.join('/')}` : '';
  return {
    remote: {
      flavor: 'data-center',
      hostName,
      webBase: `${scheme}://${hostName}${explicitPort(scheme, port)}${contextPath}`,
      owner: personal ? `~${project.toLowerCase()}` : projectKeyOf(project),
      repo,
    },
    number,
  };
}

/**
 * One repository's key, the same from a remote and from a pull request URL:
 * `host/owner/repo`, lowercased. The port and a context path are left out,
 * since an ssh remote names neither.
 */
export function bitbucketRepositoryKey(remote: BitbucketRemote): string {
  return `${remote.hostName}/${remote.owner}/${remote.repo}`.toLowerCase();
}

/**
 * The repository's web page, as the Import source names it: a Cloud remote's
 * base is `https://bitbucket.org` and a Data Center remote's never is.
 */
export function bitbucketRepositoryWebUrl(remote: BitbucketRemote): string {
  return repositoryWebUrlOf({ base: remote.webBase, owner: remote.owner, repo: remote.repo });
}

/** The browser URL for one commit. */
export function buildBitbucketCommitWebUrl(remote: BitbucketRemote, sha: string): string {
  return `${bitbucketRepositoryWebUrl(remote)}/commits/${sha}`;
}

/** The repository's REST route, relative to the host's API root (`repositoryRouteOf`). */
export function bitbucketRepositoryRoute(remote: BitbucketRemote): string {
  return repositoryRouteOf({ base: remote.webBase, owner: remote.owner, repo: remote.repo });
}
