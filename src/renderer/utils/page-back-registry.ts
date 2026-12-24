import { sharedModuleState } from '../stores/hmr-store-pin';
import type { BrowserNavigationTarget } from './browser-navigation-registry';
import type { NavigationMouseButton } from './push-to-talk-buttons';

/**
 * The page's own back step, for the mouse back button.
 *
 * A Browser pane under the pointer goes back in its page's history first, as
 * it always has (`browser-navigation-registry.ts`). With no pane to take it, a
 * page that has somewhere to go back to registers it here: an open workflow
 * goes back where it was opened from, or up to its list. Both gesture owners
 * ask the same function, `navigateFromMouse`, so a tap does the same whether
 * push-to-talk holds the button (`useDictation`) or not
 * (`useBrowserMouseNavigation`).
 *
 * Forward stays a pane's alone: no page here has a forward step.
 */

export interface PageBackTarget {
  /** Take the step. False when the page refuses it now (a dialog is open over it). */
  goBack: () => boolean;
}

// Shared across HMR (Pattern A). An open page registers in an effect React does not
// re-run on a Fast Refresh, so a set of its own would leave the back button dead there.
// A page that closes still removes its entry, whichever copy it came from.
// @ts-expect-error -- Vite handles import.meta.hot; tsc's "module": "commonjs" doesn't support it
const hotData: Record<string, unknown> | undefined = import.meta.hot?.data;
const { pages } = sharedModuleState(hotData, 'pageBack', () => ({
  pages: new Set<PageBackTarget>(),
}));

/** Register a page's back step. Returns its unregister. */
export function registerPageBack(target: PageBackTarget): () => void {
  pages.add(target);
  return () => { pages.delete(target); };
}

/** The page whose back step a gesture takes: the one registered last. */
export function resolvePageBack(): PageBackTarget | null {
  let last: PageBackTarget | null = null;
  for (const page of pages) last = page;
  return last;
}

/**
 * One mouse back or forward step: the pane under the pointer when it has a page
 * to go to, otherwise (back only) the page's own step. Reports whether anything
 * moved.
 */
export function navigateFromMouse(pane: BrowserNavigationTarget | null, button: NavigationMouseButton): boolean {
  if (button === 'forward') {
    if (!pane?.canGoForward()) return false;
    pane.goForward();
    return true;
  }
  if (pane?.canGoBack()) {
    pane.goBack();
    return true;
  }
  return resolvePageBack()?.goBack() ?? false;
}
