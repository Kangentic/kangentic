/**
 * Background runs follow the account list (task #1278). The Automation agent's naming run used to
 * start the CLI with no account variables, so it always ran on the agent's own login: with that
 * login refused or full, every terminal name, condition check and commit draft failed while the
 * sessions ran fine on another account. A naming call now runs with the top account's home
 * variable, and a key-file agent keeps its own login.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const accountServiceMock = vi.hoisted(() => ({
  service: null as { checkPlanWhenInDoubt: (accountId: string, cause: 'failed-run' | 'stale-usage') => Promise<void> | void } | null,
}));
vi.mock('../../src/main/accounts/account-service', () => ({ getAccountService: () => accountServiceMock.service }));

import {
  noteBackgroundRunFailed,
  resetAutomationAgentCacheForTests,
  resolveAutomationAgent,
  runNamingCall,
  type AutomationAgentDeps,
} from '../../src/main/automations/automation-agent';
import type { AgentAdapter, SummarizeOptions } from '../../src/main/agent/agent-adapter';
import type { AppConfig } from '../../src/shared/types';

vi.mock('../../src/main/agent/shared/answer-run-directory', () => ({
  ensureAnswerHomeDirectory: async () => '/mock/answer-home',
  withAnswerRunDirectory: async (work: (directory: string) => Promise<unknown>) => work('/mock/answer-run'),
}));

const TOP_ACCOUNT = { id: 'account-2', env: { CLAUDE_CONFIG_DIR: '/mock/accounts/claude/2' } };

function fixture(accountsKind: 'folder' | 'key-file') {
  const summarize = vi.fn(async (_prompt: string, _cliPath: string, _cwd: string, _options?: SummarizeOptions) => 'A terminal name');
  const adapter = {
    name: 'fake-agent',
    displayName: 'Fake Agent',
    accounts: { kind: accountsKind },
    answerCapabilities: { streaming: false, search: false, model: true, effort: false },
    detect: async () => ({ found: true, path: '/mock/fake-agent' }),
    // An Automation agent must answer checks to be chosen at all (`answerSetupGap`).
    answerFromContext: async () => 'C1: yes',
    summarize,
  } as unknown as AgentAdapter;
  const resolveAccount = vi.fn(async () => TOP_ACCOUNT);
  const deps: AutomationAgentDeps = {
    loadConfig: () => ({ automation: { agent: 'fake-agent', model: 'fake-model', effort: null }, agent: { cliPaths: {} } }) as unknown as AppConfig,
    listAgents: async () => [{ name: 'fake-agent', adapter }],
    resolveAccount,
  };
  return { deps, summarize, resolveAccount };
}

describe('a background naming run', () => {
  beforeEach(() => {
    resetAutomationAgentCacheForTests();
    accountServiceMock.service = null;
  });

  it('runs with the top account\'s home variable', async () => {
    const { deps, summarize, resolveAccount } = fixture('folder');
    const resolved = await resolveAutomationAgent(deps, 'naming');
    if (!resolved.ok) throw new Error(resolved.reason);
    // With the CLI's path, so a CLI in a WSL distro can be kept on its one login.
    expect(resolveAccount).toHaveBeenCalledWith('fake-agent', '/mock/fake-agent');
    expect(await runNamingCall(resolved, 'Name this terminal', undefined, { projectId: null, job: 'terminal_name', taskId: null })).toBe('A terminal name');
    expect(summarize.mock.calls[0][3]?.accountEnv).toEqual(TOP_ACCOUNT.env);
  });

  it('keeps a key-file agent on its own login: a key file\'s variables are keys', async () => {
    const { deps, summarize, resolveAccount } = fixture('key-file');
    const resolved = await resolveAutomationAgent(deps, 'naming');
    if (!resolved.ok) throw new Error(resolved.reason);
    expect(resolved.account).toBeNull();
    await runNamingCall(resolved, 'Name this terminal', undefined, { projectId: null, job: 'terminal_name', taskId: null });
    expect(resolveAccount).not.toHaveBeenCalled();
    expect(summarize.mock.calls[0][3]?.accountEnv).toBeUndefined();
  });

  it('asks the account service for one check turn on the account when the naming run fails, and still rejects', async () => {
    const checkPlanWhenInDoubt = vi.fn();
    accountServiceMock.service = { checkPlanWhenInDoubt };
    const { deps, summarize } = fixture('folder');
    summarize.mockRejectedValueOnce(new Error('Claude Code can\'t use your subscription'));
    const resolved = await resolveAutomationAgent(deps, 'naming');
    if (!resolved.ok) throw new Error(resolved.reason);

    await expect(runNamingCall(resolved, 'Name this terminal', undefined, { projectId: null, job: 'terminal_name', taskId: null }))
      .rejects.toThrow('can\'t use your subscription');

    expect(checkPlanWhenInDoubt).toHaveBeenCalledTimes(1);
    expect(checkPlanWhenInDoubt).toHaveBeenCalledWith(TOP_ACCOUNT.id, 'failed-run');
  });

  it('asks for no check turn when a naming run on the agent\'s own login fails', async () => {
    const checkPlanWhenInDoubt = vi.fn();
    accountServiceMock.service = { checkPlanWhenInDoubt };
    const { deps, summarize } = fixture('key-file');
    summarize.mockRejectedValueOnce(new Error('exit 1'));
    const resolved = await resolveAutomationAgent(deps, 'naming');
    if (!resolved.ok) throw new Error(resolved.reason);

    await expect(runNamingCall(resolved, 'Name this terminal', undefined, { projectId: null, job: 'terminal_name', taskId: null })).rejects.toThrow('exit 1');

    expect(checkPlanWhenInDoubt).not.toHaveBeenCalled();
  });
});

describe('noteBackgroundRunFailed', () => {
  const checkPlanWhenInDoubt = vi.fn();

  beforeEach(() => {
    checkPlanWhenInDoubt.mockReset();
    accountServiceMock.service = { checkPlanWhenInDoubt };
  });

  it('asks the account service for one check turn on the account a plain failure ran on', () => {
    noteBackgroundRunFailed(TOP_ACCOUNT, new Error('exit 1'));
    expect(checkPlanWhenInDoubt).toHaveBeenCalledTimes(1);
    expect(checkPlanWhenInDoubt).toHaveBeenCalledWith('account-2', 'failed-run');
  });

  it('asks for nothing when the run was on the agent\'s own login', () => {
    noteBackgroundRunFailed(null, new Error('exit 1'));
    expect(checkPlanWhenInDoubt).not.toHaveBeenCalled();
  });

  it('asks for nothing when the run was stopped by a DOMException abort', () => {
    noteBackgroundRunFailed(TOP_ACCOUNT, new DOMException('The operation was aborted', 'AbortError'));
    expect(checkPlanWhenInDoubt).not.toHaveBeenCalled();
  });

  it('asks for nothing when the run was stopped by an Error named AbortError', () => {
    const stopped = new Error('The operation was aborted');
    stopped.name = 'AbortError';
    noteBackgroundRunFailed(TOP_ACCOUNT, stopped);
    expect(checkPlanWhenInDoubt).not.toHaveBeenCalled();
  });

  it('does not throw when no account service is running', () => {
    accountServiceMock.service = null;
    expect(() => noteBackgroundRunFailed(TOP_ACCOUNT, new Error('exit 1'))).not.toThrow();
  });
});
