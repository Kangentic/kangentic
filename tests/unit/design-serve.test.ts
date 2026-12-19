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

const PROJECT_ID = 'project-1';
const PROJECT_PATH = '/projects/app';
const TASK_ID = 'task-1';
const LANE_ID = 'lane-design';
const COMMIT = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

interface Harness {
  deps: DesignServeDeps;
  spawned: SpawnSessionInput[];
  ended: string[];
  opened: Array<{ projectId: string; taskId: string; url: string }>;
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
  const opened: Array<{ projectId: string; taskId: string; url: string }> = [];
  let sleeps: Array<() => void> = [];
  let listening = false;
  let clock = Date.parse('2026-12-18T10:00:00.000Z');
  let build: WorktreeBuild = { commit: COMMIT, dirty: false, diffHash: null };
  const serve = { command: 'npm run serve -- --port {{port}} --label {{other}}', url: 'http://127.0.0.1:{{port}}/demo/?view=board' };
  const deps: DesignServeDeps = {
    serveFor: (projectPath) => (projectPath === PROJECT_PATH ? serve : null),
    target: (projectId, taskId) => ({ projectId, projectPath: PROJECT_PATH, taskId, swimlaneId: LANE_ID, cwd: '/projects/app/.kangentic/worktrees/1', serve, ...overrides }),
    reservePort: async () => 7123,
    releasePort: () => undefined,
    readBuild: async () => build,
    shellFor: async () => ({ shellName: 'bash', remote: null }),
    spawn: async (input) => { spawned.push(input); },
    subscribeOutput: () => () => undefined,
    endSession: async (sessionId) => { ended.push(sessionId); },
    isListening: async () => listening,
    openPane: async (projectId, taskId, url) => { opened.push({ projectId, taskId, url }); },
    now: () => clock,
    sleep: () => new Promise<void>((resolve) => { sleeps.push(resolve); }),
  };
  return {
    deps,
    spawned,
    ended,
    opened,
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
    expect(harness.opened).toEqual([{ projectId: PROJECT_ID, taskId: TASK_ID, url: 'http://127.0.0.1:7123/demo/?view=board' }]);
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
    // Known at the exit, not when the listen bound ran out.
    expect(harness.clockNow()).toBe(Date.parse('2026-12-18T10:00:00.000Z'));
    expect(harness.opened).toHaveLength(0);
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
    expect(harness.opened).toEqual([]);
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
    expect(wrapServeCommand('npm run serve', 'pwsh')).toBe('npm run serve; if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE } else { exit 1 }');
    expect(wrapServeCommand('npm run serve', 'cmd.exe')).toBe('npm run serve & exit');
  });
});

describe('the brief line', () => {
  it('says where the page is while it starts and once it serves', async () => {
    const harness = makeHarness();
    setDesignServeDeps(harness.deps);
    const start = ensureDesignServe(PROJECT_ID, TASK_ID);
    await untilPolling(harness);

    const serving = 'Kangentic serves this task\'s worktree at http://127.0.0.1:7123/demo/?view=board with the project\'s serve command, and your Browser pane is open on it. '
      + 'kangentic_artifact_kit captures the page the pane shows.';
    expect(await designServeLineFor(PROJECT_PATH, TASK_ID)).toBe(`${serving} It is still starting: call kangentic_artifact_kit once the page loads.`);

    harness.setListening(true);
    harness.tick();
    await start;
    expect(await designServeLineFor(PROJECT_PATH, TASK_ID)).toBe(serving);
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
