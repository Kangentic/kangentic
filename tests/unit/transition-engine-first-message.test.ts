/**
 * What a fresh spawn opens on: the column's first message
 * (`SpawnOverrides.firstMessage`) or the default task template, and what a
 * handoff / setup-note prefix does to it.
 *
 * A first message that is a slash command only runs as the prompt's first word,
 * so the prefix is left off it, and an early agent the prefix would have cost
 * its adoption is still adopted. Everything the engine touches is a stub; the
 * assertions read the prompt the adapter's `buildCommand` received (a fresh
 * launch), or the opening handed back to be typed (an adopted early agent).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { TransitionEngine } from '../../src/main/transition-engine/transition-engine';
import type { EarlyAgentHandle } from '../../src/main/transition-engine/early-agent';
import { DEFAULT_SPAWN_PROMPT_TEMPLATE } from '../../src/shared/templates/task-template-vars';

const mockAdapter = {
  name: 'claude',
  displayName: 'Claude',
  sessionType: 'claude_agent',
  supportsCallerSessionId: true,
  defaultPermission: 'default',
  resumePromptDelivery: 'command-line',
  firstPromptMayBeTyped: vi.fn(() => true),
  detect: vi.fn(async () => ({ found: true, path: '/usr/bin/claude', version: '1.0.0' })),
  ensureTrust: vi.fn(async () => {}),
  buildCommand: vi.fn((options: { prompt?: string }) => `claude ${options.prompt ?? ''}`.trim()),
  getExitSequence: vi.fn(() => ['\x03']),
};

vi.mock('../../src/main/agent/agent-registry', () => ({
  agentRegistry: {
    get: vi.fn(() => mockAdapter),
    getOrThrow: vi.fn(() => mockAdapter),
    list: vi.fn(() => ['claude']),
  },
}));

vi.mock('../../src/main/agent/shared/shim-launch', () => ({
  resolveShimLaunch: vi.fn(async (input: { agentPath: string; prompt: string | undefined }) => ({
    agentPath: input.agentPath,
    prompt: input.prompt,
    strategy: 'unchanged' as const,
  })),
}));

vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs')>();
  const mocked = { ...original, mkdirSync: vi.fn() };
  return { ...mocked, default: mocked };
});

interface SpawnInput {
  id: string;
  command: string;
  hiddenUntilAdopted?: boolean;
}

function makeSessionManager() {
  const hidden = new Set<string>();
  const spawned: SpawnInput[] = [];
  return {
    spawned,
    spawn: vi.fn(async (input: SpawnInput) => {
      spawned.push(input);
      if (input.hiddenUntilAdopted) hidden.add(input.id);
      return { id: input.id, status: 'running' };
    }),
    getShell: vi.fn(async () => 'bash'),
    getFreeAgentSlots: vi.fn(() => 4),
    columnBlocks: vi.fn(() => false),
    hasSessionForTask: vi.fn(() => false),
    isHiddenUntilAdopted: vi.fn((sessionId: string) => hidden.has(sessionId)),
    adoptSession: vi.fn((sessionId: string) => hidden.delete(sessionId)),
    getSession: vi.fn((sessionId: string) => (spawned.some((input) => input.id === sessionId) ? { id: sessionId, agentSessionId: null } : undefined)),
    awaitAltScreen: vi.fn(async () => true),
    markIdleAuthoritative: vi.fn(),
    kill: vi.fn(),
    awaitExit: vi.fn(async () => {}),
    remove: vi.fn((sessionId: string) => { hidden.delete(sessionId); }),
  };
}

function makeSessionRepo() {
  return {
    getLatestForTaskByTypeAndIsolation: vi.fn(() => null),
    listForTaskNewestFirst: vi.fn(() => []),
    insert: vi.fn(),
    updateAppliedSettings: vi.fn(),
    compareAndUpdateStatus: vi.fn(() => true),
  };
}

function makeEngine(sessionManager: ReturnType<typeof makeSessionManager>) {
  const taskRepo = { update: vi.fn(), getById: vi.fn(() => null) };
  return new TransitionEngine(
    sessionManager as never,
    { submitKeystrokes: vi.fn() } as never,
    taskRepo as never,
    () => ({
      permissionMode: 'default',
      projectPath: '/some/project',
      projectId: 'project-1',
      projectName: 'Project',
      gitConfig: { defaultBaseBranch: 'main' } as never,
      defaultAgent: 'claude',
      cliPathOverrides: {},
      executionServers: {},
      execution: {},
      launchOptions: {},
    }),
    makeSessionRepo() as never,
    { getPathsForTask: vi.fn(() => []) } as never,
  );
}

const WORKTREE = '/some/project/.kangentic/worktrees/7';
const SETUP_NOTE = 'Setup is still running.';
const SLASH_FIRST_MESSAGE = '/opsx-apply {{title}}';
const PLAIN_FIRST_MESSAGE = 'Please work on {{title}}';

function makeTask(overrides: Record<string, unknown> = {}) {
  return {
    id: 'task-1',
    display_id: 7,
    title: 'Fix login flow',
    description: 'Make the login form submit on Enter.',
    session_id: null,
    worktree_path: null,
    branch_name: null,
    agent: null,
    permission_mode: null,
    ...overrides,
  };
}

/** The prompt the fresh launch handed the adapter's command builder. */
function builtPrompt(): string | undefined {
  const lastCall = mockAdapter.buildCommand.mock.calls.at(-1);
  return (lastCall?.[0] as { prompt?: string } | undefined)?.prompt;
}

