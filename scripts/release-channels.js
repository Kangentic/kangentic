#!/usr/bin/env node
/**
 * Release step: work out what a package manager channel should do for one tag,
 * and write the Homebrew cask.
 *
 * Two channels run this, each from its own job after publish-release. Both jobs
 * run with the release already live, so nothing here can hold a release back, and
 * a failure here turns the run red and leaves the release standing:
 *
 *   homebrew  Rewrites Casks/kangentic.rb in a checkout of Kangentic/homebrew-tap.
 *             The job commits and pushes it when this says to.
 *   winget    Reads what microsoft/winget-pkgs already has for the package. The
 *             job runs Komac when this says to, since Komac reads the installer
 *             and writes the manifest itself.
 *
 * The AUR has no job on purpose. See docs/releases/deployment.md, "Install channels".
 *
 * Every run prints which way it went, and every way but a bump exits 0. A re-run
 * of an old tag after a newer release is the shape that matters most: dnf took one
 * of those as a downgrade and stayed green (see release-gates-fail-loudly.md), so
 * a channel already past this tag is left alone rather than moved back.
 *
 * SHA-256 comes from the `digest` GitHub reports for each asset. The update feeds
 * carry sha512, and hashing the assets here would mean downloading both dmgs for
 * nothing else in the job to read.
 *
 * Usage:
 *   node scripts/release-channels.js homebrew <tag> --tap-dir <path> [--repo owner/name] [--dry-run]
 *   node scripts/release-channels.js winget <tag> [--repo owner/name] [--dry-run]
 */

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { expectedReleaseAssets, MAC_ARCHES } = require('./release-assets');

/** Hardware and asset names for each macOS arch, as the cask's `arch` stanza spells them. */
const CASK_ARCH_NAMES = { arm64: 'arm', x64: 'intel' };

const CASK_RELATIVE_PATH = path.join('Casks', 'kangentic.rb');
const WINGET_PACKAGE_ID = 'Kangentic.Kangentic';
const WINGET_REPOSITORY = 'microsoft/winget-pkgs';
const WINGET_MANIFEST_PATH = 'manifests/k/Kangentic/Kangentic';

const PLAIN_VERSION_PATTERN = /^\d+\.\d+\.\d+$/;
const SHA256_DIGEST_PATTERN = /^sha256:([0-9a-f]{64})$/;

function parseArgs(argv) {
  const positional = [];
  let repo = process.env.GITHUB_REPOSITORY || 'Kangentic/kangentic';
  let tapDirectory = null;
  let dryRun = false;
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--repo') {
      repo = argv[index + 1];
      index += 1;
    } else if (argv[index] === '--tap-dir') {
      tapDirectory = argv[index + 1];
      index += 1;
    } else if (argv[index] === '--dry-run') {
      dryRun = true;
    } else {
      positional.push(argv[index]);
    }
  }
  return { channel: positional[0], tag: positional[1], repo, tapDirectory, dryRun };
}

/**
 * Compare two plain X.Y.Z versions as numbers, so 0.100.0 sorts above 0.99.0.
 *
 * @param {string} left
 * @param {string} right
 * @returns {number} Negative when left is older, positive when newer, 0 when equal.
 */
function compareVersions(left, right) {
  const leftParts = left.split('.').map(Number);
  const rightParts = right.split('.').map(Number);
  for (let index = 0; index < leftParts.length; index += 1) {
    if (leftParts[index] !== rightParts[index]) return leftParts[index] - rightParts[index];
  }
  return 0;
}

/**
 * What a channel should do for a tag.
 *
 * @param {{ tag: string, currentVersion: string | null }} input `currentVersion` is
 *   the newest version the channel has, or null when it has none yet.
 * @returns {{ action: 'bump' | 'current' | 'older' | 'not-plain', version: string }}
 */
