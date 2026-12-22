/**
 * The served build a task's Design agent captures from (#1495,
 * src/main/design-serve/design-serve.ts). The lifecycle runs against fake seams:
 * the port and both template fills, the build key of a clean and a dirty
 * worktree, a command that exits before it listens (failed at once, with its
 * code and output, never at the timeout), the listen and the pane, the stops,
 * and the spawn shape that keeps the session off the activity engine. The build
 * read runs real git on a scratch repository.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import type { SpawnSessionInput } from '../../src/shared/types';
import { isShellPaneSession, takesNoAgentSlot, isCommandTerminalSession } from '../../src/shared/sessions/session-owner';
import {
  serveLedgerKey,
  stopDesignServesOfProject,
  NO_SERVE_LINE,
  SERVE_LISTEN_TIMEOUT_MS,
  buildKeyOf,
  designServeDepsFrom,
  designServeLineFor,
  diffHashOf,
  ensureDesignServe,
  hasServeCommand,
  noteServeExit,
  noteServeOutput,
  servedBuildFor,
  servedBuilds,
  serveSpawnInput,
  setDesignServeDeps,
  stopDesignServe,
  stopDesignServeIfLeftColumn,
  wrapServeCommand,
  type DesignServeDeps,
  type ServeTarget,
  type WorktreeBuild,
} from '../../src/main/design-serve/design-serve';

const wiring = vi.hoisted(() => ({
  resolveProjectContext: vi.fn(),
  getProjectRepos: vi.fn(),
  getDevPortsForTask: vi.fn(),
  reserveDevPorts: vi.fn(),
  releaseDevPortForTask: vi.fn(),
  getPortForwardPlan: vi.fn(),
  closeDesignBrowserOnServer: vi.fn(),
}));

vi.mock('../../src/main/ipc/helpers/project-repos', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/ipc/helpers/project-repos')>()),
  resolveProjectContext: wiring.resolveProjectContext,
  getProjectRepos: wiring.getProjectRepos,
}));
vi.mock('../../src/main/dev-ports/dev-port-allocator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/dev-ports/dev-port-allocator')>()),
  getDevPortsForTask: wiring.getDevPortsForTask,
  reserveDevPorts: wiring.reserveDevPorts,
  releaseDevPortForTask: wiring.releaseDevPortForTask,
}));
vi.mock('../../src/main/remote/port-forward-plan', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/remote/port-forward-plan')>()),
  getPortForwardPlan: wiring.getPortForwardPlan,
}));
vi.mock('../../src/main/browser/design-browser', () => ({
  closeDesignBrowserOnServer: wiring.closeDesignBrowserOnServer,
}));

const PROJECT_ID = 'project-1';
const PROJECT_PATH = '/projects/app';
const TASK_ID = 'task-1';
const LANE_ID = 'lane-design';
const COMMIT = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

interface Harness {
  deps: DesignServeDeps;
  spawned: SpawnSessionInput[];
  ended: string[];
  /** The task ids `releasePort` was called with, in order. */
  released: string[];
  /** The task ids and served addresses `closeBrowser` was called with, in order, each with the sessions ended by then. */
  closedBrowsers: Array<{ taskId: string; servedUrl: string; endedBefore: number }>;
  /** Resolve every pending poll wait. */
  tick(): void;
  pendingSleeps(): number;
  setListening(listening: boolean): void;
  setBuild(build: WorktreeBuild): void;
  advanceClock(milliseconds: number): void;
  clockNow(): number;
}

function makeHarness(overrides: Partial<ServeTarget> = {}): Harness {
  const spawned: SpawnSessionInput[] = [];
  const ended: string[] = [];
  const released: string[] = [];
  const closedBrowsers: Array<{ taskId: string; servedUrl: string; endedBefore: number }> = [];
  let sleeps: Array<() => void> = [];
  let listening = false;
  let clock = Date.parse('2026-12-18T10:00:00.000Z');
  let build: WorktreeBuild = { commit: COMMIT, dirty: false, diffHash: null };
  const serve = { command: 'npm run serve -- --port {{port}} --label {{other}}', url: 'http://127.0.0.1:{{port}}/demo/?view=board' };
  const deps: DesignServeDeps = {
    serveFor: (projectPath) => (projectPath === PROJECT_PATH ? serve : null),
    target: (projectId, taskId) => ({ projectId, projectPath: PROJECT_PATH, taskId, swimlaneId: LANE_ID, cwd: '/projects/app/.kangentic/worktrees/1', serve, ...overrides }),
    reservePort: async () => 7123,
    releasePort: (taskId) => { released.push(taskId); },
    readBuild: async () => build,
    shellFor: async () => ({ shellName: 'bash', remote: null }),
    spawn: async (input) => { spawned.push(input); },
    subscribeOutput: () => () => undefined,
    endSession: async (sessionId) => { ended.push(sessionId); },
    isListening: async () => listening,
    closeBrowser: (taskId, servedUrl) => { closedBrowsers.push({ taskId, servedUrl, endedBefore: ended.length }); },
    now: () => clock,
    sleep: () => new Promise<void>((resolve) => { sleeps.push(resolve); }),
  };
  return {
    deps,
    spawned,
    ended,
    released,
    closedBrowsers,
    tick: () => {
      const waiting = sleeps;
      sleeps = [];
      for (const resolve of waiting) resolve();
    },
    pendingSleeps: () => sleeps.length,
    setListening: (next) => { listening = next; },
    setBuild: (next) => { build = next; },
    advanceClock: (milliseconds) => { clock += milliseconds; },
    clockNow: () => clock,
  };
}

