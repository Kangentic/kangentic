/**
 * The usage refresher's next-reset timer with the agent's own login removed from the list (task
 * #1347). A removed row is read by nothing and shown nowhere, so its stored reset must not wake a
 * pass: the user would have the app read every account for a row they cannot see. Tier: Unit.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountUsageRefresher } from '../../src/main/accounts/account-usage';
import type { AgentAccount } from '../../src/shared/agent/agent-accounts';
import type { RateLimitWindow } from '../../src/shared/types';

const NOW_MS = 1_800_000_000_000;
const NOW_SECONDS = NOW_MS / 1000;

function weekly(resetsAt: number): RateLimitWindow {
  return { id: 'seven-day', label: '7d weekly', iconKind: 'period', usedPercentage: 10, resetsAt, windowDurationSeconds: 604_800 };
}

function account(id: string, resetsInSeconds: number, overrides: Partial<AgentAccount> = {}): AgentAccount {
  return {
    id, agent: 'multi', kind: 'folder', folderPath: null, keyFilePath: null, keyNames: [],
    email: `${id}@example.com`, orgId: null, plan: 'Pro', status: 'ok', position: 1, historyPrivate: false,
    lastUsage: [weekly(NOW_SECONDS + resetsInSeconds)], lastUsageAt: new Date(NOW_MS - 1000).toISOString(),
    absentWindowIds: [], refusedAt: null, refusalText: null, hiddenAt: null, createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function rig(accounts: AgentAccount[]) {
  const refreshUsage = vi.fn(async () => true);
  const refresher = new AccountUsageRefresher(
    { refreshUsage, refreshIdentity: vi.fn(async () => null), checkHomeIdentity: vi.fn(async () => null), checkPlan: vi.fn(async () => 'refused' as const) },
    { listAccounts: () => accounts, now: () => NOW_MS },
  );
  return { refresher, refreshUsage };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('AccountUsageRefresher next-reset timer with a removed own login', () => {
  const HIDDEN_AT = '2026-12-05T10:00:00.000Z';

  it('is not woken by a removed row whose reset is earlier than every listed row\'s', async () => {
    const { refresher, refreshUsage } = rig([
      account('own', 5 * 60, { kind: 'default', hiddenAt: HIDDEN_AT }),
      account('listed-one', 3 * 3600),
      account('listed-two', 5 * 3600),
    ]);

    await refresher.refreshAll('scheduled');
    expect(vi.getTimerCount()).toBe(0);
    const readsAfterPass = refreshUsage.mock.calls.length;

    // Past the hidden row's reset, no pass runs for it.
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(refreshUsage).toHaveBeenCalledTimes(readsAfterPass);
    refresher.dispose();
  });

  // The control: the same rows with the own login listed arm the timer for its earlier reset.
  it('arms the timer for that same earlier reset when the own login is listed', async () => {
    const { refresher } = rig([
      account('own', 5 * 60, { kind: 'default' }),
      account('listed-one', 3 * 3600),
      account('listed-two', 5 * 3600),
    ]);

    await refresher.refreshAll('scheduled');

    expect(vi.getTimerCount()).toBe(1);
    refresher.dispose();
  });
});
