/**
 * scripts/sign-dev-electron.js and its one caller, the dogfood shortcut: signing the dev
 * electron.exe so Windows offers passkey managers in the Browser pane (decision 52 in
 * docs/architecture/embedded-browser/decision-log.md).
 *
 * What a user loses if these go:
 * - A misread header signs on every launch (a browser sign-in each time) or never (the pane
 *   loses passkey-manager passkeys with no sign of why).
 * - A sign-in folder left behind keeps a token that can sign anything as the project.
 * - A half-finished swap leaves no electron.exe, and `npm run dev` cannot start.
 *
 * Tier: Unit. The Azure steps are injected; the file work is real, in a temp folder.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

interface SigningSteps {
  signIn: (tenant: string, profileDir: string) => Promise<void>;
  sign: (filePath: string, profileDir: string) => Promise<void>;
}

/** The slice of node:child_process the module calls at run time, typed so it can be spied on. */
interface ExecFileModule {
  execFile: (
    file: string,
    args: string[],
    options: { env: Record<string, string | undefined>; timeout: number; windowsHide: boolean },
    callback: (error: Error | null) => void,
  ) => { stdout: null; stderr: null };
}

const require = createRequire(import.meta.url);
const signDevElectronModule = require('../../scripts/sign-dev-electron.js') as {
  SIGNING_ACCOUNT: Record<string, string>;
  TENANT_PATTERN: RegExp;
  azureSteps: { signIn: (tenant: string, profileDir: string) => Promise<void> };
  isPeSigned: (filePath: string) => boolean;
  signDevElectron: (options: {
    electronExe: string;
    tenant: string;
    log?: (line: string) => void;
    steps?: SigningSteps;
  }) => Promise<string>;
};
const { isPeSigned, signDevElectron } = signDevElectronModule;

const TENANT = '00000000-0000-4000-8000-000000000000';
const PE_OFFSET = 0x80;
const OPTIONAL_HEADER = PE_OFFSET + 24;

/** A PE header whose security data directory holds `certificateSize` bytes. */
function fakePeHeader(certificateSize: number, magic = 0x20b): Buffer {
  const header = Buffer.alloc(4096);
  header.writeUInt16LE(0x5a4d, 0);
  header.writeUInt32LE(PE_OFFSET, 0x3c);
  header.writeUInt32LE(0x00004550, PE_OFFSET);
  header.writeUInt16LE(magic, OPTIONAL_HEADER);
  const securityEntry = OPTIONAL_HEADER + (magic === 0x20b ? 112 : 96) + 4 * 8;
  header.writeUInt32LE(certificateSize > 0 ? 0x1000 : 0, securityEntry);
  header.writeUInt32LE(certificateSize, securityEntry + 4);
  return header;
}

let temporaryDir: string;

beforeEach(() => {
  temporaryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sign-dev-electron-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(temporaryDir, { recursive: true, force: true });
});

function writeFile(name: string, contents: Buffer | string): string {
  const filePath = path.join(temporaryDir, name);
  fs.writeFileSync(filePath, contents);
  return filePath;
}

/** Steps that record the sign-in folder and, when told to, sign by writing a signed header. */
function fakeSteps(behavior: { signInFails?: boolean; signLeavesUnsigned?: boolean }) {
  const record: { profileDirs: string[]; signedFiles: string[] } = { profileDirs: [], signedFiles: [] };
  const steps: SigningSteps = {
    async signIn(tenant, profileDir) {
      expect(tenant).toBe(TENANT);
      expect(fs.existsSync(profileDir)).toBe(true);
      record.profileDirs.push(profileDir);
      fs.writeFileSync(path.join(profileDir, 'msal_token_cache.bin'), 'token');
      if (behavior.signInFails) throw new Error('AADSTS50020: the account is not in this tenant');
    },
    async sign(filePath) {
      record.signedFiles.push(filePath);
      if (!behavior.signLeavesUnsigned) fs.writeFileSync(filePath, fakePeHeader(9000));
    },
  };
  return { steps, record };
}

