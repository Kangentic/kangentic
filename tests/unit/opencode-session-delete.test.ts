/**
 * The session an OpenCode answer leaves behind is deleted after the answer
 * (`OpenCodeAdapter.answerFromContext`): the answer home is not a git repository,
 * so its sessions would otherwise pile up in the user's global session list.
 *
 * Driven through the real adapter, `runCliForChat` and `spawnCli`. The one seam
 * is the off-main CLI spawner (`setOffMainCliSpawner`), the route every headless
 * run takes when the pty host is registered, so each run is a fake child this
 * test controls and no process starts. A fake child has a `stopTree`, so a stop
 * only counts, and never signals a pid.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { OpenCodeAdapter, OpenCodeDetector } from '../../src/main/agent/adapters/opencode';
import { KiloAdapter } from '../../src/main/agent/adapters/kilo/kilo-adapter';
import { openCodeAnswerArgs, openCodeAnswerConfig } from '../../src/main/agent/adapters/opencode/opencode-adapter';
import type { KangenticMcpServer } from '../../src/main/agent/shared/kangentic-mcp-server';
import { runCliForChat, stopAllCliRuns, stopCliRunsForChat } from '../../src/main/agent/shared/cli-print';
import { setOffMainCliSpawner, type CliChildProcess, type OffMainCliOptions } from '../../src/main/utility-process/off-main-cli';

const CLI_PATH = '/usr/local/bin/opencode';
const WORKING_DIRECTORY = '/work/answers';
const SESSION_ID = 'ses_f19901e1fffekSE4Do8fuQuTEb';

interface FakeRun extends CliChildProcess {
  /** How many times the run was stopped (`stopTree`). */
  stops: number;
  /** The stdin `error` listeners present when `end` was called, null before then. */
  stdinErrorListenersAtEnd: number | null;
  stdoutResume: ReturnType<typeof vi.fn>;
  stderrResume: ReturnType<typeof vi.fn>;
}

interface SpawnedRun {
  command: string;
  args: string[];
  options: OffMainCliOptions;
  run: FakeRun;
}

function fakeRun(): FakeRun {
  const stdout = Object.assign(new EventEmitter(), { resume: vi.fn() });
  const stderr = Object.assign(new EventEmitter(), { resume: vi.fn() });
  // A real emitter, as a child's stdin is: an `error` nobody listens for throws.
  const stdin = Object.assign(new EventEmitter(), {
    write: () => true,
    end: () => { run.stdinErrorListenersAtEnd = stdin.listenerCount('error'); },
  });
  const run: FakeRun = Object.assign(new EventEmitter(), {
    pid: undefined,
    exitCode: null,
    signalCode: null,
    stdout,
    stderr,
    stdin,
    kill: () => true,
    stops: 0,
    stopTree: () => { run.stops += 1; },
    stdinErrorListenersAtEnd: null as number | null,
    stdoutResume: stdout.resume,
    stderrResume: stderr.resume,
  });
  return run;
}

/** The `--format json` events of one answer, every one carrying the session id. */
function answerOutput(sessionId: string | null): string {
  const sessionField = sessionId === null ? {} : { sessionID: sessionId };
  return [
    { type: 'step_start', ...sessionField, part: { type: 'step-start' } },
    { type: 'text', ...sessionField, part: { type: 'text', text: 'The search found 12 conversation hits.' } },
    { type: 'step_finish', ...sessionField, part: { type: 'step-finish', reason: 'stop' } },
  ].map((event) => `${JSON.stringify(event)}\n`).join('');
}

let spawned: SpawnedRun[];
let adapter: OpenCodeAdapter;
/** The version the answer's caller detected just before (OpenCode 1 unless a test says otherwise). */
let detectedVersion: string;

beforeEach(() => {
  spawned = [];
  detectedVersion = '1.18.31';
  vi.spyOn(OpenCodeDetector.prototype, 'getCachedVersion').mockImplementation(() => detectedVersion);
  adapter = new OpenCodeAdapter();
  setOffMainCliSpawner((command, args, options) => {
    const run = fakeRun();
    spawned.push({ command, args, options, run });
    return run;
  });
});

afterEach(() => {
  stopAllCliRuns();
  setOffMainCliSpawner(null);
  vi.restoreAllMocks();
});

/**
 * Ask inside `chatId`'s runs, as the answer handler does, let the CLI answer
 * with `output`, and settle once the adapter has finished, its delete included.
 */
async function answerInChat(output: string, chatId = 'chat-1'): Promise<string> {
  const answer = runCliForChat(chatId, () => adapter.answerFromContext('Which row?', CLI_PATH, WORKING_DIRECTORY, null));
  // The run is spawned in the same tick, ahead of the first await.
  expect(spawned).toHaveLength(1);
  const answerRun = spawned[0].run;
  answerRun.stdout.emit('data', Buffer.from(output));
  answerRun.emit('exit', 0, null);
  answerRun.emit('close', 0, null);
  return answer;
}

