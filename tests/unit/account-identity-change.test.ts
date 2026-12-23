/**
 * A login replaced in an account's home (task #1113), through the real AccountService on an
 * in-memory database with a stub adapter whose homes each hold a login the test sets. A `/login`
 * in a session on the agent's own home replaced its login with one a folder account held; the next
 * sign-in read rewrote the row's email, so the tab listed one login twice and the replaced login
 * was listed nowhere.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountService, type AccountServiceDependencies } from '../../src/main/accounts/account-service';
import { IdentityReadError, type AccountIdentity, type FolderAccountSupport } from '../../src/main/accounts/account-support';
import type { AgentAdapter } from '../../src/main/agent/agent-adapter';
import { runGlobalMigrations } from '../../src/main/db/migrations/global-schema';
import { AgentAccountRepository } from '../../src/main/db/repositories/agent-account-repository';
import type { AgentAccount } from '../../src/shared/agent/agent-accounts';
import type { RateLimitWindow } from '../../src/shared/types';

const AGENT = 'test-agent';
const NOW_MS = 1_800_000_000_000;

type ReportArguments = Parameters<NonNullable<AccountServiceDependencies['reportProblem']>>;

let root: string;
let database: Database.Database;
let repository: AgentAccountRepository;
let reports: ReportArguments[];
let repoints: Array<[string, string]>;
/** What each home holds, keyed by folder path, `own` for the agent's own home. */
let homes: Map<string, AccountIdentity | 'no-answer'>;
/** What a home's state file records when it differs from what the CLI answers, keyed like `homes`. */
let homeFiles: Map<string, { email: string; orgId: string | null }>;
let identifyCalls: number;
let idleWindows: RateLimitWindow[];
/** What the folder accounts share with the default home. Empty unless a test needs a link that can fail. */
let sharedEntries: FolderAccountSupport['sharedEntries'];
/** True when the agent's CLI runs somewhere account folders do not reach (a WSL distro). */
let remoteTarget: boolean;
/** When set, every `identify` waits on it after taking its answer, so a test holds reads in flight. */
let identifyGate: Promise<void> | null;
/** When set, every `identify` throws it: a defect, not a read with no answer. */
let identifyDefect: Error | null;
/** True when the sessions' re-point handler throws. */
let repointThrows: boolean;
/** How many live sessions the re-point handler says it moved. */
let repointCount: number;
/** The service's clock, epoch ms. */
let clockMs: number;
/** When the app last gave up the focus (epoch ms), for the service's `appUnfocusedSince`; null: not wired. */
let appBlurredAtMs: number | null;
let counts: Array<Parameters<NonNullable<AccountServiceDependencies['countProblem']>>>;

function loginOf(email: string, orgId: string | null = null): AccountIdentity {
  return { signedIn: true, email, orgId, plan: 'Ultra', hasSubscription: true };
}

function sevenDay(usedPercentage: number): RateLimitWindow {
  return { id: 'seven-day', label: '7d weekly', iconKind: 'period', usedPercentage, resetsAt: NOW_MS / 1000 + 3600, windowDurationSeconds: 604_800 };
}

function homeOf(folder: string | null): AccountIdentity | 'no-answer' | undefined {
  return homes.get(folder ?? 'own');
}

function support(keptApart = true): FolderAccountSupport {
  return {
    kind: 'folder',
    // Only the outside-sign-in judgment reads it: the agent keeps each home's login apart.
    ...(keptApart ? { homeLoginsKeptApart: true } : {}),
    accountEnv: (accountFolder) => ({ TEST_AGENT_HOME: accountFolder }),
    homeEnvVars: ['TEST_AGENT_HOME'],
    defaultHome: () => path.join(root, 'home'),
    loginArgs: ['login'],
    loginEmailArgs: (email) => ['--email', email],
    sharedEntries,
    identify: async (_cliPath, folder) => {
      identifyCalls += 1;
      const held = homeOf(folder);
      if (identifyGate) await identifyGate;
      if (identifyDefect) throw identifyDefect;
      if (held === 'no-answer') throw new IdentityReadError('run-failed');
      return held ??{ signedIn: false, email: null, plan: null, hasSubscription: null };
    },
    readHomeIdentity: async (folder) => {
      const recorded = homeFiles.get(folder ?? 'own');
      if (recorded) return recorded;
      const held = homeOf(folder);
      return held && held !== 'no-answer' && held.email ? { email: held.email, orgId: held.orgId ?? null } : null;
    },
    readIdleUsage: async () => idleWindows,
    overridingCredentialEnvVars: [],
  };
}

/** A second agent on the same stub support, for tests that keep one agent's counts from another's. */
const OTHER_AGENT = 'other-test-agent';

function service(options: { withoutRepointHandler?: boolean; homeLoginsNotKeptApart?: boolean } = {}): AccountService {
  const adapter = { name: AGENT, accounts: support(!options.homeLoginsNotKeptApart) } as unknown as AgentAdapter;
  return new AccountService({
    repository,
    getAdapter: (agent) => (agent === AGENT || agent === OTHER_AGENT ? adapter : undefined),
    configDir: path.join(root, 'config'),
    readConfig: () => ({ orderMode: 'manual', autoSwitchAtLimit: true }),
    resolveCliPath: async () => '/usr/bin/test-cli',
    reportProblem: (...reportArguments) => { reports.push(reportArguments); },
    countProblem: (...countArguments) => { counts.push(countArguments); },
    // The app is unfocused now, and held no focus since `sinceMs` when its last blur came first.
    appUnfocusedSince: appBlurredAtMs === null ? undefined : (sinceMs) => appBlurredAtMs !== null && appBlurredAtMs <= sinceMs,
    usesRemoteTarget: async () => remoteTarget,
    repointSessions: options.withoutRepointHandler ? undefined : (homeAccountId, toAccountId) => {
      if (repointThrows) throw new Error('repoint failed');
      repoints.push([homeAccountId, toAccountId]);
      return repointCount;
    },
    now: () => clockMs,
  });
}

/** The agent's own home holding `email`, and a folder account holding `folderEmail`. */
function ownAndFolder(email: string, folderEmail: string): { own: AgentAccount; folder: AgentAccount } {
  const own = repository.insert({ agent: AGENT, kind: 'default', email, plan: 'Ultra' });
  const folderPath = path.join(root, 'config', 'accounts', AGENT, '2');
  fs.mkdirSync(folderPath, { recursive: true });
  const folder = repository.insert({ agent: AGENT, kind: 'folder', folderPath, email: folderEmail, plan: 'Ultra' });
  homes.set('own', loginOf(email));
  homes.set(folderPath, loginOf(folderEmail));
  repository.updateUsage(own.id, [sevenDay(40)]);
  repository.updateUsage(folder.id, [sevenDay(99)]);
  return { own, folder };
}

/** A folder account listing `email`, in a folder of its own. The test sets what its home holds. */
function listedFolder(email: string): { folder: AgentAccount; folderPath: string } {
  const folderPath = path.join(root, 'config', 'accounts', AGENT, '2');
  fs.mkdirSync(folderPath, { recursive: true });
  const folder = repository.insert({ agent: AGENT, kind: 'folder', folderPath, email, plan: 'Ultra' });
  return { folder, folderPath };
}

/** Holds every `identify` started from now until the returned release is called. */
function holdIdentify(): () => void {
  let release: () => void = () => {};
  identifyGate = new Promise<void>((resolve) => { release = resolve; });
  return release;
}

/** Lets pending work run until `identify` has started `count` times. */
async function waitForIdentifyCalls(count: number): Promise<void> {
  for (let attempt = 0; attempt < 100 && identifyCalls < count; attempt += 1) {
    await new Promise<void>((resolve) => { setImmediate(resolve); });
  }
  expect(identifyCalls).toBe(count);
}

function changeReports(): ReportArguments[] {
  return reports.filter(([problem]) => problem === 'identity-changed');
}

function listedEmails(): Array<string | null> {
  return repository.listForAgent(AGENT).map((account) => account.email);
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-identity-change-'));
  database = new Database(':memory:');
  runGlobalMigrations(database);
  repository = new AgentAccountRepository(() => database);
  reports = [];
  repoints = [];
  homes = new Map();
  homeFiles = new Map();
  identifyCalls = 0;
  idleWindows = [sevenDay(5)];
  sharedEntries = [];
  remoteTarget = false;
  identifyGate = null;
  identifyDefect = null;
  repointThrows = false;
  repointCount = 0;
  clockMs = NOW_MS;
  appBlurredAtMs = null;
  counts = [];
});

