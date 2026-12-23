/**
 * Background runs follow the account list (task #1278). A name, a Condition check, a draft and an
 * answer used to start the CLI with no account variables, so a refused or full account #1 failed
 * every one of them while sessions ran fine on another account. These pin what the owner loses if
 * any of it goes: the pick of the top account with room (and that it never waits on a usage read),
 * the account's variables reaching Claude's run (never a CLI in a WSL distro, never over the
 * stored-login fallback), the Condition check passing its account through and asking for one check
 * turn on a failure, and a warm answer session being keyed by its account.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunCliPrintOptions } from '../../src/main/agent/shared/cli-print';
import type { StdinJsonSessionOptions } from '../../src/main/agent/shared/answer-session/stdin-json-session';
import type { CliTarget } from '../../src/main/agent/shared/cli-target';
import type { AgentAdapter } from '../../src/main/agent/agent-adapter';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import type { AppConfig } from '../../src/shared/types';

const mocks = vi.hoisted(() => ({
  summarize: vi.fn(async (_options: RunCliPrintOptions): Promise<string> => 'A name'),
  answer: vi.fn(async (_options: RunCliPrintOptions): Promise<string> => 'yes'),
  session: vi.fn(),
  cliTarget: null as unknown,
  /** When set, stands in for `resolveBackgroundRunAccount` (the answer-run cases). */
  resolveBackgroundRunAccount: null as null | ((agent: string, cliPath: string) => Promise<{ id: string; env: Record<string, string> } | null>),
  registry: new Map<string, unknown>(),
}));

vi.mock('../../src/main/agent/shared/auto-name', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/agent/shared/auto-name')>();
  return { ...actual, runCliPrintSummarize: mocks.summarize };
});
vi.mock('../../src/main/agent/shared/cli-answer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/agent/shared/cli-answer')>();
  return { ...actual, runCliPrintAnswer: mocks.answer };
});
vi.mock('../../src/main/agent/shared/answer-session/stdin-json-session', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/agent/shared/answer-session/stdin-json-session')>();
  return { ...actual, openStdinJsonSession: mocks.session };
});
vi.mock('../../src/main/agent/shared/kangentic-mcp-server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/agent/shared/kangentic-mcp-server')>();
  return { ...actual, startRunMcpRelay: () => () => undefined };
});
vi.mock('../../src/main/agent/shared/cli-target', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/agent/shared/cli-target')>();
  return { ...actual, resolveCliTarget: async () => mocks.cliTarget, peekCliTarget: () => mocks.cliTarget };
});
vi.mock('../../src/main/agent/shared/answer-run-directory', () => ({
  ensureAnswerHomeDirectory: async () => '/mock/answer-home',
  withAnswerRunDirectory: async (work: (directory: string) => Promise<unknown>) => work('/mock/answer-run'),
}));
vi.mock('../../src/main/agent/agent-registry', () => ({
  agentRegistry: {
    list: () => [...mocks.registry.keys()],
    get: (name: string) => mocks.registry.get(name),
  },
}));
vi.mock('../../src/main/accounts/account-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/accounts/account-service')>();
  return {
    ...actual,
    resolveBackgroundRunAccount: (agent: string, cliPath: string) => (mocks.resolveBackgroundRunAccount
      ? mocks.resolveBackgroundRunAccount(agent, cliPath)
      : actual.resolveBackgroundRunAccount(agent, cliPath)),
  };
});

import { ClaudeAdapter } from '../../src/main/agent/adapters/claude/claude-adapter';
import {
  AccountService,
  resolveBackgroundRunAccount,
  resolveSpawnAccount,
  setAccountService,
  type AccountServiceDependencies,
} from '../../src/main/accounts/account-service';
import type { AccountIdentity, FolderAccountSupport } from '../../src/main/accounts/account-support';
import { checkAutomationConditions } from '../../src/main/automations/condition-check/condition-check';
import { resetAutomationAgentCacheForTests } from '../../src/main/automations/automation-agent';
import { resolveAnswerRun } from '../../src/main/retrieval/answer-run';
import { runGlobalMigrations } from '../../src/main/db/migrations/global-schema';
import { AgentAccountRepository } from '../../src/main/db/repositories/agent-account-repository';
import type { AgentAccount, AgentAccountsConfig } from '../../src/shared/agent/agent-accounts';

const NOW_MS = 1_800_000_000_000;
const NOW = NOW_MS / 1000;
const AGENT = 'test-agent';
const CLI_PATH = '/mock/bin/test-agent';