function decideChannelBump({ tag, currentVersion }) {
  const version = tag.replace(/^v/, '');
  if (!tag.startsWith('v') || !PLAIN_VERSION_PATTERN.test(version)) {
    return { action: 'not-plain', version };
  }
  if (currentVersion === null) return { action: 'bump', version };
  // A value we cannot compare must not read as "older" or "newer".
  if (!PLAIN_VERSION_PATTERN.test(currentVersion)) {
    throw new Error(`The channel reports version "${currentVersion}", which is not a plain X.Y.Z. Check the channel by hand.`);
  }
  const order = compareVersions(version, currentVersion);
  if (order === 0) return { action: 'current', version };
  return { action: order < 0 ? 'older' : 'bump', version };
}

/**
 * The line a job prints for a decision that does nothing. A step that can no-op
 * says which way it went, at normal log level.
 *
 * @param {string} channel
 * @param {{ action: string, version: string }} decision
 * @param {string | null} currentVersion
 * @returns {string}
 */
function describeNoOp(channel, decision, currentVersion) {
  if (decision.action === 'not-plain') {
    return `${channel}: ${decision.version} is not a plain X.Y.Z release, so this channel stays where it is.`;
  }
  if (decision.action === 'older') {
    return `${channel}: already at ${currentVersion}, newer than ${decision.version}. A re-run of an older tag does not move a channel back.`;
  }
  return `${channel}: already at ${decision.version} (idempotent re-run).`;
}

/**
 * The SHA-256 of each named asset on a release.
 *
 * @param {{ name: string, digest?: string | null }[]} assets As the release API returns them.
 * @param {string[]} names
 * @returns {Record<string, string>} Hex digest by asset name.
 */
function assetDigests(assets, names) {
  const digests = {};
  for (const name of names) {
    const asset = assets.find((candidate) => candidate.name === name);
    if (!asset) {
      throw new Error(`The release has no asset named ${name}. scripts/verify-release-assets.js should have refused this release.`);
    }
    const match = SHA256_DIGEST_PATTERN.exec(asset.digest ?? '');
    if (!match) {
      throw new Error(`The release API reports no SHA-256 for ${name} (digest: ${asset.digest ?? 'none'}). Refusing to publish a cask without one.`);
    }
    digests[name] = match[1];
  }
  return digests;
}

/**
 * @param {string} version
 * @returns {string[]} The dmgs the cask installs, in MAC_ARCHES order.
 */
function caskAssetNames(version) {
  const expected = expectedReleaseAssets(version);
  return MAC_ARCHES.map((arch) => {
    const name = expected.find((candidate) => candidate === `Kangentic-${version}-${arch}.dmg`);
    if (!name) throw new Error(`scripts/release-assets.js lists no dmg for ${arch}.`);
    return name;
  });
}

/**
 * The cask for one release.
 *
 * `auto_updates true` is what keeps it from fighting the in-app updater: `brew
 * upgrade` then leaves the app alone unless the installed copy is older. The
 * `arch` stanza's values are the arch names in our asset filenames.
 *
 * @param {{ version: string, repo: string, digests: Record<string, string> }} input
 * @returns {string}
 */
function renderCask({ version, repo, digests }) {
  const archLines = MAC_ARCHES.map((arch) => `${CASK_ARCH_NAMES[arch]}: "${arch}"`).join(', ');
  // Keys padded to one column, which is what `brew style` wants across lines.
  const keyWidth = Math.max(...MAC_ARCHES.map((arch) => CASK_ARCH_NAMES[arch].length)) + 1;
  const sha256Lines = MAC_ARCHES
    .map((arch) => `${`${CASK_ARCH_NAMES[arch]}:`.padEnd(keyWidth)} "${digests[`Kangentic-${version}-${arch}.dmg`]}"`)
    .join(',\n         ');
  return `cask "kangentic" do
  arch ${archLines}

  version "${version}"
  sha256 ${sha256Lines}

  url "https://github.com/${repo}/releases/download/v#{version}/Kangentic-#{version}-#{arch}.dmg"
  name "Kangentic"
  desc "Kanban board for running AI coding agents"
  homepage "https://www.kangentic.com/"

  auto_updates true
  depends_on macos: :ventura

  app "Kangentic.app"

  uninstall quit: "com.kangentic.app"

  zap trash: [
    "~/Library/Application Support/kangentic",
    "~/Library/Caches/com.kangentic.app",
    "~/Library/Caches/com.kangentic.app.ShipIt",
    "~/Library/Caches/kangentic-updater",
    "~/Library/Preferences/com.kangentic.app.plist",
    "~/Library/Saved Application State/com.kangentic.app.savedState",
  ]
end
`;
}

