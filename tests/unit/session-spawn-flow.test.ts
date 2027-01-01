/**
 * Tests for the caller-owned session ID branch in performSpawn.
 *
 * Scope: lines 207-247 of session-spawn-flow.ts - the new
 * `hasKnownAgentSessionId` flag wired into sessionIdManager.init(), and
 * the sessionHistoryReader.attach() short-circuit for adapters that
 * declare both supportsCallerSessionId and runtime.sessionHistory.
 *
 * Strategy: mock node-pty so no real process is spawned, mock all
 * collaborator modules so the test drives only the unit under test, and
 * stub every SpawnFlowContext field with vi.fn() so call signatures can
 * be asserted precisely.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SpawnFlowContext } from '../../src/main/pty/lifecycle/session-spawn-flow';
import type { SpawnSessionInput } from '../../src/shared/types';
import type { AgentParser } from '../../src/shared/types';

// ---- Module-level mocks (hoisted before the import under test) ----

// Holder so the node-pty mock can hand the captured onExit callback back to
// the "onExit fallback ordering" describe block below (mirrors the harness in
// session-exit-intentional.test.ts). Every other describe block in this file
// never fires it, so capturing it here is purely additive.
const ptyExitHarness = vi.hoisted(() => ({
  onExitCallback: null as ((event: { exitCode: number }) => void) | null,
}));

// Prevent real PTY process from spawning.
vi.mock('node-pty', () => ({
  spawn: vi.fn(() => ({
    onData: vi.fn(),
    onExit: vi.fn((callback: (event: { exitCode: number }) => void) => {
      ptyExitHarness.onExitCallback = callback;
    }),
    write: vi.fn(),
    kill: vi.fn(),
    resize: vi.fn(),
    pid: 999,
  })),
}));

// Stub uuid so the generated session ID is predictable.
vi.mock('uuid', () => ({
  v4: () => 'test-session-uuid-0000-000000000000',
}));

// Stub shutdown guard: spawning is allowed unless a test flips the flag (the
// "shutdown begins during the host round trip" block below). Every flip is
// undone in that block's afterEach, so the rest of the file always spawns.
const shutdownState = vi.hoisted(() => ({ shuttingDown: false }));
vi.mock('../../src/main/shutdown-state', () => ({
  isShuttingDown: () => shutdownState.shuttingDown,
}));

// Stub spawn env/cwd helpers - return safe defaults, no real fs access.
// resolveSpawnCwd is a vi.fn() so write-order tests can override the fixup
// command per-call via mockReturnValueOnce.
vi.mock('../../src/main/pty/spawn/pty-spawn', async (importOriginal) => ({
  // The real set of renderer variables a spawn may set: a WSL spawn lists the
  // ones its env carries in WSLENV (see the renderer-variable tests below).
  SPAWN_SETTABLE_CLAUDE_CODE_KEYS: (await importOriginal<typeof import('../../src/main/pty/spawn/pty-spawn')>()).SPAWN_SETTABLE_CLAUDE_CODE_KEYS,
  AgentCwdMissingError: (await importOriginal<typeof import('../../src/main/pty/spawn/pty-spawn')>()).AgentCwdMissingError,
  resolveShellArgs: (shell: string) => ({ exe: shell, args: [] }),
  // A spy, so a test can read the keys a shim set that the spawn tells it to keep.
  buildSpawnEnv: vi.fn((env: Record<string, string> | undefined) => ({ ...env })),
  resolveSpawnCwd: vi.fn(({ requestedCwd }: { requestedCwd: string }) => ({
    effectiveCwd: requestedCwd,
    cwdFixupCommand: null,
  })),
}));

// Stub spawn-failure-handler - never used in happy-path tests.
vi.mock('../../src/main/pty/spawn/spawn-failure-handler', () => ({
  handleSpawnFailure: vi.fn(),
}));

// Stub adapter lifecycle hooks - no-ops for these tests.
vi.mock('../../src/main/pty/lifecycle/adapter-lifecycle', () => ({
  attachAdapter: vi.fn(),
  disposeAdapterAttachment: vi.fn(),
  removeAdapterHooks: vi.fn(),
}));

// Stub PTY kill helper.
vi.mock('../../src/main/pty/lifecycle/pty-kill', () => ({
  safeKillPty: vi.fn(),
}));

// Stub PR detection.
vi.mock('../../src/main/pr/pr-registry', () => ({
  detectPR: vi.fn(() => null),
}));

// Stub shell path adaptation. adaptCommandForShell is a vi.fn() (default:
// identity) so the cwd-fixup-order tests can override it per-call via
// mockImplementationOnce to prove the fixup command bypasses it (see
// "writes the fixup command RAW" below).
vi.mock('../../src/main/shared/paths', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/shared/paths')>()),
  adaptCommandForShell: vi.fn((cmd: string) => cmd),
  // Default to no prelude so the write-order assertions below stay
  // byte-exact; the dedicated prelude test overrides this with a marker.
  buildSpawnClearPrelude: vi.fn(() => ''),
}));

// The real buildTypedLaunch, watched: one test pins what the spawn hands it.
const buildTypedLaunchSpy = vi.hoisted(() => vi.fn());
// Likewise the real launchRefusal: the remote block pins what the spawn asks it.
const launchRefusalSpy = vi.hoisted(() => vi.fn());
vi.mock('../../src/main/pty/spawn/typed-launch', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/main/pty/spawn/typed-launch')>();
  return {
    ...original,
    buildTypedLaunch: (...callArguments: Parameters<typeof original.buildTypedLaunch>) => {
      buildTypedLaunchSpy(...callArguments);
      return original.buildTypedLaunch(...callArguments);
    },
    launchRefusal: (...callArguments: Parameters<typeof original.launchRefusal>) => {
      launchRefusalSpy(...callArguments);
      return original.launchRefusal(...callArguments);
    },
  };
});

// The real capture-window note, watched: one test pins which spawns take the host's scheduling mark.
const noteCaptureWindowOpenedSpy = vi.hoisted(() => vi.fn());
vi.mock('../../src/main/pty/agent-launch-report', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/main/pty/agent-launch-report')>();
  return {
    ...original,
    noteSessionIdCaptureWindowOpened: (...callArguments: Parameters<typeof original.noteSessionIdCaptureWindowOpened>) => {
      noteCaptureWindowOpenedSpy(...callArguments);
      return original.noteSessionIdCaptureWindowOpened(...callArguments);
    },
  };
});

// The hook-node lookup, answered by each test: a spawn of a node-hook adapter waits on it.
const hookNode = vi.hoisted(() => ({
  awaitHookNode: vi.fn(async (_waitMs: number) => 'yes' as const),
  hookNodeStateNow: vi.fn((): 'yes' | 'login_shell' | 'no' | 'unknown' => 'yes'),
}));
vi.mock('../../src/main/agent/shared/hook-node', () => hookNode);

// ---- Import under test (after all vi.mock hoisting) ----
import { performSpawn, DEFAULT_PTY_COLS, DEFAULT_PTY_ROWS } from '../../src/main/pty/lifecycle/session-spawn-flow';
import { SessionRegistry } from '../../src/main/pty/session-registry';
import { AgentCwdMissingError, buildSpawnEnv, resolveSpawnCwd } from '../../src/main/pty/spawn/pty-spawn';
import { TYPED_LINE_BYTE_BUDGET } from '../../src/main/pty/spawn/typed-launch';
import { AgentBatchShimUnresolvedError } from '../../src/main/pty/spawn/agent-start-refused';
import { handleSpawnFailure } from '../../src/main/pty/spawn/spawn-failure-handler';
import { safeKillPty } from '../../src/main/pty/lifecycle/pty-kill';
import { removeAdapterHooks } from '../../src/main/pty/lifecycle/adapter-lifecycle';
import { adaptCommandForShell, buildSpawnClearPrelude } from '../../src/main/shared/paths';
import * as ptyModule from 'node-pty';
import { InProcessPtyHostTransport, PtyHostClient } from '../../src/main/pty/host/pty-host-client';
import { toStoredCliTarget } from '../../src/main/agent/shared/cli-target';

// ---- Helpers ----

/**
 * Build a minimal AgentParser that declares a sessionId strategy plus an
 * optional sessionHistory hook. Mirrors the `makeAdapter` pattern from
 * session-id-manager.test.ts but exposes the sessionHistory field.
 */
function makeAdapter(options: {
  withSessionHistory?: boolean;
}): AgentParser {
  const sessionHistoryHook = options.withSessionHistory
    ? {
        locate: vi.fn().mockResolvedValue('/some/history/file.jsonl'),
        parse: vi.fn().mockReturnValue({ usage: null, events: [] }),
        isFullRewrite: false,
      }
    : undefined;

  return {
    detectFirstOutput: (_data: string) => false,
    removeHooks: vi.fn(),
    runtime: {
      activity: { kind: 'pty' as const, detectIdle: vi.fn(() => false) },
      sessionId: {
        fromOutput: (_data: string) => null,
      },
      sessionHistory: sessionHistoryHook,
    },
  } as unknown as AgentParser;
}

/**
 * Build a SpawnFlowContext with vi.fn() stubs for every collaborator.
 * The `sessionHistoryReader.attach` stub resolves by default (overridden
 * in individual tests where rejection behaviour is needed).
 */
/** Each context's in-process pty host transport, for seeding and reading rings. */
const hostTransports = new WeakMap<SpawnFlowContext, InProcessPtyHostTransport>();

function makeContext(): SpawnFlowContext {
  const registry = new SessionRegistry();
  const transport = new InProcessPtyHostTransport({ resolveAgent: () => undefined, transcriptSinkFor: () => null });
  const host = new PtyHostClient(transport);
  vi.spyOn(host, 'spawn');
  const context = {
    registry,
    host,
    setBufferCols: vi.fn(),
    telemetry: {
      removeSession: vi.fn(),
      initSession: vi.fn(),
      setSessionUsage: vi.fn(),
      notifyPtyIdle: vi.fn(),
      notifyPtyData: vi.fn(),
      ingestEvents: vi.fn(),
      emitSessionEnd: vi.fn(),
      hasPendingPRCommand: vi.fn(() => false),
      clearPendingPRCommand: vi.fn(),
      takePendingPushedBranch: vi.fn(() => null),
      getSessionActivity: vi.fn(() => null),
    },
    sessionIdManager: {
      init: vi.fn(),
      onData: vi.fn(),
      clearDiagnostic: vi.fn(),
      noteExited: vi.fn(),
      removeSession: vi.fn(),
      scanScrollback: vi.fn(),
    },
    sessionFiles: {
      register: vi.fn(),
      detachPreservingFiles: vi.fn(),
      removeSession: vi.fn(),
      detachOnPtyExit: vi.fn(),
    },
    statusFileReader: {
      attach: vi.fn(),
      flushPendingEvents: vi.fn(),
    },
    sessionHistoryReader: {
      attach: vi.fn().mockResolvedValue(undefined),
    },
    sessionQueue: {
      notifySlotFreed: vi.fn(),
    },
    firstOutputTracker: {
      removeSession: vi.fn(),
    },
    getShell: vi.fn().mockResolvedValue('/bin/bash'),
    takePendingResize: vi.fn(() => undefined),
    emit: vi.fn(),
    // What a session on a remote host needs around its PTY (#913); a local spawn never calls it.
    remoteSessions: {
      register: vi.fn().mockResolvedValue(undefined),
      release: vi.fn().mockResolvedValue(undefined),
    },
  } as unknown as SpawnFlowContext;
  hostTransports.set(context, transport);
  return context;
}

/** Give a session a ring in the context's host, as an earlier spawn would. */
function seedRing(context: SpawnFlowContext, sessionId: string, bytes: string): void {
  hostTransports.get(context)!.core.handleCommand({ type: 'initSession', sessionId, scrollback: bytes, cols: 120 });
}

/** The ring the host holds for a session. */
function ringOf(context: SpawnFlowContext, sessionId: string): string {
  return hostTransports.get(context)!.core.getRawScrollback(sessionId);
}

/** What performSpawn asked the host to spawn. */
function lastSpawnParams(context: SpawnFlowContext): Parameters<PtyHostClient['spawn']>[0] {
  const calls = vi.mocked(context.host.spawn).mock.calls;
  return calls[calls.length - 1][0];
}

/**
 * Build the minimum SpawnSessionInput needed for a normal spawn. The
 * `cwd` uses a safe generic path rather than any real user directory.
 */
function makeInput(overrides: Partial<SpawnSessionInput> = {}): SpawnSessionInput {
  return {
    id: 'input-session-id-0000-000000000000',
    taskId: 'task-001',
    projectId: 'project-001',
    command: 'echo hello',
    cwd: '/home/dev/project',
    ...overrides,
  };
}

// ---- Tests ----

// A spawn refuses an agent whose folder is gone, and `makeInput`'s folder is made up.
const existsOnDisk = fs.existsSync;
const GONE_FOLDER = '/home/dev/project/.kangentic/worktrees/gone';
beforeEach(() => {
  vi.spyOn(fs, 'existsSync').mockImplementation((target) => (
    target === '/home/dev/project' || (target !== GONE_FOLDER && existsOnDisk(target))
  ));
});

describe('performSpawn - a folder that is gone', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('refuses an agent, and starts nothing', async () => {
    const context = makeContext();

    await expect(performSpawn(makeInput({ cwd: GONE_FOLDER, agentParser: makeAdapter({}) }), context))
      .rejects.toBeInstanceOf(AgentCwdMissingError);

    expect(context.host.spawn).not.toHaveBeenCalled();
    expect(context.registry.listByTaskId('task-001')).toEqual([]);
  });

  it('refuses before it touches a sibling, so a respawn leaves the old session whole', async () => {
    const context = makeContext();
    const siblingPty = { sealUserInput: vi.fn() };
    seedRow(context, { id: 'sess-old', status: 'running' });
    context.registry.get('sess-old')!.pty = siblingPty as never;

    await expect(performSpawn(makeInput({ id: 'sess-new', cwd: GONE_FOLDER, agentParser: makeAdapter({}) }), context))
      .rejects.toBeInstanceOf(AgentCwdMissingError);

    expect(siblingPty.sealUserInput).not.toHaveBeenCalled();
    expect(safeKillPty).not.toHaveBeenCalled();
    expect(context.registry.get('sess-old')?.pty).toBe(siblingPty);
  });

  it('lets a plain shell through to its home directory fallback', async () => {
    const context = makeContext();

    const session = await performSpawn(makeInput({ cwd: GONE_FOLDER }), context);

    expect(session.status).toBe('running');
    expect(resolveSpawnCwd).toHaveBeenCalledWith(expect.objectContaining({ requestedCwd: GONE_FOLDER }));
  });
});

// GitHub #392: the terminal echoes the command, and the host reads the agent's id from the output.
describe('performSpawn - ids quoted in the prompt', () => {
  const QUOTED_ID = '019d60ac-b67c-7a22-bcbb-af55c8295c38';
  const command = `agent 'the last run said session id: ${QUOTED_ID}'`;

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('names them to the host and keeps them on the row when the agent will mint its own id', async () => {
    const context = makeContext();

    const session = await performSpawn(makeInput({ command, agentParser: makeAdapter({}) }), context);

    expect(lastSpawnParams(context).quotedSessionIds).toEqual([QUOTED_ID]);
    expect(context.registry.get(session.id)?.quotedSessionIds).toEqual([QUOTED_ID]);
  });

  it('names none when the command holds only the id the launch already has', async () => {
    const context = makeContext();

    await performSpawn(makeInput({ command: `agent resume ${QUOTED_ID}`, agentSessionId: QUOTED_ID, agentParser: makeAdapter({}) }), context);

    expect(lastSpawnParams(context)).not.toHaveProperty('quotedSessionIds');
  });

  it('names the other quoted id, never its own, for a launch that has its id', async () => {
    const context = makeContext();
    const ownId = '4231e6aa-5409-4749-9272-270e9aab079b';
    const resumeCommand = `agent resume ${ownId} 'the last run said session id: ${QUOTED_ID}'`;

    const session = await performSpawn(makeInput({ command: resumeCommand, agentSessionId: ownId, agentParser: makeAdapter({}) }), context);

    expect(lastSpawnParams(context).quotedSessionIds).toEqual([QUOTED_ID]);
    expect(context.registry.get(session.id)?.quotedSessionIds).toEqual([QUOTED_ID]);
  });
});