describe('resolveBackgroundRunAccount', () => {
  let root: string;
  let home: string;
  let database: Database.Database;
  let repository: AgentAccountRepository;
  let config: AgentAccountsConfig;
  let reports: Array<Parameters<NonNullable<AccountServiceDependencies['reportProblem']>>>;
  let usesRemoteTarget: ReturnType<typeof vi.fn>;
  let readBeforeRanking: ReturnType<typeof vi.fn>;
  let warn: ReturnType<typeof vi.spyOn>;

  const identity: AccountIdentity = { signedIn: true, email: 'owner@example.com', plan: 'Max', hasSubscription: true };

  function folderSupport(): FolderAccountSupport {
    return {
      kind: 'folder',
      accountEnv: (accountFolder) => ({ TEST_AGENT_HOME: accountFolder }),
      homeEnvVars: ['TEST_AGENT_HOME'],
      defaultHome: () => home,
      loginArgs: ['login'],
      sharedEntries: [],
      identify: async () => identity,
      readIdleUsage: async () => [],
      overridingCredentialEnvVars: [],
    };
  }

  function buildService(): AccountService {
    const adapter = { name: AGENT, accounts: folderSupport() } as unknown as AgentAdapter;
    const keyAdapter = { name: 'key-agent', accounts: { kind: 'key-file' } } as unknown as AgentAdapter;
    const adapters = [adapter, keyAdapter];
    return new AccountService({
      repository,
      getAdapter: (agent) => adapters.find((candidate) => candidate.name === agent),
      listAdapters: () => adapters,
      configDir: path.join(root, 'config'),
      readConfig: () => config,
      writeConfig: (next) => { config = next; },
      reportProblem: (...reportArguments) => { reports.push(reportArguments); },
      resolveCliPath: async () => CLI_PATH,
      usesRemoteTarget,
      readBeforeRanking,
      now: () => NOW_MS,
    });
  }

  /** The agent's own login (account #1) and a folder account, both signed in. The folder account's week resets first, so Automatic puts it on top. */
  function seedTwoAccounts(accountService: AccountService): { own: AgentAccount; other: AgentAccount } {
    const own = accountService.ensureDefaultAccount(AGENT)!;
    repository.updateIdentity(own.id, { email: 'owner@example.com', orgId: null, plan: 'Max', status: 'ok' });
    const folderPath = path.join(root, 'config', 'accounts', AGENT, '2');
    fs.mkdirSync(folderPath, { recursive: true });
    const other = repository.insert({ agent: AGENT, kind: 'folder', folderPath, email: 'work@example.com', plan: 'Max' });
    repository.updateUsage(own.id, [{ id: 'seven-day', label: '7d weekly', iconKind: 'period', usedPercentage: 1, resetsAt: NOW + 5 * 86_400, windowDurationSeconds: 604_800 }]);
    repository.updateUsage(other.id, [{ id: 'seven-day', label: '7d weekly', iconKind: 'period', usedPercentage: 0, resetsAt: NOW + 86_400, windowDurationSeconds: 604_800 }]);
    return { own: repository.getById(own.id)!, other: repository.getById(other.id)! };
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-background-run-'));
    home = path.join(root, 'home');
    fs.mkdirSync(home, { recursive: true });
    database = new Database(':memory:');
    runGlobalMigrations(database);
    repository = new AgentAccountRepository(() => database);
    config = { orderMode: 'automatic', autoSwitchAtLimit: true };
    reports = [];
    usesRemoteTarget = vi.fn(async () => false);
    readBeforeRanking = vi.fn(async () => undefined);
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    mocks.resolveBackgroundRunAccount = null;
  });

  afterEach(() => {
    setAccountService(null);
    warn.mockRestore();
    database.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('puts a run on the top account with room, with the variables that select it', async () => {
    const accountService = buildService();
    const { other } = seedTwoAccounts(accountService);
    setAccountService(accountService);

    expect(await resolveBackgroundRunAccount(AGENT, CLI_PATH)).toEqual({
      id: other.id,
      env: { TEST_AGENT_HOME: other.folderPath },
    });
  });

  it('keeps an agent whose accounts are not folders on its own login, and resolves nothing', async () => {
    const accountService = buildService();
    seedTwoAccounts(accountService);
    setAccountService(accountService);
    const resolveForSpawn = vi.spyOn(accountService, 'resolveForSpawn');

    expect(await resolveBackgroundRunAccount('key-agent', CLI_PATH)).toBeNull();
    expect(await resolveBackgroundRunAccount('no-such-agent', CLI_PATH)).toBeNull();
    expect(resolveForSpawn).not.toHaveBeenCalled();
  });

  it('keeps a CLI in a WSL distro on its one login, and resolves nothing', async () => {
    const accountService = buildService();
    seedTwoAccounts(accountService);
    setAccountService(accountService);
    usesRemoteTarget.mockResolvedValue(true);
    const resolveForSpawn = vi.spyOn(accountService, 'resolveForSpawn');

    expect(await resolveBackgroundRunAccount(AGENT, '//wsl.localhost/Ubuntu/usr/bin/test-agent')).toBeNull();
    // Asked about that CLI's own path, not the agent's default one.
    expect(usesRemoteTarget).toHaveBeenCalledWith(AGENT, '//wsl.localhost/Ubuntu/usr/bin/test-agent');
    expect(resolveForSpawn).not.toHaveBeenCalled();
  });

  it('returns nothing when no account service runs', async () => {
    setAccountService(null);
    expect(await resolveBackgroundRunAccount(AGENT, CLI_PATH)).toBeNull();
  });

  it('never waits on a usage read, while a session\'s spawn does', async () => {
    const accountService = buildService();
    seedTwoAccounts(accountService);
    setAccountService(accountService);

    await resolveBackgroundRunAccount(AGENT, CLI_PATH);
    expect(readBeforeRanking).not.toHaveBeenCalled();

    await resolveSpawnAccount(AGENT);
    expect(readBeforeRanking).toHaveBeenCalledTimes(1);
  });

  it('reports a lookup that threw as an unresolved account and keeps the run on the agent\'s own login', async () => {
    const accountService = buildService();
    seedTwoAccounts(accountService);
    setAccountService(accountService);
    const failure = new Error('the folder cannot be read');
    vi.spyOn(accountService, 'resolveForSpawn').mockRejectedValue(failure);

    expect(await resolveBackgroundRunAccount(AGENT, CLI_PATH)).toBeNull();
    // A session's spawn reports the same way. The reason keys the report's once-per-run latch, so
    // without it this would hide the later report that carries each account's status.
    expect(await resolveSpawnAccount(AGENT)).toBeNull();

    const report = ['spawn-account-unresolved', AGENT, { threw: true, reason: 'resolve-threw' }, failure, undefined];
    expect(reports).toEqual([report, report]);
  });
});

describe('Claude\'s headless runs carry the account the caller resolved', () => {
  const ACCOUNT_ENV = { CLAUDE_CONFIG_DIR: '/mock/accounts/claude/2' };
  const REFUSAL = 'Invalid API key · Fix external API key';
  /** What a CLI in a WSL distro resolves to: its one login, and no account folder reaches it. */
  const WSL_TARGET = {
    kind: 'wsl',
    distro: 'Ubuntu',
    facts: { distro: 'Ubuntu', homeLinux: '/home/dev', homeUnc: '\\\\wsl.localhost\\Ubuntu\\home\\dev', uncRoot: '\\\\wsl.localhost\\Ubuntu', interactivePath: '/usr/bin', env: {}, networkingMode: 'nat' },
  } as unknown as CliTarget;

  let sessionDirectory: string;

  beforeEach(() => {
    mocks.summarize.mockReset();
    mocks.summarize.mockResolvedValue('A name');
    mocks.answer.mockReset();
    mocks.answer.mockResolvedValue('yes');
    mocks.session.mockReset();
    mocks.session.mockReturnValue({ exited: Promise.resolve() });
    mocks.cliTarget = null;
    vi.stubEnv('ANTHROPIC_API_KEY', undefined);
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', undefined);
    vi.stubEnv('ANTHROPIC_BASE_URL', undefined);
    sessionDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-background-session-'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    mocks.cliTarget = null;
    fs.rmSync(sessionDirectory, { recursive: true, force: true });
  });

  it('summarize runs with the account\'s variables', async () => {
    await new ClaudeAdapter().summarize('name this', '/mock/bin/claude', '/mock/answer-home', { accountEnv: ACCOUNT_ENV });
    expect(mocks.summarize.mock.calls[0][0].env).toMatchObject(ACCOUNT_ENV);
  });

  it('summarize leaves the account\'s variables out for a CLI in a WSL distro', async () => {
    mocks.cliTarget = WSL_TARGET;
    await new ClaudeAdapter().summarize('name this', '/mock/bin/claude', '/mock/answer-home', { accountEnv: ACCOUNT_ENV });
    expect(mocks.summarize.mock.calls[0][0].env).not.toHaveProperty('CLAUDE_CONFIG_DIR');
  });

  it('answerFromContext runs with the account\'s variables', async () => {
    await new ClaudeAdapter().answerFromContext('a prompt', '/mock/bin/claude', '/mock/answer-home', 'small', { accountEnv: ACCOUNT_ENV });
    expect(mocks.answer.mock.calls[0][0].env).toMatchObject(ACCOUNT_ENV);
  });

  it('answerFromContext leaves the account\'s variables out for a CLI in a WSL distro', async () => {
    mocks.cliTarget = WSL_TARGET;
    await new ClaudeAdapter().answerFromContext('a prompt', '/mock/bin/claude', '/mock/answer-home', 'small', { accountEnv: ACCOUNT_ENV });
    expect(mocks.answer.mock.calls[0][0].env).not.toHaveProperty('CLAUDE_CONFIG_DIR');
  });

  it('answerFromContext keeps an unset credential unset over the account\'s variables on the stored-login run', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-stale');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      mocks.answer.mockRejectedValueOnce(new Error(REFUSAL));
      mocks.answer.mockResolvedValueOnce('yes');

      await new ClaudeAdapter().answerFromContext('a prompt', '/mock/bin/claude', '/mock/answer-home', 'small', {
        accountEnv: { ...ACCOUNT_ENV, ANTHROPIC_API_KEY: 'sk-from-the-account' },
      });

      expect(mocks.answer).toHaveBeenCalledTimes(2);
      expect(mocks.answer.mock.calls[0][0].env).toMatchObject({ ...ACCOUNT_ENV, ANTHROPIC_API_KEY: 'sk-from-the-account' });
      const second = mocks.answer.mock.calls[1][0].env ?? {};
      expect(second.CLAUDE_CONFIG_DIR).toBe(ACCOUNT_ENV.CLAUDE_CONFIG_DIR);
      expect(Object.keys(second)).toContain('ANTHROPIC_API_KEY');
      expect(second.ANTHROPIC_API_KEY).toBeUndefined();
    } finally {
      warn.mockRestore();
    }
  });

  it('summarize keeps an unset credential unset over the account\'s variables on the stored-login run', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-stale');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      mocks.summarize.mockRejectedValueOnce(new Error(REFUSAL));
      mocks.summarize.mockResolvedValueOnce('A name');

      await new ClaudeAdapter().summarize('name this', '/mock/bin/claude', '/mock/answer-home', {
        accountEnv: { ...ACCOUNT_ENV, ANTHROPIC_API_KEY: 'sk-from-the-account' },
      });

      const second = mocks.summarize.mock.calls[1][0].env ?? {};
      expect(second.CLAUDE_CONFIG_DIR).toBe(ACCOUNT_ENV.CLAUDE_CONFIG_DIR);
      expect(Object.keys(second)).toContain('ANTHROPIC_API_KEY');
      expect(second.ANTHROPIC_API_KEY).toBeUndefined();
    } finally {
      warn.mockRestore();
    }
  });

  it('a warm answer session starts with the account\'s variables', () => {
    new ClaudeAdapter().openAnswerSession({
      cliPath: '/mock/bin/claude',
      cwd: '/mock/answer-home',
      runDirectory: sessionDirectory,
      model: 'small',
      effort: 'low',
      retrieval: undefined,
      accountEnv: ACCOUNT_ENV,
    });
    expect((mocks.session.mock.calls[0][0] as StdinJsonSessionOptions).env).toMatchObject(ACCOUNT_ENV);
  });

  it('a warm answer session leaves the account\'s variables out for a CLI in a WSL distro', () => {
    mocks.cliTarget = WSL_TARGET;
    new ClaudeAdapter().openAnswerSession({
      cliPath: '/mock/bin/claude',
      cwd: '/mock/answer-home',
      runDirectory: sessionDirectory,
      model: 'small',
      effort: 'low',
      retrieval: undefined,
      accountEnv: ACCOUNT_ENV,
    });
    expect((mocks.session.mock.calls[0][0] as StdinJsonSessionOptions).env).not.toHaveProperty('CLAUDE_CONFIG_DIR');
  });
});

