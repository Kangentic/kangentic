const fs = require('fs');
const path = require('path');
const { glibc: MINIMUM_GLIBC } = require('../src/shared/release/linux-minimum.json');

/**
 * What an installed Linux package can start from the user's home folder.
 *
 * Raise it when a release needs something only the package manager can put in
 * place: a new library in electron-builder.yml's `depends`, a changed install
 * script, or a change to the launch handoff that an older package cannot do. An
 * update with a higher revision than the installed package goes through the
 * package manager, with a password, on every Linux computer.
 * tests/unit/linux-base-revision.test.ts fails until that choice is made.
 */
const LINUX_BASE_REVISION = 1;

/** Read by src/main/linux-home-install/base-install.ts and the npx launcher. */
const LINUX_BASE_MANIFEST_NAME = 'linux-base.json';

/** Write the manifest into a packed app's resources folder. Linux only. */
function writeLinuxBaseManifest({ resourcesFolder, platform, version, log = console.log }) {
  if (platform !== 'linux') {
    log(`[afterPack] ${LINUX_BASE_MANIFEST_NAME}: not written on ${platform}, whose updates replace the app in place`);
    return;
  }
  if (!version) throw new Error(`[afterPack] ${LINUX_BASE_MANIFEST_NAME}: no app version to write`);
  // `glibc` lets a running app refuse a release its system is too old for (unpack-package.ts).
  const manifest = { version, revision: LINUX_BASE_REVISION, glibc: MINIMUM_GLIBC };
  fs.writeFileSync(path.join(resourcesFolder, LINUX_BASE_MANIFEST_NAME), `${JSON.stringify(manifest)}\n`);
  log(`[afterPack] ${LINUX_BASE_MANIFEST_NAME}: version ${version}, base revision ${LINUX_BASE_REVISION}, glibc ${MINIMUM_GLIBC} or later`);
}

module.exports = { LINUX_BASE_MANIFEST_NAME, LINUX_BASE_REVISION, writeLinuxBaseManifest };
