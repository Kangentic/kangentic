/**
 * Mark mode's hover question (#1370): one ask runs at a time, and once it ends only the newest
 * waiting ask runs, so the outline ends where the pointer stopped.
 */
import { describe, expect, it } from 'vitest';
import { createLatestOnlyRunner } from '../../src/renderer/components/browser/latest-only-runner';

function controlledRun() {
  const seen: string[] = [];
  const settle: Array<{ resolve: () => void; reject: () => void }> = [];
  const run = (value: string) => {
    seen.push(value);
    return new Promise<void>((resolve, reject) => { settle.push({ resolve, reject }); });
  };
  return { seen, settle, run };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('createLatestOnlyRunner', () => {
  it('runs the first ask at once and drops the asks in between, running only the newest after', async () => {
    const { seen, settle, run } = controlledRun();
    const ask = createLatestOnlyRunner(run);
    ask('a');
    ask('b');
    ask('c');
    ask('d');
    expect(seen).toEqual(['a']);
    settle[0].resolve();
    await flush();
    expect(seen).toEqual(['a', 'd']);
    settle[1].resolve();
    await flush();
    expect(seen).toEqual(['a', 'd']);
  });

  it('runs a later ask once idle, and keeps going after a run that rejects', async () => {
    const { seen, settle, run } = controlledRun();
    const ask = createLatestOnlyRunner(run);
    ask('a');
    ask('b');
    settle[0].reject();
    await flush();
    expect(seen).toEqual(['a', 'b']);
    settle[1].resolve();
    await flush();
    ask('c');
    expect(seen).toEqual(['a', 'b', 'c']);
  });
});
