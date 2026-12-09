/**
 * Published releases for the Updates page's Earlier releases (task #1264). The
 * update manifest carries only the newest version's notes, so the earlier ones
 * come from GitHub's releases list, fetched once per run and again only when a
 * newer version than the cached newest shows up.
 *
 * Kept free of `electron`: the caller hands in the fetch, so the unit tier
 * drives it with a stub.
 */

import type { ReleaseHistoryEntry, ReleaseHistoryResult } from '../shared/types';
import { compareVersions } from '../shared/release/version-compare';

/** Lowercase, so it matches the breadcrumb policy's Kangentic URL prefixes. */
export const RELEASES_URL = 'https://api.github.com/repos/kangentic/kangentic/releases?per_page=20';

const PRERELEASE_PATTERN = /-/;
/** An app release's version: another tag in the repository (`protocol-v1.0.0`) is not one. */
const RELEASE_VERSION_PATTERN = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

interface GitHubReleaseShape {
  tag_name?: unknown;
  published_at?: unknown;
  body?: unknown;
  draft?: unknown;
  prerelease?: unknown;
}

/** `v0.66.0` and `0.66.0` alike. */
export function versionFromTag(tag: string): string {
  return tag.replace(/^v/i, '');
}

/**
 * The releases a user of `runningVersion` should see, newest first: no drafts,
 * and prereleases only for a prerelease build.
 */
export function parseGitHubReleases(json: unknown, runningVersion: string): ReleaseHistoryEntry[] {
  if (!Array.isArray(json)) return [];
  const includePrereleases = PRERELEASE_PATTERN.test(runningVersion);
  const releases: ReleaseHistoryEntry[] = [];
  for (const item of json as GitHubReleaseShape[]) {
    if (typeof item !== 'object' || item === null) continue;
    if (item.draft === true) continue;
    if (item.prerelease === true && !includePrereleases) continue;
    if (typeof item.tag_name !== 'string' || typeof item.published_at !== 'string') continue;
    const version = versionFromTag(item.tag_name);
    if (!RELEASE_VERSION_PATTERN.test(version)) continue;
    releases.push({
      version,
      publishedAt: item.published_at,
      body: typeof item.body === 'string' ? item.body : '',
    });
  }
  return releases.sort((left, right) => compareVersions(right.version, left.version));
}

export interface ReleaseHistoryOptions {
  /** GET a URL and parse its JSON body; rejects on a network failure or a non-2xx answer. */
  fetchJson(url: string): Promise<unknown>;
  runningVersion: string;
  /** Called with a failed fetch, for the caller's reporter. */
  onFailure?(error: unknown): void;
}

export interface ReleaseHistory {
  /**
   * The releases, from the cache when it already holds `newestKnownVersion`
   * (the pending update, if any). A failure is `{ ok: false }` and is not cached.
   */
  get(newestKnownVersion?: string): Promise<ReleaseHistoryResult>;
}

export function createReleaseHistory(options: ReleaseHistoryOptions): ReleaseHistory {
  let cached: ReleaseHistoryEntry[] | null = null;
  let inFlight: Promise<ReleaseHistoryResult> | null = null;

  const isStale = (newestKnownVersion?: string): boolean => {
    if (cached === null) return true;
    if (!newestKnownVersion) return false;
    const newestCached = cached[0]?.version;
    return newestCached === undefined || compareVersions(newestKnownVersion, newestCached) > 0;
  };

  return {
    get(newestKnownVersion) {
      if (!isStale(newestKnownVersion) && cached) return Promise.resolve({ ok: true, releases: cached });
      inFlight ??= options.fetchJson(RELEASES_URL)
        .then((json): ReleaseHistoryResult => {
          cached = parseGitHubReleases(json, options.runningVersion);
          return { ok: true, releases: cached };
        })
        .catch((error: unknown): ReleaseHistoryResult => {
          // report-ok: handed to onFailure, which the updater binds to its chokepoint reporter
          options.onFailure?.(error);
          return { ok: false };
        })
        .finally(() => {
          inFlight = null;
        });
      return inFlight;
    },
  };
}