/**
 * The version a cask declares, or null when there is no cask yet.
 *
 * @param {string | null} caskText
 * @returns {string | null}
 */
function readCaskVersion(caskText) {
  if (caskText === null) return null;
  const match = caskText.match(/^\s*version "([^"]+)"\s*$/m);
  if (!match) throw new Error(`${CASK_RELATIVE_PATH} declares no version. Refusing to overwrite a cask this script cannot read.`);
  return match[1];
}

function fetchReleaseAssets({ tag, repo }, execFile) {
  const output = execFile('gh', ['api', `repos/${repo}/releases/tags/${tag}`, '--jq', '.assets'], { encoding: 'utf8' });
  return JSON.parse(output);
}

/** Pass a value to the job's later steps. A local run has no such file. */
function writeJobOutput(name, value) {
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
  }
}

/**
 * Decide the Homebrew bump and write the cask.
 *
 * At the current version the cask is compared rather than skipped: a same-version
 * cask whose text differs carries a hash or a stanza the release no longer agrees
 * with, and that must not read as "already current".
 *
 * @param {{ tag: string, repo: string, tapDirectory: string | null, dryRun: boolean }} options
 * @param {{ execFile?: typeof execFileSync }} [dependencies]
 * @returns {{ bump: boolean }}
 */
function runHomebrew({ tag, repo, tapDirectory, dryRun }, { execFile = execFileSync } = {}) {
  if (!tapDirectory) throw new Error('homebrew needs --tap-dir, a checkout of the tap.');
  const caskPath = path.join(tapDirectory, CASK_RELATIVE_PATH);
  const existingCask = fs.existsSync(caskPath) ? fs.readFileSync(caskPath, 'utf8') : null;
  const currentVersion = readCaskVersion(existingCask);
  const decision = decideChannelBump({ tag, currentVersion });
  if (decision.action === 'not-plain' || decision.action === 'older') {
    console.log(describeNoOp('homebrew', decision, currentVersion));
    return { bump: false };
  }

  const { version } = decision;
  const digests = assetDigests(fetchReleaseAssets({ tag, repo }, execFile), caskAssetNames(version));
  const cask = renderCask({ version, repo, digests });
  if (decision.action === 'current' && cask === existingCask) {
    console.log(describeNoOp('homebrew', decision, currentVersion));
    return { bump: false };
  }

  if (dryRun) {
    process.stdout.write(cask);
    console.log(`Dry run: homebrew would move ${currentVersion ?? '(no cask)'} to ${version}. Nothing written.`);
    return { bump: false };
  }
  fs.mkdirSync(path.dirname(caskPath), { recursive: true });
  fs.writeFileSync(caskPath, cask);
  console.log(
    decision.action === 'current'
      ? `homebrew: the cask at ${version} did not match the release, so it was rewritten.`
      : `homebrew: moved ${currentVersion ?? '(no cask)'} to ${version}.`,
  );
  return { bump: true };
}

/**
 * The versions winget-pkgs holds for the package.
 *
 * A 404 means the package is not there at all, which is the state before the one
 * hand-submitted first manifest merges. `komac update` cannot start from nothing,
 * so that gets its own message rather than reading as a bad token.
 *
 * @param {typeof execFileSync} execFile
 * @returns {string[]}
 */
