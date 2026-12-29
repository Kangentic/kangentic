/**
 * The shared parts of every handled-error report (`handled-report.ts`): the copy
 * that carries no user content, the dedupe mark, the predicate that keeps refusals,
 * aborts and the network out of Sentry, and the latched chokepoint reporter. A
 * regression here either ships a task title in an event or floods the project.
 */
import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const reportHandledError = vi.fn();
vi.mock('../../src/main/analytics/error-reporting', () => ({ reportHandledError }));

const {
  createChokepointReporter,
  isExpectedFailure,
  isNetworkFailure,
  isReported,
  markReported,
  pathFreeCopy,
  ranForBucket,
  sendHandledFailure,
  wasSentToErrorReporting,
  EXPECTED_FAILURE_NAMES,
  NETWORK_ERRNOS,
} = await import('../../src/main/analytics/handled-report');
const { setShuttingDown } = await import('../../src/main/shutdown-state');
const { RefusalError } = await import('../../src/shared/error-reporting/refusal');
const { PasteSubmitError } = await import('../../src/main/pty/paste-engine');
const { isRuntimeDefect } = await import('../../src/shared/error-reporting/handled-error-copy');

function errnoError(code: string, message = `${code}: failed, open 'C:\\Users\\dev\\project\\file'`): NodeJS.ErrnoException {
  const error = new Error(message) as NodeJS.ErrnoException;
  error.code = code;
  error.syscall = 'open';
  return error;
}

describe('pathFreeCopy', () => {
  it('keeps the name and frames and drops a multi-line message', () => {
    const original = new TypeError("Cannot read properties of undefined\nat C:\\Users\\dev\\fix-the-login-redirect-1a2b");
    const copy = pathFreeCopy('ipc', original);
    expect(copy.name).toBe('TypeError');
    expect(copy.message).toBe('Handled ipc failure: TypeError');
    expect(copy.stack?.startsWith('TypeError: Handled ipc failure: TypeError\n')).toBe(true);
    expect(copy.stack).not.toContain('fix-the-login-redirect');
    const originalFrames = original.stack?.slice(original.stack.search(/\n\s+at /)) ?? '';
    expect(originalFrames.length).toBeGreaterThan(0);
    expect(copy.stack?.endsWith(originalFrames)).toBe(true);
  });

  it('names a thrown non-Error NonError', () => {
    expect(pathFreeCopy('mcp_tool', 'a string with a title').message).toBe('Handled mcp_tool failure: NonError');
  });
});

