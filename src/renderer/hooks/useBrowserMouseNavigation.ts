import { useEffect } from 'react';
import { mouseComboToButton } from '../../shared/keybindings/keybindings';
import { isRebindCaptureActive } from '../utils/rebind-state';
import { resolveBrowserNavigationTarget, resolveBrowserNavigationTargetForGuest } from '../utils/browser-navigation-registry';
import { navigateFromMouse } from '../utils/page-back-registry';
import { usePushToTalkMouseButtons, type NavigationMouseButton } from '../utils/push-to-talk-buttons';

/** `PointerEvent.button` for each navigation button, read from the keybindings
 *  registry so this and a `Mouse:Back` / `Mouse:Forward` binding never disagree
 *  about which physical button they mean. */
const BUTTON_BY_POINTER: ReadonlyMap<number, NavigationMouseButton> = new Map(
  (['back', 'forward'] as const).flatMap((button): [number, NavigationMouseButton][] => {
    const pointerButton = mouseComboToButton(button === 'back' ? 'Mouse:Back' : 'Mouse:Forward');
    return pointerButton === null ? [] : [[pointerButton, button]];
  }),
);

/**
 * Mouse back and forward navigate the Browser pane, the same as its toolbar
 * arrows, in whichever window the pane is in and whether dictation is on or off.
 * With no pane to take it, back takes the page's own step
 * (`page-back-registry.ts`): an open workflow goes back where it came from.
 *
 * Mounted once per window through `WindowDictation`: in `AppLayout` and in every
 * pop-out root. A button push-to-talk holds in this window is left to
 * `useDictation`, which tells a tap (navigate) from a hold (dictate); every
 * other press is handled here. See `utils/push-to-talk-buttons.ts` for why the
 * two must read one answer.
 *
 * Two paths, because a guest consumes the mouse. A press over the host's own UI
 * (the pane's toolbar, its note bar) is a DOM `pointerdown` on this window. A
 * press inside the page never reaches the host DOM at all, so main forwards it
 * as `browser:guestMouseButton` to the window that hosts the guest, and that
 * press navigates on its release, as a browser does.
 */
export function useBrowserMouseNavigation(): void {
  const pushToTalkButtons = usePushToTalkMouseButtons();

  useEffect(() => {
    const onPointerDown = (event: PointerEvent): void => {
      // A rebind capture owns every input while it is open. A capture-phase
      // `window` listener would otherwise consume the press before the Hotkeys
      // capture widget (on `document`) could record it.
      if (isRebindCaptureActive()) return;
      const button = BUTTON_BY_POINTER.get(event.button);
      if (!button || pushToTalkButtons.has(button)) return;
      if (!navigateFromMouse(resolveBrowserNavigationTarget(), button)) return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    return () => window.removeEventListener('pointerdown', onPointerDown, true);
  }, [pushToTalkButtons]);

  useEffect(() => {
    const subscribe = window.electronAPI?.browser?.onGuestMouseButton;
    if (!subscribe) return;
    return subscribe((event) => {
      if (event.phase !== 'up' || pushToTalkButtons.has(event.button)) return;
      navigateFromMouse(resolveBrowserNavigationTargetForGuest(event.webContentsId), event.button);
    });
  }, [pushToTalkButtons]);
}
