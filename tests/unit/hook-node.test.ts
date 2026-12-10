/**
 * The lookup that puts a login shell's `node` on main's PATH, so the hooks of a
 * node-hook adapter find it (Sentry DESKTOP-76, #1021). A Claude started from
 * Windows PowerShell 5.1 runs its hooks in a non-login Git Bash, and a node that
 * only the bash profile adds is missing there: no hook ran, and Kangentic never
 * learned the agent started.
 *
 * The unit cases drive `resolveHookNodeWith` with each dependency replaced. The
 * Windows block runs the real chain: a profile-only node, the real lookup through
 * Git for Windows' own bash, `buildSpawnEnv`, then PowerShell 5.1 starting a
 * non-login `bash.exe -c "node ..."`, the shape Claude runs each hook in.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { whichMock } = vi.hoisted(() => ({ whichMock: vi.fn<(program: string) => Promise<string | null>>() }));
vi.mock('which', () => ({ default: (program: string) => whichMock(program) }));

import {
  awaitHookNode,
  defaultHookNodeDependencies,
  hookNodeStateNow,
  nodePathFromLoginShellOutput,
  resetHookNodeForTests,
  resolveHookNode,
  resolveHookNodeWith,
  type HookNodeDependencies,
} from '../../src/main/agent/shared/hook-node';
import { awaitMcpRelayState } from '../../src/main/agent/shared/kangentic-mcp-server';
import { gitForWindowsBinCandidates, pathKeyOf, windowsPathFolders } from '../../src/main/agent/shared/git-for-windows';
import { buildSpawnEnv } from '../../src/main/pty/spawn/pty-spawn';

const GIT_CMD = 'C:\\Program Files\\Git\\cmd';
const GIT_BASH = 'C:\\Program Files\\Git\\bin\\bash.exe';
const PROFILE_NODE = 'C:\\Users\\dev\\.nvm\\v24\\node.exe';

function loginShellOutput(nodePath: string): string {
  return `profile banner\n___KANGENTIC_NODE_BEGIN___${nodePath}\n___KANGENTIC_NODE_END___`;
}

function fakeDependencies(overrides: Partial<HookNodeDependencies> = {}): HookNodeDependencies & { runFile: ReturnType<typeof vi.fn> } {
  const files = new Set([path.win32.join(GIT_CMD, 'git.exe'), GIT_BASH, PROFILE_NODE]);
  const runFile = vi.fn(async () => loginShellOutput(PROFILE_NODE));
  return {
    platform: 'win32',
    environment: { Path: `C:\\Windows\\System32;${GIT_CMD}` },
    findOnPath: async () => null,
    runFile,
    exists: (filePath) => files.has(filePath),
    ...overrides,
  } as HookNodeDependencies & { runFile: ReturnType<typeof vi.fn> };
}

describe('resolveHookNodeWith', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('answers yes and starts no shell when node is already on PATH', async () => {
    const dependencies = fakeDependencies({ findOnPath: async () => 'C:\\Program Files\\nodejs\\node.exe' });
    expect(await resolveHookNodeWith(dependencies)).toBe('yes');
    expect(dependencies.runFile).not.toHaveBeenCalled();
  });

  it('asks Git for Windows\' own bash for a login shell, and appends the folder of the node it names', async () => {
    const dependencies = fakeDependencies();
    expect(await resolveHookNodeWith(dependencies)).toBe('login_shell');
    expect(dependencies.runFile).toHaveBeenCalledWith(GIT_BASH, ['-ilc', expect.stringContaining('type -P node')], 10_000);
    // Appended, never prepended, so nothing the user already resolves moves.
    expect(dependencies.environment.Path).toBe(`C:\\Windows\\System32;${GIT_CMD};C:\\Users\\dev\\.nvm\\v24`);
  });

  it('adds nothing when the folder is already on PATH under another case', async () => {
    const dependencies = fakeDependencies({ environment: { Path: `${GIT_CMD};c:\\users\\dev\\.nvm\\v24;` } });
    expect(await resolveHookNodeWith(dependencies)).toBe('login_shell');
    expect(dependencies.environment.Path).toBe(`${GIT_CMD};c:\\users\\dev\\.nvm\\v24;`);
  });

  it('drops the trailing semicolons of a PATH before it appends the folder', async () => {
    const dependencies = fakeDependencies({ environment: { Path: `C:\\Windows\\System32;${GIT_CMD};;` } });
    expect(await resolveHookNodeWith(dependencies)).toBe('login_shell');
    expect(dependencies.environment.Path).toBe(`C:\\Windows\\System32;${GIT_CMD};C:\\Users\\dev\\.nvm\\v24`);
  });

  it.each([
    { name: 'no PATH at all', environment: {} },
    { name: 'an empty PATH', environment: { Path: '' } },
  ])('sets exactly the folder when the environment has $name', async ({ environment }) => {
    // Git for Windows is found through ProgramFiles here, since no PATH names it.
    const dependencies = fakeDependencies({ environment: { ...environment, ProgramFiles: 'C:\\Program Files' } });
    expect(await resolveHookNodeWith(dependencies)).toBe('login_shell');
    expect(dependencies.environment.Path).toBe('C:\\Users\\dev\\.nvm\\v24');
    expect(Object.keys(dependencies.environment).filter((key) => key.toLowerCase() === 'path')).toEqual(['Path']);
  });

  it('appends under PATH when that is how the environment spells it, and adds no second key', async () => {
    const dependencies = fakeDependencies({ environment: { PATH: `C:\\Windows\\System32;${GIT_CMD}` } });
    expect(await resolveHookNodeWith(dependencies)).toBe('login_shell');
    expect(dependencies.environment.PATH).toBe(`C:\\Windows\\System32;${GIT_CMD};C:\\Users\\dev\\.nvm\\v24`);
    expect(Object.keys(dependencies.environment)).toEqual(['PATH']);
  });

  it.each([
    { name: 'prints no markers', output: 'node: not found' },
    { name: 'names no node', output: '___KANGENTIC_NODE_BEGIN______KANGENTIC_NODE_END___' },
    { name: 'names a relative path', output: loginShellOutput('node.exe') },
    { name: 'names a node that does not exist', output: loginShellOutput('C:\\Users\\dev\\gone\\node.exe') },
  ])('answers no and leaves PATH alone when the login shell $name', async ({ output }) => {
    const dependencies = fakeDependencies({ runFile: vi.fn(async () => output) });
    const before = dependencies.environment.Path;
    expect(await resolveHookNodeWith(dependencies)).toBe('no');
    expect(dependencies.environment.Path).toBe(before);
  });

  it('answers no when the login shell fails or overruns its budget', async () => {
    const dependencies = fakeDependencies({ runFile: vi.fn(async () => { throw Object.assign(new Error('timed out'), { killed: true }); }) });
    expect(await resolveHookNodeWith(dependencies)).toBe('no');
  });

  it('answers no without a shell when Git for Windows is not installed', async () => {
    const dependencies = fakeDependencies({ environment: { Path: 'C:\\Windows\\System32' }, exists: () => false });
    expect(await resolveHookNodeWith(dependencies)).toBe('no');
    expect(dependencies.runFile).not.toHaveBeenCalled();
  });

  it('starts no shell with KANGENTIC_SHELL_ENV=off, nor off Windows, where the login PATH is merged at boot', async () => {
    const off = fakeDependencies({ environment: { Path: GIT_CMD, KANGENTIC_SHELL_ENV: 'off' } });
    expect(await resolveHookNodeWith(off)).toBe('no');
    expect(off.runFile).not.toHaveBeenCalled();
    const linux = fakeDependencies({ platform: 'linux' });
    expect(await resolveHookNodeWith(linux)).toBe('no');
    expect(linux.runFile).not.toHaveBeenCalled();
  });

  it('reads the path between the markers, whatever the profile printed around them', () => {
    // Captured stdout of Git for Windows' `bash.exe -ilc` running LOGIN_SHELL_COMMAND on Windows 11:
    // `type -P node` names `/c/Program Files/nodejs/node` with no `.exe`, `cygpath -w` adds it back,
    // and its newline sits before the end marker. The job-control warnings went to stderr.
    const capturedStdout = '___KANGENTIC_NODE_BEGIN___C:\\Program Files\\nodejs\\node.exe\n___KANGENTIC_NODE_END___';
    expect(nodePathFromLoginShellOutput(capturedStdout)).toBe('C:\\Program Files\\nodejs\\node.exe');
    expect(nodePathFromLoginShellOutput(loginShellOutput(PROFILE_NODE))).toBe(PROFILE_NODE);
    expect(nodePathFromLoginShellOutput('___KANGENTIC_NODE_BEGIN___C:\\x\\node.exe')).toBeNull();
  });
});

describe('resolveHookNode', () => {
  beforeEach(() => {
    resetHookNodeForTests();
    whichMock.mockReset();
  });

  afterEach(() => {
    resetHookNodeForTests();
  });

  it('looks once per run, and the spawn stamp reads unknown until it settles', async () => {
    whichMock.mockResolvedValue('C:\\Program Files\\nodejs\\node.exe');
    expect(hookNodeStateNow()).toBe('unknown');
    const first = resolveHookNode();
    expect(resolveHookNode()).toBe(first);
    expect(await first).toBe('yes');
    expect(hookNodeStateNow()).toBe('yes');
    expect(whichMock).toHaveBeenCalledTimes(1);
  });

  it('lets a spawn go after its wait with what is known, while the lookup still runs', async () => {
    whichMock.mockReturnValue(new Promise(() => undefined));
    expect(await awaitHookNode(10)).toBe('unknown');
  });

  it('answers with the lookup\'s own answer when it wins the race, and the settled value at once after', async () => {
    whichMock.mockResolvedValue('C:\\Program Files\\nodejs\\node.exe');
    expect(await awaitHookNode(1000)).toBe('yes');
    expect(await awaitHookNode(0)).toBe('yes');
    expect(whichMock).toHaveBeenCalledTimes(1);
  });

  // A spawn that stopped waiting first would give its session the folder's MCP
  // URL, then read as having its own once the lookup answered.
  it('holds an MCP relay\'s spawn for as long as the lookup may run', async () => {
    vi.useFakeTimers();
    try {
      whichMock.mockReturnValue(new Promise((resolve) => setTimeout(() => resolve('/usr/bin/node'), 10_000)));
      const state = awaitMcpRelayState(null);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await state).toBe('yes');
    } finally {
      vi.useRealTimers();
    }
  });
});

// The real chain on Windows. Linux and macOS merge the login PATH at boot, so the
// gap and the fix are Windows-only.
const gitBash = process.platform === 'win32'
  ? gitForWindowsBinCandidates(process.env, windowsPathFolders(process.env[pathKeyOf(process.env)] ?? ''), fs.existsSync)
    .map((folder) => path.win32.join(folder, 'bash.exe'))
    .find((candidate) => fs.existsSync(candidate))
  : undefined;
const windowsPowerShell = process.env.SystemRoot
  ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  : undefined;
const canRunChain = Boolean(gitBash && windowsPowerShell && fs.existsSync(windowsPowerShell));

describe.skipIf(!canRunChain)('a PowerShell-started hook whose node only the bash profile adds (Windows, real shells)', () => {
  let root: string;
  let nodeFolder: string;
  let savedPath: string | undefined;
  let savedHome: string | undefined;
  let pathKey: string;

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-hook-node-'));
    nodeFolder = path.join(root, 'profile-node');
    fs.mkdirSync(nodeFolder);
    // A real node, found only through the profile.
    fs.copyFileSync(process.execPath, path.join(nodeFolder, 'node.exe'));
    const home = path.join(root, 'home');
    fs.mkdirSync(home);
    // Single-quoted for bash, so a temp folder under a profile named with an apostrophe still reads.
    fs.writeFileSync(path.join(home, '.bash_profile'), `export PATH="$PATH:$(cygpath -u '${nodeFolder.replace(/'/g, "'\\''")}')"\n`);
    fs.writeFileSync(path.join(root, 'mark.js'), 'require("fs").writeFileSync(process.argv[2], "ran");\n');
    fs.writeFileSync(path.join(root, 'run-hook.ps1'), '& $env:HOOK_BASH -c $env:HOOK_COMMAND\nexit $LASTEXITCODE\n');

    // Main's environment as the incident had it: no node on PATH, the profile in HOME.
    pathKey = pathKeyOf(process.env);
    savedPath = process.env[pathKey];
    savedHome = process.env.HOME;
    process.env[pathKey] = windowsPathFolders(savedPath ?? '')
      .filter((folder) => !fs.existsSync(path.join(folder, 'node.exe')))
      .join(';');
    process.env.HOME = home;
  });

  afterEach(() => {
    if (savedPath === undefined) delete process.env[pathKey];
    else process.env[pathKey] = savedPath;
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** Runs the hook as Claude does: PowerShell 5.1, then a non-login Git Bash `-c`, in a session env built from main's. */
  function runHookFromPowerShell(markerName: string): { ran: boolean; stderr: string } {
    const marker = path.join(root, markerName).replace(/\\/g, '/');
    const script = path.join(root, 'mark.js').replace(/\\/g, '/');
    const result = spawnSync(windowsPowerShell as string, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'run-hook.ps1')], {
      env: { ...buildSpawnEnv({}), HOOK_BASH: gitBash as string, HOOK_COMMAND: `node '${script}' '${marker}'` },
      encoding: 'utf8',
      timeout: 30_000,
      windowsHide: true,
    });
    return { ran: fs.existsSync(path.join(root, markerName)), stderr: result.stderr };
  }

  /** The real dependencies, with PATH searched by hand because `which` is mocked in this file. */
  function realDependencies(): HookNodeDependencies {
    return {
      ...defaultHookNodeDependencies(),
      findOnPath: async (program) => windowsPathFolders(process.env[pathKey] ?? '')
        .map((folder) => path.join(folder, `${program}.exe`))
        .find((candidate) => fs.existsSync(candidate)) ?? null,
    };
  }

  it('fails the hook without the lookup, as the incident did', () => {
    const control = runHookFromPowerShell('control');
    expect(control.ran).toBe(false);
    expect(control.stderr).toContain('node: command not found');
  }, 60_000);

  it('runs the hook once the lookup has put the profile\'s node on main\'s PATH', async () => {
    expect(await resolveHookNodeWith(realDependencies())).toBe('login_shell');
    expect(windowsPathFolders(process.env[pathKey] ?? '').at(-1)?.toLowerCase()).toBe(nodeFolder.toLowerCase());
    expect(runHookFromPowerShell('resolved').ran).toBe(true);
  }, 60_000);
});
