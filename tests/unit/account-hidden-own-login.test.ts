/**
 * The agent's own login removed from the list (task #1347): `hidden_at` on its `default` row. These
 * pin what the owner loses if a hidden row is mishandled: a Switch to that moves sessions onto a
 * login the tab no longer lists, a resume that cannot find the login its conversation lives on, a
 * set-aside row that keeps a login it no longer holds, a hidden row that stays hidden after another
 * home takes its login, a usage read on a row with nothing to show it, and a card that lists a row
 * the user removed. Real in-memory SQLite and real temp folders, a stub adapter whose homes each
 * hold a login the test sets. Tier: Unit.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountService, type AccountServiceDependencies } from '../../src/main/accounts/account-service';
import type { AccountIdentity, FolderAccountSupport } from '../../src/main/accounts/account-support';
import type { AgentAdapter } from '../../src/main/agent/agent-adapter';
import { runGlobalMigrations } from '../../src/main/db/migrations/global-schema';
import { AgentAccountRepository } from '../../src/main/db/repositories/agent-account-repository';
import type { AgentAccount, AgentAccountStatus, AgentAccountsConfig } from '../../src/shared/agent/agent-accounts';
import type { RateLimitWindow } from '../../src/shared/types';

const NOW_MS = 1_800_000_000_000;
const AGENT = 'test-agent';
const SIGNED_OUT: AccountIdentity = { signedIn: false, email: null, plan: null, hasSubscription: null };

let root: string;
let database: Database.Database;
let repository: AgentAccountRepository;
let config: AgentAccountsConfig;
/** What each home holds, keyed by folder path, `own` for the agent's own home. */
let homes: Map<string, AccountIdentity>;
let folderCounter: number;
let readIdleUsage: ReturnType<typeof vi.fn>;
let readBeforeRanking: ReturnType<typeof vi.fn>;

function loginOf(email: string): AccountIdentity {
  return { signedIn: true, email, orgId: null, plan: 'Ultra', hasSubscription: true };
}

function sevenDay(usedPercentage: number): RateLimitWindow {
  return { id: 'seven-day', label: '7d weekly', iconKind: 'period', usedPercentage, resetsAt: NOW_MS / 1000 + 3600, windowDurationSeconds: 604_800 };
}

function support(overrides: Partial<FolderAccountSupport> = {}): FolderAccountSupport {
  return {
    kind: 'folder',
    accountEnv: (accountFolder) => ({ TEST_AGENT_HOME: accountFolder }),
    homeEnvVars: ['TEST_AGENT_HOME'],
    defaultHome: () => path.join(root, 'home'),
    loginArgs: ['login'],
    sharedEntries: [],
    identify: async (_cliPath, folder) => homes.get(folder ?? 'own') ?? SIGNED_OUT,
    readHomeIdentity: async (folder) => {
      const held = homes.get(folder ?? 'own');
      return held?.email ? { email: held.email, orgId: held.orgId ?? null } : null;
    },
    readIdleUsage: readIdleUsage as unknown as FolderAccountSupport['readIdleUsage'],
    overridingCredentialEnvVars: [],
    ...overrides,
  };
}

function service(
  accountSupport: FolderAccountSupport = support(),
  overrides: Partial<AccountServiceDependencies> = {},
): AccountService {
  const adapter = { name: AGENT, accounts: accountSupport } as unknown as AgentAdapter;
  return new AccountService({
    repository,
    getAdapter: (agent) => (agent === AGENT ? adapter : undefined),
    listAdapters: () => [adapter],
    configDir: path.join(root, 'config'),
    readConfig: () => config,
    writeConfig: (next) => { config = next; },
    resolveCliPath: async () => '/usr/bin/test-cli',
    reportProblem: () => undefined,
    now: () => NOW_MS,
    ...overrides,
  });
}

function ownRow(email: string | null): AgentAccount {
  return repository.insert({ agent: AGENT, kind: 'default', email, plan: email ? 'Ultra' : null });
}

