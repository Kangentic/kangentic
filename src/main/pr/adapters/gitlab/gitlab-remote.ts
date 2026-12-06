/**
 * GitLab git-remote parsing for the merge request connector.
 *
 * A GitLab project path is `group/subgroup/.../project`, any depth, so the
 * patterns keep the whole path where GitHub's keep two segments. A `null` return
 * is the connector's provider gate, as in the Azure connector: on a remote that
 * is not GitLab's every resolver returns null instead of throwing, so registering
 * this connector never degrades PR linking on another host's repositories.
 *
 * A remote is GitLab's when its host name contains `gitlab` (gitlab.com,
 * `gitlab.example.com`), or when it is a server the user connected in Backlog >
 * Import (`connectedHosts`, read from the saved sign-ins). A self-managed server
 * whose name has no `gitlab` in it is therefore recognized once it is connected,
 * and not before: with no sign-in there is nothing the connector could read it
 * with anyway.
 */

export interface GitLabRemote {
  /**
   * The web origin, `https://host[:port]`. An https remote keeps its port, which
   * is the web server's; an ssh remote's port is the ssh daemon's and is dropped.
   */
  origin: string;
  /** The host name alone, lowercased, for matching a saved sign-in's server. */
  hostName: string;
  /** The project's full path as the remote names it, without `.git`. */
  path: string;
}

/** `https://[user[:token]@]host[:port]/path[.git][/]` */
const HTTPS_REMOTE = /^(https?):\/\/(?:[^@\s/]+@)?([^/:@\s]+)(:\d+)?\/([^\s]+?)\/?$/i;

/** `ssh://[user@]host[:port]/path[.git]` */
const SSH_URL_REMOTE = /^ssh:\/\/(?:[^@\s/]+@)?([^/:@\s]+)(?::\d+)?\/([^\s]+?)\/?$/i;

/** `[user@]host:path[.git]` (the scp-like form). */
const SCP_REMOTE = /^(?:[^@\s/]+@)?([^/:@\s]+):(?!\/)([^\s]+?)\/?$/i;

function stripGitSuffix(path: string): string {
  return path.toLowerCase().endsWith('.git') ? path.slice(0, -4) : path;
}

/** GitLab's SSH-over-443 endpoint `altssh.gitlab.com` serves gitlab.com's repositories. */
function webHostOf(host: string): string {
  const lower = host.toLowerCase();
  return lower === 'altssh.gitlab.com' ? 'gitlab.com' : lower;
}

function isGitLabHost(hostName: string, connectedHosts: ReadonlySet<string>): boolean {
  return hostName.includes('gitlab') || connectedHosts.has(hostName);
}

/**
 * A project path of at least `namespace/project`, every segment non-empty and
 * none of GitLab's `-` route separators, which a remote never names.
 */
function isProjectPath(path: string): boolean {
  const segments = path.split('/');
  return segments.length >= 2 && segments.every((segment) => segment.length > 0 && segment !== '-');
}

/**
 * Parse a GitLab git remote, or null when the URL is not one. `connectedHosts`
 * are the host names of the servers with a saved sign-in.
 */
export function parseGitLabRemote(remoteUrl: string, connectedHosts: ReadonlySet<string>): GitLabRemote | null {
  const trimmed = remoteUrl.trim();
  if (!trimmed) return null;

  let scheme = 'https';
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
  if (!isGitLabHost(hostName, connectedHosts)) return null;
  const path = stripGitSuffix(rawPath);
  if (!isProjectPath(path)) return null;
  // gitlab.com is always https, whatever the remote says.
  const webScheme = hostName === 'gitlab.com' ? 'https' : scheme;
  return { origin: `${webScheme}://${hostName}${port}`, hostName, path };
}

/** The first GitLab remote among `remoteUrls`, or null when none is one. */
export function firstGitLabRemote(remoteUrls: readonly string[], connectedHosts: ReadonlySet<string>): GitLabRemote | null {
  for (const url of remoteUrls) {
    const parsed = parseGitLabRemote(url, connectedHosts);
    if (parsed) return parsed;
  }
  return null;
}

/**
 * The project's web page. A GitLab path holds only letters, digits, `_`, `-` and
 * `.`, so it is used as the remote names it, never encoded again.
 */
export function gitLabProjectWebUrl(remote: GitLabRemote): string {
  return `${remote.origin}/${remote.path}`;
}

/** The browser URL for one commit. */
export function buildGitLabCommitWebUrl(remote: GitLabRemote, sha: string): string {
  return `${gitLabProjectWebUrl(remote)}/-/commit/${sha}`;
}