describe('isExpectedFailure', () => {
  it('skips every class thrown by design, matched by the name each class sets', async () => {
    const constructed: Error[] = [
      new (await import('../../src/main/workflows/workflow-requests')).WorkflowRequestError('Remove x from y first.'),
      new (await import('../../src/main/automations/shared/automation-errors')).AutomationTimeoutError('slow'),
      new (await import('../../src/main/pr/shared/pr-errors')).PRResolverTransientError('503'),
      new (await import('../../src/main/utility-process/off-main-pty')).HostUnavailableError(),
      new (await import('../../src/main/pty/host/pty-host-request-errors')).PtyHostExitedError(),
      new (await import('../../src/main/pty/spawn/agent-start-refused')).AgentCommandTooLongError(),
      new (await import('../../src/main/retrieval/retrieval-client')).RetrievalUnavailableError('down'),
      new (await import('../../src/main/transcription/engines/transcription-engine')).ModelLoadError('model', new Error('x')),
      new (await import('../../src/main/boards/adapters/trello/client')).TrelloError('invalid token', 401),
      new (await import('../../src/main/boards/adapters/jira/oauth-tokens')).JiraRefreshUnavailableError(502),
      new (await import('../../src/main/mobile-bridge/transport/relay-client')).RelayDialError({ kind: 'closed', errorFirst: true, closeCode: 1006, stack: 'node' }),
      // A drop is a state: a request whose wait ran out behind a dropped SSH link
      // must never read as a defect on any remote path that reports.
      new (await import('../../src/main/remote/link/host-request-unanswered-error')).HostRequestUnansweredError('the host did not answer watchFiles within 15 s'),
      // A model file the host did not serve in time is the network or the host, never a defect.
      new (await import('../../src/main/transcription/models/download-model')).ModelDownloadUnavailableError('Timed out downloading https://models.example.test/model.onnx'),
      // A page busy in its own code is the page, not a defect of the Browser pane driver.
      new (await import('../../src/main/browser/cdp/page-read')).PageNotAnsweringError(),
    ];
    for (const error of constructed) {
      expect(EXPECTED_FAILURE_NAMES.has(error.name), error.name).toBe(true);
      expect(isExpectedFailure(error), error.name).toBe(true);
    }
  });

  it('names every expected class in source: each name is set by a class under src/ (AbortError is Node\'s, exempt)', () => {
    const sources: string[] = [];
    const walk = (directory: string): void => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) { walk(full); continue; }
        if (/\.tsx?$/.test(entry.name)) sources.push(fs.readFileSync(full, 'utf8'));
      }
    };
    walk(path.join(__dirname, '../../src'));
    const missing = [...EXPECTED_FAILURE_NAMES]
      // Node's own `AbortError` (fs, fetch) is not declared in this repo.
      .filter((name) => name !== 'AbortError')
      .filter((name) => {
        const declaration = new RegExp(`\\bname\\s*(?::\\s*[\\w'"]+\\s*)?=\\s*['"]${name}['"]`);
        return !sources.some((text) => declaration.test(text));
      });
    expect(missing).toEqual([]);
  });

  it.each([...NETWORK_ERRNOS])('skips the network errno %s', (code) => {
    expect(isExpectedFailure(errnoError(code))).toBe(true);
  });

  // Literal list, so dropping an entry from NETWORK_ERRNOS fails rather than shrinking the table above.
  it.each(['EADDRNOTAVAIL', 'ENETRESET', 'ESHUTDOWN', 'EPROTO'])('keeps %s in NETWORK_ERRNOS', (code) => {
    expect(NETWORK_ERRNOS.has(code)).toBe(true);
  });

  it('skips a bare fetch failure with no cause and a destroyed stream', () => {
    expect(isExpectedFailure(new TypeError('fetch failed'))).toBe(true);
    expect(isExpectedFailure(errnoError('ERR_STREAM_DESTROYED'))).toBe(true);
  });

  // Electron's `net.fetch` rejects with a plain Error whose whole message is the Chromium
  // code, with no `code` and no `cause` (measured on Electron 45.7.0, Sentry DESKTOP-26).
  it.each([
    'ERR_NAME_NOT_RESOLVED', 'ERR_INTERNET_DISCONNECTED', 'ERR_CONNECTION_REFUSED', 'ERR_CONNECTION_TIMED_OUT',
    'ERR_NETWORK_CHANGED', 'ERR_PROXY_CONNECTION_FAILED', 'ERR_CERT_AUTHORITY_INVALID',
  ])('skips the net.fetch network failure net::%s', (code) => {
    expect(isExpectedFailure(new Error(`net::${code}`))).toBe(true);
    expect(isExpectedFailure(new Error('wrapped', { cause: new Error(`net::${code}`) }))).toBe(true);
  });

  it.each([
    'net::ERR_UNSAFE_PORT', 'net::ERR_INVALID_URL', 'net::ERR_UNKNOWN_URL_SCHEME', 'net::ERR_BLOCKED_BY_CLIENT',
    'net::ERR_FILE_NOT_FOUND', 'net::ERR_FAILED', 'net::ERR_SOMETHING_NEW',
    'could not load: net::ERR_NAME_NOT_RESOLVED',
  ])('still reports %s, which is no network failure of net.fetch', (message) => {
    expect(isExpectedFailure(new Error(message))).toBe(false);
  });

  // The Chromium code counts only as the whole story of a plain Error: a code or another class means another failure.
  it('does not take a listed net:: message for a network failure on an error with a non-network code or another class', () => {
    const message = 'net::ERR_NAME_NOT_RESOLVED';
    expect(isNetworkFailure(new Error(message))).toBe(true);
    expect(isNetworkFailure(errnoError('EACCES', message))).toBe(false);
    expect(isNetworkFailure(new TypeError(message))).toBe(false);
  });

  it('skips a refusal, an abort and the network', () => {
    expect(isExpectedFailure(new RefusalError('No project is currently open'))).toBe(true);
    expect(isExpectedFailure(new DOMException('aborted', 'AbortError'))).toBe(true);
    expect(isExpectedFailure(errnoError('ECONNRESET'))).toBe(true);
    expect(isExpectedFailure(errnoError('ERR_STREAM_PREMATURE_CLOSE'))).toBe(true);
    expect(isExpectedFailure(new TypeError('fetch failed', { cause: errnoError('ENOTFOUND') }))).toBe(true);
  });

  it('judges a wrapper by what it wraps, as wrapWorktreeSetupError wraps a dirty tree', async () => {
    const { GitUserStateError } = await import('../../src/main/git/worktree-errors');
    const { wrapWorktreeSetupError } = await import('../../src/main/ipc/helpers/worktree-setup-error');
    const wrapped = wrapWorktreeSetupError(new GitUserStateError("Cannot switch to branch 'x': you have uncommitted changes."));
    expect(wrapped).not.toBeInstanceOf(GitUserStateError);
    expect(isExpectedFailure(wrapped)).toBe(true);
    expect(isExpectedFailure(wrapWorktreeSetupError(new TypeError('defect')))).toBe(false);
  });

  // Sentry DESKTOP-67: git refuses every command in a folder another user owns
  // (a project inside a WSL distro, from Git for Windows) until the user lists it
  // in safe.directory. The user's environment, shown on screen, never a defect.
  it('skips git refusing a folder another user owns, bare and wrapped one level, and keeps other git failures', async () => {
    const { GitCommandError } = await import('../../src/main/git/git-command-error');
    const gitFailure = (stderr: string) => new GitCommandError({ stdout: '', stderr, exitCode: 128 });
    const refusal = gitFailure([
      "fatal: detected dubious ownership in repository at '//wsl.localhost/Ubuntu/home/dev/project'",
      "'//wsl.localhost/Ubuntu/home/dev/project' is owned by:",
      "\t'S-1-5-21-1-2-3-1000'",
      'but the current user is:',
      "\t'S-1-5-21-4-5-6-1001'",
      'To add an exception for this directory, call:',
      '',
      "\tgit config --global --add safe.directory '%(prefix)///wsl.localhost/Ubuntu/home/dev/project'",
      '',
    ].join('\n'));
    expect(refusal.gitCause).toBe('dubious_ownership');
    expect(isExpectedFailure(refusal)).toBe(true);
    expect(isExpectedFailure(new Error('Worktree setup failed', { cause: refusal }))).toBe(true);

    const refLock = gitFailure("fatal: cannot lock ref 'refs/heads/main': Unable to create '/repo/.git/refs/heads/main.lock': File exists.\n");
    expect(refLock.gitCause).toBe('ref_lock');
    expect(isExpectedFailure(refLock)).toBe(false);
  });

  // Sentry DESKTOP-67, 8Y, 8Q, 91, 92: a Mac's git exits 69 and runs nothing until the license is accepted.
  it('skips git waiting for the Xcode license, bare and wrapped one level, and keeps any other exit 69', async () => {
    const { GitCommandError } = await import('../../src/main/git/git-command-error');
    const gitFailure = (stderr: string) => new GitCommandError({ stdout: '', stderr, exitCode: 69 });
    const refusal = gitFailure("You have not agreed to the Xcode license agreements. Please run 'sudo xcodebuild -license'.\n");
    expect(isExpectedFailure(refusal)).toBe(true);
    expect(isExpectedFailure(new Error('Worktree setup failed', { cause: refusal }))).toBe(true);
    expect(isExpectedFailure(gitFailure('xcode-select: something else\n'))).toBe(false);
  });

  // Sentry DESKTOP-3D: a user's Post-Worktree Script that exited non-zero by itself is shown on the
  // card and is no defect. A branch switch rejects with it through the IPC wrap, so it must not be sent.
  it.each<[string, Record<string, unknown>, boolean]>([
    ['exit code 1', { exitCode: 1 }, true],
    ['exit code 137', { exitCode: 137 }, true],
    ['exit code 255', { exitCode: 255 }, true],
    ['a Windows exit -1, 0xFFFFFFFF', { exitCode: 0xFFFFFFFF }, true],
    ['a .NET program\'s own crash, 0xE0434352', { exitCode: 0xE0434352 }, true],
    ['exit code 0', { exitCode: 0 }, false],
    ['libuv\'s could-not-start -4058', { exitCode: -4058 }, false],
    ['a fractional exit code', { exitCode: 1.5 }, false],
    ['a closed console, 0xC000013A', { exitCode: 0xC000013A }, false],
    ['a process that never initialised, 0xC0000142', { exitCode: 0xC0000142 }, false],
    ['the lower bound of the NTSTATUS errors, 0xC0000000', { exitCode: 0xC0000000 }, false],
    ['the upper bound of the NTSTATUS errors, 0xCFFFFFFF', { exitCode: 0xCFFFFFFF }, false],
    ['a timeout that stopped it', { exitCode: 1, timedOut: true }, false],
    ['a signal that ended it', { exitCode: 1, signal: 'SIGKILL' }, false],
    ['a shell that never started', { exitCode: 1, code: 'ENOENT' }, false],
    ['no fields at all', {}, false],
  ])('judges a failed Post-Worktree Script by how it ended: %s', async (_label, fields, expected) => {
    const { WorktreeSetupScriptError, isPlainSetupScriptExit } = await import('../../src/main/git/worktree-errors');
    const { wrapWorktreeSetupError } = await import('../../src/main/ipc/helpers/worktree-setup-error');
    const bare = new WorktreeSetupScriptError('x', { cause: Object.assign(new Error('x'), fields) });
    expect(isPlainSetupScriptExit(bare)).toBe(expected);
    expect(isExpectedFailure(bare)).toBe(expected);
    const wrapped = wrapWorktreeSetupError(bare);
    expect(isPlainSetupScriptExit(wrapped)).toBe(expected);
    expect(isExpectedFailure(wrapped)).toBe(expected);
  });

  it('keeps a script failure wrapped two levels deep, and an ordinary error that carries an exit code', async () => {
    const { WorktreeSetupScriptError, isPlainSetupScriptExit } = await import('../../src/main/git/worktree-errors');
    const { wrapWorktreeSetupError } = await import('../../src/main/ipc/helpers/worktree-setup-error');
    const script = new WorktreeSetupScriptError('x', { cause: Object.assign(new Error('x'), { exitCode: 1 }) });
    const twice = wrapWorktreeSetupError(wrapWorktreeSetupError(script));
    expect(isPlainSetupScriptExit(twice)).toBe(false);
    expect(isExpectedFailure(twice)).toBe(false);
    const ordinary = Object.assign(new Error('x'), { exitCode: 1 });
    expect(isPlainSetupScriptExit(ordinary)).toBe(false);
    expect(isExpectedFailure(ordinary)).toBe(false);
  });

  it('keeps a defect', () => {
    expect(isExpectedFailure(new TypeError("Cannot read properties of undefined (reading 'id')"))).toBe(false);
    expect(isExpectedFailure(errnoError('EACCES'))).toBe(false);
    expect(isExpectedFailure(new TypeError('fetch failed', { cause: new RangeError('bad') }))).toBe(false);
  });
});