describe('isPeSigned', () => {
  it('reads the security data directory of PE32+ and PE32 headers', () => {
    expect(isPeSigned(writeFile('signed.exe', fakePeHeader(9000)))).toBe(true);
    expect(isPeSigned(writeFile('unsigned.exe', fakePeHeader(0)))).toBe(false);
    expect(isPeSigned(writeFile('signed32.exe', fakePeHeader(9000, 0x10b)))).toBe(true);
    expect(isPeSigned(writeFile('unsigned32.exe', fakePeHeader(0, 0x10b)))).toBe(false);
  });

  it('answers false for a file that is not a program', () => {
    expect(isPeSigned(writeFile('notes.txt', 'not a program'.padEnd(200, ' ')))).toBe(false);
  });

  // The header is attacker-shaped input from disk: no offset in it may make the read throw.
  it('answers false, without throwing, for an offset past the header, a wrong PE signature and a stub shorter than a DOS header', () => {
    const farOffset = fakePeHeader(9000);
    farOffset.writeUInt32LE(0xffff0000, 0x3c);
    expect(isPeSigned(writeFile('far-offset.exe', farOffset))).toBe(false);

    const wrongSignature = fakePeHeader(9000);
    wrongSignature.writeUInt32LE(0x00004551, PE_OFFSET);
    expect(isPeSigned(writeFile('wrong-signature.exe', wrongSignature))).toBe(false);

    expect(isPeSigned(writeFile('tiny.exe', Buffer.from('MZ' + 'x'.repeat(20))))).toBe(false);
  });
});