/** Let the start run until it waits on a poll. */
async function untilPolling(harness: Harness): Promise<void> {
  await vi.waitFor(() => expect(harness.pendingSleeps()).toBeGreaterThan(0));
}

beforeEach(() => {
  setDesignServeDeps(null);
});

afterEach(() => {
  setDesignServeDeps(null);
});

describe('the start', () => {
  it('fills {{port}} in the command and the URL, leaves other keys as written, and types an exit after the command', async () => {
    const harness = makeHarness();
    setDesignServeDeps(harness.deps);

    const start = ensureDesignServe(PROJECT_ID, TASK_ID);
    await untilPolling(harness);

    expect(harness.spawned).toHaveLength(1);
    expect(harness.spawned[0].command).toBe('npm run serve -- --port 7123 --label {{other}}; exit $?');
    expect(harness.spawned[0].cwd).toBe('/projects/app/.kangentic/worktrees/1');
    expect(servedBuildFor(TASK_ID)).toMatchObject({ url: 'http://127.0.0.1:7123/demo/?view=board', port: 7123, state: 'starting', commit: COMMIT, dirty: false, startedAt: '2026-12-18T10:00:00.000Z' });

    harness.setListening(true);
    harness.tick();
    await start;

    expect(servedBuildFor(TASK_ID)?.state).toBe('ready');
    // A start opens no browser (#1517): the Designer's first capture does, and nothing is closed.
    expect(harness.closedBrowsers).toEqual([]);
  });

  it('keys a clean worktree by its short commit, and a dirty one by commit and diff hash', async () => {
    const clean = makeHarness();
    setDesignServeDeps(clean.deps);
    clean.setListening(true);
    await ensureDesignServe(PROJECT_ID, TASK_ID);
    expect(servedBuildFor(TASK_ID)).toMatchObject({ buildKey: 'a1b2c3d', commit: COMMIT, dirty: false });

    setDesignServeDeps(null);
    const dirty = makeHarness();
    dirty.setBuild({ commit: COMMIT, dirty: true, diffHash: '0f1e2d3c' });
    dirty.setListening(true);
    setDesignServeDeps(dirty.deps);
    await ensureDesignServe(PROJECT_ID, TASK_ID);
    expect(servedBuildFor(TASK_ID)).toMatchObject({ buildKey: 'a1b2c3d-0f1e2d3c', dirty: true });
  });

  it('starts once for two asks, and lists every task\'s build', async () => {
    const harness = makeHarness();
    harness.setListening(true);
    setDesignServeDeps(harness.deps);

    await Promise.all([ensureDesignServe(PROJECT_ID, TASK_ID), ensureDesignServe(PROJECT_ID, TASK_ID)]);
    await ensureDesignServe(PROJECT_ID, TASK_ID);
    await ensureDesignServe(PROJECT_ID, 'task-2');

    expect(harness.spawned).toHaveLength(2);
    expect(servedBuilds().map((build) => build.taskId).sort()).toEqual([TASK_ID, 'task-2']);
  });

  it('starts nothing for a task the seams give no target (no serve command, To Do or Done)', async () => {
    const harness = makeHarness();
    setDesignServeDeps({ ...harness.deps, target: () => null });

    await ensureDesignServe(PROJECT_ID, TASK_ID);

    expect(harness.spawned).toHaveLength(0);
    expect(servedBuildFor(TASK_ID)).toBeNull();
  });
});

