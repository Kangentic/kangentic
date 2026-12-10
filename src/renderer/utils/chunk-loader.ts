import { useEffect, useState } from 'react';

/**
 * One code-split chunk's load, shared by everything that wants it: a warm step
 * that starts it early, and the component that renders what it holds.
 */
export interface ChunkLoader<Loaded> {
  /** Starts the load without waiting on it. Safe to call any number of times. */
  start(): void;
  /** Starts the load, once, and resolves with what the chunk holds. */
  load(): Promise<Loaded>;
  /** What the chunk holds once it has loaded, for a first render that needs no wait. */
  peek(): Loaded | null;
}

/**
 * Wraps a dynamic import so its result can be read synchronously once loaded.
 *
 * This stands in for `React.lazy`. A lazy component suspends on its first
 * render even when its chunk is already loaded, React commits the Suspense
 * fallback, and it then holds the content's own commit for up to 300 ms after
 * that fallback. A component that reads `peek()` renders the loaded chunk on
 * its first commit, and a state update from `load()` commits as soon as it
 * renders.
 *
 * The import runs once. A failed load stays failed, as the browser's module map
 * keeps it: a second import of the same URL fails the same way until the page
 * reloads, which is what `PanelErrorBoundary` offers for it.
 */
export function createChunkLoader<Loaded>(importChunk: () => Promise<Loaded>): ChunkLoader<Loaded> {
  let loaded: Loaded | null = null;
  let pending: Promise<Loaded> | null = null;

  const load = (): Promise<Loaded> => {
    pending ??= importChunk().then((result) => {
      loaded = result;
      return result;
    });
    return pending;
  };

  return {
    load,
    start: () => {
      load().catch(() => {
        // report-ok: the component that renders this chunk waits on the same promise in useLoadedChunk, which throws the failure into its error boundary, and the root's onCaughtError reports that one.
      });
    },
    peek: () => loaded,
  };
}

/** What `useLoadedChunk` holds: the chunk's content, or null while it loads. */
export interface LoadedChunk<Loaded> {
  loaded: Loaded | null;
}

/**
 * The chunk's content, or null while it loads. A failed load is thrown from
 * the render, as `React.lazy` would have thrown it, so the nearest error
 * boundary shows it.
 *
 * It returns the state object, for the caller to destructure
 * (`const { loaded: Body } = useLoadedChunk(loader)`). The content is usually
 * a component, and lint's `react-hooks/static-components` reads a call's bare
 * result used as a JSX tag as a component made during the render. This one is
 * held in state and keeps its identity for the life of the page.
 */
export function useLoadedChunk<Loaded>(loader: ChunkLoader<Loaded>): LoadedChunk<Loaded> {
  // Held in an object: a loaded chunk is usually a component, and React would
  // call a bare function handed to useState or its setter.
  const [chunk, setChunk] = useState<LoadedChunk<Loaded>>(() => ({ loaded: loader.peek() }));
  const [loadFailure, setLoadFailure] = useState<{ error: unknown } | null>(null);
  const isLoaded = chunk.loaded !== null;

  useEffect(() => {
    if (isLoaded) return undefined;
    let cancelled = false;
    loader.load().then(
      (result) => {
        if (!cancelled) setChunk({ loaded: result });
      },
      // report-ok: thrown again in the render below, where the caller's error
      // boundary takes it and the root's onCaughtError (index.tsx) reports it.
      (error: unknown) => {
        if (!cancelled) setLoadFailure({ error });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [isLoaded, loader]);

  if (loadFailure !== null) throw loadFailure.error;
  return chunk;
}