describe('signDevElectron', () => {
  it('leaves a signed binary alone, asks for no sign-in, and clears what an earlier swap left', async () => {
    const electronExe = writeFile('electron.exe', fakePeHeader(9000));
    writeFile('electron.unsigned-1.exe', fakePeHeader(0));
    writeFile('electron.signing.exe', fakePeHeader(0));
    const { steps, record } = fakeSteps({});
    await expect(signDevElectron({ electronExe, tenant: TENANT, steps, log: () => {} })).resolves.toBe('signed');
    expect(record.profileDirs).toEqual([]);
    expect(fs.readdirSync(temporaryDir)).toEqual(['electron.exe']);
  });

  it('signs a copy, swaps it in, and deletes the sign-in folder', async () => {
    const electronExe = writeFile('electron.exe', fakePeHeader(0));
    const { steps, record } = fakeSteps({});
    await expect(signDevElectron({ electronExe, tenant: TENANT, steps, log: () => {} })).resolves.toBe('signed-now');
    expect(isPeSigned(electronExe)).toBe(true);
    expect(record.signedFiles).toHaveLength(1);
    expect(record.signedFiles[0]).not.toBe(electronExe);
    expect(fs.readdirSync(temporaryDir)).toEqual(['electron.exe']);
    expect(fs.existsSync(record.profileDirs[0])).toBe(false);
  });

  it('keeps the unsigned binary and still deletes the sign-in folder when the sign-in fails', async () => {
    const electronExe = writeFile('electron.exe', fakePeHeader(0));
    const { steps, record } = fakeSteps({ signInFails: true });
    const lines: string[] = [];
    await expect(signDevElectron({ electronExe, tenant: TENANT, steps, log: (line) => lines.push(line) })).resolves.toBe('failed');
    expect(isPeSigned(electronExe)).toBe(false);
    expect(fs.readdirSync(temporaryDir)).toEqual(['electron.exe']);
    expect(fs.existsSync(record.profileDirs[0])).toBe(false);
    expect(lines.at(-1)).toContain('AADSTS50020');
  });

  it('never swaps in a copy the signing step left unsigned', async () => {
    const electronExe = writeFile('electron.exe', fakePeHeader(0));
    const { steps } = fakeSteps({ signLeavesUnsigned: true });
    await expect(signDevElectron({ electronExe, tenant: TENANT, steps, log: () => {} })).resolves.toBe('failed');
    expect(fs.readdirSync(temporaryDir)).toEqual(['electron.exe']);
  });

  it('puts the original back, and leaves nothing retired, when the second rename of the swap fails', async () => {
    const unsignedBytes = fakePeHeader(0);
    const electronExe = writeFile('electron.exe', unsignedBytes);
    const realRename = fs.renameSync.bind(fs);
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (path.basename(String(from)) === 'electron.signing.exe' && path.basename(String(to)) === 'electron.exe') {
        throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
      }
      return realRename(from, to);
    });
    const { steps } = fakeSteps({});
    await expect(signDevElectron({ electronExe, tenant: TENANT, steps, log: () => {} })).resolves.toBe('failed');
    expect(fs.existsSync(electronExe)).toBe(true);
    expect(fs.readFileSync(electronExe).equals(unsignedBytes)).toBe(true);
    expect(fs.readdirSync(temporaryDir)).toEqual(['electron.exe']);
  });

  it('restores the newest retired original on the next run, before it sweeps, and then finds it signed', async () => {
    writeFile('electron.unsigned-100.exe', fakePeHeader(0));
    const signedBytes = fakePeHeader(9000);
    writeFile('electron.unsigned-200.exe', signedBytes);
    const electronExe = path.join(temporaryDir, 'electron.exe');
    const { steps, record } = fakeSteps({});
    await expect(signDevElectron({ electronExe, tenant: TENANT, steps, log: () => {} })).resolves.toBe('signed');
    expect(fs.readFileSync(electronExe).equals(signedBytes)).toBe(true);
    expect(record.profileDirs).toEqual([]);
    expect(fs.readdirSync(temporaryDir)).toEqual(['electron.exe']);
  });

  it.each([
    ['signed', fakePeHeader(9000), 'signed'],
    ['signed-now', fakePeHeader(0), 'signed-now'],
  ] as const)('leaves files the sweep does not own alone on the %s path', async (_label, header, expectedOutcome) => {
    const electronExe = writeFile('electron.exe', header);
    writeFile('electron.unsigned-1.dll', 'library');
    writeFile('electron-keep.exe', 'keep');
    writeFile('LICENSE', 'license');
    fs.mkdirSync(path.join(temporaryDir, 'locales'));
    const { steps } = fakeSteps({});
    await expect(signDevElectron({ electronExe, tenant: TENANT, steps, log: () => {} })).resolves.toBe(expectedOutcome);
    for (const name of ['electron.exe', 'electron.unsigned-1.dll', 'electron-keep.exe', 'LICENSE', 'locales']) {
      expect(fs.existsSync(path.join(temporaryDir, name)), `${name} survived`).toBe(true);
    }
  });

  it('turns a header read that throws into failed instead of rejecting', async () => {
    const electronExe = path.join(temporaryDir, 'electron.exe');
    const { steps, record } = fakeSteps({});
    const lines: string[] = [];
    await expect(signDevElectron({ electronExe, tenant: TENANT, steps, log: (line) => lines.push(line) })).resolves.toBe('failed');
    expect(record.profileDirs).toEqual([]);
    expect(lines.at(-1)).toContain('ENOENT');
  });

  it('does not reject when the sign-in folder cannot be deleted, and names the folder', async () => {
    const electronExe = writeFile('electron.exe', fakePeHeader(0));
    const realRemove = fs.rmSync.bind(fs);
    vi.spyOn(fs, 'rmSync').mockImplementation((target, options) => {
      if (String(target).includes('kangentic-sign-')) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      return realRemove(target, options);
    });
    const { steps, record } = fakeSteps({});
    const lines: string[] = [];
    try {
      await expect(signDevElectron({ electronExe, tenant: TENANT, steps, log: (line) => lines.push(line) })).resolves.toBe('signed-now');
      expect(lines.some((line) => line.includes(record.profileDirs[0]) && line.includes('delete it by hand'))).toBe(true);
    } finally {
      // The stubbed delete left the real folder behind.
      realRemove(record.profileDirs[0], { recursive: true, force: true });
    }
  });
});

