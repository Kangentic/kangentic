/**
 * The badge on a Browser button (#1518). What a user loses if this goes: a stopped page, which
 * answers no call, still shows the pulsing Play that says an agent is working in it.
 */
import { describe, it, expect } from 'vitest';
import { browserBadgeKind } from '../../src/renderer/components/browser/browser-badge-kind';

describe('browserBadgeKind', () => {
  it.each([
    [undefined, false, 'idle'],
    [undefined, true, 'running'],
    ['crashed', false, 'problems'],
    ['crashed', true, 'problems'],
    ['out-of-memory', true, 'problems'],
  ] as const)('with crash %s and driving %s draws %s', (crash, driving, expected) => {
    expect(browserBadgeKind(crash, driving)).toBe(expected);
  });
});
