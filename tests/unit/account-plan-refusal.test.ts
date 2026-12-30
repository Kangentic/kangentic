/**
 * A Claude account whose plan ran out (task #1278). Claude refuses every turn on it
 * (`oauth_org_not_allowed`) while `claude auth status` keeps reporting the old plan, so the
 * refusal is stored as a mark that a sign-in read answering `ok` cannot clear. These pin what the
 * owner loses if any of it goes: the mark surviving the sign-in read, no spawn, Automatic order or
 * Switch to picking the account, the task session moving on with no usage read of the refused
 * account first, the check turn that brings it back, and Claude's own classification of both the
 * hook's code and a check turn's JSON (measured on Claude Code 2.1.333).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountContinuation, CONTINUE_PROMPT, type AccountContinuationDependencies, type LimitedSession } from '../../src/main/accounts/account-continuation';
import { AccountService, type AccountServiceDependencies } from '../../src/main/accounts/account-service';
import { createTaskAccountSwitcher } from '../../src/main/accounts/account-task-switch';
import { EmptyUsageReadError, PlanCheckError, type AccountIdentity, type FolderAccountSupport, type PlanCheck } from '../../src/main/accounts/account-support';
import { isClaudePlanRefusal, parseClaudePlanCheck } from '../../src/main/agent/adapters/claude/accounts';
import type { AgentAdapter } from '../../src/main/agent/agent-adapter';
import { accountsReporter } from '../../src/main/accounts/account-report';
import { runGlobalMigrations } from '../../src/main/db/migrations/global-schema';
import { AgentAccountRepository } from '../../src/main/db/repositories/agent-account-repository';
import type { AgentAccount, AgentAccountsConfig } from '../../src/shared/agent/agent-accounts';

const NOW_MS = 1_800_000_000_000;
const NOW = NOW_MS / 1000;
const AGENT = 'test-agent';
const REFUSAL_TEXT = 'Claude Code can\'t use your Claude subscription, usually because a payment is past due.';

/** The JSON `claude -p hi --output-format json` printed for a lapsed plan on 2.1.333 (trimmed of usage fields). */
const MEASURED_REFUSED_RESULT = JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: true,
  api_error_status: 403,
  api_error_code: 'oauth_not_allowed_for_organization',
  api_error_type: 'permission_error',
  result: 'Claude Code can\'t use your Claude subscription, usually because a payment is past due · Pay or renew at https://claude.ai/settings/billing (if you just paid, try again shortly), or use an Anthropic API key instead',
  terminal_reason: 'api_error',
});

describe('Claude classifies a refused account', () => {
  it('reads the hook codes that refuse the account itself, and no other', () => {
    expect(isClaudePlanRefusal('oauth_org_not_allowed')).toBe(true);
    expect(isClaudePlanRefusal('account_on_hold')).toBe(true);
    expect(isClaudePlanRefusal('billing_error')).toBe(true);
    // A limit, an overload and an expired login each have their own way back.
    expect(isClaudePlanRefusal('rate_limit')).toBe(false);
    expect(isClaudePlanRefusal('server_error')).toBe(false);
    expect(isClaudePlanRefusal('authentication_failed')).toBe(false);
  });

  it('reads the measured check-turn JSON as refused, with Claude\'s first sentence', () => {
    expect(parseClaudePlanCheck(MEASURED_REFUSED_RESULT)).toEqual({ outcome: 'refused', text: REFUSAL_TEXT });
  });

  it('reads an answered turn as answered, and output that is no result as no answer', () => {
    expect(parseClaudePlanCheck(JSON.stringify({ type: 'result', is_error: false, result: 'Hello' }))).toEqual({ outcome: 'answered' });
    expect(parseClaudePlanCheck('')).toBeNull();
    expect(parseClaudePlanCheck('Error: something')).toBeNull();
    // An error that does not refuse the account (an overload) is no answer about it.
    expect(parseClaudePlanCheck(JSON.stringify({ type: 'result', is_error: true, api_error_status: 529, api_error_type: 'overloaded_error' }))).toBeNull();
  });
});

