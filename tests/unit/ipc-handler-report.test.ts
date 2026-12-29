/**
 * The IPC wrap (`ipc-handler-report.ts`) is the one place a defect from any of the
 * ~329 `ipcMain.handle` handlers reaches Sentry. These pin that it reports a defect
 * once with no user text, skips a refusal and a marked error, always rethrows, and
 * stays installed in production ahead of the diagnostics recorder.
 */
import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const reportHandledError = vi.fn();
vi.mock('../../src/main/analytics/error-reporting', () => ({ reportHandledError }));

const {
  installIpcHandlerReporting,
  onReported,
  resetIpcHandlerReportingForTests,
  rejectionToRethrow,
  runReportedListener,
  IPC_HANDLER_KEY_CAP,
} = await import('../../src/main/analytics/ipc-handler-report');
const { markReported, sendHandledFailure } = await import('../../src/main/analytics/handled-report');
const { REPORTED_FAILURE_MARKER } = await import('../../src/shared/error-reporting/reported-failure-marker');
const { RefusalError } = await import('../../src/shared/error-reporting/refusal');
const { IPC_REJECTION_DUPLICATE_PATTERN } = await import('../../src/shared/error-reporting/ipc-rejection');
const { GitCommandError } = await import('../../src/main/git/git-command-error');
const { assertSafeDestination, InvalidSshDestinationError } = await import('../../src/main/remote/ssh-client');

type Listener = (event: unknown, ...args: unknown[]) => unknown;

function fakeIpcMain(): { handle: (channel: string, listener: Listener) => void; registered: Map<string, Listener> } {
  const registered = new Map<string, Listener>();
  return { handle: (channel, listener) => { registered.set(channel, listener); }, registered };
}

