/**
 * off-main-exec.ts routes one-shot child processes to the pty host, and
 * host-exec.ts runs them there. Pinned: with no executor the call is the
 * plain `promisify` it replaced; with one, the request carries main's current
 * environment and a budget past the child's own timeout; either way the env
 * goes without Crashpad's pipe name (child-env.ts); a failed child comes
 * back as the Error `promisify` would have thrown; a host that died with the
 * request in hand rejects instead of running the child twice; and the host
 * refuses to launch its own executable.
 *
 * Tier: Unit.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { execFileMock, execMock } = vi.hoisted(() => ({ execFileMock: vi.fn(), execMock: vi.fn() }));
vi.mock('node:child_process', () => ({
  exec: execMock,
  execFile: execFileMock,
}));

import { setSyncSpanLabelSink } from '../../src/main/diagnostics/event-loop-lag';
import { execFileAsync, setOffMainExecutor, type OffMainExecutor } from '../../src/main/utility-process/off-main-exec';
import { launchesOwnBinary, leadingExecutable, ownExecutables, runHostExec, setMainExecutable, spawnSpanLabel } from '../../src/main/pty/host/host-exec';
import type { HostExecRequest } from '../../src/main/pty/host/protocol';

afterEach(() => {
  setOffMainExecutor(null);
  execFileMock.mockReset();
  execMock.mockReset();
});

describe('off-main-exec', () => {
  it('runs locally, with the caller\'s options, when no executor is registered', async () => {
    execFileMock.mockImplementation((_file: string, _args: string[], _options: object, callback: (error: Error | null, output: { stdout: string; stderr: string }) => void) => {
      callback(null, { stdout: 'local', stderr: '' });
    });
    await expect(execFileAsync('git', ['status'], { cwd: '/mock/repo' })).resolves.toEqual({ stdout: 'local', stderr: '' });
    // Read field by field: the options carry main's whole env, which a failed
    // match on the raw call would print.
    const [file, args, options] = execFileMock.mock.calls[0] as [string, string[], { cwd?: string }];
    expect([file, args, options.cwd]).toEqual(['git', ['status'], '/mock/repo']);
  });

  describe('Crashpad\'s pipe name', () => {
    const pipeKey = 'CHROME_CRASHPAD_PIPE_NAME';
    let savedHostValue: string | undefined;

    beforeEach(() => {
      savedHostValue = process.env[pipeKey];
      process.env[pipeKey] = '\\\\.\\pipe\\crashpad_1234_ABCDEFGHIJKLMNOP';
    });

    afterEach(() => {
      if (savedHostValue === undefined) delete process.env[pipeKey];
      else process.env[pipeKey] = savedHostValue;
    });

    it('never reaches a local child, inherited or supplied', async () => {
      execFileMock.mockImplementation((_file: string, _args: string[], _options: object, callback: (error: Error | null, output: { stdout: string; stderr: string }) => void) => {
        callback(null, { stdout: '', stderr: '' });
      });
      await execFileAsync('git', ['status']);
      await execFileAsync('git', ['status'], { env: { [pipeKey]: 'supplied', PATH: '/bin' } });

      const environments = execFileMock.mock.calls.map((call) => (call[2] as { env: NodeJS.ProcessEnv }).env);
      expect(environments[0][pipeKey]).toBeUndefined();
      expect(environments[1]).toEqual({ PATH: '/bin' });
      expect(process.env[pipeKey]).toBeDefined();
    });

    it('never reaches the host with a request', async () => {
      const executor = vi.fn<OffMainExecutor>(async () => ({ ok: true, stdout: '', stderr: '' }));
      setOffMainExecutor(executor);
      await execFileAsync('git', ['status']);
      expect(executor.mock.calls[0][0].options.env?.[pipeKey]).toBeUndefined();
    });
  });

  it('sends the request to the executor with main\'s environment and a budget past the child\'s timeout', async () => {
    const executor = vi.fn<OffMainExecutor>(async () => ({ ok: true, stdout: 'from host', stderr: '' }));
    setOffMainExecutor(executor);
    process.env.KANGENTIC_OFF_MAIN_EXEC_PROBE = 'set-after-fork';
    try {
      await expect(execFileAsync('gh', ['auth', 'status'], { timeout: 4000 })).resolves.toEqual({ stdout: 'from host', stderr: '' });
    } finally {
      delete process.env.KANGENTIC_OFF_MAIN_EXEC_PROBE;
    }
    const [request, budgetMs] = executor.mock.calls[0];
    expect(request).toMatchObject({ kind: 'execFile', file: 'gh', args: ['auth', 'status'], options: { timeout: 4000 } });
    expect(request.options.env?.KANGENTIC_OFF_MAIN_EXEC_PROBE).toBe('set-after-fork');
    expect(budgetMs).toBe(9000);
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it('rejects a failed child with the Error promisify would have thrown', async () => {
    setOffMainExecutor(async () => ({
      ok: false,
      error: { message: 'Command failed: git rev-parse', exitCode: 128, killed: false, signal: null, stdout: '', stderr: 'fatal: not a git repository', cmd: 'git rev-parse' },
    }));
    await expect(execFileAsync('git', ['rev-parse'])).rejects.toMatchObject({
      message: 'Command failed: git rev-parse',
      code: 128,
      stderr: 'fatal: not a git repository',
      killed: false,
    });
  });

  it('rejects, and never runs the child a second time here, when the host died with the request in hand', async () => {
    // The child may already have run in the host: `git branch -D` must not
    // run twice.
    setOffMainExecutor(async () => {
      throw new Error('The pty host exited');
    });
    await expect(execFileAsync('git', ['branch', '-D', 'feature'])).rejects.toThrow('The pty host exited');
    expect(execFileMock).not.toHaveBeenCalled();
  });
});

describe('host-exec', () => {
  const ownExecutable = path.resolve('/mock/Kangentic.exe');

  it('labels a spawn span with the program it starts', () => {
    expect(spawnSpanLabel('cli', 'C:\\Program Files\\Git\\cmd\\git.exe', 'win32')).toBe('cli:spawn:git');
    expect(spawnSpanLabel('cli', 'C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.cmd', 'win32')).toBe('cli:spawn:claude');
    expect(spawnSpanLabel('exec', '/usr/bin/gh', 'linux')).toBe('exec:spawn:gh');
    expect(spawnSpanLabel('cli', '', 'linux')).toBe('cli:spawn');
  });

  it('adds the main-side caller to the label when the request names one', () => {
    expect(spawnSpanLabel('exec', '/usr/bin/git', 'linux', 'getBranchSummary<summarizeBranch')).toBe('exec:spawn:git:getBranchSummary<summarizeBranch');
    expect(spawnSpanLabel('cli', 'git.exe', 'win32', undefined)).toBe('cli:spawn:git');
  });

  describe('the spawn is timed as a span named for the program', () => {
    // The sink hears a span's label as it opens and null as it closes (nothing
    // encloses it here), so the call into node:child_process sits between the two.
    afterEach(() => setSyncSpanLabelSink(null));

    it('times an exec of a command line as exec:spawn:<the command it starts>', async () => {
      const order: Array<string | null> = [];
      setSyncSpanLabelSink((label) => order.push(label));
      execMock.mockImplementation((_command: string, _options: object, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
        order.push('child_process.exec');
        callback(null, 'out', '');
      });

      await expect(runHostExec({ kind: 'exec', command: 'gh pr list --state open', options: {} })).resolves.toEqual({ ok: true, stdout: 'out', stderr: '' });

      expect(order).toEqual(['exec:spawn:gh', 'child_process.exec', null]);
    });

    it('times an execFile as exec:spawn:<its file>', async () => {
      const order: Array<string | null> = [];
      setSyncSpanLabelSink((label) => order.push(label));
      execFileMock.mockImplementation((_file: string, _args: string[], _options: object, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
        order.push('child_process.execFile');
        callback(null, 'out', '');
      });

      await expect(runHostExec({ kind: 'execFile', file: 'git', args: ['status'], options: {} })).resolves.toEqual({ ok: true, stdout: 'out', stderr: '' });

      expect(order).toEqual(['exec:spawn:git', 'child_process.execFile', null]);
    });
  });

  it('recognizes a request to launch the host\'s own executable, by path or by name', () => {
    const byPath: HostExecRequest = { kind: 'execFile', file: ownExecutable, args: [], options: {} };
    const byCommand: HostExecRequest = { kind: 'exec', command: `"${ownExecutable}" --version`, options: {} };
    const byName: HostExecRequest = { kind: 'exec', command: 'kangentic.exe --squirrel', options: {} };
    const unrelated: HostExecRequest = { kind: 'execFile', file: 'git', args: ['status'], options: {} };
    expect(launchesOwnBinary(byPath, ownExecutable)).toBe(true);
    expect(launchesOwnBinary(byCommand, ownExecutable)).toBe(true);
    expect(launchesOwnBinary(byName, ownExecutable)).toBe(true);
    expect(launchesOwnBinary(unrelated, ownExecutable)).toBe(false);
  });

  it('does not refuse a command whose path merely contains the app\'s name, only one that starts the app\'s own binary', () => {
    // A build whose binary is `kangentic`, and a probe of another CLI that sits
    // in a folder named for the app. The path contains the app's name; the
    // command does not start the app. Forward slashes are fine on every platform.
    const appBinary = '/opt/Kangentic/kangentic';
    const command = (commandLine: string): HostExecRequest => ({ kind: 'exec', command: commandLine, options: {} });

    expect(launchesOwnBinary(command('"/opt/kangentic/bin/codex" --version'), appBinary)).toBe(false);
    expect(launchesOwnBinary(command('/opt/kangentic/bin/codex --version'), appBinary)).toBe(false);
    expect(launchesOwnBinary({ kind: 'execFile', file: '/opt/kangentic/bin/codex', args: ['--version'], options: {} }, appBinary)).toBe(false);

    // What stays refused: the binary by its path (quoted or not), and by its
    // name from any folder or from the PATH.
    expect(launchesOwnBinary(command('"/opt/Kangentic/kangentic" --version'), appBinary)).toBe(true);
    expect(launchesOwnBinary(command('/opt/Kangentic/kangentic --version'), appBinary)).toBe(true);
    expect(launchesOwnBinary(command('kangentic --help'), appBinary)).toBe(true);
    expect(launchesOwnBinary(command('"/usr/local/bin/Kangentic" --help'), appBinary)).toBe(true);
    expect(launchesOwnBinary({ kind: 'execFile', file: '/opt/Kangentic/kangentic', args: [], options: {} }, appBinary)).toBe(true);
  });

  describe('an execFile of a bare name', () => {
    // A bare name has no directory, so the OS finds it on PATH: it can launch
    // the app's own binary as surely as its path does. A path is compared only
    // as a path, so another program that shares the app's name is not refused.
    const appBinary = '/opt/Kangentic/kangentic';
    const execFileOf = (file: string): HostExecRequest => ({ kind: 'execFile', file, args: ['--version'], options: {} });

    it('is refused when its name is the app\'s, whatever its case or a trailing .exe', () => {
      // Red-green: before the bare-name clause an execFile was compared by path
      // only. `path.resolve('kangentic')` is a file in the working directory, not
      // the app's binary, so each of these was allowed through.
      expect(launchesOwnBinary(execFileOf('kangentic'), appBinary)).toBe(true);
      expect(launchesOwnBinary(execFileOf('Kangentic'), appBinary)).toBe(true);
      expect(launchesOwnBinary(execFileOf('kangentic.exe'), appBinary)).toBe(true);
    });

    it('is refused when its name is any one of the executables compared, so main\'s counts as well as the host\'s', () => {
      // On macOS the host's own execPath is the Helper, and main's is the app.
      const helperBinary = '/opt/Kangentic.app/Contents/Frameworks/Kangentic Helper';
      expect(launchesOwnBinary(execFileOf('kangentic'), [helperBinary, appBinary])).toBe(true);
      expect(launchesOwnBinary(execFileOf('kangentic'), [helperBinary])).toBe(false);
    });

    it('is allowed when its name is another program\'s', () => {
      expect(launchesOwnBinary(execFileOf('codex'), appBinary)).toBe(false);
      expect(launchesOwnBinary(execFileOf('git'), appBinary)).toBe(false);
    });

    it('does not reach a path with a directory by its name: a different path with the same name is another program', () => {
      // Guards the clause from widening to every execFile whose basename matches.
      expect(launchesOwnBinary(execFileOf('/usr/bin/kangentic'), appBinary)).toBe(false);
      expect(launchesOwnBinary(execFileOf('/opt/kangentic/bin/kangentic'), appBinary)).toBe(false);
      // The same path is still refused, as a path.
      expect(launchesOwnBinary(execFileOf(appBinary), appBinary)).toBe(true);
    });

    // Compared as Windows paths on every platform, through the platform
    // argument, so CI's Linux runner checks the Windows forms too.
    it('does not reach a Windows path with a directory by its name', () => {
      const windowsBinary = 'C:\\Program Files\\Kangentic\\Kangentic.exe';
      expect(launchesOwnBinary(execFileOf('C:\\Other\\Kangentic.exe'), windowsBinary, 'win32')).toBe(false);
      expect(launchesOwnBinary(execFileOf(windowsBinary), windowsBinary, 'win32')).toBe(true);
      expect(launchesOwnBinary(execFileOf('c:\\program files\\kangentic\\KANGENTIC.EXE'), windowsBinary, 'win32')).toBe(true);
      expect(launchesOwnBinary(execFileOf('Kangentic'), windowsBinary, 'win32')).toBe(true);
    });
  });

  describe('an execFile of an absolute path that leaves off the .exe', () => {
    // Windows runs `...\Kangentic` as `...\Kangentic.exe`, so the extensionless
    // path starts the app as surely as the full one. Anywhere else `.exe` is part
    // of a file's name, and `kangentic` is another file than `kangentic.exe`.
    // Both run on every platform, through the platform argument.
    const execFileOf = (file: string): HostExecRequest => ({ kind: 'execFile', file, args: ['--version'], options: {} });

    // The path branch alone decides these: an absolute path is never compared by
    // name, so a name match cannot be what refuses the first one.
    //
    // Red-green: drop the `.exe` strip from `normalize` in `isSameExecutable`
    // (host-exec.ts). The two paths then differ by their extension, the
    // candidate does not exist to read a real path from, and the first assertion
    // reads false.
    it('refuses it on Windows as the same path, and still allows the same name in another folder', () => {
      const windowsBinary = 'C:\\Program Files\\Kangentic\\Kangentic.exe';

      expect(launchesOwnBinary(execFileOf('C:\\Program Files\\Kangentic\\Kangentic'), windowsBinary, 'win32')).toBe(true);
      // The control: a different folder is another program, as an absolute path.
      expect(launchesOwnBinary(execFileOf('C:\\Other\\Kangentic'), windowsBinary, 'win32')).toBe(false);
    });

    // Red-green: strip `.exe` on every platform and the Linux file is refused as
    // if it were the Windows binary, so the first assertion reads true.
    it('does not on Linux, where kangentic and kangentic.exe are two files', () => {
      const linuxBinary = '/opt/Kangentic/kangentic.exe';

      expect(launchesOwnBinary(execFileOf('/opt/Kangentic/kangentic'), linuxBinary, 'linux')).toBe(false);
      // The control: the candidate's own path is still refused, so the check ran.
      expect(launchesOwnBinary(execFileOf('/opt/Kangentic/kangentic.exe'), linuxBinary, 'linux')).toBe(true);
    });
  });

  describe('an execFile of a relative path', () => {
    // A relative path starts from the CHILD's working directory, not this
    // process's, so resolving it here names a file the child never runs. It is
    // compared by name, as a bare name is. Each platform's forms run on every
    // platform, through the platform argument.
    const execFileOf = (file: string): HostExecRequest => ({ kind: 'execFile', file, args: ['--version'], options: {} });

    // Red-green: compare a relative path as a path again (`bareName`, true only
    // when `basename(file) === file`). `./kangentic` then resolves against this
    // process's directory, which is not `/opt/Kangentic`, and every assertion
    // below reads false: the app's own binary starts through a relative path.
    it('is refused when its name is the app\'s, from whatever directory it names', () => {
      const linuxBinary = '/opt/Kangentic/kangentic';
      expect(launchesOwnBinary(execFileOf('./kangentic'), linuxBinary, 'linux')).toBe(true);
      expect(launchesOwnBinary(execFileOf('../bin/kangentic'), linuxBinary, 'linux')).toBe(true);
      expect(launchesOwnBinary(execFileOf('bin/kangentic'), linuxBinary, 'linux')).toBe(true);

      const windowsBinary = 'C:\\Program Files\\Kangentic\\Kangentic.exe';
      expect(launchesOwnBinary(execFileOf('./Kangentic.exe'), windowsBinary, 'win32')).toBe(true);
      expect(launchesOwnBinary(execFileOf('..\\Kangentic.exe'), windowsBinary, 'win32')).toBe(true);
      expect(launchesOwnBinary(execFileOf('.\\kangentic'), windowsBinary, 'win32')).toBe(true);
    });

    it('is allowed when its name is another program\'s, even from a directory named for the app', () => {
      const linuxBinary = '/opt/Kangentic/kangentic';
      expect(launchesOwnBinary(execFileOf('./codex'), linuxBinary, 'linux')).toBe(false);
      expect(launchesOwnBinary(execFileOf('./kangentic/codex'), linuxBinary, 'linux')).toBe(false);

      const windowsBinary = 'C:\\Program Files\\Kangentic\\Kangentic.exe';
      expect(launchesOwnBinary(execFileOf('.\\codex.exe'), windowsBinary, 'win32')).toBe(false);
      expect(launchesOwnBinary(execFileOf('..\\Kangentic\\codex.exe'), windowsBinary, 'win32')).toBe(false);
    });
  });

  describe('a path that names the app\'s binary another way', () => {
    const execFileOf = (file: string): HostExecRequest => ({ kind: 'execFile', file, args: ['--version'], options: {} });

    // macOS's default file system ignores case, as Windows does, so a path in
    // another case is the same binary there and another file on Linux.
    // Red-green: fold case on Windows only and the darwin assertion fails.
    it('compares a path without case on macOS, and with it on Linux', () => {
      const appBinary = '/Applications/Kangentic.app/Contents/MacOS/Kangentic';
      const otherCase = '/applications/kangentic.app/Contents/MacOS/Kangentic';
      expect(launchesOwnBinary(execFileOf(otherCase), appBinary, 'darwin')).toBe(true);
      expect(launchesOwnBinary(execFileOf(otherCase), appBinary, 'linux')).toBe(false);
    });

    // A link to the app's binary (an install link like `/usr/bin/kangentic`)
    // starts the app as surely as its own path. Symlinks need privileges on
    // Windows, so this runs on POSIX, which CI's runner is.
    // Red-green: drop the real-path compare in `isSameExecutable` and the link
    // is allowed through.
    it.skipIf(process.platform === 'win32')('refuses a link whose target is the app\'s binary, and allows a link to another program', () => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'own-executable-'));
      try {
        const appBinary = path.join(directory, 'Kangentic');
        const otherBinary = path.join(directory, 'codex');
        fs.writeFileSync(appBinary, '');
        fs.writeFileSync(otherBinary, '');
        const appLink = path.join(directory, 'app-link');
        const otherLink = path.join(directory, 'other-link');
        fs.symlinkSync(appBinary, appLink);
        fs.symlinkSync(otherBinary, otherLink);

        expect(launchesOwnBinary(execFileOf(appLink), appBinary)).toBe(true);
        expect(launchesOwnBinary(execFileOf(otherLink), appBinary)).toBe(false);
      } finally {
        fs.rmSync(directory, { recursive: true, force: true });
      }
    });

    // A bare name is found on PATH, and compared by name. A real-path read of it
    // would resolve it against the working directory instead, so a file there
    // linked to the app's binary would refuse an unrelated command. POSIX only,
    // for the link test's reason above.
    // Red-green: drop the bare-name guard in `lazyRealPath` and both bare-name
    // assertions are refused.
    it.skipIf(process.platform === 'win32')('never reads a bare name\'s real path, which would resolve it against the working directory', () => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'own-executable-bare-'));
      const originalWorkingDirectory = process.cwd();
      try {
        const appBinary = path.join(directory, 'Kangentic');
        fs.writeFileSync(appBinary, '');
        const helperLink = path.join(directory, 'helper');
        fs.symlinkSync(appBinary, helperLink);
        process.chdir(directory);

        expect(launchesOwnBinary(execFileOf('helper'), appBinary)).toBe(false);
        expect(launchesOwnBinary({ kind: 'exec', command: 'helper --version', options: {} }, appBinary)).toBe(false);
        // The same link by its path is still read, and refused.
        expect(launchesOwnBinary(execFileOf(helperLink), appBinary)).toBe(true);
      } finally {
        process.chdir(originalWorkingDirectory);
        fs.rmSync(directory, { recursive: true, force: true });
      }
    });
  });

  // The link check reads real paths off this machine's file system, through the
  // native read (`realpathSync.native`, which also expands a Windows 8.3 short
  // name). What it reads, and how often, is its cost in the host: every one-shot
  // exec pays these reads synchronously. The reads are observed on the native
  // function itself, so these run on every platform and need no link privilege.
  //
  // A candidate's real path is kept for the run (`realExecutables`), so each test
  // makes its own files: a path an earlier test used would not be read again.
  describe('the real-path reads of the own-executable check', () => {
    const execFileOf = (file: string): HostExecRequest => ({ kind: 'execFile', file, args: ['--version'], options: {} });
    const execOf = (file: string): HostExecRequest => ({ kind: 'exec', command: `"${file}" --version`, options: {} });

    /** Empty files in a fresh folder, by name, and the folder's cleanup. */
    function filesIn(names: string[]): { paths: string[]; remove: () => void } {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'own-executable-reads-'));
      const paths = names.map((name) => {
        const file = path.join(directory, name);
        fs.writeFileSync(file, '');
        return file;
      });
      return { paths, remove: () => fs.rmSync(directory, { recursive: true, force: true }) };
    }

    const readsOf = (spy: { mock: { calls: unknown[][] } }, file: string): number => (
      spy.mock.calls.filter(([argument]) => argument === file).length
    );

    // Two executables are compared (this process's and main's), and the request's
    // real path is the same for both, so it is read once. Both candidates must
    // exist: one that cannot be read ends its comparison before the request is
    // read at all, which would let a count of 0 or 1 pass for the wrong reason.
    //
    // Red-green, two ways. Read the request inside `isSameExecutable` for each
    // candidate (`realPathOf(file)` where it takes `realFileOf()`) and its count is
    // 2. Read with plain `realpathSync` instead of `.native` and the counts are 0,
    // so the 8.3 expansion is lost without this noticing otherwise.
    it.each([
      ['an execFile of a path', execFileOf],
      ['an exec of a command line starting with a path', execOf],
    ])('reads the real path of %s once, however many executables it is compared with', (_label, requestOf) => {
      const { paths: [appBinary, mainBinary, requested], remove } = filesIn(['Kangentic', 'Kangentic-main', 'helper-tool']);
      const reads = vi.spyOn(fs.realpathSync, 'native');
      try {
        expect(launchesOwnBinary(requestOf(requested), [appBinary, mainBinary])).toBe(false);

        // Both candidates were compared, each read once.
        expect(readsOf(reads, appBinary)).toBe(1);
        expect(readsOf(reads, mainBinary)).toBe(1);
        expect(readsOf(reads, requested)).toBe(1);
      } finally {
        reads.mockRestore();
        remove();
      }
    });

    // A bare name is found on PATH and a relative path from the CHILD's working
    // directory, so a read here would resolve either against this process's own.
    // Neither is read, whatever the platform, and both are compared by name. The
    // absolute path in the same run is read, which shows the spy sees reads and the
    // candidates' reads show the comparison got as far as the link check.
    //
    // Red-green: restore the old guard in `lazyRealPath` (`basename(file) === file`,
    // a bare name only) and `./helper-tool` and `../bin/helper-tool` are read.
    it.each([
      ['an execFile', execFileOf],
      // A name is written as typed, a full path in quotes.
      ['an exec', (file: string): HostExecRequest => ({ kind: 'exec', command: `${path.isAbsolute(file) ? `"${file}"` : file} --version`, options: {} })],
    ])('reads no real path for a bare name or a relative path in %s', (_label, requestOf) => {
      const { paths: [appBinary, mainBinary, absolute], remove } = filesIn(['Kangentic', 'Kangentic-main', 'helper-tool']);
      const reads = vi.spyOn(fs.realpathSync, 'native');
      try {
        for (const name of ['helper-tool', './helper-tool', '../bin/helper-tool']) {
          expect(launchesOwnBinary(requestOf(name), [appBinary, mainBinary])).toBe(false);
          expect(readsOf(reads, name), `a read of ${name}`).toBe(0);
        }
        expect(readsOf(reads, appBinary)).toBeGreaterThan(0);

        expect(launchesOwnBinary(requestOf(absolute), [appBinary, mainBinary])).toBe(false);
        expect(readsOf(reads, absolute)).toBe(1);
      } finally {
        reads.mockRestore();
        remove();
      }
    });

    // A read that fails is not kept: the candidate may simply not exist yet (an
    // install link written after the host started), and a kept failure would turn
    // the link check off for it until the host restarts. The request goes through a
    // directory link, so only the real-path compare can match it to the candidate.
    // A directory link (`junction`) needs no privilege on Windows, and is a plain
    // symbolic link elsewhere.
    //
    // Red-green: keep a failed read again (`realExecutables.set(candidate, null)` on
    // a null read, and treat a kept null as the answer) and the second assertion
    // reads false.
    it('checks a candidate that did not exist the first time it was compared', () => {
      const targetDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'own-executable-target-'));
      const linkParent = fs.mkdtempSync(path.join(os.tmpdir(), 'own-executable-link-'));
      try {
        const linkDirectory = path.join(linkParent, 'bin');
        fs.symlinkSync(targetDirectory, linkDirectory, 'junction');
        const candidate = path.join(targetDirectory, 'Kangentic');
        const requested = path.join(linkDirectory, 'Kangentic');

        // Nothing is there to read yet, so there is nothing to match.
        expect(launchesOwnBinary(execFileOf(requested), candidate)).toBe(false);

        fs.writeFileSync(candidate, '');

        expect(launchesOwnBinary(execFileOf(requested), candidate)).toBe(true);
      } finally {
        fs.rmSync(linkParent, { recursive: true, force: true });
        fs.rmSync(targetDirectory, { recursive: true, force: true });
      }
    });
  });

  describe('a POSIX shell command line and a Windows executable name', () => {
    const command = (commandLine: string): HostExecRequest => ({ kind: 'exec', command: commandLine, options: {} });

    it('reads a single-quoted leading path, the form `quoteArg` writes for a POSIX shell', () => {
      const appBinary = '/opt/Kangentic/kangentic';

      // Red-green: before the single-quote branch the leading word was
      // `'/opt/Kangentic/kangentic'` with its quotes, whose name is not the app's,
      // so the app's own binary was allowed through.
      expect(launchesOwnBinary(command("'/opt/Kangentic/kangentic' --version"), appBinary)).toBe(true);
      // Red-green: a space in the folder cut the leading word at `'/opt/Kangentic`,
      // whose name is the app's, so another CLI under that folder was refused.
      expect(launchesOwnBinary(command("'/opt/Kangentic app/bin/codex' --version"), appBinary)).toBe(false);
      // A probe of another CLI in a folder named for the app is still allowed.
      // This one held before the branch too (the quotes made it miss); it guards
      // the branch against matching on the directory.
      expect(launchesOwnBinary(command("'/opt/kangentic/bin/codex' --version"), appBinary)).toBe(false);
    });

    // `quoteArg` (src/main/shared/paths.ts) writes an apostrophe inside a POSIX path as
    // `'\''`: close the quote, an escaped apostrophe, reopen it. These are plain
    // strings and forward-slash paths, so they run on every platform.
    //
    // Red-green, two lines of `leadingExecutable`. Take the escape out of the
    // regex (`'([^']*)'`, what it was) and the leading word is `/opt/o`, the
    // direct assertions fail, and the app's own binary is allowed through, so
    // the `launchesOwnBinary` assertions fail with them. Keep the regex and drop
    // the `.replace(/'\\''/g, "'")`: the word keeps its `'\''`, the path no
    // longer reads `/opt/o'brien/Kangentic`, and the direct assertions fail. The
    // second binary has the apostrophe in its NAME, which is the case a refusal
    // by name cannot rescue: only the decoded path matches it.
    it('reads the apostrophe `quoteArg` escapes inside a single-quoted leading path, so the app\'s own binary is still refused', () => {
      const directoryBinary = "/opt/o'brien/Kangentic";
      const nameBinary = "/opt/Kangentic/o'brien";

      expect(leadingExecutable("'/opt/o'\\''brien/Kangentic' --version")).toBe(directoryBinary);
      expect(launchesOwnBinary(command("'/opt/o'\\''brien/Kangentic' --version"), directoryBinary)).toBe(true);
      expect(leadingExecutable("'/opt/Kangentic/o'\\''brien' --version")).toBe(nameBinary);
      expect(launchesOwnBinary(command("'/opt/Kangentic/o'\\''brien' --version"), nameBinary)).toBe(true);
      // Another program in the same folder is still allowed.
      expect(launchesOwnBinary(command("'/opt/o'\\''brien/codex' --version"), directoryBinary)).toBe(false);
    });

    // Control for the test above: the escape is read, and nothing wider. Two
    // single-quoted words are the first word and an argument, not one word with
    // a quote in it, so a pattern that runs to the LAST quote (`'(.*)'`) fails
    // here: it reads `/opt/a' 'b`, and a binary named in the second word would
    // read as the first.
    it('stops at the closing quote of the leading word when the next word is quoted too', () => {
      const appBinary = '/opt/Kangentic/kangentic';

      expect(leadingExecutable("'/opt/a' 'b'")).toBe('/opt/a');
      expect(leadingExecutable("'/opt/a' '/opt/Kangentic/kangentic' --version")).toBe('/opt/a');
      expect(launchesOwnBinary(command("'/opt/a' '/opt/Kangentic/kangentic' --version"), appBinary)).toBe(false);
    });

    it('compares names with a trailing .exe stripped, so the extensionless name cmd resolves through PATHEXT is refused', () => {
      // Red-green: before the strip, `Kangentic` never matched a candidate named
      // `Kangentic.exe`, so the app's own binary was allowed through by that name.
      const appBinary = '/opt/Kangentic/Kangentic.exe';

      expect(launchesOwnBinary(command('"/opt/Kangentic/Kangentic" --version'), appBinary)).toBe(true);
      expect(launchesOwnBinary(command('Kangentic --help'), appBinary)).toBe(true);
      expect(launchesOwnBinary(command('kangentic.exe --help'), appBinary)).toBe(true);
      expect(launchesOwnBinary(command('"/opt/Kangentic/bin/codex.exe" --version'), appBinary)).toBe(false);
    });

    // Compared as Windows paths on every platform, through the platform
    // argument, so CI's Linux runner checks the Windows forms too.
    it('compares a Windows executable name with its .exe stripped', () => {
      const appBinary = 'C:\\Program Files\\Kangentic\\Kangentic.exe';

      expect(launchesOwnBinary(command('"C:\\Program Files\\Kangentic\\Kangentic" --version'), appBinary, 'win32')).toBe(true);
      expect(launchesOwnBinary(command('Kangentic --help'), appBinary, 'win32')).toBe(true);
      expect(launchesOwnBinary(command('"C:\\Program Files\\Kangentic\\bin\\codex" --version'), appBinary, 'win32')).toBe(false);
    });
  });

  it('refuses to launch its own executable without spawning', async () => {
    const result = await runHostExec({ kind: 'execFile', file: process.execPath, args: ['--version'], options: {} });
    expect(result.ok).toBe(false);
    expect(execFileMock).not.toHaveBeenCalled();
  });

  describe('main\'s executable, as reported in the host\'s init', () => {
    // On macOS a utility process runs from the app's Helper bundle, so the
    // host's own execPath is never the app binary a request names. Main
    // reports its own in init (`setMainExecutable`).
    const mainBinary = path.resolve('/mock/Kangentic.app/Contents/MacOS/Kangentic');
    afterEach(() => setMainExecutable(undefined));

    it('refuses main\'s executable too, by path and by name, without spawning', async () => {
      setMainExecutable(mainBinary);
      expect(ownExecutables()).toEqual([process.execPath, mainBinary]);
      // Red-green: before main reported its executable, only the host's own
      // execPath was compared, and these were allowed.
      expect(launchesOwnBinary({ kind: 'execFile', file: mainBinary, args: [], options: {} })).toBe(true);
      expect(launchesOwnBinary({ kind: 'exec', command: `"${mainBinary}" --version`, options: {} })).toBe(true);
      const result = await runHostExec({ kind: 'execFile', file: mainBinary, args: ['--version'], options: {} });
      expect(result.ok).toBe(false);
      expect(execFileMock).not.toHaveBeenCalled();
    });

    it('still runs an unrelated command, and with nothing reported compares only its own', () => {
      setMainExecutable(mainBinary);
      expect(launchesOwnBinary({ kind: 'execFile', file: 'git', args: ['status'], options: {} })).toBe(false);
      setMainExecutable(undefined);
      expect(ownExecutables()).toEqual([process.execPath]);
      expect(launchesOwnBinary({ kind: 'execFile', file: mainBinary, args: [], options: {} })).toBe(false);
    });
  });

  it('maps a failed child to its exit code, streams and command', async () => {
    execFileMock.mockImplementation((_file: string, _args: string[], _options: object, callback: (error: Error & { code?: number; cmd?: string } | null, stdout: string, stderr: string) => void) => {
      callback(Object.assign(new Error('Command failed: git x'), { code: 1, cmd: 'git x', killed: false }), 'partial', 'boom');
    });
    const result = await runHostExec({ kind: 'execFile', file: 'git', args: ['x'], options: {} });
    expect(result).toEqual({
      ok: false,
      error: expect.objectContaining({ message: 'Command failed: git x', exitCode: 1, stdout: 'partial', stderr: 'boom', cmd: 'git x', killed: false }),
    });
  });
});
