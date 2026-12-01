/**
 * Compare two `major.minor.patch[-pre]` versions, with or without a leading `v`.
 * Negative when `left` is older. A prerelease sorts before its release.
 */
export function compareVersions(left: string, right: string): number {
  const [leftCore, leftPre = ''] = left.replace(/^v/i, '').split('-', 2);
  const [rightCore, rightPre = ''] = right.replace(/^v/i, '').split('-', 2);
  const leftParts = leftCore.split('.').map((part) => Number.parseInt(part, 10) || 0);
  const rightParts = rightCore.split('.').map((part) => Number.parseInt(part, 10) || 0);
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
    const difference = (leftParts[index] ?? 0) - (rightParts[index] ?? 0);
    if (difference !== 0) return difference;
  }
  if (leftPre === rightPre) return 0;
  if (leftPre === '') return 1;
  if (rightPre === '') return -1;
  return leftPre < rightPre ? -1 : 1;
}