describe('installIpcHandlerReporting', () => {
  beforeEach(() => {
    reportHandledError.mockReset();
    resetIpcHandlerReportingForTests();
  });

  it('reports a defect once, tagged with its channel, and rethrows it unchanged', async () => {
    const target = fakeIpcMain();
    installIpcHandlerReporting(target as never);
    const defect = new TypeError("Cannot read properties of undefined (reading 'title') in task Fix Acme billing");
    target.handle('task:move', () => { throw defect; });

    await expect(target.registered.get('task:move')?.({}, 'arg')).rejects.toBe(defect);
    await expect(target.registered.get('task:move')?.({}, 'arg')).rejects.toBe(defect);

    expect(reportHandledError).toHaveBeenCalledTimes(1);
    const [sent, tags] = reportHandledError.mock.calls[0] as [Error, Record<string, string>];
    expect(sent.message).toBe('Handled ipc_handler failure: TypeError');
    expect(tags).toMatchObject({ source: 'ipc_handler', channel: 'task:move', error_name: 'TypeError' });
  });

  it('reports a plain Error from a handler, which is read as a defect now that refusals are typed', async () => {
    const target = fakeIpcMain();
    installIpcHandlerReporting(target as never);
    target.handle('session:resume', async () => { throw new Error('Session resume failed - session not in manager'); });
    await expect(target.registered.get('session:resume')?.({})).rejects.toThrow('session not in manager');
    expect(reportHandledError).toHaveBeenCalledTimes(1);
  });

  // Sentry DESKTOP-4A: `git:diffFiles` failed, and the event said only `Error`.
  // Every git failure throws from one line, so only the cause tells two apart.
  it('names what git refused on, once per cause, and sends nothing git wrote', async () => {
    const target = fakeIpcMain();
    installIpcHandlerReporting(target as never);
    const refusal = (stderr: string): Error => new GitCommandError({ stdout: '', stderr, exitCode: 128 });
    const unbornHead = "fatal: ambiguous argument 'fix-acme-billing': unknown revision or path not in the working tree.\n";
    const failures = [refusal(unbornHead), refusal(unbornHead), refusal('fatal: bad object deadbeefdeadbeefdeadbeefdeadbeefdeadbeef\n')];
    target.handle('git:diffFiles', () => { throw failures.shift(); });

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(target.registered.get('git:diffFiles')?.({})).rejects.toBeInstanceOf(GitCommandError);
    }

    expect(reportHandledError).toHaveBeenCalledTimes(2);
    const calls = reportHandledError.mock.calls as Array<[Error, Record<string, string>]>;
    expect(calls[0][0].message).toBe('Handled ipc_handler failure: GitCommandError');
    expect(calls[0][1]).toMatchObject({ source: 'ipc_handler', channel: 'git:diffFiles', error_name: 'GitCommandError', git_cause: 'unknown_revision' });
    // git_stderr is one of our own fixed words for the kind of line, never the line.
    expect(calls[1][1]).toMatchObject({ git_cause: 'missing_object', git_stderr: 'fatal_line' });
    expect(JSON.stringify(calls.map(([sent, tags]) => [sent.message, sent.stack, tags]))).not.toMatch(/acme|deadbeef|fatal:|ambiguous argument|bad object/);
  });

  it('skips a refusal, an abort, the network and an error another reporter sent', async () => {
    const target = fakeIpcMain();
    installIpcHandlerReporting(target as never);
    const marked = new RangeError('already sent');
    markReported(marked);
    const offline = Object.assign(new Error('getaddrinfo ENOTFOUND api.example.com'), { code: 'ENOTFOUND' });
    const throws: unknown[] = [new RefusalError('No project is currently open'), new DOMException('aborted', 'AbortError'), offline, marked];
    throws.forEach((error, index) => target.handle(`channel:${index}`, () => { throw error; }));

    for (let index = 0; index < throws.length; index += 1) {
      await expect(target.registered.get(`channel:${index}`)?.({})).rejects.toBe(throws[index]);
    }
    expect(reportHandledError).not.toHaveBeenCalled();
  });

  // Sentry DESKTOP-7H: a pasted `ssh user@host` in the Add host field was refused
  // with a plain Error, so the wrap sent the user's typo as a defect at `error`.
  it('skips a refused SSH host address and rethrows the sentence the SSH tab shows', async () => {
    const target = fakeIpcMain();
    installIpcHandlerReporting(target as never);
    reportHandledError.mockReturnValue(true);
    target.handle('ssh:probeHostKey', () => { assertSafeDestination('ssh dev@example.com'); });

    const rejection = await target.registered.get('ssh:probeHostKey')?.({}).catch((error: unknown) => error);

    expect(rejection).toBeInstanceOf(InvalidSshDestinationError);
    expect((rejection as Error).name).toBe('InvalidSshDestinationError');
    expect((rejection as Error).message).toBe('The host address is not valid. Use a name from your SSH config, user@host, or an ssh:// address.');
    expect(reportHandledError).not.toHaveBeenCalled();
  });

  it('reports past the default 25 keys and stops at IPC_HANDLER_KEY_CAP', async () => {
    const target = fakeIpcMain();
    installIpcHandlerReporting(target as never);
    const total = IPC_HANDLER_KEY_CAP + 5;
    for (let index = 0; index < total; index += 1) {
      target.handle(`channel:${index}`, () => { throw new TypeError('defect'); });
      await expect(target.registered.get(`channel:${index}`)?.({})).rejects.toBeInstanceOf(TypeError);
    }
    expect(IPC_HANDLER_KEY_CAP).toBeGreaterThan(25);
    expect(reportHandledError).toHaveBeenCalledTimes(IPC_HANDLER_KEY_CAP);
  });

  it('passes a result through untouched', async () => {
    const target = fakeIpcMain();
    installIpcHandlerReporting(target as never);
    target.handle('config:get', (_event, key) => ({ key }));
    await expect(target.registered.get('config:get')?.({}, 'theme')).resolves.toEqual({ key: 'theme' });
  });

  // A throw on entry and a handler that waited seven seconds on something read
  // the same by name. `ran_for` tells them apart on the first event.
  it('says how long the handler ran before it failed, and spends no second key on a slower repeat', async () => {
    const target = fakeIpcMain();
    installIpcHandlerReporting(target as never);
    target.handle('git:diffFiles', () => { throw new TypeError('defect'); });
    const clock = vi.spyOn(Date, 'now');
    try {
      clock.mockReturnValueOnce(1_000).mockReturnValueOnce(8_000);
      await expect(target.registered.get('git:diffFiles')?.({})).rejects.toBeInstanceOf(TypeError);
      clock.mockReturnValueOnce(10_000).mockReturnValueOnce(10_010);
      await expect(target.registered.get('git:diffFiles')?.({})).rejects.toBeInstanceOf(TypeError);
    } finally {
      clock.mockRestore();
    }
    expect(reportHandledError).toHaveBeenCalledTimes(1);
    const [, tags] = reportHandledError.mock.calls[0] as [Error, Record<string, string>];
    expect(tags).toMatchObject({ channel: 'git:diffFiles', ran_for: '5-30s' });
  });

  // #1188: the renderer's failure toast says the issue was reported only when
  // the rejection carries the marker, and the marker means Sentry took it.
  it('marks a rejection whose report Sentry took, its latched repeat too, and nothing else', async () => {
    const target = fakeIpcMain();
    installIpcHandlerReporting(target as never);
    reportHandledError.mockReturnValue(true);
    const throwSite = (): Error => new TypeError('handler defect');
    target.handle('session:resume', () => { throw throwSite(); });

    const first = await target.registered.get('session:resume')?.({}).catch((error: unknown) => error);
    const repeat = await target.registered.get('session:resume')?.({}).catch((error: unknown) => error);
    expect((first as Error).message).toBe(`handler defect${REPORTED_FAILURE_MARKER}`);
    expect((repeat as Error).message).toBe(`handler defect${REPORTED_FAILURE_MARKER}`);
    expect(reportHandledError).toHaveBeenCalledTimes(1);
  });

  it('leaves the rejection unmarked when reporting is off, for a refusal, and for a thrown string', async () => {
    const target = fakeIpcMain();
    installIpcHandlerReporting(target as never);
    reportHandledError.mockReturnValue(false);
    target.handle('task:move', () => { throw new TypeError('reporting off'); });
    const unsent = await target.registered.get('task:move')?.({}).catch((error: unknown) => error);
    expect((unsent as Error).message).toBe('reporting off');

    reportHandledError.mockReturnValue(true);
    target.handle('session:resumeDone', () => { throw new RefusalError('The task is in Done.'); });
    const refused = await target.registered.get('session:resumeDone')?.({}).catch((error: unknown) => error);
    expect((refused as Error).message).toBe('The task is in Done.');

    target.handle('legacy:string', () => { throw 'plain text'; });
    await expect(target.registered.get('legacy:string')?.({})).rejects.toBe('plain text');
  });

  it('marks an error an inner reporter sent, as a copy that leaves the original as it was', async () => {
    const target = fakeIpcMain();
    installIpcHandlerReporting(target as never);
    reportHandledError.mockReturnValue(true);
    const inner = new TypeError('sent by the workflow reporter');
    sendHandledFailure('workflow', inner);
    reportHandledError.mockClear();
    target.handle('workflows:start', () => { throw inner; });
    const rejection = await target.registered.get('workflows:start')?.({}).catch((error: unknown) => error);
    expect(rejection).not.toBe(inner);
    expect(String(rejection)).toBe(`TypeError: sent by the workflow reporter${REPORTED_FAILURE_MARKER}`);
    expect(inner.message).toBe('sent by the workflow reporter');
    expect(reportHandledError).not.toHaveBeenCalled();
  });
});

