/**
 * Kimi Code's session files, read from a real temp data root
 * (`KIMI_CODE_HOME`): the index that names each session's folder, the id
 * capture that reads it, and the home and path-compare helpers. A wrong path
 * here leaves a session with no activity and no resume.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { kimiCodeHome, kimiMainWirePath, kimiWorkDirCompareKey } from '../../src/main/agent/adapters/kimi/kimi-home';
import { findKimiSessionDir, kimiSessionDeleted, kimiSessionsForWorkDir, parseKimiSessionIndex } from '../../src/main/agent/adapters/kimi/session-index';
import { KimiSessionHistoryParser, locateKimiWireFile } from '../../src/main/agent/adapters/kimi/session-history-parser';
import type { CliPlace } from '../../src/main/agent/shared/cli-target';
import type { StoredCliTarget } from '../../src/shared/types';

const SESSION_A = 'session_11111111-1111-4111-8111-111111111111';
const SESSION_B = 'session_22222222-2222-4222-8222-222222222222';
const WORK_DIR = '/projects/my-app';

let home: string;
let savedHome: string | undefined;

function addSession(sessionId: string, workDir: string, options: { wire?: boolean } = {}): string {
  const sessionDir = path.join(home, 'sessions', 'wd_test_000000000000', sessionId);
  fs.mkdirSync(sessionDir, { recursive: true });
  if (options.wire !== false) {
    fs.mkdirSync(path.dirname(kimiMainWirePath(sessionDir)), { recursive: true });
    fs.writeFileSync(kimiMainWirePath(sessionDir), '{"type":"metadata","protocol_version":"1.5","created_at":1}\n');
  }
  fs.appendFileSync(path.join(home, 'session_index.jsonl'), JSON.stringify({ sessionId, sessionDir, workDir }) + '\n');
  return sessionDir;
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-kimi-home-'));
  savedHome = process.env.KIMI_CODE_HOME;
  process.env.KIMI_CODE_HOME = home;
});

afterEach(() => {
  if (savedHome === undefined) delete process.env.KIMI_CODE_HOME;
  else process.env.KIMI_CODE_HOME = savedHome;
  fs.rmSync(home, { recursive: true, force: true });
});

describe('kimiCodeHome', () => {
  it('reads KIMI_CODE_HOME, else ~/.kimi-code', () => {
    expect(kimiCodeHome()).toBe(home);
    delete process.env.KIMI_CODE_HOME;
    expect(kimiCodeHome()).toBe(path.join(os.homedir(), '.kimi-code'));
  });

  it('keeps the default for a relative value it has nothing to resolve against', () => {
    process.env.KIMI_CODE_HOME = 'relative/path';
    expect(kimiCodeHome()).toBe(path.join(os.homedir(), '.kimi-code'));
  });

  it('reads a WSL install in its distro\'s home, under the distro\'s own KIMI_CODE_HOME', () => {
    const facts = { homeLinux: '/home/dev', homeUnc: '\\\\wsl.localhost\\Ubuntu\\home\\dev', uncRoot: '\\\\wsl.localhost\\Ubuntu', env: {} as Record<string, string>, networkingMode: 'nat' };
    const place = { kind: 'wsl', distro: 'Ubuntu', facts } as unknown as CliPlace;
    expect(kimiCodeHome(place)).toBe(path.join(facts.homeUnc, '.kimi-code'));
    facts.env.KIMI_CODE_HOME = '~/custom';
    expect(kimiCodeHome(place).replaceAll('\\', '/')).toContain('/home/dev/custom');
  });
});

describe('kimiWorkDirCompareKey', () => {
  it('compares Windows-shaped paths without case, and POSIX ones with it', () => {
    expect(kimiWorkDirCompareKey('C:\\Users\\Dev\\App\\')).toBe(kimiWorkDirCompareKey('c:/users/dev/app'));
    expect(kimiWorkDirCompareKey('/Users/dev/App')).not.toBe(kimiWorkDirCompareKey('/users/dev/app'));
  });
});

describe('session_index.jsonl', () => {
  it('skips what is not a record with a session id', () => {
    const entries = parseKimiSessionIndex(`not json\n[]\n{"sessionDir":"/x"}\n{"sessionId":"${SESSION_A}","sessionDir":"/s","workDir":"/w"}\n`);
    expect(entries).toEqual([{ sessionId: SESSION_A, sessionDir: '/s', workDir: '/w', deleted: false }]);
  });

  it('finds a session\'s folder by id, and forgets a deleted one', () => {
    const sessionDir = addSession(SESSION_A, WORK_DIR);
    expect(findKimiSessionDir(SESSION_A)).toBe(path.normalize(sessionDir));
    expect(kimiSessionDeleted(SESSION_A)).toBe(false);
    fs.appendFileSync(path.join(home, 'session_index.jsonl'), JSON.stringify({ sessionId: SESSION_A, deleted: true }) + '\n');
    expect(findKimiSessionDir(SESSION_A)).toBeNull();
    expect(kimiSessionDeleted(SESSION_A)).toBe(true);
  });

  it('reads a relative folder against the data root', () => {
    fs.writeFileSync(path.join(home, 'session_index.jsonl'), JSON.stringify({ sessionId: SESSION_A, sessionDir: 'sessions/wd_x/abc', workDir: WORK_DIR }) + '\n');
    expect(findKimiSessionDir(SESSION_A)).toBe(path.join(home, 'sessions', 'wd_x', 'abc'));
  });

  it('answers nothing, and no proof of deletion, with no index', () => {
    expect(findKimiSessionDir(SESSION_A)).toBeNull();
    expect(kimiSessionDeleted(SESSION_A)).toBe(false);
  });

  it('lists only the working directory\'s live sessions', () => {
    addSession(SESSION_A, WORK_DIR);
    addSession(SESSION_B, '/projects/other');
    expect(kimiSessionsForWorkDir([WORK_DIR]).map((session) => session.sessionId)).toEqual([SESSION_A]);
  });
});

describe('locating the wire file', () => {
  it('returns it once it exists, and nothing for a folder with none yet', () => {
    const sessionDir = addSession(SESSION_A, WORK_DIR);
    addSession(SESSION_B, WORK_DIR, { wire: false });
    expect(locateKimiWireFile(SESSION_A)).toBe(path.normalize(kimiMainWirePath(sessionDir)));
    expect(locateKimiWireFile(SESSION_B)).toBeNull();
  });
});

describe('captureSessionIdFromFilesystem', () => {
  it('finds the newest session of this folder made since the spawn', async () => {
    addSession(SESSION_B, '/projects/other');
    addSession(SESSION_A, WORK_DIR);
    await expect(KimiSessionHistoryParser.captureSessionIdFromFilesystem({ spawnedAt: new Date(), cwd: WORK_DIR, maxAttempts: 1 })).resolves.toBe(SESSION_A);
  });

  it('does not take an older session of the folder for this spawn', async () => {
    addSession(SESSION_A, WORK_DIR);
    const later = new Date(Date.now() + 60_000);
    const found = await KimiSessionHistoryParser.captureSessionIdFromFilesystem({ spawnedAt: later, cwd: WORK_DIR, maxAttempts: 1 });
    expect(found).toBeNull();
  });

  it('does not take another folder\'s session', async () => {
    addSession(SESSION_B, '/projects/other');
    await expect(KimiSessionHistoryParser.captureSessionIdFromFilesystem({ spawnedAt: new Date(), cwd: WORK_DIR, maxAttempts: 1 })).resolves.toBeNull();
  });

  it('returns the later of two sessions of one folder made since the spawn', async () => {
    const spawnedAt = new Date();
    addSession(SESSION_A, WORK_DIR);
    addSession(SESSION_B, WORK_DIR);
    await expect(KimiSessionHistoryParser.captureSessionIdFromFilesystem({ spawnedAt, cwd: WORK_DIR, maxAttempts: 1 })).resolves.toBe(SESSION_B);
  });

  it('does not capture a session the index records as deleted', async () => {
    addSession(SESSION_A, WORK_DIR);
    fs.appendFileSync(path.join(home, 'session_index.jsonl'), JSON.stringify({ sessionId: SESSION_A, deleted: true }) + '\n');
    await expect(KimiSessionHistoryParser.captureSessionIdFromFilesystem({ spawnedAt: new Date(), cwd: WORK_DIR, maxAttempts: 1 })).resolves.toBeNull();
  });

  // The CLI records process.cwd(), which has symlinks resolved, while Kangentic
  // knows the spelling it spawned with. A symlink needs a privilege on Windows.
  it.skipIf(process.platform === 'win32')('matches a cwd reached through a symlink to the resolved path the index holds', async () => {
    const realDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-kimi-real-'));
    const linkParent = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-kimi-link-'));
    const linkPath = path.join(linkParent, 'project-link');
    try {
      fs.symlinkSync(realDirectory, linkPath, 'dir');
      addSession(SESSION_A, fs.realpathSync.native(linkPath));
      await expect(KimiSessionHistoryParser.captureSessionIdFromFilesystem({ spawnedAt: new Date(), cwd: linkPath, maxAttempts: 1 })).resolves.toBe(SESSION_A);
    } finally {
      fs.rmSync(linkParent, { recursive: true, force: true });
      fs.rmSync(realDirectory, { recursive: true, force: true });
    }
  });

  it('stops at the first older session, so a folder with many costs one stat per poll', async () => {
    const olderIds = ['a', 'b', 'c', 'd', 'e'].map((suffix) => `session_older-${suffix}`);
    for (const sessionId of olderIds) addSession(sessionId, WORK_DIR);
    const sessionsRoot = path.join(home, 'sessions');
    const realStat = fs.statSync;
    const sessionFolderStats: string[] = [];
    const statSpy = vi.spyOn(fs, 'statSync').mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
      if (String(target).startsWith(sessionsRoot)) sessionFolderStats.push(String(target));
      return (realStat as (...args: unknown[]) => fs.Stats)(target, ...rest);
    }) as typeof fs.statSync);
    try {
      const later = new Date(Date.now() + 60_000);
      await expect(KimiSessionHistoryParser.captureSessionIdFromFilesystem({ spawnedAt: later, cwd: WORK_DIR, maxAttempts: 1 })).resolves.toBeNull();
    } finally {
      statSpy.mockRestore();
    }
    expect(sessionFolderStats).toHaveLength(1);
  });

  it('keeps locating wire files after the index grows between two calls', () => {
    const firstDir = addSession(SESSION_A, WORK_DIR);
    expect(locateKimiWireFile(SESSION_A)).toBe(path.normalize(kimiMainWirePath(firstDir)));
    const secondDir = addSession(SESSION_B, WORK_DIR);
    expect(locateKimiWireFile(SESSION_B)).toBe(path.normalize(kimiMainWirePath(secondDir)));
  });

  it('passes over a session another session claimed and takes the older one of its own', async () => {
    const spawnedAt = new Date();
    addSession(SESSION_A, WORK_DIR);
    addSession(SESSION_B, WORK_DIR);
    const found = await KimiSessionHistoryParser.captureSessionIdFromFilesystem({
      spawnedAt,
      cwd: WORK_DIR,
      maxAttempts: 1,
      claimedSessionIds: () => new Set([SESSION_B]),
    });
    expect(found).toBe(SESSION_A);
  });
});

// Sentry DESKTOP-6Z on 0.69.0: a Kimi Code Command Terminal typed into, still with no id at the
// 5-minute ceiling, its folder scan given up empty. Kimi writes the session's index line only at
// the first message, which a Command Terminal sends whenever its user does, and the scan stopped
// at 90 s.
describe('captureSessionIdFromFilesystem in a terminal whose first message comes late', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('captures a session whose index line is written two minutes after the spawn', async () => {
    const scan = KimiSessionHistoryParser.captureSessionIdFromFilesystem({ spawnedAt: new Date(), cwd: WORK_DIR, shouldContinue: () => true });
    let settled: string | null | undefined;
    void scan.then((found) => { settled = found; });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(settled).toBeUndefined();
    addSession(SESSION_A, WORK_DIR);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(settled).toBe(SESSION_A);
  });

  it('stops once shouldContinue answers no, and takes no session written after', async () => {
    let keepGoing = true;
    const scan = KimiSessionHistoryParser.captureSessionIdFromFilesystem({ spawnedAt: new Date(), cwd: WORK_DIR, shouldContinue: () => keepGoing });
    await vi.advanceTimersByTimeAsync(3_000);
    keepGoing = false;
    await vi.advanceTimersByTimeAsync(1_000);
    addSession(SESSION_A, WORK_DIR);
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(scan).resolves.toBeNull();
  });

  // The manager builds the never-captured report when its ceiling fires at five minutes and reads
  // the scan's outcome then, so the scan must have settled `empty` just before, not still be `pending`.
  it('gives up just inside the capture ceiling, five minutes after the spawn', async () => {
    const scan = KimiSessionHistoryParser.captureSessionIdFromFilesystem({ spawnedAt: new Date(), cwd: WORK_DIR, shouldContinue: () => true });
    let settled: string | null | undefined;
    void scan.then((found) => { settled = found; });
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(60_000 - 1);
    expect(settled).toBeNull();
  });

  // The fake clock moves Date too, so the spawn time here is the fake "now" and a folder made
  // later in the test (its birthtime is the real clock) is always at or after the floor.
  it('reads once a second for the first 90 s: a session written at 10.2 s is captured by 11.1 s', async () => {
    const scan = KimiSessionHistoryParser.captureSessionIdFromFilesystem({ spawnedAt: new Date(), cwd: WORK_DIR, shouldContinue: () => true });
    let settled: string | null | undefined;
    void scan.then((found) => { settled = found; });
    await vi.advanceTimersByTimeAsync(10_200);
    addSession(SESSION_A, WORK_DIR);
    await vi.advanceTimersByTimeAsync(300);
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(600);
    expect(settled).toBe(SESSION_A);
  });

  it('reads every 5 s after 90 s: a session written at 91.5 s waits for the read at 95 s', async () => {
    const scan = KimiSessionHistoryParser.captureSessionIdFromFilesystem({ spawnedAt: new Date(), cwd: WORK_DIR, shouldContinue: () => true });
    let settled: string | null | undefined;
    void scan.then((found) => { settled = found; });
    await vi.advanceTimersByTimeAsync(91_500);
    addSession(SESSION_A, WORK_DIR);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(settled).toBe(SESSION_A);
  });

  it('makes a last read at 299 s, so a session written at 297 s is captured before the ceiling', async () => {
    const scan = KimiSessionHistoryParser.captureSessionIdFromFilesystem({ spawnedAt: new Date(), cwd: WORK_DIR, shouldContinue: () => true });
    let settled: string | null | undefined;
    void scan.then((found) => { settled = found; });
    await vi.advanceTimersByTimeAsync(297_000);
    expect(settled).toBeUndefined();
    addSession(SESSION_A, WORK_DIR);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(settled).toBe(SESSION_A);
  });

  it('reads the claimed ids afresh on every poll, passing over one claimed after the scan began', async () => {
    const claimed = new Set<string>();
    let reads = 0;
    const scan = KimiSessionHistoryParser.captureSessionIdFromFilesystem({
      spawnedAt: new Date(),
      cwd: WORK_DIR,
      shouldContinue: () => true,
      // A copy per read, so a getter called once and kept would hold the empty set.
      claimedSessionIds: () => { reads += 1; return new Set(claimed); },
    });
    let settled: string | null | undefined;
    void scan.then((found) => { settled = found; });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(reads).toBeGreaterThanOrEqual(3);
    addSession(SESSION_A, WORK_DIR);
    claimed.add(SESSION_A);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(settled).toBeUndefined();
    addSession(SESSION_B, WORK_DIR);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(settled).toBe(SESSION_B);
  });
});

describe('storeEvidence', () => {
  it('answers absent with no index at all', async () => {
    await expect(KimiSessionHistoryParser.storeEvidence({ cwd: WORK_DIR, spawnedAt: new Date() })).resolves.toBe('absent');
  });

  it('answers absent when the index holds no session of this folder made since the spawn', async () => {
    addSession(SESSION_A, WORK_DIR);
    addSession(SESSION_B, '/projects/other');
    const later = new Date(Date.now() + 60_000);
    await expect(KimiSessionHistoryParser.storeEvidence({ cwd: WORK_DIR, spawnedAt: later })).resolves.toBe('absent');
  });

  it('answers present for a session of this folder made since the spawn', async () => {
    const spawnedAt = new Date();
    addSession(SESSION_A, WORK_DIR);
    await expect(KimiSessionHistoryParser.storeEvidence({ cwd: WORK_DIR, spawnedAt })).resolves.toBe('present');
  });

  it('does not answer present from a session another session claimed', async () => {
    const spawnedAt = new Date();
    addSession(SESSION_A, WORK_DIR);
    const claimedSessionIds = new Set([SESSION_A]);
    await expect(KimiSessionHistoryParser.storeEvidence({ cwd: WORK_DIR, spawnedAt, claimedSessionIds })).resolves.toBe('absent');
  });

  it('answers present from the file alone when no spawn time is given', async () => {
    addSession(SESSION_A, '/projects/other');
    await expect(KimiSessionHistoryParser.storeEvidence({ cwd: WORK_DIR })).resolves.toBe('present');
  });

  it('answers unknown when the index is there but cannot be opened', async () => {
    addSession(SESSION_A, WORK_DIR);
    const indexPath = path.join(home, 'session_index.jsonl');
    const realOpen = fs.promises.open;
    const openSpy = vi.spyOn(fs.promises, 'open').mockImplementation((async (target: fs.PathLike, ...rest: unknown[]) => {
      if (String(target) === indexPath) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      return (realOpen as (...args: unknown[]) => Promise<fs.promises.FileHandle>)(target, ...rest);
    }) as typeof fs.promises.open);
    try {
      await expect(KimiSessionHistoryParser.storeEvidence({ cwd: WORK_DIR, spawnedAt: new Date() })).resolves.toBe('unknown');
    } finally {
      openSpy.mockRestore();
    }
  });

  it('keeps the 5 s spawn slack for a host session: a folder 20 s older than the spawn is absent', async () => {
    addSession(SESSION_A, WORK_DIR);
    const spawnedAt = new Date(Date.now() + 20_000);
    await expect(KimiSessionHistoryParser.storeEvidence({ cwd: WORK_DIR, spawnedAt })).resolves.toBe('absent');
  });

  it('answers unknown for a session on an SSH host', async () => {
    const cliTarget: StoredCliTarget = { kind: 'ssh', hostId: 'host-1', home: '/home/dev', shellName: 'bash', localHome: '', roots: [] };
    await expect(KimiSessionHistoryParser.storeEvidence({ cwd: WORK_DIR, spawnedAt: new Date(), cliTarget })).resolves.toBe('unknown');
  });
});

function writeIndex(lines: Array<Record<string, unknown>>): void {
  fs.writeFileSync(path.join(home, 'session_index.jsonl'), lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
}

describe('kimiSessionsForWorkDir', () => {
  const dirOf = (name: string) => path.join(home, 'sessions', name);

  it('leaves out a session a later line deletes, which carries no workDir', () => {
    writeIndex([
      { sessionId: SESSION_A, sessionDir: dirOf('a'), workDir: WORK_DIR },
      { sessionId: SESSION_B, sessionDir: dirOf('b'), workDir: WORK_DIR },
      { sessionId: SESSION_A, deleted: true },
    ]);
    expect(kimiSessionsForWorkDir([WORK_DIR]).map((session) => session.sessionId)).toEqual([SESSION_B]);
  });

  it('lists a session with two lines once, at the place of its first line', () => {
    writeIndex([
      { sessionId: SESSION_A, sessionDir: dirOf('a'), workDir: WORK_DIR },
      { sessionId: SESSION_B, sessionDir: dirOf('b'), workDir: WORK_DIR },
      { sessionId: SESSION_A, sessionDir: dirOf('a-moved'), workDir: WORK_DIR },
    ]);
    const sessions = kimiSessionsForWorkDir([WORK_DIR]);
    expect(sessions.map((session) => session.sessionId)).toEqual([SESSION_A, SESSION_B]);
    expect(sessions[0].sessionDir).toBe(path.normalize(dirOf('a-moved')));
  });

  it('matches both spellings of one directory', () => {
    writeIndex([
      { sessionId: SESSION_A, sessionDir: dirOf('a'), workDir: '/projects/app' },
      { sessionId: SESSION_B, sessionDir: dirOf('b'), workDir: '/private/projects/app' },
    ]);
    const found = kimiSessionsForWorkDir(['/projects/app', '/private/projects/app']).map((session) => session.sessionId);
    expect(found).toEqual([SESSION_A, SESSION_B]);
    expect(kimiSessionsForWorkDir(['/projects/app']).map((session) => session.sessionId)).toEqual([SESSION_A]);
  });
});

describe('a Kimi Code in a WSL distro', () => {
  let homeUnc: string;

  function wslPlace(uncRoot: string): CliPlace {
    const facts = { homeLinux: '/home/dev', homeUnc, uncRoot, env: {} as Record<string, string>, networkingMode: 'nat' };
    return { kind: 'wsl', distro: 'Ubuntu', facts } as unknown as CliPlace;
  }

  function writeDistroIndex(lines: Array<Record<string, unknown>>): void {
    fs.mkdirSync(path.join(homeUnc, '.kimi-code'), { recursive: true });
    fs.writeFileSync(path.join(homeUnc, '.kimi-code', 'session_index.jsonl'), lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
  }

  beforeEach(() => {
    homeUnc = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-kimi-distro-'));
  });

  afterEach(() => {
    fs.rmSync(homeUnc, { recursive: true, force: true });
  });

  it('maps a session folder the distro wrote to the share that reaches it', () => {
    const place = wslPlace('\\\\wsl.localhost\\Ubuntu');
    writeDistroIndex([{ sessionId: SESSION_A, sessionDir: '/home/dev/.kimi-code/sessions/wd_x/abc', workDir: '/home/dev/app' }]);
    expect(findKimiSessionDir(SESSION_A, place)).toBe('\\\\wsl.localhost\\Ubuntu\\home\\dev\\.kimi-code\\sessions\\wd_x\\abc');
  });

  it('captures by the path the distro sees for the cwd, not the Windows spelling', async () => {
    const place = wslPlace('\\\\wsl.localhost\\Ubuntu');
    const sessionDir = path.join(homeUnc, '.kimi-code', 'sessions', 'wd_x', SESSION_A);
    fs.mkdirSync(sessionDir, { recursive: true });
    writeDistroIndex([
      { sessionId: SESSION_A, sessionDir: path.join('sessions', 'wd_x', SESSION_A), workDir: '/mnt/c/Users/dev/app' },
      { sessionId: SESSION_B, sessionDir: path.join('sessions', 'wd_x', SESSION_B), workDir: 'C:\\Users\\dev\\app' },
    ]);
    const cliTarget = { kind: 'wsl' as const, distro: 'Ubuntu', homeLinux: '/home/dev', homeUnc, uncRoot: place.facts.uncRoot };
    fs.mkdirSync(path.join(homeUnc, '.kimi-code', 'sessions', 'wd_x', SESSION_B), { recursive: true });
    const found = await KimiSessionHistoryParser.captureSessionIdFromFilesystem({
      spawnedAt: new Date(),
      cwd: 'C:\\Users\\dev\\app',
      cliTarget,
      maxAttempts: 1,
    });
    expect(found).toBe(SESSION_A);
  });

  // A distro's clock can drift from this computer's, so its folders get 30 s of slack below
  // the spawn instead of 5 s. A folder made now, for a spawn 20 s ahead of it, is inside the
  // distro's slack and outside a host's.
  it('allows 30 s of clock slack for a distro where a host gets 5 s', async () => {
    const place = wslPlace('\\\\wsl.localhost\\Ubuntu');
    fs.mkdirSync(path.join(homeUnc, '.kimi-code', 'sessions', 'wd_x', SESSION_A), { recursive: true });
    writeDistroIndex([{ sessionId: SESSION_A, sessionDir: path.join('sessions', 'wd_x', SESSION_A), workDir: '/mnt/c/Users/dev/app' }]);
    const cliTarget = { kind: 'wsl' as const, distro: 'Ubuntu', homeLinux: '/home/dev', homeUnc, uncRoot: place.facts.uncRoot };
    const spawnedAt = new Date(Date.now() + 20_000);
    const found = await KimiSessionHistoryParser.captureSessionIdFromFilesystem({ spawnedAt, cwd: 'C:\\Users\\dev\\app', cliTarget, maxAttempts: 1 });
    expect(found).toBe(SESSION_A);
    await expect(KimiSessionHistoryParser.storeEvidence({ cwd: 'C:\\Users\\dev\\app', cliTarget, spawnedAt })).resolves.toBe('present');
  });
});

describe('kimiWorkDirCompareKey for a share', () => {
  it('compares a UNC path and its // spelling without case or a trailing slash', () => {
    expect(kimiWorkDirCompareKey('\\\\Server\\Share\\Dir\\')).toBe('//server/share/dir');
    expect(kimiWorkDirCompareKey('//Server/Share/Dir')).toBe('//server/share/dir');
  });
});
