/**
 * The Script import source's runner: a local run through `spawnOffMain` (its
 * no-host fallback here), a remote run through the host's `runCommand`, and the
 * stderr tail an error quotes. Local cases start `process.execPath` with `-e`
 * directly, never a shell.
 */
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const hostMocks = vi.hoisted(() => ({
  hostAccessFor: vi.fn(),
  agentPathsForProjectPath: vi.fn(),
}));

vi.mock('../../src/main/remote/host-transfer', () => ({ hostAccessFor: hostMocks.hostAccessFor }));
vi.mock('../../src/main/remote/host-paths', () => ({ agentPathsForProjectPath: hostMocks.agentPathsForProjectPath }));

import {
  runImportScriptLocal,
  runImportScriptOnHost,
  stderrTailLines,
  SCRIPT_IMPORT_MAX_STDOUT_BYTES,
  SCRIPT_OUTPUT_TOO_LARGE_MESSAGE,
} from '../../src/main/boards/adapters/import-script/runner';

const PROJECT_PATH = '/mock/project';

function runNode(script: string, timeoutMs = 20_000) {
  return runImportScriptLocal({
    exe: process.execPath,
    args: ['-e', script],
    cwd: os.tmpdir(),
    timeoutMs,
  });
}

describe('runImportScriptLocal (no pty host registered)', () => {
  it('collects stdout and the exit code of a script that succeeds', async () => {
    const result = await runNode('process.stdout.write(JSON.stringify([{id:"a",title:"A"}]))');
    expect(result).toMatchObject({ code: 0, stdout: '[{"id":"a","title":"A"}]', timedOut: false });
    expect(result.startFailed).toBeUndefined();
  });

  it('stops a script that prints more than an import can read, with no stdout', async () => {
    const overflow = SCRIPT_IMPORT_MAX_STDOUT_BYTES + 50_000;
    const result = await runNode(`process.stdout.write('x'.repeat(${String(overflow)}))`);
    expect(result.error).toBe(SCRIPT_OUTPUT_TOO_LARGE_MESSAGE);
    expect(result.stdout).toBe('');
    expect(result.timedOut).toBe(false);
  });

  it('stops a script that outlives its timeout and reports timedOut', async () => {
    const result = await runNode('setTimeout(() => {}, 60000)', 400);
    expect(result.timedOut).toBe(true);
    expect(result.code).toBeNull();
  });

  it('returns the exit code and stderr of a failing script', async () => {
    const result = await runNode('process.stderr.write("boom: no such module\\n"); process.exitCode = 3');
    expect(result.code).toBe(3);
    expect(result.stderr).toContain('boom: no such module');
    expect(result.timedOut).toBe(false);
  });

  it('reports startFailed when the executable does not exist', async () => {
    const result = await runImportScriptLocal({
      exe: path.join(os.tmpdir(), 'kangentic-missing-executable-for-test'),
      args: [],
      cwd: os.tmpdir(),
      timeoutMs: 20_000,
    });
    expect(result.startFailed).toBe(true);
    expect(result.error).toBeTruthy();
    expect(result.timedOut).toBe(false);
  });
});

describe('runImportScriptOnHost', () => {
  const options = { projectPath: PROJECT_PATH, script: 'node list.js', timeoutMs: 15_000 };

  beforeEach(() => {
    vi.clearAllMocks();
    hostMocks.agentPathsForProjectPath.mockReturnValue({ hostId: 'host-1', toAgent: (value: string) => `/remote${value}` });
  });

  it('answers that the project has no host when it is not remote', async () => {
    hostMocks.agentPathsForProjectPath.mockReturnValue({ hostId: null, toAgent: (value: string) => value });
    const result = await runImportScriptOnHost(options);
    expect(result).toEqual({ code: null, stdout: '', timedOut: false, error: 'This project has no host.' });
    expect(hostMocks.hostAccessFor).not.toHaveBeenCalled();
  });

  it('answers that the host is not available when there is no access', async () => {
    hostMocks.hostAccessFor.mockReturnValue(null);
    const result = await runImportScriptOnHost(options);
    expect(result.error).toMatch(/host is not available/);
    expect(result.code).toBeNull();
  });

  it('runs the script with sh in the host path and passes the result on', async () => {
    const runCommand = vi.fn(async () => ({ code: 0, stdout: '[]', timedOut: false, stderr: 'warn' }));
    hostMocks.hostAccessFor.mockReturnValue({ runCommand });
    const result = await runImportScriptOnHost(options);
    expect(runCommand).toHaveBeenCalledWith({
      file: 'sh',
      args: ['-c', 'node list.js'],
      cwd: `/remote${PROJECT_PATH}`,
      timeoutMs: 15_000,
    });
    expect(result).toMatchObject({ code: 0, stdout: '[]', timedOut: false, stderr: 'warn' });
  });

  it('maps the helper\'s own output cap to the too-large message', async () => {
    hostMocks.hostAccessFor.mockReturnValue({
      runCommand: vi.fn(async () => ({
        code: null,
        stdout: 'partial',
        timedOut: false,
        error: 'The program printed more than 8 MB, so it was stopped.',
      })),
    });
    const result = await runImportScriptOnHost(options);
    expect(result).toEqual({ code: null, stdout: '', timedOut: false, error: SCRIPT_OUTPUT_TOO_LARGE_MESSAGE });
  });

  it('maps a reply over the frame limit to the too-large message', async () => {
    hostMocks.hostAccessFor.mockReturnValue({
      runCommand: vi.fn(async () => {
        throw new RangeError('a 300000 byte JSON body is over the 262144 byte limit');
      }),
    });
    const result = await runImportScriptOnHost(options);
    expect(result.error).toBe(SCRIPT_OUTPUT_TOO_LARGE_MESSAGE);
    expect(result.stdout).toBe('');
  });

  it('rethrows an error that is not about size, without relabelling it', async () => {
    hostMocks.hostAccessFor.mockReturnValue({
      runCommand: vi.fn(async () => {
        throw new Error('connection lost after 256 ms');
      }),
    });
    await expect(runImportScriptOnHost(options)).rejects.toThrow('connection lost after 256 ms');
  });
});

describe('stderrTailLines', () => {
  it('is empty when there is no stderr', () => {
    expect(stderrTailLines(undefined)).toBe('');
    expect(stderrTailLines('')).toBe('');
  });

  it('keeps only the last three non-blank lines', () => {
    expect(stderrTailLines('one\n\ntwo\r\nthree\n\nfour\n')).toBe('two three four');
  });

  it('removes ANSI color codes', () => {
    expect(stderrTailLines('\u001b[31mError: bad\u001b[0m\n')).toBe('Error: bad');
  });
});
