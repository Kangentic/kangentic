/**
 * What the Antigravity adapter can tell a session-id report (Sentry DESKTOP-56: every fact it was
 * asked for read `unknown`): whether agy's store holds a conversation for the session, whether the
 * CLI is signed in, and which startup screen was up. The login answers and every screen but the
 * Application Default Credentials one are agy 1.6.3's own, recorded on 2026-12-23. No test runs an
 * agy or reads the real `~/.gemini`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const sandbox = vi.hoisted(() => ({ home: '' }));
const runs = vi.hoisted(() => ({ execAsync: vi.fn(), execFileAsync: vi.fn() }));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = () => sandbox.home || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

vi.mock('../../src/main/utility-process/off-main-exec', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/utility-process/off-main-exec')>()),
  execAsync: runs.execAsync,
  execFileAsync: runs.execFileAsync,
}));

import { AntigravityAdapter } from '../../src/main/agent/adapters/antigravity/antigravity-adapter';
import {
  parseHelpFeatures,
  resetAntigravityCapabilityCacheForTests,
  setAntigravityHelpFeaturesForTests,
} from '../../src/main/agent/adapters/antigravity/capability-discovery';
import type { SessionIdStoreEvidenceOptions } from '../../src/shared/types';

const FIRST = '11111111-1111-4111-8111-111111111111';
const SECOND = '22222222-2222-4222-8222-222222222222';
const adapter = new AntigravityAdapter();

beforeEach(() => {
  sandbox.home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-evidence-'));
});

afterEach(() => {
  fs.rmSync(sandbox.home, { recursive: true, force: true });
  sandbox.home = '';
  runs.execAsync.mockReset();
  runs.execFileAsync.mockReset();
  resetAntigravityCapabilityCacheForTests();
});

describe('Antigravity id store evidence', () => {
  const store = () => path.join(sandbox.home, '.gemini', 'antigravity-cli');
  const workspace = () => path.join(sandbox.home, 'project');
  const longAgo = () => new Date(Date.now() - 60_000);

  afterEach(() => vi.restoreAllMocks());

  function addConversation(id: string): string {
    const file = path.join(store(), 'conversations', `${id}.db`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'x');
    return file;
  }

  function mapFolders(entries: Record<string, string>): void {
    fs.mkdirSync(path.join(store(), 'cache'), { recursive: true });
    fs.writeFileSync(path.join(store(), 'cache', 'last_conversations.json'), JSON.stringify(entries));
  }

  const evidence = (options: Partial<SessionIdStoreEvidenceOptions> = {}) => {
    const check = adapter.runtime.sessionId?.storeEvidence;
    if (!check) throw new Error('Antigravity declares no store evidence');
    return check({ cwd: workspace(), spawnedAt: longAgo(), ...options });
  };

  it('reads absent when agy has made no conversation since the spawn, as an untouched one never does', async () => {
    await expect(evidence()).resolves.toBe('absent');
    const older = addConversation(FIRST);
    const beforeSpawn = new Date(Date.now() - 3_600_000);
    fs.utimesSync(older, beforeSpawn, beforeSpawn);
    await expect(evidence()).resolves.toBe('absent');
  });

  it('reads present when the folder map ties a new conversation to this folder', async () => {
    addConversation(FIRST);
    // agy writes the drive letter in lower case on Windows.
    mapFolders({ [workspace().replace(/^[A-Z]:/, (drive) => drive.toLowerCase())]: FIRST });
    await expect(evidence()).resolves.toBe('present');
  });

  it('reads unknown for a new conversation nothing ties to a folder, which agy before 1.6 leaves until its exit', async () => {
    addConversation(FIRST);
    await expect(evidence()).resolves.toBe('unknown');
  });

  it('leaves out a conversation of another folder, and one another session holds', async () => {
    addConversation(FIRST);
    addConversation(SECOND);
    mapFolders({ [path.join(sandbox.home, 'elsewhere')]: FIRST, [workspace()]: SECOND });
    await expect(evidence({ claimedSessionIds: new Set([SECOND]) })).resolves.toBe('absent');
  });

  it('leaves out an older conversation another agy wrote to after the spawn', async () => {
    const older = addConversation(FIRST);
    mapFolders({ [workspace()]: FIRST });
    const spawnedAt = new Date(Date.now() + 5_000);
    const written = new Date(Date.now() + 10_000);
    fs.utimesSync(older, written, written);
    await expect(evidence({ spawnedAt })).resolves.toBe('absent');
  });

  it('reads unknown with no spawn time, for an agy on an SSH host, and for a store it cannot read', async () => {
    addConversation(FIRST);
    await expect(evidence({ spawnedAt: undefined })).resolves.toBe('unknown');
    await expect(evidence({ cliTarget: { kind: 'ssh', hostId: 'host-1', roots: [] } as never })).resolves.toBe('unknown');
    fs.rmSync(path.join(store(), 'conversations'), { recursive: true });
    fs.writeFileSync(path.join(store(), 'conversations'), 'a file where the folder should be');
    await expect(evidence()).resolves.toBe('unknown');
  });

  /** Makes the stat of one conversation fail with `code`, and leaves every other stat real. */
  function failStatOf(file: string, code: string): void {
    const realStat = fs.promises.stat.bind(fs.promises) as (...args: unknown[]) => Promise<unknown>;
    vi.spyOn(fs.promises, 'stat').mockImplementation((async (...args: unknown[]) => {
      if (String(args[0]) === file) throw Object.assign(new Error(`${code}: stubbed by the test`), { code });
      return realStat(...args);
    }) as unknown as typeof fs.promises.stat);
  }

  it('leaves out a conversation deleted while it looked, and still finds this session\'s', async () => {
    const deleted = addConversation(FIRST);
    addConversation(SECOND);
    mapFolders({ [workspace()]: SECOND });
    failStatOf(deleted, 'ENOENT');
    await expect(evidence()).resolves.toBe('present');
  });

  it('reads unknown when a conversation cannot be read for another reason', async () => {
    const locked = addConversation(FIRST);
    // Mapped elsewhere: skipped, it would read absent.
    mapFolders({ [path.join(sandbox.home, 'elsewhere')]: FIRST });
    failStatOf(locked, 'EACCES');
    await expect(evidence()).resolves.toBe('unknown');
  });

  it('allows a WSL distro\'s clock to trail by more than this computer\'s may', async () => {
    addConversation(FIRST);
    const cwd = 'C:\\Users\\dev\\project';
    // Made about 10 s before the spawn, as the two clocks read it.
    const spawnedAt = new Date(Date.now() + 10_000);
    const cliTarget = { kind: 'wsl' as const, distro: 'Ubuntu', homeLinux: '/home/dev', homeUnc: sandbox.home, uncRoot: sandbox.home };
    mapFolders({ '/mnt/c/Users/dev/project': FIRST });
    await expect(evidence({ cwd, spawnedAt, cliTarget })).resolves.toBe('present');

    mapFolders({ [workspace()]: FIRST });
    await expect(evidence({ spawnedAt })).resolves.toBe('absent');
  });

  it('ties a conversation agy filed under the real path to a session in a linked folder', async () => {
    const target = path.join(sandbox.home, 'real-project');
    const link = path.join(sandbox.home, 'linked-project');
    fs.mkdirSync(target);
    // 'junction' needs no privilege on Windows and is ignored on POSIX.
    fs.symlinkSync(target, link, 'junction');
    addConversation(FIRST);
    mapFolders({ [await fs.promises.realpath(target)]: FIRST });
    await expect(evidence({ cwd: link })).resolves.toBe('present');
  });

  it('compares a folder that cannot be resolved as it was given', async () => {
    expect(fs.existsSync(workspace())).toBe(false);
    addConversation(FIRST);
    mapFolders({ [workspace()]: FIRST });
    await expect(evidence()).resolves.toBe('present');
  });

  it('reads unknown while any new conversation has no folder, though another is filed elsewhere', async () => {
    addConversation(FIRST);
    addConversation(SECOND);
    mapFolders({ [path.join(sandbox.home, 'elsewhere')]: FIRST });
    await expect(evidence()).resolves.toBe('unknown');
  });
});

