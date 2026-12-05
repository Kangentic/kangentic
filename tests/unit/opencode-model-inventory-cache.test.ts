import { describe, expect, it, vi } from 'vitest';
import { OpenCodeModelInventoryCache } from '../../src/main/agent/adapters/opencode/model-inventory-cache';
import type { OpenCodeModelInventory } from '../../src/main/agent/adapters/opencode/capability-discovery';

const CLI = '/usr/local/bin/opencode';

function inventoryOf(...models: string[]): OpenCodeModelInventory {
  const displayNames: Record<string, string> = {};
  for (const model of models) displayNames[model] = `Name of ${model}`;
  return { models, displayNames };
}

/** A reader whose result the test settles by hand, and that counts its calls. */
function controllableReader(): {
  reader: ReturnType<typeof vi.fn<() => Promise<OpenCodeModelInventory | null>>>;
  settle: (value: OpenCodeModelInventory | null) => void;
} {
  let settle: (value: OpenCodeModelInventory | null) => void = () => {};
  const reader = vi.fn<() => Promise<OpenCodeModelInventory | null>>(
    () => new Promise((resolve) => { settle = resolve; }),
  );
  return { reader, settle: (value) => settle(value) };
}

/** Lets the promise chains the cache hangs off a read run to completion. */
async function flush(): Promise<void> {
  for (let turn = 0; turn < 5; turn++) await Promise.resolve();
}

describe('OpenCodeModelInventoryCache', () => {
  it('answers null to an unforced first ask, starts the read, and tells the listener once a different list lands', async () => {
    // Fails if an unforced ask awaits the read (it would not answer null),
    // or if the listener is not told when the landed list differs.
    const cache = new OpenCodeModelInventoryCache();
    const listener = vi.fn();
    cache.onChanged(listener);
    const { reader, settle } = controllableReader();

    expect(await cache.inventoryFor(CLI, false, reader)).toBeNull();
    expect(reader).toHaveBeenCalledTimes(1);
    expect(listener).not.toHaveBeenCalled();

    settle(inventoryOf('a/one'));
    await flush();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(cache.inventoryOf(CLI)).toEqual(inventoryOf('a/one'));
  });

  it('does not tell the listener when the read lands the list the answer already had', async () => {
    // Fails if the listener fires on every landed read instead of on a change.
    const cache = new OpenCodeModelInventoryCache();
    const listener = vi.fn();
    cache.onChanged(listener);
    await cache.inventoryFor(CLI, true, async () => inventoryOf('a/one'));
    cache.markStale();

    const answer = await cache.inventoryFor(CLI, false, async () => inventoryOf('a/one'));
    await flush();
    expect(answer).toEqual(inventoryOf('a/one'));
    expect(listener).not.toHaveBeenCalled();
  });

  it('a forced ask awaits the fresh read and returns it', async () => {
    // Fails if a forced ask answers with the kept list instead of the fresh one.
    const cache = new OpenCodeModelInventoryCache();
    await cache.inventoryFor(CLI, true, async () => inventoryOf('a/old'));
    const fresh = await cache.inventoryFor(CLI, true, async () => inventoryOf('a/new'));
    expect(fresh).toEqual(inventoryOf('a/new'));
    expect(cache.inventoryOf(CLI)).toEqual(inventoryOf('a/new'));
  });

  it('does not read again while a list is kept and fresh', async () => {
    // Fails if an unforced ask re-reads on every call (each read starts the CLI's provider layer).
    const cache = new OpenCodeModelInventoryCache();
    const reader = vi.fn(async () => inventoryOf('a/one'));
    await cache.inventoryFor(CLI, true, reader);
    await cache.inventoryFor(CLI, false, reader);
    expect(reader).toHaveBeenCalledTimes(1);
  });

  it('concurrent asks for one path share one read', async () => {
    // Fails if each ask starts its own read.
    const cache = new OpenCodeModelInventoryCache();
    const { reader, settle } = controllableReader();
    const first = cache.inventoryFor(CLI, true, reader);
    const second = cache.inventoryFor(CLI, true, reader);
    settle(inventoryOf('a/one'));
    expect(await first).toEqual(inventoryOf('a/one'));
    expect(await second).toEqual(inventoryOf('a/one'));
    expect(reader).toHaveBeenCalledTimes(1);
  });

  it('a failed read keeps the last list, including after markStale', async () => {
    // Fails if a null read empties the picker or replaces the kept list with null.
    const cache = new OpenCodeModelInventoryCache();
    await cache.inventoryFor(CLI, true, async () => inventoryOf('a/one'));

    expect(await cache.inventoryFor(CLI, true, async () => null)).toEqual(inventoryOf('a/one'));
    cache.markStale();
    expect(await cache.inventoryFor(CLI, true, async () => null)).toEqual(inventoryOf('a/one'));
    expect(cache.inventoryOf(CLI)).toEqual(inventoryOf('a/one'));
  });

  it('a read overtaken by markStale is not kept', async () => {
    // Fails if markStale does not drop the read in flight: the CLI at the path may be another one now.
    const cache = new OpenCodeModelInventoryCache();
    const { reader, settle } = controllableReader();
    const forced = cache.inventoryFor(CLI, true, reader);
    cache.markStale();
    settle(inventoryOf('a/overtaken'));
    await forced;
    expect(cache.inventoryOf(CLI)).toBeNull();
  });

  it('inventoryOf answers null for another CLI path', async () => {
    // Fails if the kept list is served for any path rather than the one it was read from.
    const cache = new OpenCodeModelInventoryCache();
    await cache.inventoryFor(CLI, true, async () => inventoryOf('a/one'));
    expect(cache.inventoryOf('/other/opencode')).toBeNull();
  });

  it('displayName reads the last list', async () => {
    // Fails if displayName reads a stale or missing source, or throws on an unknown id.
    const cache = new OpenCodeModelInventoryCache();
    expect(cache.displayName('a/one')).toBeNull();
    await cache.inventoryFor(CLI, true, async () => inventoryOf('a/one'));
    expect(cache.displayName('a/one')).toBe('Name of a/one');
    expect(cache.displayName('a/missing')).toBeNull();
  });
});
