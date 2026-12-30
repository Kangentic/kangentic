/**
 * Whether our release workflow made this build, and what that decides. Usage
 * events and error reports are on by default only in a packaged official build
 * (GitHub #1401). A copy someone packages from source sends neither unless a
 * switch turns it on.
 *
 * This is the only file that reads `__KANGENTIC_OFFICIAL_BUILD__`, which
 * scripts/build.js sets. The `typeof` guard is for the probes, rigs and tests
 * that bundle main code with a `define` of their own: a missing constant means
 * not official there, instead of a ReferenceError at startup.
 *
 * It is a default, not a security control. Anyone can set both environment
 * variables that isOfficialBuild (scripts/build.js) reads on their own build.
 */
const officialBuild = typeof __KANGENTIC_OFFICIAL_BUILD__ !== 'undefined' && __KANGENTIC_OFFICIAL_BUILD__;

/**
 * The build's origin as text. build/verify-build-origin.js reads it back out of
 * the packaged bundle, so the release can fail on an app that is not marked
 * official. index.ts logs it at startup, which is also what keeps the minifier
 * from dropping it. That script spells out both strings too. Change them together.
 * The condition is repeated, not read from `officialBuild`, so esbuild folds it
 * and the bundle holds one string.
 */
export const BUILD_ORIGIN_MARKER =
  typeof __KANGENTIC_OFFICIAL_BUILD__ !== 'undefined' && __KANGENTIC_OFFICIAL_BUILD__
    ? 'kangentic-build-origin:official'
    : 'kangentic-build-origin:unofficial';

/**
 * What usage events and error reports both do when no switch is set. Also
 * picks the Sentry environment: `production` only where this is true.
 */
export function telemetryOnByDefault(isPackaged: boolean): boolean {
  return isPackaged && officialBuild;
}
