/** Module-scoped HMR detection flag.
 *  False from a cold start, true once a hot update has re-evaluated THIS module.
 *  It imports nothing, so an update to any other module leaves it false, and an
 *  overlay the user opens keeps its entrance.
 *  Used to skip destructive re-initialization (shimmer overlays, scroll
 *  resets) when Vite hot-replaces a module during development. */

// @ts-expect-error -- Vite handles import.meta.hot; tsc's "module": "commonjs" doesn't support it
const isHmrReload: boolean = import.meta.hot?.data?.isHmrReload ?? false;

// @ts-expect-error -- Vite handles import.meta.hot
if (import.meta.hot) {
  // Written here and not in a dispose, which Vite calls only for a module that accepts the update.
  // @ts-expect-error -- Vite handles import.meta.hot
  import.meta.hot.data.isHmrReload = true;
}

export function getIsHmrReload(): boolean {
  return isHmrReload;
}
