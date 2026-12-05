/**
 * The agent's own login removed from the list (task #1347): `hidden_at` on its `default` row. These
 * pin what the owner loses if it goes wrong: a folder row hidden instead of deleted (it would never
 * come back), a hidden login whose artifact links lose its name, a reveal that keeps the name as
 * removed, a hide that keeps the Switch to pick, and a migration that adds the column twice.
 * Real in-memory SQLite, no mocks. Tier: Unit.
 */
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runGlobalMigrations } from '../../src/main/db/migrations/global-schema';
import { AgentAccountRepository } from '../../src/main/db/repositories/agent-account-repository';

const AGENT = 'agent-a';

describe('AgentAccountRepository: hidden own login', () => {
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

  it('hides the own login, keeps its name for artifact links, and drops its pick', () => {
    const own = repository.insert({ agent: AGENT, kind: 'default', email: 'own@example.com' });
    repository.setPick(AGENT, own.id);
    repository.hide(own.id);
    expect(repository.getById(own.id)?.hiddenAt).toEqual(expect.any(String));
    expect(repository.removedNames()).toEqual({ [own.id]: 'own@example.com' });
    expect(repository.pickedFor(AGENT)).toBeNull();
  });

  it('never hides a folder row', () => {
    const folder = repository.insert({ agent: AGENT, kind: 'folder', folderPath: '/mock/agent-a/1', email: 'work@example.com' });
    repository.hide(folder.id);
    expect(repository.getById(folder.id)?.hiddenAt).toBeNull();
    expect(repository.removedNames()).toEqual({});
  });

  it('lists the login again on reveal and forgets the name it kept', () => {
    const own = repository.insert({ agent: AGENT, kind: 'default', email: 'own@example.com' });
    repository.hide(own.id);
    repository.reveal(own.id);
    expect(repository.getById(own.id)?.hiddenAt).toBeNull();
    expect(repository.removedNames()).toEqual({});
  });

  it('adds the hidden_at column once however many times the migrations run', () => {
    runGlobalMigrations(database);
    runGlobalMigrations(database);
    const columns = database.prepare('PRAGMA table_info(agent_accounts)').all() as Array<{ name: string }>;
    expect(columns.filter((column) => column.name === 'hidden_at')).toHaveLength(1);
  });
});
