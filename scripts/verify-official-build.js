#!/usr/bin/env node
/**
 * Fails a release leg whose packaged app is not marked as an official build.
 *
 *   node scripts/verify-official-build.js --packaged <matrix.platform> [--out <dir>]
 *
 * An official build sends usage events and error reports by default, and any other build sends
 * neither (src/main/analytics/build-origin.ts). A release that lost KANGENTIC_OFFICIAL_BUILD would
 * ship an app that goes quiet on every install, with every job green. So this reads the marker out
 * of the packaged bundle instead of trusting the variable (.claude/rules/release-gates-fail-loudly.md).
 */

'use strict';

const path = require('node:path');
const { readBuildOrigin } = require('../build/verify-build-origin');
const { packagedResourceFolders } = require('./verify-host-manifest');

/**
 * @param {string} platform A release matrix platform.
 * @param {string} outDirectory electron-builder's output folder.
 * @returns {{ checked: string[], problems: string[] }} An app passes only when it is in `checked`.
 */
function checkOfficialBuild(platform, outDirectory) {
  const checked = [];
  const problems = [];
  const folders = packagedResourceFolders(platform, outDirectory);
  if (folders.length === 0) {
    problems.push(`No packaged resources folder found for the ${platform} leg, so its build origin cannot be checked.`);
  }
  for (const folder of folders) {
    const asarPath = path.join(folder, 'app.asar');
    try {
      const origin = readBuildOrigin(asarPath);
      if (origin === 'official') {
        checked.push(asarPath);
      } else {
        problems.push(
          `${asarPath} is marked ${origin}, so the release would send no usage events and no error reports. `
          + "The build step must set KANGENTIC_OFFICIAL_BUILD: '1' and run in Kangentic/kangentic.",
        );
      }
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error));
    }
  }
  return { checked, problems };
}

function argumentValue(argv, name) {
  const index = argv.indexOf(name);
  return index === -1 ? null : (argv[index + 1] ?? null);
}

function main(argv) {
  const platform = argumentValue(argv, '--packaged');
  const { checked, problems } = platform
    ? checkOfficialBuild(platform, argumentValue(argv, '--out') ?? 'out')
    : { checked: [], problems: ['Usage: verify-official-build.js --packaged <platform> [--out <dir>]'] };
  for (const asarPath of checked) process.stdout.write(`${asarPath} is marked as an official build.\n`);
  for (const problem of problems) process.stderr.write(`::error::${problem}\n`);
  if (problems.length > 0) process.exit(1);
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { checkOfficialBuild };