describe('azureSteps.signIn', () => {
  it('runs az login through cmd with a fixed argument list, the profile folder and a hidden window', async () => {
    const childProcessModule = require('child_process') as ExecFileModule;
    const execFileSpy = vi.spyOn(childProcessModule, 'execFile').mockImplementation((_file, _args, _options, callback) => {
      callback(null);
      return { stdout: null, stderr: null };
    });
    const profileDir = path.join(temporaryDir, 'profile');
    await signDevElectronModule.azureSteps.signIn(TENANT, profileDir);
    expect(execFileSpy).toHaveBeenCalledTimes(1);
    const [file, args, options] = execFileSpy.mock.calls[0];
    expect(file).toBe(process.env.ComSpec || 'cmd.exe');
    expect(args).toEqual(['/d', '/c', 'az', 'login', '--tenant', TENANT, '--allow-no-subscriptions', '--output', 'none']);
    expect(options.env.AZURE_CONFIG_DIR).toBe(profileDir);
    expect(options.windowsHide).toBe(true);
  });
});

describe('the signing account', () => {
  it('matches the endpoint, account and profile the release workflow signs with', () => {
    const releaseText = fs.readFileSync(path.join(__dirname, '..', '..', '.github', 'workflows', 'release.yml'), 'utf8')
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('#'))
      .join('\n');
    for (const name of ['AZURE_SIGNING_ENDPOINT', 'AZURE_SIGNING_ACCOUNT', 'AZURE_CERT_PROFILE']) {
      const values = [...releaseText.matchAll(new RegExp(`^\\s*${name}: (\\S+)$`, 'gm'))].map((match) => match[1]);
      expect(values.length, `${name} is set in release.yml`).toBeGreaterThanOrEqual(1);
      for (const value of values) expect(value).toBe(signDevElectronModule.SIGNING_ACCOUNT[name]);
    }
  });

  it('exports the two helpers the dev script borrows from build/windowsSign.js', () => {
    const windowsSign = require('../../build/windowsSign.js') as Record<string, unknown>;
    expect(typeof windowsSign.ensureTrustedSigningModule).toBe('function');
    expect(typeof windowsSign.signingCommand).toBe('function');
  });
});

describe('scripts/sign-dev-electron.js as a command', () => {
  const scriptPath = path.join(__dirname, '..', '..', 'scripts', 'sign-dev-electron.js');

  // A valid GUID is never passed: on Windows that would start a real Azure sign-in.
  it.each([
    ['no arguments', []],
    ['a tenant that is not a GUID', ['--tenant', 'not-a-guid']],
  ] as const)('with %s, prints usage and fails on Windows, and does nothing elsewhere', (_label, extraArguments) => {
    const result = spawnSync(process.execPath, [scriptPath, ...extraArguments], { encoding: 'utf8', timeout: 20000 });
    if (process.platform === 'win32') {
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('Usage: node scripts/sign-dev-electron.js --tenant');
    } else {
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('nothing to do');
    }
  });
});

describe('scripts/dogfood-launcher.ps1 wiring', () => {
  // A PowerShell script cannot be imported, so its wiring is read as text.
  const launcher = fs.readFileSync(path.join(__dirname, '..', '..', 'scripts', 'dogfood-launcher.ps1'), 'utf8');

  it('carries -SigningTenant from the shortcut to the host window', () => {
    expect(launcher).toMatch(/-WindowStyle Hidden -File `"\$PSCommandPath`"\$signingArgument"/);
    expect(launcher).toMatch(/-DevCommand `"\$DevCommand`"\$signingArgument"/);
  });

  it('signs before it starts the dev server, and only with a tenant', () => {
    const signIndex = launcher.indexOf("& node (Join-Path $repoRoot 'scripts\\sign-dev-electron.js') --tenant $SigningTenant");
    const devIndex = launcher.lastIndexOf('Invoke-Expression $DevCommand');
    expect(signIndex).toBeGreaterThan(-1);
    expect(devIndex).toBeGreaterThan(signIndex);
    const guardIndex = launcher.lastIndexOf('if ($SigningTenant) {', signIndex);
    expect(guardIndex).toBeGreaterThan(launcher.indexOf('Write-Host "Pinned:'));
  });

  it('accepts only a GUID as the tenant, in the launcher and in the script', () => {
    expect(signDevElectronModule.TENANT_PATTERN.test(TENANT)).toBe(true);
    expect(signDevElectronModule.TENANT_PATTERN.test(`${TENANT} & calc`)).toBe(false);
    expect(launcher).toContain("-notmatch '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'");
  });
});
