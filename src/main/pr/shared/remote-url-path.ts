/**
 * A git remote URL split at its path, so a connector can point the same host,
 * protocol and sign-in at another repository (`PRConnector.headRepositoryUrl`):
 * a fork PR's head is pushed to and fetched from the way origin is. Pure.
 */

export interface RemoteUrlParts {
  /** Everything before the path: `https://host/`, `ssh://git@host:7999/`, `git@host:`. */
  prefix: string;
  /** The path's segments, without a trailing `.git`. */
  segments: string[];
  /** Whether the path ended in `.git`, kept so the new URL reads like the old one. */
  gitSuffix: boolean;
}

/** `scheme://[user@]host[:port]/path` */
const URL_FORM = /^([a-z][a-z0-9+.-]*:\/\/[^/\s]+\/)(\S+)$/i;

/** `[user@]host:path`, the scp-like form. Not a drive letter: the path never starts with a slash or a backslash. */
const SCP_FORM = /^((?:[^@\s/]+@)?[^/:@\s\\]{2,}:)(?![/\\])(\S+)$/;

export function splitRemoteUrl(url: string): RemoteUrlParts | null {
  const trimmed = url.trim().replace(/\/+$/, '');
  const match = trimmed.match(URL_FORM) ?? trimmed.match(SCP_FORM);
  if (!match) return null;
  const gitSuffix = /\.git$/i.test(match[2]);
  const path = gitSuffix ? match[2].slice(0, -4) : match[2];
  const segments = path.split('/').filter(Boolean);
  return segments.length > 0 ? { prefix: match[1], segments, gitSuffix } : null;
}

export function joinRemoteUrl(parts: RemoteUrlParts): string {
  return `${parts.prefix}${parts.segments.join('/')}${parts.gitSuffix ? '.git' : ''}`;
}

/**
 * `originUrl` with its last `replaced` path segments swapped for `replacement`.
 * Null when the URL cannot be split, has fewer segments than `replaced`, or a
 * replacement segment is not a plain name (empty, `.`, `..`, or holding
 * whitespace, a backslash or a colon), so a host's answer cannot walk the path.
 */
export function remoteUrlWithSegments(originUrl: string, replaced: number, replacement: readonly string[]): string | null {
  const parts = splitRemoteUrl(originUrl);
  if (!parts || parts.segments.length < replaced) return null;
  if (replacement.some((segment) => !segment || segment === '.' || segment === '..' || /[\s\\:]/.test(segment))) return null;
  return joinRemoteUrl({ ...parts, segments: [...parts.segments.slice(0, parts.segments.length - replaced), ...replacement] });
}

/**
 * `originUrl` pointed at `repository` (`fork/repo`) in place of its last
 * `replaced` segments: `git@github.com:base/repo.git` gives
 * `git@github.com:fork/repo.git`.
 */
export function remoteUrlWithRepository(originUrl: string, replaced: number, repository: string): string | null {
  return remoteUrlWithSegments(originUrl, replaced, repository.split('/'));
}