describe('a failed start', () => {
  it('fails at once with the exit code and the last output when the command exits before it listens', async () => {
    const harness = makeHarness();
    setDesignServeDeps(harness.deps);
    const start = ensureDesignServe(PROJECT_ID, TASK_ID);
    await untilPolling(harness);
    const sessionId = harness.spawned[0].id as string;

    noteServeOutput(sessionId, '\u001b[32m> serve\u001b[0m\r\n');
    noteServeOutput(sessionId, 'Error: Cannot find module \'demo\'\r\n');
    noteServeOutput(sessionId, 'npm ERR! code 3');
    noteServeExit(sessionId, 3);
    harness.tick();
    await start;

    const build = servedBuildFor(TASK_ID);
    expect(build?.state).toBe('failed');
    expect(build?.failure?.exitCode).toBe(3);
    expect(build?.failure?.outputTail).toBe('> serve\nError: Cannot find module \'demo\'\nnpm ERR! code 3');
    // Known at the exit, not when the listen bound ran out: that path ends the session itself.
    expect(harness.ended).toEqual([]);
    expect(harness.pendingSleeps()).toBe(0);
    const line = await designServeLineFor(PROJECT_PATH, TASK_ID);
    expect(line).toBe('Kangentic ran the project\'s serve command for this task\'s worktree, and it exited with code 3 before it served http://127.0.0.1:7123/demo/?view=board. '
      + 'Its last output:\n> serve\nError: Cannot find module \'demo\'\nnpm ERR! code 3\n'
      + 'Fix the command in kangentic.json, or draw Current from a screenshot of the app, added with kangentic_artifact_original and path.');
  });

  it('keeps only the last 20 lines of output', async () => {
    const harness = makeHarness();
    setDesignServeDeps(harness.deps);
    const start = ensureDesignServe(PROJECT_ID, TASK_ID);
    await untilPolling(harness);
    const sessionId = harness.spawned[0].id as string;

    for (let lineNumber = 1; lineNumber <= 30; lineNumber += 1) noteServeOutput(sessionId, `line ${lineNumber}\n`);
    noteServeExit(sessionId, 1);
    harness.tick();
    await start;

    const tail = servedBuildFor(TASK_ID)?.failure?.outputTail.split('\n') ?? [];
    expect(tail).toHaveLength(20);
    expect(tail[0]).toBe('line 11');
    expect(tail[19]).toBe('line 30');
  });

  it('runs the command again on the next start after a failure, and lists no failed build', async () => {
    const harness = makeHarness();
    setDesignServeDeps(harness.deps);
    const start = ensureDesignServe(PROJECT_ID, TASK_ID);
    await untilPolling(harness);
    noteServeExit(harness.spawned[0].id as string, 3);
    harness.tick();
    await start;
    expect(servedBuilds()).toEqual([]);

    harness.setListening(true);
    await ensureDesignServe(PROJECT_ID, TASK_ID);

    expect(harness.spawned).toHaveLength(2);
    expect(servedBuildFor(TASK_ID)?.state).toBe('ready');
    expect(servedBuilds().map((build) => build.taskId)).toEqual([TASK_ID]);
  });

  it('says the page is gone when the server exits after it served', async () => {
    const harness = makeHarness();
    harness.setListening(true);
    setDesignServeDeps(harness.deps);
    await ensureDesignServe(PROJECT_ID, TASK_ID);

    noteServeExit(harness.spawned[0].id as string, 1);

    // A Designer page on that server goes with it: the close names the server's address, so a page elsewhere stays.
    expect(harness.closedBrowsers).toEqual([{ taskId: TASK_ID, servedUrl: 'http://127.0.0.1:7123/demo/?view=board', endedBefore: 0 }]);
    expect(servedBuildFor(TASK_ID)?.failure).toEqual({ exitCode: 1, outputTail: 'The serve command exited with no output.', afterReady: true });
    expect(await designServeLineFor(PROJECT_PATH, TASK_ID)).toBe('Kangentic ran the project\'s serve command for this task\'s worktree, and it served http://127.0.0.1:7123/demo/?view=board, '
      + 'then exited with code 1, so the page is gone. The next message to you starts it again. Its last output:\nThe serve command exited with no output.\n'
      + 'Fix the command in kangentic.json, or draw Current from a screenshot of the app, added with kangentic_artifact_original and path.');
  });

  it('gives up at the listen bound and ends the session', async () => {
    const harness = makeHarness();
    setDesignServeDeps(harness.deps);
    const start = ensureDesignServe(PROJECT_ID, TASK_ID);
    await untilPolling(harness);
    const sessionId = harness.spawned[0].id as string;

    harness.advanceClock(SERVE_LISTEN_TIMEOUT_MS);
    harness.tick();
    await start;

    expect(servedBuildFor(TASK_ID)).toMatchObject({ state: 'failed', failure: { exitCode: null } });
    expect(harness.ended).toEqual([sessionId]);
  });
});

