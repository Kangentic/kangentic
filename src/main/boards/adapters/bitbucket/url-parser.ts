import { RefusalError } from '../../../../shared/error-reporting/refusal';
import { BITBUCKET_CLOUD_SITE } from './constants';

/**
 * A Bitbucket source: one repository on one server. `base` is the server's base
 * URL (`https://bitbucket.org`, or a Data Center origin with any context path);
 * `owner` the Cloud workspace or the Data Center project key (`~user` for a
 * personal repository); `repo` the repository slug.
 */
export interface BitbucketSourceRef {
  base: string;
  owner: string;
  repo: string;
}

const FIELD_SEPARATOR = '|';

/** The line the Add Source popover shows for text that names no Bitbucket repository. */
const NOT_A_BITBUCKET_LINK = 'Paste a Bitbucket repository or pull request link.';

/** First path segments bitbucket.org uses for its own pages, never a workspace. */
const RESERVED_CLOUD_SEGMENTS = new Set([
  'account', 'dashboard', 'site', 'repo', 'product', 'support', 'blog', 'socialauth', 'oauth', 'api', 'login', 'workspace',
]);

/** The repository string a source is saved under: `<base>|<owner>/<repo>`. */
export function encodeBitbucketRepository(ref: BitbucketSourceRef): string {
  return [ref.base, `${ref.owner}/${ref.repo}`].join(FIELD_SEPARATOR);
}

export function decodeBitbucketRepository(repository: string): BitbucketSourceRef {
  const [base = '', path = ''] = repository.split(FIELD_SEPARATOR);
  const [owner = '', repo = '', ...rest] = path.split('/');
  if (!/^https?:\/\//i.test(base) || owner.length === 0 || repo.length === 0 || rest.length > 0) {
    throw new RefusalError(NOT_A_BITBUCKET_LINK);
  }
  return { base, owner, repo };
}

/** True for a saved repository string, as opposed to a pasted link. */
export function isBitbucketRepository(text: string): boolean {
  return /^https?:\/\/[^\s|]+\|[^\s|/]+\/[^\s|/]+$/i.test(text);
}

/** The server as people read it: the base URL without `https://`. */
export function serverLabel(base: string): string {
  return base.replace(/^https:\/\//i, '');
}

/** The host a base URL names, for the lines that name a server. */
export function hostOf(base: string): string {
  try {
    return new URL(base).host;
  } catch { // report-ok: an unreadable base is named as it is
    return base;
  }
}

/** True for bitbucket.org itself. */
export function isBitbucketCloud(base: string): boolean {
  return base.toLowerCase() === BITBUCKET_CLOUD_SITE;
}

/** A URL from what was pasted or typed: a bare host gets `https://`. */
export function toUrl(input: string): URL | null {
  const trimmed = input.trim();
  if (trimmed.length === 0) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const url = new URL(withScheme);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (url.hostname.length === 0) return null;
    return url;
  } catch { // report-ok: what was pasted is not a URL; the caller's refusal is the answer
    return null;
  }
}

/**
 * Scheme, host and port, lowercased. bitbucket.org is always `https://`, and
 * `www.bitbucket.org` is bitbucket.org.
 */
export function originOf(url: URL): string {
  const host = url.host.toLowerCase().replace(/^www\.bitbucket\.org$/, 'bitbucket.org');
  if (host === 'bitbucket.org') return BITBUCKET_CLOUD_SITE;
  return `${url.protocol}//${host}`;
}

/** A Data Center project key as its routes name it: upper case, except a user's `~slug`. */
export function projectKeyOf(segment: string): string {
  return segment.startsWith('~') ? segment.toLowerCase() : segment.toUpperCase();
}