/** A folder account in a folder of its own, whose home holds `email` when one is given. */
function folderRow(email: string | null, status: AgentAccountStatus = 'ok'): { row: AgentAccount; folderPath: string } {
  folderCounter += 1;
  const folderPath = path.join(root, 'config', 'accounts', AGENT, `row-${folderCounter}`);
  fs.mkdirSync(folderPath, { recursive: true });
  const row = repository.insert({ agent: AGENT, kind: 'folder', folderPath, email, plan: email ? 'Ultra' : null, status });
  if (email) homes.set(folderPath, loginOf(email));
  return { row, folderPath };
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-hidden-own-'));
  fs.mkdirSync(path.join(root, 'home'), { recursive: true });
  database = new Database(':memory:');
  runGlobalMigrations(database);
  repository = new AgentAccountRepository(() => database);
  config = { orderMode: 'manual', autoSwitchAtLimit: true };
  homes = new Map();
  folderCounter = 0;
  readIdleUsage = vi.fn(async () => [sevenDay(5)]);
  readBeforeRanking = vi.fn(async () => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  database.close();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('AgentAccountRepository: hide and reveal edge cases', () => {
  it('leaves hidden_at as the first hide wrote it when the row is hidden again', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-05T10:00:00.000Z'));
    const own = ownRow('own@example.com');
    repository.hide(own.id);
    const firstHiddenAt = repository.getById(own.id)?.hiddenAt;
    expect(firstHiddenAt).toBe('2026-12-05T10:00:00.000Z');

    vi.setSystemTime(new Date('2026-12-05T11:30:00.000Z'));
    repository.hide(own.id);

    expect(repository.getById(own.id)?.hiddenAt).toBe(firstHiddenAt);
  });

  it('does nothing when a listed row is revealed, and keeps a name another path kept for it', () => {
    const own = ownRow('own@example.com');
    database
      .prepare('INSERT INTO removed_agent_accounts (id, agent, name, removed_at) VALUES (?, ?, ?, ?)')
      .run(own.id, AGENT, 'kept@example.com', '2026-12-01T00:00:00.000Z');

    repository.reveal(own.id);

    expect(repository.getById(own.id)?.hiddenAt).toBeNull();
    expect(repository.removedNames()).toEqual({ [own.id]: 'kept@example.com' });
  });

  it('keeps no removed name for an own login with no email, and still lists it again on reveal', () => {
    const own = ownRow(null);
    repository.hide(own.id);
    expect(repository.getById(own.id)?.hiddenAt).toEqual(expect.any(String));
    expect(repository.removedNames()).toEqual({});

    repository.reveal(own.id);

    expect(repository.getById(own.id)?.hiddenAt).toBeNull();
    expect(repository.removedNames()).toEqual({});
  });
});

describe('AccountService with the own login hidden', () => {
  it('refuses Switch to on a hidden own login and sets no pick', () => {
    config = { orderMode: 'automatic', autoSwitchAtLimit: true };
    const own = ownRow('own@example.com');
    const { row: folder } = folderRow('work@example.com');
    const accountService = service();
    expect(accountService.remove(own.id)).toBe(true);

    expect(accountService.switchTo(own.id)).toBe(false);

    expect(repository.pickedFor(AGENT)).toBeNull();
    expect(accountService.ordered(AGENT).map((account) => account.id)).toEqual([folder.id]);
    // Control: a listed row takes the pick, so the refusal above is about the hidden row.
    expect(accountService.switchTo(folder.id)).toBe(true);
    expect(repository.pickedFor(AGENT)).toBe(folder.id);
  });

  it('resolves false, never calls the usage reader, and keeps the last usage when a hidden row is refreshed', async () => {
    const own = ownRow('own@example.com');
    folderRow('work@example.com');
    repository.updateUsage(own.id, [sevenDay(40)]);
    const accountService = service();
    accountService.remove(own.id);
    const before = repository.getById(own.id)?.lastUsage;

    expect(await accountService.refreshUsage(own.id)).toBe(false);

    expect(readIdleUsage).not.toHaveBeenCalled();
    expect(repository.getById(own.id)?.lastUsage).toEqual(before);
    expect(before).toEqual([sevenDay(40)]);
  });

  it('leaves the hidden own login out of the card, and lists it again once removing the last other account leaves it alone', async () => {
    const own = ownRow('own@example.com');
    const { row: folder } = folderRow('work@example.com');
    const accountService = service();
    accountService.remove(own.id);

    await accountService.listForTab();
    await expect.poll(async () => (await accountService.listForTab()).checked).toBe(true);
    const afterRemove = await accountService.listForTab();
    expect(afterRemove.cards).toHaveLength(1);
    expect(afterRemove.cards[0].accounts.map((account) => account.id)).toEqual([folder.id]);
    expect(afterRemove.removedNames).toEqual({ [own.id]: 'own@example.com' });

    expect(accountService.remove(folder.id)).toBe(true);

    const afterReveal = await accountService.listForTab();
    expect(afterReveal.cards[0].accounts.map((account) => account.id)).toEqual([own.id]);
  });
});

describe('resolveForSpawn with the own login hidden', () => {
  it('pins a resume to the hidden own login its conversation last ran on, for an agent whose conversations stay on their account', async () => {
    const own = ownRow('own@example.com');
    const { row: folder } = folderRow('work@example.com');
    const accountService = service(support({ conversationsStayOnAccount: true }));
    accountService.remove(own.id);

    // Null: the conversation ran on the agent's own login.
    expect(await accountService.resolveForSpawn(AGENT, undefined, null, undefined, false))
      .toEqual({ id: own.id, agent: AGENT, kind: 'default', env: {} });
    // The same login named by its id.
    expect(await accountService.resolveForSpawn(AGENT, undefined, own.id, undefined, false))
      .toEqual({ id: own.id, agent: AGENT, kind: 'default', env: {} });
    // A conversation that did not run on it starts where the order says.
    expect((await accountService.resolveForSpawn(AGENT, undefined, undefined, undefined, false))?.id).toBe(folder.id);
  });

  it('does not pin a resume to a hidden own login that is signed out', async () => {
    const own = ownRow('own@example.com');
    const { row: folder } = folderRow('work@example.com');
    const accountService = service(support({ conversationsStayOnAccount: true }));
    accountService.remove(own.id);
    repository.updateStatus(own.id, 'signed-out');

    expect((await accountService.resolveForSpawn(AGENT, undefined, null, undefined, false))?.id).toBe(folder.id);
  });

  it('does not read before ranking with one listed account beside the hidden one, and reads only the listed rows with two', async () => {
    const own = ownRow('own@example.com');
    const { row: first } = folderRow('first@example.com');
    const accountService = service(support(), { readBeforeRanking });
    accountService.remove(own.id);

    await accountService.resolveForSpawn(AGENT);
    expect(readBeforeRanking).not.toHaveBeenCalled();

    const { row: second } = folderRow('second@example.com');
    await accountService.resolveForSpawn(AGENT);

    expect(readBeforeRanking).toHaveBeenCalledTimes(1);
    const ranked = readBeforeRanking.mock.calls[0][0] as AgentAccount[];
    expect(ranked.map((account) => account.id)).toEqual([first.id, second.id]);
  });
});

// The own home lost its login to another one: what happens to the hidden row depends on whether the
// login now in its home is one a row names.
describe('a hidden own login whose home reads another login', () => {
  it('lists it again and gives the set-aside row that named the new login no login, on merged', async () => {
    const own = ownRow('a@example.com');
    homes.set('own', loginOf('a@example.com'));
    folderRow('b@example.com');
    const { row: setAside } = folderRow('x@example.com', 'replaced');
    const accountService = service();
    expect(accountService.remove(own.id)).toBe(true);
    expect(repository.getById(own.id)?.hiddenAt).toEqual(expect.any(String));

    homes.set('own', loginOf('x@example.com'));
    await accountService.refreshIdentity(own.id);

    const revealed = repository.getById(own.id);
    expect(revealed?.hiddenAt).toBeNull();
    expect(revealed?.email).toBe('x@example.com');
    const kept = repository.getById(setAside.id);
    expect(kept?.status).toBe('replaced');
    // The removed login is kept on no row: the set-aside row holds no email at all.
    expect(kept?.email).toBeNull();
    expect(repository.listForAgent(AGENT).filter((account) => account.email === 'a@example.com')).toEqual([]);
  });

  it('lists it again when a folder account\'s home takes the login it holds, on to-listed', async () => {
    const own = ownRow('a@example.com');
    homes.set('own', loginOf('a@example.com'));
    const { row: folder, folderPath } = folderRow('b@example.com');
    const accountService = service();
    expect(accountService.remove(own.id)).toBe(true);

    homes.set(folderPath, loginOf('a@example.com'));
    await accountService.refreshIdentity(folder.id);

    expect(repository.getById(folder.id)?.status).toBe('replaced');
    expect(repository.getById(own.id)?.hiddenAt).toBeNull();
  });

  it('lists it again when the home of a folder account with no login yet takes it, on already-listed', async () => {
    const own = ownRow('a@example.com');
    homes.set('own', loginOf('a@example.com'));
    const { row: folder, folderPath } = folderRow(null);
    const accountService = service();
    expect(accountService.remove(own.id)).toBe(true);

    homes.set(folderPath, loginOf('a@example.com'));
    await accountService.refreshIdentity(folder.id);

    expect(repository.getById(folder.id)?.status).toBe('replaced');
    expect(repository.getById(own.id)?.hiddenAt).toBeNull();
  });
});

describe('the first read of a hidden own login never read before', () => {
  // The row names no email and is `ok`, so the login found may be the very one the user removed.
  it('stores the login and keeps the row off the list', async () => {
    const own = ownRow(null);
    folderRow('b@example.com');
    const accountService = service();
    expect(accountService.remove(own.id)).toBe(true);
    homes.set('own', loginOf('l@example.com'));

    await accountService.refreshIdentity(own.id);

    expect(repository.getById(own.id)?.email).toBe('l@example.com');
    expect(repository.getById(own.id)?.hiddenAt).toEqual(expect.any(String));
  });
});

describe('Add account with the own login hidden and no email on its row', () => {
  it('deletes the new row, names the own row as the duplicate and lists it again when the home holds the login signed in', async () => {
    const own = ownRow(null);
    folderRow('b@example.com');
    const accountService = service();
    expect(accountService.remove(own.id)).toBe(true);
    homes.set('own', loginOf('l@example.com'));
    const created = await accountService.createFolderAccount(AGENT);
    homes.set(created!.folderPath!, loginOf('l@example.com'));

    const result = await accountService.completeLogin(created!.id);

    expect(result.account).toBeNull();
    expect(result.duplicateOf?.id).toBe(own.id);
    expect(repository.getById(created!.id)).toBeNull();
    const revealed = repository.getById(own.id);
    expect(revealed?.hiddenAt).toBeNull();
    expect(revealed?.email).toBe('l@example.com');
  });
});