describe('the stops', () => {
  it('stops when the task leaves the column it started in, and not on a move within it', async () => {
    const harness = makeHarness();
    harness.setListening(true);
    setDesignServeDeps(harness.deps);
    await ensureDesignServe(PROJECT_ID, TASK_ID);
    const sessionId = harness.spawned[0].id as string;

    await stopDesignServeIfLeftColumn(TASK_ID, LANE_ID);
    expect(servedBuildFor(TASK_ID)).not.toBeNull();
    expect(harness.ended).toEqual([]);

    await stopDesignServeIfLeftColumn(TASK_ID, 'lane-review');
    expect(servedBuildFor(TASK_ID)).toBeNull();
    expect(harness.ended).toEqual([sessionId]);
  });

  it('stops when the Design agent ends, and ignores the exit its own end causes', async () => {
    const harness = makeHarness();
    harness.setListening(true);
    setDesignServeDeps(harness.deps);
    await ensureDesignServe(PROJECT_ID, TASK_ID);
    const sessionId = harness.spawned[0].id as string;

    await stopDesignServe(TASK_ID);
    noteServeExit(sessionId, 1);

    expect(harness.ended).toEqual([sessionId]);
    expect(servedBuildFor(TASK_ID)).toBeNull();
    expect(servedBuilds()).toEqual([]);
    // Closed once, by the stop and before the server's session ended, and not again by the exit the stop caused.
    expect(harness.closedBrowsers).toEqual([{ taskId: TASK_ID, servedUrl: 'http://127.0.0.1:7123/demo/?view=board', endedBefore: 0 }]);
  });

  it('closes no browser for a task that has no served build', async () => {
    const harness = makeHarness();
    setDesignServeDeps(harness.deps);

    await stopDesignServe(TASK_ID);

    expect(harness.closedBrowsers).toEqual([]);
  });

  it('shows no failed build at any step when the exit its own end causes arrives before the end resolves', async () => {
    const harness = makeHarness();
    let resolveEnd: () => void = () => undefined;
    const endedSessions: string[] = [];
    harness.setListening(true);
    setDesignServeDeps({
      ...harness.deps,
      endSession: (sessionId) => new Promise<void>((resolve) => {
        endedSessions.push(sessionId);
        resolveEnd = resolve;
      }),
    });
    await ensureDesignServe(PROJECT_ID, TASK_ID);
    const sessionId = harness.spawned[0].id as string;

    const stopping = stopDesignServe(TASK_ID);
    expect(servedBuildFor(TASK_ID)).toBeNull();
    expect(servedBuilds()).toEqual([]);
    noteServeExit(sessionId, 1);
    expect(servedBuildFor(TASK_ID)).toBeNull();
    expect(servedBuilds()).toEqual([]);
    expect(endedSessions).toEqual([sessionId]);

    resolveEnd();
    await stopping;
    expect(servedBuildFor(TASK_ID)).toBeNull();
    expect(servedBuilds()).toEqual([]);
  });

  it('stops every build of the project and none of another project', async () => {
    const harness = makeHarness();
    harness.setListening(true);
    setDesignServeDeps(harness.deps);
    await ensureDesignServe(PROJECT_ID, 'task-a');
    await ensureDesignServe('project-2', 'task-b');
    await ensureDesignServe(PROJECT_ID, 'task-c');
    const sessionOf = (index: number): string => harness.spawned[index].id as string;

    await stopDesignServesOfProject(PROJECT_ID);

    expect(servedBuildFor('task-a')).toBeNull();
    expect(servedBuildFor('task-c')).toBeNull();
    expect(servedBuildFor('task-b')).not.toBeNull();
    expect(harness.ended.sort()).toEqual([sessionOf(0), sessionOf(2)].sort());
    expect(harness.released.sort()).toEqual(['task-a', 'task-c']);
  });

  it('cancels a start that is still reading its build when the task leaves its column, and keeps it for the same column', async () => {
    const harness = makeHarness();
    let releaseBuild: (() => void) | null = null;
    harness.setListening(true);
    setDesignServeDeps({
      ...harness.deps,
      readBuild: () => new Promise<WorktreeBuild>((resolve) => {
        releaseBuild = () => resolve({ commit: COMMIT, dirty: false, diffHash: null });
      }),
    });

    // Same column: nothing is cancelled, so the start goes on to spawn.
    const kept = ensureDesignServe(PROJECT_ID, TASK_ID);
    await vi.waitFor(() => expect(releaseBuild).not.toBeNull());
    await stopDesignServeIfLeftColumn(TASK_ID, LANE_ID);
    releaseBuild?.();
    await kept;
    expect(harness.spawned).toHaveLength(1);
    expect(servedBuildFor(TASK_ID)?.state).toBe('ready');

    await stopDesignServe(TASK_ID);
    harness.spawned.length = 0;
    releaseBuild = null;

    // Another column: no record exists yet, and the move still cancels the start.
    const cancelled = ensureDesignServe(PROJECT_ID, TASK_ID);
    await vi.waitFor(() => expect(releaseBuild).not.toBeNull());
    const moved = stopDesignServeIfLeftColumn(TASK_ID, 'lane-review');
    releaseBuild?.();
    await Promise.all([cancelled, moved]);
    expect(harness.spawned).toEqual([]);
    expect(servedBuildFor(TASK_ID)).toBeNull();
  });

  it('releases the port of a start a stop cancelled while the port was being reserved', async () => {
    const harness = makeHarness();
    let resolvePort: (port: number | null) => void = () => undefined;
    let reserving = false;
    setDesignServeDeps({
      ...harness.deps,
      reservePort: () => new Promise<number | null>((resolve) => {
        reserving = true;
        resolvePort = resolve;
      }),
    });

    const start = ensureDesignServe(PROJECT_ID, TASK_ID);
    await vi.waitFor(() => expect(reserving).toBe(true));
    const stopped = stopDesignServe(TASK_ID);
    resolvePort(7123);
    await Promise.all([start, stopped]);

    expect(harness.released).toEqual([TASK_ID]);
    expect(harness.spawned).toEqual([]);
    expect(servedBuildFor(TASK_ID)).toBeNull();
  });

  it('releases no port for a cancelled start that was given none', async () => {
    const harness = makeHarness();
    let resolvePort: (port: number | null) => void = () => undefined;
    let reserving = false;
    setDesignServeDeps({
      ...harness.deps,
      reservePort: () => new Promise<number | null>((resolve) => {
        reserving = true;
        resolvePort = resolve;
      }),
    });

    const start = ensureDesignServe(PROJECT_ID, TASK_ID);
    await vi.waitFor(() => expect(reserving).toBe(true));
    const stopped = stopDesignServe(TASK_ID);
    resolvePort(null);
    await Promise.all([start, stopped]);

    expect(harness.released).toEqual([]);
  });

  it('releases the port of a start a stop cancelled while the build was being read', async () => {
    const harness = makeHarness();
    let releaseBuild: (() => void) | null = null;
    setDesignServeDeps({
      ...harness.deps,
      readBuild: () => new Promise<WorktreeBuild>((resolve) => {
        releaseBuild = () => resolve({ commit: COMMIT, dirty: false, diffHash: null });
      }),
    });

    const start = ensureDesignServe(PROJECT_ID, TASK_ID);
    await vi.waitFor(() => expect(releaseBuild).not.toBeNull());
    const stopped = stopDesignServe(TASK_ID);
    releaseBuild?.();
    await Promise.all([start, stopped]);

    expect(harness.released).toEqual([TASK_ID]);
    expect(harness.spawned).toEqual([]);
  });

  it('releases the port of a published build exactly once, and only after its session ended', async () => {
    const harness = makeHarness();
    let resolveEnd: () => void = () => undefined;
    harness.setListening(true);
    setDesignServeDeps({
      ...harness.deps,
      endSession: () => new Promise<void>((resolve) => { resolveEnd = resolve; }),
    });
    await ensureDesignServe(PROJECT_ID, TASK_ID);

    const first = stopDesignServe(TASK_ID);
    const second = stopDesignServe(TASK_ID);
    await new Promise<void>((resolve) => { setTimeout(resolve, 0); });
    expect(harness.released).toEqual([]);

    resolveEnd();
    await Promise.all([first, second]);
    expect(harness.released).toEqual([TASK_ID]);
  });

  it('cancels a start that began while an earlier stop was still ending its session, once a second stop arrives', async () => {
    const harness = makeHarness();
    let resolveEnd: () => void = () => undefined;
    harness.setListening(true);
    setDesignServeDeps({
      ...harness.deps,
      endSession: () => new Promise<void>((resolve) => { resolveEnd = resolve; }),
    });
    await ensureDesignServe(PROJECT_ID, TASK_ID);
    expect(harness.spawned).toHaveLength(1);

    const firstStop = stopDesignServe(TASK_ID);
    const secondStart = ensureDesignServe(PROJECT_ID, TASK_ID);
    const secondStop = stopDesignServe(TASK_ID);
    resolveEnd();
    await Promise.all([firstStop, secondStart, secondStop]);

    expect(harness.spawned).toHaveLength(1);
    expect(servedBuildFor(TASK_ID)).toBeNull();
  });

  it('ends the session and fails the build when the spawn rejects after the session was made, and ignores its later exit', async () => {
    const harness = makeHarness();
    let spawnedSessionId = '';
    const releaseOutput = vi.fn();
    setDesignServeDeps({
      ...harness.deps,
      subscribeOutput: () => releaseOutput,
      spawn: async (input) => {
        spawnedSessionId = input.id as string;
        throw new Error('pty host went away');
      },
    });

    await ensureDesignServe(PROJECT_ID, TASK_ID);

    expect(harness.ended).toEqual([spawnedSessionId]);
    expect(releaseOutput).toHaveBeenCalledTimes(1);
    const failed = servedBuildFor(TASK_ID);
    expect(failed).toMatchObject({ state: 'failed', failure: { exitCode: null, outputTail: 'The serve command could not be started.', afterReady: false } });

    noteServeExit(spawnedSessionId, 9);
    expect(servedBuildFor(TASK_ID)?.failure).toEqual(failed?.failure);
  });

  it('keeps at most 4096 characters of a line that has no newline', async () => {
    const harness = makeHarness();
    setDesignServeDeps(harness.deps);
    const start = ensureDesignServe(PROJECT_ID, TASK_ID);
    await untilPolling(harness);
    const sessionId = harness.spawned[0].id as string;

    noteServeOutput(sessionId, `${'x'.repeat(9990)}0123456789`);
    noteServeExit(sessionId, 1);
    harness.tick();
    await start;

    const tail = servedBuildFor(TASK_ID)?.failure?.outputTail ?? '';
    expect(tail.length).toBeGreaterThan(0);
    expect(tail.length).toBeLessThanOrEqual(4096);
    expect(tail.endsWith('xxxx0123456789')).toBe(true);
  });

  it('holds a second stop until the first one\'s session has ended (a Done move, then its Design agent\'s end)', async () => {
    const harness = makeHarness();
    let endSession: () => void = () => undefined;
    harness.setListening(true);
    setDesignServeDeps({
      ...harness.deps,
      endSession: () => new Promise<void>((resolve) => { endSession = resolve; }),
    });
    await ensureDesignServe(PROJECT_ID, TASK_ID);
    const settled: string[] = [];

    const columnExit = stopDesignServeIfLeftColumn(TASK_ID, 'lane-done').then(() => { settled.push('column exit'); });
    const agentEnd = stopDesignServe(TASK_ID).then(() => { settled.push('agent end'); });
    // Every pending promise callback runs before a timer does.
    await new Promise<void>((resolve) => { setTimeout(resolve, 0); });
    expect(settled).toEqual([]);

    endSession();
    await Promise.all([columnExit, agentEnd]);
    expect(settled.sort()).toEqual(['agent end', 'column exit']);
  });

  it('stops a start that is still reading its build before it runs anything', async () => {
    const harness = makeHarness();
    let releaseBuild: (() => void) | null = null;
    harness.setListening(true);
    setDesignServeDeps({
      ...harness.deps,
      readBuild: () => new Promise<WorktreeBuild>((resolve) => {
        releaseBuild = () => resolve({ commit: COMMIT, dirty: false, diffHash: null });
      }),
    });

    const start = ensureDesignServe(PROJECT_ID, TASK_ID);
    await vi.waitFor(() => expect(releaseBuild).not.toBeNull());
    const stopped = stopDesignServe(TASK_ID);
    releaseBuild?.();
    await Promise.all([start, stopped]);

    expect(servedBuildFor(TASK_ID)).toBeNull();
    expect(harness.spawned).toEqual([]);
  });
});

