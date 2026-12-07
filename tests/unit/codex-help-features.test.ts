/**
 * The flags Kangentic reads from a Codex's own `--help` before passing them (help-features.ts).
 *
 * What a user loses if a test here fails:
 * - the line match: a Codex without `--approve-for-me` is passed it and exits 2, so no session on
 *   that Codex starts; or a Codex with it is launched as an older one, and from 0.176 a Default
 *   column stops asking the user.
 * - the cache: every spawn runs `codex --help` twice more, or a Codex updated in place keeps the
 *   flags of the one it replaced.
 *
 * The help texts are codex-cli 0.171.0's own, saved from the real binary. No CLI runs here: every
 * cache is built on a reader and a target resolver the test supplies.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CodexHelpFeaturesCache, helpListsFlag, readCodexHelpText } from '../../src/main/agent/adapters/codex/help-features';
import type { CliTarget, SshCliPlace } from '../../src/main/agent/shared/cli-target';
import type { HostCommandRequest, HostCommandResult } from '../../src/main/remote/protocol/messages';

// readCodexHelpText runs the real CLI, so its three exec paths are replaced and only the
// command each one is handed is asserted. Every other test here injects its own reader.
const execMocks = vi.hoisted(() => ({
  execAsync: vi.fn(),
  execFileAsync: vi.fn(),
  execCliForTarget: vi.fn(),
}));
vi.mock('../../src/main/utility-process/off-main-exec', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/utility-process/off-main-exec')>()),
  execAsync: execMocks.execAsync,
  execFileAsync: execMocks.execFileAsync,
}));
vi.mock('../../src/main/agent/shared/cli-target', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/agent/shared/cli-target')>()),
  execCliForTarget: execMocks.execCliForTarget,
}));

const FIXTURES = path.join(__dirname, '..', 'fixtures', 'codex-help');
const HELP = fs.readFileSync(path.join(FIXTURES, 'codex-0.171.0-help.txt'), 'utf8');
const EXEC_HELP = fs.readFileSync(path.join(FIXTURES, 'codex-0.171.0-exec-help.txt'), 'utf8');

/** The same help as a Codex that predates the flag prints it: the flag's own line gone. */
function withoutFlagLine(helpText: string): string {
  return helpText.split('\n').filter((line) => line.trim() !== '--approve-for-me').join('\n');
}

const CODEX_PATH = '/usr/bin/codex';

/** A cache whose reads answer from `helpFor`, on this machine (no distro). */
function cacheReading(helpFor: (subcommand: readonly string[]) => Promise<string>): { cache: CodexHelpFeaturesCache; runs: string[][] } {
  const runs: string[][] = [];
  const cache = new CodexHelpFeaturesCache(
    (_cliPath: string, _target: CliTarget | null, subcommand: readonly string[]) => {
      runs.push([...subcommand]);
      return helpFor(subcommand);
    },
    async () => null,
  );
  return { cache, runs };
}

const realHelp = async (subcommand: readonly string[]): Promise<string> => (subcommand[0] === 'exec' ? EXEC_HELP : HELP);

describe('helpListsFlag on codex-cli 0.171.0 help', () => {
  it('finds --approve-for-me in the top-level help and in the exec help', () => {
    expect(helpListsFlag(HELP, '--approve-for-me')).toBe(true);
    expect(helpListsFlag(EXEC_HELP, '--approve-for-me')).toBe(true);
  });

  it('does not find it once its own line is gone', () => {
    expect(helpListsFlag(withoutFlagLine(HELP), '--approve-for-me')).toBe(false);
  });

  it('does not count a flag another option only mentions in its description, even first on a wrapped line', () => {
    // clap indents a description ten columns, and an option of its own two or six.
    const mentioned = `${withoutFlagLine(HELP)}\n      --other-flag\n          Like --approve-for-me, but slower. Conflicts with\n          --approve-for-me in the same command\n`;
    expect(helpListsFlag(mentioned, '--approve-for-me')).toBe(false);
  });

  it('does not match a longer flag that starts with the same words', () => {
    expect(helpListsFlag('      --approve-for-me-later\n', '--approve-for-me')).toBe(false);
  });

  it('reads a help with CRLF line ends the same', () => {
    expect(helpListsFlag(HELP.replace(/\n/g, '\r\n'), '--approve-for-me')).toBe(true);
  });

  it('finds a flag printed after its short form, with or without a value', () => {
    expect(helpListsFlag(HELP, '--model')).toBe(true);
    expect(helpListsFlag(HELP, '--sandbox')).toBe(true);
  });
});