function pathSegments(url: URL): string[] {
  let path: string;
  try {
    path = decodeURIComponent(url.pathname);
  } catch { // report-ok: a malformed percent escape is not a Bitbucket link; the refusal is the answer
    throw new RefusalError(NOT_A_BITBUCKET_LINK);
  }
  const segments = path.split('/').filter((segment) => segment.length > 0);
  // `|` and `/` separate the saved repository's fields, and Bitbucket names never hold one.
  if (segments.some((segment) => /[\s|]/.test(segment))) throw new RefusalError(NOT_A_BITBUCKET_LINK);
  return segments;
}

/**
 * Read a pasted Bitbucket link down to its repository: the repository page, a
 * pull request, its list, or any page below them.
 *
 * - Cloud: `bitbucket.org/<workspace>/<repo>[/...]`.
 * - Data Center: `<server>[/context]/projects/<KEY>/repos/<repo>[/...]`, or
 *   `/users/<slug>/repos/<repo>` for a personal repository, whose project is
 *   `~<slug>`. The context path is whatever comes before `projects` or `users`.
 *
 * Whether a Data Center host runs Bitbucket is asked of the server before the
 * source is saved (`getAuthStatus`), not here.
 */
export function parseBitbucketUrl(input: string): { repository: string } {
  const url = toUrl(input);
  if (!url) throw new RefusalError(NOT_A_BITBUCKET_LINK);
  const origin = originOf(url);
  const segments = pathSegments(url);

  if (isBitbucketCloud(origin)) {
    const [workspace, repo] = segments;
    if (!workspace || !repo || RESERVED_CLOUD_SEGMENTS.has(workspace.toLowerCase())) {
      throw new RefusalError(NOT_A_BITBUCKET_LINK);
    }
    // Cloud's workspace and repository slugs are lower case, and its links match
    // them in any case, so one repository is saved under one name.
    const owner = workspace.toLowerCase();
    return { repository: encodeBitbucketRepository({ base: origin, owner, repo: repo.replace(/\.git$/i, '').toLowerCase() }) };
  }

  for (let index = 0; index + 3 < segments.length; index++) {
    const kind = segments[index].toLowerCase();
    if ((kind !== 'projects' && kind !== 'users') || segments[index + 2].toLowerCase() !== 'repos') continue;
    const context = segments.slice(0, index);
    const base = `${origin}${context.length > 0 ? `/${context.join('/')}` : ''}`;
    const owner = kind === 'users' ? `~${segments[index + 1].toLowerCase()}` : projectKeyOf(segments[index + 1]);
    return { repository: encodeBitbucketRepository({ base, owner, repo: segments[index + 3] }) };
  }
  throw new RefusalError(NOT_A_BITBUCKET_LINK);
}

/** The label a source shows until `prepareSource` names it: `<owner>/<repo>`. */
export function buildBitbucketLabel(repository: string): string {
  try {
    const ref = decodeBitbucketRepository(repository);
    return `${ref.owner}/${ref.repo}`;
  } catch { // report-ok: an unreadable repository string shows as itself
    return repository;
  }
}

/**
 * A repository's web page. Data Center files a personal repository (project
 * `~<slug>`) under `/users/<slug>`, every other under `/projects/<KEY>`.
 */
export function repositoryWebUrlOf(ref: BitbucketSourceRef): string {
  if (isBitbucketCloud(ref.base)) return `${ref.base}/${ref.owner}/${ref.repo}`;
  const owner = ref.owner.startsWith('~')
    ? `users/${encodeURIComponent(ref.owner.slice(1))}`
    : `projects/${encodeURIComponent(ref.owner)}`;
  return `${ref.base}/${owner}/repos/${encodeURIComponent(ref.repo)}`;
}

/**
 * The REST route of a repository, relative to its host's API root:
 * `/repositories/<workspace>/<repo>` on Cloud, `/projects/<KEY>/repos/<slug>` on
 * Data Center (a personal project's key is `~slug` there too).
 */
export function repositoryRouteOf(ref: BitbucketSourceRef): string {
  return isBitbucketCloud(ref.base)
    ? `/repositories/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repo)}`
    : `/projects/${encodeURIComponent(ref.owner)}/repos/${encodeURIComponent(ref.repo)}`;
}
