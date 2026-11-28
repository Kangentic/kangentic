/**
 * Pins that `localEmbedStoreAccess.nextBatch` asks for the project's handle
 * again after the vec-table sync await (Sentry DESKTOP-61). A project closed
 * for deletion meanwhile makes `getDb` throw its closed error, and the read
 * must surface that, not `TypeError: The database connection is not open` from
 * a store built on the shut handle.
 *
 * Red-green: in `src/main/retrieval/embedder/embed-store-access.ts`, change the
 * last line of `nextBatch` to reuse `store` instead of `storeFor(getDb(projectId))`
 * and the read rejects with the TypeError.
 *
 * Tier: Unit.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { localEmbedStoreAccess, type EmbedStore } from '../../src/main/retrieval/embedder/embed-store-access';
import { markVecCapable } from '../../src/main/retrieval/vec-support';
import { openTestDatabase } from './helpers/test-database';

const openDatabases: Database.Database[] = [];

afterEach(() => {
  for (const database of openDatabases.splice(0)) database.close();
});

describe('localEmbedStoreAccess.nextBatch when the project closes during the vec sync', () => {
  it('rejects with the closed error getDb throws, not the shut handle\'s TypeError', async () => {
    const database = openTestDatabase(':memory:');
    openDatabases.push(database);
    markVecCapable(database);

    const model = { dimensions: 4, modelTag: 'model@4' };
    let getDbCalls = 0;
    const getDb = (): Database.Database => {
      getDbCalls += 1;
      if (getDbCalls > 1) throw new Error('Project p was closed for deletion');
      return database;
    };
    // Already at the model's width, so the sync only ensures the table: the
    // close lands there, in between the two getDb calls.
    const createStore = (db: Database.Database): EmbedStore => ({
      getMeta: () => String(model.dimensions),
      setMeta: () => undefined,
      resetVec: async () => undefined,
      ensureVecTable: () => {
        db.close();
      },
      vecHoldsModel: () => true,
      hasVec: true,
      chunksNeedingEmbedding: () => {
        db.prepare('SELECT 1').get();
        return [];
      },
      writeEmbeddings: () => undefined,
    });

    const access = localEmbedStoreAccess(getDb, createStore);

    await expect(access.nextBatch('p', model, 10)).rejects.toThrow('Project p was closed for deletion');
    expect(getDbCalls).toBe(2);
  });
});