describe('sendHandledFailure', () => {
  beforeEach(() => reportHandledError.mockReset());

  it('sends the copy with fixed tags, an env fingerprint for an errno, and marks the original', () => {
    const original = errnoError('ENOSPC');
    sendHandledFailure('task_move', original, { stage: 'worktree' });
    const [sent, tags, contexts, fingerprint] = reportHandledError.mock.calls[0] as [Error, Record<string, string>, Record<string, unknown>, string[] | undefined];
    expect(sent.message).toBe('Handled task_move failure: Error');
    expect(tags).toEqual({ stage: 'worktree', source: 'task_move', error_name: 'Error', errno: 'ENOSPC', syscall: 'open' });
    expect(contexts).toEqual({});
    expect(fingerprint).toEqual(['handled-env', 'Error', 'ENOSPC']);
    expect(isReported(original)).toBe(true);
  });

  // Sentry DESKTOP-79: an open failed with a number libuv has no name for, so its
  // code is a sentence and the report said only 'open'. The number is for the tag:
  // it is no constant, so it makes no environment fingerprint.
  it('sends the number of an errno whose code is not a constant, on the error or its cause', () => {
    const unnamed = Object.assign(new Error("Unknown system error -102, open '/mock/acme.sock'"), {
      code: 'Unknown system error -102', errno: -102, syscall: 'open',
    });
    sendHandledFailure('git_worktree', unnamed);
    sendHandledFailure('git_worktree', new Error('wrapped', { cause: unnamed }));
    sendHandledFailure('git_worktree', Object.assign(errnoError('EMFILE'), { errno: -4066 }));
    sendHandledFailure('git_worktree', Object.assign(new Error('x'), { errno: 'acme.sock' }));
    // An errno that is no whole safe number sends no tag: a float, NaN, a numeric string, null.
    for (const notAnErrno of [1.5, Number.NaN, '-102', null]) {
      sendHandledFailure('git_worktree', Object.assign(new Error('x'), { errno: notAnErrno }));
    }

    const tagsOf = (call: number): Record<string, string> => reportHandledError.mock.calls[call][1] as Record<string, string>;
    for (let call = 4; call < 8; call++) expect(tagsOf(call), `call ${call}`).not.toHaveProperty('errno');
    expect(tagsOf(0)).toMatchObject({ errno: '-102', syscall: 'open' });
    expect(reportHandledError.mock.calls[0][3]).toBeUndefined();
    expect(tagsOf(1).cause_errno).toBe('-102');
    expect(tagsOf(2).errno).toBe('EMFILE');
    expect(tagsOf(3)).not.toHaveProperty('errno');
  });

  // A failed git command carries what git refused on as one fixed word
  // (`GitCommandError.gitCause`). It is read by shape, off the error or the one
  // it wraps, and anything that is not a short word is left out.
  it('adds the git cause an error or its cause carries, and never text in its place', () => {
    const gitFailure = Object.assign(new Error("fatal: bad object in 'fix-acme-billing'"), { gitCause: 'missing_object' });
    sendHandledFailure('task_move', gitFailure);
    sendHandledFailure('task_move', new Error('Worktree setup failed: fix-acme-billing', { cause: gitFailure }));
    sendHandledFailure('task_move', Object.assign(new Error('x'), { gitCause: "fatal: bad object 'fix-acme-billing'" }));
    sendHandledFailure('task_move', new TypeError('no git here'));

    const tagsOf = (call: number): Record<string, string> => reportHandledError.mock.calls[call][1] as Record<string, string>;
    expect(tagsOf(0).git_cause).toBe('missing_object');
    expect(tagsOf(1).git_cause).toBe('missing_object');
    expect(tagsOf(2)).not.toHaveProperty('git_cause');
    expect(tagsOf(3)).not.toHaveProperty('git_cause');
    expect(JSON.stringify(reportHandledError.mock.calls.map((call) => [(call[0] as Error).message, call[1]]))).not.toContain('acme');
  });

  // Sentry DESKTOP-67 and 6B read `git_cause: other`, and only the launch report sent the
  // OS's reason. It rides beside a git cause, so another class's `osReason` never does.
  it('adds the OS reason a git failure or its cause carries, and never text in its place', () => {
    const gitFailure = (osReason: string): Error => Object.assign(new Error('error: acme-billing'), { gitCause: 'other', osReason });
    sendHandledFailure('task_move', gitFailure('filename_too_long'));
    sendHandledFailure('task_move', new Error('wrapped', { cause: gitFailure('busy') }));
    sendHandledFailure('task_move', gitFailure('Filename too long: acme-billing'));
    sendHandledFailure('task_move', Object.assign(new Error('x'), { osReason: 'busy' }));

    const tagsOf = (call: number): Record<string, string> => reportHandledError.mock.calls[call][1] as Record<string, string>;
    expect(tagsOf(0)).toMatchObject({ git_cause: 'other', git_os_reason: 'filename_too_long' });
    expect(tagsOf(1)).toMatchObject({ git_cause: 'other', git_os_reason: 'busy' });
    expect(tagsOf(2)).not.toHaveProperty('git_os_reason');
    expect(tagsOf(3)).not.toHaveProperty('git_os_reason');
    expect(JSON.stringify(reportHandledError.mock.calls.map((call) => [(call[0] as Error).message, call[1]]))).not.toContain('acme');

    // It describes one occurrence, so it does not split the once-per-run key.
    const reporter = createChokepointReporter('git_stats');
    expect(reporter.report(gitFailure('busy'))).toBe(true);
    expect(reporter.report(gitFailure('io_error'))).toBe(false);
  });

  it('adds the kind of text git wrote, against its fixed list, and never text in its place', async () => {
    const { GitCommandError } = await import('../../src/main/git/git-command-error');
    const gitFailure = (stderr: string): Error => new GitCommandError({ stdout: '', stderr, exitCode: 128 });
    sendHandledFailure('git_worktree', gitFailure('fatal: acme-billing\n'));
    sendHandledFailure('git_worktree', new Error('wrapped', { cause: gitFailure('\n') }));
    sendHandledFailure('git_worktree', Object.assign(new Error('x'), { stderrKind: 'acme' }));

    const tagsOf = (call: number): Record<string, string> => reportHandledError.mock.calls[call][1] as Record<string, string>;
    expect(tagsOf(0)).toMatchObject({ git_cause: 'other', git_stderr: 'fatal_line' });
    expect(tagsOf(1)).toMatchObject({ git_cause: 'other', git_stderr: 'empty' });
    expect(tagsOf(2)).not.toHaveProperty('git_stderr');
    expect(JSON.stringify(reportHandledError.mock.calls.map((call) => [(call[0] as Error).message, (call[0] as Error).stack, call[1]]))).not.toContain('acme');

    // It describes one occurrence, so it does not split the once-per-run key.
    const reporter = createChokepointReporter('git_stats');
    expect(reporter.report(gitFailure('fatal: x\n'))).toBe(true);
    expect(reporter.report(gitFailure('\n'))).toBe(false);
  });

  // An az import call the server refused carries the Microsoft code (or `none`)
  // as `azServerCode`. Only a code of that shape rides the tag.
  it('adds the Azure DevOps server code an error or its cause carries, and never text in its place', () => {
    const refused = Object.assign(new Error("ERROR: TF51005: field 'Acme.Billing' does not exist"), { azServerCode: 'TF51005' });
    sendHandledFailure('ipc_handler', refused);
    sendHandledFailure('ipc_handler', new Error('wrapped', { cause: refused }));
    sendHandledFailure('ipc_handler', Object.assign(new Error('x'), { azServerCode: 'none' }));
    sendHandledFailure('ipc_handler', Object.assign(new Error('x'), { azServerCode: 'TF51005: Acme.Billing' }));
    sendHandledFailure('ipc_handler', new TypeError('no az here'));

    const tagsOf = (call: number): Record<string, string> => reportHandledError.mock.calls[call][1] as Record<string, string>;
    expect(tagsOf(0).az_server_code).toBe('TF51005');
    expect(tagsOf(1).az_server_code).toBe('TF51005');
    expect(tagsOf(2).az_server_code).toBe('none');
    expect(tagsOf(3)).not.toHaveProperty('az_server_code');
    expect(tagsOf(4)).not.toHaveProperty('az_server_code');
    expect(JSON.stringify(reportHandledError.mock.calls.map((call) => [(call[0] as Error).message, call[1]]))).not.toContain('Acme');
  });

  // Sentry DESKTOP-52: a paste with no sign of a submit could not say which case
  // it was. Its facts ride as tags, read by shape, and only values from the
  // fixed sets leave.
  it('adds the paste facts an error or its cause carries, and drops any value outside the fixed sets', () => {
    const facts = {
      reason: 'no-signal', firstWindowTakesData: false, retried: true, pasteModeOff: false,
      settleOutput: true, firstWindowBytes: '1-9', retryWindowBytes: '0',
    };
    const pasteError = (code: string, extra: Record<string, unknown> = {}): Error => Object.assign(
      new Error('paste-engine: automation sent paste for Fix Acme billing'),
      { name: 'PasteSubmitError', code, ...extra },
    );
    sendHandledFailure('automation_runner', pasteError('no-submission-evidence', { facts }));
    sendHandledFailure('automation_runner', new Error('wrapped', { cause: pasteError('no-submission-evidence', { facts }) }));
    sendHandledFailure('automation_runner', pasteError('no-submission-evidence', {
      facts: { ...facts, reason: 'Fix Acme billing', firstWindowBytes: '7', retried: 'yes' },
    }));
    sendHandledFailure('automation_runner', pasteError('Fix Acme billing', { facts }));
    sendHandledFailure('automation_runner', Object.assign(new Error('x'), { code: 'timeout', facts }));

    const tagsOf = (call: number): Record<string, string> => reportHandledError.mock.calls[call][1] as Record<string, string>;
    const expected = {
      paste_code: 'no-submission-evidence', paste_reason: 'no-signal', paste_first_window_data: 'false',
      paste_retried: 'true', paste_mode_off: 'false', paste_settle_output: 'true', paste_first_bytes: '1-9', paste_retry_bytes: '0',
    };
    expect(tagsOf(0)).toMatchObject(expected);
    expect(tagsOf(1)).toMatchObject(expected);
    expect(tagsOf(2)).toMatchObject({ paste_code: 'no-submission-evidence', paste_first_window_data: 'false' });
    expect(tagsOf(2)).not.toHaveProperty('paste_reason');
    expect(tagsOf(2)).not.toHaveProperty('paste_first_bytes');
    expect(tagsOf(2)).not.toHaveProperty('paste_retried');
    expect(tagsOf(3)).not.toHaveProperty('paste_code');
    expect(tagsOf(4)).not.toHaveProperty('paste_code');
    expect(JSON.stringify(reportHandledError.mock.calls.map((call) => [(call[0] as Error).message, call[1]]))).not.toContain('Acme');
  });

  // A held paste carries no facts, and a malformed `facts` must not lose the code
  // or throw: the report still says which kind of paste failure it was.
  it.each([
    ['no facts', {}],
    ['null facts', { facts: null }],
    ['a string for facts', { facts: 'Fix Acme billing' }],
    ['an array for facts', { facts: ['Fix Acme billing'] }],
  ])('keeps only the paste code for a held paste with %s', (_label, extra) => {
    const heldError = Object.assign(new Error('paste-engine: held for Fix Acme billing'), { name: 'PasteSubmitError', code: 'held', ...extra });
    sendHandledFailure('automation_runner', heldError);

    const tags = reportHandledError.mock.calls[0][1] as Record<string, string>;
    expect(tags.paste_code).toBe('held');
    expect(Object.keys(tags).filter((tagKey) => tagKey.startsWith('paste_'))).toEqual(['paste_code']);
    expect(JSON.stringify(tags)).not.toContain('Acme');
  });

  // A failed git, gh, az, CLI or script call throws a plain Error whose text is
  // withheld. Sentry DESKTOP-3D's script failure could not tell an exit from a
  // kill from a timeout until a release added these to one reporter.
  it('adds how a child process ended, from spawnWithAbort fields and from an execFile rejection', () => {
    sendHandledFailure('ipc_handler', Object.assign(new Error("git diff 'fix-acme-billing' exited 128"), { exitCode: 128, timedOut: false }));
    sendHandledFailure('ipc_handler', Object.assign(new Error('gh killed by signal'), { signal: 'SIGKILL', timedOut: true }));
    sendHandledFailure('ipc_handler', Object.assign(new Error('Command failed: az boards query'), { code: 2, killed: false, signal: null }));
    sendHandledFailure('ipc_handler', new Error('Worktree setup failed', { cause: Object.assign(new Error('script'), { exitCode: 1 }) }));

    const tagsOf = (call: number): Record<string, string> => reportHandledError.mock.calls[call][1] as Record<string, string>;
    expect(tagsOf(0)).toMatchObject({ exit_code: '128', timed_out: 'false' });
    expect(tagsOf(0)).not.toHaveProperty('exit_signal');
    expect(tagsOf(1)).toMatchObject({ exit_signal: 'SIGKILL', timed_out: 'true' });
    expect(tagsOf(1)).not.toHaveProperty('exit_code');
    expect(tagsOf(2).exit_code).toBe('2');
    expect(tagsOf(3).exit_code).toBe('1');
    expect(JSON.stringify(reportHandledError.mock.calls.map((call) => [(call[0] as Error).message, call[1]]))).not.toContain('acme');
  });

  it('reads no exit code off a numeric code that is not an exit, and no signal that is not a name', () => {
    // A DOMException carries a numeric legacy `code` and no `killed`.
    sendHandledFailure('ipc_handler', Object.assign(new Error('could not be cloned'), { code: 25 }));
    sendHandledFailure('ipc_handler', Object.assign(new Error('x'), { exitCode: 1.5, signal: 'fix-acme-billing', timedOut: 'yes' }));
    sendHandledFailure('ipc_handler', Object.assign(new Error('x'), { signal: new AbortController().signal }));

    for (const call of reportHandledError.mock.calls) {
      const tags = call[1] as Record<string, string>;
      expect(tags).not.toHaveProperty('exit_code');
      expect(tags).not.toHaveProperty('exit_signal');
      expect(tags).not.toHaveProperty('timed_out');
    }
  });

  // A wrapper reads `Error` and carries no code, so a report of one said nothing
  // about the SqliteError or ENOSPC under it. The fingerprint stays the wrapper's.
  it('names what a wrapper wraps, and lets a tag the caller passed win over a derived one', () => {
    sendHandledFailure('task_move', new Error("Worktree setup failed: 'fix-acme-billing'", { cause: errnoError('ENOSPC') }));
    sendHandledFailure('worktree_removal', Object.assign(new Error('x'), { exitCode: 1, timedOut: true }), { timed_out: 'false' });
    sendHandledFailure('task_move', new Error('wrapped', { cause: 'fix-acme-billing' }));
    sendHandledFailure('task_move', new TypeError('no cause here'));

    const tagsOf = (call: number): Record<string, string> => reportHandledError.mock.calls[call][1] as Record<string, string>;
    expect(tagsOf(0)).toMatchObject({ error_name: 'Error', cause_name: 'Error', cause_errno: 'ENOSPC' });
    expect(tagsOf(0)).not.toHaveProperty('errno');
    expect(reportHandledError.mock.calls[0][3]).toBeUndefined();
    expect(tagsOf(1)).toMatchObject({ exit_code: '1', timed_out: 'false' });
    expect(tagsOf(2).cause_name).toBe('NonError');
    expect(tagsOf(3)).not.toHaveProperty('cause_name');
    expect(JSON.stringify(reportHandledError.mock.calls.map((call) => [(call[0] as Error).message, call[1]]))).not.toContain('acme');
  });

  it.each([
    ['a V8 TypeError naming the property it read', new TypeError("Cannot read properties of undefined (reading 'Fix Acme billing')")],
    ['a Node ERR_INVALID_ARG_TYPE quoting its value', Object.assign(
      new TypeError("The \"path\" argument must be of type string. Received type string ('Fix Acme billing')"),
      { code: 'ERR_INVALID_ARG_TYPE' },
    )],
    ['a SyntaxError quoting its JSON', new SyntaxError('Unexpected token "Fix Acme billing" in JSON')],
  ])('never sends the message of %s, and leaves a code defect to stack grouping', (_label, error) => {
    sendHandledFailure('ipc', error);
    const [sent, tags, contexts, fingerprint] = reportHandledError.mock.calls[0] as [Error, unknown, Record<string, unknown>, string[] | undefined];
    expect(contexts).toEqual({});
    expect(JSON.stringify([sent.message, sent.stack, tags, contexts])).not.toContain('Acme');
    expect(fingerprint).toBeUndefined();
  });
});