describe('the session shape', () => {
  it('is a shell pane to the session manager: no agent slot, no activity, never the task\'s own session', () => {
    const input = serveSpawnInput({ sessionId: 'serve-1', projectId: PROJECT_ID, taskId: TASK_ID, cwd: '/projects/app', command: 'npm run serve; exit $?', remote: null });

    expect(input.id).toBe('serve-1');
    expect(input.transient).toBe(true);
    expect(input.agentParser).toBeUndefined();
    expect(input.startPath).toBe('shell_pane');
    // Its processes carry the task's tag, so the task's reap stops what it leaves.
    expect(input.processTag).toBe(TASK_ID);
    // A made-up task and owner: no per-task lookup or Show shell of the task reaches it.
    expect(input.taskId).not.toBe(TASK_ID);
    expect(input.shellFor).toEqual({ kind: 'task', taskId: expect.any(String) });
    expect(input.shellFor?.kind === 'task' ? input.shellFor.taskId : TASK_ID).not.toBe(TASK_ID);
    // What the session manager reads to keep it off the activity engine and the agent queue.
    const session = { shellFor: input.shellFor, transient: true, designAgentFor: undefined };
    expect(isShellPaneSession(session)).toBe(true);
    expect(takesNoAgentSlot(session)).toBe(true);
    expect(isCommandTerminalSession(session)).toBe(false);
  });

  it('ends each shell with the command\'s own exit code', () => {
    expect(wrapServeCommand('npm run serve', 'bash')).toBe('npm run serve; exit $?');
    expect(wrapServeCommand('npm run serve', '/usr/bin/zsh')).toBe('npm run serve; exit $?');
    expect(wrapServeCommand('npm run serve', 'fish')).toBe('npm run serve; exit $status');
    expect(wrapServeCommand('npm run serve', 'nu')).toBe('npm run serve; exit $env.LAST_EXIT_CODE');
    expect(wrapServeCommand('npm run serve', 'pwsh')).toBe('$global:LASTEXITCODE = $null; npm run serve; if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE } else { exit 1 }');
    expect(wrapServeCommand('npm run serve', 'cmd.exe')).toBe('npm run serve & exit');
  });
});