/**
 * A fire-and-forget listener has no caller to reject to. Registered bare, its
 * throw was an uncaught exception: it reached Sentry with the error's own text
 * and nothing naming the channel. `onReported` reports it like a handler's.
 */
describe('onReported', () => {
  type OnListener = (event: { returnValue?: unknown }, ...listenerArguments: unknown[]) => unknown;

  function fakeIpcMainOn(): { on: (channel: string, listener: OnListener) => void; registered: Map<string, OnListener> } {
    const registered = new Map<string, OnListener>();
    return { on: (channel, listener) => { registered.set(channel, listener); }, registered };
  }

  beforeEach(() => {
    reportHandledError.mockReset();
    resetIpcHandlerReportingForTests();
  });

  it('reports a throw with its channel and no user text, and lets nothing escape the listener', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const target = fakeIpcMainOn();
      onReported(target as never, 'window:minimize', () => {
        throw new TypeError("Cannot read properties of undefined (reading 'Fix Acme billing')");
      });
      expect(() => target.registered.get('window:minimize')?.({})).not.toThrow();
      await runReportedListener('window:close', () => { throw new RangeError('second listener'); }, {} as never, []);

      expect(reportHandledError).toHaveBeenCalledTimes(2);
      const [sent, tags] = reportHandledError.mock.calls[0] as [Error, Record<string, string>];
      expect(sent.message).toBe('Handled ipc_handler failure: TypeError');
      expect(tags).toMatchObject({ source: 'ipc_handler', channel: 'window:minimize', kind: 'listener', error_name: 'TypeError' });
      expect(JSON.stringify([sent.message, sent.stack, tags])).not.toContain('Acme');
      expect(errorLog).toHaveBeenCalledTimes(2);
    } finally {
      errorLog.mockRestore();
    }
  });

  it('reports an async listener that rejects', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await expect(
        runReportedListener('transcription:audioChunk', async () => { throw new TypeError('ingest failed'); }, {} as never, []),
      ).resolves.toBeUndefined();
      const [, tags] = reportHandledError.mock.calls[0] as [Error, Record<string, string>];
      expect(tags).toMatchObject({ channel: 'transcription:audioChunk', kind: 'listener' });
    } finally {
      errorLog.mockRestore();
    }
  });

  it('skips a refusal and an abort, as a handler does', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await runReportedListener('notification:show', () => { throw new RefusalError('Notifications are off.'); }, {} as never, []);
      await runReportedListener('git:diffSubscribe', () => { throw new DOMException('aborted', 'AbortError'); }, {} as never, []);
      expect(reportHandledError).not.toHaveBeenCalled();
    } finally {
      errorLog.mockRestore();
    }
  });

  // `config:setSync` answers a `sendSync` through `event.returnValue`. A wrapper
  // that deferred the listener would leave the renderer's call with no answer.
  it('runs the listener in the same tick, with its arguments, so a sendSync answer still lands', () => {
    const target = fakeIpcMainOn();
    onReported(target as never, 'config:setSync', (event, value) => { event.returnValue = { saved: value }; });
    const event: { returnValue?: unknown } = {};
    target.registered.get('config:setSync')?.(event, 'dark');
    expect(event.returnValue).toEqual({ saved: 'dark' });
  });
});

