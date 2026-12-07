/**
 * Whether this is a background-launched dev preview whose main window is still
 * minimized (#1302). Then a click an agent drives through the dev bridge must
 * not restore or focus a window, since that takes the foreground from whatever
 * the user is doing. `index.ts` installs the check behind `__KANGENTIC_DEV__`
 * for a launch with `BACKGROUND_LAUNCH_ARG`; a production build never installs
 * one, so every caller reads false there.
 */
let inBackgroundCheck: (() => boolean) | null = null;

export function installBackgroundPreviewCheck(check: () => boolean): void {
  inBackgroundCheck = check;
}

export function previewStaysInBackground(): boolean {
  return inBackgroundCheck?.() ?? false;
}