describe('OpenCode answer: deleting the session it leaves behind', () => {
  it('deletes the session the answer used, with the CLI the answer used, in the answer\'s directory', async () => {
    const answer = await answerInChat(answerOutput(SESSION_ID));

    expect(answer).toBe('The search found 12 conversation hits.');
    expect(spawned).toHaveLength(2);
    expect(spawned[1].command).toBe(CLI_PATH);
    expect(spawned[1].args).toEqual(['session', 'delete', SESSION_ID]);
    expect(spawned[1].options.cwd).toBe(WORKING_DIRECTORY);
  });

  // The chat ending right after the answer must not stop the delete: it is its
  // own process, not the chat's run. Spawned inside `runCliForChat`, it is
  // recorded as the chat's unless it goes through `outsideChatRuns`. The quit
  // path still stops it, since it is tracked under no chat.
  //
  // Red-green: spawn the delete with a bare `spawnCli(...)` (drop `outsideChatRuns`)
  // in opencode-adapter.ts. The delete is then recorded as `chat-1`'s, so
  // `stopCliRunsForChat` stops it and its stop count is 1 where 0 is expected.
  it('starts the delete outside the chat\'s runs: ending the chat leaves it, quitting stops it', async () => {
    await answerInChat(answerOutput(SESSION_ID), 'chat-1');
    const deletion = spawned[1].run;
    expect(deletion.stops).toBe(0);

    stopCliRunsForChat('chat-1');

    expect(deletion.stops).toBe(0);

    stopAllCliRuns();

    expect(deletion.stops).toBe(1);
  });

  it('stops the chat\'s own answer run when the chat ends, which is what the delete must not share', async () => {
    // The control for the test above: a run recorded as the chat's IS stopped.
    // The answer is left running here, so it is still tracked under `chat-1`.
    const answer = runCliForChat('chat-1', () => adapter.answerFromContext('Which row?', CLI_PATH, WORKING_DIRECTORY, null));
    const answerRun = spawned[0].run;

    stopCliRunsForChat('chat-1');

    expect(answerRun.stops).toBe(1);
    // Let the answer settle without a delete, so nothing is left pending.
    answerRun.emit('exit', null, 'SIGTERM');
    answerRun.emit('close', null, 'SIGTERM');
    await answer.catch(() => undefined);
  });

  // The id is read from the CLI's output and goes on a command line, so only the
  // shape an id has is passed on: word characters and hyphens.
  //
  // Red-green: drop the `/^[\w-]+$/` test (or loosen it to any non-empty string)
  // in opencode-adapter.ts and every id below spawns a `session delete`.
  it.each([
    ['whitespace', 'ses_abc def'],
    ['a shell separator', 'ses_abc;calc'],
    ['a path', '../ses_abc'],
    ['an option with a value', '--x=ses_abc'],
    ['a quote', 'ses_"abc"'],
  ])('spawns no delete for an id with %s', async (_label, sessionId) => {
    const answer = await answerInChat(answerOutput(sessionId));

    expect(answer).toBe('The search found 12 conversation hits.');
    expect(spawned).toHaveLength(1);
    expect(spawned[0].args[0]).toBe('run');
  });

  it('spawns no delete when the output carries no session id', async () => {
    const answer = await answerInChat(answerOutput(null));

    expect(answer).toBe('The search found 12 conversation hits.');
    expect(spawned).toHaveLength(1);
  });

  // A delete that exits at once (the session already gone) closes the pipe under
  // `stdin.end()`, and an `error` on a stream nobody listens to is an uncaught
  // exception in main. The listener has to be there BEFORE `end()` is called.
  //
  // Red-green: drop `deletion.stdin.on('error', ...)` in opencode-adapter.ts. No
  // listener is present when `end` runs, and emitting an error on the stream throws.
  it('guards the delete\'s stdin against a closed pipe before it ends it', async () => {
    await answerInChat(answerOutput(SESSION_ID));
    const deletion = spawned[1].run;

    expect(deletion.stdinErrorListenersAtEnd).toBeGreaterThanOrEqual(1);
    expect(() => deletion.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))).not.toThrow();
    // Its own `error` (a CLI that never started) is handled too.
    expect(() => deletion.emit('error', new Error('spawn ENOENT'))).not.toThrow();
  });

  it('drains the delete\'s output so a full pipe cannot stall it', async () => {
    await answerInChat(answerOutput(SESSION_ID));
    const deletion = spawned[1].run;

    expect(deletion.stdoutResume).toHaveBeenCalledTimes(1);
    expect(deletion.stderrResume).toHaveBeenCalledTimes(1);
  });
});