afterEach(() => {
  vi.restoreAllMocks();
  database.close();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('a home whose login was replaced by a listed one', () => {
  it('keeps the replaced login listed, lists the new one once, and moves the home\'s sessions to its row', async () => {
    const { own, folder } = ownAndFolder('a@example.com', 'b@example.com');
    homes.set('own', loginOf('b@example.com'));
    const after = await service().refreshIdentity(own.id);
    expect(after?.status).toBe('replaced');
    expect(after?.email).toBe('a@example.com');
    // The 40% read for the old login, and no row inherits the new login's reading.
    expect(after?.lastUsage).toBeNull();
    expect(repository.getById(folder.id)?.status).toBe('ok');
    expect(listedEmails().filter((email) => email === 'b@example.com')).toHaveLength(1);
    expect(repoints).toEqual([[own.id, folder.id]]);
    // `default_home` says whether the agent's own home was its built-in one (Sentry DESKTOP-4R).
    // The rest tell a user's /login from a folder account's process writing into this home.
    expect(changeReports().map(([problem, agent, facts]) => [problem, agent, facts])).toEqual([['identity-changed', AGENT, {
      kind: 'default',
      change: 'to-listed',
      default_home: 'builtin',
      previous_status: 'ok',
      moved_sessions: '0',
      listed_kind: 'folder',
      listed_home_holds: 'yes',
      kangentic_sign_in: 'no',
      since_own_read: 'unknown',
    }]]);
    // No email or path leaves in the report.
    expect(JSON.stringify(changeReports())).not.toContain('example.com');
  });

  it('reports and writes nothing again on the next read of the same home', async () => {
    const { own } = ownAndFolder('a@example.com', 'b@example.com');
    homes.set('own', loginOf('b@example.com'));
    const accountService = service();
    await accountService.refreshIdentity(own.id);
    await accountService.refreshIdentity(own.id);
    expect(changeReports()).toHaveLength(1);
    expect(repository.getById(own.id)?.status).toBe('replaced');
  });

  it('runs again once its home holds its own login', async () => {
    const { own } = ownAndFolder('a@example.com', 'b@example.com');
    homes.set('own', loginOf('b@example.com'));
    const accountService = service();
    await accountService.refreshIdentity(own.id);
    homes.set('own', loginOf('a@example.com'));
    expect((await accountService.refreshIdentity(own.id))?.status).toBe('ok');
    expect(repoints.at(-1)).toEqual([own.id, own.id]);
  });
});

/** The facts of the one `to-listed` report sent. */
function toListedFacts(): ReportArguments[2] {
  const listed = changeReports().filter(([, , facts]) => facts?.change === 'to-listed');
  expect(listed).toHaveLength(1);
  return listed[0][2];
}

// Sentry DESKTOP-4R: a to-listed report on a Mac could not say whether a user's /login or a folder
// account's process moved the default home. These facts tell them apart.
describe('the facts a to-listed report carries', () => {
  it('says a Kangentic sign-in ended since the row last read its own login', async () => {
    const { own, folder } = ownAndFolder('a@example.com', 'b@example.com');
    const accountService = service();
    await accountService.checkHomeIdentity(own.id);
    await accountService.completeLogin(folder.id);
    homes.set('own', loginOf('b@example.com'));
    await accountService.refreshIdentity(own.id);
    expect(toListedFacts()).toMatchObject({ kangentic_sign_in: 'yes', since_own_read: '<5m' });
  });

  it('says no sign-in when the row read its own login after the last one, on the same clock tick', async () => {
    const { own, folder } = ownAndFolder('a@example.com', 'b@example.com');
    const accountService = service();
    await accountService.completeLogin(folder.id);
    await accountService.checkHomeIdentity(own.id);
    homes.set('own', loginOf('b@example.com'));
    await accountService.refreshIdentity(own.id);
    expect(toListedFacts()).toMatchObject({ kangentic_sign_in: 'no', since_own_read: '<5m' });
  });

  it('buckets the time since the row last read its own login', async () => {
    const { own } = ownAndFolder('a@example.com', 'b@example.com');
    const accountService = service();
    await accountService.checkHomeIdentity(own.id);
    clockMs = NOW_MS + 2 * 60 * 60 * 1000;
    homes.set('own', loginOf('b@example.com'));
    await accountService.refreshIdentity(own.id);
    expect(toListedFacts()).toMatchObject({ kangentic_sign_in: 'no', since_own_read: '1-6h' });
  });

  const MINUTE_MS = 60 * 1000;
  it.each([
    ['just under 5 minutes', 5 * MINUTE_MS - 1, '<5m'],
    ['exactly 5 minutes', 5 * MINUTE_MS, '5-60m'],
    ['30 minutes', 30 * MINUTE_MS, '5-60m'],
    ['just under 60 minutes', 60 * MINUTE_MS - 1, '5-60m'],
    ['exactly 60 minutes', 60 * MINUTE_MS, '1-6h'],
    ['just under 6 hours', 6 * 60 * MINUTE_MS - 1, '1-6h'],
    ['exactly 6 hours', 6 * 60 * MINUTE_MS, '6h+'],
    ['a day', 24 * 60 * MINUTE_MS, '6h+'],
  ])('puts %s since the own-login read in the right bucket', async (_label, elapsedMs, expectedBucket) => {
    const { own } = ownAndFolder('a@example.com', 'b@example.com');
    const accountService = service();
    await accountService.checkHomeIdentity(own.id);
    clockMs = NOW_MS + elapsedMs;
    homes.set('own', loginOf('b@example.com'));
    await accountService.refreshIdentity(own.id);
    expect(toListedFacts()).toMatchObject({ since_own_read: expectedBucket });
  });

  it('records the own-login read when a refresh finds the home still holding the row\'s login', async () => {
    const { own } = ownAndFolder('a@example.com', 'b@example.com');
    const accountService = service();
    await accountService.refreshIdentity(own.id);
    clockMs = NOW_MS + 30 * MINUTE_MS;
    homes.set('own', loginOf('b@example.com'));
    await accountService.refreshIdentity(own.id);
    expect(toListedFacts()).toMatchObject({ since_own_read: '5-60m', kangentic_sign_in: 'no' });
  });

  it('counts a sign-in on a new row, which ends before the read that settles it', async () => {
    const { own } = ownAndFolder('a@example.com', 'b@example.com');
    const accountService = service();
    await accountService.checkHomeIdentity(own.id);
    // A row made for a sign-in: no login yet. Its home answers signed out, so the row is removed.
    const newRow = repository.insert({ agent: AGENT, kind: 'folder', folderPath: path.join(root, 'config', 'accounts', AGENT, '3'), status: 'signed-out' });
    fs.mkdirSync(newRow.folderPath!, { recursive: true });
    await accountService.completeLogin(newRow.id);
    expect(repository.getById(newRow.id)).toBeNull();
    homes.set('own', loginOf('b@example.com'));
    await accountService.refreshIdentity(own.id);
    expect(toListedFacts()).toMatchObject({ kangentic_sign_in: 'yes' });
  });

  it('does not count another agent\'s sign-in', async () => {
    const { own } = ownAndFolder('a@example.com', 'b@example.com');
    const accountService = service();
    await accountService.checkHomeIdentity(own.id);
    const otherFolderPath = path.join(root, 'config', 'accounts', OTHER_AGENT, '1');
    fs.mkdirSync(otherFolderPath, { recursive: true });
    const otherRow = repository.insert({ agent: OTHER_AGENT, kind: 'folder', folderPath: otherFolderPath, status: 'signed-out' });
    await accountService.completeLogin(otherRow.id);
    homes.set('own', loginOf('b@example.com'));
    await accountService.refreshIdentity(own.id);
    expect(toListedFacts()).toMatchObject({ kangentic_sign_in: 'no' });
  });

  it('says unknown moved sessions when the re-point throws, beside the repoint report', async () => {
    const { own } = ownAndFolder('a@example.com', 'b@example.com');
    repointThrows = true;
    homes.set('own', loginOf('b@example.com'));
    await service().refreshIdentity(own.id);
    expect(toListedFacts()).toMatchObject({ moved_sessions: 'unknown' });
  });

  it('says unknown moved sessions when the service has no re-point handler', async () => {
    const { own } = ownAndFolder('a@example.com', 'b@example.com');
    homes.set('own', loginOf('b@example.com'));
    await service({ withoutRepointHandler: true }).refreshIdentity(own.id);
    expect(toListedFacts()).toMatchObject({ moved_sessions: 'unknown' });
    expect(repoints).toEqual([]);
  });

  it('counts the live sessions the re-point moved', async () => {
    const { own } = ownAndFolder('a@example.com', 'b@example.com');
    repointCount = 1;
    homes.set('own', loginOf('b@example.com'));
    await service().refreshIdentity(own.id);
    expect(toListedFacts()).toMatchObject({ moved_sessions: '1' });
  });

  it('caps the moved session count at 2+', async () => {
    const { own } = ownAndFolder('a@example.com', 'b@example.com');
    repointCount = 3;
    homes.set('own', loginOf('b@example.com'));
    await service().refreshIdentity(own.id);
    expect(toListedFacts()).toMatchObject({ moved_sessions: '2+' });
  });

  it('says the listed row\'s home no longer holds the login, as a move would leave it', async () => {
    const { own, folder } = ownAndFolder('a@example.com', 'b@example.com');
    homes.set('own', loginOf('b@example.com'));
    homes.set(folder.folderPath!, loginOf('c@example.com'));
    await service().refreshIdentity(own.id);
    expect(toListedFacts()).toMatchObject({ listed_kind: 'folder', listed_home_holds: 'no' });
  });

  it('says unknown when the listed row\'s home gives no answer', async () => {
    const { own, folder } = ownAndFolder('a@example.com', 'b@example.com');
    homes.set('own', loginOf('b@example.com'));
    homes.delete(folder.folderPath!);
    await service().refreshIdentity(own.id);
    expect(toListedFacts()).toMatchObject({ listed_home_holds: 'unknown' });
    expect(JSON.stringify(changeReports())).not.toContain('example.com');
  });
});

// Sentry DESKTOP-4R: Claude keys each config folder's Keychain item apart (probe P5), so a folder
// account's own process cannot write the default home's login. A listed login that reached the
// home with no Kangentic sign-in, while no Kangentic window held the focus, is a sign-in outside
// Kangentic: counted, not reported. Anything that leaves a Kangentic `/login` possible still reports.
describe('a to-listed change while the app was away', () => {
  const MINUTE_MS = 60 * 1000;

  /** The DESKTOP-4R shape: the row read its own login, then its home took the folder's login. */
  async function swapAfterOwnRead(accountService: AccountService, own: AgentAccount): Promise<void> {
    await accountService.checkHomeIdentity(own.id);
    clockMs = NOW_MS + 3 * MINUTE_MS;
    homes.set('own', loginOf('b@example.com'));
    await accountService.refreshIdentity(own.id);
  }

  it('counts the change once and sends no report when the app held no focus since the row read its own login', async () => {
    const { own, folder } = ownAndFolder('a@example.com', 'b@example.com');
    repointCount = 1;
    // Well before the 15 minute margin ahead of the own-login read.
    appBlurredAtMs = NOW_MS - 30 * MINUTE_MS;
    const accountService = service();
    await swapAfterOwnRead(accountService, own);
    expect(changeReports()).toEqual([]);
    expect(counts).toEqual([['identity-changed', AGENT, 'outside_sign_in_while_away']]);
    // The home is still reconciled: the row is set aside and its sessions follow the login.
    expect(repository.getById(own.id)?.status).toBe('replaced');
    expect(repoints).toEqual([[own.id, folder.id]]);
  });

  it('reports when the app held the focus after that read, as a /login finished in the browser leaves it', async () => {
    const { own } = ownAndFolder('a@example.com', 'b@example.com');
    appBlurredAtMs = NOW_MS + MINUTE_MS;
    const accountService = service();
    await swapAfterOwnRead(accountService, own);
    expect(toListedFacts()).toMatchObject({ kangentic_sign_in: 'no', listed_home_holds: 'yes' });
    expect(counts).toEqual([]);
  });

  // A /login typed in a focused Kangentic session blurs the app for the browser step. A scheduled
  // own-login read after that blur still finds the old login, so the blur lands before the read.
  it('reports when the app blurred shortly before the own-login read, as a /login in a focused session leaves it', async () => {
    const { own } = ownAndFolder('a@example.com', 'b@example.com');
    appBlurredAtMs = NOW_MS - 2 * MINUTE_MS;
    const accountService = service();
    await swapAfterOwnRead(accountService, own);
    expect(toListedFacts()).toMatchObject({ kangentic_sign_in: 'no', listed_home_holds: 'yes' });
    expect(counts).toEqual([]);
  });

  it('reports in the otherwise counted shape when the agent does not keep each home\'s login apart', async () => {
    const { own } = ownAndFolder('a@example.com', 'b@example.com');
    appBlurredAtMs = NOW_MS - 30 * MINUTE_MS;
    const accountService = service({ homeLoginsNotKeptApart: true });
    await swapAfterOwnRead(accountService, own);
    expect(toListedFacts()).toMatchObject({ kangentic_sign_in: 'no', listed_home_holds: 'yes' });
    expect(counts).toEqual([]);
  });

  it('counts once per agent per run: a second away change is neither counted nor reported, and is still reconciled', async () => {
    const { own, folder } = ownAndFolder('a@example.com', 'b@example.com');
    appBlurredAtMs = NOW_MS - 30 * MINUTE_MS;
    const accountService = service();
    await swapAfterOwnRead(accountService, own);
    expect(repository.getById(own.id)?.status).toBe('replaced');
    // The home takes its own login back, then the folder's login again.
    homes.set('own', loginOf('a@example.com'));
    clockMs = NOW_MS + 6 * MINUTE_MS;
    expect((await accountService.refreshIdentity(own.id))?.status).toBe('ok');
    homes.set('own', loginOf('b@example.com'));
    clockMs = NOW_MS + 9 * MINUTE_MS;
    await accountService.refreshIdentity(own.id);
    expect(repository.getById(own.id)?.status).toBe('replaced');
    expect(repoints.at(-1)).toEqual([own.id, folder.id]);
    expect(counts).toEqual([['identity-changed', AGENT, 'outside_sign_in_while_away']]);
    expect(changeReports()).toEqual([]);
  });

  it('reports and counts nothing when the listed row\'s home holds another login now, as a move leaves it', async () => {
    const { own, folder } = ownAndFolder('a@example.com', 'b@example.com');
    appBlurredAtMs = NOW_MS - 30 * MINUTE_MS;
    homes.set(folder.folderPath!, loginOf('c@example.com'));
    await swapAfterOwnRead(service(), own);
    expect(toListedFacts()).toMatchObject({ kangentic_sign_in: 'no', listed_home_holds: 'no' });
    expect(counts).toEqual([]);
  });

  it('reports and counts nothing when the listed row\'s home gives no answer', async () => {
    const { own, folder } = ownAndFolder('a@example.com', 'b@example.com');
    appBlurredAtMs = NOW_MS - 30 * MINUTE_MS;
    homes.delete(folder.folderPath!);
    await swapAfterOwnRead(service(), own);
    expect(toListedFacts()).toMatchObject({ kangentic_sign_in: 'no', listed_home_holds: 'unknown' });
    expect(counts).toEqual([]);
  });

  it('reports when a Kangentic sign-in ended since that read', async () => {
    const { own, folder } = ownAndFolder('a@example.com', 'b@example.com');
    appBlurredAtMs = NOW_MS - 10 * MINUTE_MS;
    const accountService = service();
    await accountService.checkHomeIdentity(own.id);
    await accountService.completeLogin(folder.id);
    homes.set('own', loginOf('b@example.com'));
    await accountService.refreshIdentity(own.id);
    expect(toListedFacts()).toMatchObject({ kangentic_sign_in: 'yes' });
    expect(counts).toEqual([]);
  });

  it('reports when no read this run found the row\'s own login', async () => {
    const { own } = ownAndFolder('a@example.com', 'b@example.com');
    appBlurredAtMs = NOW_MS - 10 * MINUTE_MS;
    homes.set('own', loginOf('b@example.com'));
    await service().refreshIdentity(own.id);
    expect(toListedFacts()).toMatchObject({ since_own_read: 'unknown' });
    expect(counts).toEqual([]);
  });
});

describe('a home whose login was replaced by a new one', () => {
  it('lists the new login on the home\'s row and keeps the old one on a row of its own', async () => {
    const { own, folder } = ownAndFolder('a@example.com', 'b@example.com');
    homes.set('own', loginOf('c@example.com'));
    const after = await service().refreshIdentity(own.id);
    expect(after?.email).toBe('c@example.com');
    expect(after?.status).toBe('ok');
    expect(after?.lastUsage).toBeNull();
    const kept = repository.listForAgent(AGENT).find((account) => account.email === 'a@example.com');
    expect(kept?.status).toBe('replaced');
    expect(kept?.kind).toBe('folder');
    // A folder of its own, so its Sign in never replaces the login the home holds now.
    expect(kept?.folderPath).not.toBeNull();
    expect(kept?.folderPath).not.toBe(folder.folderPath);
    expect(listedEmails().sort()).toEqual(['a@example.com', 'b@example.com', 'c@example.com']);
    expect(changeReports().map(([, , facts]) => facts?.change)).toEqual(['to-new']);
    // No row named the new login, so there is no listed row to describe.
    const facts = changeReports()[0][2];
    expect(facts).toMatchObject({ moved_sessions: '0', kangentic_sign_in: 'no', since_own_read: 'unknown' });
    expect(facts).not.toHaveProperty('listed_kind');
    expect(facts).not.toHaveProperty('listed_home_holds');
  });

  // The kept row is set aside already. Marked `link-failed`, its old login would read as one to
  // reconcile again on every pass.
  it('leaves the kept row set aside when its folder cannot get the conversation link', async () => {
    const { own } = ownAndFolder('a@example.com', 'b@example.com');
    sharedEntries = [{ name: 'projects', how: 'link-dir', conversationBearing: true }];
    fs.mkdirSync(path.join(root, 'home', 'projects'), { recursive: true });
    vi.spyOn(fs, 'symlinkSync').mockImplementation(() => { throw new Error('link refused'); });
    homes.set('own', loginOf('c@example.com'));
    await service().refreshIdentity(own.id);
    expect(reports.map(([problem]) => problem)).toContain('folder-link-failed');
    const kept = repository.listForAgent(AGENT).find((account) => account.email === 'a@example.com');
    expect(kept?.status).toBe('replaced');
  });

  // A user with one account sees no change: their row is whatever their CLI is signed in to.
  it('adds no row for a user with one account', async () => {
    const own = repository.insert({ agent: AGENT, kind: 'default', email: 'a@example.com', plan: 'Ultra' });
    homes.set('own', loginOf('c@example.com'));
    await service().refreshIdentity(own.id);
    expect(listedEmails()).toEqual(['c@example.com']);
    expect(changeReports()).toEqual([]);
  });
});

describe('a read that is not a change', () => {
  it('leaves the row alone when the CLI gives no answer', async () => {
    const { own } = ownAndFolder('a@example.com', 'b@example.com');
    homes.set('own', 'no-answer');
    const after = await service().refreshIdentity(own.id);
    expect(after?.email).toBe('a@example.com');
    expect(after?.status).toBe('ok');
    expect(after?.lastUsage).not.toBeNull();
    expect(changeReports()).toEqual([]);
  });

  it('leaves the row\'s login alone when the CLI answers with no email', async () => {
    const { own } = ownAndFolder('a@example.com', 'b@example.com');
    homes.set('own', { signedIn: true, email: null, plan: 'Ultra', hasSubscription: true });
    expect((await service().refreshIdentity(own.id))?.email).toBe('a@example.com');
    expect(changeReports()).toEqual([]);
  });

  it('keeps one email in two organizations as two accounts', async () => {
    const own = repository.insert({ agent: AGENT, kind: 'default', email: 'a@example.com', orgId: 'org-a', plan: 'Ultra' });
    const folderPath = path.join(root, 'config', 'accounts', AGENT, '2');
    fs.mkdirSync(folderPath, { recursive: true });
    const folder = repository.insert({ agent: AGENT, kind: 'folder', folderPath, email: 'a@example.com', orgId: 'org-b', plan: 'Ultra' });
    homes.set('own', loginOf('a@example.com', 'org-a'));
    homes.set(folderPath, loginOf('a@example.com', 'org-b'));
    const accountService = service();
    await accountService.refreshIdentity(own.id);
    await accountService.refreshIdentity(folder.id);
    expect(repository.listForAgent(AGENT).map((account) => account.status)).toEqual(['ok', 'ok']);
    expect(changeReports()).toEqual([]);
  });
});

describe('a list that already names one login twice', () => {
  it('sets the agent\'s own home aside, with no email, on the next read', async () => {
    const { own, folder } = ownAndFolder('b@example.com', 'b@example.com');
    await service().refreshIdentity(folder.id);
    expect(repository.getById(own.id)?.status).toBe('replaced');
    expect(repository.getById(own.id)?.email).toBeNull();
    expect(repository.getById(folder.id)?.status).toBe('ok');
    expect(repoints).toContainEqual([own.id, folder.id]);
  });
});

describe('usage after a swap', () => {
  it('lands a live report on the row of the login the session now runs as, never on the replaced row', async () => {
    const { own, folder } = ownAndFolder('a@example.com', 'b@example.com');
    homes.set('own', loginOf('b@example.com'));
    const accountService = service();
    await accountService.refreshIdentity(own.id);
    // A report stamped before the session was re-pointed, and one after.
    accountService.recordUsage([{ ...sevenDay(97), accountId: own.id }]);
    accountService.recordUsage([{ ...sevenDay(97), accountId: folder.id }]);
    expect(repository.getById(own.id)?.lastUsage).toBeNull();
    expect(repository.getById(folder.id)?.lastUsage?.[0]?.usedPercentage).toBe(97);
  });

  it('stores no idle reading on a row whose home holds another login, and reconciles the home instead', async () => {
    const { own } = ownAndFolder('a@example.com', 'b@example.com');
    homes.set('own', loginOf('b@example.com'));
    expect(await service().refreshUsage(own.id)).toBe(false);
    expect(repository.getById(own.id)?.lastUsage).toBeNull();
    expect(repository.getById(own.id)?.status).toBe('replaced');
  });
});

describe('the cheap check of a home', () => {
  it('runs no CLI when the home still holds the row\'s login', async () => {
    const { own } = ownAndFolder('a@example.com', 'b@example.com');
    await service().checkHomeIdentity(own.id);
    expect(identifyCalls).toBe(0);
  });

  it('asks the CLI once the home records another login', async () => {
    const { own } = ownAndFolder('a@example.com', 'b@example.com');
    homes.set('own', loginOf('b@example.com'));
    await service().checkHomeIdentity(own.id);
    expect(identifyCalls).toBe(1);
    expect(repository.getById(own.id)?.status).toBe('replaced');
  });
});

describe('signing a replaced login in again through Add account', () => {
  // The incident's way back: the agent's own home lost A to a /login and holds B, which a folder
  // account holds. Add account signs A into a new folder.
  it('lists the agent\'s own home\'s old login on the new folder and each login once', async () => {
    const { own, folder } = ownAndFolder('a@example.com', 'b@example.com');
    homes.set('own', loginOf('b@example.com'));
    const accountService = service();
    await accountService.refreshIdentity(own.id);
    const created = await accountService.createFolderAccount(AGENT);
    homes.set(created!.folderPath!, loginOf('a@example.com'));
    const result = await accountService.completeLogin(created!.id);
    expect(result.account?.id).toBe(created!.id);
    expect(result.account?.status).toBe('ok');
    expect(result.duplicateOf).toBeNull();
    expect(listedEmails().filter((email) => email === 'a@example.com')).toHaveLength(1);
    expect(listedEmails().filter((email) => email === 'b@example.com')).toHaveLength(1);
    expect(repository.getById(own.id)?.status).toBe('replaced');
    expect(repository.getById(folder.id)?.status).toBe('ok');
    // The own row was already set aside, so its sessions run as another row and stay there.
    expect(repoints).not.toContainEqual([own.id, created!.id]);
  });

  it('hands a replaced folder row the new folder that holds its login', async () => {
    const { own, folder } = ownAndFolder('a@example.com', 'b@example.com');
    homes.set(folder.folderPath!, loginOf('a@example.com'));
    const accountService = service();
    await accountService.refreshIdentity(folder.id);
    expect(repository.getById(folder.id)?.status).toBe('replaced');
    const created = await accountService.createFolderAccount(AGENT);
    homes.set(created!.folderPath!, loginOf('b@example.com'));
    const repointsBefore = repoints.length;
    const identifyBefore = identifyCalls;
    const result = await accountService.completeLogin(created!.id);
    expect(result.account?.id).toBe(folder.id);
    expect(result.account?.status).toBe('ok');
    expect(repository.getById(created!.id)).toBeNull();
    expect(repository.getById(folder.id)?.folderPath).toBe(created!.folderPath);
    expect(repository.getById(folder.id)?.status).toBe('ok');
    expect(repository.getById(own.id)?.status).toBe('ok');
    // The sessions still running in the old folder hold another login: they are never re-pointed
    // to the row that now owns the new folder.
    expect(repoints.slice(repointsBefore)).not.toContainEqual([folder.id, folder.id]);
    // The one read completeLogin made is not repeated by a second pass through refreshIdentity.
    expect(identifyCalls - identifyBefore).toBe(1);
  });
});

// Add account for a login whose own row could not run removed the new row and named the old one,
// so the sign-in the user had just finished ran nowhere.
describe('signing in a login through Add account while its row cannot run', () => {
  async function addAccount(accountService: AccountService, login: AccountIdentity): Promise<{ created: AgentAccount; result: Awaited<ReturnType<AccountService['completeLogin']>> }> {
    const created = (await accountService.createFolderAccount(AGENT))!;
    homes.set(created.folderPath!, login);
    return { created, result: await accountService.completeLogin(created.id) };
  }

  it('hands a signed-out folder row the new folder, in its place on the list', async () => {
    const { own, folder } = ownAndFolder('a@example.com', 'b@example.com');
    homes.delete(folder.folderPath!);
    const accountService = service();
    await accountService.refreshIdentity(folder.id);
    const { created, result } = await addAccount(accountService, loginOf('b@example.com'));
    expect(result).toMatchObject({ account: { id: folder.id, status: 'ok', folderPath: created.folderPath }, duplicateOf: null });
    expect(repository.listForAgent(AGENT).map((account) => account.id)).toEqual([own.id, folder.id]);
  });

  it('lists a set-aside row\'s login once when the new folder was read before its sign-in ended', async () => {
    const { folder } = ownAndFolder('a@example.com', 'b@example.com');
    homes.delete(folder.folderPath!);
    repository.updateStatus(folder.id, 'replaced');
    const accountService = service();
    const created = (await accountService.createFolderAccount(AGENT))!;
    homes.set(created.folderPath!, loginOf('b@example.com'));
    await accountService.checkHomeIdentity(created.id);
    const result = await accountService.completeLogin(created.id);
    expect(result).toMatchObject({ account: { id: folder.id, status: 'ok', folderPath: created.folderPath }, duplicateOf: null });
    expect(listedEmails()).toEqual(['a@example.com', 'b@example.com']);
  });

  it('keeps the login on the new row when the agent\'s own home is signed out of it', async () => {
    const { own } = ownAndFolder('a@example.com', 'b@example.com');
    homes.delete('own');
    const accountService = service();
    await accountService.refreshIdentity(own.id);
    repository.setRefusal(own.id, '2026-01-01T00:00:00.000Z', 'plan ended');
    const { created, result } = await addAccount(accountService, loginOf('a@example.com'));
    // The refusal was this login's, so its plan is still in doubt on the new row.
    expect(result).toMatchObject({ account: { id: created.id, email: 'a@example.com', refusedAt: '2026-01-01T00:00:00.000Z' }, duplicateOf: null });
    expect(listedEmails().filter((email) => email === 'a@example.com')).toHaveLength(1);
    // Sessions still open in the agent's own home ran as this login.
    expect(repoints).toContainEqual([own.id, created.id]);
    // The own home then signs in to it again: the login keeps one row.
    homes.set('own', loginOf('a@example.com'));
    await accountService.refreshIdentity(own.id);
    expect(listedEmails().filter((email) => email === 'a@example.com')).toHaveLength(1);
  });

  it('names the agent\'s own row when its home turns out to be signed in', async () => {
    const { own } = ownAndFolder('a@example.com', 'b@example.com');
    repository.updateStatus(own.id, 'signed-out');
    const { created, result } = await addAccount(service(), loginOf('a@example.com'));
    expect(result).toMatchObject({ account: null, duplicateOf: { id: own.id, status: 'ok' } });
    expect(repository.getById(created.id)).toBeNull();
  });

  it('keeps the login on one row when the own home turns out to hold a login no row names', async () => {
    const { own } = ownAndFolder('a@example.com', 'b@example.com');
    repository.updateStatus(own.id, 'signed-out');
    homes.set('own', loginOf('c@example.com'));
    const { created, result } = await addAccount(service(), loginOf('a@example.com'));
    expect(repository.getById(own.id)).toMatchObject({ email: 'c@example.com', status: 'ok' });
    expect(result).toMatchObject({ account: { email: 'a@example.com', status: 'ok', folderPath: created.folderPath }, duplicateOf: null });
    expect(listedEmails().sort()).toEqual(['a@example.com', 'b@example.com', 'c@example.com']);
  });

  it('leaves a removed own login off the list when the new folder holds it, until its home takes another', async () => {
    const { own } = ownAndFolder('a@example.com', 'b@example.com');
    const accountService = service();
    expect(accountService.remove(own.id)).toBe(true);
    homes.delete('own');
    await accountService.refreshIdentity(own.id);
    const { created, result } = await addAccount(accountService, loginOf('a@example.com'));
    expect(result.account?.id).toBe(created.id);
    expect(repository.getById(own.id)?.hiddenAt).not.toBeNull();
    homes.set('own', loginOf('c@example.com'));
    await accountService.refreshIdentity(own.id);
    expect(repository.getById(own.id)).toMatchObject({ email: 'c@example.com', status: 'ok', hiddenAt: null });
  });
});

describe('signing in a row again', () => {
  it('never deletes the agent\'s own home when its sign-in ends signed out', async () => {
    const own = repository.insert({ agent: AGENT, kind: 'default', status: 'signed-out' });
    const result = await service().completeLogin(own.id);
    expect(repository.getById(own.id)).not.toBeNull();
    expect(result.account?.id).toBe(own.id);
  });

  it('signs the agent\'s own home in with no home variable and the row\'s email filled in', async () => {
    const { own } = ownAndFolder('a@example.com', 'b@example.com');
    const command = await service().loginCommand(own.id);
    expect(command?.env).toEqual({});
    expect(command?.args).toEqual(['login', '--email', 'a@example.com']);
  });

  it('gives no sign-in command for the agent\'s own home when its CLI runs in a WSL distro', async () => {
    const { own } = ownAndFolder('a@example.com', 'b@example.com');
    remoteTarget = true;
    expect(await service().loginCommand(own.id)).toBeNull();
  });

  it('ends a Sign in on a row that landed another listed login set aside, and names the row that holds it', async () => {
    const { own, folder } = ownAndFolder('a@example.com', 'b@example.com');
    // The browser held the login the agent's own home lists.
    homes.set(folder.folderPath!, loginOf('a@example.com'));
    const result = await service().completeLogin(folder.id);
    expect(result.account?.id).toBe(folder.id);
    expect(result.account?.status).toBe('replaced');
    expect(result.duplicateOf?.id).toBe(own.id);
  });

  it('names the listed row when the agent\'s own home, set aside with no email, signs in to that login again', async () => {
    const own = repository.insert({ agent: AGENT, kind: 'default', status: 'replaced' });
    const { folder, folderPath } = listedFolder('b@example.com');
    homes.set('own', loginOf('b@example.com'));
    homes.set(folderPath, loginOf('b@example.com'));
    const result = await service().completeLogin(own.id);
    expect(result.account?.id).toBe(own.id);
    expect(result.account?.status).toBe('replaced');
    expect(result.duplicateOf?.id).toBe(folder.id);
  });
});

// Only a row that never named a login and reads signed out is treated as made for the sign-in.
describe('signing in a set-aside row that has no email', () => {
  it('keeps the row and names the listed row when it lands that login', async () => {
    const { folder } = ownAndFolder('a@example.com', 'b@example.com');
    const keptFolder = path.join(root, 'config', 'accounts', AGENT, '3');
    fs.mkdirSync(keptFolder, { recursive: true });
    const nameless = repository.insert({ agent: AGENT, kind: 'folder', folderPath: keptFolder, status: 'replaced' });
    homes.set(keptFolder, loginOf('b@example.com'));
    const result = await service().completeLogin(nameless.id);
    expect(result.account).toMatchObject({ id: nameless.id, status: 'replaced' });
    expect(result.duplicateOf?.id).toBe(folder.id);
    expect(repository.getById(nameless.id)).not.toBeNull();
  });
});

describe('two reads of one home that overlap', () => {
  it('lists the replaced login once, because the second read decides from the row the first wrote', async () => {
    const { own } = ownAndFolder('a@example.com', 'b@example.com');
    homes.set('own', loginOf('c@example.com'));
    let release: () => void = () => {};
    identifyGate = new Promise<void>((resolve) => { release = resolve; });
    const accountService = service();
    const first = accountService.refreshIdentity(own.id);
    const second = accountService.refreshIdentity(own.id);
    // Both reads are in flight, each holding the row as it was before either applied.
    for (let attempt = 0; attempt < 100 && identifyCalls < 2; attempt += 1) {
      await new Promise<void>((resolve) => { setImmediate(resolve); });
    }
    expect(identifyCalls).toBe(2);
    release();
    await Promise.all([first, second]);
    expect(listedEmails().filter((email) => email === 'a@example.com')).toHaveLength(1);
    expect(repository.listForAgent(AGENT).filter((account) => account.status === 'replaced')).toHaveLength(1);
    expect(repository.listForAgent(AGENT)).toHaveLength(3);
    expect(repository.getById(own.id)?.email).toBe('c@example.com');
  });
});

describe('a home whose login a set-aside row already names', () => {
  it('hands that row the replaced login instead of adding one', async () => {
    const { own } = ownAndFolder('a@example.com', 'b@example.com');
    const keptFolder = path.join(root, 'config', 'accounts', AGENT, '3');
    fs.mkdirSync(keptFolder, { recursive: true });
    const setAside = repository.insert({ agent: AGENT, kind: 'folder', folderPath: keptFolder, email: 'c@example.com', plan: 'Ultra', status: 'replaced' });
    repository.updateUsage(setAside.id, [sevenDay(70)]);
    homes.set('own', loginOf('c@example.com'));
    const after = await service().refreshIdentity(own.id);
    expect(repository.listForAgent(AGENT)).toHaveLength(3);
    expect(after?.email).toBe('c@example.com');
    expect(after?.status).toBe('ok');
    expect(after?.lastUsage).toBeNull();
    const handed = repository.getById(setAside.id);
    expect(handed?.email).toBe('a@example.com');
    expect(handed?.status).toBe('replaced');
    expect(handed?.lastUsage).toBeNull();
    expect(changeReports().map(([, , facts]) => facts?.change)).toEqual(['merged']);
    // The set-aside row is described after it took the replaced login: its kind survives that.
    expect(changeReports()[0][2]).toMatchObject({ listed_kind: 'folder', listed_home_holds: 'unknown', moved_sessions: '0' });
  });
});

describe('a row with no email whose home holds a listed login', () => {
  it('is set aside with no email and its sessions move to the row that names the login', async () => {
    const own = repository.insert({ agent: AGENT, kind: 'default' });
    const { folder } = listedFolder('b@example.com');
    homes.set('own', loginOf('b@example.com'));
    const after = await service().refreshIdentity(own.id);
    expect(after?.status).toBe('replaced');
    expect(after?.email).toBeNull();
    expect(repository.getById(folder.id)?.status).toBe('ok');
    expect(repoints).toEqual([[own.id, folder.id]]);
    // A row that was running when its home turned out to hold a listed login: the shape an Add
    // account that kept a duplicate leaves (Sentry DESKTOP-4R).
    expect(changeReports().map(([, , facts]) => facts)).toEqual([{ kind: 'default', change: 'already-listed', default_home: 'builtin', previous_status: 'ok' }]);
  });

  it('says the row was signed out when its home was signed in to a listed login later', async () => {
    const own = repository.insert({ agent: AGENT, kind: 'default', status: 'signed-out' });
    const { folder } = listedFolder('b@example.com');
    homes.set('own', loginOf('b@example.com'));
    const after = await service().refreshIdentity(own.id);
    expect(after?.status).toBe('replaced');
    expect(repoints).toEqual([[own.id, folder.id]]);
    expect(changeReports().map(([, , facts]) => facts)).toEqual([{ kind: 'default', change: 'already-listed', default_home: 'builtin', previous_status: 'signed-out' }]);
  });
});

describe('the cheap check of a set-aside row or a remote home', () => {
  it('runs no CLI for a replaced row whose home still holds the listed row\'s login', async () => {
    const { own } = ownAndFolder('a@example.com', 'b@example.com');
    homes.set('own', loginOf('b@example.com'));
    const accountService = service();
    await accountService.refreshIdentity(own.id);
    identifyCalls = 0;
    await accountService.checkHomeIdentity(own.id);
    expect(identifyCalls).toBe(0);
    expect(repository.getById(own.id)?.status).toBe('replaced');
  });

  it('runs the CLI once for a replaced row whose home holds its own login again, and it ends ok', async () => {
    const { own } = ownAndFolder('a@example.com', 'b@example.com');
    homes.set('own', loginOf('b@example.com'));
    const accountService = service();
    await accountService.refreshIdentity(own.id);
    homes.set('own', loginOf('a@example.com'));
    identifyCalls = 0;
    await accountService.checkHomeIdentity(own.id);
    expect(identifyCalls).toBe(1);
    expect(repository.getById(own.id)?.status).toBe('ok');
  });

  it('reads nothing and runs no CLI for any home when the CLI runs in a WSL distro', async () => {
    const { own, folder } = ownAndFolder('a@example.com', 'b@example.com');
    homes.set('own', loginOf('c@example.com'));
    homes.set(folder.folderPath!, loginOf('d@example.com'));
    remoteTarget = true;
    const accountService = service();
    await accountService.checkHomeIdentity(own.id);
    await accountService.checkHomeIdentity(folder.id);
    expect(identifyCalls).toBe(0);
    expect(repository.getById(own.id)?.email).toBe('a@example.com');
    expect(repository.getById(folder.id)?.email).toBe('b@example.com');
    expect(changeReports()).toEqual([]);
  });
});

describe('an idle usage read of a set-aside row', () => {
  it('reads nothing and stores nothing, even when its home holds its own login', async () => {
    const { own } = ownAndFolder('a@example.com', 'b@example.com');
    homes.set('own', loginOf('b@example.com'));
    const accountService = service();
    await accountService.refreshIdentity(own.id);
    repository.updateUsage(own.id, [sevenDay(40)]);
    homes.set('own', loginOf('a@example.com'));
    idleWindows = [sevenDay(5)];
    identifyCalls = 0;
    expect(await accountService.refreshUsage(own.id)).toBe(false);
    expect(repository.getById(own.id)?.status).toBe('replaced');
    expect(repository.getById(own.id)?.lastUsage?.[0]?.usedPercentage).toBe(40);
    expect(identifyCalls).toBe(0);
  });
});

describe('the sign-in of a row made for it', () => {
  it('deletes the row and returns no account when the read is signed out', async () => {
    const accountService = service();
    const created = await accountService.createFolderAccount(AGENT);
    const result = await accountService.completeLogin(created!.id);
    expect(result.account).toBeNull();
    expect(result.duplicateOf).toBeNull();
    expect(repository.getById(created!.id)).toBeNull();
  });

  it('deletes the row and names the listed row when the read is a login already listed', async () => {
    const { folder } = ownAndFolder('a@example.com', 'b@example.com');
    const accountService = service();
    const created = await accountService.createFolderAccount(AGENT);
    homes.set(created!.folderPath!, loginOf('b@example.com'));
    const result = await accountService.completeLogin(created!.id);
    expect(result.account).toBeNull();
    expect(result.duplicateOf?.id).toBe(folder.id);
    expect(repository.getById(created!.id)).toBeNull();
    expect(listedEmails().filter((email) => email === 'b@example.com')).toHaveLength(1);
  });

  it('deletes the row and names the agent\'s own home when it holds that login before its row names it (Sentry DESKTOP-4R)', async () => {
    // The default row as `ensureDefaultAccount` inserts it: running, with no email read yet.
    const own = repository.insert({ agent: AGENT, kind: 'default' });
    homes.set('own', loginOf('a@example.com'));
    const accountService = service();
    const created = await accountService.createFolderAccount(AGENT);
    homes.set(created!.folderPath!, loginOf('a@example.com'));
    const result = await accountService.completeLogin(created!.id);
    expect(result.account).toBeNull();
    expect(result.duplicateOf?.id).toBe(own.id);
    expect(result.duplicateOf?.email).toBe('a@example.com');
    expect(repository.getById(created!.id)).toBeNull();
    expect(repository.getById(own.id)?.status).toBe('ok');
    expect(repository.getById(own.id)?.email).toBe('a@example.com');
    // The next read of the agent's own home finds its own login: nothing is set aside or reported.
    await accountService.refreshIdentity(own.id);
    expect(repository.getById(own.id)?.status).toBe('ok');
    expect(changeReports()).toEqual([]);
  });

  it('keeps the row when the agent\'s own home records that login but its CLI says it is signed out', async () => {
    const own = repository.insert({ agent: AGENT, kind: 'default' });
    // A state file that still names the login, under credentials the CLI no longer accepts.
    homes.set('own', { signedIn: false, email: 'a@example.com', orgId: null, plan: null, hasSubscription: null });
    const accountService = service();
    const created = await accountService.createFolderAccount(AGENT);
    homes.set(created!.folderPath!, loginOf('a@example.com'));
    const result = await accountService.completeLogin(created!.id);
    expect(result.duplicateOf).toBeNull();
    expect(result.account?.id).toBe(created!.id);
    expect(result.account?.status).toBe('ok');
    expect(result.account?.email).toBe('a@example.com');
    expect(repository.getById(own.id)?.email).toBeNull();
  });

  it('keeps the row when the agent\'s own row is set aside, even though its home records that login', async () => {
    const own = repository.insert({ agent: AGENT, kind: 'default', status: 'replaced' });
    homes.set('own', loginOf('a@example.com'));
    const accountService = service();
    const created = await accountService.createFolderAccount(AGENT);
    homes.set(created!.folderPath!, loginOf('a@example.com'));
    const result = await accountService.completeLogin(created!.id);
    expect(result.duplicateOf).toBeNull();
    expect(result.account?.id).toBe(created!.id);
    expect(result.account?.status).toBe('ok');
    expect(result.account?.email).toBe('a@example.com');
    expect(repository.getById(own.id)?.status).toBe('replaced');
    expect(repository.getById(own.id)?.email).toBeNull();
  });

  it('keeps the row and reads only its folder when the agent\'s own home holds another login', async () => {
    const own = repository.insert({ agent: AGENT, kind: 'default' });
    homes.set('own', loginOf('a@example.com'));
    const accountService = service();
    const created = await accountService.createFolderAccount(AGENT);
    homes.set(created!.folderPath!, loginOf('b@example.com'));
    identifyCalls = 0;
    const result = await accountService.completeLogin(created!.id);
    expect(result.duplicateOf).toBeNull();
    expect(result.account?.id).toBe(created!.id);
    expect(result.account?.status).toBe('ok');
    expect(result.account?.email).toBe('b@example.com');
    expect(repository.getById(own.id)?.email).toBeNull();
    expect(identifyCalls).toBe(1);
  });

  it('keeps the row when the state file names the login but the CLI of the agent\'s own home gives no answer', async () => {
    const own = repository.insert({ agent: AGENT, kind: 'default' });
    homeFiles.set('own', { email: 'a@example.com', orgId: null });
    homes.set('own', 'no-answer');
    const accountService = service();
    const created = await accountService.createFolderAccount(AGENT);
    homes.set(created!.folderPath!, loginOf('a@example.com'));
    const result = await accountService.completeLogin(created!.id);
    expect(result.duplicateOf).toBeNull();
    expect(result.account?.id).toBe(created!.id);
    expect(result.account?.email).toBe('a@example.com');
    expect(repository.getById(own.id)?.email).toBeNull();
  });

  it('keeps the row when the state file names the login but the CLI of the agent\'s own home says another', async () => {
    const own = repository.insert({ agent: AGENT, kind: 'default' });
    homeFiles.set('own', { email: 'a@example.com', orgId: null });
    homes.set('own', loginOf('c@example.com'));
    const accountService = service();
    const created = await accountService.createFolderAccount(AGENT);
    homes.set(created!.folderPath!, loginOf('a@example.com'));
    const result = await accountService.completeLogin(created!.id);
    expect(result.duplicateOf).toBeNull();
    expect(result.account?.id).toBe(created!.id);
    expect(result.account?.email).toBe('a@example.com');
    expect(repository.getById(own.id)?.email).toBe('c@example.com');
  });

  it('keeps the row ok with its email on a clean first login', async () => {
    const accountService = service();
    const created = await accountService.createFolderAccount(AGENT);
    homes.set(created!.folderPath!, loginOf('a@example.com'));
    const result = await accountService.completeLogin(created!.id);
    expect(result.duplicateOf).toBeNull();
    expect(result.account?.id).toBe(created!.id);
    expect(result.account?.status).toBe('ok');
    expect(result.account?.email).toBe('a@example.com');
  });
});

describe('the life of a row made by Add account', () => {
  it('still hands the listed row the new folder when another read of the new row finishes during the closing read', async () => {
    const { folder } = ownAndFolder('a@example.com', 'b@example.com');
    repository.updateStatus(folder.id, 'signed-out');
    homes.delete(folder.folderPath!);
    const accountService = service();
    const created = (await accountService.createFolderAccount(AGENT))!;
    homes.set(created.folderPath!, loginOf('b@example.com'));
    await accountService.refreshIdentity(created.id);
    expect(repository.getById(created.id)?.status).toBe('replaced');

    // Only the read `completeLogin` makes is held; the second one runs to its end first.
    const release = holdIdentify();
    const callsBefore = identifyCalls;
    const completion = accountService.completeLogin(created.id);
    await waitForIdentifyCalls(callsBefore + 1);
    identifyGate = null;
    await accountService.refreshIdentity(created.id);
    release();

    expect(await completion).toMatchObject({ account: { id: folder.id, email: 'b@example.com', status: 'ok', folderPath: created.folderPath }, duplicateOf: null });
    expect(repository.getById(created.id)).toBeNull();
  });

  // The closing read ends the sign-in even with no answer. The row then recovers with no Sign in,
  // and the listed row, which could not run, is left set aside with no login.
  it('takes the listed login at the next check when its closing read had no answer', async () => {
    const { folder } = ownAndFolder('a@example.com', 'b@example.com');
    repository.updateStatus(folder.id, 'signed-out');
    homes.delete(folder.folderPath!);
    const accountService = service();
    const created = (await accountService.createFolderAccount(AGENT))!;
    homes.set(created.folderPath!, loginOf('b@example.com'));
    homeFiles.set(created.folderPath!, { email: 'b@example.com', orgId: null });
    await accountService.refreshIdentity(created.id);
    homes.set(created.folderPath!, 'no-answer');
    await accountService.completeLogin(created.id);
    expect(repository.getById(created.id)).toMatchObject({ email: null, status: 'replaced' });

    homes.set(created.folderPath!, loginOf('b@example.com'));
    await accountService.checkHomeIdentity(created.id);
    expect(repository.getById(created.id)).toMatchObject({ email: 'b@example.com', status: 'ok' });
    expect(repository.getById(folder.id)).toMatchObject({ email: null, status: 'replaced' });
  });

  it('is no longer new once its sign-in ended, so a later signed-out Sign in keeps it', async () => {
    ownAndFolder('a@example.com', 'b@example.com');
    const accountService = service();
    const created = (await accountService.createFolderAccount(AGENT))!;
    homes.set(created.folderPath!, loginOf('c@example.com'));
    await accountService.completeLogin(created.id);
    homes.delete(created.folderPath!);
    const result = await accountService.completeLogin(created.id);
    expect(result.account).toMatchObject({ id: created.id, status: 'signed-out' });
    expect(repository.getById(created.id)).toMatchObject({ email: 'c@example.com', status: 'signed-out' });
  });

  it('leaves no row behind when its folder cannot be prepared', async () => {
    const accountService = service();
    vi.spyOn(accountService, 'refreshFolder').mockRejectedValueOnce(new Error('folder unreadable'));
    await expect(accountService.createFolderAccount(AGENT)).rejects.toThrow('folder unreadable');
    expect(repository.listForAgent(AGENT).map((account) => account.kind)).toEqual(['default']);
  });

  it('names the signed-in row when a signed-out row listed before it names the same login', async () => {
    repository.insert({ agent: AGENT, kind: 'default', email: 'a@example.com', plan: 'Ultra' });
    const signedOutFolder = path.join(root, 'config', 'accounts', AGENT, '2');
    const signedInFolder = path.join(root, 'config', 'accounts', AGENT, '3');
    fs.mkdirSync(signedOutFolder, { recursive: true });
    fs.mkdirSync(signedInFolder, { recursive: true });
    const signedOut = repository.insert({ agent: AGENT, kind: 'folder', folderPath: signedOutFolder, email: 'b@example.com', status: 'signed-out' });
    const signedIn = repository.insert({ agent: AGENT, kind: 'folder', folderPath: signedInFolder, email: 'b@example.com', plan: 'Ultra' });
    const accountService = service();
    const created = (await accountService.createFolderAccount(AGENT))!;
    homes.set(created.folderPath!, loginOf('b@example.com'));
    const result = await accountService.completeLogin(created.id);
    expect(result).toMatchObject({ account: null, duplicateOf: { id: signedIn.id } });
    expect(repository.getById(signedOut.id)?.folderPath).toBe(signedOutFolder);
  });
});

describe('a re-point that throws', () => {
  it('leaves the list right and reports the repoint stage', async () => {
    const { own } = ownAndFolder('a@example.com', 'b@example.com');
    homes.set('own', loginOf('b@example.com'));
    repointThrows = true;
    const after = await service().refreshIdentity(own.id);
    expect(after?.status).toBe('replaced');
    expect(after?.email).toBe('a@example.com');
    expect(listedEmails().filter((email) => email === 'b@example.com')).toHaveLength(1);
    const repointReports = reports.filter(([problem, , facts]) => problem === 'identity-changed' && facts?.stage === 'repoint');
    expect(repointReports).toHaveLength(1);
    expect(repointReports[0][1]).toBe(AGENT);
  });
});

// Task #1347: the own login the user removed stays hidden while its home holds that login, and
// comes back on its own when another login lands there or Add account signs its login in.
describe('a removed own login', () => {
  function removedOwnAndFolder(): { own: AgentAccount; folder: AgentAccount; accountService: AccountService } {
    const { own, folder } = ownAndFolder('a@example.com', 'b@example.com');
    const accountService = service();
    expect(accountService.remove(own.id)).toBe(true);
    return { own, folder, accountService };
  }

  it('stays hidden while its home holds the removed login', async () => {
    const { own, accountService } = removedOwnAndFolder();
    await accountService.checkHomeIdentity(own.id);
    await accountService.refreshIdentity(own.id);
    expect(repository.getById(own.id)?.hiddenAt).not.toBeNull();
  });

  it('is listed again with a login no row names, found by the cheap home check, and keeps no row for the removed login', async () => {
    const { own, accountService } = removedOwnAndFolder();
    homes.set('own', loginOf('c@example.com'));
    await accountService.checkHomeIdentity(own.id);
    const after = repository.getById(own.id);
    expect(after?.hiddenAt).toBeNull();
    expect(after?.email).toBe('c@example.com');
    expect(listedEmails()).toEqual(['c@example.com', 'b@example.com']);
    expect(accountService.ordered(AGENT).map((account) => account.id)).toContain(own.id);
  });

  it('stays hidden when its home takes the login a folder account lists', async () => {
    const { own, accountService } = removedOwnAndFolder();
    homes.set('own', loginOf('b@example.com'));
    await accountService.refreshIdentity(own.id);
    expect(repository.getById(own.id)?.status).toBe('replaced');
    expect(repository.getById(own.id)?.hiddenAt).not.toBeNull();
  });

  it('is listed again, with no new row, when Add account signs its login in', async () => {
    const { own, accountService } = removedOwnAndFolder();
    const created = await accountService.createFolderAccount(AGENT);
    homes.set(created!.folderPath!, loginOf('a@example.com'));
    const result = await accountService.completeLogin(created!.id);
    expect(result.account).toBeNull();
    expect(result.duplicateOf?.id).toBe(own.id);
    expect(repository.getById(created!.id)).toBeNull();
    expect(repository.getById(own.id)?.hiddenAt).toBeNull();
    expect(listedEmails()).toEqual(['a@example.com', 'b@example.com']);
  });
});

// Sentry DESKTOP-8D: the agent's own home took a login that a signed-out folder row listed. The own
// row was set aside for a row that could not run, so every account read Not signed in while the own
// home was signed in, and no later read changed it.
describe('a home that takes a login listed on a row that cannot run', () => {
  /** The spawn problems reported, without the change reports. */
  function spawnReports(): ReportArguments[] {
    return reports.filter(([problem]) => problem === 'spawn-account-unresolved');
  }

  /** The own row holds and runs `b`, listed once, and the folder row is set aside naming `a`. */
  async function expectOwnRunsB(accountService: AccountService, own: AgentAccount, folder: AgentAccount): Promise<void> {
    expect(repository.getById(own.id)).toMatchObject({ email: 'b@example.com', status: 'ok' });
    expect(repository.getById(folder.id)).toMatchObject({ email: 'a@example.com', status: 'replaced' });
    expect(listedEmails().filter((email) => email === 'b@example.com')).toHaveLength(1);
    expect(repository.listForAgent(AGENT)).toHaveLength(2);
    expect((await accountService.resolveForSpawn(AGENT))?.id).toBe(own.id);
    expect(spawnReports()).toEqual([]);
  }

  it('runs the login on the own row when the folder was read signed out first', async () => {
    const { own, folder } = ownAndFolder('a@example.com', 'b@example.com');
    const accountService = service();
    homes.delete(folder.folderPath!);
    expect((await accountService.refreshIdentity(folder.id))?.status).toBe('signed-out');
    homes.set('own', loginOf('b@example.com'));
    await accountService.refreshIdentity(own.id);
    await expectOwnRunsB(accountService, own, folder);
    // The old login's reading does not follow the new one.
    expect(repository.getById(own.id)?.lastUsage).toBeNull();
    expect(changeReports().map(([, , facts]) => facts?.change)).toEqual(['merged']);
    expect(JSON.stringify(changeReports())).not.toContain('example.com');
  });

  it('runs the login on the own row when the folder signs out after the own home took it', async () => {
    const { own, folder } = ownAndFolder('a@example.com', 'b@example.com');
    const accountService = service();
    homes.set('own', loginOf('b@example.com'));
    expect((await accountService.refreshIdentity(own.id))?.status).toBe('replaced');
    homes.delete(folder.folderPath!);
    await accountService.refreshIdentity(folder.id);
    await accountService.refreshIdentity(own.id);
    await expectOwnRunsB(accountService, own, folder);
  });

  /** A database an earlier version left in the end state: nothing it lists can run. */
  function storedEndState(): { own: AgentAccount; folder: AgentAccount } {
    const { own, folder } = ownAndFolder('a@example.com', 'b@example.com');
    repository.updateStatus(own.id, 'replaced');
    repository.updateStatus(folder.id, 'signed-out');
    homes.set('own', loginOf('b@example.com'));
    homes.delete(folder.folderPath!);
    return { own, folder };
  }

  it('recovers a stored end state on the cheap check of the own home', async () => {
    const { own, folder } = storedEndState();
    const accountService = service();
    await accountService.checkHomeIdentity(own.id);
    expect(identifyCalls).toBe(1);
    await expectOwnRunsB(accountService, own, folder);
  });

  it('recovers a stored end state at a spawn that comes before any read', async () => {
    const { own, folder } = storedEndState();
    const accountService = service();
    expect(await accountService.resolveForSpawn(AGENT)).toEqual({ id: own.id, agent: AGENT, kind: 'default', env: {} });
    await expectOwnRunsB(accountService, own, folder);
  });

  it('gives a spawn the own login, and keeps running it, when the CLI cannot confirm the home\'s record', async () => {
    const { own } = storedEndState();
    homeFiles.set('own', { email: 'b@example.com', orgId: null });
    homes.set('own', 'no-answer');
    expect(await service().resolveForSpawn(AGENT)).toEqual({ id: own.id, agent: AGENT, kind: 'default', env: {} });
    expect(repository.getById(own.id)?.status).toBe('replaced');
    expect(spawnReports()).toHaveLength(1);
  });

  /** The stored end state where the home's file names `b` and the CLI cannot confirm it. */
  function unconfirmedEndState(): { own: AgentAccount; folder: AgentAccount } {
    const rows = storedEndState();
    homeFiles.set('own', { email: 'b@example.com', orgId: null });
    homes.set('own', 'no-answer');
    return rows;
  }

  it('asks the CLI again about a row still set aside only a minute after the last run ended', async () => {
    const { own } = unconfirmedEndState();
    const accountService = service();
    const release = holdIdentify();
    const first = accountService.checkHomeIdentity(own.id);
    await waitForIdentifyCalls(1);
    // The run itself takes 50 s. The minute starts when it ends.
    clockMs += 50_000;
    release();
    await first;
    identifyGate = null;

    clockMs += 20_000;
    await accountService.checkHomeIdentity(own.id);
    await accountService.checkHomeIdentity(own.id);
    expect(identifyCalls).toBe(1);

    clockMs += 40_000;
    await accountService.checkHomeIdentity(own.id);
    expect(identifyCalls).toBe(2);
  });

  it('shares one CLI run between two spawns that find no account to run on', async () => {
    const { own } = unconfirmedEndState();
    const accountService = service();
    const release = holdIdentify();
    const first = accountService.resolveForSpawn(AGENT);
    const second = accountService.resolveForSpawn(AGENT);
    await waitForIdentifyCalls(1);
    // Room for the second spawn to reach the same check while the first run is still held.
    for (let turn = 0; turn < 20; turn += 1) {
      await new Promise<void>((resolve) => { setImmediate(resolve); });
    }
    expect(identifyCalls).toBe(1);
    release();
    expect((await Promise.all([first, second])).map((resolved) => resolved?.id)).toEqual([own.id, own.id]);
    expect(identifyCalls).toBe(1);
  });

  it('asks at once, inside the minute, when the question changes', async () => {
    const { own, folder } = unconfirmedEndState();
    const accountService = service();
    await accountService.checkHomeIdentity(own.id);
    await accountService.checkHomeIdentity(own.id);
    expect(identifyCalls).toBe(1);
    // The listed row cannot run for another reason now.
    repository.updateStatus(folder.id, 'link-failed');
    await accountService.checkHomeIdentity(own.id);
    expect(identifyCalls).toBe(2);
    // The home's file now records another organization for the login.
    homeFiles.set('own', { email: 'b@example.com', orgId: 'org-b' });
    await accountService.checkHomeIdentity(own.id);
    expect(identifyCalls).toBe(3);
  });

  it('still gives a spawn the own login when the check throws, and reports both the throw and the rows', async () => {
    const { own } = storedEndState();
    identifyDefect = new Error('adapter defect');
    expect(await service().resolveForSpawn(AGENT)).toEqual({ id: own.id, agent: AGENT, kind: 'default', env: {} });
    const facts = spawnReports().map(([, , reportFacts]) => reportFacts);
    // `reason` keys the report latch, so the two must differ or the second is dropped.
    expect(facts.map((entry) => entry?.reason)).toEqual(['own-home-check-threw', undefined]);
    expect(facts[1]).toMatchObject({ status_replaced: 1, status_signed_out: 1, status_ok: 0 });
  });

  // The shared run is dropped when it throws. Kept, every later check of the same question would
  // get the same rejection and the row would stay set aside.
  it('asks again at once after a check that threw, and takes the login then', async () => {
    const { own, folder } = storedEndState();
    const accountService = service();
    identifyDefect = new Error('adapter defect');
    await expect(accountService.checkHomeIdentity(own.id)).rejects.toThrow('adapter defect');
    identifyDefect = null;
    await accountService.checkHomeIdentity(own.id);
    await expectOwnRunsB(accountService, own, folder);
  });

  it('keeps one row for the login when the folder signs back in to it', async () => {
    const { own, folder } = storedEndState();
    const accountService = service();
    await accountService.refreshIdentity(own.id);
    homes.set(folder.folderPath!, loginOf('b@example.com'));
    for (let pass = 0; pass < 2; pass += 1) {
      await accountService.refreshIdentity(folder.id);
      await accountService.refreshIdentity(own.id);
      await expectOwnRunsB(accountService, own, folder);
    }
    expect(repoints.at(-1)).toEqual([folder.id, own.id]);
  });

  it('gives the replaced login its row back once a home holds it again', async () => {
    const { own, folder } = storedEndState();
    const accountService = service();
    await accountService.refreshIdentity(own.id);
    homes.set(folder.folderPath!, loginOf('a@example.com'));
    await accountService.refreshIdentity(folder.id);
    expect(repository.getById(folder.id)).toMatchObject({ email: 'a@example.com', status: 'ok' });
    expect(repository.getById(own.id)).toMatchObject({ email: 'b@example.com', status: 'ok' });
  });

  it('moves the live sessions of both homes to the row that took the login', async () => {
    const { own, folder } = storedEndState();
    await service().refreshIdentity(own.id);
    expect(repoints).toContainEqual([own.id, own.id]);
    expect(repoints).toContainEqual([folder.id, own.id]);
  });

  it('leaves the sessions of a row that was already set aside where they run', async () => {
    const { own } = ownAndFolder('a@example.com', 'b@example.com');
    const keptFolder = path.join(root, 'config', 'accounts', AGENT, '3');
    fs.mkdirSync(keptFolder, { recursive: true });
    const setAside = repository.insert({ agent: AGENT, kind: 'folder', folderPath: keptFolder, email: 'c@example.com', plan: 'Ultra', status: 'replaced' });
    homes.set('own', loginOf('c@example.com'));
    await service().refreshIdentity(own.id);
    expect(repoints.map(([homeAccountId]) => homeAccountId)).not.toContain(setAside.id);
  });

  it('carries a refusal of the login to the row that takes it, so its plan is still in doubt', async () => {
    const { own, folder } = storedEndState();
    repository.setRefusal(folder.id, '2026-01-01T00:00:00.000Z', 'plan ended');
    repository.setRefusal(own.id, '2026-02-02T00:00:00.000Z', 'the old login\'s refusal');
    await service().refreshIdentity(own.id);
    expect(repository.getById(own.id)).toMatchObject({
      email: 'b@example.com',
      status: 'no-subscription',
      refusedAt: '2026-01-01T00:00:00.000Z',
      refusalText: 'plan ended',
    });
    expect(repository.getById(folder.id)?.refusedAt).toBeNull();
  });

  it('takes the login of a row whose links fail, and settles however often both are read', async () => {
    const { own, folder } = ownAndFolder('a@example.com', 'b@example.com');
    sharedEntries = [{ name: 'projects', how: 'link-dir', conversationBearing: true }];
    fs.mkdirSync(path.join(root, 'home', 'projects'), { recursive: true });
    fs.writeFileSync(path.join(folder.folderPath!, 'projects'), 'a file where the link must go');
    const accountService = service();
    expect((await accountService.refreshIdentity(folder.id))?.status).toBe('link-failed');
    homes.set('own', loginOf('b@example.com'));
    await accountService.refreshIdentity(own.id);
    for (let pass = 0; pass < 2; pass += 1) {
      await accountService.refreshIdentity(folder.id);
      await accountService.refreshIdentity(own.id);
      await expectOwnRunsB(accountService, own, folder);
    }
    expect(changeReports()).toHaveLength(1);
  });

  it('gives a login with no plan nothing, and never swaps two rows that both cannot run', async () => {
    const { own, folder } = ownAndFolder('a@example.com', 'b@example.com');
    const noPlan: AccountIdentity = { ...loginOf('b@example.com'), hasSubscription: false };
    homes.set('own', noPlan);
    homes.delete(folder.folderPath!);
    const accountService = service();
    for (let pass = 0; pass < 3; pass += 1) {
      // Past the minute a set-aside row waits, so every pass's cheap check asks the CLI again.
      clockMs += 61_000;
      await accountService.refreshIdentity(folder.id);
      await accountService.refreshIdentity(own.id);
      const callsBefore = identifyCalls;
      await accountService.checkHomeIdentity(own.id);
      expect(identifyCalls).toBe(callsBefore + 1);
      expect(repository.getById(own.id)).toMatchObject({ email: 'a@example.com', status: 'replaced' });
      expect(repository.getById(folder.id)).toMatchObject({ email: 'b@example.com', status: 'signed-out' });
    }
    expect(changeReports()).toHaveLength(1);
  });

  it('leaves the login on a listed row that is signed in with no plan', async () => {
    const { own, folder } = ownAndFolder('a@example.com', 'b@example.com');
    repository.updateStatus(folder.id, 'no-subscription');
    homes.set('own', loginOf('b@example.com'));
    const accountService = service();
    await accountService.refreshIdentity(own.id);
    await accountService.refreshIdentity(own.id);
    expect(repository.getById(own.id)).toMatchObject({ email: 'a@example.com', status: 'replaced' });
    expect(repository.getById(folder.id)).toMatchObject({ email: 'b@example.com', status: 'no-subscription' });
  });

  it('names the login on an own row that had no email yet, and leaves the listed row nameless', async () => {
    const own = repository.insert({ agent: AGENT, kind: 'default' });
    const { folder } = listedFolder('b@example.com');
    repository.updateStatus(folder.id, 'signed-out');
    homes.set('own', loginOf('b@example.com'));
    await service().refreshIdentity(own.id);
    expect(repository.getById(own.id)).toMatchObject({ email: 'b@example.com', status: 'ok' });
    expect(repository.getById(folder.id)).toMatchObject({ email: null, status: 'replaced' });
  });

  it('sets a new folder row aside while its sign-in runs, whatever the listed row\'s status', async () => {
    const { folder } = ownAndFolder('a@example.com', 'b@example.com');
    repository.updateStatus(folder.id, 'signed-out');
    homes.delete(folder.folderPath!);
    const accountService = service();
    const created = await accountService.createFolderAccount(AGENT);
    homes.set(created!.folderPath!, loginOf('b@example.com'));
    // The login watch can read the folder more than once while the terminal is open.
    for (let read = 0; read < 2; read += 1) {
      await accountService.refreshIdentity(created!.id);
      // While its sign-in runs the row may take no listed login, so the cheap check asks nothing.
      const callsBefore = identifyCalls;
      await accountService.checkHomeIdentity(created!.id);
      expect(identifyCalls).toBe(callsBefore);
      expect(repository.getById(created!.id)).toMatchObject({ email: null, status: 'replaced' });
      expect(repository.getById(folder.id)?.email).toBe('b@example.com');
    }
    // The sign-in then ends: the row that lists the login takes the folder it is signed in to.
    const result = await accountService.completeLogin(created!.id);
    expect(result).toMatchObject({ account: { id: folder.id, status: 'ok', folderPath: created!.folderPath }, duplicateOf: null });
    expect(repository.getById(created!.id)).toBeNull();
  });

  it('frees a folder row set aside with no email once the row that took its login signs out', async () => {
    const { folder } = ownAndFolder('a@example.com', 'b@example.com');
    const keptFolder = path.join(root, 'config', 'accounts', AGENT, '3');
    fs.mkdirSync(keptFolder, { recursive: true });
    const nameless = repository.insert({ agent: AGENT, kind: 'folder', folderPath: keptFolder, status: 'replaced' });
    homes.set(keptFolder, loginOf('b@example.com'));
    const accountService = service();
    await accountService.refreshIdentity(nameless.id);
    expect(repository.getById(nameless.id)).toMatchObject({ email: null, status: 'replaced' });
    homes.delete(folder.folderPath!);
    await accountService.refreshIdentity(folder.id);
    await accountService.checkHomeIdentity(nameless.id);
    expect(repository.getById(nameless.id)).toMatchObject({ email: 'b@example.com', status: 'ok' });
    expect(listedEmails().filter((email) => email === 'b@example.com')).toHaveLength(1);
  });

  it('lists a removed own login again when it is handed a login the user did not remove', async () => {
    const { own, folder } = ownAndFolder('a@example.com', 'b@example.com');
    const accountService = service();
    expect(accountService.remove(own.id)).toBe(true);
    homes.delete('own');
    await accountService.refreshIdentity(own.id);
    homes.set(folder.folderPath!, loginOf('a@example.com'));
    await accountService.refreshIdentity(folder.id);
    expect(repository.getById(folder.id)).toMatchObject({ email: 'a@example.com', status: 'ok' });
    expect(repository.getById(own.id)).toMatchObject({ email: 'b@example.com', status: 'replaced', hiddenAt: null });
  });

  it('keeps no row for the removed login when the own home takes the listed one', async () => {
    const { own, folder } = ownAndFolder('a@example.com', 'b@example.com');
    const accountService = service();
    expect(accountService.remove(own.id)).toBe(true);
    homes.delete(folder.folderPath!);
    await accountService.refreshIdentity(folder.id);
    homes.set('own', loginOf('b@example.com'));
    await accountService.refreshIdentity(own.id);
    expect(repository.getById(own.id)).toMatchObject({ email: 'b@example.com', status: 'ok', hiddenAt: null });
    expect(listedEmails()).not.toContain('a@example.com');
  });
});
