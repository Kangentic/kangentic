/** HMR generation counter.
 *
 *  Bumped from App.tsx's `vite:afterUpdate` handler after every Vite Fast
 *  Refresh cycle. Components that own stateful third-party integrations
 *  (currently every `<DndContext>`) read this counter via
 *  `useHmrGeneration()` and pass it as `key`. The new key value forces React
 *  to unmount and remount the entire subtree, which purges any per-droppable
 *  subscriptions or rect caches that dnd-kit kept alive across the Fast
 *  Refresh. End result: dev-mode behavior matches a fresh production boot.
 *
 *  In production `import.meta.hot` is undefined, the counter stays at 0
 *  forever, `bumpHmrGeneration` is a no-op, and the `key={0}` constants on
 *  consumers are inert.
 */

import { useSyncExternalStore } from 'react';
import { sharedModuleState } from '../stores/hmr-store-pin';

// One object for every evaluation (Pattern A). App.tsx bumps the newest copy of
// this module, while a mounted consumer may still listen through an older one, and
// a bump that did not reach it would leave its <DndContext> on stale subscriptions.
// `bumpHmrGeneration()` in App.tsx's vite:afterUpdate handler is the only
// increment: a second one here would remount every DndContext twice per cycle.
// @ts-expect-error -- Vite handles import.meta.hot; tsc's "module": "commonjs" doesn't support it
const hotData: Record<string, unknown> | undefined = import.meta.hot?.data;
const hmrGenerationState = sharedModuleState(hotData, 'hmrGeneration', () => ({
  generation: 0,
  listeners: new Set<() => void>(),
}));

export function bumpHmrGeneration(): void {
  hmrGenerationState.generation += 1;
  for (const listener of hmrGenerationState.listeners) listener();
}

function subscribe(listener: () => void): () => void {
  hmrGenerationState.listeners.add(listener);
  return () => hmrGenerationState.listeners.delete(listener);
}

function getSnapshot(): number {
  return hmrGenerationState.generation;
}

export function useHmrGeneration(): number {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
