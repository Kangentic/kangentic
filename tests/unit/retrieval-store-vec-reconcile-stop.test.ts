/**
 * Pins the corpus-level stop in `RetrievalStore.reconcileVecOrphans`
 * (Sentry DESKTOP-61): the previous corpus's last batch ends on `awaitTurn`, a
 * project closed for deletion shuts the handle during it, and the next corpus's
 * first statement threw `TypeError: The database connection is not open`.
 *
 * The store is driven directly, on a real database with sqlite-vec loaded and
 * the three vec tables, never through `index.sweep`, whose bare catch around
 * the reconcile would hide a missing check.
 *
 * Red-green: remove `if (!shouldContinue()) return;` at the top of the corpus
 * loop in `src/main/retrieval/retrieval-store.ts` and the call rejects with the
 * TypeError.
 *
 * Tier: Unit.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { runProjectMigrations } from '../../src/main/db/migrations/project-schema';
import { RetrievalStore } from '../../src/main/retrieval/retrieval-store';
import { markVecCapable } from '../../src/main/retrieval/vec-support';
import { openTestDatabase } from './helpers/test-database';

const openDatabases: Database.Database[] = [];

afterEach(() => {
  for (const database of openDatabases.splice(0)) database.close();
});

describe('reconcileVecOrphans when the project closes during a turn', () => {
  it('stops at the next corpus instead of rejecting on the shut handle', async () => {
    const database = openTestDatabase(':memory:', { vec: true });
    openDatabases.push(database);
    markVecCapable(database);
    runProjectMigrations(database);
    const store = new RetrievalStore(database);
    store.ensureVecTable(4);
    // A vector with no chunk in the first corpus (conversation), so its batch ends on a turn.
    database.prepare('INSERT INTO memory_vec_conversation (rowid, embedding) VALUES (?, ?)')
      .run(BigInt(900), Buffer.from(new Float32Array([1, 2, 3, 4]).buffer));

    let open = true;
    let turns = 0;
    await expect(store.reconcileVecOrphans(async () => {
      turns += 1;
      open = false;
      database.close();
    }, () => open)).resolves.toBeUndefined();

    // Only the first corpus's batch ran: the other two corpora were never read.
    expect(turns).toBe(1);
  });
});
