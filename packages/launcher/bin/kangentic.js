#!/usr/bin/env node

// Kangentic npx launcher
// Downloads, installs, and launches Kangentic from GitHub Releases.
// Zero dependencies -- pure Node.js built-ins only.

'use strict';

const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync, spawn } = require('child_process');

const VERSION = require('../package.json').version;
const REPO_OWNER = 'Kangentic';
const REPO_NAME = 'kangentic';
const MAX_REDIRECTS = 5;

// The oldest macOS the app starts on, as the Darwin major that os.release()
// reports (macOS 13 is Darwin 22). Electron 44 dropped macOS 12, and
// electron-builder.yml's mac.minimumSystemVersion says 13.0;
// tests/unit/launcher-macos-floor.test.ts keeps the two in step.
const MINIMUM_DARWIN_MAJOR = 22;

// The oldest glibc the app's Linux binaries run on. The deb and the rpm declare the
// same one; tests/unit/linux-minimum-system.test.ts keeps them in step.
const MINIMUM_GLIBC = '2.34';

// --- Platform detection ---

/**
 * Whether this Mac is too old for the app this launcher installs. Checked
 * before anything downloads: macOS refuses to open the app on an older system,
 * so the alternative is a download, an install, and a launch that silently
 * does nothing. A release string that does not parse is not refused, so an
 * unexpected format can never lock a supported Mac out.
 */
function isUnsupportedMacOS(platform, osRelease) {
  if (platform !== 'darwin') return false;
  const darwinMajor = Number.parseInt(String(osRelease).split('.')[0], 10);
  return Number.isFinite(darwinMajor) && darwinMajor < MINIMUM_DARWIN_MAJOR;
}

/** This system's glibc version, or null where it cannot be read, as on musl. */
function readGlibcVersion() {
  try {
    // The network part of a report looks up host names, which can block.
    process.report.excludeNetwork = true;
    return process.report.getReport().header.glibcVersionRuntime || null;
  } catch {
    return null;
  }
}

/**
 * Whether this Linux system is too old for the app. Checked before anything
 * downloads, as for macOS above. A version that does not parse is not refused,
 * so a system that would work is never locked out.
 */
function isUnsupportedGlibc(platform, glibcVersion) {
  if (platform !== 'linux') return false;
  const match = /^(\d+)\.(\d+)/.exec(String(glibcVersion));
  if (!match) return false;
  const [minimumMajor, minimumMinor] = MINIMUM_GLIBC.split('.').map(Number);
  const major = Number(match[1]);
  return major < minimumMajor || (major === minimumMajor && Number(match[2]) < minimumMinor);
}

// The Linux arches a release ships, under electron-builder's per-format names
// (amd64 / x86_64 for x64, arm64 / aarch64 for arm64), which is how the deb and
// rpm files are named. scripts/release-assets.js lists the same pairs, and
// tests/unit/release-asset-manifest.test.ts pins the two together.
const LINUX_PACKAGE_ARCHES = {
  x64: { deb: 'amd64', rpm: 'x86_64' },
  arm64: { deb: 'arm64', rpm: 'aarch64' },
};

// The macOS arches a release ships, one zip each.
const MAC_ARCHES = ['arm64', 'x64'];

/**
 * Whether this process is an x64 binary translated by Rosetta on Apple
 * silicon. An x64 Node reports process.arch 'x64' there, and installing the
 * Intel build would run the whole app under translation. The sysctl key is
 * 1 under Rosetta, 0 for a native process, and absent on Intel Macs, so any
 * failure reads as "not translated". Called by its absolute path, where macOS
 * always ships it, so a PATH without /usr/sbin cannot turn the probe off.
 */
