/**
 * Kangentic's GitHub releases, for the Updates page's links and a blocked
 * install's download link. Matches electron-builder.yml's `publish` block
 * (owner Kangentic, repo kangentic) and the `vX.Y.Z` tag `/release` creates.
 */

/** Every published release, newest first. */
export const RELEASES_PAGE_URL = 'https://github.com/Kangentic/kangentic/releases';

/** The release page for `version`, or the releases list when none is known. */
export function releasePageUrl(version?: string): string {
  return version ? `${RELEASES_PAGE_URL}/tag/v${encodeURIComponent(version)}` : RELEASES_PAGE_URL;
}
