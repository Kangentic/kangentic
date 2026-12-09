import { describe, expect, it } from 'vitest';
import { hasRoom } from '../../src/main/accounts/account-order';
import { accountFreesAt, isLiveRateLimitWindow, type AgentAccount } from '../../src/shared/agent/agent-accounts';
import type { RateLimitWindow } from '../../src/shared/types';

const NOW = 1_800_000_000;

function windowAt(used: number, resetsAt: number, id: 'five-hour' | 'seven-day' = 'seven-day'): RateLimitWindow {
  return {
    id,
    label: id === 'five-hour' ? '5h session' : '7d weekly',
    iconKind: id === 'five-hour' ? 'session' : 'period',
    usedPercentage: used,
    resetsAt,
    windowDurationSeconds: id === 'five-hour' ? 18_000 : 604_800,
  };
}

function accountWith(usage: RateLimitWindow[]): AgentAccount {
  return {
    id: 'a',
    agent: 'claude',
    kind: 'folder',
    folderPath: null,
    keyFilePath: null,
    keyNames: [],
    email: 'a@example.com',
    plan: null,
    status: 'ok',
    position: 1,
    historyPrivate: false,
    lastUsage: usage,
    lastUsageAt: null,
    absentWindowIds: [],
    createdAt: '2026-11-09T00:00:00.000Z',
  } as AgentAccount;
}

interface FreesAtCase {
  name: string;
  windows: RateLimitWindow[];
  freesAt: number | null;
  someLiveFull: boolean;
}

const CASES: FreesAtCase[] = [
  { name: 'no windows', windows: [], freesAt: null, someLiveFull: false },
  { name: 'one window at 99', windows: [windowAt(99, NOW + 3_600)], freesAt: null, someLiveFull: false },
  { name: 'a full window that already reset', windows: [windowAt(100, NOW - 1)], freesAt: null, someLiveFull: false },
  { name: 'a full window resetting exactly now', windows: [windowAt(100, NOW)], freesAt: null, someLiveFull: false },
  { name: 'a live full window', windows: [windowAt(100, NOW + 3_600)], freesAt: NOW + 3_600, someLiveFull: true },
  {
    name: 'two live full windows',
    windows: [windowAt(100, NOW + 3_600, 'five-hour'), windowAt(100, NOW + 86_400)],
    freesAt: NOW + 86_400,
    someLiveFull: true,
  },
  {
    name: 'two live full windows, the later one listed first',
    windows: [windowAt(100, NOW + 86_400), windowAt(100, NOW + 3_600, 'five-hour')],
    freesAt: NOW + 86_400,
    someLiveFull: true,
  },
  {
    name: 'a live full window beside an expired full one',
    windows: [windowAt(100, NOW - 60, 'five-hour'), windowAt(100, NOW + 7_200)],
    freesAt: NOW + 7_200,
    someLiveFull: true,
  },
  { name: 'a full window with no reset time', windows: [windowAt(100, 0)], freesAt: null, someLiveFull: true },
  {
    name: 'a full window with no reset time beside one with a real reset',
    windows: [windowAt(100, 0, 'five-hour'), windowAt(100, NOW + 3_600)],
    freesAt: null,
    someLiveFull: true,
  },
];

describe('accountFreesAt', () => {
  it.each(CASES)('$name', ({ windows, freesAt }) => {
    expect(accountFreesAt(windows, NOW)).toBe(freesAt);
  });
});

describe('isLiveRateLimitWindow', () => {
  it('counts a window with no reset time, and one that resets after now', () => {
    expect(isLiveRateLimitWindow(windowAt(50, 0), NOW)).toBe(true);
    expect(isLiveRateLimitWindow(windowAt(50, NOW + 1), NOW)).toBe(true);
  });

  it('does not count a window whose reset is now or past', () => {
    expect(isLiveRateLimitWindow(windowAt(50, NOW), NOW)).toBe(false);
    expect(isLiveRateLimitWindow(windowAt(50, NOW - 1), NOW)).toBe(false);
  });
});

describe('hasRoom reads windows as accountFreesAt does', () => {
  it.each(CASES)('$name', ({ windows, freesAt, someLiveFull }) => {
    const account = accountWith(windows);
    expect(hasRoom(account, NOW)).toBe(!someLiveFull);
    if (freesAt !== null) expect(hasRoom(account, NOW)).toBe(false);
  });
});
