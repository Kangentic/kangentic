/**
 * Pins what decides whether the Usage toolbar shows its Cost / Tokens switch
 * while a range's read is out.
 *
 * What a user loses if it goes: read from the active range alone, the switch
 * left the toolbar for as long as an unread range took to load, and the range
 * buttons beside it moved under the pointer that had just clicked one.
 */
import { describe, expect, it } from 'vitest';
import type { UsageDashboardStats } from '../../src/shared/types';
import { resolveCostKnown, type DashboardCacheEntry } from '../../src/renderer/stores/usage-dashboard-store';

/** The function reads only `kpis.costKnown` and `fetchedAt`. */
function entry(costKnown: boolean, fetchedAt: number): DashboardCacheEntry {
  return { payload: { kpis: { costKnown } } as unknown as UsageDashboardStats, fetchedAt };
}

describe('resolveCostKnown', () => {
  it('is awaiting until any range has been read', () => {
    expect(resolveCostKnown(null, {}, null)).toBe('awaiting');
    expect(resolveCostKnown('all:all:live:base:full', {}, null)).toBe('awaiting');
  });

  it('answers from the active range once it is read', () => {
    const cache = { week: entry(true, 10), live: entry(false, 20) };
    expect(resolveCostKnown('week', cache, null)).toBe('known');
    expect(resolveCostKnown('live', cache, null)).toBe('unknown');
  });

  it('keeps the newest read range\'s answer while an unread range loads', () => {
    expect(resolveCostKnown('month', { week: entry(false, 10), live: entry(true, 20) }, null)).toBe('known');
    expect(resolveCostKnown('month', { week: entry(true, 10), live: entry(false, 20) }, null)).toBe('unknown');
  });

  it('says unknown for an unread range whose read failed', () => {
    expect(resolveCostKnown('month', { live: entry(true, 20) }, 'the index is busy')).toBe('unknown');
    expect(resolveCostKnown('month', {}, 'the index is busy')).toBe('unknown');
  });

  it('lets the active range\'s own answer stand over an error from a refresh', () => {
    expect(resolveCostKnown('live', { live: entry(true, 20) }, 'the index is busy')).toBe('known');
  });
});
