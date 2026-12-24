/**
 * Registries a mounted component fills from an effect, across a hot update.
 *
 * React does not re-run an effect whose deps kept their identity on a Fast Refresh
 * (under StrictMode, react/react#29915), so what a component registered stays with
 * the copy of the module it was mounted with. The code that reads the registry gets
 * the newest copy. Each case registers through the first copy and reads through the
 * second, and names what the user loses in a dev window when the two disagree.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { evaluateTwice } from './helpers/hot-module';

vi.mock('../../src/renderer/stores/session-store', () => ({
  useSessionStore: { getState: () => ({ batchUpdateUsage: () => {}, batchAddEvents: () => {} }) },
}));

type Coalescer = typeof import('../../src/renderer/lib/session-update-coalescer');
type LayerMounts = typeof import('../../src/renderer/window-manager/store/layer-mount-registry');
type WindowClosers = typeof import('../../src/renderer/window-manager/store/window-close-registry');
type BrowserNavigation = typeof import('../../src/renderer/utils/browser-navigation-registry');
type FocusedTerminals = typeof import('../../src/renderer/utils/focused-terminals');
type PageBack = typeof import('../../src/renderer/utils/page-back-registry');
type TerminalAnchors = typeof import('../../src/renderer/utils/terminal-anchor-registry');

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('registries across a hot update with no dispose call', () => {
  it('a background reload waits for a board drag the other copy began', async () => {
    vi.useFakeTimers();
    const { first, second } = await evaluateTwice<Coalescer>('src/renderer/lib/session-update-coalescer.ts');
    const reload = vi.fn();

    second.beginBoardDrag();
    first.enqueueReload('board', reload);
    expect(reload).not.toHaveBeenCalled();

    second.endBoardDrag();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  async function evaluateCoalescerWithBlurWindow() {
    vi.useFakeTimers();
    const blurListeners = new Set<() => void>();
    vi.stubGlobal('window', {
      addEventListener: (_type: string, listener: () => void) => blurListeners.add(listener),
      removeEventListener: (_type: string, listener: () => void) => blurListeners.delete(listener),
    });
    const copies = await evaluateTwice<Coalescer>('src/renderer/lib/session-update-coalescer.ts');
    return { ...copies, blurListeners };
  }

  it('a board drag one copy began leaves no blur listener when the other ends it', async () => {
    const { first, second, blurListeners } = await evaluateCoalescerWithBlurWindow();
    first.beginBoardDrag();
    second.endBoardDrag();
    expect(blurListeners.size).toBe(0);
  });

  it('a board drag begun on both copies holds one blur listener', async () => {
    const { first, second, blurListeners } = await evaluateCoalescerWithBlurWindow();
    first.beginBoardDrag();
    second.beginBoardDrag();
    expect(blurListeners.size).toBe(1);
    second.endBoardDrag();
  });

  it('a mounted window layer still holds its terminals', async () => {
    const { first, second } = await evaluateTwice<LayerMounts>('src/renderer/window-manager/store/layer-mount-registry.ts');
    const manager = {} as Parameters<LayerMounts['markLayerMounted']>[0];
    const onChange = vi.fn();
    second.subscribeLayerMounts(onChange);

    const unmark = first.markLayerMounted(manager);
    expect(second.isLayerMounted(manager)).toBe(true);

    unmark();
    expect(second.isLayerMounted(manager)).toBe(false);
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it('a click outside still closes an open window', async () => {
    const { first, second } = await evaluateTwice<WindowClosers>('src/renderer/window-manager/store/window-close-registry.ts');
    const close = vi.fn();
    first.registerWindowCloser('window-1', close);
    second.requestWindowClose('window-1');
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('a mounted terminal still repaints when the user comes back to it', async () => {
    const { first, second } = await evaluateTwice<FocusedTerminals>('src/renderer/utils/focused-terminals.ts');
    const repaint = vi.fn();
    first.onTerminalRefocus('session-1', repaint);
    second.syncFocusedTerminals(new Set(['session-1']));
    expect(repaint).toHaveBeenCalledTimes(1);
    expect(first.isTerminalFocused('session-1')).toBe(true);
  });

  it('the mouse back button still finds an open Browser pane, and forgets a closed one', async () => {
    const { first, second } = await evaluateTwice<BrowserNavigation>('src/renderer/utils/browser-navigation-registry.ts');
    const pane = {
      isActive: () => true,
      webContentsId: () => 7,
      canGoBack: () => true,
      canGoForward: () => false,
      goBack: () => {},
      goForward: () => {},
    };
    const unregister = first.registerBrowserNavigationTarget(pane);
    expect(second.resolveBrowserNavigationTarget()).toBe(pane);
    unregister();
    expect(second.resolveBrowserNavigationTarget()).toBeNull();
  });

  it('the mouse back button still takes an open page back', async () => {
    const { first, second } = await evaluateTwice<PageBack>('src/renderer/utils/page-back-registry.ts');
    const goBack = vi.fn(() => true);
    first.registerPageBack({ goBack });
    expect(second.navigateFromMouse(null, 'back')).toBe(true);
    expect(goBack).toHaveBeenCalledTimes(1);
  });

  it('the dictation chip still finds a terminal built before the update', async () => {
    const { first, second } = await evaluateTwice<TerminalAnchors>('src/renderer/utils/terminal-anchor-registry.ts');
    const element = { isConnected: true, getBoundingClientRect: () => ({ width: 10, height: 10 }) } as HTMLElement;
    const release = first.registerTerminalAnchor('session-1', element);
    expect(second.resolveTerminalAnchorElement('session-1')).toBe(element);
    release();
    expect(second.resolveTerminalAnchorElement('session-1')).toBeNull();
  });
});