describe('AccountService: the refusal mark', () => {
  let root: string;
  let home: string;
  let database: Database.Database;
  let repository: AgentAccountRepository;
  let config: AgentAccountsConfig;
  let identity: AccountIdentity;
  let planCheck: PlanCheck | Error;
  let checkPlan: ReturnType<typeof vi.fn>;
  let reports: Array<Parameters<NonNullable<AccountServiceDependencies['reportProblem']>>>;
  let currentMs: number;
  let adapterHasCheckPlan: boolean;
  let usageCacheStale: boolean;
  let extraDependencies: Partial<AccountServiceDependencies>;
  // Runs inside a usage read, as another path marking the row while the read is in flight.
  let duringUsageRead: (() => void) | null;

  function deferred<Value>(): { promise: Promise<Value>; resolve: (value: Value) => void; reject: (reason: unknown) => void } {
    let resolve!: (value: Value) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<Value>((resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
    });
    return { promise, resolve, reject };
  }

  /** Lets every promise chain already started run to its end (a check's `finally`, a sign-in read). */
  async function settle(): Promise<void> {
    for (let pass = 0; pass < 5; pass += 1) await new Promise<void>((resolve) => setImmediate(resolve));
  }

  function folderSupport(): FolderAccountSupport {
    return {
      kind: 'folder',
      accountEnv: (accountFolder) => ({ TEST_AGENT_HOME: accountFolder }),
      homeEnvVars: ['TEST_AGENT_HOME'],
      defaultHome: () => home,
      loginArgs: ['login'],
      sharedEntries: [],
      identify: async () => identity,
      readIdleUsage: async () => {
        duringUsageRead?.();
        // How a lapsed plan's read looks (task #1279): the run works and its cache stays old.
        if (usageCacheStale) throw new EmptyUsageReadError('cache-stale', { cacheAge: '1h_to_1d' });
        return [];
      },
      checkPlan: adapterHasCheckPlan ? checkPlan : undefined,
      overridingCredentialEnvVars: [],
    };
  }

  function service(): AccountService {
    const adapter = { name: AGENT, accounts: folderSupport() } as unknown as AgentAdapter;
    return new AccountService({
      repository,
      getAdapter: (agent) => (agent === AGENT ? adapter : undefined),
      listAdapters: () => [adapter],
      configDir: path.join(root, 'config'),
      readConfig: () => config,
      writeConfig: (next) => { config = next; },
      reportProblem: (...reportArguments) => { reports.push(reportArguments); },
      resolveCliPath: async () => '/usr/bin/test-cli',
      now: () => currentMs,
      ...extraDependencies,
    });
  }

  /** The agent's own login (account #1) and a folder account, both signed in with room. */
  function seedTwoAccounts(accountService: AccountService): { own: AgentAccount; other: AgentAccount } {
    const own = accountService.ensureDefaultAccount(AGENT)!;
    repository.updateIdentity(own.id, { email: 'owner@example.com', orgId: null, plan: 'Max', status: 'ok' });
    const folderPath = path.join(root, 'config', 'accounts', AGENT, '2');
    fs.mkdirSync(folderPath, { recursive: true });
    const other = repository.insert({ agent: AGENT, kind: 'folder', folderPath, email: 'work@example.com', plan: 'Max' });
    // Account #1's week resets soonest, so Automatic puts it first: the Dec 1 order.
    repository.updateUsage(own.id, [{ id: 'seven-day', label: '7d weekly', iconKind: 'period', usedPercentage: 1, resetsAt: NOW + 86_400, windowDurationSeconds: 604_800 }]);
    repository.updateUsage(other.id, [{ id: 'seven-day', label: '7d weekly', iconKind: 'period', usedPercentage: 0, resetsAt: NOW + 5 * 86_400, windowDurationSeconds: 604_800 }]);
    return { own: repository.getById(own.id)!, other: repository.getById(other.id)! };
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-plan-refusal-'));
    home = path.join(root, 'home');
    fs.mkdirSync(home, { recursive: true });
    database = new Database(':memory:');
    runGlobalMigrations(database);
    repository = new AgentAccountRepository(() => database);
    config = { orderMode: 'automatic', autoSwitchAtLimit: true };
    identity = { signedIn: true, email: 'owner@example.com', plan: 'Max', hasSubscription: true };
    planCheck = { outcome: 'refused', text: REFUSAL_TEXT };
    checkPlan = vi.fn(async () => {
      if (planCheck instanceof Error) throw planCheck;
      return planCheck;
    });
    reports = [];
    currentMs = NOW_MS;
    adapterHasCheckPlan = true;
    usageCacheStale = false;
    extraDependencies = {};
    duringUsageRead = null;
  });

  afterEach(() => {
    database.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('marks the account no-subscription, reports the code once, and reads the provider\'s words', async () => {
    const accountService = service();
    const { own } = seedTwoAccounts(accountService);
    accountService.notePlanRefused(own.id, 'oauth_org_not_allowed');
    accountService.notePlanRefused(own.id, 'oauth_org_not_allowed');
    await vi.waitFor(() => expect(repository.getById(own.id)?.refusalText).toBe(REFUSAL_TEXT));
    const marked = repository.getById(own.id)!;
    expect(marked.status).toBe('no-subscription');
    expect(marked.refusedAt).toBe(new Date(NOW_MS).toISOString());
    // One report, the code as a tag, and no provider text anywhere in it.
    const planReports = reports.filter(([problem]) => problem === 'plan-refused');
    expect(planReports).toHaveLength(1);
    expect(planReports[0][4]).toEqual({ error_code: 'oauth_org_not_allowed' });
    expect(JSON.stringify(planReports[0])).not.toContain('subscription');
    // The check that fetched the words ran once, on the agent's own home.
    expect(checkPlan).toHaveBeenCalledTimes(1);
    expect(checkPlan).toHaveBeenCalledWith('/usr/bin/test-cli', null);
  });

  it('survives a later sign-in read that still answers ok with the old plan', async () => {
    const accountService = service();
    const { own } = seedTwoAccounts(accountService);
    accountService.notePlanRefused(own.id, 'oauth_org_not_allowed');
    const refreshed = await accountService.refreshIdentity(own.id);
    expect(refreshed?.status).toBe('no-subscription');
    expect(refreshed?.refusedAt).not.toBeNull();
  });

  it('is passed over by the spawn chooser, Automatic order and Switch to', async () => {
    const accountService = service();
    const { own, other } = seedTwoAccounts(accountService);
    // Before the mark, Automatic puts account #1 first and a spawn takes it.
    expect(accountService.ordered(AGENT)[0].id).toBe(own.id);
    accountService.notePlanRefused(own.id, 'oauth_org_not_allowed');
    expect(accountService.ordered(AGENT).map((account) => account.id)).toEqual([other.id, own.id]);
    expect((await accountService.resolveForSpawn(AGENT))?.id).toBe(other.id);
    expect(accountService.switchTo(own.id)).toBe(false);
  });

  it('clears the mark when a check turn is answered, and keeps it when refused or unanswered', async () => {
    const accountService = service();
    const { own } = seedTwoAccounts(accountService);
    accountService.notePlanRefused(own.id, 'oauth_org_not_allowed');
    await vi.waitFor(() => expect(checkPlan).toHaveBeenCalledTimes(1));

    planCheck = new PlanCheckError();
    await expect(accountService.checkPlan(own.id)).rejects.toBeInstanceOf(PlanCheckError);
    expect(repository.getById(own.id)?.status).toBe('no-subscription');

    planCheck = { outcome: 'refused', text: REFUSAL_TEXT };
    expect(await accountService.checkPlan(own.id)).toBe('refused');
    expect(repository.getById(own.id)?.status).toBe('no-subscription');

    planCheck = { outcome: 'answered' };
    expect(await accountService.checkPlan(own.id)).toBe('answered');
    expect(repository.getById(own.id)).toMatchObject({ status: 'ok', refusedAt: null, refusalText: null });
  });

  it('clears the mark when the home takes another login', async () => {
    const accountService = service();
    const { other } = seedTwoAccounts(accountService);
    accountService.notePlanRefused(other.id, 'oauth_org_not_allowed');
    identity = { signedIn: true, email: 'someone-new@example.com', plan: 'Pro', hasSubscription: true };
    await accountService.refreshIdentity(other.id);
    expect(repository.getById(other.id)?.refusedAt).toBeNull();
  });

  it('checks an account once after a failed background run, and not again within 15 minutes', async () => {
    const accountService = service();
    const { other } = seedTwoAccounts(accountService);
    planCheck = { outcome: 'answered' };
    void accountService.checkPlanWhenInDoubt(other.id, 'failed-run');
    void accountService.checkPlanWhenInDoubt(other.id, 'failed-run');
    await vi.waitFor(() => expect(checkPlan).toHaveBeenCalledTimes(1));
    expect(checkPlan).toHaveBeenCalledWith('/usr/bin/test-cli', other.folderPath);
  });

  // Task #1279: the lapsed plan's reads came back `cache-stale` for hours while nothing checked it,
  // and Automatic then put it first on the reading it kept.
  it('runs one check on a stale usage read of an unmarked account, and the refusal marks it before the read returns', async () => {
    const accountService = service();
    const { own, other } = seedTwoAccounts(accountService);
    usageCacheStale = true;
    expect(await accountService.refreshUsage(own.id)).toBe(false);
    // Awaited inside the read: whatever ranks after it already sees the mark.
    expect(checkPlan).toHaveBeenCalledTimes(1);
    expect(checkPlan).toHaveBeenCalledWith('/usr/bin/test-cli', null);
    expect(repository.getById(own.id)).toMatchObject({ status: 'no-subscription', refusalText: REFUSAL_TEXT });
    expect(accountService.ordered(AGENT)[0].id).toBe(other.id);
  });

  it('runs no check on a second stale read within 15 minutes, and checks again after', async () => {
    const accountService = service();
    const { own } = seedTwoAccounts(accountService);
    usageCacheStale = true;
    planCheck = { outcome: 'answered' };
    await accountService.refreshUsage(own.id);
    expect(checkPlan).toHaveBeenCalledTimes(1);

    currentMs = NOW_MS + (14 * 60 + 59) * 1000;
    await accountService.refreshUsage(own.id);
    expect(checkPlan).toHaveBeenCalledTimes(1);

    currentMs = NOW_MS + (15 * 60 + 1) * 1000;
    await accountService.refreshUsage(own.id);
    expect(checkPlan).toHaveBeenCalledTimes(2);
    // Answered: the account takes turns, and its kept reading still ranks it.
    expect(repository.getById(own.id)).toMatchObject({ status: 'ok', refusedAt: null });
    expect(accountService.ordered(AGENT)[0].id).toBe(own.id);
  });

  // With no network every account reads stale, and a check can run to its own 60 s bound: the
  // refresher's queue must not wait that out for each account.
  it('returns from a stale read after 10 seconds when its check is still running, and the check still marks it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const accountService = service();
      const { own } = seedTwoAccounts(accountService);
      usageCacheStale = true;
      const pending = deferred<PlanCheck>();
      checkPlan.mockImplementationOnce(() => pending.promise);
      let returned = false;
      const read = accountService.refreshUsage(own.id).then(() => { returned = true; });
      await vi.advanceTimersByTimeAsync(9_999);
      expect(returned).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await read;
      expect(repository.getById(own.id)?.refusedAt).toBeNull();
      pending.resolve({ outcome: 'refused', text: REFUSAL_TEXT });
      await vi.waitFor(() => expect(repository.getById(own.id)?.status).toBe('no-subscription'));
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves the row alone when the check after a stale read gives no answer', async () => {
    const accountService = service();
    const { own } = seedTwoAccounts(accountService);
    usageCacheStale = true;
    planCheck = new PlanCheckError();
    const before = repository.getById(own.id);
    expect(await accountService.refreshUsage(own.id)).toBe(false);
    expect(checkPlan).toHaveBeenCalledTimes(1);
    expect(repository.getById(own.id)).toEqual(before);
  });

  // Sentry DESKTOP-4E: the second stale read in a row reported even when its own check had just
  // found the plan ran out, the state the check exists to find, and no report said what its check did.
  describe('the report of a second stale read in a row', () => {
    const PAST_CHECK_INTERVAL_MS = (15 * 60 + 1) * 1000;
    let counts: Array<Parameters<NonNullable<AccountServiceDependencies['countProblem']>>>;

    beforeEach(() => {
      counts = [];
      extraDependencies = { countProblem: (...countArguments) => { counts.push(countArguments); } };
      usageCacheStale = true;
    });

    function staleReports(): typeof reports {
      return reports.filter(([problem, , facts]) => problem === 'usage-read-empty' && facts?.reason === 'cache-stale');
    }

    it('is counted, not sent, when its check marks the account refused', async () => {
      const accountService = service();
      const { own } = seedTwoAccounts(accountService);
      planCheck = { outcome: 'answered' };
      await accountService.refreshUsage(own.id);
      currentMs = NOW_MS + PAST_CHECK_INTERVAL_MS;
      planCheck = { outcome: 'refused', text: REFUSAL_TEXT };
      await accountService.refreshUsage(own.id);
      expect(repository.getById(own.id)?.refusedAt).not.toBeNull();
      expect(staleReports()).toEqual([]);
      expect(counts).toEqual([['usage-read-empty', AGENT, 'cache_stale_plan_refused']]);
    });

    // A marked row is normally skipped before its read, so these mark it while the second read is
    // in flight, the one way a stale read reaches the report with the row already refused.
    it('counts a streak once, however many stale reads follow while the row stays marked', async () => {
      const accountService = service();
      const { own } = seedTwoAccounts(accountService);
      planCheck = { outcome: 'answered' };
      await accountService.refreshUsage(own.id);
      duringUsageRead = () => repository.setRefusal(own.id, new Date(currentMs).toISOString(), null);
      currentMs = NOW_MS + PAST_CHECK_INTERVAL_MS;
      await accountService.refreshUsage(own.id);
      expect(counts).toEqual([['usage-read-empty', AGENT, 'cache_stale_plan_refused']]);
      repository.clearRefusal(own.id);
      currentMs = NOW_MS + 2 * PAST_CHECK_INTERVAL_MS;
      await accountService.refreshUsage(own.id);
      expect(repository.getById(own.id)?.refusedAt).not.toBeNull();
      expect(counts).toHaveLength(1);
      expect(staleReports()).toEqual([]);
    });

    it('says its check failed when the check throws something other than a plan check error', async () => {
      const reportSpy = vi.spyOn(accountsReporter, 'report').mockImplementation(() => true);
      try {
        const accountService = service();
        const { own } = seedTwoAccounts(accountService);
        planCheck = { outcome: 'answered' };
        await accountService.refreshUsage(own.id);
        currentMs = NOW_MS + PAST_CHECK_INTERVAL_MS;
        planCheck = new Error('spawn failed');
        await accountService.refreshUsage(own.id);
        expect(staleReports()).toHaveLength(1);
        expect(staleReports()[0][4]).toMatchObject({ plan_check: 'failed' });
        expect(counts).toEqual([]);
      } finally {
        reportSpy.mockRestore();
      }
    });

    it('counts, with no report and no check, a second read whose row was marked refused before its check', async () => {
      const accountService = service();
      const { own } = seedTwoAccounts(accountService);
      planCheck = { outcome: 'answered' };
      await accountService.refreshUsage(own.id);
      expect(checkPlan).toHaveBeenCalledTimes(1);
      duringUsageRead = () => repository.setRefusal(own.id, new Date(currentMs).toISOString(), null);
      currentMs = NOW_MS + PAST_CHECK_INTERVAL_MS;
      await accountService.refreshUsage(own.id);
      expect(checkPlan).toHaveBeenCalledTimes(1);
      expect(staleReports()).toEqual([]);
      expect(counts).toEqual([['usage-read-empty', AGENT, 'cache_stale_plan_refused']]);
    });

    it('counts, not reports, a second read whose row reads no-subscription with no refusal time', async () => {
      const accountService = service();
      const { own } = seedTwoAccounts(accountService);
      planCheck = { outcome: 'answered' };
      await accountService.refreshUsage(own.id);
      duringUsageRead = () => repository.updateStatus(own.id, 'no-subscription');
      currentMs = NOW_MS + PAST_CHECK_INTERVAL_MS;
      // An answered check would clear the status, so this one gives no answer and leaves it.
      planCheck = new PlanCheckError();
      await accountService.refreshUsage(own.id);
      expect(repository.getById(own.id)?.refusedAt).toBeNull();
      expect(staleReports()).toEqual([]);
      expect(counts).toEqual([['usage-read-empty', AGENT, 'cache_stale_plan_refused']]);
    });

    it('says its check answered when the plan still works', async () => {
      const accountService = service();
      const { own } = seedTwoAccounts(accountService);
      planCheck = { outcome: 'answered' };
      await accountService.refreshUsage(own.id);
      currentMs = NOW_MS + PAST_CHECK_INTERVAL_MS;
      await accountService.refreshUsage(own.id);
      expect(checkPlan).toHaveBeenCalledTimes(2);
      expect(staleReports()).toHaveLength(1);
      expect(staleReports()[0][4]).toMatchObject({ cache_age: '1h_to_1d', plan_check: 'answered_ok' });
      expect(counts).toEqual([]);
    });

    it('says its check was skipped when one ran in the last 15 minutes', async () => {
      const accountService = service();
      const { own } = seedTwoAccounts(accountService);
      planCheck = { outcome: 'answered' };
      await accountService.refreshUsage(own.id);
      currentMs = NOW_MS + 14 * 60 * 1000;
      await accountService.refreshUsage(own.id);
      expect(checkPlan).toHaveBeenCalledTimes(1);
      expect(staleReports()[0][4]).toMatchObject({ plan_check: 'skipped_recent' });
    });

    it('says its check gave no answer', async () => {
      const accountService = service();
      const { own } = seedTwoAccounts(accountService);
      planCheck = new PlanCheckError();
      await accountService.refreshUsage(own.id);
      currentMs = NOW_MS + PAST_CHECK_INTERVAL_MS;
      await accountService.refreshUsage(own.id);
      expect(staleReports()[0][4]).toMatchObject({ plan_check: 'no_answer' });
    });

    it('says its check was still running when the read stopped waiting', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const accountService = service();
        const { own } = seedTwoAccounts(accountService);
        planCheck = { outcome: 'answered' };
        await accountService.refreshUsage(own.id);
        currentMs = NOW_MS + PAST_CHECK_INTERVAL_MS;
        const pending = deferred<PlanCheck>();
        checkPlan.mockImplementationOnce(() => pending.promise);
        const read = accountService.refreshUsage(own.id);
        await vi.advanceTimersByTimeAsync(10_000);
        await read;
        expect(staleReports()[0][4]).toMatchObject({ plan_check: 'pending' });
        pending.resolve({ outcome: 'answered' });
        await settle();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('keeps the first refusal time, takes a later non-null text, and keeps the text when a later one is null', async () => {
    const accountService = service();
    const { own } = seedTwoAccounts(accountService);
    accountService.notePlanRefused(own.id, 'oauth_org_not_allowed');
    await vi.waitFor(() => expect(repository.getById(own.id)?.refusalText).toBe(REFUSAL_TEXT));
    const firstRefusedAt = new Date(NOW_MS).toISOString();
    expect(repository.getById(own.id)?.refusedAt).toBe(firstRefusedAt);

    currentMs = NOW_MS + 60_000;
    planCheck = { outcome: 'refused', text: 'A newer sentence from the provider.' };
    expect(await accountService.checkPlan(own.id)).toBe('refused');
    expect(repository.getById(own.id)).toMatchObject({ refusedAt: firstRefusedAt, refusalText: 'A newer sentence from the provider.' });

    currentMs = NOW_MS + 120_000;
    accountService.notePlanRefused(own.id, 'oauth_org_not_allowed');
    expect(repository.getById(own.id)).toMatchObject({ refusedAt: firstRefusedAt, refusalText: 'A newer sentence from the provider.' });
  });

  it('tells the refusal listener once per new mark, however many refusals arrive', async () => {
    const onRefused = vi.fn();
    extraDependencies = { onRefused };
    const accountService = service();
    const { own } = seedTwoAccounts(accountService);
    accountService.notePlanRefused(own.id, 'oauth_org_not_allowed');
    accountService.notePlanRefused(own.id, 'oauth_org_not_allowed');
    await settle();
    expect(onRefused).toHaveBeenCalledTimes(1);
    expect(onRefused).toHaveBeenCalledWith(own.id);
  });

  it('tells the refusal listener when a check turn newly marks an unmarked account', async () => {
    const onRefused = vi.fn();
    extraDependencies = { onRefused };
    const accountService = service();
    const { own } = seedTwoAccounts(accountService);
    expect(await accountService.checkPlan(own.id)).toBe('refused');
    expect(repository.getById(own.id)?.refusedAt).not.toBeNull();
    expect(onRefused).toHaveBeenCalledTimes(1);
    expect(onRefused).toHaveBeenCalledWith(own.id);
    // A second refused check on the already marked account is no new mark.
    expect(await accountService.checkPlan(own.id)).toBe('refused');
    expect(onRefused).toHaveBeenCalledTimes(1);
  });

  it('leaves the mark set and reports the error when the refusal listener throws', async () => {
    const listenerError = new Error('listener broke');
    extraDependencies = { onRefused: () => { throw listenerError; } };
    const reportSpy = vi.spyOn(accountsReporter, 'report').mockImplementation(() => true);
    try {
      const accountService = service();
      const { own } = seedTwoAccounts(accountService);
      accountService.notePlanRefused(own.id, 'oauth_org_not_allowed');
      expect(repository.getById(own.id)?.refusedAt).not.toBeNull();
      expect(reportSpy).toHaveBeenCalledWith(listenerError, { tags: { stage: 'refusal_listener' } });
      await settle();
    } finally {
      reportSpy.mockRestore();
    }
  });

  it('trims whitespace around the code before it is reported as a tag', async () => {
    const accountService = service();
    const { own } = seedTwoAccounts(accountService);
    accountService.notePlanRefused(own.id, '  oauth_org_not_allowed\n');
    await settle();
    const planReports = reports.filter(([problem]) => problem === 'plan-refused');
    expect(planReports).toHaveLength(1);
    expect(planReports[0][2]).toEqual({ reason: 'oauth-org-not-allowed' });
    expect(planReports[0][4]).toEqual({ error_code: 'oauth_org_not_allowed' });
  });

  it('checks after a failed run again only once 15 minutes have passed', async () => {
    const accountService = service();
    const { own } = seedTwoAccounts(accountService);
    planCheck = { outcome: 'answered' };
    void accountService.checkPlanWhenInDoubt(own.id, 'failed-run');
    await vi.waitFor(() => expect(checkPlan).toHaveBeenCalledTimes(1));
    await settle();

    currentMs = NOW_MS + (14 * 60 + 59) * 1000;
    void accountService.checkPlanWhenInDoubt(own.id, 'failed-run');
    await settle();
    expect(checkPlan).toHaveBeenCalledTimes(1);

    currentMs = NOW_MS + (15 * 60 + 1) * 1000;
    void accountService.checkPlanWhenInDoubt(own.id, 'failed-run');
    await vi.waitFor(() => expect(checkPlan).toHaveBeenCalledTimes(2));
  });

  it('runs no check after a failed run on an already marked account', async () => {
    const accountService = service();
    const { own } = seedTwoAccounts(accountService);
    accountService.notePlanRefused(own.id, 'oauth_org_not_allowed');
    await vi.waitFor(() => expect(checkPlan).toHaveBeenCalledTimes(1));
    await settle();
    void accountService.checkPlanWhenInDoubt(own.id, 'failed-run');
    await settle();
    expect(checkPlan).toHaveBeenCalledTimes(1);
  });

  it('shares one 15 minute throttle between a failed run and a stale read, in either order', async () => {
    const accountService = service();
    const { own, other } = seedTwoAccounts(accountService);
    usageCacheStale = true;
    planCheck = { outcome: 'answered' };

    await accountService.checkPlanWhenInDoubt(own.id, 'failed-run');
    expect(checkPlan).toHaveBeenCalledTimes(1);
    await accountService.refreshUsage(own.id);
    expect(checkPlan).toHaveBeenCalledTimes(1);

    // The reverse order, on the other account.
    await accountService.refreshUsage(other.id);
    expect(checkPlan).toHaveBeenCalledTimes(2);
    await accountService.checkPlanWhenInDoubt(other.id, 'failed-run');
    expect(checkPlan).toHaveBeenCalledTimes(2);

    currentMs = NOW_MS + (15 * 60 + 1) * 1000;
    await accountService.refreshUsage(own.id);
    expect(checkPlan).toHaveBeenCalledTimes(3);
  });

  it('reports a check that failed with a defect under the stage of its cause, and resolves', async () => {
    const reportSpy = vi.spyOn(accountsReporter, 'report').mockImplementation(() => true);
    try {
      const accountService = service();
      const { own, other } = seedTwoAccounts(accountService);
      const defect = new Error('boom');
      planCheck = defect;
      await expect(accountService.checkPlanWhenInDoubt(own.id, 'stale-usage')).resolves.toBeUndefined();
      expect(reportSpy).toHaveBeenLastCalledWith(defect, { tags: { stage: 'plan_check_after_stale_usage' } });
      await expect(accountService.checkPlanWhenInDoubt(other.id, 'failed-run')).resolves.toBeUndefined();
      expect(reportSpy).toHaveBeenLastCalledWith(defect, { tags: { stage: 'plan_check_after_failed_run' } });
      expect(reportSpy).toHaveBeenCalledTimes(2);
    } finally {
      reportSpy.mockRestore();
    }
  });

  it('runs no extra check on a stale read of an account that is already marked', async () => {
    const accountService = service();
    const { own } = seedTwoAccounts(accountService);
    accountService.notePlanRefused(own.id, 'oauth_org_not_allowed');
    await vi.waitFor(() => expect(checkPlan).toHaveBeenCalledTimes(1));
    await settle();
    usageCacheStale = true;
    await accountService.refreshUsage(own.id);
    await settle();
    expect(checkPlan).toHaveBeenCalledTimes(1);
  });

  it('runs no check for a key-file account, whatever the cause', async () => {
    const accountService = service();
    seedTwoAccounts(accountService);
    const keyFileAccount = repository.insert({ agent: AGENT, kind: 'key-file', keyFilePath: path.join(root, 'work.env'), status: 'ok' });
    await accountService.checkPlanWhenInDoubt(keyFileAccount.id, 'stale-usage');
    await accountService.checkPlanWhenInDoubt(keyFileAccount.id, 'failed-run');
    expect(checkPlan).not.toHaveBeenCalled();
  });

  it('shares one check turn between overlapping calls, and runs a new one once it settled', async () => {
    const accountService = service();
    const { own } = seedTwoAccounts(accountService);
    const pending = deferred<PlanCheck>();
    checkPlan.mockImplementationOnce(() => pending.promise);
    const first = accountService.checkPlan(own.id);
    const second = accountService.checkPlan(own.id);
    expect(second).toBe(first);
    await vi.waitFor(() => expect(checkPlan).toHaveBeenCalledTimes(1));
    pending.resolve({ outcome: 'answered' });
    expect(await first).toBe('answered');
    expect(await second).toBe('answered');
    expect(checkPlan).toHaveBeenCalledTimes(1);

    expect(await accountService.checkPlan(own.id)).toBe('refused');
    expect(checkPlan).toHaveBeenCalledTimes(2);
  });

  it('runs a new check turn after one that gave no answer', async () => {
    const accountService = service();
    const { own } = seedTwoAccounts(accountService);
    checkPlan.mockImplementationOnce(async () => { throw new PlanCheckError(); });
    await expect(accountService.checkPlan(own.id)).rejects.toBeInstanceOf(PlanCheckError);
    planCheck = { outcome: 'answered' };
    expect(await accountService.checkPlan(own.id)).toBe('answered');
    expect(checkPlan).toHaveBeenCalledTimes(2);
  });

  it('keeps a mark a refused turn set while the check was running, and answers refused', async () => {
    const accountService = service();
    const { own } = seedTwoAccounts(accountService);
    const pending = deferred<PlanCheck>();
    checkPlan.mockImplementationOnce(() => pending.promise);
    const check = accountService.checkPlan(own.id);
    await vi.waitFor(() => expect(checkPlan).toHaveBeenCalledTimes(1));
    // The account was unmarked when the check started; a refused turn marks it while it runs.
    currentMs = NOW_MS + 5_000;
    accountService.notePlanRefused(own.id, 'oauth_org_not_allowed');
    pending.resolve({ outcome: 'answered' });
    expect(await check).toBe('refused');
    expect(repository.getById(own.id)?.refusedAt).toBe(new Date(NOW_MS + 5_000).toISOString());
    expect(repository.getById(own.id)?.status).toBe('no-subscription');
  });

  it('clears the mark when a check that started on a marked account is answered', async () => {
    const accountService = service();
    const { own } = seedTwoAccounts(accountService);
    accountService.notePlanRefused(own.id, 'oauth_org_not_allowed');
    await vi.waitFor(() => expect(repository.getById(own.id)?.refusalText).toBe(REFUSAL_TEXT));
    await settle();
    const pending = deferred<PlanCheck>();
    checkPlan.mockImplementationOnce(() => pending.promise);
    const check = accountService.checkPlan(own.id);
    await vi.waitFor(() => expect(checkPlan).toHaveBeenCalledTimes(2));
    pending.resolve({ outcome: 'answered' });
    expect(await check).toBe('answered');
    expect(repository.getById(own.id)).toMatchObject({ status: 'ok', refusedAt: null, refusalText: null });
  });

  it('clears the mark of a one-account agent when its home takes another login, and keeps it for the same login', async () => {
    const accountService = service();
    const own = accountService.ensureDefaultAccount(AGENT)!;
    repository.updateIdentity(own.id, { email: 'owner@example.com', orgId: null, plan: 'Max', status: 'ok' });
    accountService.notePlanRefused(own.id, 'oauth_org_not_allowed');
    await vi.waitFor(() => expect(repository.getById(own.id)?.refusalText).toBe(REFUSAL_TEXT));
    await settle();
    expect((await accountService.refreshIdentity(own.id))?.refusedAt).not.toBeNull();

    identity = { signedIn: true, email: 'someone-new@example.com', plan: 'Pro', hasSubscription: true };
    const refreshed = await accountService.refreshIdentity(own.id);
    expect(refreshed).toMatchObject({ email: 'someone-new@example.com', refusedAt: null, refusalText: null, status: 'ok' });
    expect(repository.listForAgent(AGENT)).toHaveLength(1);
  });

  it('drops the mark of a row set aside because its home holds another row\'s login', async () => {
    const accountService = service();
    const { own } = seedTwoAccounts(accountService);
    const folderPath = path.join(root, 'config', 'accounts', AGENT, '3');
    fs.mkdirSync(folderPath, { recursive: true });
    const unnamed = repository.insert({ agent: AGENT, kind: 'folder', folderPath });
    accountService.notePlanRefused(unnamed.id, 'oauth_org_not_allowed');
    await vi.waitFor(() => expect(repository.getById(unnamed.id)?.refusalText).toBe(REFUSAL_TEXT));
    await settle();
    expect(repository.getById(unnamed.id)?.refusedAt).not.toBeNull();

    // Its home signs in to the login account #1 already names.
    identity = { signedIn: true, email: 'owner@example.com', plan: 'Max', hasSubscription: true };
    await accountService.refreshIdentity(unnamed.id);
    expect(repository.getById(unnamed.id)).toMatchObject({ status: 'replaced', refusedAt: null, refusalText: null });
    expect(repository.getById(own.id)?.status).toBe('ok');
  });

  it('answers refused for an account that no longer exists', async () => {
    const accountService = service();
    expect(await accountService.checkPlan('missing-account')).toBe('refused');
    expect(checkPlan).not.toHaveBeenCalled();
  });

  it('falls back to the sign-in read when the adapter has no check turn', async () => {
    adapterHasCheckPlan = false;
    const accountService = service();
    const { own } = seedTwoAccounts(accountService);
    expect(await accountService.checkPlan(own.id)).toBe('answered');
    // A sign-in read cannot clear a mark, so a marked account stays refused.
    accountService.notePlanRefused(own.id, 'oauth_org_not_allowed');
    await settle();
    expect(await accountService.checkPlan(own.id)).toBe('refused');
    expect(checkPlan).not.toHaveBeenCalled();
  });

  it('answers refused when an answered check is followed by a sign-in read that says no plan', async () => {
    const accountService = service();
    const { own } = seedTwoAccounts(accountService);
    planCheck = { outcome: 'answered' };
    identity = { signedIn: true, email: 'owner@example.com', plan: null, hasSubscription: false };
    expect(await accountService.checkPlan(own.id)).toBe('refused');
    expect(repository.getById(own.id)).toMatchObject({ status: 'no-subscription', refusedAt: null });
  });
});

describe('AgentAccountRepository: the refusal mark', () => {
  let database: Database.Database;
  let repository: AgentAccountRepository;

  beforeEach(() => {
    database = new Database(':memory:');
    runGlobalMigrations(database);
    repository = new AgentAccountRepository(() => database);
  });

  afterEach(() => {
    database.close();
  });

  it('keeps the first refusal time across two marks, replaces the text only with a non-null one', () => {
    const account = repository.insert({ agent: AGENT, kind: 'default', status: 'ok' });
    repository.setRefusal(account.id, '2026-12-01T10:00:00.000Z', 'First words.');
    repository.setRefusal(account.id, '2026-12-01T11:00:00.000Z', null);
    expect(repository.getById(account.id)).toMatchObject({ refusedAt: '2026-12-01T10:00:00.000Z', refusalText: 'First words.' });
    repository.setRefusal(account.id, '2026-12-01T12:00:00.000Z', 'Newer words.');
    expect(repository.getById(account.id)).toMatchObject({ refusedAt: '2026-12-01T10:00:00.000Z', refusalText: 'Newer words.' });
  });

  it('reads a stored ok row as no-subscription when marked, and any other stored status as it is', () => {
    const working = repository.insert({ agent: AGENT, kind: 'default', status: 'ok' });
    const signedOut = repository.insert({ agent: AGENT, kind: 'folder', folderPath: '/mock/2', status: 'signed-out' });
    repository.setRefusal(working.id, '2026-12-01T10:00:00.000Z', null);
    repository.setRefusal(signedOut.id, '2026-12-01T10:00:00.000Z', null);
    expect(repository.getById(working.id)?.status).toBe('no-subscription');
    expect(repository.getById(signedOut.id)?.status).toBe('signed-out');
    repository.clearRefusal(working.id);
    expect(repository.getById(working.id)?.status).toBe('ok');
  });
});

describe('AccountContinuation: a refused account', () => {
  function account(id: string, position: number, status: AgentAccount['status'] = 'ok'): AgentAccount {
    return {
      id, agent: AGENT, kind: position === 1 ? 'default' : 'folder', folderPath: null, keyFilePath: null, keyNames: [],
      email: `${id}@example.com`, orgId: null, plan: 'Max', status, position, historyPrivate: false,
      lastUsage: [{ id: 'seven-day', label: '7d weekly', iconKind: 'period', usedPercentage: 1, resetsAt: NOW + 86_400 * position, windowDurationSeconds: 604_800 }],
      lastUsageAt: null, absentWindowIds: [], refusedAt: null, refusalText: null, createdAt: '2026-01-01T00:00:00.000Z',
    };
  }

  const SESSION: LimitedSession = { sessionId: 'session-1', taskId: 'task-1', projectId: 'project-1', agent: AGENT, accountId: 'one' };

  function rig(accountList: AgentAccount[], autoSwitchAtLimit = true, overrides: Partial<AccountContinuationDependencies> = {}) {
    const accounts = accountList.map((entry) => ({ ...entry }));
    const readUsageNow = vi.fn(async () => undefined);
    const continueOn = vi.fn(async () => true);
    const notifySwitched = vi.fn();
    const notifyAllFull = vi.fn();
    const notifyRefusedWaiting = vi.fn();
    const markRefused = vi.fn((session: LimitedSession) => {
      const target = accounts.find((entry) => entry.id === session.accountId);
      if (target) target.status = 'no-subscription';
    });
    const onWaiting = vi.fn();
    const continuation = new AccountContinuation({
      onWaiting,
      readConfig: () => ({ orderMode: 'automatic', autoSwitchAtLimit }),
      findTaskSession: (sessionId) => (sessionId === SESSION.sessionId ? SESSION : null),
      canContinue: () => true,
      openingPrompt: () => null,
      isUsageLimitFailure: (_agent, detail) => detail.includes('rate_limit'),
      isPlanRefusal: (_agent, detail) => detail === 'oauth_org_not_allowed',
      markRefused,
      ordered: () => accounts,
      readUsageNow,
      continueOn,
      notifySwitched,
      notifyAllFull,
      notifyRefusedWaiting,
      now: () => NOW_MS,
      ...overrides,
    });
    return { continuation, accounts, readUsageNow, continueOn, notifySwitched, notifyAllFull, notifyRefusedWaiting, markRefused, onWaiting };
  }

  function fillUp(target: AgentAccount): void {
    target.lastUsage = [{ id: 'seven-day', label: '7d weekly', iconKind: 'period', usedPercentage: 100, resetsAt: NOW + 86_400, windowDurationSeconds: 604_800 }];
  }

  it('marks the account and continues on the next account, with no usage read of the refused one', async () => {
    const { continuation, readUsageNow, continueOn, notifySwitched, markRefused } = rig([account('one', 1), account('two', 2)]);
    expect(await continuation.onTurnFailure('session-1', 'oauth_org_not_allowed')).toBe('continued');
    expect(markRefused).toHaveBeenCalledWith(SESSION, 'oauth_org_not_allowed');
    // Only the account it moves to is read; the refused one has room by its usage and is skipped by its mark.
    expect(readUsageNow.mock.calls.map(([accountId]) => accountId)).toEqual(['two']);
    expect(continueOn).toHaveBeenCalledWith(SESSION, 'two', CONTINUE_PROMPT);
    expect(notifySwitched).toHaveBeenCalledWith(SESSION, expect.objectContaining({ id: 'two' }), 'no-subscription');
  });

  it('moves the session whatever Automatically switch says: that setting is about usage limits', async () => {
    const { continuation, continueOn } = rig([account('one', 1), account('two', 2)], false);
    expect(await continuation.onTurnFailure('session-1', 'oauth_org_not_allowed')).toBe('continued');
    expect(continueOn).toHaveBeenCalledWith(SESSION, 'two', CONTINUE_PROMPT);
  });

  it('waits with one account, says why once, and goes on there once the check turn clears the mark', async () => {
    const { continuation, accounts, continueOn, notifyRefusedWaiting, notifyAllFull } = rig([account('one', 1)]);
    expect(await continuation.onTurnFailure('session-1', 'oauth_org_not_allowed')).toBe('waiting');
    expect(await continuation.onTurnFailure('session-1', 'oauth_org_not_allowed')).toBe('waiting');
    expect(notifyRefusedWaiting).toHaveBeenCalledTimes(1);
    expect(notifyAllFull).not.toHaveBeenCalled();
    expect(continuation.isHandling('session-1')).toBe(true);
    // No reset ends this wait, so the idle timeout pauses the session as any other (task #1541).
    expect(continuation.isWaitingAtLimit('session-1')).toBe(false);
    // The plan is renewed: the check turn is answered and the account reads ok again.
    accounts[0].status = 'ok';
    await continuation.recheck();
    expect(continueOn).toHaveBeenCalledWith(SESSION, 'one', CONTINUE_PROMPT);
    expect(continuation.isHandling('session-1')).toBe(false);
  });

  it('marks the account but moves nothing when the agent\'s sessions cannot move', async () => {
    const { continuation, continueOn, markRefused, notifySwitched } = rig([account('one', 1), account('two', 2)], true, { canContinue: () => false });
    expect(await continuation.onTurnFailure('session-1', 'oauth_org_not_allowed')).toBe('ignored');
    expect(markRefused).toHaveBeenCalledWith(SESSION, 'oauth_org_not_allowed');
    expect(continueOn).not.toHaveBeenCalled();
    expect(notifySwitched).not.toHaveBeenCalled();
  });

  it('skips a candidate whose fresh usage read shows it full, and moves to the next', async () => {
    const readSetup = rig([account('one', 1), account('two', 2), account('three', 3)]);
    readSetup.readUsageNow.mockImplementation(async (accountId: string) => {
      const read = readSetup.accounts.find((entry) => entry.id === accountId);
      if (accountId === 'two' && read) fillUp(read);
    });
    expect(await readSetup.continuation.onTurnFailure('session-1', 'oauth_org_not_allowed')).toBe('continued');
    expect(readSetup.readUsageNow.mock.calls.map(([accountId]) => accountId)).toEqual(['two', 'three']);
    expect(readSetup.continueOn).toHaveBeenCalledTimes(1);
    expect(readSetup.continueOn).toHaveBeenCalledWith(SESSION, 'three', CONTINUE_PROMPT);
    expect(readSetup.notifySwitched).toHaveBeenCalledWith(SESSION, expect.objectContaining({ id: 'three' }), 'no-subscription');
  });

  // The second refusal finds the first decision running, so that decision has to carry on.
  it('still moves when the session is answered and then refused again before the decision ends', async () => {
    const { continuation, readUsageNow, continueOn } = rig([account('one', 1), account('two', 2)]);
    readUsageNow.mockImplementationOnce(async () => {
      continuation.noteAnswered('session-1');
      expect(await continuation.onTurnFailure('session-1', 'oauth_org_not_allowed')).toBe('ignored');
    });
    expect(await continuation.onTurnFailure('session-1', 'oauth_org_not_allowed')).toBe('continued');
    expect(continueOn.mock.calls).toEqual([[SESSION, 'two', CONTINUE_PROMPT]]);
  });

  it('ignores the refusal when the restart on the next account did not happen', async () => {
    const { continuation, continueOn, notifySwitched } = rig([account('one', 1), account('two', 2)]);
    continueOn.mockResolvedValue(false);
    expect(await continuation.onTurnFailure('session-1', 'oauth_org_not_allowed')).toBe('ignored');
    expect(continueOn).toHaveBeenCalledTimes(1);
    expect(notifySwitched).not.toHaveBeenCalled();
  });

  it('leaves a refused waiter alone while its account is still refused and no other has room', async () => {
    const fullOther = account('two', 2);
    fillUp(fullOther);
    const { continuation, continueOn, onWaiting, notifyRefusedWaiting } = rig([account('one', 1), fullOther]);
    expect(await continuation.onTurnFailure('session-1', 'oauth_org_not_allowed')).toBe('waiting');
    expect(onWaiting).toHaveBeenCalledTimes(1);
    await continuation.recheck();
    expect(onWaiting).toHaveBeenCalledTimes(1);
    expect(continueOn).not.toHaveBeenCalled();
    expect(notifyRefusedWaiting).toHaveBeenCalledTimes(1);
    expect(continuation.isHandling('session-1')).toBe(true);
  });

  it('reads the accounts stored full and moves to one with room, never to a row naming the refused login', async () => {
    const twin = { ...account('twin', 2), email: 'one@example.com' };
    const other = account('two', 3);
    fillUp(twin);
    fillUp(other);
    const { continuation, accounts, readUsageNow, continueOn } = rig([account('one', 1), twin, other]);
    // Both were reset early: any read finds room.
    readUsageNow.mockImplementation(async () => {
      for (const listed of accounts) listed.lastUsage = [{ ...listed.lastUsage![0], usedPercentage: 0 }];
    });
    expect(await continuation.onTurnFailure('session-1', 'oauth_org_not_allowed')).toBe('continued');
    expect(readUsageNow.mock.calls).toEqual([['two', 'shared']]);
    expect(continueOn).toHaveBeenCalledWith(SESSION, 'two', CONTINUE_PROMPT);
  });

  it('drops an answered refused waiter without telling its agent again that every account is full', async () => {
    const refusedSession: LimitedSession = { ...SESSION, sessionId: 'session-2', taskId: 'task-2', accountId: 'two' };
    const full = [account('one', 1), account('two', 2)];
    full.forEach(fillUp);
    const { continuation, notifyAllFull } = rig(full, true, {
      findTaskSession: (sessionId) => [SESSION, refusedSession].find((candidate) => candidate.sessionId === sessionId) ?? null,
    });
    expect(await continuation.onTurnFailure('session-1', 'rate_limit')).toBe('waiting');
    expect(await continuation.onTurnFailure('session-2', 'oauth_org_not_allowed')).toBe('waiting');
    continuation.noteAnswered('session-2');
    expect(continuation.isHandling('session-2')).toBe(false);
    expect(await continuation.onTurnFailure('session-1', 'rate_limit')).toBe('waiting');
    expect(notifyAllFull).toHaveBeenCalledTimes(1);
  });

  it('keeps a refused waiter through a recheck with Automatically switch off', async () => {
    const { continuation, accounts, continueOn } = rig([account('one', 1)], false);
    expect(await continuation.onTurnFailure('session-1', 'oauth_org_not_allowed')).toBe('waiting');
    await continuation.recheck();
    expect(continuation.isHandling('session-1')).toBe(true);
    accounts[0].status = 'ok';
    await continuation.recheck();
    expect(continueOn).toHaveBeenCalledWith(SESSION, 'one', CONTINUE_PROMPT);
  });

  it('moves a resuming session whose account is marked refused as a refusal, not as a limit', async () => {
    const refusedRow = account('one', 1, 'no-subscription');
    refusedRow.refusedAt = '2026-12-01T10:00:00.000Z';
    const { continuation, continueOn, notifySwitched, readUsageNow } = rig([refusedRow, account('two', 2)], true, {
      findTaskSession: (sessionId) => (sessionId === SESSION.sessionId ? { ...SESSION, resuming: true } : null),
      openingPrompt: () => 'Pick up the migration.',
    });
    expect(await continuation.onSessionStarted('session-1')).toBe('continued');
    expect(readUsageNow.mock.calls.map(([accountId]) => accountId)).toEqual(['two']);
    expect(continueOn).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'session-1' }), 'two', 'Pick up the migration.');
    expect(notifySwitched).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'session-1' }), expect.objectContaining({ id: 'two' }), 'no-subscription');
  });
});

