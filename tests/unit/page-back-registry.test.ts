/**
 * One mouse back step (#1401): a Browser pane that can go back takes it first,
 * and only then the page's own back. If the order flips, a back tap over a
 * page in a pane leaves the Workflows page instead of going back in the page.
 */
import { describe, it, expect, vi } from 'vitest';
import { navigateFromMouse, registerPageBack, resolvePageBack } from '../../src/renderer/utils/page-back-registry';
import type { BrowserNavigationTarget } from '../../src/renderer/utils/browser-navigation-registry';

function pane(canGoBack: boolean, canGoForward = false): BrowserNavigationTarget & { goBack: ReturnType<typeof vi.fn>; goForward: ReturnType<typeof vi.fn> } {
  return {
    isActive: () => true,
    webContentsId: () => 1,
    canGoBack: () => canGoBack,
    canGoForward: () => canGoForward,
    goBack: vi.fn(),
    goForward: vi.fn(),
  };
}

describe('page back registry', () => {
  it('resolves the page registered last, and nothing once it unregisters', () => {
    const first = { goBack: () => true };
    const second = { goBack: () => true };
    const releaseFirst = registerPageBack(first);
    const releaseSecond = registerPageBack(second);
    expect(resolvePageBack()).toBe(second);
    releaseSecond();
    expect(resolvePageBack()).toBe(first);
    releaseFirst();
    expect(resolvePageBack()).toBeNull();
  });
});

describe('navigateFromMouse', () => {
  it('a pane that can go back takes the step, and the page does not', () => {
    const pageBack = vi.fn(() => true);
    const release = registerPageBack({ goBack: pageBack });
    const browserPane = pane(true);
    expect(navigateFromMouse(browserPane, 'back')).toBe(true);
    expect(browserPane.goBack).toHaveBeenCalledTimes(1);
    expect(pageBack).not.toHaveBeenCalled();
    release();
  });

  it('a pane at the start of its history leaves the step to the page', () => {
    const pageBack = vi.fn(() => true);
    const release = registerPageBack({ goBack: pageBack });
    const browserPane = pane(false);
    expect(navigateFromMouse(browserPane, 'back')).toBe(true);
    expect(browserPane.goBack).not.toHaveBeenCalled();
    expect(pageBack).toHaveBeenCalledTimes(1);
    release();
  });

  it('with no pane, the page takes it', () => {
    const pageBack = vi.fn(() => true);
    const release = registerPageBack({ goBack: pageBack });
    expect(navigateFromMouse(null, 'back')).toBe(true);
    expect(pageBack).toHaveBeenCalledTimes(1);
    release();
  });

  it('reports nothing moved when the page refuses or none is registered', () => {
    const release = registerPageBack({ goBack: () => false });
    expect(navigateFromMouse(null, 'back')).toBe(false);
    release();
    expect(navigateFromMouse(null, 'back')).toBe(false);
  });

  it('forward is a pane\'s alone', () => {
    const pageBack = vi.fn(() => true);
    const release = registerPageBack({ goBack: pageBack });
    expect(navigateFromMouse(null, 'forward')).toBe(false);
    const browserPane = pane(false, true);
    expect(navigateFromMouse(browserPane, 'forward')).toBe(true);
    expect(browserPane.goForward).toHaveBeenCalledTimes(1);
    expect(pageBack).not.toHaveBeenCalled();
    release();
  });
});
