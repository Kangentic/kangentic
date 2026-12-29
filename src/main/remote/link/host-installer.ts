/**
 * Puts the helper on a host over the connection the user already made (#913). The host needs
 * nothing from the internet: the app sends its own copy of the host asset, a tarball holding a
 * pinned Node, the helper bundle and node-pty's Linux prebuild, and the host checks its SHA-256
 * before anything is unpacked. The version is the app's, so the helper and Kangentic always agree.
 * `ssh` reads the archive from the file itself, as its stdin, so none of its bytes pass through
 * this process, and a read that fails or stops short is caught by the checksum on the host.
 *
 * - Probe first, in one round trip: OS, CPU, glibc and the home directory. A host that is not a
 *   glibc Linux the asset was built for is refused with a sentence saying what it is.
 * - A version that is already complete (its `.complete` marker and the same checksum) is not sent
 *   again.
 * - The upload lands under a name no reader looks at, is verified, unpacked into `<version>.partial`
 *   and only then renamed to `<version>`. A cut connection leaves no half-installed version to run.
 * - Every command carries only values this module validated, never the user's text, so nothing here
 *   is a shell injection vector.
 *
 * Imports nothing of electron.
 */

import { posixShellCommand, type SshRunner } from './ssh-run';

export type HostArch = 'x64' | 'arm64';

export interface HostAsset {
  /** The app's version, so the helper and the app always agree. */
  version: string;
  /** SHA-256 of the file, lowercase hex, carried by the app. */
  sha256: string;
  arch: HostArch;
  filePath: string;
  /**
   * Makes `filePath` exist and be this asset, when the app carries only a manifest (a build that downloads
   * the archive on first use). Called once, for the asset the host's CPU picked and before the upload, so
   * a host never costs the download of the CPU it is not.
   */
  prepare?: () => Promise<void>;
}

export interface InstalledHost {
  /** Absolute path of the version's folder on the host. */
  directory: string;
  /** The command that runs the relay: what `ssh` is given to start the link's byte pipe. */
  relayCommand: string;
  /** True when this call sent the asset, false when that version was already there. */
  installed: boolean;
}

export type HostInstallErrorCode = 'unsupported-os' | 'unsupported-arch' | 'unsupported-libc' | 'checksum' | 'failed';

/**
 * Which part of the install an error came from: this build's own asset, the first look at the
 * host, or the upload and unpack.
 */
export type HostInstallStep = 'asset' | 'probe' | 'install';

/** A refusal or failure with the host's own words kept, for the user to read. */
export class HostInstallError extends Error {
  /** Where it failed. A `failed` from `probe` is nearly always ssh itself: the network or a sign-in. */
  readonly step: HostInstallStep | null;
  /**
   * How the `ssh` run for that step ended, or null when it was stopped or none ran. `ssh` exits
   * 255 when the connection or the sign-in failed, and with the remote command's own status, 1 to
   * 254, when that failed. Anything else is an `ssh` that died (`isScriptExitCode` in `connect-retry.ts`).
   */
  readonly exitCode: number | null;
  /** The CPU an `unsupported-arch` host reported, when it is one Kangentic has a program for. Null otherwise. */
  readonly hostArch: HostArch | null;

  constructor(readonly code: HostInstallErrorCode, message: string, detail: { step?: HostInstallStep; exitCode?: number | null; hostArch?: HostArch | null } = {}) {
    super(message);
    this.name = 'HostInstallError';
    this.step = detail.step ?? null;
    this.exitCode = detail.exitCode ?? null;
    this.hostArch = detail.hostArch ?? null;
  }
}

/** The error as a `HostInstallError`, or null. By name, so it does not depend on which module made the error. */
export function asHostInstallError(error: unknown): HostInstallError | null {
  return error instanceof Error && error.name === 'HostInstallError' ? error as HostInstallError : null;
}

const MIN_GLIBC: readonly [number, number] = [2, 28];
const VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z._-]*$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const UPLOAD_TIMEOUT_MS = 10 * 60_000;

// One line each: the OS, the CPU, the home folder, the C library. Run through sh, since the login shell may not be one.
const PROBE_COMMAND = posixShellCommand('uname -s; uname -m; echo "$HOME"; getconf GNU_LIBC_VERSION 2>/dev/null || echo none');

function archOf(machine: string): HostArch | null {
  if (machine === 'x86_64' || machine === 'amd64') return 'x64';
  if (machine === 'aarch64' || machine === 'arm64') return 'arm64';
  return null;
}

function glibcAtLeast(text: string, minimum: readonly [number, number]): boolean {
  const match = text.match(/glibc\s+(\d+)\.(\d+)/);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > minimum[0] || (major === minimum[0] && minor >= minimum[1]);
}

function validate(asset: HostAsset): void {
  if (!VERSION_PATTERN.test(asset.version)) throw new HostInstallError('failed', `The host version "${asset.version}" is not a plain version string.`, { step: 'asset' });
  if (!SHA256_PATTERN.test(asset.sha256)) throw new HostInstallError('failed', 'The host asset checksum is not a SHA-256 in lowercase hex.', { step: 'asset' });
}

/**
 * The script that receives the upload on stdin, as a command any login shell runs through sh. Only
 * validated values are put in it (`VERSION_PATTERN`, `SHA256_PATTERN`), so double quotes hold them.
 * A step that fails under `set -e` leaves no upload and no `.partial` folder behind: the trap removes
 * both, and after the final `mv` there is nothing left for it to find.
 */