describe('a Condition check on an account', () => {
  const ACCOUNT = { id: 'account-2', env: { CLAUDE_CONFIG_DIR: '/mock/accounts/claude/2' } };
  const PROMPT_INPUT = {
    task: { title: 'Usage budgets', description: '', labels: [], prUrl: null, prState: null, prMergeReadiness: null },
    column: 'Code Review',
    trigger: 'turn_end' as const,
    move: null,
    agentReply: 'Verdict: Clean.',
    rows: [{ automationId: 'clean', name: 'Clean', condition: 'The review is clean' }],
  };
  let answerFromContext: ReturnType<typeof vi.fn>;
  let checkPlanWhenInDoubt: ReturnType<typeof vi.fn>;
  let warn: ReturnType<typeof vi.spyOn>;

  function deps(): Parameters<typeof checkAutomationConditions>[0] {
    const adapter = {
      name: 'fake-agent',
      displayName: 'Fake Agent',
      accounts: { kind: 'folder' },
      answerCapabilities: { streaming: false, search: false, model: false, effort: false },
      detect: async () => ({ found: true, path: '/mock/fake-agent' }),
      answerFromContext,
    } as unknown as AgentAdapter;
    return {
      loadConfig: () => ({ automation: { agent: 'fake-agent', model: null, effort: null }, agent: { cliPaths: {} } }) as unknown as AppConfig,
      listAgents: async () => [{ name: 'fake-agent', adapter }],
      resolveAccount: async () => ACCOUNT,
    };
  }

  beforeEach(() => {
    resetAutomationAgentCacheForTests();
    answerFromContext = vi.fn(async () => 'C1: yes - fine');
    checkPlanWhenInDoubt = vi.fn();
    setAccountService({ checkPlanWhenInDoubt } as unknown as AccountService);
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    setAccountService(null);
    warn.mockRestore();
  });

  it('asks the agent on the account\'s variables', async () => {
    const outcome = await checkAutomationConditions(deps(), PROMPT_INPUT);

    expect(outcome.ok).toBe(true);
    expect(answerFromContext).toHaveBeenCalledTimes(1);
    expect(answerFromContext.mock.calls[0][4]).toMatchObject({ accountEnv: ACCOUNT.env });
    expect(checkPlanWhenInDoubt).not.toHaveBeenCalled();
  });

  it('asks the account service for one check turn on the account when the agent fails, and reports the failure', async () => {
    answerFromContext.mockRejectedValue(new Error('CLI exited 1'));

    const outcome = await checkAutomationConditions(deps(), PROMPT_INPUT);

    expect(outcome).toMatchObject({ ok: false, cause: 'failed' });
    expect(checkPlanWhenInDoubt).toHaveBeenCalledTimes(1);
    expect(checkPlanWhenInDoubt).toHaveBeenCalledWith('account-2', 'failed-run');
  });
});