describe('the brief line', () => {
  it('says where the page is while it starts and once it serves', async () => {
    const harness = makeHarness();
    setDesignServeDeps(harness.deps);
    const start = ensureDesignServe(PROJECT_ID, TASK_ID);
    await untilPolling(harness);

    const serving = 'Kangentic serves this task\'s worktree at http://127.0.0.1:7123/demo/?view=board with the project\'s serve command. '
      + 'kangentic_artifact_kit opens it in your browser, a hidden page of your own, and captures the page it shows.';
    expect(await designServeLineFor(PROJECT_PATH, TASK_ID)).toBe(`${serving} It is still starting: when kangentic_artifact_kit says so, call it again in a moment.`);

    harness.setListening(true);
    harness.tick();
    await start;
    expect(await designServeLineFor(PROJECT_PATH, TASK_ID)).toBe(serving);
  });

  it('answers once the build is published, without waiting for the server to listen', async () => {
    const harness = makeHarness();
    setDesignServeDeps(harness.deps);

    // Not awaiting untilPolling: the line itself waits for the record.
    const start = ensureDesignServe(PROJECT_ID, TASK_ID);
    const line = await designServeLineFor(PROJECT_PATH, TASK_ID);

    expect(line).toContain('It is still starting');
    const startState = await Promise.race([start.then(() => 'finished'), Promise.resolve('pending')]);
    expect(startState).toBe('pending');

    // The stop waits for the start, which is waiting on a poll.
    const stopped = stopDesignServe(TASK_ID);
    await untilPolling(harness);
    harness.tick();
    await Promise.all([start, stopped]);
  });

  it('says the project names no serve command, and nothing when the module is not wired', async () => {
    expect(await designServeLineFor('/projects/other', TASK_ID)).toBeNull();
    const harness = makeHarness();
    setDesignServeDeps(harness.deps);

    expect(hasServeCommand('/projects/other')).toBe(false);
    expect(hasServeCommand(PROJECT_PATH)).toBe(true);
    expect(await designServeLineFor('/projects/other', TASK_ID)).toBe(NO_SERVE_LINE);
    expect(NO_SERVE_LINE).toBe('This project names no serve command, so Kangentic serves no page to capture. Draw Current from a screenshot of the app, added with kangentic_artifact_original and path, and the options as wireframes beside it.');
  });
});

