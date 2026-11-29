/**
 * The name a removed account keeps (task #1248): the `removed_agent_accounts` migration on a
 * database that predates it, and `listForTab()` answering the names before the tab's CLI check
 * has landed. Real in-memory SQLite.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AccountService } from '../../src/main/accounts/account-service';
import type { FolderAccountSupport } from '../../src/main/accounts/account-support';
import type { AgentAdapter } from '../../src/main/agent/agent-adapter';
import { runGlobalMigrations } from '../../src/main/db/migrations/global-schema';
import { AgentAccountRepository } from '../../src/main/db/repositories/agent-account-repository';

const AGENT = 'test-agent';

let root: string;
let database: Database.Database;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-removed-accounts-'));
  database = new Database(':memory:');
});

afterEach(() => {
  database.close();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('removed_agent_accounts migration', () => {
  it('adds the table to a database that predates it, and a second run is a no-op that keeps rows', () => {
    runGlobalMigrations(database);
    // A database from before task #1248: everything else present, this table not.
    database.exec('DROP TABLE IF EXISTS removed_agent_accounts');
    const tableCount = () => (database
      .prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'removed_agent_accounts'")
      .get() as { count: number }).count;
    expect(tableCount()).toBe(0);

    runGlobalMigrations(database);
    expect(tableCount()).toBe(1);
    const columns = (database.pragma('table_info(removed_agent_accounts)') as Array<{ name: string }>).map((column) => column.name);
    expect(columns).toEqual(['id', 'agent', 'name', 'removed_at']);

    database
      .prepare('INSERT INTO removed_agent_accounts (id, agent, name, removed_at) VALUES (?, ?, ?, ?)')
      .run('gone-1', AGENT, 'old@example.com', '2027-01-15T10:00:00.000Z');
    expect(() => runGlobalMigrations(database)).not.toThrow();
    expect(tableCount()).toBe(1);
    expect(database.prepare('SELECT id, name FROM removed_agent_accounts').all()).toEqual([{ id: 'gone-1', name: 'old@example.com' }]);
  });
});

describe('AccountService.listForTab removedNames', () => {
  it('answers a removed account name on the path where the tab check is still pending', async () => {
    runGlobalMigrations(database);
    const repository = new AgentAccountRepository(() => database);
    const row = repository.insert({
      agent: AGENT,
      kind: 'folder',
      folderPath: path.join(root, 'accounts', 'row-1'),
      status: 'ok',
      email: 'removed@example.com',
      plan: null,
    });
    repository.delete(row.id);

    const support: FolderAccountSupport = {
      kind: 'folder',
      accountEnv: (accountFolder) => ({ TEST_AGENT_HOME: accountFolder }),
      homeEnvVars: ['TEST_AGENT_HOME'],
      defaultHome: () => root,
      loginArgs: ['login'],
      sharedEntries: [],
      identify: async () => ({ signedIn: false, email: null, plan: 'free', hasSubscription: null }),
      overridingCredentialEnvVars: [],
    };
    const adapter = { name: AGENT, accounts: support } as unknown as AgentAdapter;
    // A CLI lookup that never answers: the tab check stays pending for the whole test.
    const accountService = new AccountService({
      repository,
      getAdapter: () => adapter,
      listAdapters: () => [adapter],
      configDir: path.join(root, 'config'),
      readConfig: () => ({ orderMode: 'manual', autoSwitchAtLimit: true }),
      writeConfig: () => undefined,
      onChanged: () => undefined,
      reportProblem: () => undefined,
      resolveCliPath: async () => '/usr/bin/test-cli',
      listCliPath: () => new Promise<string | null>(() => undefined),
      readListedAgents: () => null,
      now: () => 1_800_000_000_000,
    });

    const answer = await accountService.listForTab();

    expect(answer.checked).toBe(false);
    expect(answer.removedNames).toEqual({ [row.id]: 'removed@example.com' });
  });
});
