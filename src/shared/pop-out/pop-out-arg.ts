/**
 * The additionalArguments flag carrying the base64-encoded pop-out descriptor
 * JSON. Its own module because the sandboxed preload reads it: `pop-out.ts`
 * holds `msg` titles, and the runtime macro behind them hashes message ids
 * with `node:crypto`, which a sandboxed preload cannot load. Nothing the
 * preload imports may reach `@lingui` (`tests/unit/i18n-boundaries.test.ts`).
 */
export const POPOUT_ARG_PREFIX = '--kangentic-popout=';

/**
 * The additionalArguments flag of a WARM pop-out window: one built hidden, ahead
 * of the open it will serve, so it carries a kind and no descriptor yet. The
 * value is the kind. The window learns its descriptor when main adopts it for a
 * real open (`popOut:adopt`).
 */
export const POPOUT_WARM_ARG_PREFIX = '--kangentic-popout-warm=';
