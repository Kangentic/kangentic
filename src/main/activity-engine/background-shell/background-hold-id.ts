/**
 * The one background shell a session holds when its agent reports background
 * work as a single "everything is done" boolean rather than one id per command
 * (the `appendBackgroundHold` directive). It stands for all of that work at
 * once, so it is fixed and names no command, and it has the shape of a shell
 * id (`looksLikeShellId`) because the engine holds only a named shell on its own.
 */
export const BACKGROUND_HOLD_ID = 'background-work';
