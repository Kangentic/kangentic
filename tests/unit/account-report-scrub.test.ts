import { beforeEach, describe, expect, it, vi } from 'vitest';

const reportHandledError = vi.fn();
vi.mock('../../src/main/analytics/error-reporting', () => ({
  reportHandledError: (...reportArguments: unknown[]) => reportHandledError(...reportArguments),
}));

import type { AccountProblem } from '../../src/main/accounts/account-report';
import { classifyFailureDetail, reportAccountProblem, resetAccountProblemReports, scrubFailureDetail } from '../../src/main/accounts/account-report';
import { isReported } from '../../src/main/analytics/handled-report';

beforeEach(() => {
  reportHandledError.mockClear();
  resetAccountProblemReports();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

describe('reportAccountProblem', () => {
  it('sends an error whose message holds neither a home path nor an email', () => {
    const cause = new Error('Could not read C:\\Users\\dev\\.claude\\state.json for dev@example.com and /home/dev/.claude/x');
    reportAccountProblem('folder-link-failed', 'test-agent', { entry: 'projects' }, cause);

    expect(reportHandledError).toHaveBeenCalledTimes(1);
    const sent = reportHandledError.mock.calls[0][0] as Error;
    expect(sent).toBeInstanceOf(Error);
    expect(sent.message).toContain('folder-link-failed');
    expect(sent.message).not.toContain('dev@example.com');
    expect(sent.message).not.toContain('C:\\Users');
    expect(sent.message).not.toContain('/home/dev');
  });

  // A warning makes a medium-priority issue, which emails no one, so only a problem
  // the user never saw fail may send one.
  it('sends a kept-last-values problem as a warning and a blocked account as an error', () => {
    reportAccountProblem('usage-read-empty', 'test-agent', { reason: 'run-failed' });
    reportAccountProblem('folder-link-failed', 'test-agent', { entry: 'projects' });
    expect(reportHandledError.mock.calls.map((call) => call[4])).toEqual(['warning', 'error']);
  });

  const PROBLEM_LEVELS: ReadonlyArray<readonly [AccountProblem, 'warning' | 'error']> = [
    ['folder-link-failed', 'error'],
    ['folder-entry-user-owned', 'error'],
    ['folder-entries-kept-aside', 'warning'],
    ['folder-change-replaced', 'error'],
    ['spawn-account-unresolved', 'error'],
    ['sign-in-not-recognized', 'error'],
    ['session-not-signed-in', 'error'],
    ['turn-failed-after-move', 'error'],
    ['conversation-refused', 'error'],
    ['plan-refused', 'error'],
    ['usage-read-unreadable', 'warning'],
    ['usage-read-empty', 'warning'],
    ['identity-read-failed', 'warning'],
    ['identity-changed', 'warning'],
  ];

  it.each(PROBLEM_LEVELS)('sends %s at level %s', (problem, expectedLevel) => {
    reportAccountProblem(problem, 'test-agent', {});
    expect(reportHandledError).toHaveBeenCalledTimes(1);
    expect(reportHandledError.mock.calls[0][4]).toBe(expectedLevel);
  });

  // Every account signed out is the user's own state: the agent starts, on its own login's sign-in
  // page. It must not share an issue with a spawn no account could be prepared for.
  it('sends a spawn with every account signed out as a warning, in an issue apart from the error', () => {
    reportAccountProblem('spawn-account-unresolved', 'test-agent', { reason: 'all-signed-out' });
    reportAccountProblem('spawn-account-unresolved', 'test-agent', { status_replaced: 1 });
    expect(reportHandledError.mock.calls.map((call) => [call[3], call[4]])).toEqual([
      [['agent-accounts', 'spawn-account-unresolved', 'test-agent', 'all-signed-out', 'warning'], 'warning'],
      [['agent-accounts', 'spawn-account-unresolved', 'test-agent'], 'error'],
    ]);
  });

  it('latches on the problem and agent, whatever the facts, and sends again after a reset', () => {
    reportAccountProblem('usage-read-unreadable', 'test-agent', { keys: 'a,b' });
    reportAccountProblem('usage-read-unreadable', 'test-agent', { keys: 'c' });
    expect(reportHandledError).toHaveBeenCalledTimes(1);

    reportAccountProblem('usage-read-unreadable', 'other-agent', { keys: 'c' });
    expect(reportHandledError).toHaveBeenCalledTimes(2);

    resetAccountProblemReports();
    reportAccountProblem('usage-read-unreadable', 'test-agent', { keys: 'a,b' });
    expect(reportHandledError).toHaveBeenCalledTimes(3);
  });

  // A usage read's `cache-stale` early in a run used to spend the one report, so a
  // `run-failed` after it never sent (Sentry DESKTOP-4E wants that one named).
  it('latches each fixed reason of a problem on its own, under one issue', () => {
    reportAccountProblem('usage-read-empty', 'test-agent', { kind: 'default', reason: 'cache-stale' });
    reportAccountProblem('usage-read-empty', 'test-agent', { kind: 'default', reason: 'run-failed' });
    reportAccountProblem('usage-read-empty', 'test-agent', { kind: 'folder', reason: 'run-failed' });

    expect(reportHandledError).toHaveBeenCalledTimes(2);
    const fingerprints = reportHandledError.mock.calls.map((call) => call[3]);
    expect(fingerprints).toEqual([
      ['agent-accounts', 'usage-read-empty', 'test-agent'],
      ['agent-accounts', 'usage-read-empty', 'test-agent'],
    ]);
  });

  it('keeps a reason that is not a fixed word out of the latch, so it still latches', () => {
    reportAccountProblem('usage-read-empty', 'test-agent', { reason: 'Acme Corp said no at 10:41' });
    reportAccountProblem('usage-read-empty', 'test-agent', { reason: 'Acme Corp said no at 10:56' });
    expect(reportHandledError).toHaveBeenCalledTimes(1);
  });

  it('sends the caller\'s tags beside its own, and drops any that is not a short fixed value', () => {
    reportAccountProblem('usage-read-empty', 'test-agent', { kind: 'default', reason: 'run-failed' }, undefined, {
      run_failure: 'timeout',
      agent_cli_version: '2.1.319',
      run_exit: 'C:\\Users\\dev\\claude exited 1',
      'Acme Corp': 'x',
      agent: 'another-agent',
    });

    expect(reportHandledError.mock.calls[0][1]).toEqual({
      subsystem: 'agent_accounts',
      account_problem: 'usage-read-empty',
      agent: 'test-agent',
      run_failure: 'timeout',
      agent_cli_version: '2.1.319',
    });
  });

  // The length buckets open with "<", which no free value may: only the fixed words pass.
  it.each(['0', '<100', '<10k', '10k+'])('sends the output length bucket %s', (bucket) => {
    reportAccountProblem('identity-read-failed', 'test-agent', { reason: 'unreadable' }, undefined, { output_length: bucket });
    expect(reportHandledError.mock.calls[0][1]).toMatchObject({ output_length: bucket });
  });

  it('drops an output length that is no bucket, and a bucket under another name', () => {
    reportAccountProblem('identity-read-failed', 'test-agent', { reason: 'unreadable' }, undefined, { output_length: '<101', output_shape: '<100' });
    expect(reportHandledError.mock.calls[0][1]).toEqual({
      subsystem: 'agent_accounts',
      account_problem: 'identity-read-failed',
      agent: 'test-agent',
    });
  });

  it('marks the error of a repeat report too, so a chokepoint it is rethrown into skips it', () => {
    const firstError = new Error('first');
    const secondError = new Error('second');

    reportAccountProblem('folder-link-failed', 'test-agent', {}, firstError);
    reportAccountProblem('folder-link-failed', 'test-agent', {}, secondError);

    expect(reportHandledError).toHaveBeenCalledTimes(1);
    expect(isReported(firstError)).toBe(true);
    expect(isReported(secondError)).toBe(true);
  });

  it("sends a provider's detail as a class and a length, never its words", () => {
    reportAccountProblem('turn-failed-after-move', 'test-agent', { detail: 'Acme Corp workspace hit its usage limit' });
    const contexts = reportHandledError.mock.calls[0][2] as { account: Record<string, unknown> };
    expect(contexts.account).toEqual({ detail_class: 'usage_limit', detail_length: 39 });
    expect(JSON.stringify(reportHandledError.mock.calls[0])).not.toContain('Acme');
  });

  it("never sends the caller error's message, only its class", () => {
    reportAccountProblem('folder-link-failed', 'test-agent', {}, new Error('link failed for org-name'));
    const [sent, , contexts] = reportHandledError.mock.calls[0] as [Error, unknown, Record<string, unknown>];
    expect(sent.message).toBe('Agent account problem: folder-link-failed (test-agent)');
    expect(contexts.cause).toEqual({ name: 'Error' });
  });
});

describe('reportAccountProblem cause context', () => {
  it('sends the class "Error" for a free-text name and no errno for a code that is not a constant', () => {
    const cause = Object.assign(new Error('x'), { name: 'Acme Corp failure', code: 'acme corp' });
    reportAccountProblem('folder-link-failed', 'test-agent', {}, cause);
    const contexts = reportHandledError.mock.calls[0][2] as { cause: Record<string, unknown> };
    expect(contexts.cause).toEqual({ name: 'Error' });
    expect(JSON.stringify(reportHandledError.mock.calls[0])).not.toContain('Acme');
  });

  it('sends a constant errno', () => {
    const cause = Object.assign(new Error('x'), { code: 'EACCES' });
    reportAccountProblem('folder-link-failed', 'test-agent', {}, cause);
    const contexts = reportHandledError.mock.calls[0][2] as { cause: Record<string, unknown> };
    expect(contexts.cause).toEqual({ name: 'Error', errno: 'EACCES' });
  });
});

describe('classifyFailureDetail', () => {
  it.each([
    ['usage_limit', 'Weekly usage limit reached'],
    ['auth', 'Please log in again'],
    ['network', 'getaddrinfo ENOTFOUND host'],
    ['server', 'Service unavailable'],
    ['refused', 'Request denied by policy'],
    ['empty', '   '],
    ['other', 'Something odd happened'],
    ['usage_limit', '429 Too Many Requests'],
    ['auth', 'token expired, network down'],
  ])('classifies as %s: %s', (expected, detail) => {
    expect(classifyFailureDetail(detail)).toBe(expected);
  });
});

describe('scrubFailureDetail', () => {
  it('replaces an absolute path that is not under a home folder', () => {
    const windowsPath = scrubFailureDetail('failed at D:\\Work\\x\\y now');
    expect(windowsPath).not.toContain('Work');
    expect(windowsPath).toContain('<path>');
    const posixPath = scrubFailureDetail('failed at /var/lib/x now');
    expect(posixPath).not.toContain('/var/lib');
    expect(posixPath).toContain('<path>');
  });

  it('keeps the path of a web address', () => {
    expect(scrubFailureDetail('POST https://api.example.com/v1/billing returned 402')).toBe(
      'POST https://api.example.com/v1/billing returned 402',
    );
  });

  it('replaces an email and a home folder', () => {
    const scrubbed = scrubFailureDetail('dev@example.com at C:\\Users\\dev\\x and /Users/dev/y');
    expect(scrubbed).not.toContain('dev@example.com');
    expect(scrubbed).not.toContain('C:\\Users');
    expect(scrubbed).not.toContain('/Users/dev');
  });
});