describe('the app seams (designServeDepsFrom)', () => {
  const SERVE = { command: 'npm run serve', url: 'http://127.0.0.1:{{port}}/' };
  let taskLane = 'lane-design';
  let laneRole: string | undefined;
  let worktreePath: string | null = null;

  function makeContext(): IpcContext {
    return {
      boardConfigManager: { getServeForPath: () => SERVE },
      configManager: { getEffectiveConfig: () => ({ devServer: undefined, browserAutomation: undefined }) },
      projectRepo: { getById: () => ({ remote: null }) },
    } as unknown as IpcContext;
  }

  beforeEach(() => {
    taskLane = 'lane-design';
    laneRole = undefined;
    worktreePath = null;
    for (const mock of Object.values(wiring)) mock.mockReset();
    wiring.resolveProjectContext.mockReturnValue({ projectPath: PROJECT_PATH });
    wiring.getProjectRepos.mockImplementation(() => ({
      tasks: { getById: () => ({ id: TASK_ID, swimlane_id: taskLane, worktree_path: worktreePath }) },
      swimlanes: { getById: () => ({ role: laneRole }) },
    }));
    wiring.getDevPortsForTask.mockReturnValue([]);
    wiring.reserveDevPorts.mockResolvedValue([7001]);
    wiring.getPortForwardPlan.mockReturnValue(null);
  });

  it('gives a target for a task in a working column, and none in To Do or Done', () => {
    const seams = designServeDepsFrom(makeContext());

    expect(seams.target(PROJECT_ID, TASK_ID)).toMatchObject({ projectId: PROJECT_ID, taskId: TASK_ID, swimlaneId: 'lane-design', cwd: PROJECT_PATH, serve: SERVE });
    laneRole = 'todo';
    expect(seams.target(PROJECT_ID, TASK_ID)).toBeNull();
    laneRole = 'done';
    expect(seams.target(PROJECT_ID, TASK_ID)).toBeNull();
  });

  it('reserves the port under the serve ledger key, never the task id, and releases that same key', async () => {
    const seams = designServeDepsFrom(makeContext());

    expect(await seams.reservePort(PROJECT_ID, TASK_ID)).toBe(7001);
    expect(wiring.getDevPortsForTask).toHaveBeenCalledWith(`design-serve:${TASK_ID}`);
    expect(wiring.reserveDevPorts).toHaveBeenCalledTimes(1);
    expect(wiring.reserveDevPorts.mock.calls[0][0]).toBe(PROJECT_ID);
    expect(wiring.reserveDevPorts.mock.calls[0][1]).toBe(serveLedgerKey(TASK_ID));
    expect(wiring.reserveDevPorts.mock.calls[0][1]).toBe(`design-serve:${TASK_ID}`);

    seams.releasePort(TASK_ID);
    expect(wiring.releaseDevPortForTask).toHaveBeenCalledWith(`design-serve:${TASK_ID}`);
    expect(wiring.releaseDevPortForTask).not.toHaveBeenCalledWith(TASK_ID);
  });

  it('opens no browser of its own, and closes only a Design agent\'s page that showed its server', () => {
    // The seam that opened the task's pane on the served URL is gone (#1517).
    const seams = designServeDepsFrom(makeContext());

    expect('openPane' in seams).toBe(false);
    seams.closeBrowser(TASK_ID, 'http://127.0.0.1:7123/demo/');

    // Scoped to the server's address, so a page the Designer has on another site is not closed.
    expect(wiring.closeDesignBrowserOnServer).toHaveBeenCalledTimes(1);
    expect(wiring.closeDesignBrowserOnServer).toHaveBeenCalledWith(TASK_ID, 'http://127.0.0.1:7123/demo/');
  });
});

