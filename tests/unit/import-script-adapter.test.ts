/**
 * The Script import source: a command in the project folder that prints JSON
 * tasks. Fetch maps each item, refusals cover bad JSON, a BOM, a non-zero
 * exit, a timeout, a repeated id, and a remote run that goes to the host
 * instead of this computer. The local start uses resolveScriptInvocation
 * (POSIX `-c`, cmd `/c`, PowerShell `-Command`), never `shell: true`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { ImportScriptAdapter } from '../../src/main/boards/adapters/import-script';
import { ConfigManager } from '../../src/main/config/config-manager';
import { ImportSourceStore, parseUrlForSource } from '../../src/main/boards/shared';
import { parseScriptOutput } from '../../src/main/boards/adapters/import-script/parse-output';
import type { ImportScriptRunner, ImportScriptRunResult } from '../../src/main/boards/adapters/import-script/runner';
import { RefusalError } from '../../src/shared/error-reporting/refusal';
import type { ImportFetchInput } from '../../src/shared/types';

const PROJECT_PATH = '/mock/project';
const SCRIPT = 'node scripts/list-changes.js';

function fetchInput(repository = SCRIPT): ImportFetchInput {
  return { source: 'script', repository, page: 1, perPage: 100, state: 'all' };
}

function okResult(stdout: string): ImportScriptRunResult {
  return { code: 0, stdout, timedOut: false };
}

function makeRunner(overrides: Partial<ImportScriptRunner> = {}): ImportScriptRunner {
  return {
    getShell: vi.fn(async () => '/bin/zsh'),
    isRemote: vi.fn(() => false),
    runLocal: vi.fn(async () => okResult('[]')),
    runOnHost: vi.fn(async () => okResult('[]')),
    ...overrides,
  };
}

const noneImported = () => new Set<string>();
const project = { path: PROJECT_PATH };

describe('parseScriptOutput', () => {
  it('maps a JSON array of id, title and body', () => {
    expect(parseScriptOutput('[{"id":"add-login","title":"Add login","body":"Why."}]')).toEqual([
      { id: 'add-login', title: 'Add login', body: 'Why.', labels: [], updatedAt: null },
    ]);
  });

  it('treats a missing body as empty', () => {
    expect(parseScriptOutput('[{"id":"a","title":"A"}]')).toEqual([{ id: 'a', title: 'A', body: '', labels: [], updatedAt: null }]);
  });

  it('reads optional labels, trimmed and each once, and an updatedAt as an ISO instant', () => {
    expect(parseScriptOutput('[{"id":"a","title":"A","labels":[" openspec ","ui","openspec"],"updatedAt":"2026-11-20T10:00:00+02:00"}]')).toEqual([
      { id: 'a', title: 'A', body: '', labels: ['openspec', 'ui'], updatedAt: '2026-11-20T08:00:00.000Z' },
    ]);
  });

  it.each([
    ['[{"id":"a","title":"A","labels":"openspec"}]', /labels that are not a list/],
    ['[{"id":"a","title":"A","labels":[""]}]', /labels that are not a list/],
    ['[{"id":"a","title":"A","updatedAt":"yesterday-ish"}]', /updatedAt that is not a date/],
    ['[{"title":"A"}]', /is missing an id\./],
  ])('refuses %s', (stdout, message) => {
    expect(() => parseScriptOutput(stdout)).toThrow(message);
  });

  it('strips a UTF-8 BOM', () => {
    expect(parseScriptOutput('\uFEFF[{"id":"a","title":"A","body":""}]')).toEqual([
      { id: 'a', title: 'A', body: '', labels: [], updatedAt: null },
    ]);
  });

  it('refuses non-JSON', () => {
    expect(() => parseScriptOutput('not json')).toThrow(RefusalError);
  });

  it('refuses a non-array', () => {
    expect(() => parseScriptOutput('{"id":"a","title":"A"}')).toThrow(RefusalError);
  });

  it('refuses a repeated id', () => {
    expect(() => parseScriptOutput('[{"id":"a","title":"One"},{"id":"a","title":"Two"}]')).toThrow(/twice/);
  });

  it('refuses a missing title', () => {
    expect(() => parseScriptOutput('[{"id":"a"}]')).toThrow(/title/);
  });

  it('accepts 500 items and refuses 501', () => {
    const build = (count: number): string =>
      JSON.stringify(Array.from({ length: count }, (_, index) => ({ id: `id-${String(index)}`, title: 'T' })));
    expect(parseScriptOutput(build(500))).toHaveLength(500);
    expect(() => parseScriptOutput(build(501))).toThrow(/more than 500 items/);
  });

  it.each(['[1]', '[null]', '[[]]'])('refuses %s as not an object', (stdout) => {
    expect(() => parseScriptOutput(stdout)).toThrow(/Item 1 is not an object/);
  });

  it('refuses a body that is not text and reads a null body as empty', () => {
    expect(() => parseScriptOutput('[{"id":"a","title":"A","body":5}]')).toThrow(/body that is not text/);
    expect(parseScriptOutput('[{"id":"a","title":"A","body":null}]')[0]?.body).toBe('');
  });

  it('trims an id and a title, so a padded id repeats its unpadded twin', () => {
    expect(parseScriptOutput('[{"id":"  a ","title":"  A  "}]')[0]).toMatchObject({ id: 'a', title: 'A' });
    expect(() => parseScriptOutput('[{"id":" a","title":"One"},{"id":"a","title":"Two"}]')).toThrow(/id a twice/);
  });

  // The shape of scripts/list-changes.js in docs/integrations/boards.md, written
  // the way PowerShell writes it: a BOM, indented, with CRLF line endings.
  it('reads the documented list-changes output with a BOM and CRLF', () => {
    const printed = [
      { id: 'add-login', title: 'add-login', body: '# Add login\n\nWhy.\n', labels: ['openspec'] },
      { id: 'fix-board-drag', title: 'fix-board-drag', body: '', labels: ['openspec'] },
      { id: 'script-import', title: 'script-import', body: '## Why\r\nBecause.', labels: ['openspec'] },
    ];
    const stdout = `\uFEFF${JSON.stringify(printed, null, 2).replace(/\n/g, '\r\n')}\r\n`;
    expect(parseScriptOutput(stdout)).toEqual(
      printed.map((item) => ({ ...item, updatedAt: null })),
    );
  });
});

describe('ImportScriptAdapter', () => {
  it('maps a successful local run to ExternalIssue rows', async () => {
    const runner = makeRunner({
      runLocal: vi.fn(async () => okResult('[{"id":"add-login","title":"Add login","body":"Why."}]')),
    });
    const adapter = new ImportScriptAdapter(runner);
    const result = await adapter.fetch(fetchInput(), noneImported, project);

    expect(result.hasNextPage).toBe(false);
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]).toMatchObject({
      externalId: 'add-login',
      externalSource: 'script',
      title: 'Add login',
      body: 'Why.',
      stateCategory: 'open',
      labels: [],
      alreadyImported: false,
    });
    expect(runner.runOnHost).not.toHaveBeenCalled();
  });

  it('marks items already imported', async () => {
    const runner = makeRunner({
      runLocal: vi.fn(async () => okResult('[{"id":"add-login","title":"Add login"}]')),
    });
    const adapter = new ImportScriptAdapter(runner);
    const result = await adapter.fetch(fetchInput(), () => new Set(['add-login']), project);
    expect(result.issues[0]?.alreadyImported).toBe(true);
  });

  it('returns nothing on page 2', async () => {
    const runner = makeRunner();
    const adapter = new ImportScriptAdapter(runner);
    const result = await adapter.fetch({ ...fetchInput(), page: 2 }, noneImported, project);
    expect(result).toEqual({ issues: [], totalCount: 0, hasNextPage: false });
    expect(runner.runLocal).not.toHaveBeenCalled();
  });

  it('runs a POSIX shell as -c, not shell: true', async () => {
    const runner = makeRunner({ getShell: vi.fn(async () => '/bin/zsh') });
    const adapter = new ImportScriptAdapter(runner);
    await adapter.fetch(fetchInput(), noneImported, project);
    expect(runner.runLocal).toHaveBeenCalledWith(expect.objectContaining({
      exe: '/bin/zsh',
      args: ['-c', SCRIPT],
      cwd: PROJECT_PATH,
    }));
  });

  it('runs cmd as /c', async () => {
    const runner = makeRunner({ getShell: vi.fn(async () => 'cmd.exe') });
    const adapter = new ImportScriptAdapter(runner);
    await adapter.fetch(fetchInput(), noneImported, project);
    const invocation = vi.mocked(runner.runLocal).mock.calls[0]?.[0];
    expect(invocation?.exe).toBe('cmd.exe');
    expect(invocation?.args).toContain('/c');
    expect(invocation?.args).toContain(`"${SCRIPT}"`);
    expect(invocation?.windowsVerbatimArguments).toBe(true);
  });

  it('runs PowerShell as -Command', async () => {
    const runner = makeRunner({ getShell: vi.fn(async () => 'powershell.exe') });
    const adapter = new ImportScriptAdapter(runner);
    await adapter.fetch(fetchInput(), noneImported, project);
    const invocation = vi.mocked(runner.runLocal).mock.calls[0]?.[0];
    expect(invocation?.exe).toBe('powershell.exe');
    expect(invocation?.args).toContain('-Command');
  });

  it('hands a remote project to the host, not this computer', async () => {
    const runner = makeRunner({
      isRemote: vi.fn(() => true),
      runOnHost: vi.fn(async () => okResult('[{"id":"a","title":"A"}]')),
    });
    const adapter = new ImportScriptAdapter(runner);
    const result = await adapter.fetch(fetchInput(), noneImported, project);
    expect(result.issues[0]?.externalId).toBe('a');
    expect(runner.runOnHost).toHaveBeenCalledWith(expect.objectContaining({
      projectPath: PROJECT_PATH,
      script: SCRIPT,
    }));
    expect(runner.runLocal).not.toHaveBeenCalled();
  });

  it('refuses a non-zero exit', async () => {
    const runner = makeRunner({
      runLocal: vi.fn(async () => ({ code: 7, stdout: '', timedOut: false })),
    });
    const adapter = new ImportScriptAdapter(runner);
    await expect(adapter.fetch(fetchInput(), noneImported, project)).rejects.toThrow(/code 7/);
  });

  // Red trigger: drop the stderr tail and the error says only the exit code.
  it('says why a script failed with the last lines it wrote to stderr', async () => {
    const runner = makeRunner({
      runLocal: vi.fn(async () => ({
        code: 1,
        stdout: '',
        timedOut: false,
        stderr: 'warming up\n\u001b[31mError: Cannot find module \'yaml\'\u001b[0m\n    at load (list.js:3)\n  node list.js failed\n',
      })),
    });
    const adapter = new ImportScriptAdapter(runner);
    await expect(adapter.fetch(fetchInput(), noneImported, project)).rejects.toThrow(
      'Script exited with code 1. Error: Cannot find module \'yaml\' at load (list.js:3) node list.js failed',
    );
  });

  it('passes an item\'s labels on, and shows its own date or none, never the fetch time', async () => {
    const runner = makeRunner({
      runLocal: vi.fn(async () => okResult('[{"id":"a","title":"A","labels":["openspec"],"updatedAt":"2026-11-20T08:00:00Z"},{"id":"b","title":"B"}]')),
    });
    const adapter = new ImportScriptAdapter(runner);
    const result = await adapter.fetch(fetchInput(), noneImported, project);
    expect(result.issues[0]).toMatchObject({ labels: ['openspec'], createdAt: '2026-11-20T08:00:00.000Z', updatedAt: '2026-11-20T08:00:00.000Z' });
    expect(result.issues[1]?.createdAt).toBe('');
  });

  it('refuses a timeout', async () => {
    const runner = makeRunner({
      runLocal: vi.fn(async () => ({ code: null, stdout: '', timedOut: true })),
    });
    const adapter = new ImportScriptAdapter(runner);
    await expect(adapter.fetch(fetchInput(), noneImported, project)).rejects.toThrow(/15 s/);
  });

  it('refuses bad JSON from a successful run', async () => {
    const runner = makeRunner({
      runLocal: vi.fn(async () => okResult('oops')),
    });
    const adapter = new ImportScriptAdapter(runner);
    await expect(adapter.fetch(fetchInput(), noneImported, project)).rejects.toThrow(/JSON array/);
  });

  it('does not implement prepareSource, so add saves through ImportSourceStore alone', () => {
    const adapter = new ImportScriptAdapter(makeRunner());
    expect(adapter.prepareSource).toBeUndefined();
  });

  it('fetch refuses a blank script and does not run it', async () => {
    const runner = makeRunner();
    const adapter = new ImportScriptAdapter(runner);
    await expect(adapter.fetch(fetchInput('  '), noneImported, project)).rejects.toThrow(/No script/);
    expect(runner.runLocal).not.toHaveBeenCalled();
  });

  it('serves the prune after a fetch from the same run', async () => {
    const runner = makeRunner({ runLocal: vi.fn(async () => okResult('[{"id":"a","title":"A"}]')) });
    const adapter = new ImportScriptAdapter(runner);
    await adapter.fetch(fetchInput(), noneImported, project);
    const ids = await adapter.listExternalIds({ source: 'script', repository: SCRIPT }, project);
    expect(ids).toEqual(['a']);
    expect(runner.runLocal).toHaveBeenCalledTimes(1);
  });

  it('runs the script again on every fetch, so a refresh shows new output', async () => {
    const runner = makeRunner({
      runLocal: vi.fn()
        .mockResolvedValueOnce(okResult('[{"id":"a","title":"A"}]'))
        .mockResolvedValueOnce(okResult('[{"id":"a","title":"A"},{"id":"b","title":"B"}]')),
    });
    const adapter = new ImportScriptAdapter(runner);
    const first = await adapter.fetch(fetchInput(), noneImported, project);
    const second = await adapter.fetch(fetchInput(), noneImported, project);
    expect(first.issues).toHaveLength(1);
    expect(second.issues).toHaveLength(2);
    expect(runner.runLocal).toHaveBeenCalledTimes(2);
  });

  it('drops a rejected run, so the next call runs the script again', async () => {
    const runner = makeRunner({
      runLocal: vi.fn()
        .mockResolvedValueOnce({ code: 3, stdout: '', timedOut: false })
        .mockResolvedValueOnce(okResult('[{"id":"a","title":"A"}]')),
    });
    const adapter = new ImportScriptAdapter(runner);
    await expect(adapter.fetch(fetchInput(), noneImported, project)).rejects.toThrow(/code 3/);
    const ids = await adapter.listExternalIds({ source: 'script', repository: SCRIPT }, project);
    expect(ids).toEqual(['a']);
    expect(runner.runLocal).toHaveBeenCalledTimes(2);
  });

  it('reports a shell that could not start as a plain Error, not a refusal', async () => {
    const runner = makeRunner({
      runLocal: vi.fn(async () => ({ code: null, stdout: '', timedOut: false, startFailed: true, error: 'spawn ENOENT' })),
    });
    const adapter = new ImportScriptAdapter(runner);
    const failure = await adapter.fetch(fetchInput(), noneImported, project).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(RefusalError);
    expect((failure as Error).message).toBe('The script could not start: spawn ENOENT');
  });

  it('says exactly how long a timed-out script was given', async () => {
    const runner = makeRunner({ runLocal: vi.fn(async () => ({ code: null, stdout: '', timedOut: true })) });
    const adapter = new ImportScriptAdapter(runner);
    await expect(adapter.fetch(fetchInput(), noneImported, project)).rejects.toThrow(
      new RefusalError('The script did not finish within 15 s.'),
    );
  });

  it('labels a multi-line script with its first non-blank line', () => {
    const script = '\n  \n  node scripts/list-changes.js  \nsecond line\n';
    const { repository } = parseUrlForSource('script', script);
    const projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'import-script-label-'));
    try {
      const saved = new ImportSourceStore(projectPath, new ConfigManager()).add('script', script);
      expect(saved.label).toBe('node scripts/list-changes.js');
      expect(saved.repository).toBe(repository);
    } finally {
      fs.rmSync(projectPath, { recursive: true, force: true });
    }
  });
});