// OpenCode 2 rejects `--pure`, and without `--standalone` its `run` and
// `session delete` join or start the user's shared background service, which
// never reads this run's inline config and would outlive it.
describe('OpenCode answer on OpenCode 2', () => {
  beforeEach(() => {
    detectedVersion = 'v2.2.5';
  });

  it('runs on a private server with no --pure, and deletes the session on one too', async () => {
    await answerInChat(answerOutput(SESSION_ID));

    expect(spawned[0].args).toEqual(['run', '--agent', 'plan', '--format', 'json', '--standalone']);
    expect(spawned[1].args).toEqual(['session', 'delete', SESSION_ID, '--standalone']);
  });

  it('denies shell and edits in the run\'s config, which V2\'s plan agent would otherwise allow', async () => {
    await answerInChat(answerOutput(SESSION_ID));

    const config = JSON.parse(spawned[0].options.env?.OPENCODE_CONFIG_CONTENT ?? '{}') as { permissions?: unknown };
    expect(config.permissions).toEqual([
      { action: 'shell', resource: '*', effect: 'deny' },
      { action: 'edit', resource: '*', effect: 'deny' },
    ]);
  });

  // `opencode run --help` at 2.4.5: `--model` takes `provider/model#variant`, and
  // `--archived` (2.2.6) keeps the run out of session lists if the delete fails.
  it('names the effort as the model\'s variant and archives the run on 2.2.6 or later', async () => {
    detectedVersion = '2.4.5';
    const answer = runCliForChat('chat-1', () => adapter.answerFromContext('Which row?', CLI_PATH, WORKING_DIRECTORY, 'stub/stub-model', { effort: 'high' }));
    spawned[0].run.stdout.emit('data', Buffer.from(answerOutput(SESSION_ID)));
    spawned[0].run.emit('exit', 0, null);
    spawned[0].run.emit('close', 0, null);
    await answer;

    expect(spawned[0].args).toEqual(['run', '--agent', 'plan', '--format', 'json', '--standalone', '--archived', '--model', 'stub/stub-model#high']);
  });

  it('declares the effort answer capability', () => {
    expect(adapter.answerCapabilities.effort).toBe(true);
  });

  it('forwards the title run\'s effort into the answer run as the model\'s variant', async () => {
    detectedVersion = '2.4.5';
    const title = runCliForChat('chat-1', () => adapter.summarize('Fix the login bug', CLI_PATH, WORKING_DIRECTORY, { model: 'stub/stub-model', effort: 'high' }));
    spawned[0].run.stdout.emit('data', Buffer.from(answerOutput(SESSION_ID)));
    spawned[0].run.emit('exit', 0, null);
    spawned[0].run.emit('close', 0, null);
    await title.catch(() => undefined);

    expect(spawned[0].args).toEqual(['run', '--agent', 'plan', '--format', 'json', '--standalone', '--archived', '--model', 'stub/stub-model#high']);
  });

  it('passes no variant without a model, nor on OpenCode 1', () => {
    expect(openCodeAnswerArgs({ model: null, effort: 'high', version: '2.4.5' })).not.toContain('--model');
    expect(openCodeAnswerArgs({ model: 'anthropic/claude-sonnet-4-5', effort: 'high', version: '1.18.31' }))
      .toEqual(['run', '--agent', 'plan', '--format', 'json', '--pure', '--model', 'anthropic/claude-sonnet-4-5']);
  });

  it('keeps OpenCode 1\'s flags and adds no config for an OpenCode 1 answer', async () => {
    detectedVersion = '1.18.31';
    await answerInChat(answerOutput(SESSION_ID));

    expect(spawned[0].args).toEqual(['run', '--agent', 'plan', '--format', 'json', '--pure']);
    expect(spawned[0].options.env?.OPENCODE_CONFIG_CONTENT).toBeUndefined();
  });
});