describe('Antigravity login evidence', () => {
  const cliPath = process.platform === 'win32' ? 'C:\\Users\\dev\\agy.exe' : '/home/dev/.local/bin/agy';
  const run = process.platform === 'win32' ? runs.execAsync : runs.execFileAsync;
  const listsLogin = () => setAntigravityHelpFeaturesForTests(cliPath, { sessionSettings: true, modes: [], loginCommand: true });
  const refuses = (code: number | null, stderr: string) => run.mockRejectedValue(Object.assign(new Error('run failed'), { code, stdout: '', stderr }));

  const evidence = (options: { cliPath?: string | null; cliTarget?: never } = {}) => {
    const check = adapter.runtime.sessionId?.loginEvidence;
    if (!check) throw new Error('Antigravity declares no login evidence');
    return check({ cliPath, ...options });
  };

  it('knows an agy that has the login command by its help', () => {
    expect(parseHelpFeatures('Available subcommands:\n  install         Configure\n  login           Sign in to your account\n').loginCommand).toBe(true);
    expect(parseHelpFeatures('Available subcommands:\n  install         Sign in with login\n').loginCommand).toBeUndefined();
  });

  it('reads signed in on exit 0, and logs nothing of what agy printed, which names the account', async () => {
    listsLogin();
    const logged = [vi.spyOn(console, 'log'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')];
    run.mockResolvedValue({ stdout: 'Signed in as dev@example.com (Google OAuth)\n', stderr: '' });
    await expect(evidence()).resolves.toBe('signed_in');
    for (const spy of logged) {
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    }
  });

  it('reads signed out only on agy\'s own signed-out sentence', async () => {
    listsLogin();
    refuses(1, "Error: not signed in; run 'antigravity login' to sign in\n");
    await expect(evidence()).resolves.toBe('signed_out');
    refuses(1, "Error: not signed in; run 'agy.exe login' to sign in\r\n");
    await expect(evidence()).resolves.toBe('signed_out');
    refuses(1, 'Error: could not read the keyring\n');
    await expect(evidence()).resolves.toBe('unknown');
    refuses(2, 'Error: unexpected argument "login".\n');
    await expect(evidence()).resolves.toBe('unknown');
    refuses(null, '');
    await expect(evidence()).resolves.toBe('unknown');
  });

  it('never runs an agy whose help did not list the command, or one this computer cannot ask', async () => {
    await expect(evidence()).resolves.toBe('unknown');
    setAntigravityHelpFeaturesForTests(cliPath, { sessionSettings: true, modes: [] });
    await expect(evidence()).resolves.toBe('unknown');
    listsLogin();
    await expect(evidence({ cliPath: null })).resolves.toBe('unknown');
    await expect(evidence({ cliTarget: { kind: 'wsl', distro: 'Ubuntu' } as never })).resolves.toBe('unknown');
    expect(run).not.toHaveBeenCalled();
  });
});

describe('Antigravity startup screens (agy 1.6.3)', () => {
  const recorded = (name: string) => fs.readFileSync(path.join(__dirname, '../fixtures', `antigravity-1.6.3-${name}.txt`), 'utf8');

  it('names the sign-in screen, which waits on the user', () => {
    expect(adapter.namesStartupScreen?.(recorded('sign-in'))).toBe('sign_in');
    expect(adapter.startupScreenWaitsOnUser?.('sign_in', { hookTrust: null })).toBe(true);
  });

  // Never recorded: these are the words the 1.6.3 binary holds for it, laid out as its other screens are.
  it('names the sign-in screen of an agy that found no Application Default Credentials', () => {
    const words = ['No authentication methods available.', 'ADC authentication failed.', 'Press ctrl+c or ctrl+d twice to exit.'];
    expect(adapter.namesStartupScreen?.(words.join('\r\n\r\n'))).toBe('sign_in');
    for (const missing of words) {
      expect(adapter.namesStartupScreen?.(words.filter((word) => word !== missing).join('\r\n\r\n'))).toBeNull();
    }
  });

  it('names the folder trust screen, which Kangentic writes trust to prevent', () => {
    expect(adapter.namesStartupScreen?.(recorded('folder-trust'))).toBe('trust_prompt');
    expect(adapter.startupScreenWaitsOnUser?.('trust_prompt', { hookTrust: null })).toBe(false);
  });

  it('names nothing on a signed-in start, though agy first prints that it is not signed in', () => {
    const start = recorded('signed-in-start');
    expect(start).toContain('You are currently not signed in.');
    expect(adapter.namesStartupScreen?.(start)).toBeNull();
  });
});