describe('readCodexHelpText', () => {
  const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  const stubPlatform = (platform: NodeJS.Platform): void => {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  };
  afterEach(() => {
    if (realPlatform) Object.defineProperty(process, 'platform', realPlatform);
    vi.clearAllMocks();
  });

  it.each([
    { subcommand: [] as string[], words: '--help' },
    { subcommand: ['exec'], words: 'exec --help' },
  ])('runs a quoted $words through the shell on Windows', async ({ subcommand, words }) => {
    stubPlatform('win32');
    execMocks.execAsync.mockResolvedValue({ stdout: 'win help', stderr: '' });

    await expect(readCodexHelpText('C:\\Users\\dev\\bin\\codex.exe', null, subcommand)).resolves.toBe('win help');

    expect(execMocks.execAsync).toHaveBeenCalledTimes(1);
    expect(execMocks.execAsync.mock.calls[0][0]).toBe(`"C:\\Users\\dev\\bin\\codex.exe" ${words}`);
    expect(execMocks.execFileAsync).not.toHaveBeenCalled();
  });

  it.each([
    { subcommand: [] as string[], args: ['--help'] },
    { subcommand: ['exec'], args: ['exec', '--help'] },
  ])('passes the binary and $args to execFile off Windows', async ({ subcommand, args }) => {
    stubPlatform('linux');
    execMocks.execFileAsync.mockResolvedValue({ stdout: 'posix help', stderr: '' });

    await expect(readCodexHelpText('/home/dev/bin/codex', null, subcommand)).resolves.toBe('posix help');

    expect(execMocks.execFileAsync).toHaveBeenCalledTimes(1);
    expect(execMocks.execFileAsync.mock.calls[0][0]).toBe('/home/dev/bin/codex');
    expect(execMocks.execFileAsync.mock.calls[0][1]).toEqual(args);
    expect(execMocks.execAsync).not.toHaveBeenCalled();
  });

  it('asks the target, never this machine, when the Codex runs in a distro', async () => {
    stubPlatform('win32');
    const target = { kind: 'wsl', linuxCliPath: '/home/dev/bin/codex' } as unknown as CliTarget;
    execMocks.execCliForTarget.mockResolvedValue({ stdout: 'distro help', stderr: '' });

    await expect(readCodexHelpText('\\\\wsl.localhost\\Ubuntu\\home\\dev\\bin\\codex', target, ['exec'])).resolves.toBe('distro help');

    expect(execMocks.execCliForTarget).toHaveBeenCalledTimes(1);
    expect(execMocks.execCliForTarget.mock.calls[0][0]).toBe(target);
    expect(execMocks.execCliForTarget.mock.calls[0][1]).toEqual(['exec', '--help']);
    expect(execMocks.execAsync).not.toHaveBeenCalled();
    expect(execMocks.execFileAsync).not.toHaveBeenCalled();
  });
});

