import { v4 as uuidv4 } from 'uuid';
import type Database from 'better-sqlite3';
import { getGlobalDb } from '../database';
import { writeTransaction } from '../transaction';
import { accountDisplayName, isHiddenAccount, type AgentAccount, type AgentAccountKind, type AgentAccountStatus } from '../../../shared/agent/agent-accounts';
import type { RateLimitWindow } from '../../../shared/types';

interface AgentAccountRow {
  id: string;
  agent: string;
  kind: AgentAccountKind;
  folder_path: string | null;
  key_file_path: string | null;
  key_names: string;
  email: string | null;
  org_id: string | null;
  plan: string | null;
  status: AgentAccountStatus;
  position: number;
  history_private: number;
  last_usage_json: string | null;
  last_usage_at: string | null;
  absent_windows_json: string | null;
  refused_at: string | null;
  refused_text: string | null;
  hidden_at: string | null;
  usage_source: string | null;
  created_at: string;
}

function parseJsonArray<T>(text: string | null): T[] | null {
  if (!text) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return Array.isArray(parsed) ? (parsed as T[]) : null;
  } catch {
    // report-ok: malformed JSON in a column only Kangentic writes reads as no list.
    return null;
  }
}

/**
 * The status a row reads with. A refusal mark (task #1278) makes a signed-in row read
 * `no-subscription`: a sign-in read keeps writing `ok` while `auth status` reports the lapsed plan
 * from its cache, and only an answered check turn clears the mark. A worse stored status stays.
 */
function effectiveStatus(row: AgentAccountRow): AgentAccountStatus {
  return row.refused_at && row.status === 'ok' ? 'no-subscription' : row.status;
}

function toAccount(row: AgentAccountRow): AgentAccount {
  return {
    id: row.id,
    agent: row.agent,
    kind: row.kind,
    folderPath: row.folder_path,
    keyFilePath: row.key_file_path,
    keyNames: parseJsonArray<string>(row.key_names) ?? [],
    email: row.email,
    orgId: row.org_id ?? null,
    plan: row.plan,
    status: effectiveStatus(row),
    position: row.position,
    historyPrivate: row.history_private === 1,
    lastUsage: parseJsonArray<RateLimitWindow>(row.last_usage_json),
    lastUsageAt: row.last_usage_at,
    // Only window ids: a value that is not a string never reaches the renderer's id compare.
    absentWindowIds: (parseJsonArray<unknown>(row.absent_windows_json) ?? []).filter((id): id is string => typeof id === 'string'),
    refusedAt: row.refused_at ?? null,
    refusalText: row.refused_text ?? null,
    hiddenAt: row.hidden_at ?? null,
    createdAt: row.created_at,
  };
}

export interface AgentAccountInsert {
  agent: string;
  kind: AgentAccountKind;
  folderPath?: string | null;
  keyFilePath?: string | null;
  keyNames?: string[];
  email?: string | null;
  orgId?: string | null;
  plan?: string | null;
  status?: AgentAccountStatus;
}

/** What stored an account's usage reading: an idle read of the agent's own cache, or a running session's report. */
export type AccountUsageSource = 'idle' | 'live';

/**
 * The `usage_source` assignment `updateUsage` adds for each source. SQLite reads the right-hand
 * side from the row as it was before the update, so `live` lands only on a row that held no reading
 * and no source.
 */
const USAGE_SOURCE_SET: Record<AccountUsageSource, string> = {
  idle: ", usage_source = 'idle'",
  live: ", usage_source = CASE WHEN usage_source IS NULL AND last_usage_at IS NULL THEN 'live' ELSE usage_source END",
};

/** What a sign-in read stores on a row. */
export interface AgentAccountIdentityUpdate {
  email: string | null;
  orgId: string | null;
  plan: string | null;
  status: AgentAccountStatus;
}

/**
 * Accounts live in the global database (`index.db`): a login is machine-wide, shared by every
 * project. The database is injectable so unit tests run on an in-memory one.
 */
export class AgentAccountRepository {
  // Lazy: the global database is opened on first use, never by constructing the repository.
  constructor(private readonly database: () => Database.Database = () => getGlobalDb()) {}

  list(): AgentAccount[] {
    const rows = this.database()
      .prepare('SELECT * FROM agent_accounts ORDER BY agent ASC, position ASC')
      .all() as AgentAccountRow[];
    return rows.map(toAccount);
  }

  listForAgent(agent: string): AgentAccount[] {
    const rows = this.database()
      .prepare('SELECT * FROM agent_accounts WHERE agent = ? ORDER BY position ASC')
      .all(agent) as AgentAccountRow[];
    return rows.map(toAccount);
  }

  getById(id: string): AgentAccount | null {
    const row = this.database().prepare('SELECT * FROM agent_accounts WHERE id = ?').get(id) as AgentAccountRow | undefined;
    return row ? toAccount(row) : null;
  }

