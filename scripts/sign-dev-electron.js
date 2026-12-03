/**
 * Signs the development `electron.exe` with the release's Trusted Signing account, on Windows.
 *
 * Windows withholds third-party passkey managers from a program without a
 * valid Authenticode signature. Electron's stock binary is unsigned, so under `npm run dev` a
 * Browser pane's passkey dialog offered only a phone and a security key, while Edge and the
 * signed release offered the saved passkey. Measured on 2026-12-03 with one copy of the dev
 * binary: unsigned, Windows' credential list for github.com came back empty; signed, it held the
 * passkey manager's passkey. Electron's maintainers reached the same answer (electron/electron#55087).
 * Decision 52 in docs/architecture/embedded-browser/decision-log.md has the record.
 *
 * Usage: node scripts/sign-dev-electron.js --tenant <tenant id>
 *
 * The dogfood shortcut runs it before `npm run dev` when the shortcut was made with
 * `-SigningTenant` (scripts/dogfood-launcher.ps1). A signed binary costs a header read and nothing
 * else. An unsigned one, which only an Electron upgrade brings, asks for an Azure sign-in (on
 * Windows the Azure CLI shows the system account picker) into a temporary profile folder, signs,
 * and deletes that folder, so no Azure CLI sign-in outlives the run and the machine's own `az`
 * profile is never read. A failure prints one line and the
 * dev server starts unsigned.
 */
// Read as `childProcess.execFile` at call time, so a test can spy on the Azure commands.
const childProcess = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

/** The release's signing account (`.github/workflows/release.yml`, the Windows build step). */
const SIGNING_ACCOUNT = {
  AZURE_SIGNING_ENDPOINT: 'https://eus.codesigning.azure.net/',
  AZURE_SIGNING_ACCOUNT: 'sign-kangentic',
  AZURE_CERT_PROFILE: 'kangentic-signing',
};

/** A sign-in the owner has not finished by then is abandoned, so the dev server is never held. */
const SIGN_IN_TIMEOUT_MS = 180000;

const STAGED_NAME = 'electron.signing.exe';
const RETIRED_PREFIX = 'electron.unsigned-';

/**
 * Whether a PE file carries an Authenticode signature: its security data directory (index 4) is
 * not empty. Read from the header, so the check costs a few bytes and no process. A Trusted
 * Signing signature carries a timestamp, so it stays valid after its three-day certificate ends.
 */
function isPeSigned(filePath) {
  const header = Buffer.alloc(4096);
  const descriptor = fs.openSync(filePath, 'r');
  try {
    fs.readSync(descriptor, header, 0, header.length, 0);
  } finally {
    fs.closeSync(descriptor);
  }
  if (header.readUInt16LE(0) !== 0x5a4d) return false; // 'MZ'
  const peOffset = header.readUInt32LE(0x3c);
  if (peOffset + 24 > header.length || header.readUInt32LE(peOffset) !== 0x00004550) return false; // 'PE\0\0'
  const optionalHeader = peOffset + 24;
  const magic = header.readUInt16LE(optionalHeader);
  const securityEntry = optionalHeader + (magic === 0x20b ? 112 : 96) + 4 * 8;
  if (securityEntry + 8 > header.length) return false;
  return header.readUInt32LE(securityEntry + 4) > 0;
}

/** Delete what an earlier swap left: a staged copy, and an old binary a running app still held. */
function removeSwapLeftovers(directory) {
  for (const name of fs.readdirSync(directory)) {
    if (name !== STAGED_NAME && !(name.startsWith(RETIRED_PREFIX) && name.endsWith('.exe'))) continue;
    try {
      fs.rmSync(path.join(directory, name), { force: true });
    } catch {
      // Still running from an earlier launch: the next run deletes it.
    }
  }
}

/**
 * A swap that renamed the original aside and then could not put the signed copy in its place
 * leaves no electron.exe. Rename the newest retired original back before the leftovers go.
 */
function restoreRetiredOriginal(electronExe) {
  if (fs.existsSync(electronExe)) return;
  const directory = path.dirname(electronExe);
  const retired = fs.readdirSync(directory)
    .filter((name) => name.startsWith(RETIRED_PREFIX) && name.endsWith('.exe'))
    .sort((first, second) => Number(second.slice(RETIRED_PREFIX.length, -4)) - Number(first.slice(RETIRED_PREFIX.length, -4)));
  if (retired.length > 0) fs.renameSync(path.join(directory, retired[0]), electronExe);
}

function runCommand(file, args, env, timeout) {
  return new Promise((resolve, reject) => {
    const child = childProcess.execFile(file, args, { env, timeout, windowsHide: true }, (error) => (error ? reject(error) : resolve()));
    // The sign-in prints where to go if the browser does not open; let the owner see it.
    child.stdout?.pipe(process.stdout);
    child.stderr?.pipe(process.stderr);
  });
}

