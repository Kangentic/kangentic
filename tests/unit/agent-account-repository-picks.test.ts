/**
 * The Switch to pick (task #1279): one `picked_at` per agent on `agent_accounts`. These pin what
 * the owner loses if it goes wrong: a pick that leaks across agents, a second pick for one agent,
 * a clear that lies about whether it dropped anything, and a migration that adds the column twice.
 * Real in-memory SQLite, no mocks. Tier: Unit.
 */
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runGlobalMigrations } from '../../src/main/db/migrations/global-schema';
import { AgentAccountRepository } from '../../src/main/db/repositories/agent-account-repository';

const AGENT = 'agent-a';
const OTHER_AGENT = 'agent-b';

describe('AgentAccountRepository: Switch to picks', () => {
  let database: Database.Database;
  let repository: AgentAccountRepository;

  function insertFolder(agent: string, name: string): string {
    return repository.insert({ agent, kind: 'folder', folderPath: `/mock/${agent}/${name}`, status: 'ok' }).id;
  }

  beforeEach(() => {
    database = new Database(':memory:');
    runGlobalMigrations(database);
    repository = new AgentAccountRepository(() => database);
  });

  afterEach(() => {
    database.close();
  });

  it('ignores a pick of another agent\'s account: no pick for the agent, and the other agent is untouched', () => {
    const accountA = insertFolder(AGENT, '1');
    const accountB = insertFolder(OTHER_AGENT, '1');
    repository.setPick(OTHER_AGENT, accountB);
    repository.setPick(AGENT, accountB);
    expect(repository.pickedFor(AGENT)).toBeNull();
    expect(repository.pickedFor(OTHER_AGENT)).toBe(accountB);
    expect(accountA).not.toBe(accountB);
  });

  it('does not set a pick on another agent that had none', () => {
    insertFolder(AGENT, '1');
    const accountB = insertFolder(OTHER_AGENT, '1');
    repository.setPick(AGENT, accountB);
    expect(repository.pickedFor(AGENT)).toBeNull();
    expect(repository.pickedFor(OTHER_AGENT)).toBeNull();
  });

  it('reads no pick for an agent with no accounts', () => {
    const accountA = insertFolder(AGENT, '1');
    repository.setPick(AGENT, accountA);
    expect(repository.pickedFor('unknown-agent')).toBeNull();
  });

  it('replaces an earlier pick of the same agent, leaving one row set', () => {
    const first = insertFolder(AGENT, '1');
    const second = insertFolder(AGENT, '2');
    repository.setPick(AGENT, first);
    repository.setPick(AGENT, second);
    expect(repository.pickedFor(AGENT)).toBe(second);
    const picked = database.prepare('SELECT id FROM agent_accounts WHERE picked_at IS NOT NULL').all();
    expect(picked).toEqual([{ id: second }]);
  });

  it('clears one agent\'s pick and says whether there was one', () => {
    const accountA = insertFolder(AGENT, '1');
    const accountB = insertFolder(OTHER_AGENT, '1');
    repository.setPick(AGENT, accountA);
    repository.setPick(OTHER_AGENT, accountB);
    expect(repository.clearPick(AGENT)).toBe(true);
    expect(repository.clearPick(AGENT)).toBe(false);
    expect(repository.pickedFor(AGENT)).toBeNull();
    expect(repository.pickedFor(OTHER_AGENT)).toBe(accountB);
  });

  it('clears every agent\'s pick and says whether there was one', () => {
    repository.setPick(AGENT, insertFolder(AGENT, '1'));
    repository.setPick(OTHER_AGENT, insertFolder(OTHER_AGENT, '1'));
    expect(repository.clearAllPicks()).toBe(true);
    expect(repository.clearAllPicks()).toBe(false);
    expect(repository.pickedFor(AGENT)).toBeNull();
    expect(repository.pickedFor(OTHER_AGENT)).toBeNull();
  });

  it('adds the picked_at column once however many times the migrations run', () => {
    runGlobalMigrations(database);
    runGlobalMigrations(database);
    const columns = database.prepare('PRAGMA table_info(agent_accounts)').all() as Array<{ name: string }>;
    expect(columns.filter((column) => column.name === 'picked_at')).toHaveLength(1);
  });
});