function installScript(version: string, sha256: string): string {
  return posixShellCommand([
    'set -e',
    'umask 077',
    'base="$HOME/.kangentic/host"',
    'mkdir -p "$base"',
    `version="${version}"`,
    `expected="${sha256}"`,
    'upload="$base/$version.upload"',
    'cleanup() { rm -f "$upload"; rm -rf "$base/$version.partial"; }',
    'trap cleanup EXIT',
    'cat > "$upload"',
    'actual=$(sha256sum "$upload" | cut -d" " -f1)',
    'if [ "$actual" != "$expected" ]; then echo "checksum mismatch: expected $expected, got $actual" >&2; exit 65; fi',
    'rm -rf "$base/$version.partial"',
    'mkdir -p "$base/$version.partial"',
    'tar -xzf "$upload" -C "$base/$version.partial"',
    'rm -f "$upload"',
    // The archive may have been built where files carry no execute bit (an NTFS checkout), so the modes are set here.
    'chmod 755 "$base/$version.partial/node/bin/node"',
    'find "$base/$version.partial/app" -type f "(" -name "*.node" -o -name spawn-helper ")" -exec chmod 755 {} +',
    'test -x "$base/$version.partial/node/bin/node"',
    'test -f "$base/$version.partial/app/host.js"',
    'echo "$expected" > "$base/$version.partial/.sha256"',
    'touch "$base/$version.partial/.complete"',
    'rm -rf "$base/$version"',
    'mv "$base/$version.partial" "$base/$version"',
  ].join('; '));
}

/** Make sure the helper for this app version is on the host, and say how to start its relay. */
export async function installHost(
  run: SshRunner,
  assets: HostAsset | readonly HostAsset[],
): Promise<InstalledHost> {
  // A build carries one asset per CPU it supports; the host's own CPU, learned below, picks the one to send.
  const candidates: readonly HostAsset[] = Array.isArray(assets) ? assets : [assets as HostAsset];
  for (const candidate of candidates) validate(candidate);
  const probe = await run(PROBE_COMMAND);
  if (probe.code !== 0) {
    throw new HostInstallError('failed', `Could not read the host's details: ${probe.stderr.trim() || `ssh exited with ${probe.code}`}`, { step: 'probe', exitCode: probe.code });
  }
  const [system = '', machine = '', home = '', libc = ''] = probe.stdout.split('\n').map((line) => line.trim());
  if (system !== 'Linux') {
    throw new HostInstallError('unsupported-os', `Kangentic can run agents only on a Linux host. This one reports ${system || 'an unknown system'} ${machine}.`.trim(), { step: 'probe' });
  }
  const hostArch = archOf(machine);
  const asset = candidates.find((candidate) => candidate.arch === hostArch);
  if (!asset) {
    const carried = candidates.map((candidate) => (candidate.arch === 'x64' ? 'x86_64' : 'arm64')).join(' and ');
    throw new HostInstallError('unsupported-arch', `This host is ${machine}, and this build carries the helper for ${carried || 'no CPU'}.`, { step: 'probe', hostArch });
  }
  if (!glibcAtLeast(libc, MIN_GLIBC)) {
    throw new HostInstallError('unsupported-libc', `Kangentic's helper needs glibc ${MIN_GLIBC.join('.')} or newer. This host reports ${libc && libc !== 'none' ? libc : 'no glibc (Alpine and other musl hosts are not supported)'}.`, { step: 'probe' });
  }
  if (!home.startsWith('/')) throw new HostInstallError('failed', `The host's home directory "${home}" is not an absolute path.`, { step: 'probe' });

  const directory = `${home}/.kangentic/host/${asset.version}`;
  // The scripts name the home as `$HOME`, which sh expands on the host to the folder the probe printed,
  // so no host path is ever quoted here (a home such as /home/o'brien needs none).
  const hostDirectory = `"$HOME/.kangentic/host/${asset.version}"`;
  // The touch marks this version as used now, so the pruning of versions nothing has used for a month
  // (`helper/program-versions.ts`) never takes one that another computer on this account still connects with.
  const relayCommand = posixShellCommand(`touch -c ${hostDirectory}/.complete 2>/dev/null; exec "$HOME/.kangentic/host/${asset.version}/node/bin/node" "$HOME/.kangentic/host/${asset.version}/app/host.js" relay --dir "$HOME/.kangentic/host/run"`);

  const present = await run(posixShellCommand(`test -f ${hostDirectory}/.complete && cat ${hostDirectory}/.sha256 2>/dev/null; true`));
  if (present.stdout.trim() === asset.sha256) return { directory, relayCommand, installed: false };

  // Only now, with the host's CPU known and this version missing there, is the archive worth having.
  await asset.prepare?.();
  const upload = await run(installScript(asset.version, asset.sha256), { stdin: { filePath: asset.filePath }, timeoutMs: UPLOAD_TIMEOUT_MS });
  if (upload.code === 65) throw new HostInstallError('checksum', upload.stderr.trim(), { step: 'install', exitCode: upload.code });
  if (upload.code !== 0) {
    throw new HostInstallError('failed', `Installing the helper failed: ${upload.stderr.trim() || `ssh exited with ${upload.code}`}`, { step: 'install', exitCode: upload.code });
  }
  return { directory, relayCommand, installed: true };
}