// A caller can hold a CLI path across a detection reset that emptied the cache
// (`versionFor`): the answer then detects the path again before it picks flags.
describe('OpenCode answer after a cache miss', () => {
  /** Start an answer, wait for its run to spawn (it waits on a detection first), then let it finish. */
  async function answerAfterDetection(): Promise<string> {
    const answer = adapter.answerFromContext('Which row?', CLI_PATH, WORKING_DIRECTORY, null);
    await vi.waitFor(() => expect(spawned).toHaveLength(1));
    spawned[0].run.stdout.emit('data', Buffer.from(answerOutput(SESSION_ID)));
    spawned[0].run.emit('exit', 0, null);
    spawned[0].run.emit('close', 0, null);
    return answer;
  }

  it('detects the path again and runs with OpenCode 2\'s flags when that finds a V2', async () => {
    vi.spyOn(OpenCodeDetector.prototype, 'getCachedVersion').mockReturnValue(null);
    const detectSpy = vi.spyOn(OpenCodeDetector.prototype, 'detect').mockResolvedValue({ found: true, path: CLI_PATH, version: 'v2.2.5' });

    await answerAfterDetection();

    expect(detectSpy).toHaveBeenCalledWith(CLI_PATH);
    expect(spawned[0].args).toContain('--standalone');
    expect(spawned[0].args).not.toContain('--pure');
    expect(spawned[1].args).toEqual(['session', 'delete', SESSION_ID, '--standalone']);
  });

  it('runs with OpenCode 1\'s flags when the detection fails', async () => {
    vi.spyOn(OpenCodeDetector.prototype, 'getCachedVersion').mockReturnValue(null);
    vi.spyOn(OpenCodeDetector.prototype, 'detect').mockRejectedValue(new Error('spawn ENOENT'));

    await answerAfterDetection();

    expect(spawned[0].args).toContain('--pure');
    expect(spawned[0].args).not.toContain('--standalone');
  });
});

// Kilo's answer run leaves its session behind the same way, and deletes it through
// the same `startCliCleanup`, gated by `isKiloSessionId` (`ses_` and 8 to 64 letters
// and digits) instead of OpenCode's looser word-character test.
describe('Kilo answer: deleting the session it leaves behind', () => {
  const KILO_SESSION_ID = 'ses_kilo0000000000000000answer';

  async function kiloAnswerIn(output: string): Promise<string> {
    const kiloAdapter = new KiloAdapter();
    const answer = runCliForChat('chat-1', () => kiloAdapter.answerFromContext('Which row?', '/usr/local/bin/kilo', WORKING_DIRECTORY, null));
    expect(spawned).toHaveLength(1);
    spawned[0].run.stdout.emit('data', Buffer.from(output));
    spawned[0].run.emit('exit', 0, null);
    spawned[0].run.emit('close', 0, null);
    return answer;
  }

  // Red-green: drop the `startCliCleanup` call in KiloAdapter.answerFromContext, or
  // its `KILO_NO_DAEMON` env (a plain `kilo` would join a running daemon), and this fails.
  it('deletes the session the answer used with `session delete <id>` and KILO_NO_DAEMON=1', async () => {
    await kiloAnswerIn(answerOutput(KILO_SESSION_ID));

    expect(spawned).toHaveLength(2);
    expect(spawned[1].command).toBe('/usr/local/bin/kilo');
    expect(spawned[1].args).toEqual(['session', 'delete', KILO_SESSION_ID]);
    expect(spawned[1].options.env?.KILO_NO_DAEMON).toBe('1');
    expect(spawned[1].options.cwd).toBe(WORKING_DIRECTORY);
  });

  // Red-green: gate the delete on a looser test than `isKiloSessionId` (the OpenCode
  // one, `/^[\w-]+$/`) and `abc_12345678` and `ses_short` start a delete.
  it.each([
    ['another prefix', 'abc_12345678'],
    ['an id too short', 'ses_short'],
    ['whitespace', 'ses_abc def12345'],
    ['a shell separator', 'ses_abc;calc12345'],
  ])('spawns no delete for an id with %s', async (_label, sessionId) => {
    await kiloAnswerIn(answerOutput(sessionId));
    expect(spawned).toHaveLength(1);
  });
});

describe('openCodeAnswerConfig', () => {
  const server: KangenticMcpServer = { kind: 'http', url: 'http://127.0.0.1:51234/mcp/proj-abc', token: 'token-deadbeef' };
  const mcpEntry = { type: 'remote', url: server.kind === 'http' ? server.url : '', enabled: true, headers: { 'X-Kangentic-Token': 'token-deadbeef' } };
  const denyRules = [
    { action: 'shell', resource: '*', effect: 'deny' },
    { action: 'edit', resource: '*', effect: 'deny' },
  ];

  it('carries both the deny rules and the Kangentic MCP entry for OpenCode 2 with a server', () => {
    expect(openCodeAnswerConfig(server, true)).toEqual({ permissions: denyRules, mcp: { kangentic: mcpEntry } });
  });

  it('carries only the MCP entry, with no permissions, for OpenCode 1', () => {
    const config = openCodeAnswerConfig(server, false);
    expect(config).toEqual({ mcp: { kangentic: mcpEntry } });
    expect(config).not.toHaveProperty('permissions');
  });

  it('carries only the deny rules for OpenCode 2 with no server', () => {
    expect(openCodeAnswerConfig(null, true)).toEqual({ permissions: denyRules });
  });

  it('is null when there is no server and no OpenCode 2 deny rules to add', () => {
    expect(openCodeAnswerConfig(null, false)).toBeNull();
  });
});
