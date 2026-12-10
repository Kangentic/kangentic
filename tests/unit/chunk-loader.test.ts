/**
 * The chunk loader stands in for React.lazy in front of the code-split bodies
 * (usage dashboard, Agent Monitor, Knowledge Graph, Workflows canvas, the
 * detached Changes panel). What a user loses if it breaks: a body that is
 * already loaded would wait behind a fallback again, a warm step and the
 * render would each import the chunk, or a failed load would be swallowed and
 * leave a skeleton up for good.
 */
import { describe, it, expect, vi } from 'vitest';
import { createChunkLoader } from '../../src/renderer/utils/chunk-loader';

function flushPromises(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('createChunkLoader', () => {
  it('has nothing to peek at until the chunk has loaded, then hands the same value to every reader', async () => {
    const body = () => null;
    const importChunk = vi.fn(() => Promise.resolve(body));
    const loader = createChunkLoader(importChunk);

    expect(loader.peek()).toBeNull();
    expect(importChunk).not.toHaveBeenCalled();

    await expect(loader.load()).resolves.toBe(body);
    expect(loader.peek()).toBe(body);
  });

  it('imports once however many times it is started and loaded', async () => {
    const importChunk = vi.fn(() => Promise.resolve('chunk'));
    const loader = createChunkLoader(importChunk);

    loader.start();
    loader.start();
    const first = loader.load();
    const second = loader.load();
    await Promise.all([first, second]);
    loader.start();
    await loader.load();

    expect(importChunk).toHaveBeenCalledTimes(1);
  });

  it('start() leaves no unhandled rejection, and load() still rejects for the component that renders the chunk', async () => {
    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown): void => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);
    try {
      const failure = new Error('chunk fetch failed (test fixture)');
      const importChunk = vi.fn(() => Promise.reject(failure));
      const loader = createChunkLoader(importChunk);

      loader.start();
      await flushPromises();
      expect(unhandledRejections).toHaveLength(0);

      await expect(loader.load()).rejects.toBe(failure);
      expect(loader.peek()).toBeNull();
      // A failed import is not tried again: the module map keeps the failure
      // until the page reloads, which is the recovery the error boundary offers.
      expect(importChunk).toHaveBeenCalledTimes(1);
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
    }
  });
});
