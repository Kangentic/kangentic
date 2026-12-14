import { useConfigStore } from '../../stores/config-store';

/**
 * Go somewhere from the app's chrome (a rail item, its shortcut, the status bar)
 * while Settings may be open over the content area.
 *
 * Settings dims only the content area, so the rail, title bar and status bar stay
 * bright and look live. A click on one of them is a deliberate move (task #1405,
 * decision 6A): Settings closes and the app goes where the control says. Nothing
 * typed is lost, since a settings field commits when the panel closes, and Settings
 * reopens on the tab the user left.
 *
 * `showing` is whether the destination is already on screen under Settings (the
 * Monitor opened, then Settings over it). Then closing Settings is the whole move:
 * calling `open` would toggle that page shut.
 *
 * A rail click and the shortcut its tip shows do the same thing. The page
 * shortcuts come through here. The Find and Command Terminal shortcuts live in
 * their own hooks (`useSearchPalette`, `useCommandBar`) and make the same
 * `leaveSettings` check there.
 */
export function openFromChrome(showing: boolean, open: () => void): void {
  if (useConfigStore.getState().leaveSettings() && showing) return;
  open();
}