describe('CodexHelpFeaturesCache', () => {
  it('hands the target its resolver found to both the top-level and the exec read', async () => {
    const target = { kind: 'wsl', linuxCliPath: '/home/dev/bin/codex' } as unknown as CliTarget;
    const received: Array<{ target: CliTarget | null; subcommand: readonly string[] }> = [];
    const cache = new CodexHelpFeaturesCache(
      async (_cliPath, readTarget, subcommand) => {
        received.push({ target: readTarget, subcommand: [...subcommand] });
        return subcommand[0] === 'exec' ? EXEC_HELP : HELP;
      },
      async () => target,
    );

    await cache.read('\\\\wsl.localhost\\Ubuntu\\home\\dev\\bin\\codex');

    expect(received).toHaveLength(2);
    expect(received.map((entry) => entry.subcommand)).toEqual([[], ['exec']]);
    for (const entry of received) expect(entry.target).toBe(target);
  });

  it('reads both helps once, and answers the builder from what it kept', async () => {
    const { cache, runs } = cacheReading(realHelp);
    expect(cache.featuresFor(CODEX_PATH)).toBeNull();

    await expect(cache.read(CODEX_PATH)).resolves.toEqual({ modelOverride: true, approveForMe: true, execApproveForMe: true });
    await cache.read(CODEX_PATH);

    expect(runs).toEqual([[], ['exec']]);
    expect(cache.featuresFor(CODEX_PATH)).toEqual({ modelOverride: true, approveForMe: true, execApproveForMe: true });
  });

  it('shares one read between callers that arrive while it runs', async () => {
    let release: (text: string) => void = () => undefined;
    const { cache, runs } = cacheReading((subcommand) => (subcommand.length === 0
      ? new Promise<string>((resolve) => { release = resolve; })
      : Promise.resolve(EXEC_HELP)));

    const first = cache.read(CODEX_PATH);
    const second = cache.read(CODEX_PATH);
    await expect.poll(() => runs.length).toBe(2);
    release(HELP);

    await expect(first).resolves.toEqual(await second);
    expect(runs).toEqual([[], ['exec']]);
  });

  it('answers the npm shim siblings a spawn launches in the shim\'s place from one read', async () => {
    const { cache } = cacheReading(realHelp);
    await cache.read('C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd');
    expect(cache.featuresFor('C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.ps1')?.approveForMe).toBe(true);
  });

  it('reports a Codex whose help lacks the flag as lacking it', async () => {
    const { cache } = cacheReading(async (subcommand) => withoutFlagLine(await realHelp(subcommand)));
    await expect(cache.read(CODEX_PATH)).resolves.toEqual({ modelOverride: true, approveForMe: false, execApproveForMe: false });
  });

  it('keeps nothing from a read that failed, and asks again', async () => {
    let fail = true;
    const { cache } = cacheReading(async (subcommand) => {
      if (fail) throw new Error('codex did not answer');
      return realHelp(subcommand);
    });

    await expect(cache.read(CODEX_PATH)).rejects.toThrow('codex did not answer');
    expect(cache.featuresFor(CODEX_PATH)).toBeNull();

    fail = false;
    await expect(cache.read(CODEX_PATH)).resolves.toMatchObject({ approveForMe: true });
  });

  it('treats an exec help that cannot be read as not listing the flag', async () => {
    const { cache } = cacheReading(async (subcommand) => {
      if (subcommand[0] === 'exec') throw new Error('no exec subcommand');
      return HELP;
    });
    await expect(cache.read(CODEX_PATH)).resolves.toEqual({ modelOverride: true, approveForMe: true, execApproveForMe: false });
  });

  it('runs nothing for a distro whose facts cannot be read', async () => {
    const readHelp = vi.fn(async () => HELP);
    const cache = new CodexHelpFeaturesCache(readHelp, async () => { throw new Error('distro not reachable'); });

    await expect(cache.read('\\\\wsl.localhost\\Gone\\usr\\bin\\codex')).rejects.toThrow('distro not reachable');
    expect(readHelp).not.toHaveBeenCalled();
  });

  it('drops the answer of a read that was running when its binary was replaced', async () => {
    let release: (text: string) => void = () => undefined;
    let topLevelReads = 0;
    const { cache } = cacheReading((subcommand) => {
      if (subcommand[0] === 'exec') return Promise.resolve('');
      topLevelReads += 1;
      return topLevelReads === 1 ? new Promise<string>((resolve) => { release = resolve; }) : Promise.resolve(withoutFlagLine(HELP));
    });

    const stale = cache.read(CODEX_PATH);
    await expect.poll(() => topLevelReads).toBe(1);
    cache.forget(CODEX_PATH);
    release(HELP);
    await stale;

    expect(cache.featuresFor(CODEX_PATH)).toBeNull();
    await expect(cache.read(CODEX_PATH)).resolves.toMatchObject({ approveForMe: false });
  });

  it('settles the unread paths within its bound and never rejects', async () => {
    const { cache } = cacheReading(realHelp);
    await cache.settle([CODEX_PATH], 1_000);
    expect(cache.featuresFor(CODEX_PATH)?.approveForMe).toBe(true);

    const failing = cacheReading(async () => { throw new Error('codex did not answer'); });
    await expect(failing.cache.settle([CODEX_PATH], 1_000)).resolves.toBeUndefined();

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const hung = cacheReading(() => new Promise<string>(() => undefined));
      const settled = hung.cache.settle([CODEX_PATH], 8_000);
      await vi.advanceTimersByTimeAsync(8_000);
      await expect(settled).resolves.toBeUndefined();
      expect(hung.cache.featuresFor(CODEX_PATH)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  describe('on an SSH host', () => {
    function hostPlace(answer: (request: HostCommandRequest) => HostCommandResult): { place: SshCliPlace; sent: HostCommandRequest[] } {
      const sent: HostCommandRequest[] = [];
      const place = {
        kind: 'ssh',
        hostId: 'host-1',
        files: {
          runCommand: async (request: HostCommandRequest): Promise<HostCommandResult> => {
            sent.push(request);
            return answer(request);
          },
        },
      } as unknown as SshCliPlace;
      return { place, sent };
    }

    const ok = (stdout: string): HostCommandResult => ({ code: 0, stdout, stderr: '', timedOut: false });

    it('reads the host\'s own codex once per version it reports', async () => {
      const cache = new CodexHelpFeaturesCache();
      const { place, sent } = hostPlace((request) => ok(request.args[0] === 'exec' ? EXEC_HELP : HELP));

      await cache.readOnHost(place, '0.171.0');
      await cache.readOnHost(place, '0.171.0');

      expect(sent.map((request) => [request.file, ...request.args])).toEqual([['codex', '--help'], ['codex', 'exec', '--help']]);
      expect(cache.featuresForHost('host-1')).toEqual({ modelOverride: true, approveForMe: true, execApproveForMe: true });

      await cache.readOnHost(place, '0.176.0');
      expect(sent).toHaveLength(4);
    });

    it('keeps nothing for a host whose codex did not answer, so its sessions launch as an older Codex\'s', async () => {
      const cache = new CodexHelpFeaturesCache();
      const { place } = hostPlace(() => ({ code: 127, stdout: '', stderr: 'codex: not found', timedOut: false }));

      await expect(cache.readOnHost(place, '0.171.0')).resolves.toBeUndefined();
      expect(cache.featuresForHost('host-1')).toBeNull();
    });

    it('forgets the flags of the version the host had before', async () => {
      const cache = new CodexHelpFeaturesCache();
      let answer: HostCommandResult = ok(HELP);
      const { place } = hostPlace(() => answer);
      await cache.readOnHost(place, '0.171.0');

      answer = { code: null, stdout: '', stderr: '', timedOut: true };
      await cache.readOnHost(place, '0.160.0');

      expect(cache.featuresForHost('host-1')).toBeNull();
    });
  });
});