  /** Adds an account at the bottom of its agent's list. */
  insert(input: AgentAccountInsert): AgentAccount {
    const database = this.database();
    const id = uuidv4();
    const createdAt = new Date().toISOString();
    const { next } = database
      .prepare('SELECT COALESCE(MAX(position), 0) + 1 AS next FROM agent_accounts WHERE agent = ?')
      .get(input.agent) as { next: number };
    database
      .prepare(`
        INSERT INTO agent_accounts (id, agent, kind, folder_path, key_file_path, key_names, email, org_id, plan, status, position, history_private, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
      `)
      .run(
        id,
        input.agent,
        input.kind,
        input.folderPath ?? null,
        input.keyFilePath ?? null,
        JSON.stringify(input.keyNames ?? []),
        input.email ?? null,
        input.orgId ?? null,
        input.plan ?? null,
        input.status ?? 'ok',
        next,
        createdAt,
      );
    const account = this.getById(id);
    if (!account) throw new Error(`Account ${id} was not saved`);
    return account;
  }

  updateIdentity(id: string, identity: AgentAccountIdentityUpdate): void {
    this.database()
      .prepare('UPDATE agent_accounts SET email = ?, org_id = ?, plan = ?, status = ? WHERE id = ?')
      .run(identity.email, identity.orgId, identity.plan, identity.status, id);
  }

  /** Points a folder account at another folder (one that now holds its login). */
  setFolderPath(id: string, folderPath: string): void {
    this.database().prepare("UPDATE agent_accounts SET folder_path = ? WHERE id = ? AND kind = 'folder'").run(folderPath, id);
  }

  /** Forgets the row's usage, and where it came from: it was read for a login the row no longer names. */
  clearUsage(id: string): void {
    this.database().prepare('UPDATE agent_accounts SET last_usage_json = NULL, last_usage_at = NULL, absent_windows_json = NULL, usage_source = NULL WHERE id = ?').run(id);
  }

  updateStatus(id: string, status: AgentAccountStatus): void {
    this.database().prepare('UPDATE agent_accounts SET status = ? WHERE id = ?').run(status, id);
  }

  /**
   * Marks the account refused for its plan (task #1278). The first refusal's time stays. Words
   * replace the stored ones, the latest check's first, and a mark with none keeps those stored.
   */
  setRefusal(id: string, refusedAt: string, text: string | null): void {
    this.database()
      .prepare('UPDATE agent_accounts SET refused_at = COALESCE(refused_at, ?), refused_text = COALESCE(?, refused_text) WHERE id = ?')
      .run(refusedAt, text, id);
  }

  /** Clears the refusal mark: the provider answered a turn on the account again. */
  clearRefusal(id: string): void {
    this.database().prepare('UPDATE agent_accounts SET refused_at = NULL, refused_text = NULL WHERE id = ?').run(id);
  }

  /**
   * The account Switch to picked for `agent` under Automatic order (task #1279), or null. Read
   * through its own query, never mapped onto `AgentAccount`: only the service's ranking reads it.
   */
  pickedFor(agent: string): string | null {
    const row = this.database()
      .prepare('SELECT id FROM agent_accounts WHERE agent = ? AND picked_at IS NOT NULL ORDER BY picked_at DESC LIMIT 1')
      .get(agent) as { id: string } | undefined;
    return row?.id ?? null;
  }

  /** Makes `id` the agent's one picked account. Any earlier pick of the agent goes. */
  setPick(agent: string, id: string): void {
    const database = this.database();
    writeTransaction(database, () => {
      database.prepare('UPDATE agent_accounts SET picked_at = NULL WHERE agent = ?').run(agent);
      database.prepare('UPDATE agent_accounts SET picked_at = ? WHERE id = ? AND agent = ?').run(new Date().toISOString(), id, agent);
    })();
  }

  /** Drops the agent's pick. True when there was one. */
  clearPick(agent: string): boolean {
    return this.database().prepare('UPDATE agent_accounts SET picked_at = NULL WHERE agent = ? AND picked_at IS NOT NULL').run(agent).changes > 0;
  }

  /** Drops every agent's pick (Order is Manual, which holds none). True when there was one. */
  clearAllPicks(): boolean {
    return this.database().prepare('UPDATE agent_accounts SET picked_at = NULL WHERE picked_at IS NOT NULL').run().changes > 0;
  }

  setHistoryPrivate(id: string, historyPrivate: boolean): void {
    this.database().prepare('UPDATE agent_accounts SET history_private = ? WHERE id = ?').run(historyPrivate ? 1 : 0, id);
  }

