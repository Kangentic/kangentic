/** `1.2.3-beta.1` as its core and its prerelease (empty for a release). */
function splitVersion(version: string): { core: string; prerelease: string } {
  const withoutPrefix = version.replace(/^v/i, '');
  const dashIndex = withoutPrefix.indexOf('-');
  return dashIndex < 0
    ? { core: withoutPrefix, prerelease: '' }
    : { core: withoutPrefix.slice(0, dashIndex), prerelease: withoutPrefix.slice(dashIndex + 1) };
}

/** Prerelease identifiers in semver's order: numbers by value and before words. */
function comparePrereleases(left: string, right: string): number {
  const leftIdentifiers = left.split('.');
  const rightIdentifiers = right.split('.');
  for (let index = 0; index < Math.max(leftIdentifiers.length, rightIdentifiers.length); index += 1) {
    const leftIdentifier = leftIdentifiers[index];
    const rightIdentifier = rightIdentifiers[index];
    if (leftIdentifier === undefined) return -1;
    if (rightIdentifier === undefined) return 1;
    if (leftIdentifier === rightIdentifier) continue;
    const leftIsNumber = /^\d+$/.test(leftIdentifier);
    const rightIsNumber = /^\d+$/.test(rightIdentifier);
    if (leftIsNumber && rightIsNumber) return Number(leftIdentifier) - Number(rightIdentifier);
    if (leftIsNumber) return -1;
    if (rightIsNumber) return 1;
    return leftIdentifier < rightIdentifier ? -1 : 1;
  }
  return 0;
}

/**
 * Compare two `major.minor.patch[-pre]` versions, with or without a leading `v`.
 * Negative when `left` is older. A prerelease sorts before its release, and
 * `beta.2` before `beta.10`.
 *
 * Not `compareVersions` in `announcements.ts`, which treats a prerelease as
 * equal to its release on purpose: an announcement aimed at 0.4.0 reaches
 * 0.4.0-beta.1 too. The Updates page orders releases, where they differ.
 */
export function compareVersions(left: string, right: string): number {
  const leftVersion = splitVersion(left);
  const rightVersion = splitVersion(right);
  const leftParts = leftVersion.core.split('.').map((part) => Number.parseInt(part, 10) || 0);
  const rightParts = rightVersion.core.split('.').map((part) => Number.parseInt(part, 10) || 0);
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
    const difference = (leftParts[index] ?? 0) - (rightParts[index] ?? 0);
    if (difference !== 0) return difference;
  }
  if (leftVersion.prerelease === rightVersion.prerelease) return 0;
  if (leftVersion.prerelease === '') return 1;
  if (rightVersion.prerelease === '') return -1;
  return comparePrereleases(leftVersion.prerelease, rightVersion.prerelease);
}
