/**
 * Which host mark a PR pill's tip draws before its head. A mark for a
 * self-managed server would name a vendor the link does not prove, so only the
 * hosts the artifact-platform table pins get one.
 */
import { describe, expect, it } from 'vitest';
import { prHostMarkId } from '../../src/renderer/components/PrLink';

describe('prHostMarkId', () => {
  it.each([
    ['https://github.com/owner/repo/pull/12', 'github'],
    ['https://bitbucket.org/acme/web/pull-requests/3', 'bitbucket'],
  ])('gives %s the %s mark', (prUrl, platformId) => {
    expect(prHostMarkId(prUrl)).toBe(platformId);
  });

  it.each([
    'https://bitbucket.example.com/projects/P/repos/r/pull-requests/1',
    'https://git.example.com/group/app/-/merge_requests/4',
    'not a link',
  ])('gives %s no mark', (prUrl) => {
    expect(prHostMarkId(prUrl)).toBeNull();
  });
});
