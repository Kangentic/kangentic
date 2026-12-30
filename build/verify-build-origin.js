const fs = require('fs');
const path = require('path');
const { extractFile } = require('@electron/asar');

/**
 * Reads which kind of build a packaged app is, out of the app itself.
 *
 * Usage events and error reports are on by default only in a build our release workflow
 * made (src/main/analytics/build-origin.ts). A release that lost the variable would ship
 * an app that reports nothing, with every job green, so the packaged bundle is what gets
 * checked, not the variable.
 *
 * Two callers. build/afterPack.js runs this on every package and accepts either origin, so
 * package-smoke.yml proves that the marker can still be read, on a pull request its path
 * filter matches and nightly on main.
 * scripts/verify-official-build.js runs it on each release leg and requires `official`.
 *
 * See .claude/rules/release-gates-fail-loudly.md.
 */

const MAIN_BUNDLE = '.vite/build/index.js';

/** The two values of BUILD_ORIGIN_MARKER. Neither contains the other. */
const MARKERS = {
  official: 'kangentic-build-origin:official',
  unofficial: 'kangentic-build-origin:unofficial',
};

/** `extractFile` splits on `path.sep`, so a `/` path is not found on Windows. */
function readMainBundle(asarPath) {
  try {
    return extractFile(asarPath, MAIN_BUNDLE.split('/').join(path.sep)).toString('utf8');
  } catch (error) {
    throw new Error(`${asarPath} has no readable ${MAIN_BUNDLE}, so its build origin cannot be read.`, { cause: error });
  }
}

/**
 * @param {string} asarPath
 * @returns {'official' | 'unofficial'}
 */
function readBuildOrigin(asarPath) {
  if (!fs.existsSync(asarPath)) {
    throw new Error(`No app.asar at ${asarPath}, so the build origin cannot be read.`);
  }
  const bundle = readMainBundle(asarPath);
  const found = Object.keys(MARKERS).filter((origin) => bundle.includes(MARKERS[origin]));
  if (found.length === 0) {
    throw new Error(
      `${asarPath} carries no build origin marker. src/main/index.ts logs BUILD_ORIGIN_MARKER at startup, `
      + 'which is what keeps it in the bundle; check that it still does.',
    );
  }
  // Both are left in when the bundler was given no value, since it cannot pick one.
  if (found.length > 1) {
    throw new Error(
      `${asarPath} carries both build origin markers, so __KANGENTIC_OFFICIAL_BUILD__ was never defined. `
      + 'Check the `define` block in scripts/build.js.',
    );
  }
  return found[0];
}

module.exports = { readBuildOrigin };
