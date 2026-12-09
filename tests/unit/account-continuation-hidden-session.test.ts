/**
 * A session still running on the agent's own login after the user removed it from the list (task
 * #1347). `ordered` leaves that row out, so the continuation and the task switcher find the
 * session's account through `accountById`. Without it a session at its usage limit never moves, a
 * refused one never goes on where it is, and `kangentic_switch_account` does not know what the
 * session runs as. Tier: Unit.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountContinuation, CONTINUE_PROMPT, type LimitedSession } from '../../src/main/accounts/account-continuation';
import { createTaskAccountSwitcher, type TaskAccountSwitcherHandle } from '../../src/main/accounts/account-task-switch';
import type { AgentAccount } from '../../src/shared/agent/agent-accounts';

const NOW_MS = 1_800_000_000_000;
const NOW = NOW_MS / 1000;

function account(overrides: Partial<AgentAccount> & Pick<AgentAccount, 'id'>): AgentAccount {
  return {
    agent: 'test-agent',
    kind: 'folder',
    folderPath: null,
    keyFilePath: null,
    keyNames: [],
    email: `${overrides.id}@example.com`,
    orgId: null,
    plan: 'Max',
    status: 'ok',
    position: 1,
    historyPrivate: false,
    lastUsage: null,
    lastUsageAt: null,
    absentWindowIds: [],
    refusedAt: null,
    refusalText: null,
    hiddenAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function used(usedPercentage: number): AgentAccount['lastUsage'] {
  return [{ id: 'seven-day', label: '7d weekly', iconKind: 'period', usedPercentage, resetsAt: NOW + 86_400, windowDurationSeconds: 604_800 }];
}

/** The own login the user removed: it holds the session, and `ordered` does not list it. */
function hiddenOwn(usedPercentage: number, overrides: Partial<AgentAccount> = {}): AgentAccount {
  return account({ id: 'own', kind: 'default', hiddenAt: '2026-12-05T10:00:00.000Z', lastUsage: used(usedPercentage), ...overrides });
}

const SESSION: LimitedSession = { sessionId: 'session-1', taskId: 'task-1', projectId: 'project-1', agent: 'test-agent', accountId: 'own' };

function rig(options: {
  accounts: AgentAccount[];
  session?: LimitedSession;
  openingPrompt?: string | null;
  withAccountById?: boolean;
}) {
  const accounts = options.accounts;
  const readUsageNow = vi.fn(async () => undefined);
  const continueOn = vi.fn(async () => true);
  const notifySwitched = vi.fn();
  const notifyAllFull = vi.fn();
  const notifyRefusedWaiting = vi.fn();
  const markRefused = vi.fn();
  const live: LimitedSession = options.session ?? SESSION;
  const continuation = new AccountContinuation({
    readConfig: () => ({ orderMode: 'manual', autoSwitchAtLimit: true }),
    findTaskSession: (sessionId) => (live.sessionId === sessionId ? live : null),
    canContinue: () => true,
    openingPrompt: () => (options.openingPrompt === undefined ? 'Read the handoff.' : options.openingPrompt),
    isUsageLimitFailure: (_agent, detail) => detail.includes('rate_limit'),
    isPlanRefusal: (_agent, detail) => detail.includes('plan_refused'),
    markRefused,
    notifyRefusedWaiting,
    // What the real service lists: every row that is not hidden.
    ordered: () => accounts.filter((entry) => !entry.hiddenAt),
    accountById: options.withAccountById === false ? undefined : (accountId) => accounts.find((entry) => entry.id === accountId) ?? null,
    readUsageNow,
    continueOn,
    notifySwitched,
    notifyAllFull,
    now: () => NOW_MS,
  });
  return { continuation, accounts, readUsageNow, continueOn, notifySwitched, notifyAllFull, notifyRefusedWaiting };
}