function isTranslatedByRosetta() {
  try {
    const output = execFileSync('/usr/sbin/sysctl', ['-n', 'sysctl.proc_translated'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return String(output).trim() === '1';
  } catch {
    return false;
  }
}

function getPlatformInfo() {
  const platform = process.platform;
  const arch = process.arch;

  if (platform === 'win32') {
    // x64 only. Windows on ARM runs it under emulation.
    return { platform: 'win32', arch: 'x64', extension: 'exe' };
  }
  if (platform === 'darwin') {
    const macArch = arch === 'x64' && isTranslatedByRosetta() ? 'arm64' : arch;
    if (!MAC_ARCHES.includes(macArch)) return null;
    return { platform: 'darwin', arch: macArch, extension: 'zip' };
  }
  if (platform === 'linux') {
    if (!Object.prototype.hasOwnProperty.call(LINUX_PACKAGE_ARCHES, arch)) return null;
    return { platform: 'linux', arch };
  }

  return null;
}

// --- Install path detection ---

function getInstallPath(platformInfo) {
  if (platformInfo.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(localAppData, 'Programs', 'Kangentic', 'Kangentic.exe');
  }
  if (platformInfo.platform === 'darwin') {
    const userApps = path.join(os.homedir(), 'Applications', 'Kangentic.app');
    const systemApps = '/Applications/Kangentic.app';
    if (fs.existsSync(userApps)) return userApps;
    if (fs.existsSync(systemApps)) return systemApps;
    return userApps; // default install target
  }
  if (platformInfo.platform === 'linux') {
    return '/usr/bin/kangentic';
  }
  return null;
}

function isInstalled(platformInfo) {
  const installPath = getInstallPath(platformInfo);
  if (!fs.existsSync(installPath)) return false;

  try {
    const installedVersion = fs.readFileSync(getVersionMarkerPath(), 'utf-8').trim();
    return installedVersion === VERSION;
  } catch {
    // Marker missing or unreadable. Force reinstall (idempotent).
    return false;
  }
}

// --- Linux versions in the home folder ---
//
// From the release that added resources/linux-base.json, the installed package
// starts newer versions the app unpacked in the home folder, and updates need no
// package manager. The file names and fields below are a contract with
// src/main/linux-home-install/ (tests/unit/launcher-linux-home.test.ts).

/** Orders "1.2.3" and "1.2.3-beta.1" the way releases do. A prerelease comes before its release. */
function compareVersions(left, right) {
  const parse = (version) => {
    const [numbers, prerelease] = String(version).split(/-(.*)/s);
    return { numbers: numbers.split('.').map((part) => Number.parseInt(part, 10) || 0), prerelease: prerelease || '' };
  };
  const leftParts = parse(left);
  const rightParts = parse(right);
  for (let index = 0; index < 3; index++) {
    const difference = (leftParts.numbers[index] || 0) - (rightParts.numbers[index] || 0);
    if (difference !== 0) return Math.sign(difference);
  }
  if (leftParts.prerelease === rightParts.prerelease) return 0;
  if (!leftParts.prerelease) return 1;
  if (!rightParts.prerelease) return -1;
  return leftParts.prerelease.localeCompare(rightParts.prerelease, 'en', { numeric: true });
}

function getHomeVersionsRoot() {
  const dataHome = process.env.XDG_DATA_HOME;
  const base = dataHome && path.isAbsolute(dataHome) ? dataHome : path.join(os.homedir(), '.local', 'share');
  return path.join(base, 'kangentic', 'versions');
}

/** The package installed at `installPath`, or null for one that cannot start home folder versions. */
function readLinuxBase(installPath) {
  try {
    const executable = fs.realpathSync(installPath);
    const manifest = JSON.parse(fs.readFileSync(path.join(path.dirname(executable), 'resources', 'linux-base.json'), 'utf-8'));
    if (typeof manifest.version !== 'string') return null;
    return { executable, version: manifest.version, modifiedMs: fs.statSync(executable).mtimeMs };
  } catch {
    // Not installed, or a release from before home folder updates.
    return null;
  }
}

/** This many starts without a window, and the app stops trying a version (UNCONFIRMED_START_LIMIT). */
const UNCONFIRMED_START_LIMIT = 3;

/** True when the app gave up on starting this version from the home folder. */
function cannotRunFromHome(state) {
  return Boolean(state.failed || state.needsPackage || (state.unconfirmedStarts || 0) >= UNCONFIRMED_START_LIMIT);
}

/**
 * The app's own record of its home folder versions, or an empty one when its next
 * start forgets them: a rollback note is waiting, or the package was replaced since.
 */
function readLinuxRecord(root, base) {
  if (fs.existsSync(path.join(root, DISCARD_NOTE_NAME))) return {};
  try {
    const record = JSON.parse(fs.readFileSync(path.join(root, 'state.json'), 'utf-8')) || {};
    const saved = record.base || {};
    const isSameBase = saved.executable === base.executable && saved.version === base.version && saved.modifiedMs === base.modifiedMs;
    return isSameBase ? record : {};
  } catch {
    // No update has been unpacked here yet.
    return {};
  }
}

/**
 * `newestVersion`: the newest this computer can start, the package's or one in
 * the home folder. `isStuck`: the app met a newer one it cannot start from there,
 * so only the package manager gets this computer further.
 */
function readLinuxVersions(base) {
  const root = getHomeVersionsRoot();
  const record = readLinuxRecord(root, base);
  const known = Object.entries(record.versions || {}).filter(([, state]) => state);
  // With Automatic updates off, the app starts only what has run or what Restart to update chose.
  const mayStart = ([version, state]) => record.autoUpdate !== false || state.confirmed === true || record.selectedVersion === version;
  const newestVersion = known
    .filter((entry) => mayStart(entry) && !cannotRunFromHome(entry[1]) && fs.existsSync(path.join(root, entry[0])))
    .reduce((newest, [version]) => (compareVersions(version, newest) > 0 ? version : newest), base.version);
  const isStuck = known.some(([version, state]) => cannotRunFromHome(state) && compareVersions(version, newestVersion) > 0);
  return { newestVersion, isStuck };
}

/**
 * What this launcher does on a Linux computer whose package can start home
 * folder versions. `open`: it is there, or the app updates itself to it.
 * `drop-updates`: the package already is this older version, so only the newer
 * copies go. `install`: an older version the package manager has to put back, or
 * a newer one the app cannot install by itself here.
 *
 * The launcher that ran last on this computer opens whatever is there. npx keeps
 * it in its cache, and running it again must not undo the updates the app
 * installed since. `--force` does.
 */
function planLinuxLaunch({ launcherVersion, baseVersion, newestVersion, isStuck, lastLauncherVersion }) {
  if (isStuck && compareVersions(launcherVersion, newestVersion) > 0) return 'install';
  if (compareVersions(launcherVersion, newestVersion) >= 0) return 'open';
  if (lastLauncherVersion === launcherVersion) return 'open';
  return launcherVersion === baseVersion ? 'drop-updates' : 'install';
}

function readVersionMarker() {
  try {
    return fs.readFileSync(getVersionMarkerPath(), 'utf-8').trim();
  } catch {
    return null;
  }
}

/** The app drops its home folder versions when it finds this file (home-install-record.ts). */
const DISCARD_NOTE_NAME = 'discard';

/**
 * Ask the app to drop its home folder versions at its next start. Only the app
 * edits its own record. A note that cannot be left is said, and never read as a
 * failed installation: the package is in place by then.
 */
function leaveDiscardNote() {
  const root = getHomeVersionsRoot();
  if (!fs.existsSync(root)) return true;
  try {
    fs.writeFileSync(path.join(root, DISCARD_NOTE_NAME), '');
    return true;
  } catch (error) {
    console.warn(`Warning: Could not drop the newer versions in ${root}: ${error.message}`);
    console.warn('Kangentic may still open one of them. Delete that folder to go back.');
    return false;
  }
}

// --- Download URL construction ---

function getArtifactFilename(platformInfo) {
  const version = VERSION;

  if (platformInfo.platform === 'win32') {
    // NSIS produces "Kangentic-Setup-X.Y.Z.exe"
    return `Kangentic-Setup-${version}.exe`;
  }
  if (platformInfo.platform === 'darwin') {
    return `Kangentic-${version}-${platformInfo.arch}-mac.zip`;
  }
  if (platformInfo.platform === 'linux') {
    if (!Object.prototype.hasOwnProperty.call(LINUX_PACKAGE_ARCHES, platformInfo.arch)) return null;
    const packageArches = LINUX_PACKAGE_ARCHES[platformInfo.arch];
    if (commandExists('rpm') && !commandExists('apt')) {
      return `kangentic-${version}-1.${packageArches.rpm}.rpm`;
    }
    return `kangentic_${version}_${packageArches.deb}.deb`;
  }
  return null;
}

function getDownloadUrl(platformInfo) {
  const filename = getArtifactFilename(platformInfo);
  if (!filename) return null;
  return `https://github.com/${REPO_OWNER}/${REPO_NAME}/releases/download/v${VERSION}/${filename}`;
}

// --- HTTP download with redirect following ---

function download(url, destinationPath, redirectCount) {
  if (redirectCount === undefined) redirectCount = 0;

  return new Promise((resolve, reject) => {
    if (redirectCount > MAX_REDIRECTS) {
      reject(new Error('Too many redirects'));
      return;
    }

    const protocol = url.startsWith('https') ? https : http;
    const request = protocol.get(url, (response) => {
      // Follow redirects (GitHub -> S3)
      if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        download(response.headers.location, destinationPath, redirectCount + 1)
          .then(resolve)
          .catch(reject);
        return;
      }

      if (response.statusCode !== 200) {
        reject(new Error(`Download failed: HTTP ${response.statusCode}`));
        return;
      }

      const totalBytes = parseInt(response.headers['content-length'] || '0', 10);
      let downloadedBytes = 0;

      const fileStream = fs.createWriteStream(destinationPath);
      response.on('data', (chunk) => {
        downloadedBytes += chunk.length;
        if (totalBytes > 0) {
          const megabytesDownloaded = (downloadedBytes / 1024 / 1024).toFixed(1);
          const megabytesTotal = (totalBytes / 1024 / 1024).toFixed(1);
          const percent = Math.round((downloadedBytes / totalBytes) * 100);
          process.stdout.write(`\rDownloading... ${megabytesDownloaded}/${megabytesTotal} MB (${percent}%)`);
        } else {
          const megabytesDownloaded = (downloadedBytes / 1024 / 1024).toFixed(1);
          process.stdout.write(`\rDownloading... ${megabytesDownloaded} MB`);
        }
      });

      response.pipe(fileStream);

      fileStream.on('finish', () => {
        process.stdout.write('\n');
        fileStream.close();
        resolve();
      });

      fileStream.on('error', reject);
    });

    request.on('error', reject);
  });
}

// --- Platform-specific install ---

function installWindows(artifactPath) {
  console.log('Installing Kangentic (NSIS installer)...');
  execFileSync(artifactPath, ['/S'], { stdio: 'ignore' });
  console.log('Installation complete.');
}

function installMacOS(artifactPath) {
  const tempDir = path.dirname(artifactPath);
  const extractDir = path.join(tempDir, 'kangentic-extract');

  console.log('Extracting Kangentic.app...');
  fs.mkdirSync(extractDir, { recursive: true });
  execFileSync('unzip', ['-o', '-q', artifactPath, '-d', extractDir]);

  const appSource = path.join(extractDir, 'Kangentic.app');
  const appTarget = path.join(os.homedir(), 'Applications', 'Kangentic.app');

  // Ensure ~/Applications exists
  const userAppsDir = path.join(os.homedir(), 'Applications');
  fs.mkdirSync(userAppsDir, { recursive: true });

  // Remove old install if present
  if (fs.existsSync(appTarget)) {
    fs.rmSync(appTarget, { recursive: true, force: true });
  }

  console.log(`Installing to ${appTarget}...`);
  fs.renameSync(appSource, appTarget);

  // Clean up extract dir
  fs.rmSync(extractDir, { recursive: true, force: true });

  console.log('Installation complete.');
}

function commandExists(command) {
  try {
    execFileSync('which', [command], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/**
 * Best-effort check for an already-running Kangentic on Linux.
 *
 * Only ever used to SKIP a redundant launch, never to gate the install or the
 * advice printed after it. That asymmetry is deliberate: `pgrep -x` matches a
 * 15-character-truncated comm name and is a heuristic, so a false negative must
 * cost no more than one extra launch that focuses the existing window. Anything
 * that made the user-facing message conditional on this would degrade a false
 * negative straight back into silence.
 */
function isAppRunning(platformInfo) {
  if (platformInfo.platform !== 'linux') return false;
  if (!commandExists('pgrep')) return false;
  try {
    // Scoped to THIS user where possible: an unscoped match would see another
    // account's Kangentic on a shared machine and skip a launch the invoking
    // user needs. A false positive costs a silent no-op, which is worse than
    // the extra launch a false negative costs. `process.getuid` is POSIX-only,
    // so it is guarded rather than assumed even on this Linux-only path.
    const userScope = typeof process.getuid === 'function' ? ['-U', String(process.getuid())] : [];
    execFileSync('pgrep', ['-x', ...userScope, 'kangentic'], { stdio: 'ignore' });
    return true;
  } catch {
    // Exit 1 means no match; any other failure is equally "not confirmed".
    return false;
  }
}

/**
 * Whether to tell the user to quit and reopen the app after installing.
 *
 * True only for a Linux UPGRADE. Windows and macOS relaunch into the new
 * version from here, so there is nothing left to finish; and a first-time
 * install on any platform has no older copy still open to replace.
 *
 * Deliberately NOT gated on isAppRunning(): within Linux this must hold
 * whether or not the pgrep probe confirmed anything, so a false negative costs
 * one redundant launch rather than restoring the silence it exists to fix.
 */
function shouldAdviseReopen(platformInfo, wasInstalled) {
  return platformInfo.platform === 'linux' && wasInstalled;
}

function installLinux(artifactPath) {
  console.log('Installing Kangentic...');
  if (artifactPath.endsWith('.deb')) {
    if (commandExists('apt')) {
      console.log('Running: sudo apt install (you may be prompted for your password)');
      // An older version is a rollback the user asked for by name.
      execFileSync('sudo', ['apt', 'install', '-y', '--allow-downgrades', artifactPath], { stdio: 'inherit' });
    } else {
      console.log('Running: sudo dpkg -i (you may be prompted for your password)');
      execFileSync('sudo', ['dpkg', '-i', artifactPath], { stdio: 'inherit' });
    }
  } else if (artifactPath.endsWith('.rpm')) {
    if (commandExists('dnf')) {
      console.log('Running: sudo dnf install (you may be prompted for your password)');
      execFileSync('sudo', ['dnf', 'install', '-y', artifactPath], { stdio: 'inherit' });
    } else if (commandExists('zypper')) {
      // openSUSE ships zypper, not dnf. Without this branch it falls through to `rpm -i`,
      // which enforces Requires without resolving them - the exact install failure this
      // launcher path exists to avoid.
      console.log('Running: sudo zypper install (you may be prompted for your password)');
      execFileSync('sudo', ['zypper', '--non-interactive', 'install', '--oldpackage', artifactPath], { stdio: 'inherit' });
    } else {
      // -U, not -i: `rpm -i` fails with "package is already installed" on any
      // version-to-version upgrade, so on a distro with neither dnf nor zypper
      // a repeat `npx kangentic` could never actually update.
      //
      // --replacepkgs because the app now self-updates on Linux, so it can
      // already be at the version this launcher is about to install while the
      // launcher's own version marker still says otherwise. Without it that
      // reinstall exits non-zero and main() bails before ever launching. dnf
      // and zypper already no-op in that case; this makes the fallback match.
      console.log('Running: sudo rpm -U (you may be prompted for your password)');
      execFileSync('sudo', ['rpm', '-Uvh', '--replacepkgs', '--oldpackage', artifactPath], { stdio: 'inherit' });
    }
  }
  console.log('Installation complete.');
}

function install(platformInfo, artifactPath) {
  if (platformInfo.platform === 'win32') {
    installWindows(artifactPath);
  } else if (platformInfo.platform === 'darwin') {
    installMacOS(artifactPath);
  } else if (platformInfo.platform === 'linux') {
    installLinux(artifactPath);
  }
}

// --- Launch ---

function launch(platformInfo, targetDir, dataDir, extraArgs) {
  const installPath = getInstallPath(platformInfo);

  if (!fs.existsSync(installPath)) {
    console.error('Error: Kangentic installation not found after install.');
    console.error(`Expected at: ${installPath}`);
    process.exit(1);
  }

  console.log('Launching Kangentic...');

  const childEnv = { ...process.env };
  if (dataDir) {
    childEnv.KANGENTIC_DATA_DIR = dataDir;
  }

  const launchArgs = targetDir ? [`--cwd=${targetDir}`] : [];
  if (extraArgs) {
    launchArgs.push(...extraArgs);
  }

  if (platformInfo.platform === 'win32') {
    const child = spawn(installPath, launchArgs, {
      detached: true,
      stdio: 'ignore',
      env: childEnv,
    });
    child.unref();
  } else if (platformInfo.platform === 'darwin') {
    const openArgs = ['-a', installPath];
    const appArgs = [...launchArgs];
    if (dataDir) {
      appArgs.push(`--data-dir=${dataDir}`);
    }
    if (appArgs.length > 0) {
      openArgs.push('--args', ...appArgs);
    }
    execFileSync('open', openArgs);
  } else if (platformInfo.platform === 'linux') {
    const child = spawn(installPath, launchArgs, {
      detached: true,
      stdio: 'ignore',
      env: childEnv,
    });
    child.unref();
  }
}

// --- Config directory for temp downloads ---

function getTempDir() {
  const platform = process.platform;
  let base;
  if (platform === 'win32') {
    base = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  } else if (platform === 'darwin') {
    base = path.join(os.homedir(), 'Library', 'Application Support');
  } else {
    base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  }
  const tempDir = path.join(base, 'kangentic', 'launcher');
  fs.mkdirSync(tempDir, { recursive: true });
  return tempDir;
}

// --- Version marker ---

function getVersionMarkerPath() {
  return path.join(getTempDir(), 'installed-version');
}

function writeVersionMarker() {
  try {
    fs.writeFileSync(getVersionMarkerPath(), VERSION + '\n', 'utf-8');
  } catch {
    console.warn('Warning: Could not write version marker file.');
  }
}

// --- Main ---

function parseDataDir(arguments_) {
  for (let index = 0; index < arguments_.length; index++) {
    const argument = arguments_[index];
    if (argument.startsWith('--data-dir=')) {
      return argument.slice('--data-dir='.length);
    }
    if (argument === '--data-dir' && index + 1 < arguments_.length) {
      const nextArgument = arguments_[index + 1];
      if (!nextArgument.startsWith('-')) {
        return nextArgument;
      }
    }
  }
  return null;
}

function findTargetDir(arguments_) {
  for (let index = 0; index < arguments_.length; index++) {
    const argument = arguments_[index];
    if (argument.startsWith('-')) {
      // Skip --data-dir's value argument
      if (argument === '--data-dir' && index + 1 < arguments_.length) {
        index++;
      }
      continue;
    }
    return path.resolve(argument);
  }
  return null;
}

async function main() {
  const arguments_ = process.argv.slice(2);

  // Determine target directory (first positional argument, skipping flags and their values)
  const targetDir = findTargetDir(arguments_);

  // Check for --demo and --force flags
  const isDemo = arguments_.includes('--demo');
  const forceInstall = arguments_.includes('--force');

  // Resolve data directory: env var takes priority, then --data-dir flag
  const dataDirFlag = parseDataDir(arguments_);
  let dataDir = process.env.KANGENTIC_DATA_DIR || dataDirFlag;

  // Demo mode: use an ephemeral temp data directory
  if (isDemo && !dataDir) {
    dataDir = path.join(os.tmpdir(), `kangentic-demo-${Date.now()}`);
    fs.mkdirSync(dataDir, { recursive: true });
    console.log('Demo mode: using temporary data directory');
    console.log(`  ${dataDir}`);
  }

  // Extra args to pass to the launched app
  const extraArgs = [];
  if (isDemo) {
    extraArgs.push('--ephemeral');
  }

  // Detect platform
  const platformInfo = getPlatformInfo();
  if (!platformInfo) {
    console.error(`Unsupported platform: ${process.platform} ${process.arch}`);
    console.error('Kangentic ships for Windows x64, macOS on Apple silicon or Intel, and Linux x64 or arm64.');
    console.error(`Releases: https://github.com/${REPO_OWNER}/${REPO_NAME}/releases`);
    process.exit(1);
  }

  if (isUnsupportedMacOS(process.platform, os.release())) {
    console.error('Kangentic requires macOS 13 or later.');
    process.exit(1);
  }

  if (process.platform === 'linux') {
    const glibcVersion = readGlibcVersion();
    if (isUnsupportedGlibc(process.platform, glibcVersion)) {
      console.error(`Kangentic requires Linux with glibc ${MINIMUM_GLIBC} or later. This system has ${glibcVersion}.`);
      process.exit(1);
    }
  }

  // A Linux package that updates itself from the home folder is opened, not
  // reinstalled, so a newer launcher asks for no password.
  const base = platformInfo.platform === 'linux' && !forceInstall ? readLinuxBase(getInstallPath(platformInfo)) : null;
  if (base !== null) {
    const { newestVersion, isStuck } = readLinuxVersions(base);
    const plan = planLinuxLaunch({ launcherVersion: VERSION, baseVersion: base.version, newestVersion, isStuck, lastLauncherVersion: readVersionMarker() });
    if (plan !== 'install') {
      if (plan === 'drop-updates') {
        if (leaveDiscardNote()) console.log(`Going back to Kangentic v${VERSION}. If it is open, quit and reopen it.`);
      } else if (compareVersions(VERSION, newestVersion) > 0) {
        console.log(`Kangentic v${newestVersion} is installed. The app installs newer versions itself.`);
      } else {
        const goBack = newestVersion === VERSION ? '' : ` To go back to v${VERSION}, run this again with --force.`;
        console.log(`Kangentic v${newestVersion} is already installed.${goBack}`);
      }
      writeVersionMarker();
      launch(platformInfo, targetDir, dataDir, extraArgs);
      return;
    }
  }

  // Check if already installed
  if (!forceInstall && base === null && isInstalled(platformInfo)) {
    console.log(`Kangentic v${VERSION} is already installed.`);
    launch(platformInfo, targetDir, dataDir, extraArgs);
    return;
  }

  // Download
  const downloadUrl = getDownloadUrl(platformInfo);
  const artifactFilename = getArtifactFilename(platformInfo).replace(/%20/g, ' ');
  const tempDir = getTempDir();
  const artifactPath = path.join(tempDir, artifactFilename);

  console.log(`Kangentic v${VERSION} is not installed. Downloading...`);
  console.log(`URL: ${downloadUrl.replace(/%20/g, ' ')}`);

  try {
    await download(downloadUrl, artifactPath);
  } catch (error) {
    console.error(`\nDownload failed: ${error.message}`);
    console.error(`\nDownload manually from: https://github.com/${REPO_OWNER}/${REPO_NAME}/releases/tag/v${VERSION}`);
    process.exit(1);
  }

  // Both sampled BEFORE installing, since the install itself changes the answers.
  // wasInstalled separates an upgrade from a first-time install: there is
  // nothing to "finish updating" when the app was never on the machine. This
  // deliberately checks the binary's presence (fs.existsSync), not
  // isInstalled(): isInstalled() also compares the version marker and would
  // read false on exactly the upgrade this advice exists to announce, since
  // the marker still names the OLD version at this point in main().
  const wasInstalled = fs.existsSync(getInstallPath(platformInfo));
  const wasRunning = isAppRunning(platformInfo);

  // Install
  try {
    install(platformInfo, artifactPath);
    writeVersionMarker();
  } catch (error) {
    console.error(`\nInstallation failed: ${error.message}`);
    console.error(`\nTry installing manually. The downloaded file is at: ${artifactPath}`);
    process.exit(1);
  }
  // After the install, so a declined password leaves the newer versions in place.
  if (platformInfo.platform === 'linux') leaveDiscardNote();

  // Clean up downloaded artifact
  try {
    fs.unlinkSync(artifactPath);
  } catch {
    // ignore cleanup errors
  }

  // A running instance is the case the user cannot otherwise detect: the app
  // enforces a single-instance lock, so a launch from here would exit(0) and
  // merely focus the OLD, pre-upgrade window with nothing to show that
  // anything happened.
  if (shouldAdviseReopen(platformInfo, wasInstalled)) {
    // Phrased as a conditional because this fires for every Linux upgrade, not
    // only a confirmed-running one. When nothing is running the launch below
    // opens the new version directly, and an unconditional "quit and reopen"
    // would be telling the user to undo what just happened.
    console.log('If Kangentic is already open, quit and reopen it to finish updating.');
  }

  // Only skip the launch when a running instance was positively confirmed.
  if (wasRunning) return;

  // Launch
  launch(platformInfo, targetDir, dataDir, extraArgs);
}

// Only auto-run when executed directly (not when required for testing)
if (require.main === module) {
  main().catch((error) => {
    console.error(`Unexpected error: ${error.message}`);
    process.exit(1);
  });
}

// Exported for testing
module.exports = {
  isInstalled,
  getVersionMarkerPath,
  writeVersionMarker,
  getInstallPath,
  getTempDir,
  getPlatformInfo,
  getArtifactFilename,
  LINUX_PACKAGE_ARCHES,
  MAC_ARCHES,
  installLinux,
  compareVersions,
  getHomeVersionsRoot,
  leaveDiscardNote,
  planLinuxLaunch,
  readLinuxBase,
  readLinuxVersions,
  isAppRunning,
  shouldAdviseReopen,
  isUnsupportedMacOS,
  MINIMUM_DARWIN_MAJOR,
  isUnsupportedGlibc,
  readGlibcVersion,
  MINIMUM_GLIBC,
};