describe('performSpawn - a command too long to type', () => {
  // The launch that fails in the wild: a shell still in its startup files keeps
  // only the first 1024 bytes of a typed line on macOS, Enter lost. What the
  // choice is per shell is typed-launch.test.ts's; this pins that the spawn
  // writes the file before it types and types what the choice says.
  const ptySpawnMock = ptyModule.spawn as ReturnType<typeof vi.fn>;
  const LONG_COMMAND = `agent --append-system-prompt '${'x'.repeat(1500)}'`;
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  let root: string;

  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'kng-spawn-launcher-'));
  });

  afterEach(() => {
    if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
    fs.rmSync(root, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  /** The line typed once the spawn's 100 ms timer has run. */
  async function typedLine(): Promise<string> {
    await vi.waitFor(() => {
      const write = ptySpawnMock.mock.results[0]?.value.write as ReturnType<typeof vi.fn>;
      expect(write).toHaveBeenCalled();
    });
    return (ptySpawnMock.mock.results[0]?.value.write as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
  }

  it('writes the launcher, then types the line that runs it, and records the bytes', async () => {
    const context = makeContext();
    const sessionDirectory = path.join(root, 'sessions', 'session-1');
    const statusOutputPath = path.join(sessionDirectory, 'status.json');
    const launcherPath = path.join(sessionDirectory, 'launch.sh');
    let launcherAtSpawn: string | null = null;
    ptySpawnMock.mockImplementationOnce(() => {
      launcherAtSpawn = fs.readFileSync(launcherPath, 'utf8');
      return {
        onData: vi.fn(),
        onExit: vi.fn(),
        write: vi.fn(),
        kill: vi.fn(),
        resize: vi.fn(),
        pid: 999,
      };
    });

    await performSpawn(makeInput({ command: LONG_COMMAND, statusOutputPath }), context);

    expect(launcherAtSpawn).toBe(`${LONG_COMMAND}\n`);
    const line = await typedLine();
    expect(line).toMatch(/eval "\$\(cat .*launch\.sh'?\)"\r$/);
    expect(line).not.toContain('--append-system-prompt');
    const session = context.registry.get('input-session-id-0000-000000000000');
    expect(session?.launcherUsed).toBe(true);
    // The launch report's `typed_route` reads this off the row (DESKTOP-4Z).
    expect(session?.typedRoute).toBe('launcher');
    expect(session?.typedLineBytes).toBe(Buffer.byteLength(line));
    // A launcher's line is a fixed `eval`, not the command, so no line is kept for it.
    expect(session?.typedLine).toBeNull();
    // The shell still echoes it, and the start bound reads the screen against that.
    expect(session?.typedLineEcho).toBe(line.replace(/\r$/, ''));
  });

  it('keeps the typed line, without its Enter, on the row of a plain typed launch', async () => {
    const context = makeContext();

    await performSpawn(makeInput({ command: 'echo hello' }), context);

    const line = await typedLine();
    const session = context.registry.get('input-session-id-0000-000000000000');
    expect(session?.launcherUsed).toBe(false);
    expect(session?.typedLine).toBe(line.replace(/\r$/, ''));
    expect(session?.typedLine).toContain('echo hello');
    expect(session?.typedLineEcho).toBe(line.replace(/\r$/, ''));
  });

  // The typed launch gets the real `.cmd` reader, bound to the spawn's environment:
  // the test below reads a real shim on disk through it and checks what reaches the PTY.
  // Sentry DESKTOP-3Y on 0.66.0: a Claude `.cmd` that sets a variable before its
  // target was refused past cmd's budget, on every restart.
  it('puts the variables a .cmd shim sets on the PTY when the launch starts its target directly', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const context = makeContext();
    const shimFolder = path.join(root, 'npm-own-variable');
    const shimPath = path.join(shimFolder, 'claude.cmd');
    fs.mkdirSync(shimFolder, { recursive: true });
    fs.writeFileSync(path.join(shimFolder, 'claude.exe'), '');
    fs.writeFileSync(shimPath, [
      '@echo off',
      // Read against the spawn's own environment, the adapter's variables included.
      'set "ANTHROPIC_BASE_URL=%PROXY_ROOT%/v1"',
      'set "CLAUDE_CODE_USE_BEDROCK=1"',
      '"%~dp0claude.exe" %*',
      '',
    ].join('\r\n'));
    const command = `"${shimPath}" --session-id abc "${'x'.repeat(7500)}"`;

    await performSpawn(makeInput({
      id: 'sess-own-variable',
      command,
      shell: 'cmd.exe',
      agentParser: makeAdapter({}),
      env: { PROXY_ROOT: 'https://proxy.invalid' },
      statusOutputPath: path.join(root, 'sessions', 'session-own-variable', 'status.json'),
    }), context);

    const spawnEnv = vi.mocked(context.host.spawn).mock.calls[0][0].env;
    expect(spawnEnv).toMatchObject({ ANTHROPIC_BASE_URL: 'https://proxy.invalid/v1', CLAUDE_CODE_USE_BEDROCK: '1' });
    // Named to buildSpawnEnv as the shim's own, so its strip of inherited CLAUDE_CODE_* leaks keeps them.
    const shimSetKeys = vi.mocked(buildSpawnEnv).mock.calls.at(-1)?.[1];
    expect([...(shimSetKeys ?? [])].sort()).toEqual(['ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK']);
    // Kept on the row, so a later launch report reads the shim against the same variables.
    expect(context.registry.get('sess-own-variable')?.adapterEnv).toEqual({ PROXY_ROOT: 'https://proxy.invalid' });
  });

  /** A long launch of a `.cmd` shim whose target is a real `.exe`, so the shim's own SETs are carried. */
  async function spawnThroughShim(
    name: string,
    shimLines: string[],
    env: Record<string, string> | undefined,
    taskId = 'task-001',
    eventsOutputPath?: string,
  ): Promise<Record<string, string>> {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const context = makeContext();
    const shimFolder = path.join(root, name);
    const shimPath = path.join(shimFolder, 'claude.cmd');
    fs.mkdirSync(shimFolder, { recursive: true });
    fs.writeFileSync(path.join(shimFolder, 'claude.exe'), '');
    fs.writeFileSync(shimPath, ['@echo off', ...shimLines, '"%~dp0claude.exe" %*', ''].join('\r\n'));

    await performSpawn(makeInput({
      id: `sess-${name}`,
      taskId,
      command: `"${shimPath}" --session-id abc "${'x'.repeat(7500)}"`,
      shell: 'cmd.exe',
      agentParser: makeAdapter({}),
      env,
      eventsOutputPath,
      statusOutputPath: path.join(root, 'sessions', `session-${name}`, 'status.json'),
    }), context);

    return vi.mocked(context.host.spawn).mock.calls[0][0].env as Record<string, string>;
  }

  it('lets a variable a shim sets win over the adapter\'s of the same name', async () => {
    const spawnEnv = await spawnThroughShim(
      'shim-wins',
      ['set "ANTHROPIC_BASE_URL=https://proxy.invalid"'],
      { ANTHROPIC_BASE_URL: 'https://adapter.invalid' },
    );

    expect(spawnEnv.ANTHROPIC_BASE_URL).toBe('https://proxy.invalid');
  });

  it('leaves one variable, the shim\'s, when the adapter and the shim spell a name in different cases', async () => {
    // The shim takes the spelling the inherited environment gives the name, and that is main's
    // `Proxy_Root` (first match), not the adapter's `PROXY_ROOT`. Without the case-blind replace
    // both would reach the PTY, and Windows would read one of them at random.
    const previous = process.env.Proxy_Root;
    process.env.Proxy_Root = 'from-main';
    try {
      const spawnEnv = await spawnThroughShim('shim-case', ['set "proxy_root=b"'], { PROXY_ROOT: 'a' });

      const matching = Object.entries(spawnEnv).filter(([name]) => name.toUpperCase() === 'PROXY_ROOT');
      expect(matching).toHaveLength(1);
      expect(matching[0][1]).toBe('b');
    } finally {
      if (previous === undefined) delete process.env.Proxy_Root;
      else process.env.Proxy_Root = previous;
    }
  });

  it('never lets a shim override the task tag', async () => {
    const spawnEnv = await spawnThroughShim('shim-tag', ['set "KANGENTIC_TASK_ID=other"'], undefined, 'task-own');

    expect(spawnEnv.KANGENTIC_TASK_ID).toBe('task-own');
  });

  // Windows matches names without case, so a second spelling beside Kangentic's
  // own would leave the child reading either one.
  it.each([
    ['the task tag', 'KANGENTIC_TASK_ID'],
    ['the events path', 'KANGENTIC_EVENTS_PATH'],
  ])('leaves one copy of %s, Kangentic\'s, when a shim spells it in another case', async (_label, reserved) => {
    // Held aside: an inherited spelling would lend the shim's name its own case and hide a second copy.
    const held = ['KANGENTIC_TASK_ID', 'KANGENTIC_EVENTS_PATH'].map((name) => [name, process.env[name]] as const);
    for (const [name] of held) delete process.env[name];
    // Under the test's own folder: the spawn empties this file, and a relative path would land in the cwd.
    const eventsOutputPath = path.join(root, 'sessions', 'events-case', 'events.jsonl');
    const expected = reserved === 'KANGENTIC_TASK_ID' ? 'task-own' : eventsOutputPath;
    try {
      const spawnEnv = await spawnThroughShim(
        `shim-case-${reserved.toLowerCase()}`,
        [`set "${reserved.toLowerCase()}=other"`],
        undefined,
        'task-own',
        eventsOutputPath,
      );

      const matching = Object.entries(spawnEnv).filter(([name]) => name.toUpperCase() === reserved);
      expect(matching).toEqual([[reserved, expected]]);
    } finally {
      for (const [name, value] of held) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  // Sentry DESKTOP-3Y on 0.72.0: the shim's `SET NAME=` unsets the variable for the agent, so a
  // direct start must take it off the PTY, main's inherited copy included, in any case.
  it('takes a variable a shim unsets off the PTY, from main\'s environment and the adapter\'s, in any case', async () => {
    const previous = process.env.Kangentic_Test_Unset;
    process.env.Kangentic_Test_Unset = 'from-main';
    // The real buildSpawnEnv merges main's environment under the spawn's, which is how main's
    // copy would come back if the unset were applied before it.
    vi.mocked(buildSpawnEnv).mockImplementationOnce((env) => ({ ...(process.env as Record<string, string>), ...env }));
    try {
      const spawnEnv = await spawnThroughShim('shim-unset', ['set KANGENTIC_TEST_UNSET='], { KANGENTIC_TEST_UNSET: 'from-adapter' });

      expect(Object.keys(spawnEnv).filter((name) => name.toUpperCase() === 'KANGENTIC_TEST_UNSET')).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.Kangentic_Test_Unset;
      else process.env.Kangentic_Test_Unset = previous;
    }
  });

  // The drop after buildSpawnEnv alone would pass the test above, so this reads what buildSpawnEnv was given.
  it('hands buildSpawnEnv an adapter environment already without a variable a shim unsets, in any case', async () => {
    await spawnThroughShim('shim-unset-adapter-env', ['set KANGENTIC_TEST_UNSET='], { Kangentic_Test_Unset: 'from-adapter', KEEP_ME: '1' });

    const adapterEnvironment = vi.mocked(buildSpawnEnv).mock.calls.at(-1)?.[0] as Record<string, string>;
    expect(Object.keys(adapterEnvironment).filter((name) => name.toUpperCase() === 'KANGENTIC_TEST_UNSET')).toEqual([]);
    expect(adapterEnvironment.KEEP_ME).toBe('1');
  });

  it.each([
    ['the task tag', 'kangentic_task_id'],
    ['the events path', 'KANGENTIC_EVENTS_PATH'],
  ])('never lets a shim unset %s', async (_label, reserved) => {
    const eventsOutputPath = path.join(root, 'sessions', `events-unset-${reserved.toLowerCase()}`, 'events.jsonl');
    const spawnEnv = await spawnThroughShim(`shim-unset-${reserved.toLowerCase()}`, [`set ${reserved}=`], undefined, 'task-own', eventsOutputPath);

    expect(spawnEnv.KANGENTIC_TASK_ID).toBe('task-own');
    expect(spawnEnv.KANGENTIC_EVENTS_PATH).toBe(eventsOutputPath);
  });

  // Sentry DESKTOP-3Y on 0.72.0 read `agent=none`: a board caller on the project's default agent
  // passes none, so the refusal names the agent the spawn was starting.
  it('names the agent it was starting on a refusal it throws', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const shimPath = path.join(root, 'npm-agent', 'claude.cmd');
    const launch = (agentName: string | undefined) => performSpawn(makeInput({
      id: 'sess-refused-agent',
      command: `"${shimPath}" --session-id abc "${'x'.repeat(7500)}"`,
      shell: 'cmd.exe',
      agentParser: makeAdapter({}),
      agentName,
      statusOutputPath: path.join(root, 'sessions', 'session-refused-agent', 'status.json'),
    }), makeContext());

    await expect(launch('claude')).rejects.toMatchObject({ agentName: 'claude' });
  });

  it('names the agent on a refusal for a missing folder', async () => {
    const refusal = performSpawn(makeInput({
      id: 'sess-missing-cwd',
      cwd: path.join(root, 'kangentic-test-no-such-folder'),
      agentParser: makeAdapter({}),
      agentName: 'claude',
    }), makeContext());

    await expect(refusal).rejects.toMatchObject({ reason: expect.any(String), agentName: 'claude' });
  });

  // Nothing names the agent on the input here, so the adapter's own name is the one reported.
  it('falls back to the adapter\'s name on a missing-folder refusal when the input names no agent', async () => {
    const refusal = performSpawn(makeInput({
      id: 'sess-missing-cwd-adapter-name',
      cwd: path.join(root, 'kangentic-test-no-such-folder'),
      agentParser: { ...makeAdapter({}), name: 'adapter-named' } as unknown as AgentParser,
      agentName: undefined,
    }), makeContext());

    await expect(refusal).rejects.toMatchObject({ agentName: 'adapter-named' });
  });

  it('falls back to the adapter\'s name on a shim refusal when the input names no agent', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const shimPath = path.join(root, 'npm-agent-fallback', 'claude.cmd');
    const refusal = performSpawn(makeInput({
      id: 'sess-refused-agent-fallback',
      command: `"${shimPath}" --session-id abc "${'x'.repeat(7500)}"`,
      shell: 'cmd.exe',
      agentParser: { ...makeAdapter({}), name: 'adapter-named' } as unknown as AgentParser,
      agentName: undefined,
      statusOutputPath: path.join(root, 'sessions', 'session-refused-agent-fallback', 'status.json'),
    }), makeContext());

    await expect(refusal).rejects.toMatchObject({ agentName: 'adapter-named' });
  });

  it('reads the adapter\'s environment when it names why a shim was refused', async () => {
    // The first SET refers to a variable only the adapter sets, so it resolves and the `IF` one
    // refuses as conditional. Read against main's environment alone, the first would refuse as an
    // unresolved reference instead.
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const shimFolder = path.join(root, 'shim-refusal');
    const shimPath = path.join(shimFolder, 'claude.cmd');
    fs.mkdirSync(shimFolder, { recursive: true });
    fs.writeFileSync(path.join(shimFolder, 'claude.ps1'), '');
    fs.writeFileSync(shimPath, [
      '@echo off',
      'set "X=%KANGENTIC_TEST_ADAPTER_ONLY_VALUE%"',
      'if exist "%~dp0nothing" set "Y=1"',
      'powershell -NoProfile -File "%~dp0claude.ps1" %*',
      '',
    ].join('\r\n'));
    const launch = (env: Record<string, string> | undefined) => performSpawn(makeInput({
      id: 'sess-shim-refusal',
      command: `"${shimPath}" --session-id abc "${'x'.repeat(7500)}"`,
      shell: 'cmd.exe',
      agentParser: makeAdapter({}),
      env,
      statusOutputPath: path.join(root, 'sessions', 'session-shim-refusal', 'status.json'),
    }), makeContext());

    const withAdapter = launch({ KANGENTIC_TEST_ADAPTER_ONLY_VALUE: 'v' });
    await expect(withAdapter).rejects.toBeInstanceOf(AgentBatchShimUnresolvedError);
    await expect(withAdapter).rejects.toMatchObject({ shimGaveUp: 'target_ps1', shimVariable: 'conditional', shimVariableName: 'other' });

    const withoutAdapter = launch(undefined);
    await expect(withoutAdapter).rejects.toMatchObject({ shimGaveUp: 'target_ps1', shimVariable: 'unresolved_reference', shimVariableName: 'other' });
  });

  it('puts nothing of a shim on the PTY for a launch typed through it', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const context = makeContext();
    const shimFolder = path.join(root, 'npm-own-variable-short');
    const shimPath = path.join(shimFolder, 'claude.cmd');
    fs.mkdirSync(shimFolder, { recursive: true });
    fs.writeFileSync(path.join(shimFolder, 'claude.exe'), '');
    fs.writeFileSync(shimPath, ['@echo off', 'set "FOO=bar"', '"%~dp0claude.exe" %*', ''].join('\r\n'));

    await performSpawn(makeInput({
      id: 'sess-own-variable-short',
      command: `"${shimPath}" --resume abc`,
      shell: 'cmd.exe',
      agentParser: makeAdapter({}),
      statusOutputPath: path.join(root, 'sessions', 'session-own-variable-short', 'status.json'),
    }), context);

    expect(vi.mocked(context.host.spawn).mock.calls[0][0].env).not.toHaveProperty('FOO');
  });

  // Sentry DESKTOP-4Z: only an agent's line is moved off a `.cmd` head for an operator cmd would
  // act on. A raw command's operators are the user's, for the shell it is typed into.
  it('marks a raw command as raw and an agent\'s command as not, for the typed launch', async () => {
    await performSpawn(makeInput({ command: 'echo hello > out.txt' }), makeContext());
    expect(buildTypedLaunchSpy.mock.calls[0][0].rawCommand).toBe(true);

    buildTypedLaunchSpy.mockClear();
    await performSpawn(makeInput({ id: 'agent-session-id-0000-000000000000', command: 'agent --resume abc', agentParser: makeAdapter({}) }), makeContext());
    expect(buildTypedLaunchSpy.mock.calls[0][0].rawCommand).toBe(false);
  });

  // Sentry DESKTOP-4R: a shell's startup file can export the account's home variable over the
  // one on the PTY, so the typed line sets it again.
  it('sets an account\'s home variable again on the typed line, after the clear', async () => {
    const accountAdapter = { name: 'agent', accounts: { kind: 'folder', homeEnvVars: ['AGENT_HOME'] } } as unknown as AgentParser;
    await performSpawn(makeInput({
      command: 'agent --resume abc',
      agentParser: accountAdapter,
      env: { AGENT_HOME: '/accounts/agent/2', OTHER_VARIABLE: '1' },
    }), makeContext());

    expect(buildTypedLaunchSpy.mock.calls[0][0].reassertEnv).toEqual({ AGENT_HOME: '/accounts/agent/2' });
    const line = await typedLine();
    expect(line).toContain('export AGENT_HOME=/accounts/agent/2; agent --resume abc');
  });

  it('refuses an agent past cmd\'s budget whose .cmd shim it cannot read past, before any PTY or sibling', async () => {
    // Sentry DESKTOP-3Q, DESKTOP-3R: this used to type `echo The command line is
    // too long.` and leave a working agent on the card until the absence sweep.
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const context = makeContext();
    const siblingPty = { sealUserInput: vi.fn() };
    seedRow(context, { id: 'sess-old', status: 'running' });
    context.registry.get('sess-old')!.pty = siblingPty as never;
    // A shim that is not on disk reads as unreadable on every platform.
    const shimPath = path.join(root, 'npm', 'claude.cmd');
    const command = `"${shimPath}" --session-id abc "${'x'.repeat(7500)}"`;

    const refusal = performSpawn(makeInput({
      id: 'sess-new',
      command,
      shell: 'cmd.exe',
      agentParser: makeAdapter({}),
      statusOutputPath: path.join(root, 'sessions', 'session-cmd', 'status.json'),
    }), context);

    await expect(refusal).rejects.toBeInstanceOf(AgentBatchShimUnresolvedError);
    await expect(refusal).rejects.toMatchObject({ reason: 'prompt-too-long', shimGaveUp: 'unreadable' });
    expect(context.host.spawn).not.toHaveBeenCalled();
    expect(siblingPty.sealUserInput).not.toHaveBeenCalled();
    expect(context.registry.get('sess-old')?.pty).toBe(siblingPty);
    expect(fs.existsSync(path.join(root, 'sessions', 'session-cmd', 'launch.cmd'))).toBe(false);
  });

  it('carries the shape and target of a .cmd wrapper it cannot start onto the refusal, read from the shim on disk', async () => {
    // The link no other test pins: performSpawn hands launchRefusal the real
    // batchShimGiveUpDetailOf, so a shim's shape reaches the batch_shim_shape tag,
    // and a wrapper's target the shim_target and shim_target_kind tags.
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const shimPath = path.join(root, 'npm', 'claude.cmd');
    fs.mkdirSync(path.dirname(shimPath), { recursive: true });
    // A wrapper that is not npm's: a quoted program path with a drive, no
    // shim-relative target, and a target no machine has, so the real existence
    // check reads it as gone on any host.
    fs.writeFileSync(shimPath, ['@echo off', '"C:\\kangentic-test-absent\\claude\\claude.exe" %*', ''].join('\r\n'));
    const command = `"${shimPath}" --session-id abc "${'x'.repeat(7500)}"`;

    const refusal = performSpawn(makeInput({
      id: 'sess-shape',
      command,
      shell: 'cmd.exe',
      agentParser: makeAdapter({}),
      statusOutputPath: path.join(root, 'sessions', 'session-shape', 'status.json'),
    }), makeContext());

    await expect(refusal).rejects.toBeInstanceOf(AgentBatchShimUnresolvedError);
    await expect(refusal).rejects.toMatchObject({
      shimGaveUp: 'target_missing',
      shimShape: 'absolute_path',
      shimTarget: 'missing',
      shimTargetKind: 'exe',
    });
  });

  it.skipIf(process.platform === 'win32')('writes the launcher readable by its owner alone', async () => {
    const sessionDirectory = path.join(root, 'sessions', 'session-mode');

    await performSpawn(
      makeInput({ command: LONG_COMMAND, statusOutputPath: path.join(sessionDirectory, 'status.json') }),
      makeContext(),
    );

    expect(fs.statSync(path.join(sessionDirectory, 'launch.sh')).mode & 0o777).toBe(0o600);
  });

  it('starts no PTY when a teardown lands while the launcher is written', async () => {
    const context = makeContext();
    const sessionDirectory = path.join(root, 'sessions', 'session-cancel');
    const launcherPath = path.join(sessionDirectory, 'launch.sh');
    // Clear until the launcher exists, cancelled from then on: the only check
    // that can see the cancel is the one right after the write.
    context.isSpawnCancelled = vi.fn(() => fs.existsSync(launcherPath));

    await expect(
      performSpawn(
        makeInput({ command: LONG_COMMAND, statusOutputPath: path.join(sessionDirectory, 'status.json') }),
        context,
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(context.host.spawn).not.toHaveBeenCalled();
    expect(context.registry.get(makeInput().id!)).toBeUndefined();
  });

  it('records no typed line and no launcher for a spawn with no command', async () => {
    const context = makeContext();

    await performSpawn(makeInput({ command: '' }), context);

    const session = context.registry.get('input-session-id-0000-000000000000');
    expect(session?.typedLineBytes).toBeNull();
    expect(session?.typedLine).toBeNull();
    expect(session?.typedLineEcho).toBeNull();
    expect(session?.launcherUsed).toBe(false);
    expect(session?.typedRoute).toBeNull();
  });

  it('records whether the adapter reports its agent starting', async () => {
    const reporting = makeContext();
    await performSpawn(
      makeInput({ id: 'reporting-session', agentParser: { ...makeAdapter({}), reportsAgentStart: true } as AgentParser }),
      reporting,
    );
    const silent = makeContext();
    await performSpawn(makeInput({ id: 'silent-session', agentParser: makeAdapter({}) }), silent);

    expect(reporting.registry.get('reporting-session')?.reportsAgentStart).toBe(true);
    expect(silent.registry.get('silent-session')?.reportsAgentStart).toBe(false);
  });

  // Sentry DESKTOP-76: hooks that start a bare `node` read it off the env built here, so a
  // spawn that early waits for the lookup that adds a login shell's node to main's PATH.
  it('waits for the hook-node lookup before building the env of an agent whose hooks start node, and stamps its answer', async () => {
    let settle: (state: 'login_shell') => void = () => undefined;
    hookNode.awaitHookNode.mockImplementationOnce(() => new Promise((resolve) => { settle = resolve; }));
    hookNode.hookNodeStateNow.mockReturnValueOnce('login_shell');
    vi.mocked(buildSpawnEnv).mockClear();
    const context = makeContext();
    const spawned = performSpawn(
      makeInput({ id: 'node-hook-session', agentParser: { ...makeAdapter({}), hooksRunNode: true } as AgentParser }),
      context,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(hookNode.awaitHookNode).toHaveBeenCalledWith(5_000);
    expect(buildSpawnEnv).not.toHaveBeenCalled();

    settle('login_shell');
    await spawned;
    const session = context.registry.get('node-hook-session');
    expect(session?.hooksRunNode).toBe(true);
    expect(session?.nodeOnPathAtSpawn).toBe('login_shell');
  });

  // Sentry DESKTOP-4C: the adapter's answer for the command built under this session's id,
  // taken once onto the row the launch reports read.
  it('takes the adapter\'s hook trust answer for this session\'s id onto the row', async () => {
    const takeSpawnHookTrust = vi.fn((sessionId: string) => (sessionId === 'trust-session' ? 'confirmed' as const : null));
    const context = makeContext();
    await performSpawn(makeInput({ id: 'trust-session', agentParser: { ...makeAdapter({}), takeSpawnHookTrust } as AgentParser }), context);
    expect(takeSpawnHookTrust).toHaveBeenCalledWith('trust-session');
    expect(context.registry.get('trust-session')?.hookTrust).toBe('confirmed');

    await performSpawn(makeInput({ id: 'silent-agent', agentParser: makeAdapter({}) }), context);
    expect(context.registry.get('silent-agent')?.hookTrust).toBeNull();
  });

  // Sentry DESKTOP-93: a stalled start's report says where its renderer choice was read, off the row.
  it('carries where the renderer choice came from onto the row, and null when nobody said', async () => {
    const context = makeContext();
    await performSpawn(makeInput({ id: 'renderer-session', agentParser: makeAdapter({}), rendererFrom: 'settings' }), context);
    expect(context.registry.get('renderer-session')?.rendererFrom).toBe('settings');

    await performSpawn(makeInput({ id: 'silent-agent', agentParser: makeAdapter({}) }), context);
    expect(context.registry.get('silent-agent')?.rendererFrom).toBeNull();
  });

  // Sentry DESKTOP-4C: what came of the folder's trust entry, for a start that stopped at the trust screen.
  it('takes the adapter\'s folder trust answer for this session\'s id onto the row', async () => {
    const takeSpawnFolderTrust = vi.fn((sessionId: string) => (sessionId === 'trust-session' ? 'write_failed' as const : null));
    const context = makeContext();
    await performSpawn(makeInput({ id: 'trust-session', agentParser: { ...makeAdapter({}), takeSpawnFolderTrust } as AgentParser }), context);
    expect(context.registry.get('trust-session')?.folderTrust).toBe('write_failed');

    await performSpawn(makeInput({ id: 'silent-agent', agentParser: makeAdapter({}) }), context);
    expect(context.registry.get('silent-agent')?.folderTrust).toBeNull();
  });

  // The plugin major the adapter recorded under this session's id rides the row, for the launch reports.
  it('takes the adapter\'s plugin major for this session\'s id onto the row', async () => {
    const takeSpawnPluginMajor = vi.fn((sessionId: string) => (sessionId === 'plugin-session' ? '2' : null));
    const context = makeContext();
    await performSpawn(makeInput({ id: 'plugin-session', agentParser: { ...makeAdapter({}), takeSpawnPluginMajor } as AgentParser }), context);
    expect(takeSpawnPluginMajor).toHaveBeenCalledWith('plugin-session');
    expect(context.registry.get('plugin-session')?.pluginMajor).toBe('2');

    await performSpawn(makeInput({ id: 'other-session', agentParser: { ...makeAdapter({}), takeSpawnPluginMajor } as AgentParser }), context);
    expect(context.registry.get('other-session')?.pluginMajor).toBeNull();

    await performSpawn(makeInput({ id: 'silent-agent', agentParser: makeAdapter({}) }), context);
    expect(context.registry.get('silent-agent')?.pluginMajor).toBeNull();
  });

  it('neither waits nor stamps an answer for an agent whose hooks need no node', async () => {
    hookNode.awaitHookNode.mockClear();
    const context = makeContext();
    await performSpawn(makeInput({ id: 'plain-session', agentParser: makeAdapter({}) }), context);
    expect(hookNode.awaitHookNode).not.toHaveBeenCalled();
    expect(context.registry.get('plain-session')?.nodeOnPathAtSpawn).toBe('unknown');
  });

  it('records that a pause would end the conversation of an agent that cannot resume', async () => {
    const noResume = makeContext();
    await performSpawn(
      makeInput({ id: 'no-resume-session', agentParser: { ...makeAdapter({}), resumePromptDelivery: 'no-resume' } as AgentParser }),
      noResume,
    );
    const resumable = makeContext();
    await performSpawn(
      makeInput({ id: 'resumable-session', agentParser: { ...makeAdapter({}), resumePromptDelivery: 'command-line' } as AgentParser }),
      resumable,
    );

    expect(noResume.registry.get('no-resume-session')?.idlePauseLosesConversation).toBe(true);
    expect(resumable.registry.get('resumable-session')?.idlePauseLosesConversation).toBe(false);
  });

  it('types the cwd fixup first and then the line that runs the launcher, not the whole command', async () => {
    const fixup = "Set-Location -LiteralPath '/home/dev/[foo]/bar'";
    vi.mocked(resolveSpawnCwd).mockReturnValueOnce({ effectiveCwd: '/home/dev/[foo]/bar', cwdFixupCommand: fixup });
    const sessionDirectory = path.join(root, 'sessions', 'session-fixup');

    await performSpawn(
      makeInput({ command: LONG_COMMAND, statusOutputPath: path.join(sessionDirectory, 'status.json') }),
      makeContext(),
    );

    // The fixup goes at 100 ms and the command 200 ms after it.
    await vi.waitFor(() => {
      const write = ptySpawnMock.mock.results[0]?.value.write as ReturnType<typeof vi.fn>;
      expect(write).toHaveBeenCalledTimes(2);
    });
    const writes = (ptySpawnMock.mock.results[0]?.value.write as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[0] as string);
    expect(writes[0]).toBe(`${fixup}\r`);
    expect(writes[1]).toMatch(/eval "\$\(cat .*launch\.sh'?\)"\r$/);
    expect(writes[1]).not.toContain('--append-system-prompt');
  });

  it('types the whole command when the launcher cannot be written', async () => {
    // A file where the session's folder should be fails mkdir.
    const blocked = path.join(root, 'not-a-folder');
    fs.writeFileSync(blocked, '');
    const context = makeContext();

    await performSpawn(
      makeInput({ command: LONG_COMMAND, statusOutputPath: path.join(blocked, 'status.json') }),
      context,
    );

    expect(await typedLine()).toBe(`${LONG_COMMAND}\r`);
    expect(context.registry.get('input-session-id-0000-000000000000')?.launcherUsed).toBe(false);
  });

  it('types the whole command when the session has no output path to put a launcher beside', async () => {
    await performSpawn(makeInput({ command: LONG_COMMAND }), makeContext());

    expect(await typedLine()).toBe(`${LONG_COMMAND}\r`);
  });

  it('writes no file for a command within the budget', async () => {
    const sessionDirectory = path.join(root, 'sessions', 'session-2');
    fs.mkdirSync(sessionDirectory, { recursive: true });

    await performSpawn(
      makeInput({ command: 'claude --resume abc', statusOutputPath: path.join(sessionDirectory, 'status.json') }),
      makeContext(),
    );

    expect(await typedLine()).toBe('claude --resume abc\r');
    expect(fs.existsSync(path.join(sessionDirectory, 'launch.sh'))).toBe(false);
  });
});

describe('performSpawn - KANGENTIC_EVENTS_PATH env injection', () => {
  // ptyModule.spawn is the vi.fn() from the module-level vi.mock('node-pty').
  // Accessing it via the named import lets us inspect .mock.calls across tests.
  const ptySpawnMock = ptyModule.spawn as ReturnType<typeof vi.fn>;

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('includes KANGENTIC_EVENTS_PATH in the spawn env when eventsOutputPath is set', async () => {
    const context = makeContext();
    const eventsPath = '/home/dev/project/.kangentic/sessions/test-session/events.jsonl';
    const input = makeInput({ eventsOutputPath: eventsPath });

    await performSpawn(input, context);

    expect(ptySpawnMock).toHaveBeenCalledOnce();
    const spawnOptions = ptySpawnMock.mock.calls[0]?.[2] as { env?: Record<string, string> };
    expect(spawnOptions.env).toBeDefined();
    expect(spawnOptions.env!['KANGENTIC_EVENTS_PATH']).toBe(eventsPath);
  });

  it('does NOT add KANGENTIC_EVENTS_PATH when eventsOutputPath is absent', async () => {
    const context = makeContext();
    // makeInput() does not set eventsOutputPath by default.
    const input = makeInput();

    await performSpawn(input, context);

    expect(ptySpawnMock).toHaveBeenCalledOnce();
    const spawnOptions = ptySpawnMock.mock.calls[0]?.[2] as { env?: Record<string, string> };
    expect(spawnOptions.env).toBeDefined();
    expect('KANGENTIC_EVENTS_PATH' in (spawnOptions.env ?? {})).toBe(false);
  });

  it('does NOT add KANGENTIC_EVENTS_PATH when eventsOutputPath is undefined', async () => {
    const context = makeContext();
    const input = makeInput({ eventsOutputPath: undefined });

    await performSpawn(input, context);

    const spawnOptions = ptySpawnMock.mock.calls[0]?.[2] as { env?: Record<string, string> };
    expect('KANGENTIC_EVENTS_PATH' in (spawnOptions.env ?? {})).toBe(false);
  });

  it('eventsOutputPath value wins over a caller-supplied KANGENTIC_EVENTS_PATH in input.env', async () => {
    // The spawn flow merges input.env first, then unconditionally overwrites
    // KANGENTIC_EVENTS_PATH with input.eventsOutputPath (lines 136-139 of
    // session-spawn-flow.ts). Verify that the eventsOutputPath value wins.
    const context = makeContext();
    const callerEnvValue = '/caller/supplied/path.jsonl';
    const eventsOutputPathValue = '/authoritative/events/path.jsonl';
    const input = makeInput({
      env: { KANGENTIC_EVENTS_PATH: callerEnvValue, OTHER_VAR: 'preserved' },
      eventsOutputPath: eventsOutputPathValue,
    });

    await performSpawn(input, context);

    const spawnOptions = ptySpawnMock.mock.calls[0]?.[2] as { env?: Record<string, string> };
    // eventsOutputPath must win.
    expect(spawnOptions.env!['KANGENTIC_EVENTS_PATH']).toBe(eventsOutputPathValue);
    // Other env vars from input.env must be preserved.
    expect(spawnOptions.env!['OTHER_VAR']).toBe('preserved');
  });

  it('merges input.env into the spawn env when eventsOutputPath is absent', async () => {
    const context = makeContext();
    const input = makeInput({
      env: { CUSTOM_VAR: 'hello', ANOTHER_VAR: 'world' },
    });

    await performSpawn(input, context);

    const spawnOptions = ptySpawnMock.mock.calls[0]?.[2] as { env?: Record<string, string> };
    expect(spawnOptions.env!['CUSTOM_VAR']).toBe('hello');
    expect(spawnOptions.env!['ANOTHER_VAR']).toBe('world');
    expect('KANGENTIC_EVENTS_PATH' in (spawnOptions.env ?? {})).toBe(false);
  });
});

describe('performSpawn - the start path on the session row', () => {
  // mayRetryLaunch refuses a second retry only because the row says 'retry'.
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('records the start path the caller named on the registry row', async () => {
    const context = makeContext();
    await performSpawn(makeInput({ id: 'session-retry-0000-000000000000', startPath: 'retry' }), context);

    expect(context.registry.get('session-retry-0000-000000000000')?.startPath).toBe('retry');
  });
});

describe('performSpawn - the account kind on the session row', () => {
  // The launch report sends it as a Sentry tag, read off the row.
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('copies the account kind the caller named onto the registry row, and null when it named none', async () => {
    // One context each: a second spawn for the same task drains the first's row.
    const named = makeContext();
    await performSpawn(makeInput({ id: 'session-kind-0000-000000000000', accountKind: 'folder' }), named);
    const unnamed = makeContext();
    await performSpawn(makeInput({ id: 'session-nokind-000-000000000000' }), unnamed);

    expect(named.registry.get('session-kind-0000-000000000000')?.accountKind).toBe('folder');
    expect(unnamed.registry.get('session-nokind-000-000000000000')?.accountKind).toBeNull();
  });
});

describe('performSpawn - the opening prompt delivery on the session row', () => {
  // The launch report sends it as a Sentry tag, read off the row.
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('copies how the opening prompt was delivered onto the registry row', async () => {
    const context = makeContext();
    await performSpawn(makeInput({ id: 'session-opening-typed-0000-00000000', openingPrompt: 'typed' }), context);

    expect(context.registry.get('session-opening-typed-0000-00000000')?.openingPrompt).toBe('typed');
  });

  it('leaves the row without one on a spawn that carried none', async () => {
    const context = makeContext();
    await performSpawn(makeInput({ id: 'session-opening-none-0000-000000000' }), context);

    expect(context.registry.get('session-opening-none-0000-000000000')?.openingPrompt).toBeUndefined();
  });

  it('copies the session id creation outcome onto the registry row', async () => {
    const context = makeContext();
    await performSpawn(makeInput({ id: 'session-idcreate-timeout-000-0000', sessionIdCreation: 'timeout' }), context);

    expect(context.registry.get('session-idcreate-timeout-000-0000')?.sessionIdCreation).toBe('timeout');
  });

  it('leaves the row without a session id creation outcome when the spawn carried none', async () => {
    const context = makeContext();
    await performSpawn(makeInput({ id: 'session-idcreate-none-00000-00000' }), context);

    expect(context.registry.get('session-idcreate-none-00000-00000')?.sessionIdCreation).toBeUndefined();
  });

  // Sentry DESKTOP-2M: the row says the launch minted its id, which is what
  // lets an end before its CLI ran mark the record (`agent_never_ran_at`).
  it('copies a minted agent session id onto the registry row', async () => {
    const context = makeContext();
    await performSpawn(makeInput({
      id: 'session-minted-0000-0000-000000000',
      agentSessionId: '935a5611-0f79-4f34-a5ea-62f2a4bd7894',
      mintedAgentSessionId: true,
    }), context);

    expect(context.registry.get('session-minted-0000-0000-000000000')?.mintedAgentSessionId).toBe(true);
  });

  it.each([
    { label: 'a resume', input: { agentSessionId: '935a5611-0f79-4f34-a5ea-62f2a4bd7894', mintedAgentSessionId: false } },
    { label: 'a spawn that claims a mint with no id', input: { mintedAgentSessionId: true } },
  ])('leaves the row unminted for $label', async ({ input }) => {
    const context = makeContext();
    await performSpawn(makeInput({ id: 'session-unminted-000-0000-000000000', ...input }), context);

    expect(context.registry.get('session-unminted-000-0000-000000000')?.mintedAgentSessionId).toBeUndefined();
  });
});

describe('performSpawn - the resume evidence on the session row', () => {
  // The launch report reads what the resume check saw off the row.
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('copies the evidence the caller spawned with onto the registry row', async () => {
    const context = makeContext();
    const resumeEvidence = { turns: 'yes', agentReport: 'status', transcript: 'on_disk', cwd: 'same', account: 'none' } as const;
    await performSpawn(makeInput({ id: 'session-evidence-0000-00000000000', resumeEvidence }), context);

    expect(context.registry.get('session-evidence-0000-00000000000')?.resumeEvidence).toEqual(resumeEvidence);
  });

  it('holds none on a spawn that carried none', async () => {
    const context = makeContext();
    await performSpawn(makeInput({ id: 'session-noevidence-0000-0000000000' }), context);

    expect(context.registry.get('session-noevidence-0000-0000000000')?.resumeEvidence).toBeNull();
  });
});

describe('performSpawn - the agent CLI path on the session row', () => {
  // The launch report and the start bound read the path off the row.
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('copies the CLI path the caller launched with onto the registry row', async () => {
    const context = makeContext();
    await performSpawn(makeInput({ id: 'session-cli-path-0000-000000000000', agentCliPath: '/opt/claude' }), context);

    expect(context.registry.get('session-cli-path-0000-000000000000')?.agentCliPath).toBe('/opt/claude');
  });

  it('records null when the caller named none', async () => {
    const context = makeContext();
    await performSpawn(makeInput({ id: 'session-no-cli-path-000-000000000000' }), context);

    expect(context.registry.get('session-no-cli-path-000-000000000000')?.agentCliPath).toBeNull();
  });
});

describe('performSpawn - KANGENTIC_TASK_ID task process tag', () => {
  // Every process a task's agent starts inherits this tag, which is how a
  // terminal transition finds what the task left running (process-tag/).
  const ptySpawnMock = ptyModule.spawn as ReturnType<typeof vi.fn>;

  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  function spawnEnvAt(callIndex: number): Record<string, string> {
    return (ptySpawnMock.mock.calls[callIndex]?.[2] as { env: Record<string, string> }).env;
  }

  it('tags a task session with its task id, the same value on every spawn of the task', async () => {
    const context = makeContext();
    await performSpawn(makeInput({ id: 'session-first-0000-000000000000', taskId: 'task-tagged' }), context);
    await performSpawn(makeInput({ id: 'session-second-000-000000000000', taskId: 'task-tagged', resuming: true }), context);

    expect(spawnEnvAt(0).KANGENTIC_TASK_ID).toBe('task-tagged');
    expect(spawnEnvAt(1).KANGENTIC_TASK_ID).toBe('task-tagged');
  });

  it('tags a Command Terminal with its own made-up task id, so its leftovers can be reaped when it ends', async () => {
    const context = makeContext();
    await performSpawn(makeInput({ taskId: 'transient-task-uuid', transient: true }), context);

    expect(spawnEnvAt(0).KANGENTIC_TASK_ID).toBe('transient-task-uuid');
  });

  it('tags a workflow\'s own agent with its workflow id, which no task shares, never the outer task main inherited', async () => {
    const context = makeContext();
    await performSpawn(makeInput({ taskId: 'workflow-1', transient: true, workflowId: 'workflow-1' }), context);

    expect(spawnEnvAt(0).KANGENTIC_TASK_ID).toBe('workflow-1');
  });

  it('shares the tag into the distro through WSLENV on a WSL shell', async () => {
    const context = makeContext();
    vi.mocked(context.getShell).mockResolvedValue('wsl -d Ubuntu');
    await performSpawn(makeInput({ taskId: 'task-wsl' }), context);

    expect(spawnEnvAt(0).KANGENTIC_TASK_ID).toBe('task-wsl');
    expect(spawnEnvAt(0).WSLENV?.split(':')).toContain('KANGENTIC_TASK_ID/u');
  });

  describe('the Claude renderer variables a spawn sets, on a WSL shell', () => {
    // A distro sees a Windows variable only when WSLENV names it, so a renderer
    // variable the spawn sets (CLAUDE_CODE_NO_FLICKER, the fullscreen default)
    // is listed beside the task tag, or the agent in the distro never reads it.
    //
    // Red-green: deleting the renderer-key listing in session-spawn-flow.ts
    // fails the first and third cases; dropping its `spawnEnv[key] !== undefined`
    // filter fails the second and third (every settable key would be listed,
    // set or not); running the listing for every shell, not just WSL, fails the
    // non-WSL case, which then gains a WSLENV.
    const NO_FLICKER = 'CLAUDE_CODE_NO_FLICKER';
    const DISABLE_ALTERNATE_SCREEN = 'CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN';

    beforeEach(() => {
      // A known inherited list, so the assertions do not depend on the machine
      // the suite runs on (a developer inside WSL has a WSLENV of its own).
      vi.stubEnv('WSLENV', 'USERPROFILE/p');
    });

    function wslEnvEntries(callIndex = 0): string[] {
      return (spawnEnvAt(callIndex).WSLENV ?? '').split(':');
    }

    it('lists CLAUDE_CODE_NO_FLICKER in WSLENV beside the task tag, keeping the inherited entries', async () => {
      const context = makeContext();
      vi.mocked(context.getShell).mockResolvedValue('wsl -d Ubuntu');
      await performSpawn(makeInput({ taskId: 'task-wsl-renderer', env: { [NO_FLICKER]: '1' } }), context);

      expect(spawnEnvAt(0)[NO_FLICKER]).toBe('1');
      expect(wslEnvEntries()).toContain(`${NO_FLICKER}/u`);
      expect(wslEnvEntries()).toContain('KANGENTIC_TASK_ID/u');
      expect(wslEnvEntries()).toContain('USERPROFILE/p');
    });

    it('lists the account prompt\'s off switch, so a Claude in a WSL shell resumes on another account without stopping', async () => {
      const context = makeContext();
      vi.mocked(context.getShell).mockResolvedValue('wsl -d Ubuntu');
      await performSpawn(makeInput({ taskId: 'task-wsl-account', env: { CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: '1' } }), context);

      expect(spawnEnvAt(0).CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG).toBe('1');
      expect(wslEnvEntries()).toContain('CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG/u');
    });

    it('lists FORCE_HYPERLINK, so a Claude in a WSL shell draws links too', async () => {
      const context = makeContext();
      vi.mocked(context.getShell).mockResolvedValue('wsl -d Ubuntu');
      await performSpawn(makeInput({ taskId: 'task-wsl-links', env: { FORCE_HYPERLINK: '1' } }), context);

      expect(wslEnvEntries()).toContain('FORCE_HYPERLINK/u');
    });

    it('does not list a renderer variable the input env does not carry', async () => {
      const context = makeContext();
      vi.mocked(context.getShell).mockResolvedValue('wsl -d Ubuntu');
      await performSpawn(makeInput({ taskId: 'task-wsl-no-renderer' }), context);

      expect(wslEnvEntries()).toContain('KANGENTIC_TASK_ID/u');
      expect(wslEnvEntries()).not.toContain(`${NO_FLICKER}/u`);
      expect(wslEnvEntries()).not.toContain(`${DISABLE_ALTERNATE_SCREEN}/u`);
    });

    it('lists only the renderer variable that is set, whichever of the two it is', async () => {
      const context = makeContext();
      vi.mocked(context.getShell).mockResolvedValue('wsl -d Ubuntu');
      await performSpawn(makeInput({ taskId: 'task-wsl-classic', env: { [DISABLE_ALTERNATE_SCREEN]: '1' } }), context);

      expect(wslEnvEntries()).toContain(`${DISABLE_ALTERNATE_SCREEN}/u`);
      expect(wslEnvEntries()).not.toContain(`${NO_FLICKER}/u`);
    });

    it('adds nothing to WSLENV on a shell that is not WSL', async () => {
      const context = makeContext();
      await performSpawn(makeInput({ taskId: 'task-native-renderer', env: { [NO_FLICKER]: '1' } }), context);

      // The variable still reaches the process; only the WSLENV list is WSL's.
      expect(spawnEnvAt(0)[NO_FLICKER]).toBe('1');
      expect(spawnEnvAt(0).WSLENV).toBeUndefined();
    });
  });
});

describe('performSpawn - an agent CLI installed in a WSL distro', () => {
  // A CLI configured by its \\wsl.localhost path runs in that distro's shell,
  // which the build site passes as `input.shell`, and nothing of Kangentic's
  // environment reaches it unless WSLENV names it.
  //
  // Red-green: reading the configured shell again in performSpawn fails the
  // first case; dropping the adapter-key listing fails the second; listing the
  // events path with `/u` instead of `/up` fails the second; running the
  // listing without a target fails the third.
  const ptySpawnMock = ptyModule.spawn as ReturnType<typeof vi.fn>;
  let eventsPath: string;

  beforeEach(() => {
    vi.stubEnv('WSLENV', 'USERPROFILE/p');
    eventsPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kng-wsl-spawn-')), 'activity.json');
  });

  afterEach(() => {
    fs.rmSync(path.dirname(eventsPath), { recursive: true, force: true });
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  function wslEnvEntries(): string[] {
    return ((ptySpawnMock.mock.calls[0]?.[2] as { env: Record<string, string> }).env.WSLENV ?? '').split(':');
  }

  it('spawns in the shell the input names, without reading the Terminal setting', async () => {
    const context = makeContext();
    const input = makeInput({ shell: 'wsl -d Ubuntu', cliTarget: { kind: 'wsl', distro: 'Ubuntu' } });
    await performSpawn(input, context);

    expect(context.getShell).not.toHaveBeenCalled();
    expect(context.registry.get(input.id!)?.shell).toBe('wsl -d Ubuntu');
    expect(context.registry.get(input.id!)?.cliTarget).toEqual({ kind: 'wsl', distro: 'Ubuntu' });
  });

  it('lists every adapter variable, and the events path translated for the distro', async () => {
    const context = makeContext();
    await performSpawn(makeInput({
      shell: 'wsl -d Ubuntu',
      cliTarget: { kind: 'wsl', distro: 'Ubuntu' },
      env: { KANGENTIC_MCP_TOKEN: 'token', GOOSE_MODE: 'auto' },
      eventsOutputPath: eventsPath,
    }), context);

    expect(wslEnvEntries()).toEqual(expect.arrayContaining([
      'USERPROFILE/p',
      'KANGENTIC_TASK_ID/u',
      'KANGENTIC_MCP_TOKEN/u',
      'GOOSE_MODE/u',
      'KANGENTIC_EVENTS_PATH/up',
      'KANGENTIC_WSL_HOOK_DIR/up',
    ]));
    // The hook folder beside the events file, which the distro sees under /mnt.
    const env = (ptySpawnMock.mock.calls[0]?.[2] as { env: Record<string, string> }).env;
    expect(env.KANGENTIC_WSL_HOOK_DIR).toBe(path.join(path.dirname(eventsPath), 'wsl-hooks'));
  });

  it('keeps a Windows CLI under a WSL shell exactly as it was: no adapter variable, no events path', async () => {
    const context = makeContext();
    vi.mocked(context.getShell).mockResolvedValue('wsl -d Ubuntu');
    const input = makeInput({ env: { GOOSE_MODE: 'auto' }, eventsOutputPath: eventsPath });
    await performSpawn(input, context);

    expect(wslEnvEntries()).toEqual(['USERPROFILE/p', 'KANGENTIC_TASK_ID/u']);
    expect(context.registry.get(input.id!)?.cliTarget).toBeNull();
  });

  // The hooks of an agent in a distro run there, so main's PATH is not theirs: no wait, no stamp.
  // Red-green: dropping `!wslShell` fails the first case, dropping `!input.cliTarget` the second.
  it.each([
    { name: 'a WSL shell with a Windows CLI', shell: 'wsl -d Ubuntu', cliTarget: undefined },
    { name: 'a CLI target on a shell that is not WSL', shell: 'bash', cliTarget: { kind: 'wsl' as const, distro: 'Ubuntu' } },
  ])('neither waits for the hook-node lookup nor stamps its answer for $name', async ({ shell, cliTarget }) => {
    hookNode.awaitHookNode.mockClear();
    hookNode.hookNodeStateNow.mockReturnValue('yes');
    const context = makeContext();
    const input = makeInput({
      shell,
      ...(cliTarget ? { cliTarget } : {}),
      agentParser: { ...makeAdapter({}), hooksRunNode: true } as AgentParser,
    });
    await performSpawn(input, context);

    expect(hookNode.awaitHookNode).not.toHaveBeenCalled();
    expect(context.registry.get(input.id!)?.hooksRunNode).toBe(true);
    expect(context.registry.get(input.id!)?.nodeOnPathAtSpawn).toBe('unknown');
  });
});

describe('performSpawn - resume path does not adopt bg shells', () => {
  // Regression guard: reconcileBgShellsOnResume was deleted (bug fix for the
  // "activity engine stays thinking on idle sessions" phantom-adoption bug).
  // This test ensures no future change re-introduces bg-shell adoption on the
  // resume path. If adoptAnonymousBackgroundShells were ever called from inside
  // performSpawn, the activity engine's anonymousBackgroundShellCount would get
  // a phantom value, pinning the session in 'thinking' indefinitely (the exact
  // bug this branch fixes).
  //
  // Tier: Unit (no PTY, no OS, no IPC - pure mock collaborators).

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('resuming: true - telemetry.initSession called, adoptAnonymousBackgroundShells NOT called', async () => {
    const context = makeContext();
    // Expose adoptAnonymousBackgroundShells as a spy on the telemetry stub.
    // In production this method lives on ActivityEngine (not SessionTelemetry
    // directly), but having it present on the mock lets us verify it was never
    // called even if a future change incorrectly wires the path.
    const adoptSpy = vi.fn();
    (context.telemetry as Record<string, unknown>).adoptAnonymousBackgroundShells = adoptSpy;

    const input = makeInput({ resuming: true });
    await performSpawn(input, context);

    // initSession must still be called on the resume path - this initialises
    // activity-engine state for the resumed session.
    expect(context.telemetry.initSession).toHaveBeenCalledOnce();
    // adoptAnonymousBackgroundShells must NOT be called.
    expect(adoptSpy).not.toHaveBeenCalled();
  });

  it('resuming: false (fresh spawn) - adoptAnonymousBackgroundShells NOT called', async () => {
    // Confirms the method was not added to the spawn path for fresh sessions
    // either - it has no production caller in session-spawn-flow.ts.
    const context = makeContext();
    const adoptSpy = vi.fn();
    (context.telemetry as Record<string, unknown>).adoptAnonymousBackgroundShells = adoptSpy;

    const input = makeInput({ resuming: false });
    await performSpawn(input, context);

    expect(context.telemetry.initSession).toHaveBeenCalledOnce();
    expect(adoptSpy).not.toHaveBeenCalled();
  });
});

describe('performSpawn - scrollback carry-over geometry', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('asks the host to carry the old ring over, and drops the old session once the spawn lands', async () => {
    const context = makeContext();
    seedRing(context, 'old-session-id', 'carried bytes');
    // An existing session for the task makes this a respawn; pty: null skips
    // the orphan-kill path so no fake PTY shape is needed.
    context.registry.set('old-session-id', {
      id: 'old-session-id',
      taskId: 'task-001',
      projectId: 'project-001',
      pty: null,
      status: 'running',
    } as never);

    await performSpawn(makeInput(), context);

    // The host reads the old ring and its geometry, which is what keeps the
    // replay geometry gate accurate across a respawn. Main drops the old
    // session after the spawn, so a cancelled spawn would have left it intact.
    const params = lastSpawnParams(context);
    expect(params.carryoverFromSessionId).toBe('old-session-id');
    expect(ringOf(context, makeInput().id!)).toBe('carried bytes');
    expect(ringOf(context, 'old-session-id')).toBe('');
  });
});

describe('performSpawn - first-output latch cleanup', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('drops the OLD session\'s first-output latch on respawn over an existing session', async () => {
    // A latched entry surviving under a reused id would permanently suppress
    // 'first-output' for the new session - and with it the post-first-output
    // geometry re-assert (the spawn-race fix).
    const context = makeContext();
    context.registry.set('old-session-id', {
      id: 'old-session-id',
      taskId: 'task-001',
      projectId: 'project-001',
      pty: null,
      status: 'running',
    } as never);

    await performSpawn(makeInput(), context);

    expect(context.firstOutputTracker.removeSession).toHaveBeenCalledExactlyOnceWith('old-session-id');
  });

  it('never touches the tracker on a fresh spawn (no existing session)', async () => {
    const context = makeContext();

    await performSpawn(makeInput(), context);

    expect(context.firstOutputTracker.removeSession).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// One row per task: a spawn drains EVERY stale registry row for its task.
//
// The observed leak: a paused task collected a placeholder per recovery pass,
// then a settings restart suspended its live row in place and respawned. The
// spawn evicted only `findByTaskId`'s first match (the placeholder), so the
// registry ended as [suspended, running] and the renderer's first-wins
// consumers painted "Resume session" over the running agent.
// ---------------------------------------------------------------------------

/** Seed a registry row directly; only the fields the drain reads are set. */
function seedRow(
  context: SpawnFlowContext,
  row: {
    id: string;
    status: 'running' | 'queued' | 'suspended' | 'exited';
    startedAt?: string;
    isolatedSwimlaneId?: string | null;
  },
): void {
  context.registry.set(row.id, {
    id: row.id,
    taskId: 'task-001',
    projectId: 'project-001',
    pty: null,
    status: row.status,
    startedAt: row.startedAt,
    isolatedSwimlaneId: row.isolatedSwimlaneId ?? null,
  } as never);
}

const PLACEHOLDER_STARTED_AT = '2026-09-04T14:18:31.000Z';
const SUSPENDED_STARTED_AT = '2026-09-04T14:25:26.000Z';

describe('performSpawn - one row per task', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('drains a leaked placeholder AND the suspended-in-place row behind it', async () => {
    const context = makeContext();
    seedRow(context, { id: 'sess-placeholder', status: 'suspended', startedAt: PLACEHOLDER_STARTED_AT });
    seedRow(context, { id: 'sess-suspended', status: 'suspended', startedAt: SUSPENDED_STARTED_AT });
    const posted = vi.spyOn(context.host, 'post');

    await performSpawn(makeInput({ id: 'sess-respawn' }), context);

    const rows = context.registry.listByTaskId('task-001');
    expect(rows.map((row) => row.id)).toEqual(['sess-respawn']);
    expect(rows[0].status).toBe('running');
    for (const staleId of ['sess-placeholder', 'sess-suspended']) {
      expect(context.sessionFiles.detachPreservingFiles).toHaveBeenCalledWith(staleId);
      expect(context.sessionIdManager.removeSession).toHaveBeenCalledWith(staleId);
      expect(context.firstOutputTracker.removeSession).toHaveBeenCalledWith(staleId);
      expect(context.telemetry.removeSession).toHaveBeenCalledWith(staleId);
      expect(posted).toHaveBeenCalledWith({ type: 'removeSession', sessionId: staleId });
      expect(context.sessionFiles.removeSession).toHaveBeenCalledWith(staleId);
    }
    // The new session's own id is never dropped, though a promotion reuses it.
    expect(posted).not.toHaveBeenCalledWith({ type: 'removeSession', sessionId: 'sess-respawn' });
  });

  it.each([
    ['older row first', ['sess-older', 'sess-newer']],
    ['newer row first', ['sess-newer', 'sess-older']],
  ])('carries scrollback over from the most recently started sibling (%s)', async (_label, insertionOrder) => {
    const context = makeContext();
    for (const id of insertionOrder) {
      seedRow(context, {
        id,
        status: 'suspended',
        startedAt: id === 'sess-newer' ? SUSPENDED_STARTED_AT : PLACEHOLDER_STARTED_AT,
      });
    }
    seedRing(context, 'sess-newer', 'newer bytes');
    seedRing(context, 'sess-older', 'older bytes');

    await performSpawn(makeInput({ id: 'sess-respawn' }), context);

    expect(lastSpawnParams(context).carryoverFromSessionId).toBe('sess-newer');
    expect(ringOf(context, 'sess-respawn')).toBe('newer bytes');
  });

  it('settings restart: the row suspended in place is drained by its own respawn', async () => {
    // restartSessionForSettingsChange suspends in place (status flips, the PTY
    // is released, the row keeps its Map position) and then respawns. Nothing
    // else evicts that row; the respawn must.
    const context = makeContext();
    seedRow(context, { id: 'sess-live', status: 'suspended', startedAt: SUSPENDED_STARTED_AT });

    await performSpawn(makeInput({ id: 'sess-restarted' }), context);

    expect(context.registry.listByTaskId('task-001').map((row) => row.id)).toEqual(['sess-restarted']);
  });

  it('an isolated-column spawn replaces the suspended main row: one row per task, whatever the track', async () => {
    // The DB keeps a record per (task, isolation) so each track resumes its
    // own conversation; the registry holds only the task's CURRENT session.
    const context = makeContext();
    seedRow(context, { id: 'sess-main', status: 'suspended', isolatedSwimlaneId: null });

    await performSpawn(makeInput({ id: 'sess-review', isolatedSwimlaneId: 'lane-review' }), context);

    const rows = context.registry.listByTaskId('task-001');
    expect(rows.map((row) => row.id)).toEqual(['sess-review']);
    expect(rows[0].isolatedSwimlaneId).toBe('lane-review');
    // The main session's files stay on disk for its own later resume.
    expect(context.sessionFiles.detachPreservingFiles).toHaveBeenCalledWith('sess-main');
  });

  it('queue promotion: carries over from the suspended predecessor, not the placeholder whose id it reuses', async () => {
    // While a respawn waits for a slot the task holds [suspended, queued]. The
    // promotion spawns under the placeholder's own id, which has no scrollback;
    // the bytes to inherit are the predecessor's, even though the placeholder
    // started later.
    const context = makeContext();
    const queuedId = makeInput().id!;
    seedRow(context, { id: 'sess-suspended', status: 'suspended', startedAt: SUSPENDED_STARTED_AT });
    seedRow(context, { id: queuedId, status: 'queued', startedAt: '2026-09-04T14:25:33.000Z' });
    seedRing(context, 'sess-suspended', 'predecessor bytes');

    await performSpawn(makeInput(), context);

    expect(lastSpawnParams(context).carryoverFromSessionId).toBe('sess-suspended');
    expect(ringOf(context, queuedId)).toBe('predecessor bytes');
    const rows = context.registry.listByTaskId('task-001');
    expect(rows.map((row) => row.id)).toEqual([queuedId]);
    expect(rows[0].status).toBe('running');
  });

  it("queue promotion: a Command Terminal keeps the name set on its placeholder, and a user's mark", async () => {
    // A resume seeds the name on the row the spawn returns. At the session cap
    // that row is the queued placeholder, and the promotion replaces it.
    const context = makeContext();
    const queuedId = makeInput().id!;
    seedRow(context, { id: queuedId, status: 'queued', startedAt: SUSPENDED_STARTED_AT });
    Object.assign(context.registry.get(queuedId)!, { commandTerminalLabel: 'Fix the flaky drag test', commandTerminalNamedByUser: true });

    await performSpawn(makeInput(), context);

    const promoted = context.registry.get(queuedId)!;
    expect(promoted.status).toBe('running');
    expect(promoted.commandTerminalLabel).toBe('Fix the flaky drag test');
    expect(promoted.commandTerminalNamedByUser).toBe(true);
  });

  it('pickCarryoverSource fallback: a lone queued placeholder keeps its own (empty) carry-over as the only sibling', async () => {
    // Promoting a lone queued placeholder with no predecessor: the sibling
    // loop skips the row matching the reused id (it has no scrollback worth
    // reading yet), so `source` stays null - but that same row is
    // `siblings[0]`, and the `?? siblings[0]` fallback is what keeps it as the
    // carry-over source instead of falling through to no source at all.
    const context = makeContext();
    const queuedId = makeInput().id!;
    seedRow(context, { id: queuedId, status: 'queued', startedAt: SUSPENDED_STARTED_AT });

    await performSpawn(makeInput(), context);

    expect(lastSpawnParams(context).carryoverFromSessionId).toBe(queuedId);
  });

  it.each([
    ['undefined startedAt sibling first', ['sess-no-started-at', 'sess-timestamped']],
    ['timestamped sibling first', ['sess-timestamped', 'sess-no-started-at']],
  ])('prefers the sibling with a real startedAt over one with a missing value (%s)', async (_label, insertionOrder) => {
    // ISO-string comparison treats a missing startedAt as sorting oldest
    // ((startedAt || '') > (source.startedAt || '')), so a sibling with a real
    // timestamp must win regardless of which one the Map iterates first.
    const context = makeContext();
    for (const id of insertionOrder) {
      seedRow(context, {
        id,
        status: 'suspended',
        startedAt: id === 'sess-timestamped' ? SUSPENDED_STARTED_AT : undefined,
      });
    }
    seedRing(context, 'sess-timestamped', 'timestamped bytes');
    seedRing(context, 'sess-no-started-at', 'undated bytes');

    await performSpawn(makeInput({ id: 'sess-respawn' }), context);

    expect(lastSpawnParams(context).carryoverFromSessionId).toBe('sess-timestamped');
    expect(ringOf(context, 'sess-respawn')).toBe('timestamped bytes');
  });

  it('a failed spawn has already drained the stale rows and hands the carried scrollback to the failure placeholder', async () => {
    const context = makeContext();
    seedRow(context, { id: 'sess-placeholder', status: 'suspended', startedAt: PLACEHOLDER_STARTED_AT });
    seedRow(context, { id: 'sess-suspended', status: 'suspended', startedAt: SUSPENDED_STARTED_AT });
    seedRing(context, 'sess-suspended', 'carried bytes');
    vi.mocked(ptyModule.spawn).mockImplementationOnce(() => {
      throw new Error('spawn boom');
    });
    let rowsAtFailure: string[] | null = null;
    let scrollbackAtFailure: string | null = null;
    vi.mocked(handleSpawnFailure).mockImplementationOnce((_error, attempt, failureContext) => {
      rowsAtFailure = failureContext.registry.listByTaskId(attempt.input.taskId).map((row) => row.id);
      scrollbackAtFailure = attempt.previousScrollback;
      return { id: attempt.id, taskId: attempt.input.taskId, status: 'exited' } as never;
    });

    await performSpawn(makeInput({ id: 'sess-failed' }), context);

    // The real handler registers exactly one exited row, so the task ends at one.
    expect(rowsAtFailure).toEqual([]);
    expect(scrollbackAtFailure).toBe('carried bytes');
  });

  it('guards the mobile read-stream successor hop: the drain drops the paused sibling with no session-removed, before the new session-changed', async () => {
    // A phone's feed on a paused row ends naming the successor when it sees a
    // same-task session-changed AFTER its own row is gone from the registry
    // (handlers/read-stream.ts, onSessionChanged). A 'session-removed' for the
    // sibling would end the feed first and without the successor id, and a
    // sibling still in the registry when the new session is announced would
    // hold the hop back. So this drain must stay silent about the sibling and
    // must finish before the announcement.
    const context = makeContext();
    seedRow(context, { id: 'sess-paused', status: 'suspended', startedAt: SUSPENDED_STARTED_AT });
    const emittedEvents: string[] = [];
    let rowIdsAtSessionChanged: string[] | null = null;
    let pausedRowAtSessionChanged: unknown = 'session-changed was not observed';
    vi.mocked(context.emit).mockImplementation((event: string, ...args: unknown[]) => {
      emittedEvents.push(event);
      if (event === 'session-changed' && args[0] === 'sess-resumed') {
        rowIdsAtSessionChanged = context.registry.listByTaskId('task-001').map((row) => row.id);
        pausedRowAtSessionChanged = context.registry.get('sess-paused');
      }
    });

    await performSpawn(makeInput({ id: 'sess-resumed' }), context);

    // The announcement fired, and found the new session as the task's only row.
    expect(emittedEvents).toContain('session-changed');
    expect(rowIdsAtSessionChanged).toEqual(['sess-resumed']);
    expect(pausedRowAtSessionChanged).toBeUndefined();
    // Nothing announced the sibling's removal, at any point of the spawn.
    expect(emittedEvents).not.toContain('session-removed');
  });
});

describe('performSpawn - caller-owned session ID wiring', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
    vi.clearAllMocks();
  });

  it('case 1: agentSessionId set + adapter has sessionHistory -> attach called with correct args', async () => {
    const context = makeContext();
    const adapter = makeAdapter({ withSessionHistory: true });
    const input = makeInput({
      agentSessionId: 'qwen-owned-session-uuid-1234567890ab',
      agentParser: adapter,
      agentName: 'qwen',
    });

    await performSpawn(input, context);

    // sessionIdManager.init must receive hasKnownAgentSessionId=true
    expect(context.sessionIdManager.init).toHaveBeenCalledOnce();
    const initArgs = (context.sessionIdManager.init as ReturnType<typeof vi.fn>).mock.calls[0];
    // init(sessionId, agentParser, effectiveCwd, agentName, hasKnownAgentSessionId)
    expect(initArgs[4]).toBe(true);

    // sessionHistoryReader.attach must be called exactly once with the
    // correct shape derived from the input and the resolved cwd.
    expect(context.sessionHistoryReader.attach).toHaveBeenCalledOnce();
    const attachArgs = (context.sessionHistoryReader.attach as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(attachArgs.sessionId).toBe(input.id);
    expect(attachArgs.agentSessionId).toBe('qwen-owned-session-uuid-1234567890ab');
    expect(attachArgs.cwd).toBe('/home/dev/project');
    expect(attachArgs.hook).toBe(adapter.runtime!.sessionHistory);
    expect(attachArgs.agentName).toBe('qwen');
  });

  // The parser the history file is read with follows the row's stamp, so the
  // attach has to carry it, true and false alike.
  it('hands the session row\'s reportsBackgroundCommands stamp to attach', async () => {
    const attachedStamp = async (reportsBackground: boolean): Promise<unknown> => {
      const context = makeContext();
      const baseAdapter = makeAdapter({ withSessionHistory: true });
      const adapter = (reportsBackground
        ? { ...baseAdapter, backgroundCommands: { source: 'session-history', launchHint: false } }
        : baseAdapter) as AgentParser;
      await performSpawn(makeInput({ agentSessionId: 'owned-session-uuid-1234567890ab', agentParser: adapter }), context);
      expect(context.sessionHistoryReader.attach).toHaveBeenCalledOnce();
      return (context.sessionHistoryReader.attach as ReturnType<typeof vi.fn>).mock.calls[0][0].reportsBackgroundCommands;
    };
    expect(await attachedStamp(true)).toBe(true);
    expect(await attachedStamp(false)).toBe(false);
  });

  it('case 2: agentSessionId is null -> sessionHistoryReader.attach NOT called', async () => {
    const context = makeContext();
    const adapter = makeAdapter({ withSessionHistory: true });
    const input = makeInput({
      agentSessionId: null,
      agentParser: adapter,
      agentName: 'gemini',
    });

    await performSpawn(input, context);

    // The attach short-circuit requires agentSessionId to be truthy.
    expect(context.sessionHistoryReader.attach).not.toHaveBeenCalled();

    // sessionIdManager.init must receive hasKnownAgentSessionId=false (!!null = false).
    const initArgs = (context.sessionIdManager.init as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(initArgs[4]).toBe(false);
  });

  it('case 3: agentSessionId set but adapter has no sessionHistory -> attach NOT called', async () => {
    const context = makeContext();
    // Adapter declares sessionId capture but omits sessionHistory.
    const adapter = makeAdapter({ withSessionHistory: false });
    const input = makeInput({
      agentSessionId: 'caller-uuid-but-no-history-hook',
      agentParser: adapter,
      agentName: 'codex',
    });

    await performSpawn(input, context);

    // callerOwnedSessionHistory is undefined, so the if-guard short-circuits.
    expect(context.sessionHistoryReader.attach).not.toHaveBeenCalled();

    // hasKnownAgentSessionId is still true because agentSessionId is truthy.
    const initArgs = (context.sessionIdManager.init as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(initArgs[4]).toBe(true);
  });

  it('case 4: attach rejects -> spawn still resolves, console.warn is called', async () => {
    const context = makeContext();
    const attachError = new Error('history file not found');
    (context.sessionHistoryReader.attach as ReturnType<typeof vi.fn>).mockRejectedValue(attachError);

    const adapter = makeAdapter({ withSessionHistory: true });
    const input = makeInput({
      agentSessionId: 'kimi-owned-session-uuid-deadbeef0000',
      agentParser: adapter,
      agentName: 'kimi',
    });

    // performSpawn must resolve normally even though attach() rejected.
    // The rejection is caught by .catch() inside performSpawn and emitted
    // as a console.warn (fire-and-forget).
    const result = await performSpawn(input, context);
    expect(result).toBeDefined();
    expect(result.id).toBe(input.id);

    // attach() was called (the rejection fires after spawn returns).
    expect(context.sessionHistoryReader.attach).toHaveBeenCalledOnce();

    // Flush the microtask queue so the .catch() handler runs before we
    // assert the warning. A single `await Promise.resolve()` is enough
    // because the rejection chain is one microtask deep.
    await Promise.resolve();

    expect(warnSpy).toHaveBeenCalledOnce();
    const warnMessage = warnSpy.mock.calls[0]?.[0] as string;
    expect(warnMessage).toContain('[session-history] attach failed');
    // The session ID in the warning is the first 8 chars of input.id.
    expect(warnMessage).toContain(input.id!.slice(0, 8));
  });
});

describe('performSpawn - the agent session id on the registered row', () => {
  // A spawn that already knows its conversation (an id Kangentic chose, or a
  // chat created before launch) registers the row with it, so a reader that
  // looks before the agent reports anything (the Command Terminal's history,
  // the monitor) finds it. The capture pathways still overwrite it when the
  // agent reports another; none of them runs here (sessionIdManager is a stub).
  //
  // Red-green: dropping the `agentSessionId` spread from the row in
  // performSpawn leaves the first case's row without the id. Nothing else in
  // this file reads the registered row's id: the caller-owned wiring cases
  // above assert on sessionIdManager.init and sessionHistoryReader.attach,
  // which are fed from the input.
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('registers the row with the id the spawn was given, before any capture', async () => {
    const context = makeContext();

    const session = await performSpawn(makeInput({ agentSessionId: 'known-agent-session-id' }), context);

    expect(context.registry.get(session.id)?.agentSessionId).toBe('known-agent-session-id');
  });

  it.each([
    ['omitted', undefined],
    ['null', null],
  ])('leaves the id unset on the row when the spawn gave none (%s)', async (_name, agentSessionId) => {
    const context = makeContext();

    const session = await performSpawn(makeInput({ agentSessionId }), context);

    const row = context.registry.get(session.id);
    expect(row).toBeDefined();
    expect(row?.agentSessionId).toBeUndefined();
  });
});

describe('performSpawn - Windows cwd fixup write order', () => {
  // When resolveSpawnCwd returns a cwdFixupCommand (cmd.exe UNC pushd or
  // PowerShell bracket Set-Location), performSpawn must write the fixup RAW
  // into the PTY first, then write the initial command 200ms later so the
  // session lands in the real project directory. The writes are setTimeout-
  // based (100ms initial, 200ms fixup-to-command), so drive with fake timers.
  //
  // Red-green: drop the cwdFixupCommand write in session-spawn-flow.ts and the
  // first-write assertion goes red; require input.command for the fixup write
  // and the fixup-alone test goes red.
  //
  // Tier: Unit - pure mock collaborators, no PTY, no OS, no IPC.

  const ptySpawnMock = ptyModule.spawn as ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    // clearAllMocks resets call history but NOT a mockReturnValue implementation,
    // so restore the suite's no-prelude default here - a failing assertion in
    // the prelude test must not leak 'CLEARPRE; ' into byte-exact write
    // assertions elsewhere in this file.
    vi.mocked(buildSpawnClearPrelude).mockReturnValue('');
  });

  it('writes the fixup command first, then the initial command', async () => {
    vi.mocked(resolveSpawnCwd).mockReturnValueOnce({
      effectiveCwd: 'C:\\Users\\dev\\[foo]\\bar',
      cwdFixupCommand: "Set-Location -LiteralPath 'C:\\Users\\dev\\[foo]\\bar'",
    });

    const context = makeContext();
    const input = makeInput({ command: 'claude --resume abc' });

    await performSpawn(input, context);

    const writeMock = ptySpawnMock.mock.results[0]?.value.write as ReturnType<typeof vi.fn>;

    // Nothing written until the 100ms initial delay elapses.
    expect(writeMock).not.toHaveBeenCalled();

    vi.advanceTimersByTime(100);
    // Only the fixup so far - the command waits another 200ms.
    expect(writeMock).toHaveBeenCalledTimes(1);
    expect(writeMock.mock.calls[0][0]).toBe("Set-Location -LiteralPath 'C:\\Users\\dev\\[foo]\\bar'\r");

    vi.advanceTimersByTime(200);
    expect(writeMock).toHaveBeenCalledTimes(2);
    expect(writeMock.mock.calls[1][0]).toBe('claude --resume abc\r');
  });

  it('writes the fixup alone when there is no initial command', async () => {
    vi.mocked(resolveSpawnCwd).mockReturnValueOnce({
      effectiveCwd: 'C:\\Users\\dev\\[foo]\\bar',
      cwdFixupCommand: "Set-Location -LiteralPath 'C:\\Users\\dev\\[foo]\\bar'",
    });

    const context = makeContext();
    const input = makeInput({ command: '' });

    await performSpawn(input, context);

    const writeMock = ptySpawnMock.mock.results[0]?.value.write as ReturnType<typeof vi.fn>;

    vi.advanceTimersByTime(100);
    expect(writeMock).toHaveBeenCalledTimes(1);
    expect(writeMock.mock.calls[0][0]).toBe("Set-Location -LiteralPath 'C:\\Users\\dev\\[foo]\\bar'\r");

    // No command was scheduled, so advancing further writes nothing more.
    vi.advanceTimersByTime(200);
    expect(writeMock).toHaveBeenCalledTimes(1);
  });

  it('writes only the command (no fixup) when cwdFixupCommand is null', async () => {
    // Default mock returns cwdFixupCommand: null - the common non-Windows /
    // bracket-free case. The command is written directly, with no fixup and no
    // 200ms stagger.
    const context = makeContext();
    const input = makeInput({ command: 'echo hi' });

    await performSpawn(input, context);

    const writeMock = ptySpawnMock.mock.results[0]?.value.write as ReturnType<typeof vi.fn>;

    vi.advanceTimersByTime(100);
    expect(writeMock).toHaveBeenCalledTimes(1);
    expect(writeMock.mock.calls[0][0]).toBe('echo hi\r');
  });

  it('writes the fixup command RAW, bypassing adaptCommandForShell (only the initial command is adapted)', async () => {
    // The default adaptCommandForShell mock is identity, so it cannot tell
    // "written raw" apart from "routed through adaptCommandForShell and
    // happened to come back unchanged" - a regression that started routing
    // cwdFixupCommand through adaptCommandForShell (e.g. picking up
    // PowerShell's `& ` call-operator prefix, which would break the
    // `Set-Location` syntax) would slip past every other test in this
    // describe block. Override the mock with a non-identity transform for
    // this one call so the two paths are distinguishable.
    vi.mocked(resolveSpawnCwd).mockReturnValueOnce({
      effectiveCwd: 'C:\\Users\\dev\\[foo]\\bar',
      cwdFixupCommand: "Set-Location -LiteralPath 'C:\\Users\\dev\\[foo]\\bar'",
    });
    vi.mocked(adaptCommandForShell).mockImplementationOnce((cmd: string) => `ADAPTED:${cmd}`);

    const context = makeContext();
    const input = makeInput({ command: 'claude --resume abc' });

    await performSpawn(input, context);

    const writeMock = ptySpawnMock.mock.results[0]?.value.write as ReturnType<typeof vi.fn>;

    vi.advanceTimersByTime(100);
    vi.advanceTimersByTime(200);

    expect(writeMock).toHaveBeenCalledTimes(2);
    // The fixup must never pass through adaptCommandForShell, so no
    // "ADAPTED:" marker even though the override would add one to anything
    // routed through it.
    expect(writeMock.mock.calls[0][0]).toBe("Set-Location -LiteralPath 'C:\\Users\\dev\\[foo]\\bar'\r");
    // The initial command DOES go through adaptCommandForShell.
    expect(writeMock.mock.calls[1][0]).toBe('ADAPTED:claude --resume abc\r');
  });

  it('prefixes the shell clear prelude on every spawn that types a command, transient ones included', async () => {
    // The prelude makes the SHELL erase its startup preamble and command
    // echo at execution time (see buildSpawnClearPrelude) - the source-level
    // guard that stays valid across pwsh/ConPTY updates. A transient session
    // types an agent command too (a Command Terminal ends with its agent, and
    // a workflow's agent is no shell), so skipping it there left the typed
    // `& "...claude.EXE" ...` line above the agent's banner (#853).
    const spawns = [
      { label: 'task agent', input: makeInput({ command: 'claude --resume abc' }) },
      {
        label: 'Command Terminal',
        input: makeInput({
          id: 'transient-session-id-000000000',
          taskId: 'task-002',
          command: 'claude --permission-mode auto',
          transient: true,
          commandTerminalSlot: 'slot-1',
        }),
      },
      {
        label: 'workflow agent',
        input: makeInput({
          id: 'workflow-session-id-0000000000',
          taskId: 'workflow-1',
          command: 'claude --permission-mode plan',
          transient: true,
          workflowId: 'workflow-1',
        }),
      },
    ];

    for (const spawn of spawns) {
      vi.clearAllMocks();
      vi.mocked(buildSpawnClearPrelude).mockReturnValue('CLEARPRE; ');
      await performSpawn(spawn.input, makeContext());
      vi.advanceTimersByTime(100);
      const writeMock = ptySpawnMock.mock.results[0]?.value.write as ReturnType<typeof vi.fn>;
      expect(writeMock.mock.calls[0][0], spawn.label).toBe(`CLEARPRE; ${spawn.input.command}\r`);
    }
    // The suite-default '' prelude is restored by this block's afterEach, so a
    // failing assertion above cannot leak 'CLEARPRE; ' into later tests.
  });

  it('types nothing into a transient bare shell, so the prelude never clears a shell with no command', async () => {
    vi.mocked(buildSpawnClearPrelude).mockReturnValue('CLEARPRE; ');

    await performSpawn(
      makeInput({ id: 'transient-session-id-000000000', taskId: 'task-002', command: '', transient: true }),
      makeContext(),
    );

    const writeMock = ptySpawnMock.mock.results[0]?.value.write as ReturnType<typeof vi.fn>;
    vi.advanceTimersByTime(300);
    expect(writeMock).not.toHaveBeenCalled();
  });

  it('the prelude rides the cwd-fixup deferred write', async () => {
    // Both write-order mechanisms active at once: a Windows cwd fixup (100ms
    // write, then the command 200ms later) AND a non-empty clear prelude. The
    // fixup is written RAW - no prelude, since it is not the typed agent
    // command - while the prelude rides along on the DEFERRED command write
    // that follows it. A regression that prefixed the prelude onto the fixup
    // write instead of the command write would pass the other tests in this
    // describe block (which never combine both mocks at once) but fail here.
    vi.mocked(resolveSpawnCwd).mockReturnValueOnce({
      effectiveCwd: 'C:\\Users\\dev\\[foo]\\bar',
      cwdFixupCommand: "Set-Location -LiteralPath 'C:\\Users\\dev\\[foo]\\bar'",
    });
    vi.mocked(buildSpawnClearPrelude).mockReturnValue('CLEARPRE; ');

    const context = makeContext();
    const input = makeInput({ command: 'claude --resume abc' });

    await performSpawn(input, context);

    const writeMock = ptySpawnMock.mock.results[0]?.value.write as ReturnType<typeof vi.fn>;

    vi.advanceTimersByTime(100);
    // The fixup write at 100ms carries no prelude - it is not the typed
    // command, and prefixing it would corrupt the Set-Location syntax.
    expect(writeMock).toHaveBeenCalledTimes(1);
    expect(writeMock.mock.calls[0][0]).toBe("Set-Location -LiteralPath 'C:\\Users\\dev\\[foo]\\bar'\r");

    vi.advanceTimersByTime(200);
    // The deferred command write at +200ms carries the prelude.
    expect(writeMock).toHaveBeenCalledTimes(2);
    expect(writeMock.mock.calls[1][0]).toBe('CLEARPRE; claude --resume abc\r');
  });

  it('skips the deferred writes once the session no longer owns the PTY', async () => {
    // The timers hold the raw ptyProcess, not session.pty. Every kill /
    // respawn / exit path nulls session.pty in its own tick, before the 100ms
    // write fires; the write must notice rather than type into a dead ConPTY
    // handle (node-pty throws) or into a successor session's shell.
    vi.mocked(resolveSpawnCwd).mockReturnValueOnce({
      effectiveCwd: 'C:\\Users\\dev\\[foo]\\bar',
      cwdFixupCommand: "Set-Location -LiteralPath 'C:\\Users\\dev\\[foo]\\bar'",
    });

    const context = makeContext();
    const input = makeInput({ command: 'claude --resume abc' });

    await performSpawn(input, context);

    const writeMock = ptySpawnMock.mock.results[0]?.value.write as ReturnType<typeof vi.fn>;
    const session = context.registry.get(input.id!);
    expect(session?.pty).not.toBeNull();
    session!.pty = null;

    vi.advanceTimersByTime(300);
    expect(writeMock).not.toHaveBeenCalled();
  });

  it('tolerates node-pty throwing on a write to a PTY that died between the timer arming and firing', async () => {
    const context = makeContext();
    const input = makeInput({ command: 'echo hi' });

    await performSpawn(input, context);

    const writeMock = ptySpawnMock.mock.results[0]?.value.write as ReturnType<typeof vi.fn>;
    writeMock.mockImplementationOnce(() => {
      throw new Error('EPIPE');
    });

    expect(() => vi.advanceTimersByTime(100)).not.toThrow();
    expect(writeMock).toHaveBeenCalledTimes(1);
  });
});

describe('performSpawn - activity engine initialTurnActive seed (thinking vs idle)', () => {
  // The activity-indicator feature added a third argument to
  // telemetry.initSession: `initialTurnActive`. performSpawn derives it as
  // `!input.resuming && !input.transient && input.seedIdle !== true`. This suite
  // pins that derivation so a future change to the expression (e.g. hardcoding
  // true/false or dropping the transient or seedIdle guard) is caught immediately.
  //
  // Red-green: change `!input.resuming && !input.transient` in
  // session-spawn-flow.ts to `false` and the fresh-spawn test goes red
  // (initSession receives false instead of true). Change it to `true` and the
  // resuming / transient tests go red (initSession receives true instead of
  // false).
  //
  // Tier: Unit - pure mock collaborators, no PTY, no OS, no IPC.

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('fresh spawn (not resuming, not transient) passes initialTurnActive=true to telemetry', async () => {
    // A brand-new task spawn is already processing its initial prompt, so the
    // activity engine must seed 'thinking' immediately - no idle flash during boot.
    const context = makeContext();
    const input = makeInput({ resuming: false, transient: false });

    await performSpawn(input, context);

    expect(context.telemetry.initSession).toHaveBeenCalledOnce();
    const initArgs = (context.telemetry.initSession as ReturnType<typeof vi.fn>).mock.calls[0];
    // initSession(sessionId, agentParser, initialTurnActive)
    // Third argument must be true for a fresh task spawn.
    expect(initArgs[2]).toBe(true);
  });

  it('resuming spawn passes initialTurnActive=false to telemetry (seeds idle)', async () => {
    // A resumed session comes up waiting for the user at a quiet prompt - it is
    // NOT processing a new prompt. The engine must seed 'idle', not 'thinking'.
    const context = makeContext();
    const input = makeInput({ resuming: true, transient: false });

    await performSpawn(input, context);

    expect(context.telemetry.initSession).toHaveBeenCalledOnce();
    const initArgs = (context.telemetry.initSession as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(initArgs[2]).toBe(false);
  });

  it('transient command-terminal spawn passes initialTurnActive=false to telemetry (seeds idle)', async () => {
    // A transient (command-terminal) spawn awaits the user's first command, so it
    // starts idle too. The expression !resuming && !transient must cover both
    // the resuming and the transient flag independently.
    const context = makeContext();
    const input = makeInput({ resuming: false, transient: true });

    await performSpawn(input, context);

    expect(context.telemetry.initSession).toHaveBeenCalledOnce();
    const initArgs = (context.telemetry.initSession as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(initArgs[2]).toBe(false);
  });

  // `seedIdle` is the early agent's flag: a fresh task spawn launched while its
  // worktree's setup script runs carries no prompt, so seeding it thinking would
  // show a working card for an agent that is parked at its input box.
  //
  // Red-green: drop `&& input.seedIdle !== true` from the initSession call in
  // session-spawn-flow.ts and the seedIdle test goes red (initSession receives
  // true, the thinking seed, instead of false).

  it('a fresh task spawn with seedIdle passes initialTurnActive=false to telemetry (seeds idle)', async () => {
    const context = makeContext();
    const input = makeInput({ resuming: false, transient: false, seedIdle: true });

    await performSpawn(input, context);

    expect(context.telemetry.initSession).toHaveBeenCalledOnce();
    const initArgs = (context.telemetry.initSession as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(initArgs[2]).toBe(false);
  });

  it('a fresh task spawn with seedIdle explicitly false still seeds thinking', async () => {
    // Only `seedIdle: true` flips the seed. A caller that spreads the flag as
    // false (or leaves it off, as the fresh-spawn test above does) keeps the
    // thinking seed, so the flag cannot turn every spawn idle by being merely present.
    const context = makeContext();
    const input = makeInput({ resuming: false, transient: false, seedIdle: false });

    await performSpawn(input, context);

    expect(context.telemetry.initSession).toHaveBeenCalledOnce();
    const initArgs = (context.telemetry.initSession as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(initArgs[2]).toBe(true);
  });
});

describe('performSpawn - the resolved permission mode rides on the session', () => {
  // The spawn analytics event fires inside spawn(), before the caller inserts
  // the session's record, so it reads the mode off the registry row.

  it('records the input\'s permission mode on the registry row', async () => {
    const context = makeContext();
    const input = makeInput({ permissionMode: 'plan' });

    await performSpawn(input, context);

    expect(context.registry.getSessionPermissionMode(input.id!)).toBe('plan');
  });

  it('records none for a spawn that passes none (a Command Terminal)', async () => {
    const context = makeContext();
    const input = makeInput({ transient: true });

    await performSpawn(input, context);

    expect(context.registry.getSessionPermissionMode(input.id!)).toBeNull();
  });
});

describe('performSpawn - earlier runs load', () => {
  // A resume is a new session record, so the pill's tool-call count needs the
  // track's earlier runs. performSpawn hands the new session to the manager's
  // loader once its row is registered and telemetry initialised, and before
  // the status-file reader can stamp a first usage without them.

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('loads the earlier runs once, after initSession and before the status reader attaches', async () => {
    const context = makeContext();
    const order: string[] = [];
    vi.mocked(context.telemetry.initSession).mockImplementation(() => { order.push('initSession'); });
    vi.mocked(context.statusFileReader.attach).mockImplementation(() => { order.push('statusFileReader.attach'); });
    let rowRegistered = false;
    context.loadEarlierRuns = vi.fn((sessionId: string) => {
      rowRegistered = context.registry.get(sessionId) !== undefined;
      order.push('loadEarlierRuns');
    });
    const input = makeInput({ resuming: true, statusOutputPath: '/home/dev/project/.kangentic/sessions/s/status.json' });

    await performSpawn(input, context);

    expect(context.loadEarlierRuns).toHaveBeenCalledOnce();
    expect(context.loadEarlierRuns).toHaveBeenCalledWith(input.id);
    expect(rowRegistered).toBe(true);
    expect(order.indexOf('loadEarlierRuns')).toBe(order.indexOf('initSession') + 1);
    expect(order.indexOf('loadEarlierRuns')).toBeLessThan(order.indexOf('statusFileReader.attach'));
  });
});

describe('performSpawn - cols/rows precedence', () => {
  // Pins the precedence chain documented at session-spawn-flow.ts lines
  // 167-192: takePendingResize's stashed grid wins over a caller-supplied
  // input.cols/rows, which in turn wins over the DEFAULT_PTY_COLS/ROWS
  // fallback. Also pins the clamp applied to input.cols/rows (mirroring
  // SessionManager.resize's clamp) before the value can reach pty.spawn.
  //
  // Pending grid (200x60) and input grid (100x40) are chosen to be
  // distinguishable from each other AND from the 120x30 default, so a test
  // asserting the wrong value in the chain cannot pass by accident.
  //
  // Red-green: for each case, the corresponding source line in
  // session-spawn-flow.ts was temporarily reverted (see the report), the
  // test observed red, and the source was restored to observe green.
  //
  // Tier: Unit - pure mock collaborators, no PTY, no OS, no IPC.

  const ptySpawnMock = ptyModule.spawn as ReturnType<typeof vi.fn>;

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('case (a): uses input.cols/rows when set and no pendingResize is stashed', async () => {
    const context = makeContext();
    const input = makeInput({ cols: 100, rows: 40 });

    await performSpawn(input, context);

    expect(ptySpawnMock).toHaveBeenCalledOnce();
    const spawnOptions = ptySpawnMock.mock.calls[0]?.[2] as { cols: number; rows: number };
    expect(spawnOptions.cols).toBe(100);
    expect(spawnOptions.rows).toBe(40);
  });

  it('case (b): a stashed pendingResize wins over input.cols/rows when both are present', async () => {
    const context = makeContext();
    (context.takePendingResize as ReturnType<typeof vi.fn>).mockReturnValue({ cols: 200, rows: 60 });
    const input = makeInput({ cols: 100, rows: 40 });

    await performSpawn(input, context);

    const spawnOptions = ptySpawnMock.mock.calls[0]?.[2] as { cols: number; rows: number };
    expect(spawnOptions.cols).toBe(200);
    expect(spawnOptions.rows).toBe(60);
  });

  it('case (c): falls back to DEFAULT_PTY_COLS/ROWS when neither pendingResize nor input.cols/rows is set', async () => {
    const context = makeContext();
    const input = makeInput();

    await performSpawn(input, context);

    const spawnOptions = ptySpawnMock.mock.calls[0]?.[2] as { cols: number; rows: number };
    expect(spawnOptions.cols).toBe(DEFAULT_PTY_COLS);
    expect(spawnOptions.rows).toBe(DEFAULT_PTY_ROWS);
  });

  describe('the grid inherited from the row a respawn replaces', () => {
    const INHERITED = { cols: 190, rows: 50 };

    function contextWithPredecessor(): SpawnFlowContext {
      const context = makeContext();
      context.registry.set('predecessor-id', {
        id: 'predecessor-id',
        taskId: 'task-001',
        projectId: 'project-001',
        pty: null,
        status: 'suspended',
      } as never);
      context.inheritedGrid = vi.fn(() => INHERITED);
      return context;
    }

    function spawnGrid(): [number, number] {
      const spawnOptions = ptySpawnMock.mock.calls[0]?.[2] as { cols: number; rows: number };
      return [spawnOptions.cols, spawnOptions.rows];
    }

    it('case (f): beats the default when nothing else names a grid, and is asked about the predecessor', async () => {
      const context = contextWithPredecessor();

      await performSpawn(makeInput(), context);

      expect(spawnGrid()).toEqual([190, 50]);
      expect(context.inheritedGrid).toHaveBeenCalledWith(expect.objectContaining({ id: 'predecessor-id' }));
    });

    it('case (g): a caller-supplied grid and a stashed resize both win over it', async () => {
      const callerContext = contextWithPredecessor();
      await performSpawn(makeInput({ cols: 100, rows: 40 }), callerContext);
      expect(spawnGrid()).toEqual([100, 40]);

      ptySpawnMock.mockClear();
      const stashContext = contextWithPredecessor();
      (stashContext.takePendingResize as ReturnType<typeof vi.fn>).mockReturnValue({ cols: 200, rows: 60 });
      await performSpawn(makeInput(), stashContext);
      expect(spawnGrid()).toEqual([200, 60]);
    });

    it('case (h): a queue promotion never inherits from its own placeholder', async () => {
      const context = makeContext();
      context.registry.set('input-session-id-0000-000000000000', {
        id: 'input-session-id-0000-000000000000',
        taskId: 'task-001',
        projectId: 'project-001',
        pty: null,
        status: 'queued',
      } as never);
      context.inheritedGrid = vi.fn(() => INHERITED);

      await performSpawn(makeInput(), context);

      expect(context.inheritedGrid).not.toHaveBeenCalled();
      expect(spawnGrid()).toEqual([DEFAULT_PTY_COLS, DEFAULT_PTY_ROWS]);
    });

    it('case (j): a restored grid applies only when nothing above it names one', async () => {
      const restored = { cols: 210, rows: 48 };

      // No predecessor: the restored grid, as vetted by the caller's policy.
      const bare = makeContext();
      bare.restoredGrid = vi.fn((grid: { cols: number; rows: number }) => grid);
      await performSpawn(makeInput({ restoredGrid: restored }), bare);
      expect(spawnGrid()).toEqual([210, 48]);
      expect(bare.restoredGrid).toHaveBeenCalledWith(restored);

      // An inherited grid wins over it.
      ptySpawnMock.mockClear();
      const withPredecessor = contextWithPredecessor();
      withPredecessor.restoredGrid = vi.fn((grid: { cols: number; rows: number }) => grid);
      await performSpawn(makeInput({ restoredGrid: restored }), withPredecessor);
      expect(spawnGrid()).toEqual([190, 50]);

      // A policy that refuses it, or a context without one, leaves the default.
      ptySpawnMock.mockClear();
      const refusing = makeContext();
      refusing.restoredGrid = vi.fn(() => undefined);
      await performSpawn(makeInput({ restoredGrid: restored }), refusing);
      expect(spawnGrid()).toEqual([DEFAULT_PTY_COLS, DEFAULT_PTY_ROWS]);

      ptySpawnMock.mockClear();
      await performSpawn(makeInput({ restoredGrid: restored }), makeContext());
      expect(spawnGrid()).toEqual([DEFAULT_PTY_COLS, DEFAULT_PTY_ROWS]);
    });

    it('case (i): the new row records its spawn grid for its own successor', async () => {
      const context = contextWithPredecessor();

      await performSpawn(makeInput(), context);

      expect(context.registry.get('input-session-id-0000-000000000000')?.lastPtyGrid).toEqual(INHERITED);
    });

    it('case (k): forgets the grids kept for the row a respawn replaces, never a promotion\'s own', async () => {
      // A new-id respawn replaces the predecessor and nothing reads its stash,
      // desktop restore target or pending park again, so they are dropped.
      const respawn = contextWithPredecessor();
      respawn.forgetSessionGrid = vi.fn();
      await performSpawn(makeInput(), respawn);
      expect(respawn.forgetSessionGrid).toHaveBeenCalledTimes(1);
      expect(respawn.forgetSessionGrid).toHaveBeenCalledWith('predecessor-id');

      // A queue promotion keeps its id, so what the placeholder holds (the
      // desktop's restore target above all) belongs to the session being born.
      ptySpawnMock.mockClear();
      const promotion = makeContext();
      promotion.registry.set('input-session-id-0000-000000000000', {
        id: 'input-session-id-0000-000000000000',
        taskId: 'task-001',
        projectId: 'project-001',
        pty: null,
        status: 'queued',
      } as never);
      promotion.forgetSessionGrid = vi.fn();
      await performSpawn(makeInput(), promotion);
      expect(promotion.forgetSessionGrid).not.toHaveBeenCalled();
    });

    it('case (l): forgets the transcript anchors kept for the row a respawn replaces, never a promotion\'s own', async () => {
      // The replaced row ends no more turns under its id, so the idle copy and
      // the turn entry the session manager holds for it would otherwise
      // outlive it.
      const respawn = contextWithPredecessor();
      respawn.forgetTranscriptAnchors = vi.fn();
      await performSpawn(makeInput(), respawn);
      expect(respawn.forgetTranscriptAnchors).toHaveBeenCalledTimes(1);
      expect(respawn.forgetTranscriptAnchors).toHaveBeenCalledWith('predecessor-id');

      // A queue promotion keeps its id: the placeholder it drains is the
      // session being born, and its anchors are the new session's own.
      ptySpawnMock.mockClear();
      const promotion = makeContext();
      promotion.registry.set('input-session-id-0000-000000000000', {
        id: 'input-session-id-0000-000000000000',
        taskId: 'task-001',
        projectId: 'project-001',
        pty: null,
        status: 'queued',
      } as never);
      promotion.forgetTranscriptAnchors = vi.fn();
      await performSpawn(makeInput(), promotion);
      // The drain did visit the placeholder, so the id check is what spares it.
      expect(promotion.telemetry.removeSession).toHaveBeenCalledWith('input-session-id-0000-000000000000');
      expect(promotion.forgetTranscriptAnchors).not.toHaveBeenCalled();
    });
  });

  it('case (d): takePendingResize is consumed exactly once, unconditionally, keyed on the resolved session id', async () => {
    // Pins the "called unconditionally" invariant documented at line 176-177:
    // the pending entry must be consumed even when input.cols/rows also
    // applies, never gated behind an `if (input.cols === undefined)` check.
    const context = makeContext();
    const input = makeInput({ cols: 100, rows: 40 });

    await performSpawn(input, context);

    expect(context.takePendingResize).toHaveBeenCalledTimes(1);
    expect(context.takePendingResize).toHaveBeenCalledWith(input.id);
  });

  it('case (e1): clamps input.cols=0 to the minimum of 2', async () => {
    const context = makeContext();
    const input = makeInput({ cols: 0, rows: 40 });

    await performSpawn(input, context);

    const spawnOptions = ptySpawnMock.mock.calls[0]?.[2] as { cols: number; rows: number };
    expect(spawnOptions.cols).toBe(2);
    expect(spawnOptions.rows).toBe(40);
  });

  it('case (e2): clamps input.rows=0 to the minimum of 1', async () => {
    const context = makeContext();
    const input = makeInput({ cols: 100, rows: 0 });

    await performSpawn(input, context);

    const spawnOptions = ptySpawnMock.mock.calls[0]?.[2] as { cols: number; rows: number };
    expect(spawnOptions.cols).toBe(100);
    expect(spawnOptions.rows).toBe(1);
  });

  it('case (e3): a non-finite input.cols (NaN) is treated as absent and falls through to DEFAULT_PTY_COLS', async () => {
    const context = makeContext();
    const input = makeInput({ cols: NaN, rows: 40 });

    await performSpawn(input, context);

    const spawnOptions = ptySpawnMock.mock.calls[0]?.[2] as { cols: number; rows: number };
    expect(spawnOptions.cols).toBe(DEFAULT_PTY_COLS);
    expect(spawnOptions.rows).toBe(40);
  });

  it('case (e4): floors a non-integer input.cols (100.7) to 100', async () => {
    const context = makeContext();
    const input = makeInput({ cols: 100.7, rows: 40 });

    await performSpawn(input, context);

    const spawnOptions = ptySpawnMock.mock.calls[0]?.[2] as { cols: number; rows: number };
    expect(spawnOptions.cols).toBe(100);
    expect(spawnOptions.rows).toBe(40);
  });
});

describe('performSpawn - a resize stashed while the spawn waits on the host', () => {
  // A queue promotion keeps its id, and its placeholder row stays 'queued' with
  // no PTY through the host round trip. takePendingResize has already run by
  // then, so a resize that reaches the placeholder in that window (a renderer
  // fit, or a phone's subscribe-time park) is stashed for a spawn that will
  // never read it. discardPendingResize drops it once the live row exists, so
  // it cannot outlive the PTY and outrank the PTY's real grid later.
  //
  // Tier: Unit - the SessionManager end of this (the orphan reaching
  // successorGridFor) is pinned in session-manager.test.ts, 'Respawn grid'.

  const PLACEHOLDER_ID = 'input-session-id-0000-000000000000';

  function contextWithQueuedPlaceholder(): SpawnFlowContext {
    const context = makeContext();
    context.registry.set(PLACEHOLDER_ID, {
      id: PLACEHOLDER_ID,
      taskId: 'task-001',
      projectId: 'project-001',
      pty: null,
      status: 'queued',
    } as never);
    return context;
  }

  it('discards the stash under the spawn id, after the registry holds the live row', async () => {
    const context = contextWithQueuedPlaceholder();
    const statusWhenDiscarded: Array<string | undefined> = [];
    context.discardPendingResize = vi.fn((sessionId: string) => {
      statusWhenDiscarded.push(context.registry.get(sessionId)?.status);
    });

    await performSpawn(makeInput(), context);

    expect(context.discardPendingResize).toHaveBeenCalledTimes(1);
    expect(context.discardPendingResize).toHaveBeenCalledWith(PLACEHOLDER_ID);
    // Any other status (or no row at all) would mean the discard ran before
    // the live row replaced the placeholder, i.e. before the window it exists
    // to close had ended.
    expect(statusWhenDiscarded).toEqual(['running']);
  });
});

describe('performSpawn - onExit fallback ordering: branch-pushed before pr-candidate', () => {
  // The onExit handler emits the pushed-branch fallback immediately BEFORE the
  // PR-candidate fallback, with a comment claiming this is deliberate: both
  // land on the same per-task queue (recordPushedBranchForSession runs
  // synchronously up to its `await withTaskLock`), so the branch-pushed
  // listener enqueues before the pr-candidate listener's resolve can run.
  //
  // Every other test in this file (and in session-exit-intentional.test.ts)
  // stubs takePendingPushedBranch to null and/or hasPendingPRCommand to
  // false, so neither fallback branch executes and swapping the two blocks
  // in session-spawn-flow.ts would pass every one of them. This test makes
  // BOTH preconditions true and asserts the OBSERVED emit order, not merely
  // that each mock was called.
  //
  // Red-green: swapped the two emit blocks in session-spawn-flow.ts (emitting
  // 'pr-candidate' before consuming/emitting the pending pushed branch) -
  // this test went red (branchPushedIndex > prCandidateIndex); restored the
  // source order - green again.
  //
  // Tier: Unit - pure mock collaborators, no PTY, no OS, no IPC.

  beforeEach(() => {
    ptyExitHarness.onExitCallback = null;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('emits branch-pushed before pr-candidate when both are pending at PTY exit', async () => {
    const context = makeContext();
    (context.telemetry.takePendingPushedBranch as ReturnType<typeof vi.fn>).mockReturnValue('feature/pending-branch');
    (context.telemetry.hasPendingPRCommand as ReturnType<typeof vi.fn>).mockReturnValue(true);

    const input = makeInput();
    await performSpawn(input, context);
    seedRing(context, input.id!, 'scrollback bytes');

    expect(ptyExitHarness.onExitCallback).toBeTypeOf('function');
    ptyExitHarness.onExitCallback!({ exitCode: 0 });
    // The PR fallback reads the ring from the host before it emits, and that
    // read takes however many turns the host round trip takes. Wait for the
    // emit itself (the later of the two events) instead of counting microtask
    // turns, which is a guess about the transport's depth.
    const emitMock = context.emit as unknown as ReturnType<typeof vi.fn>;
    await vi.waitFor(() => {
      expect(emitMock.mock.calls.map((call) => call[0] as string)).toContain('pr-candidate');
    });
    const eventOrder = emitMock.mock.calls.map((call) => call[0] as string);
    const branchPushedIndex = eventOrder.indexOf('branch-pushed');
    const prCandidateIndex = eventOrder.indexOf('pr-candidate');

    // Both fallbacks must actually have fired (the preconditions were set up
    // to make both true) ...
    expect(branchPushedIndex).toBeGreaterThanOrEqual(0);
    expect(prCandidateIndex).toBeGreaterThanOrEqual(0);
    // ... and branch-pushed must land on the queue first.
    expect(branchPushedIndex).toBeLessThan(prCandidateIndex);

    expect(emitMock.mock.calls[branchPushedIndex]).toEqual(['branch-pushed', input.id, 'feature/pending-branch']);
    expect(emitMock.mock.calls[prCandidateIndex]).toEqual(['pr-candidate', input.id, 'scrollback bytes']);
  });
});

describe('performSpawn - onPtyExited runs after every exit listener', () => {
  // SessionManager ends a Command Terminal in onPtyExited (its row and
  // directory go). It must run AFTER the 'exit' emit: the crash push, a
  // phone's session-ended and the renderer's status patch all read the row
  // while handling that exit.
  //
  // Red-green: calling onPtyExited before `context.emit('exit', ...)` fails the
  // order assertion; dropping the call fails the call assertion.

  beforeEach(() => {
    ptyExitHarness.onExitCallback = null;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('calls onPtyExited with the session id, after the exit has been announced', async () => {
    const context = makeContext();
    const order: string[] = [];
    (context.emit as unknown as ReturnType<typeof vi.fn>).mockImplementation((event: string) => { order.push(`emit:${event}`); });
    const onPtyExited = vi.fn((sessionId: string) => { order.push(`onPtyExited:${sessionId}`); });
    (context as { onPtyExited?: (sessionId: string) => void }).onPtyExited = onPtyExited;

    const input = makeInput({ transient: true });
    await performSpawn(input, context);
    order.length = 0;

    ptyExitHarness.onExitCallback!({ exitCode: 1 });

    expect(onPtyExited).toHaveBeenCalledWith(input.id);
    expect(order.indexOf('emit:exit')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf(`onPtyExited:${input.id}`)).toBeGreaterThan(order.indexOf('emit:exit'));
  });
});

describe('performSpawn - a PTY exit tells the session id manager', () => {
  // The id manager ends the folder scan of a session whose agent is gone, so a row kept after
  // the exit (suspended, or exited with no id) neither takes a sibling's session nor reads as a
  // sibling still scanning. Red-green: dropping the `noteExited` call fails the assertion.

  beforeEach(() => {
    ptyExitHarness.onExitCallback = null;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('calls noteExited with the session id on the exit, and not before it', async () => {
    const context = makeContext();
    const input = makeInput();
    await performSpawn(input, context);
    expect(context.sessionIdManager.noteExited).not.toHaveBeenCalled();

    ptyExitHarness.onExitCallback!({ exitCode: 0 });

    expect(context.sessionIdManager.noteExited).toHaveBeenCalledWith(input.id);
    expect(context.sessionIdManager.noteExited).toHaveBeenCalledTimes(1);
  });
});

describe('performSpawn - onLaunchEnded sees every ending before it is applied', () => {
  // The launch report's one chokepoint. Red-green: dropping the call stops every
  // shell_exit and abandoned report, and moving it below the status write loses
  // whether a suspend ended the session.

  beforeEach(() => {
    ptyExitHarness.onExitCallback = null;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('hands over the raw code and the signal, with the session still as it ended', async () => {
    const context = makeContext();
    const seen: Array<{ status: string; exit: unknown }> = [];
    (context as { onLaunchEnded?: unknown }).onLaunchEnded = (session: { status: string }, exit: unknown) => {
      seen.push({ status: session.status, exit });
    };

    await performSpawn(makeInput(), context);
    ptyExitHarness.onExitCallback!({ exitCode: 0, signal: 9 });

    expect(seen).toEqual([{ status: 'running', exit: { exitCode: 0, signal: 9, intentional: false } }]);
  });

  it('reads a kill as intentional', async () => {
    const context = makeContext();
    const onLaunchEnded = vi.fn();
    (context as { onLaunchEnded?: unknown }).onLaunchEnded = onLaunchEnded;

    const input = makeInput();
    const session = await performSpawn(input, context);
    const row = (context.registry as unknown as { get(id: string): { intentionalExit?: boolean } }).get(session.id);
    row.intentionalExit = true;
    ptyExitHarness.onExitCallback!({ exitCode: 1 });

    expect(onLaunchEnded.mock.calls[0][1]).toEqual({ exitCode: 1, signal: null, intentional: true });
  });
});

describe('performSpawn - the exit releases the cwd the command was built for', () => {
  // A spawn whose requested folder is missing (or a UNC path under cmd) starts
  // its PTY in the home directory, but the adapter wrote its folder-shared
  // file into the requested folder when it built the command. The release
  // used `session.cwd` and missed it, leaving the entry (and its token) behind
  // and stripping the home directory's file instead.
  //
  // Red-green: storing effectiveCwd as commandCwd, or dropping the field, makes
  // the release arrive with the home directory.

  beforeEach(() => {
    ptyExitHarness.onExitCallback = null;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('keeps cwd as the PTY start dir and commandCwd as the requested folder, and releases with the latter', async () => {
    const context = makeContext();
    vi.mocked(resolveSpawnCwd).mockReturnValueOnce({ effectiveCwd: '/home/dev', cwdFixupCommand: null });
    const input = makeInput({ agentParser: makeAdapter({}) });

    await performSpawn(input, context);
    const session = context.registry.get(input.id!)!;
    expect(session.cwd).toBe('/home/dev');
    expect(session.commandCwd).toBe('/home/dev/project');

    ptyExitHarness.onExitCallback!({ exitCode: 0 });

    expect(removeAdapterHooks).toHaveBeenCalledTimes(1);
    const released = vi.mocked(removeAdapterHooks).mock.calls[0][0];
    expect(released.id).toBe(input.id);
    expect(released.commandCwd).toBe('/home/dev/project');
  });
});

describe('performSpawn - exit sequence handed to the host', () => {
  // The host writes the session's exit sequence into a shell that exited on
  // its own, to ask the agent it left running to exit (pty-teardown-grace.md,
  // dead-root-orphans.ts). It only knows the sequence from the spawn params,
  // so a spawn flow that drops the field leaves the host to its own default
  // and an agent with a custom exit command (`/exit`) is terminated instead of
  // asked.
  //
  // Asserted on the params performSpawn gives host.spawn, not on the registry
  // row: the row's exitSequence is a separate line with the same expression,
  // and the host core applies its own default, so neither would notice the
  // spawn flow dropping the field.
  //
  // Red-green: hardcoding ['\x03'] in the host spawn params fails the custom
  // sequence test; dropping the field (leaving `input.exitSequence`) fails
  // both.
  //
  // Tier: Unit - pure mock collaborators, no PTY, no OS, no IPC.

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('passes the input\'s exit sequence through to the host spawn', async () => {
    const context = makeContext();
    const exitSequence = ['\x03', '/exit\r'];

    await performSpawn(makeInput({ exitSequence }), context);

    expect(lastSpawnParams(context).exitSequence).toEqual(exitSequence);
  });

  it('gives the host Ctrl+C when the input has no exit sequence', async () => {
    const context = makeContext();

    await performSpawn(makeInput({ exitSequence: undefined }), context);

    expect(lastSpawnParams(context).exitSequence).toEqual(['\x03']);
  });
});

describe('performSpawn - task id handed to the host', () => {
  // The host keeps a ledger of task PTY roots (host/exited-root-wait.ts) so a
  // task reap can wait for the agent a killed or exited shell left running. It
  // only learns which task a PTY belongs to from the spawn params.
  //
  // Red-green: dropping `taskId: input.taskId` from the host.spawn params in
  // session-spawn-flow.ts leaves the field undefined and fails this.
  //
  // Tier: Unit - pure mock collaborators, no PTY, no OS, no IPC.

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('gives the host the input\'s task id', async () => {
    const context = makeContext();

    await performSpawn(makeInput({ taskId: 'task-ledger-7f3a' }), context);

    expect(lastSpawnParams(context).taskId).toBe('task-ledger-7f3a');
  });
});

describe('performSpawn - consoleCloseIsGraceful on the registered session', () => {
  // An agent whose console close is its graceful exit is closed, never typed
  // into (pty-teardown-grace.md). That answer was measured for this platform's
  // own console only: ConPTY closing wsl.exe, then a hangup in the distro, is a
  // chain no probe ran, so an agent in a WSL shell keeps its exit keys.
  //
  // The parser answers true for any platform, so the expectation does not depend
  // on the OS the suite runs on.
  //
  // Red-green: dropping `!wslShell &&` from the row's consoleCloseIsGraceful
  // fails the two WSL cases (the row would read true); dropping the field fails
  // the non-WSL case (the row would read undefined).
  //
  // Tier: Unit - pure mock collaborators, no PTY, no OS, no IPC.

  afterEach(() => {
    vi.clearAllMocks();
  });

  function gracefulCloseParser(): AgentParser {
    return { ...makeAdapter({}), consoleCloseIsGraceful: vi.fn(() => true) } as AgentParser;
  }

  it('is true on a shell that is not WSL, when the agent says a close is its graceful exit', async () => {
    const context = makeContext();
    const input = makeInput({ agentParser: gracefulCloseParser() });

    await performSpawn(input, context);

    expect(context.registry.get(input.id!)?.consoleCloseIsGraceful).toBe(true);
  });

  it.each(['wsl -d Ubuntu', 'wsl.exe'])('is false on the WSL shell "%s", even though the agent says a close is graceful', async (wslShell) => {
    const context = makeContext();
    vi.mocked(context.getShell).mockResolvedValue(wslShell);
    const input = makeInput({ agentParser: gracefulCloseParser() });

    await performSpawn(input, context);

    expect(context.registry.get(input.id!)?.consoleCloseIsGraceful).toBe(false);
  });

  it('is false for a session with no agent adapter', async () => {
    const context = makeContext();
    const input = makeInput();

    await performSpawn(input, context);

    expect(context.registry.get(input.id!)?.consoleCloseIsGraceful).toBe(false);
  });
});

describe('performSpawn - reportsBackgroundCommands on the registered session', () => {
  // The MCP server offers kangentic_mark_background_service only to a session
  // whose row says its agent reports background commands (task #859), read from
  // the adapter's declaration at spawn. Red-green: dropping the stamp in
  // performSpawn fails the first case (the row would read undefined).
  //
  // Tier: Unit - pure mock collaborators, no PTY, no OS, no IPC.

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('is true when the agent declares background commands', async () => {
    const context = makeContext();
    const parser = { ...makeAdapter({}), backgroundCommands: { source: 'hooks', launchHint: true } } as AgentParser;
    const input = makeInput({ agentParser: parser });

    await performSpawn(input, context);

    expect(context.registry.get(input.id!)?.reportsBackgroundCommands).toBe(true);
  });

  it('is false when the agent declares none, or there is no agent adapter', async () => {
    const declaresNone = makeContext();
    const inputWithAdapter = makeInput({ agentParser: makeAdapter({}) });
    await performSpawn(inputWithAdapter, declaresNone);
    expect(declaresNone.registry.get(inputWithAdapter.id!)?.reportsBackgroundCommands).toBe(false);

    const noAdapter = makeContext();
    const inputWithoutAdapter = makeInput();
    await performSpawn(inputWithoutAdapter, noAdapter);
    expect(noAdapter.registry.get(inputWithoutAdapter.id!)?.reportsBackgroundCommands).toBe(false);
  });
});

describe('performSpawn - shutdown begins during the host round trip', () => {
  // The quit can start while `host.spawn` is in flight. killAll() ran before the
  // registry had a row for this session, so nothing else would end the PTY the
  // host just started, and the host's own shutdown kills no session PTY.
  //
  // Red-green: drop the `spawnOutcome.ok && isShuttingDown()` block after the
  // await in session-spawn-flow.ts and this goes red three ways: the spawn
  // resolves instead of rejecting, safeKillPty is never called for the new PTY,
  // and the registry gains a row for a session nothing will ever end.
  //
  // Tier: Unit - the host is the in-process core over a mocked node-pty.

  beforeEach(() => {
    // Sibling blocks above also reach safeKillPty; count only this block's calls.
    vi.mocked(safeKillPty).mockClear();
  });

  afterEach(() => {
    shutdownState.shuttingDown = false;
    vi.clearAllMocks();
  });

  it('kills the PTY the host just started and refuses the spawn', async () => {
    const context = makeContext();
    const input = makeInput();
    const spawnThroughHost = PtyHostClient.prototype.spawn.bind(context.host);
    vi.mocked(context.host.spawn).mockImplementationOnce(async (params) => {
      const outcome = await spawnThroughHost(params);
      // The quit begins while the round trip is in flight.
      shutdownState.shuttingDown = true;
      return outcome;
    });

    await expect(performSpawn(input, context)).rejects.toThrow('Cannot spawn session during shutdown');

    // Control: the host really did start a PTY, and performSpawn went through
    // the awaited call (a spawn refused up front would never reach it).
    expect(context.host.spawn).toHaveBeenCalledTimes(1);
    const startedOutcome = await vi.mocked(context.host.spawn).mock.results[0].value;
    expect(startedOutcome.ok).toBe(true);

    // The one kill is for that very PTY (identity, not structure).
    expect(safeKillPty).toHaveBeenCalledTimes(1);
    expect(vi.mocked(safeKillPty).mock.calls[0][0]).toBe(startedOutcome.pty);

    // No row and no announcement for a session that never lived.
    expect(context.registry.get(input.id!)).toBeUndefined();
    const emittedEvents = vi.mocked(context.emit).mock.calls.map((call) => call[0]);
    expect(emittedEvents).not.toContain('session-changed');
  });

  it('does not refuse or kill when the quit has not begun by the time the host answers', async () => {
    const context = makeContext();
    const input = makeInput();

    const session = await performSpawn(input, context);

    expect(session.id).toBe(input.id);
    expect(safeKillPty).not.toHaveBeenCalled();
    expect(context.registry.get(input.id!)).toBeDefined();
  });
});

describe('performSpawn - the status and events files are emptied before the agent starts', () => {
  let sessionDirectory: string;

  beforeEach(() => {
    sessionDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'spawn-status-reset-'));
  });

  afterEach(() => {
    vi.clearAllMocks();
    fs.rmSync(sessionDirectory, { recursive: true, force: true });
  });

  it('empties both files before it asks the host for the PTY', async () => {
    const context = makeContext();
    const statusOutputPath = path.join(sessionDirectory, 'status.json');
    const eventsOutputPath = path.join(sessionDirectory, 'events.jsonl');
    fs.writeFileSync(statusOutputPath, '{"stale":"previous run"}');
    fs.writeFileSync(eventsOutputPath, '{"type":"previous-run"}\n');
    const contentsAtSpawn: string[] = [];
    vi.mocked(context.host.spawn).mockImplementation((params) => {
      contentsAtSpawn.push(fs.readFileSync(statusOutputPath, 'utf-8'), fs.readFileSync(eventsOutputPath, 'utf-8'));
      return PtyHostClient.prototype.spawn.call(context.host, params);
    });

    await performSpawn(makeInput({ statusOutputPath, eventsOutputPath }), context);

    expect(contentsAtSpawn).toEqual(['', '']);
    // The reader attaches after the spawn and writes nothing itself.
    expect(context.statusFileReader.attach).toHaveBeenCalledOnce();
  });

  it('starts no PTY when a teardown lands while the files are emptied', async () => {
    const context = makeContext();
    // Clear at the first check (before the reset), cancelled by the next one.
    context.isSpawnCancelled = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    const statusOutputPath = path.join(sessionDirectory, 'status.json');

    await expect(performSpawn(makeInput({ statusOutputPath }), context)).rejects.toMatchObject({ name: 'AbortError' });

    expect(context.host.spawn).not.toHaveBeenCalled();
    expect(context.registry.get(makeInput().id!)).toBeUndefined();
  });
});

describe('performSpawn - a session on a remote host (#913)', () => {
  // Every local-only decision in the flow (shell, cwd check, environment, platform) describes THIS
  // computer. None may reach a host: the helper layers a spawn's variables over the host's own, so
  // a sent PATH or HOME would replace the host's, and a cwd tested against this disk would be
  // replaced with a local home folder. The quoting itself is pinned in remote-spawn.test.ts.
  const ptySpawnMock = ptyModule.spawn as ReturnType<typeof vi.fn>;
  const hostPath = '/home/dev/projects/api';

  afterEach(() => {
    vi.clearAllMocks();
  });

  // Built with `path`, not a Windows literal: the flow takes `path.dirname` of these, and a drive path
  // is one relative file name on Linux.
  const shellFolder = path.join(os.tmpdir(), 'dev', 'remote-projects', 'p1');
  const sessionFolder = path.join(shellFolder, '.kangentic', 'sessions', 's');
  const sshTarget = toStoredCliTarget({
    kind: 'ssh',
    hostId: 'host-a',
    home: '/home/dev',
    shellName: 'fish',
    localHome: path.join(os.tmpdir(), 'dev', 'remote-homes', 'host-a'),
    roots: [{ local: shellFolder, host: hostPath }],
  });

  function remoteInput(overrides: Partial<SpawnSessionInput> = {}): SpawnSessionInput {
    return makeInput({
      cwd: shellFolder,
      env: { CLAUDE_CODE_NO_FLICKER: '1' },
      statusOutputPath: path.join(sessionFolder, 'status.json'),
      eventsOutputPath: path.join(sessionFolder, 'events.jsonl'),
      cliTarget: sshTarget,
      remote: { hostId: 'host-a', cwd: hostPath, shellName: 'fish' },
      ...overrides,
    });
  }

  describe('a long command whose head is a .cmd shim', () => {
    // A host's login shell uses Linux limits and its own session folder, even from a Windows client.
    const hostPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;

    afterEach(() => {
      Object.defineProperty(process, 'platform', hostPlatform);
    });

    it('plans a launcher in the host session folder without applying Windows shim rules', async () => {
      Object.defineProperty(process, 'platform', { ...hostPlatform, value: 'win32' });
      const context = makeContext();
      const shimPath = path.join(os.tmpdir(), 'dev', 'npm', 'claude.cmd');
      const command = `"${shimPath}" --session-id abc "${'x'.repeat(7500)}"`;

      await expect(performSpawn(remoteInput({ command, agentParser: makeAdapter({}) }), context)).resolves.toBeDefined();

      expect(buildTypedLaunchSpy).toHaveBeenCalledTimes(1);
      expect(buildTypedLaunchSpy).toHaveBeenCalledWith(expect.objectContaining({
        command,
        platform: 'linux',
        shell: 'fish',
        sessionDirectory: `${hostPath}/.kangentic/sessions/s`,
      }));
      expect(launchRefusalSpy).toHaveBeenCalledTimes(1);
      expect(launchRefusalSpy.mock.calls[0][0]).toMatchObject({ platform: 'linux' });
      expect(context.remoteSessions!.register).toHaveBeenCalledWith(expect.objectContaining({
        launcher: { filePath: `${hostPath}/.kangentic/sessions/s/launch.fish`, contents: `${command}\n` },
      }));
      expect(context.host.spawn).toHaveBeenCalledTimes(1);
    });
  });

  it('keeps the line a host launch types for its echo only, since its terms are the host\'s', async () => {
    const context = makeContext();

    await performSpawn(remoteInput({ command: 'claude --session-id abc', agentParser: makeAdapter({}) }), context);

    const write = await vi.waitFor(() => {
      const written = ptySpawnMock.mock.results[0]?.value.write as ReturnType<typeof vi.fn>;
      expect(written).toHaveBeenCalled();
      return written;
    });
    const session = context.registry.get(makeInput().id!);
    expect(session?.typedLine).toBeNull();
    expect(session?.typedLineEcho).toContain('claude --session-id abc');
    expect(write.mock.calls[0][0]).toBe(`${session?.typedLineEcho}\r`);
  });

  describe('the host\'s session folder', () => {
    it('is registered with the relay BEFORE the host starts the PTY, so the first hook has somewhere to publish', async () => {
      const context = makeContext();
      const order: string[] = [];
      vi.mocked(context.remoteSessions!.register).mockImplementation(async () => { order.push('register'); });
      vi.mocked(context.host.spawn).mockImplementation((params) => {
        order.push('spawn');
        return PtyHostClient.prototype.spawn.call(context.host, params);
      });

      await performSpawn(remoteInput(), context);

      expect(order).toEqual(['register', 'spawn']);
      expect(context.remoteSessions!.register).toHaveBeenCalledWith(expect.objectContaining({
        hostId: 'host-a',
        sessionId: makeInput().id,
        localSessionDirectory: sessionFolder,
        statusOutputPath: path.join(sessionFolder, 'status.json'),
        place: expect.objectContaining({ kind: 'ssh', hostId: 'host-a' }),
      }));
    });

    it('asks the parser which transcript files to copy from the host, for a conversation whose id the spawn has', async () => {
      const context = makeContext();
      const remoteTranscriptFiles = vi.fn(() => ['/mirror/.claude/projects/-home-dev-projects-api/abc.jsonl']);
      const agentParser = { remoteTranscriptFiles } as unknown as SpawnSessionInput['agentParser'];

      await performSpawn(remoteInput({ agentParser, agentSessionId: 'abc' }), context);

      expect(remoteTranscriptFiles).toHaveBeenCalledWith({ agentSessionId: 'abc', cwd: shellFolder, cliTarget: sshTarget, sessionDirectory: sessionFolder });
      expect(context.remoteSessions!.register).toHaveBeenCalledWith(expect.objectContaining({
        transcriptFiles: ['/mirror/.claude/projects/-home-dev-projects-api/abc.jsonl'],
      }));
    });

    it('asks the parser what a resume needs copied on the host, and hands it to the relay before the PTY starts', async () => {
      const context = makeContext();
      const seed = { source: path.join(shellFolder, 'old'), target: path.join(shellFolder, 'new') };
      const remoteResumeSeed = vi.fn(() => seed);

      await performSpawn(remoteInput({ agentParser: { remoteResumeSeed } as unknown as SpawnSessionInput['agentParser'], agentSessionId: 'abc', resuming: true }), context);

      expect(remoteResumeSeed).toHaveBeenCalledWith({ agentSessionId: 'abc', cliTarget: sshTarget, sessionDirectory: sessionFolder });
      expect(context.remoteSessions!.register).toHaveBeenCalledWith(expect.objectContaining({ resumeSeed: seed }));
    });

    it('asks nothing of a fresh spawn, whose id is its own: the answer reads every session record of the project', async () => {
      const context = makeContext();
      const remoteResumeSeed = vi.fn(() => null);

      await performSpawn(remoteInput({ agentParser: { remoteResumeSeed } as unknown as SpawnSessionInput['agentParser'], agentSessionId: 'abc' }), context);

      expect(remoteResumeSeed).not.toHaveBeenCalled();
      expect(context.remoteSessions!.register).toHaveBeenCalledWith(expect.objectContaining({ resumeSeed: null }));
    });

    it('copies nothing on the host for a take-back, whose agent already runs in its folder', async () => {
      const context = makeContext();
      const remoteResumeSeed = vi.fn(() => ({ source: path.join(shellFolder, 'old'), target: path.join(shellFolder, 'new') }));
      const rejoinedPty = { ptyId: 7, pid: null, kill: vi.fn() };

      // A take-back is also marked `resuming`, since the agent goes on with its conversation.
      await performSpawn(
        remoteInput({ agentParser: { remoteResumeSeed } as unknown as SpawnSessionInput['agentParser'], agentSessionId: 'abc', resuming: true }),
        context,
        { pty: rejoinedPty as never },
      );

      expect(remoteResumeSeed).not.toHaveBeenCalled();
      expect(context.remoteSessions!.register).toHaveBeenCalledWith(expect.objectContaining({ reattach: true, resumeSeed: null }));
    });

    it('copies no transcript when the spawn has no conversation id yet, or the agent declares none', async () => {
      const context = makeContext();
      const remoteTranscriptFiles = vi.fn(() => ['/mirror/x.jsonl']);

      await performSpawn(remoteInput({ agentParser: { remoteTranscriptFiles } as unknown as SpawnSessionInput['agentParser'] }), context);
      await performSpawn(remoteInput({ id: 'second-session-id-0000-000000000000', agentSessionId: 'abc' }), context);

      expect(remoteTranscriptFiles).not.toHaveBeenCalled();
      for (const call of vi.mocked(context.remoteSessions!.register).mock.calls) {
        expect(call[0].transcriptFiles).toEqual([]);
      }
    });

    it('starts no PTY, and fails the spawn with the host\'s words, when the host could not be reached', async () => {
      // A failed spawn, not a throw: a throw left a promoted queue row `queued` for good, while the
      // failure path ends it as an exited placeholder the board can show.
      const context = makeContext();
      vi.mocked(context.remoteSessions!.register).mockRejectedValue(new Error('Connection refused'));
      vi.mocked(handleSpawnFailure).mockClear();

      await performSpawn(remoteInput(), context);

      expect(context.host.spawn).not.toHaveBeenCalled();
      expect(handleSpawnFailure).toHaveBeenCalledTimes(1);
      expect(vi.mocked(handleSpawnFailure).mock.calls[0][0].message).toBe('Connection refused');
      // The report names the host call that failed (DESKTOP-5T).
      expect(vi.mocked(handleSpawnFailure).mock.calls[0][1].remoteStep).toBe('register');
      expect(context.remoteSessions!.release).toHaveBeenCalledTimes(1);
    });

    it('names the host\'s PTY spawn as the failed call when the registration went through', async () => {
      const context = makeContext();
      vi.mocked(context.host.spawn).mockResolvedValue({ ok: false, error: new Error('no shell'), previousScrollback: '' });
      vi.mocked(handleSpawnFailure).mockClear();

      await performSpawn(remoteInput(), context);

      expect(vi.mocked(handleSpawnFailure).mock.calls[0][1].remoteStep).toBe('spawn');
    });

    it('throws the host\'s error for a rejoin whose registration failed, leaving no running row and the rejoined PTY alive', async () => {
      // A rejoined agent has no failed-spawn placeholder to show for it, and a session with no registration
      // would run with no hooks. The agent stays running on the host and the record waits for a later attempt.
      const context = makeContext();
      vi.mocked(context.remoteSessions!.register).mockRejectedValue(new Error('Connection refused'));
      vi.mocked(handleSpawnFailure).mockClear();
      const rejoinedPty = { ptyId: 7, pid: null, kill: vi.fn() };

      await expect(performSpawn(remoteInput({ command: `claude ${'x'.repeat(4000)}` }), context, { pty: rejoinedPty as never })).rejects.toThrow('Connection refused');

      expect(context.registry.get(makeInput().id!)).toBeUndefined();
      expect(buildTypedLaunchSpy).not.toHaveBeenCalled();
      expect(rejoinedPty.kill).not.toHaveBeenCalled();
      expect(context.host.spawn).not.toHaveBeenCalled();
      expect(handleSpawnFailure).not.toHaveBeenCalled();
      expect(context.remoteSessions!.release).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['fish', 'launch.fish'],
      ['csh', 'launch.csh'],
    ])('names the %s launcher of a rejoin without its contents, and builds no typed launch', async (shellName, fileName) => {
      const context = makeContext();
      const rejoinedPty = { ptyId: 7, pid: null, kill: vi.fn() };
      buildTypedLaunchSpy.mockClear();

      await performSpawn(
        remoteInput({ command: `claude ${'x'.repeat(4000)}`, remote: { hostId: 'host-a', cwd: hostPath, shellName } }),
        context,
        { pty: rejoinedPty as never },
      );

      expect(buildTypedLaunchSpy).not.toHaveBeenCalled();
      const registration = vi.mocked(context.remoteSessions!.register).mock.calls[0][0];
      expect(registration.reattach).toBe(true);
      expect(registration.launcher).toEqual({ filePath: `${hostPath}/.kangentic/sessions/s/${fileName}` });
      expect(registration.launcher).not.toHaveProperty('contents');
    });

    it('fails the spawn, registering nothing and starting no PTY, when the host session folder is so long that even the launcher line is over the budget', async () => {
      const context = makeContext();
      vi.mocked(handleSpawnFailure).mockClear();
      const longSessionFolder = path.join(shellFolder, '.kangentic', 'sessions', 'y'.repeat(TYPED_LINE_BYTE_BUDGET + 100));

      await performSpawn(
        remoteInput({
          command: `claude ${'x'.repeat(4000)}`,
          statusOutputPath: path.join(longSessionFolder, 'status.json'),
          eventsOutputPath: path.join(longSessionFolder, 'events.jsonl'),
        }),
        context,
      );

      expect(context.remoteSessions!.register).not.toHaveBeenCalled();
      expect(context.host.spawn).not.toHaveBeenCalled();
      expect(handleSpawnFailure).toHaveBeenCalledTimes(1);
      expect(vi.mocked(handleSpawnFailure).mock.calls[0][0].message).toMatch(/too long/);
      expect(vi.mocked(handleSpawnFailure).mock.calls[0][1].remoteStep).toBe('register');
    });

    it('records a long command as a launcher launch and a short one as typed, and keeps the host\'s launcher path and line off the record', async () => {
      const longContext = makeContext();
      await performSpawn(remoteInput({ command: `claude ${'x'.repeat(4000)}` }), longContext);
      const longRecord = longContext.registry.get(makeInput().id!)!;

      expect(longRecord.launcherUsed).toBe(true);
      expect(typeof longRecord.typedLineBytes).toBe('number');
      expect(longRecord.typedLineBytes!).toBeLessThanOrEqual(TYPED_LINE_BYTE_BUDGET);
      expect(longRecord.launcherPath).toBeNull();
      expect(longRecord.typedLine).toBeNull();

      const shortContext = makeContext();
      await performSpawn(remoteInput({ command: 'claude --session-id abc' }), shortContext);
      const shortRecord = shortContext.registry.get(makeInput().id!)!;

      expect(shortRecord.launcherUsed).toBe(false);
      expect(shortRecord.launcherPath).toBeNull();
      expect(shortRecord.typedLine).toBeNull();
    });

    it('is released once when a quit begins while the host starts the PTY', async () => {
      const context = makeContext();
      const spawnThroughHost = PtyHostClient.prototype.spawn.bind(context.host);
      vi.mocked(context.host.spawn).mockImplementationOnce(async (params) => {
        const outcome = await spawnThroughHost(params);
        shutdownState.shuttingDown = true;
        return outcome;
      });

      try {
        await expect(performSpawn(remoteInput(), context)).rejects.toThrow('Cannot spawn session during shutdown');
      } finally {
        shutdownState.shuttingDown = false;
      }

      expect(context.remoteSessions!.release).toHaveBeenCalledTimes(1);
      expect(context.remoteSessions!.release).toHaveBeenCalledWith(makeInput().id);
    });

    it('is released when the PTY did not start', async () => {
      const context = makeContext();
      vi.mocked(context.host.spawn).mockResolvedValue({ ok: false, error: new Error('no shell'), previousScrollback: '' });

      await performSpawn(remoteInput(), context);

      expect(context.remoteSessions!.release).toHaveBeenCalledWith(makeInput().id);
    });

    it('is released when the PTY exits, after the last events were flushed', async () => {
      const context = makeContext();
      await performSpawn(remoteInput(), context);
      expect(context.remoteSessions!.release).not.toHaveBeenCalled();

      ptyExitHarness.onExitCallback?.({ exitCode: 0 });

      expect(context.remoteSessions!.release).toHaveBeenCalledWith(makeInput().id);
    });

    it('is refused when the context has no relay or the session has no ssh target, rather than starting an agent with no hooks', async () => {
      const withoutRelay = makeContext();
      withoutRelay.remoteSessions = undefined;
      await expect(performSpawn(remoteInput(), withoutRelay)).rejects.toThrow('host connection');

      await expect(performSpawn(remoteInput({ cliTarget: null }), makeContext())).rejects.toThrow('host connection');
      await expect(performSpawn(remoteInput({ statusOutputPath: undefined }), makeContext())).rejects.toThrow('host connection');
    });

    it('neither waits for the hook-node lookup nor stamps its answer: the hooks run on the host', async () => {
      hookNode.awaitHookNode.mockClear();
      hookNode.hookNodeStateNow.mockReturnValue('yes');
      const context = makeContext();
      await performSpawn(remoteInput({ agentParser: { ...makeAdapter({}), hooksRunNode: true } as AgentParser }), context);

      expect(hookNode.awaitHookNode).not.toHaveBeenCalled();
      expect(context.registry.get(makeInput().id!)?.nodeOnPathAtSpawn).toBe('unknown');
    });

    it('is never touched by a session on this computer', async () => {
      const context = makeContext();
      await performSpawn(makeInput(), context);
      ptyExitHarness.onExitCallback?.({ exitCode: 0 });

      expect(context.remoteSessions!.register).not.toHaveBeenCalled();
      expect(context.remoteSessions!.release).not.toHaveBeenCalled();
    });
  });

  it('asks the host for its own login shell and names the host', async () => {
    const context = makeContext();
    await performSpawn(remoteInput(), context);

    const params = lastSpawnParams(context);
    expect(params.file).toBe('$LOGIN_SHELL');
    expect(params.args).toEqual([]);
    expect(params.hostId).toBe('host-a');
  });

  it('starts the PTY in the host path verbatim and never tests it against this disk', async () => {
    const context = makeContext();
    await performSpawn(remoteInput(), context);

    expect(lastSpawnParams(context).cwd).toBe(hostPath);
    expect(resolveSpawnCwd).not.toHaveBeenCalled();
  });

  it('sends the adapter\'s variables, the task tag and a TERM, and nothing of main\'s environment', async () => {
    vi.stubEnv('PATH', 'C:\\Windows\\System32');
    vi.stubEnv('USERPROFILE', 'C:\\Users\\dev');
    vi.stubEnv('SystemRoot', 'C:\\Windows');
    try {
      const context = makeContext();
      await performSpawn(remoteInput(), context);

      const env = lastSpawnParams(context).env;
      // The hook folder on the host (the relay registers the same one) is the one variable that names a path.
      expect(env).toEqual({
        CLAUDE_CODE_NO_FLICKER: '1',
        KANGENTIC_TASK_ID: 'task-001',
        KANGENTIC_WSL_HOOK_DIR: '/home/dev/projects/api/.kangentic/sessions/s/wsl-hooks',
        TERM: 'xterm-256color',
      });
      expect(Object.keys(env)).not.toContain('PATH');
      expect(Object.keys(env)).not.toContain('USERPROFILE');
      expect(Object.keys(env)).not.toContain('SystemRoot');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('does not export the events path: it is a file on this computer, and the host publishes into its own inbox', async () => {
    const context = makeContext();
    await performSpawn(remoteInput(), context);

    expect(Object.keys(lastSpawnParams(context).env)).not.toContain('KANGENTIC_EVENTS_PATH');
  });

  it('lists nothing in WSLENV, even from a Windows client', async () => {
    vi.stubEnv('WSLENV', 'USERPROFILE/p');
    try {
      const context = makeContext();
      await performSpawn(remoteInput(), context);

      expect(Object.keys(lastSpawnParams(context).env)).not.toContain('WSLENV');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('asks whether closing the console is graceful for the HOST\'s platform, not this computer\'s', async () => {
    const consoleCloseIsGraceful = vi.fn((platform: NodeJS.Platform) => platform === 'linux');
    const agentParser = { consoleCloseIsGraceful } as unknown as AgentParser;
    const context = makeContext();
    await performSpawn(remoteInput({ agentParser }), context);

    expect(consoleCloseIsGraceful).toHaveBeenCalledWith('linux');
    expect(consoleCloseIsGraceful).not.toHaveBeenCalledWith(process.platform === 'linux' ? 'win32' : process.platform);
    expect(context.registry.get(makeInput().id!)?.consoleCloseIsGraceful).toBe(true);
  });

  it('is not graceful when only this computer\'s console close is the agent\'s exit', async () => {
    const agentParser = { consoleCloseIsGraceful: (platform: NodeJS.Platform) => platform === 'win32' } as unknown as AgentParser;
    const context = makeContext();
    await performSpawn(remoteInput({ agentParser }), context);

    expect(context.registry.get(makeInput().id!)?.consoleCloseIsGraceful).toBe(false);
  });

  it('records the host on the row and hands back a handle with no pid on this machine', async () => {
    const context = makeContext();
    await performSpawn(remoteInput(), context);

    const row = context.registry.get(makeInput().id!);
    expect(row?.hostId).toBe('host-a');
    expect(row?.pty?.pid).toBeNull();
    expect(row?.shell).toBe('fish');
  });

  it('keeps a local session\'s row free of a host and its handle on a real pid', async () => {
    const context = makeContext();
    await performSpawn(makeInput(), context);

    const row = context.registry.get(makeInput().id!);
    expect(row?.hostId).toBeUndefined();
    expect(row?.pty?.pid).toBe(999);
    expect(lastSpawnParams(context).hostId).toBeUndefined();
  });

  it('opens the capture window with the registered row, which carries the host on a remote spawn', async () => {
    noteCaptureWindowOpenedSpy.mockClear();
    const context = makeContext();
    await performSpawn(remoteInput(), context);

    expect(noteCaptureWindowOpenedSpy).toHaveBeenCalledTimes(1);
    // The note skips a session by its host, so the row it is handed must say which host.
    expect(noteCaptureWindowOpenedSpy.mock.calls[0][0]).toMatchObject({ id: makeInput().id, hostId: 'host-a' });
  });

  it('opens the capture window for a local spawn with a row that names no host', async () => {
    noteCaptureWindowOpenedSpy.mockClear();
    const context = makeContext();
    await performSpawn(makeInput(), context);

    expect(noteCaptureWindowOpenedSpy).toHaveBeenCalledTimes(1);
    expect(noteCaptureWindowOpenedSpy.mock.calls[0][0].id).toBe(makeInput().id);
    expect(noteCaptureWindowOpenedSpy.mock.calls[0][0].hostId).toBeUndefined();
  });

  it('turns off the readers that look for the agent\'s transcript on this computer', async () => {
    const context = makeContext();
    const agentParser = makeAdapter({ withSessionHistory: true });
    await performSpawn(remoteInput({ agentParser, agentSessionId: 'agent-session-1' }), context);

    expect(context.sessionIdManager.init).not.toHaveBeenCalled();
    expect(context.sessionHistoryReader.attach).not.toHaveBeenCalled();
    // The status and events files are this computer's mirror of the host's hooks, so they stay watched.
    expect(context.statusFileReader.attach).toHaveBeenCalledOnce();
  });

  it('types the command through the host\'s quoting, for Linux and the host\'s shell', async () => {
    vi.useFakeTimers();
    try {
      const context = makeContext();
      await performSpawn(remoteInput({ command: 'claude --resume abc' }), context);
      // The line is written on a short timer after the spawn.
      await vi.advanceTimersByTimeAsync(300);

      expect(adaptCommandForShell).toHaveBeenCalledWith('claude --resume abc', 'fish', 'linux');
      expect(buildSpawnClearPrelude).toHaveBeenCalledWith('fish');
    } finally {
      vi.useRealTimers();
    }
    expect(ptySpawnMock).toHaveBeenCalledOnce();
  });
});

describe('performSpawn - a shell pane (#1302)', () => {
  // A shell pane is a transient row whose `shellFor` is set: a plain shell, no agent. It is
  // tagged with its owner's id, and none of the agent-only machinery runs for it.
  const ptySpawnMock = ptyModule.spawn as ReturnType<typeof vi.fn>;
  const TASK_SHELL_OWNER = { kind: 'task', taskId: 'task-1' } as const;

  afterEach(() => {
    vi.clearAllMocks();
  });

  function shellInput(overrides: Partial<SpawnSessionInput> = {}): SpawnSessionInput {
    return makeInput({
      id: 'shell-pane-session-0000-000000000000',
      taskId: 'shell-made-up-id',
      transient: true,
      shellFor: TASK_SHELL_OWNER,
      processTag: 'task-1',
      command: '',
      ...overrides,
    });
  }

  it('tags the shell with its owner\'s id, not its own made-up task id, so the owner\'s reap reaches what it left running', async () => {
    const context = makeContext();
    await performSpawn(shellInput(), context);

    const spawnEnv = (ptySpawnMock.mock.calls[0]?.[2] as { env: Record<string, string> }).env;
    expect(spawnEnv.KANGENTIC_TASK_ID).toBe('task-1');
  });

  it('starts no activity tracking and no session id capture for it, and registers it with its owner', async () => {
    const context = makeContext();
    await performSpawn(shellInput(), context);

    expect(context.telemetry.initSession).not.toHaveBeenCalled();
    expect(context.sessionIdManager.init).not.toHaveBeenCalled();
    expect(context.registry.get('shell-pane-session-0000-000000000000')?.shellFor).toEqual(TASK_SHELL_OWNER);
  });

  it('control: an agent spawn on the same context does start both', async () => {
    const context = makeContext();
    await performSpawn(makeInput({ agentParser: makeAdapter({}) }), context);

    expect(context.telemetry.initSession).toHaveBeenCalledTimes(1);
    expect(context.sessionIdManager.init).toHaveBeenCalledTimes(1);
  });

  describe('on a remote host', () => {
    const shellFolder = path.join(os.tmpdir(), 'dev', 'remote-projects', 'p1');
    const hostPath = '/home/dev/projects/api';
    const sshTarget = toStoredCliTarget({
      kind: 'ssh',
      hostId: 'host-a',
      home: '/home/dev',
      shellName: 'fish',
      localHome: path.join(os.tmpdir(), 'dev', 'remote-homes', 'host-a'),
      roots: [{ local: shellFolder, host: hostPath }],
    });

    // No status or events file: a shell has no hooks, which an agent's registration would refuse.
    function remoteShellInput(): SpawnSessionInput {
      return shellInput({
        cwd: shellFolder,
        cliTarget: sshTarget,
        remote: { hostId: 'host-a', cwd: hostPath, shellName: 'fish' },
      });
    }

    it('registers nothing with the host relay, and releases nothing when its PTY exits', async () => {
      const context = makeContext();

      await expect(performSpawn(remoteShellInput(), context)).resolves.toBeDefined();
      ptyExitHarness.onExitCallback?.({ exitCode: 0 });

      expect(lastSpawnParams(context).hostId).toBe('host-a');
      expect(context.remoteSessions!.register).not.toHaveBeenCalled();
      expect(context.remoteSessions!.release).not.toHaveBeenCalled();
    });

    it('releases nothing when its PTY did not start', async () => {
      const context = makeContext();
      vi.mocked(context.host.spawn).mockResolvedValue({ ok: false, error: new Error('no shell'), previousScrollback: '' });

      await performSpawn(remoteShellInput(), context);

      expect(context.remoteSessions!.release).not.toHaveBeenCalled();
    });
  });
});