// A failure toast says "This issue has been automatically reported to Kangentic"
// only for an error whose report Sentry took (#1188). `isReported` cannot answer
// that: it also holds errors marked while reporting was off, and a latched
// repeat's own report was never sent.
describe('wasSentToErrorReporting', () => {
  beforeEach(() => reportHandledError.mockReset());

  const defectFrom = (): Error => new TypeError('same throw site');

  it('marks an error Sentry took, and not one it skipped', () => {
    reportHandledError.mockReturnValueOnce(true);
    const sent = new TypeError('sent');
    expect(sendHandledFailure('ipc', sent)).toBe(true);
    expect(wasSentToErrorReporting(sent)).toBe(true);

    reportHandledError.mockReturnValueOnce(false);
    const skipped = new TypeError('reporting off');
    expect(sendHandledFailure('ipc', skipped)).toBe(false);
    expect(isReported(skipped)).toBe(true);
    expect(wasSentToErrorReporting(skipped)).toBe(false);
  });

  it('marks a latched repeat of a key that was sent, and not of one that was not', () => {
    reportHandledError.mockReturnValue(true);
    const sentReporter = createChokepointReporter('ipc');
    expect(sentReporter.report(defectFrom())).toBe(true);
    const repeat = defectFrom();
    expect(sentReporter.report(repeat)).toBe(false);
    expect(wasSentToErrorReporting(repeat)).toBe(true);

    reportHandledError.mockReturnValue(false);
    const offReporter = createChokepointReporter('ipc');
    offReporter.report(defectFrom());
    const offRepeat = defectFrom();
    offReporter.report(offRepeat);
    expect(wasSentToErrorReporting(offRepeat)).toBe(false);
  });

  it('never marks an expected failure or a key past the cap', () => {
    reportHandledError.mockReturnValue(true);
    const reporter = createChokepointReporter('ipc', { cap: 1 });
    const refusal = new RefusalError('The task is in Done.');
    reporter.report(refusal);
    expect(wasSentToErrorReporting(refusal)).toBe(false);

    reporter.report(new TypeError('first key'));
    const capped = new RangeError('second key');
    expect(reporter.report(capped)).toBe(false);
    expect(wasSentToErrorReporting(capped)).toBe(false);
  });

  it('reads one level of cause, as a wrapper rethrown past the reporter carries it', () => {
    reportHandledError.mockReturnValue(true);
    const inner = new TypeError('inner');
    sendHandledFailure('worktree', inner);
    expect(wasSentToErrorReporting(new Error('wrapped', { cause: inner }))).toBe(true);
    expect(wasSentToErrorReporting('a string')).toBe(false);
  });
});