/** The real sign-in and signing, through the Azure CLI and build/windowsSign.js's command. */
const azureSteps = {
  signIn(tenant, profileDir) {
    // `az` is a .cmd file, which only cmd runs. Every argument is fixed or a checked GUID.
    return runCommand(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'az', 'login', '--tenant', tenant, '--allow-no-subscriptions', '--output', 'none'], { ...process.env, AZURE_CONFIG_DIR: profileDir }, SIGN_IN_TIMEOUT_MS);
  },
  sign(filePath, profileDir) {
    const { signingCommand, ensureTrustedSigningModule } = require('../build/windowsSign');
    ensureTrustedSigningModule();
    const env = { ...process.env, ...SIGNING_ACCOUNT, AZURE_CONFIG_DIR: profileDir };
    return runCommand('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command', signingCommand(filePath, env)], env, SIGN_IN_TIMEOUT_MS);
  },
};

/**
 * Sign `electronExe` when it is unsigned. Never throws. Resolves to 'signed' (nothing to do),
 * 'signed-now' or 'failed'.
 *
 * It signs a copy and swaps it in by renames: Windows refuses to write a running program (a
 * preview on the same node_modules) but lets it be renamed. The temporary profile folder that
 * holds the sign-in is deleted on every path out.
 *
 * @param {{ electronExe: string, tenant: string, log?: (line: string) => void, steps?: typeof azureSteps }} options
 */
async function signDevElectron({ electronExe, tenant, log = (line) => console.log(line), steps = azureSteps }) {
  const directory = path.dirname(electronExe);
  const failed = (error) => {
    log(`[sign] Could not sign electron.exe, so the dev server starts unsigned: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
    return 'failed';
  };
  try {
    restoreRetiredOriginal(electronExe);
    removeSwapLeftovers(directory);
    if (isPeSigned(electronExe)) return 'signed';
  } catch (error) {
    return failed(error);
  }
  log('[sign] electron.exe is unsigned, so the Browser pane cannot see passkey managers. Pick your Azure account in the sign-in window that opens to sign it.');
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-sign-'));
  // Set once the original is renamed aside, so a failed second rename can put it back
  // before the leftovers are cleared, rather than delete the only electron.exe.
  let retiredPath = null;
  try {
    await steps.signIn(tenant, profileDir);
    const staged = path.join(directory, STAGED_NAME);
    fs.copyFileSync(electronExe, staged);
    await steps.sign(staged, profileDir);
    if (!isPeSigned(staged)) throw new Error('The signed copy carries no signature.');
    retiredPath = path.join(directory, `${RETIRED_PREFIX}${Date.now()}.exe`);
    fs.renameSync(electronExe, retiredPath);
    fs.renameSync(staged, electronExe);
    retiredPath = null;
    removeSwapLeftovers(directory);
    log('[sign] electron.exe signed.');
    return 'signed-now';
  } catch (error) {
    if (retiredPath !== null && !fs.existsSync(electronExe)) {
      try {
        fs.renameSync(retiredPath, electronExe);
      } catch {
        // The original keeps its retired name. The sweep below is skipped, and the next run
        // restores it before it sweeps (restoreRetiredOriginal).
        retiredPath = null;
      }
    }
    if (retiredPath !== null || fs.existsSync(electronExe)) removeSwapLeftovers(directory);
    return failed(error);
  } finally {
    try {
      fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (error) {
      log(`[sign] Could not delete the sign-in folder ${profileDir}; delete it by hand: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/** A tenant id is a GUID. Checked so nothing else reaches the Azure CLI's command line. */
const TENANT_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

if (require.main === module) {
  const tenantIndex = process.argv.indexOf('--tenant');
  const tenant = tenantIndex >= 0 ? process.argv[tenantIndex + 1] : undefined;
  if (process.platform !== 'win32') {
    console.log('[sign] Only Windows withholds passkey managers from an unsigned program; nothing to do.');
  } else if (!tenant || !TENANT_PATTERN.test(tenant)) {
    console.log('[sign] Usage: node scripts/sign-dev-electron.js --tenant <tenant id>');
    process.exitCode = 1;
  } else {
    const electronExe = require(path.join(__dirname, '..', 'node_modules', 'electron'));
    signDevElectron({ electronExe, tenant }).then((outcome) => {
      if (outcome === 'failed') process.exitCode = 1;
    }, (error) => {
      console.log(`[sign] Could not sign electron.exe, so the dev server starts unsigned: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    });
  }
}

module.exports = { SIGNING_ACCOUNT, TENANT_PATTERN, azureSteps, isPeSigned, signDevElectron };