describe('the build read', () => {
  let repository: string;

  function git(...args: string[]): void {
    execFileSync('git', args, { cwd: repository, stdio: 'ignore' });
  }

  beforeEach(() => {
    repository = fs.mkdtempSync(path.join(os.tmpdir(), 'design-serve-build-'));
    git('init', '-q');
    git('config', 'user.email', 'dev@example.com');
    git('config', 'user.name', 'dev');
    git('config', 'commit.gpgsign', 'false');
    fs.writeFileSync(path.join(repository, 'app.txt'), 'one\n');
    git('add', 'app.txt');
    git('commit', '-q', '-m', 'first');
  });

  afterEach(() => {
    fs.rmSync(repository, { recursive: true, force: true });
  });

  it('reads a clean worktree, then a change and an untracked file as dirty, from real git', async () => {
    // readBuild reaches no part of the context.
    const { readBuild } = designServeDepsFrom({} as IpcContext);

    const clean = await readBuild(repository);
    expect(clean.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(clean).toMatchObject({ dirty: false, diffHash: null });
    expect(buildKeyOf(clean)).toBe(clean.commit.slice(0, 7));

    fs.writeFileSync(path.join(repository, 'app.txt'), 'two\n');
    const changed = await readBuild(repository);
    expect(changed.dirty).toBe(true);
    expect(changed.diffHash).toMatch(/^[0-9a-f]{8}$/);
    expect(buildKeyOf(changed)).toBe(`${clean.commit.slice(0, 7)}-${changed.diffHash}`);

    fs.writeFileSync(path.join(repository, 'new.txt'), 'new\n');
    const untracked = await readBuild(repository);
    expect(untracked.diffHash).not.toBe(changed.diffHash);
  });

  it('hashes the untracked list in sorted order', () => {
    expect(diffHashOf('diff', ['b.txt', 'a.txt'])).toBe(diffHashOf('diff', ['a.txt', 'b.txt']));
    expect(diffHashOf('diff', ['a.txt'])).not.toBe(diffHashOf('other diff', ['a.txt']));
  });
});
