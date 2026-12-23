import { afterEach, describe, expect, it, vi } from 'vitest';

const trackEvent = vi.fn();
vi.mock('../../src/main/analytics/analytics', () => ({
  trackEvent: (...trackArguments: unknown[]) => trackEvent(...trackArguments),
}));

import { countAccountProblem } from '../../src/main/accounts/account-report';

afterEach(() => {
  trackEvent.mockClear();
  vi.restoreAllMocks();
});

describe('countAccountProblem', () => {
  // What the team loses if it goes: the count of reads the OS caused, which stands in for the
  // report it replaces and is the only way to see them.
  it('sends one app_error event naming the source, the reason, the problem, the agent and the platform', () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);

    countAccountProblem('usage-read-empty', 'test-agent', 'run_timed_out_host_not_scheduled');

    expect(trackEvent).toHaveBeenCalledTimes(1);
    const [eventName, properties] = trackEvent.mock.calls[0];
    expect(eventName).toBe('app_error');
    expect(properties).toMatchObject({
      source: 'agent_accounts',
      reason: 'run_timed_out_host_not_scheduled',
      account_problem: 'usage-read-empty',
      agent: 'test-agent',
      platform: process.platform,
    });
  });

  it.each([
    ['cli_too_old', 'A usage read was skipped on an agent CLI too old for the flags it needs'],
    ['cache_stale_plan_refused', 'A stale usage read on an account whose plan check found it refused'],
    ['outside_sign_in_while_away', 'An agent home took a listed login while the app was away and no Kangentic sign-in ran'],
    ['run_timed_out_host_not_scheduled', 'An agent account read timed out while the OS did not run the pty host'],
  ] as const)('sends %s with its own fixed message', (reason, message) => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);

    countAccountProblem('usage-read-empty', 'test-agent', reason);

    const [eventName, properties] = trackEvent.mock.calls[0];
    expect(eventName).toBe('app_error');
    expect(properties).toMatchObject({ source: 'agent_accounts', reason, message });
  });
});
