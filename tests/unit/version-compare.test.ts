/**
 * The Updates page orders releases with `compareVersions`, where a prerelease
 * sorts before its release and identifiers compare the way semver says (task
 * #1264). A wrong order puts an older build above a newer one.
 */
import { describe, expect, it } from 'vitest';
import { compareVersions } from '../../src/shared/release/version-compare';

describe('compareVersions', () => {
  it('orders prerelease numbers by value, not as text', () => {
    expect(compareVersions('1.2.3-beta.1', '1.2.3-beta.2')).toBeLessThan(0);
    expect(compareVersions('1.2.3-beta.2', '1.2.3-beta.10')).toBeLessThan(0);
    expect(compareVersions('1.2.3-beta.10', '1.2.3-beta.2')).toBeGreaterThan(0);
  });

  it('puts a numeric identifier before a word identifier', () => {
    expect(compareVersions('1.0.0-1', '1.0.0-alpha')).toBeLessThan(0);
    expect(compareVersions('1.0.0-alpha', '1.0.0-1')).toBeGreaterThan(0);
  });

  it('puts a shorter prerelease before a longer one with the same prefix', () => {
    expect(compareVersions('1.0.0-alpha', '1.0.0-alpha.1')).toBeLessThan(0);
    expect(compareVersions('1.0.0-alpha.1', '1.0.0-alpha')).toBeGreaterThan(0);
  });

  it('puts a prerelease before its release', () => {
    expect(compareVersions('1.2.3-beta.1', '1.2.3')).toBeLessThan(0);
    expect(compareVersions('1.2.3', '1.2.3-beta.1')).toBeGreaterThan(0);
  });

  it('ignores a leading v and compares the core numerically', () => {
    expect(compareVersions('v1.2.3', '1.2.3')).toBe(0);
    expect(compareVersions('0.10.0', '0.9.0')).toBeGreaterThan(0);
  });
});
