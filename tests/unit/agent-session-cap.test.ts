/**
 * `agentSessionCap` is the one reading of the Agent queue switch and the cap number.
 * Every consumer (the queue, the board summary, the phone, the task window) shows what
 * it returns, so a wrong branch here shows a number the queue is not using.
 */
import { describe, it, expect } from 'vitest';
import { agentSessionCap } from '../../src/shared/agent/agent-session-cap';

describe('agentSessionCap', () => {
  it.each<[string, Parameters<typeof agentSessionCap>[0], number | null]>([
    ['a null agent block reads as no limit', null, null],
    ['an undefined agent block reads as no limit', undefined, null],
    ['an absent switch reads as on, the shipped default', { maxConcurrentSessions: 8 }, 8],
    ['a switch that is on returns the number', { maxConcurrentSessionsEnabled: true, maxConcurrentSessions: 5 }, 5],
    ['a switch that is off reads as no limit, whatever the number says', { maxConcurrentSessionsEnabled: false, maxConcurrentSessions: 5 }, null],
  ])('%s', (_label, agent, expected) => {
    expect(agentSessionCap(agent)).toBe(expected);
  });
});