describe('createChokepointReporter', () => {
  beforeEach(() => reportHandledError.mockReset());

  it('reports a key once, skips a marked error, and stops at its cap', () => {
    const reporter = createChokepointReporter('ipc', { cap: 2 });
    const first = new TypeError('a');
    expect(reporter.report(first, { tags: { channel: 'task:move' } })).toBe(true);
    expect(reporter.report(first, { tags: { channel: 'task:move' } })).toBe(false);

    const marked = new TypeError('b');
    markReported(marked);
    expect(reporter.report(marked, { tags: { channel: 'other' } })).toBe(false);

    expect(reporter.report(new RangeError('c'), { tags: { channel: 'second' } })).toBe(true);
    expect(reporter.report(new ReferenceError('d'), { tags: { channel: 'third' } })).toBe(false);
    expect(reportHandledError).toHaveBeenCalledTimes(2);
  });

  // A per-dial relay id joins the event to the relay's log. In the key, every
  // dial would report the same defect again until the cap was spent.
  it('sends correlation tags but keeps them out of the latch key', () => {
    const reporter = createChokepointReporter('mobile_verb');
    const defect = (): Error => new TypeError('handler failed');
    const reportOnDial = (relayDialId: string): boolean =>
      reporter.report(defect(), { tags: { verb: 'read-board' }, correlationTags: { relay_dial_id: relayDialId } });
    expect(reportOnDial('0123456789abcdef')).toBe(true);
    expect(reportOnDial('fedcba9876543210')).toBe(false);
    expect(reportHandledError).toHaveBeenCalledTimes(1);
    const [, tags] = reportHandledError.mock.calls[0] as [Error, Record<string, string>];
    expect(tags).toMatchObject({ verb: 'read-board', relay_dial_id: '0123456789abcdef', source: 'mobile_verb' });
  });

  // How long a handler ran and who asked describe one occurrence. In the key,
  // one defect that fails fast once and slow once would report twice.
  it('sends detail tags but keeps them out of the latch key, under the report\'s own tags', () => {
    const reporter = createChokepointReporter('ipc_handler');
    const reportAfter = (ranFor: string): boolean =>
      reporter.report(new TypeError('handler failed'), { tags: { channel: 'task:move' }, detailTags: { ran_for: ranFor, channel: 'other' } });
    expect(reportAfter('<1s')).toBe(true);
    expect(reportAfter('30s+')).toBe(false);
    expect(reportHandledError).toHaveBeenCalledTimes(1);
    const [, tags] = reportHandledError.mock.calls[0] as [Error, Record<string, string>];
    expect(tags).toMatchObject({ channel: 'task:move', ran_for: '<1s', source: 'ipc_handler' });
  });

  // Sentry DESKTOP-5N: every git failure throws from one line, so a churn read's
  // `status` refusal must not hide behind a `diff` one with the same cause.
  it('keys a git failure by the command that refused, and sends it as a fixed word only', () => {
    const reporter = createChokepointReporter('git_stats');
    const gitFailure = (gitSubcommand: string): Error => Object.assign(new Error('fatal: acme-billing'), { gitCause: 'other', gitSubcommand });
    expect(reporter.report(gitFailure('status'))).toBe(true);
    expect(reporter.report(gitFailure('diff'))).toBe(true);
    expect(reporter.report(gitFailure('status'))).toBe(false);

    sendHandledFailure('git_stats', new Error('wrapped', { cause: gitFailure('merge-base') }));
    sendHandledFailure('git_stats', Object.assign(new Error('x'), { gitSubcommand: 'status acme-billing' }));
    // Another error's `subcommand` (a CLI parser's, say) is not git's and never rides the tag.
    sendHandledFailure('git_stats', Object.assign(new Error('y'), { subcommand: 'status' }));
    const tagsOf = (call: number): Record<string, string> => reportHandledError.mock.calls[call][1] as Record<string, string>;
    expect(tagsOf(0).git_subcommand).toBe('status');
    expect(tagsOf(1).git_subcommand).toBe('diff');
    expect(tagsOf(2).git_subcommand).toBe('merge-base');
    expect(tagsOf(3)).not.toHaveProperty('git_subcommand');
    expect(tagsOf(4)).not.toHaveProperty('git_subcommand');
  });

  it.each([
    [0, '<1s'], [999, '<1s'], [1_000, '1-5s'], [4_999, '1-5s'], [5_000, '5-30s'], [29_999, '5-30s'], [30_000, '30s+'],
  ])('buckets a call that ran %i ms as %s', (elapsedMs, bucket) => {
    expect(ranForBucket(elapsedMs)).toBe(bucket);
  });

  it('lets a correlation tag add a key but never override one of the report\'s own tags', () => {
    const reporter = createChokepointReporter('mobile_verb');
    reporter.report(new TypeError('handler failed'), {
      tags: { verb: 'read-board' },
      correlationTags: { verb: 'other', relay_dial_id: '0123456789abcdef' },
    });
    const [, tags] = reportHandledError.mock.calls[0] as [Error, Record<string, string>];
    expect(tags.verb).toBe('read-board');
    expect(tags.relay_dial_id).toBe('0123456789abcdef');
  });

  it('keeps the reporter\'s source and the error name when a correlation tag names them', () => {
    const reporter = createChokepointReporter('mobile_verb');
    reporter.report(new TypeError('handler failed'), {
      tags: { verb: 'read-board' },
      correlationTags: { source: 'spoofed', error_name: 'Spoofed' },
    });
    const [, tags] = reportHandledError.mock.calls[0] as [Error, Record<string, string>];
    expect(tags.source).toBe('mobile_verb');
    expect(tags.error_name).toBe('TypeError');
  });

  it('latches two Azure DevOps server codes thrown from one line as two keys', () => {
    const reporter = createChokepointReporter('ipc_handler');
    const refusal = (azServerCode: string): Error => Object.assign(new Error('refused'), { azServerCode });
    const reportAt = (azServerCode: string): boolean => reporter.report(refusal(azServerCode), { tags: { channel: 'backlog:importReconcile' } });
    expect(reportAt('TF51005')).toBe(true);
    expect(reportAt('none')).toBe(true);
    expect(reportAt('TF51005')).toBe(false);
  });

  it('applies its own filter after the expected-failure skip', () => {
    const reporter = createChokepointReporter('ipc', { shouldReport: isRuntimeDefect });
    expect(reporter.report(new Error('Task is not in this column'))).toBe(false);
    expect(reporter.report(new RefusalError('No project is currently open'))).toBe(false);
    expect(reporter.report(new TypeError('defect'))).toBe(true);
  });

  it.each(['UNKNOWN', 'SQLITE_BUSY'])('groups the %s code as an environment failure with an errno tag', (code) => {
    const reporter = createChokepointReporter('ipc');
    expect(reporter.report(errnoError(code))).toBe(true);
    const [, tags, , fingerprint] = reportHandledError.mock.calls[0] as [Error, Record<string, string>, unknown, string[] | undefined];
    expect(fingerprint).toEqual(['handled-env', 'Error', code]);
    expect(tags.errno).toBe(code);
  });

  it.each(['spawn C:\\Users\\dev\\git.exe', 'a_syscall_name_that_is_longer_than_32_chars'])('drops the syscall %s from the tags', (syscall) => {
    const error = errnoError('ENOSPC');
    error.syscall = syscall;
    createChokepointReporter('ipc').report(error);
    const [, tags] = reportHandledError.mock.calls[0] as [Error, Record<string, string>];
    expect(tags).not.toHaveProperty('syscall');
    expect(tags.errno).toBe('ENOSPC');
  });

  it('lets reportOptions.fingerprint override the default', () => {
    createChokepointReporter('preload').report(errnoError('ENOSPC'), { fingerprint: ['preload-callback', 'method'] });
    const [, , , fingerprint] = reportHandledError.mock.calls[0] as [Error, unknown, unknown, string[] | undefined];
    expect(fingerprint).toEqual(['preload-callback', 'method']);
  });

  // A warning makes a medium-priority issue, which emails no one, so the default
  // must stay `error`: a report that forgets the level still reaches the owner.
  it('sends at error by default and at warning when asked, through both sends', () => {
    sendHandledFailure('probe', new TypeError('direct'));
    sendHandledFailure('probe', new TypeError('direct warning'), {}, {}, undefined, 'warning');
    createChokepointReporter('ipc').report(new TypeError('chokepoint'));
    createChokepointReporter('git').report(new TypeError('chokepoint warning'), { level: 'warning' });
    expect(reportHandledError.mock.calls.map((call) => call[4])).toEqual(['error', 'warning', 'error', 'warning']);
  });

  // Sentry takes an issue's priority from its first event, and an environment
  // fingerprint names no source, so a warning sharing one with an error would
  // hide that error at medium priority.
  it('gives a warning environment failure its own fingerprint, and leaves an explicit one alone', () => {
    createChokepointReporter('ipc').report(errnoError('ENOENT'));
    createChokepointReporter('git_stats').report(errnoError('ENOENT'), { level: 'warning' });
    createChokepointReporter('accounts').report(errnoError('ENOENT'), { level: 'warning', fingerprint: ['agent-accounts', 'probe'] });
    sendHandledFailure('probe', errnoError('EBUSY'), {}, {}, undefined, 'warning');
    expect(reportHandledError.mock.calls.map((call) => call[3])).toEqual([
      ['handled-env', 'Error', 'ENOENT'],
      ['handled-env', 'Error', 'ENOENT', 'warning'],
      ['agent-accounts', 'probe'],
      ['handled-env', 'Error', 'EBUSY', 'warning'],
    ]);
  });

  // Two callers of one throw site share their frames, so stack grouping alone
  // would put a background warning and a user's error in one issue.
  it('splits a warning code defect from stack grouping, and leaves an error one to it', () => {
    sendHandledFailure('probe', new TypeError('shown'));
    sendHandledFailure('probe', new TypeError('background'), {}, {}, undefined, 'warning');
    expect(reportHandledError.mock.calls.map((call) => call[3])).toEqual([undefined, ['{{ default }}', 'warning']]);
  });

  it('keeps the level out of the latch key', () => {
    const reporter = createChokepointReporter('ipc');
    const make = (): TypeError => new TypeError('same line');
    expect(reporter.report(make(), { level: 'warning' })).toBe(true);
    expect(reporter.report(make())).toBe(false);
  });

  it('does not mark an error the cap turned away, and marks a repeat of a reported key', () => {
    const reporter = createChokepointReporter('ipc', { cap: 1 });
    const make = (): TypeError => new TypeError('same line');
    const first = make();
    const repeat = make();
    expect(reporter.report(first)).toBe(true);
    expect(reporter.report(repeat)).toBe(false);
    expect(isReported(repeat)).toBe(true);

    const turnedAway = new RangeError('another key');
    expect(reporter.report(turnedAway)).toBe(false);
    expect(isReported(turnedAway)).toBe(false);
  });

  // Every paste failure is one class thrown from one frame, so only the code and
  // reason tell two cases apart. Red: drop them from the key and the second and
  // third reports are latched away as repeats of the first.
  it('keeps paste failures that differ only by code or reason apart, and latches a repeat', () => {
    const sharedStack = 'PasteSubmitError: paste\n    at pasteAndSubmit (src/main/pty/paste-engine.ts:1:1)';
    const sharedFacts = { firstWindowTakesData: true, retried: false, pasteModeOff: false, settleOutput: true, firstWindowBytes: '0' } as const;
    const makePasteError = (code: PasteSubmitError['code'], reason?: 'no-signal' | 'paste-mode-off'): PasteSubmitError => {
      const error = new PasteSubmitError(code, 'paste', reason ? { facts: { reason, ...sharedFacts } } : {});
      error.stack = sharedStack;
      return error;
    };
    const reporter = createChokepointReporter('automation');

    expect(reporter.report(makePasteError('no-submission-evidence', 'no-signal'))).toBe(true);
    expect(reporter.report(makePasteError('no-submission-evidence', 'paste-mode-off'))).toBe(true);
    expect(reporter.report(makePasteError('held'))).toBe(true);
    expect(reportHandledError).toHaveBeenCalledTimes(3);

    expect(reporter.report(makePasteError('no-submission-evidence', 'no-signal'))).toBe(false);
    expect(reportHandledError).toHaveBeenCalledTimes(3);
  });

  it('reports nothing while the app quits', () => {
    const reporter = createChokepointReporter('ipc');
    setShuttingDown();
    expect(reporter.report(new TypeError('during quit'))).toBe(false);
    expect(reportHandledError).not.toHaveBeenCalled();
  });
});