describe('AccountContinuation with the session on a removed own login', () => {
  it('moves a session at its limit to the one listed account, finding its own row by id', async () => {
    const { continuation, continueOn, notifySwitched, readUsageNow } = rig({
      accounts: [hiddenOwn(100), account({ id: 'two', position: 2, lastUsage: used(40) })],
    });

    expect(await continuation.onTurnFailure('session-1', 'rate_limit')).toBe('continued');

    expect(continueOn).toHaveBeenCalledWith(SESSION, 'two', CONTINUE_PROMPT);
    expect(readUsageNow.mock.calls.map(([accountId]) => accountId)).toEqual(['own', 'two']);
    expect(notifySwitched).toHaveBeenCalledTimes(1);
  });

  it('leaves the session alone when no other account is listed', async () => {
    const { continuation, continueOn, readUsageNow } = rig({ accounts: [hiddenOwn(100)] });

    expect(await continuation.onTurnFailure('session-1', 'rate_limit')).toBe('ignored');

    expect(readUsageNow).not.toHaveBeenCalled();
    expect(continueOn).not.toHaveBeenCalled();
  });

  it('moves a resumed session that starts on the removed login at its limit, carrying its opening prompt', async () => {
    const resumed: LimitedSession = { ...SESSION, resuming: true };
    const { continuation, continueOn } = rig({
      accounts: [hiddenOwn(100), account({ id: 'two', position: 2, lastUsage: used(40) })],
      session: resumed,
    });

    expect(await continuation.onSessionStarted('session-1')).toBe('continued');

    expect(continueOn).toHaveBeenCalledWith(resumed, 'two', 'Read the handoff.');
  });

  // The refusal path: a session waiting on its refused account goes on where it is once a check turn
  // is answered. That needs the session's own row, which is not listed.
  it('goes on where it is on the removed login once its refusal is lifted, rather than moving to the listed account', async () => {
    const { continuation, accounts, continueOn, notifyRefusedWaiting } = rig({
      accounts: [
        hiddenOwn(0, { status: 'no-subscription', refusedAt: '2026-12-01T16:38:46.000Z' }),
        account({ id: 'two', position: 2, lastUsage: used(100) }),
      ],
    });

    expect(await continuation.onTurnFailure('session-1', 'plan_refused')).toBe('waiting');
    expect(notifyRefusedWaiting).toHaveBeenCalledTimes(1);
    expect(continueOn).not.toHaveBeenCalled();

    // The check turn was answered, and the listed account freed up too.
    accounts[0] = { ...accounts[0], status: 'ok', refusedAt: null };
    accounts[1] = { ...accounts[1], lastUsage: used(0) };
    await continuation.recheck();

    expect(continueOn).toHaveBeenCalledTimes(1);
    expect(continueOn).toHaveBeenCalledWith(SESSION, 'own', CONTINUE_PROMPT);
  });
});

describe('createTaskAccountSwitcher with the session on a removed own login', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const OWN = account({ id: 'own', agent: 'claude', kind: 'default', email: 'alice@example.com', hiddenAt: '2026-12-05T10:00:00.000Z' });
  const BOB = account({ id: 'bob', agent: 'claude', email: 'bob@example.com', position: 2 });
  const ALICE_TWIN = account({ id: 'twin', agent: 'claude', email: 'alice@example.com', position: 3 });

  function build(listed: AgentAccount[], withAccountById: boolean): { handle: TaskAccountSwitcherHandle; restartOn: ReturnType<typeof vi.fn> } {
    const restartOn = vi.fn().mockResolvedValue(true);
    const handle = createTaskAccountSwitcher({
      liveSession: () => ({ id: 'session-1', projectId: 'project-1', accountId: 'own' }),
      agentOf: () => 'claude',
      sessionsCanMove: () => true,
      ordered: () => listed,
      accountById: withAccountById ? (accountId) => [OWN, ...listed].find((entry) => entry.id === accountId) ?? null : undefined,
      onTurnEnded: () => () => undefined,
      restartOn,
      reportFailure: vi.fn(),
      turnEndBoundMs: 60_000,
      nowSeconds: () => NOW,
    });
    return { handle, restartOn };
  }

  it('knows the session runs as the removed login, so a refusal names it as the current account', async () => {
    const { handle } = build([BOB], true);

    const result = await handle.switchAccount('task-1', 'nobody@example.com');

    expect(result).toMatchObject({ ok: false, reason: 'unknown-account', current: 'alice@example.com', runnable: ['bob@example.com'] });
  });

  it('refuses a switch to a listed row that names the login the session already runs as', async () => {
    const { handle, restartOn } = build([BOB, ALICE_TWIN], true);

    const result = await handle.switchAccount('task-1', 'alice@example.com');

    expect(result).toMatchObject({ ok: false, reason: 'already-on-account', current: 'alice@example.com' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(restartOn).not.toHaveBeenCalled();
  });
});