async function freshSpawn(options: {
  skipPromptTemplate?: boolean;
  handoffPromptPrefix?: string;
  spawnOverrides?: { firstMessage?: string; earlyAgent?: EarlyAgentHandle };
}) {
  const sessionManager = makeSessionManager();
  const engine = makeEngine(sessionManager);
  const outcome = await engine.resumeSuspendedSession(
    makeTask({ worktree_path: WORKTREE }) as never,
    null,
    options.skipPromptTemplate ?? false,
    undefined,
    undefined,
    'claude',
    options.handoffPromptPrefix,
    options.spawnOverrides,
  );
  return { engine, sessionManager, outcome };
}

describe('a fresh spawn opens on the first message', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAdapter.firstPromptMayBeTyped = vi.fn(() => true);
  });

  it('opens on the column first message, interpolated, not on the default task template', async () => {
    await freshSpawn({ spawnOverrides: { firstMessage: SLASH_FIRST_MESSAGE } });

    const prompt = builtPrompt();
    expect(prompt?.startsWith('/opsx-apply')).toBe(true);
    expect(prompt).toContain('Fix login flow');
    expect(prompt).not.toContain('{{title}}');
    // The default template is the task XML envelope.
    expect(prompt).not.toContain('<task');
  });

  it('opens on the default task template when no first message is set', async () => {
    expect(DEFAULT_SPAWN_PROMPT_TEMPLATE).toContain('{{task_xml}}');
    await freshSpawn({});

    const prompt = builtPrompt();
    expect(prompt).toContain('Fix login flow');
    expect(prompt).toContain('Make the login form submit on Enter.');
    expect(prompt?.startsWith('/')).toBe(false);
  });

  it('sends no template when the caller skips it and carries no message', async () => {
    await freshSpawn({ skipPromptTemplate: true, spawnOverrides: { firstMessage: SLASH_FIRST_MESSAGE } });

    expect(builtPrompt()).toBeUndefined();
  });
});

describe('a prompt prefix on a fresh spawn', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAdapter.firstPromptMayBeTyped = vi.fn(() => true);
  });

  it('is left off a first message that is a slash command, so the command stays the first word', async () => {
    await freshSpawn({ handoffPromptPrefix: SETUP_NOTE, spawnOverrides: { firstMessage: SLASH_FIRST_MESSAGE } });

    const prompt = builtPrompt();
    expect(prompt?.startsWith('/opsx-apply')).toBe(true);
    expect(prompt).not.toContain(SETUP_NOTE);
  });

  it('leads a first message that is not a slash command, then a blank line, then the template', async () => {
    await freshSpawn({ handoffPromptPrefix: SETUP_NOTE, spawnOverrides: { firstMessage: PLAIN_FIRST_MESSAGE } });

    expect(builtPrompt()).toBe(`${SETUP_NOTE}\n\nPlease work on Fix login flow`);
  });
});

describe('a prompt prefix and an early agent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAdapter.firstPromptMayBeTyped = vi.fn(() => true);
  });

  async function launchEarly(sessionManager: ReturnType<typeof makeSessionManager>) {
    const engine = makeEngine(sessionManager);
    const handle = await engine.launchEarlyAgent({
      task: makeTask() as never, worktreePath: WORKTREE, agentOverride: 'claude',
    });
    expect(handle).not.toBeNull();
    sessionManager.spawn.mockClear();
    mockAdapter.buildCommand.mockClear();
    return { engine, handle: handle as EarlyAgentHandle };
  }

  it('still adopts the early agent when the first message is a slash command, and types the command alone', async () => {
    const sessionManager = makeSessionManager();
    const { engine, handle } = await launchEarly(sessionManager);
    const discardSpy = vi.spyOn(handle, 'discard');

    const outcome = await engine.resumeSuspendedSession(
      makeTask({ worktree_path: WORKTREE }) as never, null, false, undefined, undefined, 'claude', SETUP_NOTE,
      { firstMessage: SLASH_FIRST_MESSAGE, earlyAgent: handle },
    );

    expect(sessionManager.adoptSession).toHaveBeenCalledWith(handle.sessionId);
    expect(discardSpy).not.toHaveBeenCalled();
    expect(sessionManager.spawn).not.toHaveBeenCalled();
    expect(outcome.typedOpening?.startsWith('/opsx-apply')).toBe(true);
    expect(outcome.typedOpening).not.toContain(SETUP_NOTE);
  });

  it('discards the early agent and launches fresh when the first message is not a slash command', async () => {
    const sessionManager = makeSessionManager();
    const { engine, handle } = await launchEarly(sessionManager);
    const discardSpy = vi.spyOn(handle, 'discard');

    await engine.resumeSuspendedSession(
      makeTask({ worktree_path: WORKTREE }) as never, null, false, undefined, undefined, 'claude', SETUP_NOTE,
      { firstMessage: PLAIN_FIRST_MESSAGE, earlyAgent: handle },
    );

    expect(sessionManager.adoptSession).not.toHaveBeenCalled();
    expect(discardSpy).toHaveBeenCalledTimes(1);
    expect(sessionManager.spawn).toHaveBeenCalledTimes(1);
    expect(sessionManager.spawned.at(-1)?.command).toContain(`${SETUP_NOTE}\n\nPlease work on Fix login flow`);
  });
});