describe('kangentic_switch_account: a refused account', () => {
  it('refuses it with its own reason', async () => {
    const accounts: AgentAccount[] = [
      { id: 'one', agent: AGENT, kind: 'default', folderPath: null, keyFilePath: null, keyNames: [], email: 'owner@example.com', orgId: null, plan: 'Max', status: 'ok', position: 1, historyPrivate: false, lastUsage: null, lastUsageAt: null, absentWindowIds: [], refusedAt: null, refusalText: null, createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 'two', agent: AGENT, kind: 'folder', folderPath: '/mock/2', keyFilePath: null, keyNames: [], email: 'work@example.com', orgId: null, plan: 'Max', status: 'no-subscription', position: 2, historyPrivate: false, lastUsage: null, lastUsageAt: null, absentWindowIds: [], refusedAt: '2026-12-01T16:38:46.000Z', refusalText: REFUSAL_TEXT, createdAt: '2026-01-01T00:00:00.000Z' },
    ];
    const switcher = createTaskAccountSwitcher({
      liveSession: () => ({ id: 'session-1', projectId: 'project-1', accountId: 'one' }),
      agentOf: () => AGENT,
      sessionsCanMove: () => true,
      ordered: () => accounts,
      onTurnEnded: () => () => undefined,
      restartOn: async () => true,
      reportFailure: () => undefined,
      turnEndBoundMs: 1000,
      nowSeconds: () => NOW,
    });
    const result = await switcher.switchAccount('task-1', 'work@example.com');
    expect(result).toMatchObject({ ok: false, reason: 'no-subscription' });
    switcher.dispose();
  });
});
