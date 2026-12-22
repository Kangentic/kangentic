/**
 * The installed Sentry SDK collects every `dataCollection` field we leave out,
 * and a field a new SDK adds is one we left out. Typecheck does not see it,
 * since every field is optional, and the specs that pin what `init` receives
 * compare the object with a copy of itself. So this asks the SDK what it
 * resolves the object to, and fails on anything it filled in for us.
 */
import { describe, expect, it } from 'vitest';
import { ServerRuntimeClient } from '@sentry/core/server';
import { SENTRY_DATA_COLLECTION } from '../../src/shared/error-reporting/sentry-data-collection';

describe('SENTRY_DATA_COLLECTION', () => {
  it('leaves no field the installed SDK collects by default, bar frameContextLines', () => {
    const client = new ServerRuntimeClient({
      dataCollection: SENTRY_DATA_COLLECTION,
      integrations: [],
      stackParser: () => [],
      transport: () => ({ send: async () => ({}), flush: async () => true }),
    });

    // frameContextLines keeps its default on purpose: it reads source lines
    // from the app's own bundle.
    const { frameContextLines, ...resolved } = client.getDataCollectionOptions();

    expect(frameContextLines).toBeDefined();
    expect(resolved).toEqual(SENTRY_DATA_COLLECTION);
  });
});
