/**
 * The Electron argument that opens a dev preview minimized and never activated,
 * so a preview an agent launched cannot take the user's foreground (#1302).
 *
 * `scripts/worktree-preview.js` passes `--background` to `scripts/dev.js`, which
 * adds this to Electron's first launch only. Main reads it in `createWindow`'s
 * `ready-to-show`, behind `__KANGENTIC_DEV__`, so a production build never acts
 * on it.
 *
 * The literal is DUPLICATED BY HAND in `scripts/dev.js`, which is CommonJS and
 * cannot import a `.ts` module. `tests/unit/background-launch-parity.test.ts`
 * pins the two together.
 */
export const BACKGROUND_LAUNCH_ARG = '--kangentic-background-launch';

/**
 * The line a dev restart request carries when the window is minimized as the
 * app asks for the restart. dev.js then relaunches Electron with
 * `BACKGROUND_LAUNCH_ARG` again, so a restart an agent triggered on a preview
 * nobody is looking at stays out of the foreground too. A window the user has
 * restored comes back shown. Duplicated in `scripts/dev.js` and pinned the same
 * way as the argument above.
 */
export const DEV_RESTART_BACKGROUND_LINE = 'background';