function fetchWingetVersions(execFile) {
  let output;
  try {
    output = execFile(
      'gh',
      ['api', `repos/${WINGET_REPOSITORY}/contents/${WINGET_MANIFEST_PATH}`, '--jq', '.[].name'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
  } catch (error) {
    if (String(error.stderr ?? error.message).includes('HTTP 404')) {
      throw new Error(
        `${WINGET_PACKAGE_ID} is not in ${WINGET_REPOSITORY} yet, so first-time setup is incomplete. ` +
          'Submit the first version by hand (docs/releases/deployment.md, "Install channels"). The token is not the problem.',
      );
    }
    throw error;
  }
  return output.split('\n').map((line) => line.trim()).filter((line) => PLAIN_VERSION_PATTERN.test(line));
}

function fetchOpenWingetPull(version, execFile) {
  const output = execFile(
    'gh',
    [
      'pr', 'list',
      '--repo', WINGET_REPOSITORY,
      '--state', 'open',
      '--search', `${WINGET_PACKAGE_ID} version ${version} in:title`,
      '--json', 'url',
      '--jq', '.[0].url // ""',
    ],
    { encoding: 'utf8' },
  );
  return output.trim();
}

/**
 * Decide the winget bump, and name the installer for Komac to read.
 *
 * @param {{ tag: string, repo: string, dryRun: boolean }} options
 * @param {{ execFile?: typeof execFileSync }} [dependencies]
 * @returns {{ bump: boolean, installerUrl?: string, version?: string }}
 */
function runWinget({ tag, repo, dryRun }, { execFile = execFileSync } = {}) {
  const versions = fetchWingetVersions(execFile);
  const currentVersion = versions.reduce(
    (newest, candidate) => (newest === null || compareVersions(candidate, newest) > 0 ? candidate : newest),
    null,
  );
  const decision = decideChannelBump({ tag, currentVersion });
  if (decision.action !== 'bump') {
    console.log(describeNoOp('winget', decision, currentVersion));
    return { bump: false };
  }

  const { version } = decision;
  const openPull = fetchOpenWingetPull(version, execFile);
  if (openPull) {
    console.log(`winget: ${version} is already waiting for review at ${openPull} (idempotent re-run).`);
    return { bump: false };
  }

  const installer = expectedReleaseAssets(version).find((name) => name.endsWith('.exe'));
  if (!installer) throw new Error('scripts/release-assets.js lists no Windows installer.');
  // Komac hashes the installer itself. This only proves the asset is on the
  // release before the job spends a PR on a URL that would 404.
  assetDigests(fetchReleaseAssets({ tag, repo }, execFile), [installer]);
  const installerUrl = `https://github.com/${repo}/releases/download/${tag}/${installer}`;
  if (dryRun) {
    console.log(`Dry run: winget would move ${currentVersion ?? '(nothing)'} to ${version} from ${installerUrl}. Nothing submitted.`);
    return { bump: false, installerUrl, version };
  }
  console.log(`winget: moving ${currentVersion ?? '(nothing)'} to ${version} from ${installerUrl}.`);
  return { bump: true, installerUrl, version };
}

function describeError(error) {
  return error instanceof Error ? error.message : String(error);
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!options.tag || (options.channel !== 'homebrew' && options.channel !== 'winget')) {
    console.error('Usage: node scripts/release-channels.js <homebrew|winget> <tag> [--tap-dir path] [--repo owner/name] [--dry-run]');
    process.exit(1);
  }
  try {
    const result = options.channel === 'homebrew' ? runHomebrew(options) : runWinget(options);
    writeJobOutput('bump', result.bump);
    if (result.installerUrl) writeJobOutput('installer_url', result.installerUrl);
    if (result.version) writeJobOutput('version', result.version);
  } catch (error) {
    console.error(`::error::${describeError(error)}`);
    console.error(`The release stands. ${options.channel} did not move; re-run this job once the cause is fixed.`);
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  CASK_RELATIVE_PATH,
  parseArgs,
  compareVersions,
  decideChannelBump,
  assetDigests,
  caskAssetNames,
  renderCask,
  readCaskVersion,
  runHomebrew,
  runWinget,
};