describe('rejectionToRethrow', () => {
  beforeEach(() => {
    reportHandledError.mockReset();
    resetIpcHandlerReportingForTests();
  });

  it('returns the same object for an error that was not sent, one already marked, and a non-Error', () => {
    const unsent = new TypeError('never sent');
    expect(rejectionToRethrow(unsent)).toBe(unsent);

    reportHandledError.mockReturnValue(true);
    const alreadyMarked = new TypeError(`sent and marked${REPORTED_FAILURE_MARKER}`);
    sendHandledFailure('workflow', alreadyMarked);
    expect(rejectionToRethrow(alreadyMarked)).toBe(alreadyMarked);

    const plainObject = { message: 'not an error' };
    expect(rejectionToRethrow(plainObject)).toBe(plainObject);
    expect(rejectionToRethrow('text')).toBe('text');
  });

  it('returns a marked copy of a sent error that keeps its name and stack', () => {
    reportHandledError.mockReturnValue(true);
    const sent = new RangeError('sent once');
    sendHandledFailure('workflow', sent);

    const copy = rejectionToRethrow(sent) as Error;

    expect(copy).not.toBe(sent);
    expect(copy.message).toBe(`sent once${REPORTED_FAILURE_MARKER}`);
    expect(copy.name).toBe(sent.name);
    expect(copy.stack).toBe(sent.stack);
    expect(sent.message).toBe('sent once');
  });
});

