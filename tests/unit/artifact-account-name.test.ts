/**
 * The name an artifact link's account goes by (task #1248). A link published from an account that
 * Settings > Accounts still lists is named as that card names it; one whose account was removed keeps
 * the name it had; one nobody knows (another computer, a database reset) has none, so its row draws no
 * account line. What a user loses if this goes: a row that names the wrong account, or a removed
 * account's rows that go anonymous. Tier: Unit.
 */
import { describe, expect, it, vi } from 'vitest';
import type { AgentAccount, AgentAccountsCard } from '../../src/shared/agent/agent-accounts';

vi.mock('../../src/renderer/stores/config-store', () => ({
  useConfigStore: {
    getState: () => ({ config: { notifications: { toasts: { durationSeconds: 4, maxCount: 5 } } } }),
  },
}));

import { artifactAccountNameFor } from '../../src/renderer/stores/accounts-store';

function makeAccount(id: string, email: string): AgentAccount {
  return {
    id,
    agent: 'claude',
    kind: 'folder',
    folderPath: null,
    keyFilePath: null,
    keyNames: [],
    email,
    plan: null,
    status: 'ok',
    position: 1,
    historyPrivate: false,
  } as AgentAccount;
}

function makeCards(accounts: AgentAccount[]): AgentAccountsCard[] {
  return [{ agent: 'claude', kind: 'folder', accounts } as AgentAccountsCard];
}

describe('artifactAccountNameFor', () => {
  it('names an account a card lists, and a card wins over a removed name for the same id', () => {
    const cards = makeCards([makeAccount('account-a', 'dev@example.com')]);
    expect(artifactAccountNameFor(cards, { 'account-a': 'stale@example.com' }, 'account-a')).toBe('dev@example.com');
  });

  it('names an account with no card from the removed names', () => {
    const cards = makeCards([makeAccount('account-a', 'dev@example.com')]);
    expect(artifactAccountNameFor(cards, { 'account-gone': 'former@example.com' }, 'account-gone')).toBe('former@example.com');
  });

  it('names an agent\'s only account, which the context bar would leave unnamed', () => {
    const cards = makeCards([makeAccount('account-solo', 'solo@example.com')]);
    expect(artifactAccountNameFor(cards, {}, 'account-solo')).toBe('solo@example.com');
  });

  it('is null when neither a card nor the removed names know the id', () => {
    const cards = makeCards([makeAccount('account-a', 'dev@example.com')]);
    expect(artifactAccountNameFor(cards, { 'account-gone': 'former@example.com' }, 'account-unknown')).toBeNull();
    expect(artifactAccountNameFor([], {}, 'account-unknown')).toBeNull();
  });
});
