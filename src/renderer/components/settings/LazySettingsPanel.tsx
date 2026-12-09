import { lazy, Suspense } from 'react';

/**
 * The Settings panel, loaded the first time it opens. Its chunk (every tab, the registry, the
 * icon picker) stays out of the board's startup heap, which a web demo board frame is held to
 * (tests/demo/heap-budget.spec.ts).
 *
 * The `lazy` object lives here, in a leaf module nobody edits, rather than in AppLayout: Fast
 * Refresh re-evaluates AppLayout on every edit to it, and a new `lazy` object there is a new
 * component type, which would unmount an open panel and drop its local state.
 */
const LoadedSettingsPanel = lazy(() =>
  import('./SettingsPanel').then(({ SettingsPanel }) => ({ default: SettingsPanel })),
);

export function SettingsPanel() {
  return (
    <Suspense fallback={null}>
      <LoadedSettingsPanel />
    </Suspense>
  );
}
