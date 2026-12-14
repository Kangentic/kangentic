/**
 * Earlier releases on the Updates page come from GitHub's releases list
 * (task #1264). A draft or a stable user's prerelease must never show, and the
 * list must not be fetched again on every page open (GitHub allows an
 * unauthenticated client 60 requests an hour).
 */
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { RELEASES_URL, createReleaseHistory, parseGitHubReleases, versionFromTag } from '../../src/main/updater-release-history';
import { compareVersions } from '../../src/shared/release/version-compare';

const RELEASES = [
  { tag_name: 'v0.65.0', published_at: '2026-11-27T10:00:00Z', body: '## Fixes\n- a', draft: false, prerelease: false },
  { tag_name: 'v0.66.0', published_at: '2026-11-30T10:00:00Z', body: '## Features\n- b', draft: false, prerelease: false },
  { tag_name: 'v0.67.0', published_at: '2026-12-01T10:00:00Z', body: 'draft', draft: true, prerelease: false },
  { tag_name: 'v0.67.0-beta.1', published_at: '2026-12-01T09:00:00Z', body: 'beta', draft: false, prerelease: true },
];

describe('parseGitHubReleases', () => {
  it('lists published releases newest first, without drafts or prereleases for a stable build', () => {
    const releases = parseGitHubReleases(RELEASES, '0.65.0');
    expect(releases.map((release) => release.version)).toEqual(['0.66.0', '0.65.0']);
    expect(releases[0]).toEqual({ version: '0.66.0', publishedAt: '2026-11-30T10:00:00Z', body: '## Features\n- b' });
  });

  it('includes prereleases for a prerelease build', () => {
    expect(parseGitHubReleases(RELEASES, '0.67.0-beta.0').map((release) => release.version)).toContain('0.67.0-beta.1');
  });

  it('parses the real GitHub API shape, newest first, ignoring the fields it does not use', () => {
    const fixture: unknown = JSON.parse(
      fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'github-releases.json'), 'utf-8'),
    );
    const releases = parseGitHubReleases(fixture, '0.65.0');
    expect(releases).toHaveLength(2);
    expect(releases.map((release) => release.version)).toEqual(['0.66.0', '0.65.0']);
    expect(releases[0].publishedAt).toBe('2026-11-30T14:47:21Z');
    expect(releases[1].publishedAt).toBe('2026-11-28T05:12:18Z');
    expect(releases[0].body).toContain('## Breaking Changes');
    expect(releases[1].body).toContain('## Bug Fixes');
    expect(Object.keys(releases[0]).sort()).toEqual(['body', 'publishedAt', 'version']);
  });

  it('skips a tag that is not an app version', () => {
    const releases = parseGitHubReleases([
      { tag_name: 'protocol-v1.0.0', published_at: '2026-11-30T10:00:00Z', body: 'x', draft: false, prerelease: false },
      { tag_name: 'nightly', published_at: '2026-11-30T10:00:00Z', body: 'x', draft: false, prerelease: false },
      { tag_name: 'v0.66.0', published_at: '2026-11-30T10:00:00Z', body: 'x', draft: false, prerelease: false },
    ], '0.65.0');
    expect(releases.map((release) => release.version)).toEqual(['0.66.0']);
  });

  it('orders prereleases by their numbers, beta.2 before beta.10, for a prerelease build', () => {
    const releases = parseGitHubReleases([
      { tag_name: 'v0.66.0-beta.2', published_at: '2026-11-29T10:00:00Z', body: '', draft: false, prerelease: true },
      { tag_name: 'v0.66.0-beta.10', published_at: '2026-11-30T10:00:00Z', body: '', draft: false, prerelease: true },
    ], '0.66.0-beta.1');
    expect(releases.map((release) => release.version)).toEqual(['0.66.0-beta.10', '0.66.0-beta.2']);
  });

  it('answers an empty list for a body that is not a release array', () => {
    expect(parseGitHubReleases({ message: 'rate limited' }, '0.65.0')).toEqual([]);
  });
});

describe('createReleaseHistory', () => {
  it('fetches once and serves the cache until a newer version is known', async () => {
    const fetchJson = vi.fn(async () => RELEASES);
    const history = createReleaseHistory({ fetchJson, runningVersion: '0.65.0' });
    await history.get();
    await history.get('0.66.0');
    expect(fetchJson).toHaveBeenCalledTimes(1);
    expect(fetchJson).toHaveBeenCalledWith(RELEASES_URL);
    await history.get('0.67.0');
    expect(fetchJson).toHaveBeenCalledTimes(2);
  });

  it('answers { ok: false } on a failure, reports it, and tries again next time', async () => {
    const failure = new Error('offline');
    const fetchJson = vi.fn().mockRejectedValueOnce(failure).mockResolvedValueOnce(RELEASES);
    const onFailure = vi.fn();
    const history = createReleaseHistory({ fetchJson, runningVersion: '0.65.0', onFailure });
    expect(await history.get()).toEqual({ ok: false });
    expect(onFailure).toHaveBeenCalledWith(failure);
    const second = await history.get();
    expect(second.ok).toBe(true);
  });
});

describe('versions', () => {
  it('reads a tag and orders versions numerically, a prerelease before its release', () => {
    expect(versionFromTag('v0.66.0')).toBe('0.66.0');
    expect(compareVersions('0.10.0', '0.9.0')).toBeGreaterThan(0);
    expect(compareVersions('0.66.0-beta.1', '0.66.0')).toBeLessThan(0);
    expect(compareVersions('v0.66.0', '0.66.0')).toBe(0);
  });
});