describe('an answer run\'s warm session key', () => {
  const AGENT_NAME = 'fake-agent';

  function context(): IpcContext {
    return {
      configManager: {
        load: () => ({ knowledgeGraph: { agent: AGENT_NAME, model: 'small', effort: null }, agent: { cliPaths: {} } }),
        getEffectiveConfig: () => ({ agent: { cliPaths: {} } }),
      },
      projectRepo: { getById: () => ({ path: '/mock/project' }) },
      mcpServerHandle: null,
    } as unknown as IpcContext;
  }

  beforeEach(() => {
    mocks.registry.clear();
    mocks.registry.set(AGENT_NAME, {
      name: AGENT_NAME,
      displayName: 'Fake Agent',
      answerCapabilities: { streaming: false, search: false, model: true, effort: false },
      detect: async () => ({ found: true, path: '/mock/fake-agent' }),
      answerFromContext: async () => 'answer',
    });
  });

  afterEach(() => {
    mocks.registry.clear();
    mocks.resolveBackgroundRunAccount = null;
  });

  async function sessionKeyOn(account: { id: string; env: Record<string, string> } | null): Promise<string> {
    mocks.resolveBackgroundRunAccount = async () => account;
    const resolution = await resolveAnswerRun(context(), 'project-1', 'chat-1');
    if (!resolution.ok) throw new Error(resolution.failure.reason);
    expect(resolution.run.account).toEqual(account);
    return resolution.run.sessionKey;
  }

  it('differs between two accounts, so another account is another warm session', async () => {
    const first = await sessionKeyOn({ id: 'account-1', env: {} });
    const second = await sessionKeyOn({ id: 'account-2', env: { CLAUDE_CONFIG_DIR: '/mock/accounts/claude/2' } });
    expect(first).not.toBe(second);
  });

  it('is the same for the same account, and differs from the agent\'s own login', async () => {
    const account = { id: 'account-2', env: { CLAUDE_CONFIG_DIR: '/mock/accounts/claude/2' } };
    expect(await sessionKeyOn(account)).toBe(await sessionKeyOn(account));
    expect(await sessionKeyOn(account)).not.toBe(await sessionKeyOn(null));
  });
});