describe('the production install', () => {
  const indexSource = fs.readFileSync(path.join(__dirname, '../../src/main/index.ts'), 'utf8');

  it('is installed on ipcMain, outside any dev gate, before the recorder and every registration', () => {
    const install = indexSource.indexOf('installIpcHandlerReporting(ipcMain);');
    expect(install).toBeGreaterThan(-1);
    expect(install).toBeLessThan(indexSource.indexOf('installDiagnostics({'));
    expect(install).toBeLessThan(indexSource.indexOf('registerAllIpc('));
    // Top level, not inside an `if (__KANGENTIC_DEV__)` block.
    const lineStart = indexSource.lastIndexOf('\n', install) + 1;
    expect(indexSource.slice(lineStart, install)).toBe('');
  });

  it('wraps every handler: none registers at import time, ahead of the patch, and none uses handleOnce', () => {
    const offenders: string[] = [];
    const walk = (directory: string): void => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) { walk(full); continue; }
        if (!/\.tsx?$/.test(entry.name)) continue;
        const text = fs.readFileSync(full, 'utf8');
        if (/\bipcMain\.handleOnce\(/.test(text)) offenders.push(`${full}: handleOnce, which the patch does not wrap`);
        // A column-0 registration runs when the module is imported, which is before
        // index.ts's body installs the patch, except in index.ts itself after it.
        if (!full.endsWith(path.join('src', 'main', 'index.ts')) && /^ipcMain\.handle\(/m.test(text)) {
          offenders.push(`${full}: registers at import time`);
        }
      }
    };
    walk(path.join(__dirname, '../../src/main'));
    expect(offenders).toEqual([]);
    const firstTopLevelHandle = indexSource.search(/^ipcMain\.handle\(/m);
    expect(firstTopLevelHandle).toBeGreaterThan(indexSource.indexOf('installIpcHandlerReporting(ipcMain);'));
  });

  // `handle` is patched once, so a new handler is wrapped by registering. `on`
  // is not patched (a wrapper would break `removeListener`), so a listener is
  // only covered when it registers through `onReported`. A bare `ipcMain.on`
  // that throws is an uncaught exception: it reaches Sentry with the error's
  // own text and nothing that names the channel.
  it('registers every fire-and-forget listener through onReported, never a bare ipcMain.on', () => {
    const bare: string[] = [];
    let reportedListeners = 0;
    const walk = (directory: string): void => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) { walk(full); continue; }
        if (!/\.tsx?$/.test(entry.name)) continue;
        const text = fs.readFileSync(full, 'utf8');
        reportedListeners += [...text.matchAll(/^\s*onReported\(ipcMain,/gm)].length;
        // The helper's own module registers on the target it is handed, and names `ipcMain.on` in prose.
        if (full.endsWith(path.join('analytics', 'ipc-handler-report.ts'))) continue;
        // At the start of a statement, so a comment that mentions it does not count.
        for (const match of text.matchAll(/^\s*ipcMain\.on\(/gm)) {
          const line = text.slice(0, match.index).split('\n').length;
          bare.push(`${path.relative(path.join(__dirname, '../..'), full).replace(/\\/g, '/')}:${line}`);
        }
      }
    };
    walk(path.join(__dirname, '../../src/main'));
    expect(bare, 'Register it with onReported(ipcMain, channel, listener) from analytics/ipc-handler-report.ts.').toEqual([]);
    // Not vacuous: the listeners this guards exist and register through the helper.
    expect(reportedListeners).toBeGreaterThan(10);
  });
});

describe('the renderer duplicate filter', () => {
  it.each([
    "Error invoking remote method 'task:move': TypeError: x is not a function",
    "Error invoking remote method 'project:open': RefusalError: No project is currently open",
    "Error invoking remote method 'session:resume': Error: Session resume failed",
  ])('drops a rejection main already saw: %s', (message) => {
    expect(IPC_REJECTION_DUPLICATE_PATTERN.test(message)).toBe(true);
  });

  it.each([
    "Error invoking remote method 'new:channel': Error: No handler registered for 'new:channel'",
    "Error invoking remote method 'board:get': Error: An object could not be cloned.",
    'TypeError: x is not a function',
  ])('keeps what never reached a handler, or is not an IPC rejection: %s', (message) => {
    expect(IPC_REJECTION_DUPLICATE_PATTERN.test(message)).toBe(false);
  });
});
