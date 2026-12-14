/**
 * The `git_binary` tag of a handled-error report (`gitBinaryOf` in
 * `src/main/analytics/handled-report.ts`, Sentry DESKTOP-5S). The word comes off the
 * error or one level down its `cause`, only the four-word set can ride the tag, and the
 * chokepoint's latch key includes it so a missing git and a script shim are two reports.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const reportHandledError = vi.fn();
vi.mock('../../src/main/analytics/error-reporting', () => ({ reportHandledError }));

const { createChokepointReporter, gitBinaryOf, sendHandledFailure } = await import('../../src/main/analytics/handled-report');

function spawnFailure(gitBinary?: unknown): Error {
  const error = new Error('spawn git ENOENT') as Error & { gitBinary?: unknown };
  if (gitBinary !== undefined) error.gitBinary = gitBinary;
  return error;
}

beforeEach(() => {
  reportHandledError.mockReset();
  reportHandledError.mockReturnValue(true);
});

describe('gitBinaryOf', () => {
  it('reads the word off the error', () => {
    expect(gitBinaryOf(spawnFailure('script_shim'))).toBe('script_shim');
  });

  it('reads the word off the error cause', () => {
    const wrapper = new Error('wrapped', { cause: spawnFailure('exe') });
    expect(gitBinaryOf(wrapper)).toBe('exe');
  });

  it.each(['exe', 'script_shim', 'other'])('accepts %s', (word) => {
    expect(gitBinaryOf(spawnFailure(word))).toBe(word);
  });

  it.each([
    ['missing', 'missing'],
    ['a path', 'C:\\Users\\dev\\scoop\\shims\\git.cmd'],
    ['an unknown word', 'powershell'],
    ['a number', 7],
    ['an empty string', ''],
  ])('rejects %s', (_label, value) => {
    expect(gitBinaryOf(spawnFailure(value))).toBeUndefined();
  });

  it('reads nothing off a value with no word', () => {
    expect(gitBinaryOf(spawnFailure())).toBeUndefined();
    expect(gitBinaryOf(null)).toBeUndefined();
    expect(gitBinaryOf('script_shim')).toBeUndefined();
  });
});

describe('the git_binary tag', () => {
  it('is sent when the error carries a known word', () => {
    sendHandledFailure('git_stats', spawnFailure('script_shim'));
    expect(reportHandledError.mock.calls[0][1]).toMatchObject({ git_binary: 'script_shim' });
  });

  it('is sent from the cause', () => {
    sendHandledFailure('git_stats', new Error('wrapped', { cause: spawnFailure('other') }));
    expect(reportHandledError.mock.calls[0][1]).toMatchObject({ git_binary: 'other' });
  });

  it('is left off for a value outside the set', () => {
    sendHandledFailure('git_stats', spawnFailure('missing'));
    sendHandledFailure('git_stats', spawnFailure('C:\\Users\\dev\\git.cmd'));
    expect(reportHandledError).toHaveBeenCalledTimes(2);
    for (const call of reportHandledError.mock.calls) {
      expect(call[1]).not.toHaveProperty('git_binary');
    }
  });
});

describe('the chokepoint latch key', () => {
  it('reports one failure of two kinds twice, and a repeat of one kind once', () => {
    const reporter = createChokepointReporter('git_stats');
    // One shared throw site and error name, so only the binary kind tells these apart.
    const failWith = (gitBinary: string): Error => spawnFailure(gitBinary);

    expect(reporter.report(failWith('exe'))).toBe(true);
    expect(reporter.report(failWith('script_shim'))).toBe(true);
    expect(reporter.report(failWith('exe'))).toBe(false);

    expect(reportHandledError).toHaveBeenCalledTimes(2);
  });
});
