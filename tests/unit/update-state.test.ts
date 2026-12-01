/**
 * `updateNeedsAttention` decides which updater phases show the exclamation
 * cloud and the accent pill: the phases the user has something to do about.
 */
import { describe, expect, it } from 'vitest';
import { updateNeedsAttention } from '../../src/renderer/components/updates/update-state';
import type { UpdatePhase } from '../../src/shared/types';

describe('updateNeedsAttention', () => {
  const phases: Array<{ phase: UpdatePhase; needsAttention: boolean }> = [
    { phase: 'idle', needsAttention: false },
    { phase: 'checking', needsAttention: false },
    { phase: 'downloading', needsAttention: false },
    { phase: 'up-to-date', needsAttention: false },
    { phase: 'ready', needsAttention: true },
    { phase: 'waiting', needsAttention: true },
    { phase: 'blocked', needsAttention: true },
  ];

  it.each(phases)('$phase needs attention: $needsAttention', ({ phase, needsAttention }) => {
    expect(updateNeedsAttention(phase)).toBe(needsAttention);
  });
});