  /**
   * Stores the account's windows. `absentWindowIds`, given only by an idle read, replaces the
   * windows the account does not have; left out (a live report), it keeps what is stored.
   * `source` says what produced the reading (`usage_source`): `idle` always stores `idle`, and
   * `live` stores `live` only on a row that held no reading and no source, so it never hides an
   * idle read that came before. Left out, the column keeps its value.
   */
  updateUsage(id: string, windows: RateLimitWindow[], absentWindowIds?: readonly string[], source?: AccountUsageSource): void {
    const sourceSet = source === undefined ? '' : USAGE_SOURCE_SET[source];
    if (absentWindowIds === undefined) {
      this.database()
        .prepare(`UPDATE agent_accounts SET last_usage_json = ?, last_usage_at = ?${sourceSet} WHERE id = ?`)
        .run(JSON.stringify(windows), new Date().toISOString(), id);
      return;
    }
    this.database()
      .prepare(`UPDATE agent_accounts SET last_usage_json = ?, last_usage_at = ?, absent_windows_json = ?${sourceSet} WHERE id = ?`)
      .run(JSON.stringify(windows), new Date().toISOString(), JSON.stringify([...absentWindowIds]), id);
  }

  /**
   * What produced the account's stored readings (`usage_source`): `idle` once an idle read stored
   * one, `live` when only running sessions' reports have. Null when the row holds no reading, or
   * held one before the column and no idle read has stored one since.
   */
  usageSourceOf(id: string): AccountUsageSource | null {
    const row = this.database().prepare('SELECT usage_source FROM agent_accounts WHERE id = ?').get(id) as { usage_source: string | null } | undefined;
    const source = row?.usage_source;
    return source === 'idle' || source === 'live' ? source : null;
  }

  /** Rewrites one agent's positions to the given id order (1-based). Ids not listed keep theirs after. */
  reorder(agent: string, orderedIds: readonly string[]): void {
    const database = this.database();
    const current = this.listForAgent(agent);
    const known = new Set(current.map((account) => account.id));
    // Each id once, so a repeated id cannot leave a place unused.
    const listed = [...new Set(orderedIds)].filter((id) => known.has(id));
    const listedIds = new Set(listed);
    const order = [...listed, ...current.map((account) => account.id).filter((id) => !listedIds.has(id))];
    const update = database.prepare('UPDATE agent_accounts SET position = ? WHERE id = ? AND agent = ?');
    writeTransaction(database, () => {
      order.forEach((id, index) => update.run(index + 1, id, agent));
    })();
  }

  /**
   * Removes the row only, and closes the gap it leaves, in one transaction. The folder and its
   * login stay on disk, so removing an account never signs anyone out. The account's name is kept
   * by its id (`removed_agent_accounts`, task #1248): a task's artifact links name the account
   * they were published from, and that login can still open them.
   */
  delete(id: string): void {
    const database = this.database();
    const account = this.getById(id);
    if (!account) return;
    // The reorder inside is a transaction of its own, which nests as a savepoint.
    writeTransaction(database, () => {
      this.keepRemovedName(account, new Date().toISOString());
      database.prepare('DELETE FROM agent_accounts WHERE id = ?').run(id);
      this.reorder(account.agent, this.listForAgent(account.agent).map((remaining) => remaining.id));
    })();
  }

  /**
   * Hides the agent's own login (task #1347): a `default` row is never deleted, so Remove marks it
   * instead. Its name is kept by its id as `delete` keeps a removed row's, so a task's artifact links
   * published from it still name the login while the row is not listed. Any other row is left alone.
   */
  hide(id: string): void {
    const database = this.database();
    const account = this.getById(id);
    // Already hidden: the first time stays.
    if (!account || account.kind !== 'default' || isHiddenAccount(account)) return;
    const hiddenAt = new Date().toISOString();
    writeTransaction(database, () => {
      this.keepRemovedName(account, hiddenAt);
      // A hidden row takes its Switch to pick with it, as a deleted one does.
      database.prepare('UPDATE agent_accounts SET hidden_at = ?, picked_at = NULL WHERE id = ?').run(hiddenAt, id);
    })();
  }

  /**
   * Lists a hidden own login again, and forgets the name kept for it while it was hidden. Any
   * other row is left alone, its kept name included.
   */
  reveal(id: string): void {
    const database = this.database();
    const account = this.getById(id);
    if (!account || !isHiddenAccount(account)) return;
    writeTransaction(database, () => {
      database.prepare('UPDATE agent_accounts SET hidden_at = NULL WHERE id = ?').run(id);
      database.prepare('DELETE FROM removed_agent_accounts WHERE id = ?').run(id);
    })();
  }

  /** Keeps a row's name by its id in `removed_agent_accounts`, for a row with a name. Call inside a write transaction. */
  private keepRemovedName(account: AgentAccount, removedAt: string): void {
    const name = accountDisplayName(account);
    if (!name) return;
    this.database()
      .prepare('INSERT OR REPLACE INTO removed_agent_accounts (id, agent, name, removed_at) VALUES (?, ?, ?, ?)')
      .run(account.id, account.agent, name, removedAt);
  }

  /** The name each removed account had, by its id: deleted rows and hidden own logins (task #1347). */
  removedNames(): Record<string, string> {
    const rows = this.database()
      .prepare('SELECT id, name FROM removed_agent_accounts')
      .all() as Array<{ id: string; name: string }>;
    return Object.fromEntries(rows.map((row) => [row.id, row.name]));
  }
}
